'use strict';
// PCWatch 伺服器：接收學生電腦回報、提供管理看板、轉送遠端指令。
// 只用 Node.js 內建模組，不需要 npm install。
const AUTHOR = 'Matt@IT診療室';
const http = require('http');
const clean = require('./clean.js');
const { pipeline } = require('stream/promises');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DATA = path.join(__dirname, 'data');
// 伺服器是怎麼跑起來的：win（Windows）、service（Linux、macOS 系統服務）、docker、manual（自己在終端機執行）
const RUN = process.platform === 'win32' ? 'win' : ['service', 'docker'].includes(process.env.PCWATCH_RUN) ? process.env.PCWATCH_RUN : 'manual';
const REQ_DIR = path.join(__dirname, '..', 'req');
const PKG_DIR = path.join(DATA, 'packages');
fs.mkdirSync(PKG_DIR, { recursive: true });
const VNC_DIR = path.join(DATA, 'vnc');
fs.mkdirSync(VNC_DIR, { recursive: true });
// 電腦端程式的最新版（放在 agent-dist/，agent 會自動更新到這個版本）
const AGENT_DIST = path.join(__dirname, 'agent-dist');
// version.txt 是唯一的版本來源：第一行是版本號，第二行是發行日期
function versionMeta() {
  try {
    const lines = fs.readFileSync(path.join(AGENT_DIST, 'version.txt'), 'utf8').replace(/^﻿/, '').split(/\r?\n/);
    return { version: (lines[0] || '').trim(), date: (lines[1] || '').trim() };
  } catch { return { version: '', date: '' }; }
}
function agentVer() { return versionMeta().version; }
function agentFileBuf(name, ver) {
  let b; try { b = fs.readFileSync(path.join(AGENT_DIST, name)); } catch { return null; }
  if (!/^test-/.test(ver || '')) return b;
  const t = rollout.testFile(ver, name, b.toString('utf8')); return t === null ? null : Buffer.from(t, 'utf8');
}
const CFG_FILE = path.join(DATA, 'config.json');
const STATE_FILE = path.join(DATA, 'state.json');
const EVENTS_FILE = path.join(DATA, 'events.log');
const USAGE_FILE = path.join(DATA, 'usage.json');
const MAX_EVENTS = 8 * 1024 * 1024; // 事件檔超過就輪替一次
const CMD_TTL_DEPLOY_MS = 300000; // 派送指令 5 分鐘內送達都算數（有些電腦開機較慢）
const MAX_PKG = 300 * 1024 * 1024; // 安裝檔上限 300MB

const rand = (n) => crypto.randomBytes(n).toString('base64url');
// 密碼雜湊（scrypt）：存的是 salt+hash，不是明碼
function hashPw(pw, salt) { salt = salt || crypto.randomBytes(16).toString('hex'); return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') }; }
function checkPw(pw, salt, hash) {
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(String(pw), salt, 32);
  const want = Buffer.from(hash, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
function saveConfig() { if (frozen) return; adoptReset(); backupLib.atomicWrite(CFG_FILE, JSON.stringify(config, null, 2)); cfgAt = cfgTime(); }
// 忘記密碼時會在伺服器還開著的時候執行 --set-password：下次登入或存檔前先讀進來，不會被蓋掉
let cfgAt = 0;
const cfgTime = () => { try { return fs.statSync(CFG_FILE).mtimeMs; } catch { return 0; } };
function adoptReset() {
  if (!config || !cfgAt || cfgTime() === cfgAt) return;
  cfgAt = cfgTime();
  try {
    const f = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8').replace(/^\ufeff/, ''));
    if (!(f.pwReset > (config.pwReset || 0)) || !f.adminHash) return;
    Object.assign(config, { adminSalt: f.adminSalt, adminHash: f.adminHash, pwReset: f.pwReset });
    const a = (config.accounts || []).find((x) => x.u === 'admin'); if (a) { delete a.totp; delete a.must; }
    console.log('已套用重設的管理密碼');
  } catch {}
}

// 好讀的亂數密碼（去掉容易看錯的 0O1lI）
function genPw(n) {
  const cs = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) s += cs[b[i] % cs.length];
  return s;
}

// ---------- 設定 ----------
const backupLib = require('./backup.js');
let frozen = false;                    // 還原備份後、重開之前不再存檔
const startNotes = backupLib.prepare(DATA);
let config;
if (fs.existsSync(CFG_FILE)) {
  cfgAt = cfgTime();
  config = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8').replace(/^﻿/, ''));
  // 舊版是明碼 adminPassword：自動改成雜湊儲存
  if (config.adminPassword && !config.adminHash) {
    const h = hashPw(config.adminPassword);
    config.adminSalt = h.salt; config.adminHash = h.hash;
    delete config.adminPassword;
    saveConfig();
    console.log('已把管理密碼改為雜湊儲存（config.json 不再有明碼）');
  }
  if (!config.vncPassword) {
    config.vncPassword = genPw(8);
    saveConfig();
  }
} else {
  const pw = rand(6);
  const h = hashPw(pw);
  config = { port: 8787, agentKey: rand(24), adminSalt: h.salt, adminHash: h.hash, vncPassword: genPw(8) };
  saveConfig();
  console.log('第一次啟動，已建立 data/config.json');
  console.log('管理密碼（只會顯示這一次，請記下來）：' + pw);
}
// --set-password <密碼 | random:長度>：設定管理密碼後結束（給安裝用）
{
  const i = process.argv.indexOf('--set-password');
  if (i >= 0) {
    let pw = process.argv[i + 1] || '';
    const m = /^random:(\d+)$/.exec(pw);
    if (m) pw = genPw(Math.min(64, Math.max(4, parseInt(m[1], 10))));
    if (pw.length < 4) { console.error('密碼太短（至少 4 個字）'); process.exit(1); }
    const h = hashPw(pw);
    config.adminSalt = h.salt; config.adminHash = h.hash; delete config.adminPassword; config.pwReset = Date.now();
    const ad = (config.accounts || []).find((a) => a.u === 'admin'); if (ad) { delete ad.totp; delete ad.must; }   // 忘記密碼或手機不見時用，驗證碼一起關掉
    saveConfig();
    console.log('登入帳號：admin');
    console.log('管理密碼已設定為：' + pw);
    process.exit(0);
  }
}

// 0.9.34 起伺服器自動更新預設關閉；舊設定也關一次，之後照管理者的選擇
if (!config.autoUpdateAsk) { config.autoUpdateAsk = 1; config.autoUpdate = false; saveConfig(); }
const SMOKE = process.argv.includes('--smoke');   // 更新前試開：用隨機埠開起來、自己連一次就結束
const PORT = SMOKE ? 0 : Number(process.env.PORT || config.port || 8787);
const HOLD_MS = 5000;          // 電腦端連線最多等幾毫秒（有指令就立刻回）
const ONLINE_MS = 20000;       // 多久沒回報算離線
const CMD_TTL_MS = 60000;      // 指令 60 秒內沒送達就作廢（避免電腦隔天開機才關機）

// ---------- 資料 ----------
let state = { machines: {}, blacklist: { version: 1, items: [] }, alerts: [], packages: {}, schedules: [], rules: [], classFiles: {}, classJobs: [], classApps: [] };
try {
  if (fs.existsSync(STATE_FILE)) state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
} catch (e) { console.error('state.json 讀取失敗，改用空白資料：', e.message); }
let dirty = false;
// 舊資料也過濾一次：0.9.40 以前沒有檢查學生端送來的內容
for (const [id, m] of Object.entries(state.machines)) {
  if (!clean.okId(id) || !clean.isObj(m) || m.id !== id) { delete state.machines[id]; dirty = true; console.error('移除識別碼不正確的電腦資料'); continue; }
  if (m.inv) m.inv = clean.inv(m.inv);
}
function save() {
  if (!dirty || frozen) return;
  dirty = false;
  backupLib.atomicWrite(STATE_FILE, JSON.stringify(state));
}
setInterval(() => { try { save(); } catch (e) { console.error('存檔失敗', e.message); } }, 10000);
// 沒料到的錯誤：先存檔、寫下原因再結束，由「PCWatch Server Watch」排程重新啟動
process.on('uncaughtException', (e) => {
  try { fs.appendFileSync(path.join(DATA, 'crash.log'), `${new Date().toLocaleString('sv')} ${versionMeta().version} ${e && e.stack || e}\n\n`); } catch {}
  try { fs.writeFileSync(path.join(DATA, 'crash.json'), JSON.stringify({ at: Date.now(), msg: String(e && e.message || e).slice(0, 300) })); } catch {}
  console.error(e); try { dirty = true; save(); saveUsage(); } catch {}
  process.exit(1);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { dirty = true; saveUsage(); try { save(); } catch {} process.exit(0); });

// ---------- 永久事件紀錄（稽核 log）----------
const KIND_NAMES = { login: '登入', 'login-fail': '登入失敗', cmd: '下指令', deploy: '派送', schedule: '排程', remote: '遠端控制', blacklist: '黑名單', rule: '視窗規則', usb: 'USB', help: '求助', tray: '托盤', maint: '維護', system: '系統', update: '更新失敗', mem: '記憶體', 'new': '新電腦' };
function logEvent(kind, machineId, text, extra = {}) {
  try {
    if (fs.existsSync(EVENTS_FILE) && fs.statSync(EVENTS_FILE).size > MAX_EVENTS) {
      try { fs.renameSync(EVENTS_FILE, EVENTS_FILE + '.1'); } catch {}
    }
    const line = JSON.stringify(Object.assign({ at: Date.now(), kind, machine: machineId || '', text: text || '' }, extra)) + '\n';
    fs.appendFile(EVENTS_FILE, line, () => {});
  } catch {}
}
function readEvents(maxLines = 5000) {
  let out = [];
  for (const f of [EVENTS_FILE]) {
    if (!fs.existsSync(f)) continue;
    const size = fs.statSync(f).size;
    const start = Math.max(0, size - 4 * 1024 * 1024); // 最多讀尾端 4MB
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // 丟掉可能被切半的第一行
    for (const l of lines) { if (l.trim()) { try { out.push(JSON.parse(l)); } catch {} } }
  }
  return out.slice(-maxLines);
}

// ---------- 使用時數統計：每分鐘記錄在線的電腦 ----------
let usage = {};
try { if (fs.existsSync(USAGE_FILE)) usage = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch {}
let usageDirty = false;
function saveUsage() { if (!usageDirty || frozen) return; usageDirty = false; try { fs.writeFileSync(USAGE_FILE, JSON.stringify(usage)); } catch {} }
function tickUsage() {
  const today = new Date().toLocaleDateString('sv'); // YYYY-MM-DD 本地
  const now = Date.now();
  if (!usage[today]) usage[today] = {};
  for (const m of Object.values(state.machines)) {
    if (now - (m.lastSeen || 0) < ONLINE_MS) usage[today][m.id] = (usage[today][m.id] || 0) + 1;
  }
  // 只留最近 35 天
  const days = Object.keys(usage).sort();
  while (days.length > 35) delete usage[days.shift()];
  usageDirty = true;
}
setInterval(() => { try { tickUsage(); } catch {} }, 60000);
setInterval(() => { try { saveUsage(); } catch {} }, 30000);

// 只放在記憶體的即時資料
const live = new Map();
function getLive(id) {
  let L = live.get(id);
  if (!L) {
    L = { ip: '', stat: null, net: { rx: 0, tx: 0 }, hist: [], procs: [], procsAt: 0, queue: [], log: [], held: null, wantProcsUntil: 0, shot: null, act: null, conns: [] };
    live.set(id, L);
  }
  return L;
}

// ---------- 小工具 ----------
function send(res, code, obj, headers = {}) {
  if (code >= 400 && obj && obj.error) res._err = obj.error;   // 給操作紀錄用
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  if (req._json) return req._json;   // 檢查老師權限時已經讀過
  const t = await readBody(req, limit), j = (t && JSON.parse(t)) || {};
  req._json = j; if (req._onBody) req._onBody(j);
  return j;
}
function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function safeEq(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function clientIp(req) { return (req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }
const str = (v, n = 200) => (v == null ? '' : String(v)).slice(0, n);
const normPattern = (p) => str(p, 80).trim().toLowerCase().replace(/\.exe$/, '');
// 關鍵字比對：支援 * 萬用字元，不分大小寫
function matchText(pattern, text) {
  pattern = String(pattern || '').trim().toLowerCase();
  text = String(text || '').toLowerCase();
  if (!pattern) return false;
  if (!pattern.includes('*')) return text.includes(pattern);
  const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return re.test(text);
}

// ---------- 警示 ----------
const recentAlert = new Map();
function addAlert(machineId, kind, text, extra = {}, dedupMs = 120000) {
  const key = machineId + '|' + kind + '|' + (extra.proc || '');
  const now = Date.now();
  if (now - (recentAlert.get(key) || 0) < dedupMs) return;
  recentAlert.set(key, now);
  state.alerts.unshift(Object.assign({ aid: rand(6), at: now, machineId, kind, text, acked: false }, extra));
  if (state.alerts.length > 1000) state.alerts.length = 1000;
  dirty = true;
  const nm = (state.machines[machineId] && (state.machines[machineId].label || state.machines[machineId].name)) || machineId;
  logEvent(kind, machineId, text, { mname: nm, user: extra.user || '', proc: extra.proc || '' });
}

// ---------- 指令 ----------
const CMD_TYPES = new Set(['lock', 'message', 'shutdown', 'restart', 'cancel', 'kill', 'inventory', 'screenshot', 'deploy']);
const CMD_NAMES = { lock: '鎖定', message: '傳訊息', shutdown: '關機', restart: '重新開機', cancel: '取消關機', kill: '結束程式', inventory: '重新盤點', screenshot: '截圖', deploy: '派送', vncrelay: '遠端控制（電腦端中繼）', classfile: '教室：傳檔案', classopen: '教室：打開', classclose: '教室：關閉軟體', startmenu: '讀取開始功能表', maint: '維護', wol: '代送開機訊號', wake: '遠端開機', clean: '清潔', scan: '檢查更新' };
function enqueue(id, type, args, onCid) {
  const L = getLive(id);
  const cmd = { cid: rand(6), type, args: args || {}, at: Date.now() };
  if (onCid) onCid(cmd.cid, cmd);
  const pm = state.machines[id];
  if (pm && pm.plat && unix.NO.has(type)) {   // macOS、Linux 做不到的，直接回報，不送出去
    L.log.unshift({ cid: cmd.cid, type, name: CMD_NAMES[type], args: {}, at: cmd.at, status: 'queued', msg: '' });
    if (L.log.length > 40) L.log.length = 40;
    setLog(L, cmd.cid, 'fail', platNo(pm));
    return cmd.cid;
  }
  L.queue.push(cmd);
  L.log.unshift({ cid: cmd.cid, type, name: CMD_NAMES[type], args: cmd.args, at: cmd.at, status: 'queued', msg: '等待電腦接收' });
  if (L.log.length > 40) L.log.length = 40;
  if (L.held) { const h = L.held; L.held = null; clearTimeout(h.timer); h.reply(); }
  return cmd.cid;
}
const platNo = (m) => `只支援 Windows，這台是 ${m.plat === 'mac' ? 'macOS' : 'Linux'}`;
function setLog(L, cid, status, msg) {
  const e = L.log.find((x) => x.cid === cid);
  if (e) { e.status = status; e.msg = msg; e.doneAt = Date.now(); }
  classResult(cid, status, msg);
  if (status === 'fail') for (const w of relayWaiters.values()) if (w.cid === cid) { w.fail(msg); break; }
}

// ---------- 教室：傳檔案、打開／關閉軟體 ----------
const CLASS_DIR = path.join(DATA, 'class');
fs.mkdirSync(CLASS_DIR, { recursive: true });
const CLASS_DL_MAX = 8;                 // 同時最多幾台在下載，其他的稍後再試
const CLASS_KEEP_MS = 7 * 86400000;     // 紀錄和檔案留 7 天
let classDl = 0;
const classCids = new Map();            // 指令 cid → { job, mid }
// 伺服器重開後，還在跑的工作要接得回結果
setTimeout(() => { for (const job of state.classJobs) for (const [mid, t] of Object.entries(job.targets)) if (t.cid && !classDone(t)) classCids.set(t.cid, { job, mid }); }, 0);
const classDone = (t) => t.st === 'ok' || t.st === 'fail' || t.st === 'offline';
function classResult(cid, status, msg) {
  const x = classCids.get(cid);
  if (!x) return;
  if (!x.job) { if (status === 'ok' || status === 'fail') classCids.delete(cid); return; }   // 自動維持，不列入紀錄
  const t = x.job.targets[x.mid];
  if (!t || t.cid !== cid) { classCids.delete(cid); return; }
  if (status === 'fail' && /^不認識的指令/.test(msg)) msg = '這台的 agent 版本太舊，等它自動更新後再重送';
  t.st = status; t.msg = msg; t.at = Date.now();
  if (classDone(t)) { classCids.delete(cid); classPump(x.job); }
  dirty = true;
}
// 相對路徑：去掉危險字元；有「..」或空名稱就不收
function cleanRel(v) {
  const parts = str(v, 400).split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.length > 12) return '';
  const out = [];
  for (let x of parts) {
    if (x === '.' || x === '..') return '';
    x = x.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 150);
    if (!x) return '';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x)) x = '_' + x;
    out.push(x);
  }
  return out.join('/');
}
function classSendTo(job, ids) {
  const now = Date.now();
  for (const id of ids) {
    const m = state.machines[id];
    if (!m) continue;
    const old = job.targets[id];
    if (old && old.cid) classCids.delete(old.cid);
    const act = (live.get(id) || {}).act;
    if (m.plat && job.page === 'maint') job.targets[id] = { st: 'fail', msg: platNo(m), at: now };
    else if (now - (m.lastSeen || 0) >= ONLINE_MS) job.targets[id] = { st: 'offline', msg: '沒開機或離線', at: now };
    else if (job.idleMin && act && now - act.at < 60000 && act.idle < job.idleMin * 60) job.targets[id] = { st: 'offline', msg: '有人正在用，先跳過', at: now };
    else job.targets[id] = { st: 'wait', msg: '排隊中', at: now };
  }
  classPump(job);
  dirty = true;
}
// 送出排隊中的電腦；有設分批的工作，同時只跑幾台
function classPump(job) {
  const now = Date.now(), type = { files: 'classfile', open: 'classopen', close: 'classclose' }[job.kind] || 'maint';
  if (process.uptime() < 30 && !Object.values(job.targets).some((t) => t.st === 'wait' && t.at > now - process.uptime() * 1000)) return;   // 剛重開，等電腦連回來
  let run = Object.values(job.targets).filter((t) => t.st === 'queued' || t.st === 'sent').length;
  for (const [id, t] of Object.entries(job.targets)) {
    if (t.st !== 'wait') continue;
    if (job.batch && run >= job.batch) break;
    if (!state.machines[id] || now - (state.machines[id].lastSeen || 0) >= ONLINE_MS) { t.st = 'offline'; t.msg = '輪到時已經離線'; continue; }
    run++;
    t.st = 'queued'; t.msg = '等待電腦接收'; t.at = now;
    const args = type === 'maint' ? { label: maint.OPS[job.kind].n, timeout: job.limit, json: '' }
      : job.kind === 'files' ? { label: job.title, files: job.files, dest: job.dest, open: job.open } : { label: job.title, target: job.target, args: job.args };
    // enqueue 可能立刻放行等待中的連線，所以先登記再送
    enqueue(id, type, args, (cid, cmd) => { t.cid = cid; classCids.set(cid, { job, mid: id }); if (type === 'maint') cmd.args.json = JSON.stringify(Object.assign(maint.argsFor(job, id, cid), { cid })); });
  }
  dirty = true;
}
function classSweep() {
  const now = Date.now();
  for (const j of state.classJobs) classPump(j);
  for (const j of state.classJobs) for (const [mid, t] of Object.entries(j.targets)) {
    if (classDone(t) || t.st === 'wait') continue;
    const limit = t.st === 'queued' ? CMD_TTL_MS : j.limit ? j.limit * 1000 + 60000 : j.kind === 'files' ? 3600000 : 90000;
    if (now - t.at < limit + 5000) continue;
    const L = live.get(mid);
    if (L) L.queue = L.queue.filter((c) => c.cid !== t.cid);
    classCids.delete(t.cid);
    t.msg = t.st === 'queued' ? '電腦沒有接收，已取消' : '太久沒有回報結果'; t.st = 'fail'; t.at = now; dirty = true;
  }
}
function classClean() {
  const now = Date.now();
  maint.sweep();
  const cnt = {};
  state.classJobs = state.classJobs.filter((j) => { const k = j.page || 'class'; cnt[k] = (cnt[k] || 0) + 1; return now - j.at < CLASS_KEEP_MS && cnt[k] <= 30; });
  const used = new Set(state.classJobs.flatMap((j) => (j.files || []).map((f) => f.fid)));
  for (const [fid, f] of Object.entries(state.classFiles)) {
    if (used.has(fid) || now - f.at < 2 * 3600000) continue;
    try { fs.unlinkSync(path.join(CLASS_DIR, fid)); } catch {}
    delete state.classFiles[fid];
  }
  // 伺服器中途重開留下的殘檔
  for (const n of fs.readdirSync(CLASS_DIR)) if (!state.classFiles[n] && !maint.file(n)) { try { if (now - fs.statSync(path.join(CLASS_DIR, n)).mtimeMs > 2 * 3600000) fs.unlinkSync(path.join(CLASS_DIR, n)); } catch {} }
  dirty = true;
}
setInterval(() => { try { classSweep(); } catch (e) { console.error('教室工作檢查失敗', e.message); } }, 5000).unref();
setInterval(() => { try { classClean(); } catch (e) { console.error('教室檔案清理失敗', e.message); } }, 3600000).unref();
setTimeout(() => { try { classClean(); } catch {} }, 5000).unref();
function classPublic(page, t) {   // t：老師。只看自己送出的，而且只列出現在還歸他管的電腦
  const now = Date.now();
  return {
    jobs: state.classJobs.filter((j) => (j.page || 'class') === page && (!t || (j.by === t.u && Object.keys(j.targets).some((id) => acc.sees(t, id))))).map((j) => ({
      jid: j.jid, at: j.at, kind: j.kind, kname: maint.OPS[j.kind] ? maint.OPS[j.kind].n : '', title: j.title, open: !!j.open, size: (j.files || []).reduce((a, f) => a + f.size, 0),
      targets: Object.entries(j.targets).filter(([id]) => !t || acc.sees(t, id)).map(([id, x]) => ({ id, name: state.machines[id] ? state.machines[id].label || state.machines[id].name : '（已刪除）', online: !!state.machines[id] && now - (state.machines[id].lastSeen || 0) < ONLINE_MS, st: x.st, msg: x.msg })),
    })),
    apps: state.classApps, maxFile: MAX_PKG,
  };
}
// 收上傳檔案。寫不進去（硬碟滿、資料夾不見）只算這一筆失敗，不能拖垮伺服器；失敗時已回覆錯誤並回傳 null
async function saveUpload(req, res, fp) {
  const hash = crypto.createHash('sha256'); let size = 0;
  try {
    await pipeline(req, async function* (src) {
      for await (const c of src) {
        size += c.length;
        if (size > MAX_PKG) throw Object.assign(new Error(`檔案太大（單檔上限 ${Math.round(MAX_PKG / 1048576)}MB）`), { mine: true });
        hash.update(c); yield c;
      }
      if (!size) throw Object.assign(new Error('檔案是空的'), { mine: true });
    }, fs.createWriteStream(fp));
    return { size, sha: hash.digest('hex') };
  } catch (e) {
    fs.unlink(fp, () => {});
    if (!e.mine) console.error('上傳存檔失敗', e.message);
    if (!res.destroyed) send(res, e.mine ? 400 : 500, { error: e.mine ? e.message : e.code === 'ENOSPC' ? '伺服器硬碟滿了，檔案沒有存進去' : '檔案存不進伺服器，請再試一次' }, { Connection: 'close' });
    return null;
  }
}
// 讀檔回傳；檔案臨時不見或讀不到時只斷這一筆
function pipeFile(fp, res) { const rs = fs.createReadStream(fp); rs.on('error', (e) => { console.error('讀檔失敗', e.message); res.destroy(); }); res.on('close', () => rs.destroy()); rs.pipe(res); }
async function recvFile(req, res, url) {
  const rel = cleanRel(url.searchParams.get('rel'));
  if (!rel) { req.resume(); send(res, 400, { error: '檔名不能用' }); return null; }
  const fid = rand(10), f = await saveUpload(req, res, path.join(CLASS_DIR, fid));
  return f && { fid, info: { rel, size: f.size, sha: f.sha, at: Date.now() } };
}
async function classApi(p, req, res, url, me) {
  if (p === '/api/class' && req.method === 'GET') return send(res, 200, classPublic(url.searchParams.get('page') || 'class', me.role === 'admin' ? null : me));
  if (p === '/api/class/scan' && req.method === 'GET') return send(res, 200, { apps: (live.get(str(url.searchParams.get('id'), 64)) || {}).apps || null });
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  if (p === '/api/class/upload') {
    const f = await recvFile(req, res, url); if (!f) return;
    state.classFiles[f.fid] = Object.assign(f.info, { by: me.u });
    dirty = true;
    return send(res, 200, { ok: true, fid: f.fid });
  }
  const b = await readJson(req);
  if (p === '/api/class/send') {
    const ids = [...new Set(Array.isArray(b.ids) ? b.ids.map(String) : [])].filter((id) => state.machines[id]);
    if (!ids.length) return send(res, 400, { error: '還沒選電腦' });
    const job = { jid: rand(6), at: Date.now(), kind: b.kind, by: me.u, title: '', targets: {} };
    if (b.kind === 'files') {
      const fids = Array.isArray(b.files) ? b.files.slice(0, 500).map(String) : [];
      job.files = fids.filter((f) => state.classFiles[f]).map((f) => ({ fid: f, rel: state.classFiles[f].rel, size: state.classFiles[f].size, sha: state.classFiles[f].sha }));
      if (!job.files.length || job.files.length !== fids.length) return send(res, 400, { error: '檔案不見了，請重新選擇' });
      if (new Set(job.files.map((f) => f.rel.toLowerCase())).size !== job.files.length) return send(res, 400, { error: '有兩個檔案同名，請先改名' });
      job.dest = str(b.dest, 200).trim();
      if (job.dest && !/^[a-z]:\\(?!.*(^|\\)\.\.(\\|$))[^<>:"|?*]*$/i.test(job.dest)) return send(res, 400, { error: '資料夾要寫完整，例如 D:\\教材' });
      job.open = !!b.open;
      const tops = [...new Set(job.files.map((f) => f.rel.split('/')[0]))];
      job.title = tops[0] + (tops.length > 1 ? ` 等 ${tops.length} 項` : '');
    } else if (b.kind === 'open') {
      job.target = str(b.target, 400).trim(); job.args = str(b.args, 400).trim();
      if (!job.target) return send(res, 400, { error: '還沒填要打開什麼' });
      if (/^(www\.|[a-z0-9-]+(\.[a-z0-9-]+)+\/)/i.test(job.target)) job.target = 'https://' + job.target;
      if (/^[a-z][a-z0-9+.-]+:/i.test(job.target) && !/^https?:\/\/[^\s]+$/i.test(job.target)) return send(res, 400, { error: '網址只能用 http 或 https' });
      job.title = str(b.name, 60).trim() || job.target;
    } else if (b.kind === 'close') {
      job.target = str(b.target, 80).trim().replace(/\.exe$/i, '');
      if (!job.target || /[*?\\/]/.test(job.target)) return send(res, 400, { error: '請填程式名稱，例如 chrome' });
      job.title = str(b.name, 60).trim() || job.target;
    } else return send(res, 400, { error: '不支援的動作' });
    state.classJobs.unshift(job);
    classSendTo(job, ids);
    logEvent('deploy', '', `教室「${{ files: '傳檔案', open: '打開', close: '關閉' }[job.kind]}」${job.title} 給 ${ids.length} 台`, { n: ids.length });
    return send(res, 200, { ok: true, jid: job.jid });
  }
  if (p === '/api/class/retry') {
    const job = state.classJobs.find((j) => j.jid === b.jid);
    if (!job) return send(res, 404, { error: '找不到這筆紀錄' });
    if (job.files && job.files.some((f) => !state.classFiles[f.fid])) return send(res, 400, { error: '檔案已經清掉了，請重新上傳' });
    const ids = Object.keys(job.targets).filter((id) => ['fail', 'offline'].includes(job.targets[id].st));
    if (['acct-add', 'acct-pass'].includes(job.kind) && !maint.hasSecret(job.jid)) return send(res, 400, { error: '密碼不會保留，請到「帳號」重新輸入再送出' });
    if (job.opts && job.opts.until && job.opts.until < Date.now()) return send(res, 400, { error: '設定的時間已經過了，請重新送出' });
    if (job.kind === 'office' && !maint.file(job.opts.common.odt.fid)) return send(res, 400, { error: '部署工具換過了，請重新送出' });
    classSendTo(job, ids);
    return send(res, 200, { ok: true, n: ids.length });
  }
  if (p === '/api/class/delete') {
    const job = state.classJobs.find((j) => j.jid === b.jid);
    if (job && Object.values(job.targets).some((t) => !classDone(t))) return send(res, 400, { error: '還在進行中，完成後才能刪除' });
    state.classJobs = state.classJobs.filter((j) => j.jid !== b.jid);
    const used = new Set(state.classJobs.flatMap((j) => (j.files || []).map((f) => f.fid)));
    for (const f of (job && job.files) || []) if (!used.has(f.fid)) { try { fs.unlinkSync(path.join(CLASS_DIR, f.fid)); } catch {} delete state.classFiles[f.fid]; }
    dirty = true;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/class/apps') {
    state.classApps = (Array.isArray(b.apps) ? b.apps : []).slice(0, 60).map((a) => ({ name: str(a.name, 60).trim(), target: str(a.target, 400).trim(), args: str(a.args, 400).trim() })).filter((a) => a.name && a.target);
    dirty = true;
    return send(res, 200, { apps: state.classApps });
  }
  if (p === '/api/class/scan') {
    const m = state.machines[str(b.id, 64)];
    if (!m || Date.now() - (m.lastSeen || 0) >= ONLINE_MS) return send(res, 400, { error: '這台不在線' });
    getLive(m.id).apps = null;
    enqueue(m.id, 'startmenu', {});
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'not found' });
}

const maint = require('./maint.js')({
  state, DATA, getText: (u) => httpsGetText(u, 3, 20 * 1048576), FILE_DIR: CLASS_DIR, send, readJson, str, rand, logEvent, live, getLive, ONLINE_MS, enqueue, recvFile,
  runJob: classSendTo, touch: () => { dirty = true; }, machineName: (id) => (state.machines[id] ? state.machines[id].label || state.machines[id].name : '（已刪除）'),
  trackCid: (cid, mid) => classCids.set(cid, { job: null, mid }),
});

const { create: makeAccounts, docOk } = require('./accounts.js');
const audit = require('./audit.js')({ DATA, state, str, cmdNames: CMD_NAMES, opNames: maint.OPS });
const acc = makeAccounts({ config, saveConfig, hashPw, checkPw, genPw, send, readJson, str, rand, state, clientIp, getCookie: (...a) => getCookie(...a), audit, logEvent, adoptReset });
const wol = require('./wol.js')({ state, live, getLive, enqueue: (...a) => enqueue(...a), logEvent, onlineMs: ONLINE_MS, rand, touch: () => { dirty = true; } });
const mem = require('./memcheck.js')({ state, live, onlineMs: ONLINE_MS, addAlert, enqueue: (...a) => enqueue(...a), send, readJson, str, logEvent, touch: () => { dirty = true; } });
const topo = require('./topo.js')({ state, live, send, readJson, str, ONLINE_MS, touch: () => { dirty = true; }, netOf: (m) => maint.netOf(m), clientOf: (m) => (live.get(m.id) || {}).ip || m.lastIp || '' });

// ---------- 自動化：目標電腦 ----------
function targetIds(target) {
  const now = Date.now();
  const on = (m) => now - (m.lastSeen || 0) < ONLINE_MS;
  const ms = Object.values(state.machines);
  if (!target || target.kind === 'online' || target.kind === 'all') return ms.filter(on).map((m) => m.id);
  if (target.kind === 'group') return ms.filter((m) => m.group === target.group && on(m)).map((m) => m.id);
  return [];
}

// ---------- 視窗規則：電腦回報目前視窗時比對 ----------
function evalRules(m, L) {
  if (!state.rules.length || !L.act) return;
  const texts = [L.act.fg, ...(L.act.wins || [])];
  for (const r of state.rules) {
    if (!r.enabled) continue;
    const hit = texts.find((t) => matchText(r.pattern, t));
    if (!hit) continue;
    const key = m.id + '|rule|' + r.id;
    const now = Date.now();
    if (now - (recentAlert.get(key) || 0) < (r.cooldownMs || 120000)) continue;
    recentAlert.set(key, now);
    const who = m.label || m.name;
    addAlert(m.id, 'rule', `${who} 觸發規則「${r.name}」：${hit}`, { user: (L.stat && L.stat.user) || '', proc: r.name }, 0);
    if (r.action === 'message' && r.msg) enqueue(m.id, 'message', { text: r.msg });
    if (r.action === 'lock') enqueue(m.id, 'lock', {});
  }
}

// ---------- 排程：每分鐘檢查一次 ----------
function runSchedules() {
  const d = new Date();
  const day = d.getDay();
  const hhmm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  const key = d.toISOString().slice(0, 16); // 到分鐘，避免同一分鐘重複觸發
  for (const s of state.schedules) {
    if (!s.enabled || s.time !== hhmm) continue;
    if (Array.isArray(s.days) && s.days.length && !s.days.includes(day)) continue;
    if (s.lastKey === key) continue;
    s.lastKey = key;
    const ids = targetIds(s.target);
    const args = {};
    if (s.action === 'message') args.text = s.args && s.args.text || '';
    if (s.action === 'shutdown' || s.action === 'restart') { args.delay = (s.args && s.args.delay) || 60; args.text = (s.args && s.args.text) || ''; }
    if (s.action === 'clean' || s.action === 'scan') { try { maint.scheduled(s.action, ids.filter((x) => state.machines[x] && !state.machines[x].plat), s.name); } catch (e) { console.error('排程維護失敗', e.message); } }
    else if (s.action === 'wake') wol.wake(s.target && s.target.kind === 'group' ? ids : Object.keys(state.machines), `排程「${s.name}」`);
    else for (const id of ids) enqueue(id, s.action, args);
    s.lastRun = d.toLocaleString('sv').slice(0, 16);
    dirty = true;
    logEvent('schedule', '', `排程「${s.name}」觸發（${CMD_NAMES[s.action] || s.action}），送給 ${ids.length} 台`, { n: ids.length });
    console.log(`排程「${s.name}」觸發，送給 ${ids.length} 台`);
  }
}
setInterval(() => { try { runSchedules(); } catch (e) { console.error('排程錯誤', e.message); } }, 20000);

// ---------- 電腦端回報 ----------
async function agentSync(req, res) {
  if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
  let b;
  try { b = await readJson(req, 4e6); } catch { return send(res, 400, { error: 'bad json' }); }
  const id = b && b.id;
  if (!clean.okId(id)) return send(res, 400, { error: 'bad id' });
  const now = Date.now();

  let m = state.machines[id];
  if (!m) {
    m = state.machines[id] = { id, name: str(b.name, 64), label: '', group: '', firstSeen: now };
    addAlert(id, 'new', '新電腦加入：' + m.name, {}, 0);
  }
  // 同一個識別碼一直換名稱 = 有兩台電腦識別碼一樣，會互相蓋掉，看板上只看得到一台
  const nm = str(b.name, 64);
  if (nm && m.name && nm !== m.name) {
    const D = getLive(id); D.flips = (D.flips || []).filter((x) => now - x.at < 300000); D.flips.push({ at: now, a: m.name, b: nm });
    if (D.flips.length >= 3) { D.dup = { at: now, names: [m.name, nm] }; addAlert(id, 'new', `有兩台電腦的識別碼相同，看板只會顯示一台：${m.name}、${nm}`, { proc: 'dup' }, 3600000); }
  }
  m.name = nm || m.name;
  const oldVer = m.agentVer; if (b.av) m.agentVer = str(b.av, 20);
  if (b.plat === 'mac' || b.plat === 'linux') m.plat = b.plat; else delete m.plat;
  const gone = now - (m.lastSeen || 0) > 180000;
  m.lastSeen = now;
  host.onSync(); wol.onSync(m, b);
  try { rollout.onSync(m, b, oldVer); } catch (e) { console.error('分批更新處理失敗', e.message); }
  const L = getLive(id);
  if (gone) L.bootSeq = (L.bootSeq || 0) + 1;
  L.ip = clientIp(req);
  if (m.lastIp !== L.ip) m.lastIp = L.ip;
  dirty = true;

  if (clean.isObj(b.inv)) { m.inv = b.inv = clean.inv(b.inv); m.invAt = now; delete m.invStale; }
  if (clean.isObj(b.stat)) L.stat = b.stat = clean.stat(b.stat); else delete b.stat;
  if (b.net) {
    L.net = { rx: Math.max(0, +b.net.rx || 0), tx: Math.max(0, +b.net.tx || 0) };
    L.hist.push([now, L.net.rx, L.net.tx]);
    if (L.hist.length > 360) L.hist.splice(0, L.hist.length - 360); // 約 30 分鐘
  }
  if (Array.isArray(b.procs)) { L.procs = b.procs = clean.procs(b.procs); L.procsAt = now; } else delete b.procs;
  if (Array.isArray(b.conns)) L.conns = clean.conns(b.conns);
  try { mem.onSync(m, b); } catch (e) { console.error('記憶體分析失敗', e.message); }
  if (b.act && typeof b.act === 'object') {
    L.act = { fg: str(b.act.fg, 300), idle: Math.max(0, parseInt(b.act.idle, 10) || 0), wins: (Array.isArray(b.act.wins) ? b.act.wins : []).slice(0, 40).map((w) => str(w, 300)), at: now };
    evalRules(m, L);
  }
  if (Array.isArray(b.results)) {
    for (const r of b.results) if (r && Array.isArray(r.apps)) L.apps = { at: now, items: r.apps.slice(0, 600).map((x) => ({ name: str(x && x.n, 80), target: str(x && x.p, 400) })).filter((x) => x.name && x.target) };
    for (const r of b.results) if (r && typeof r.data === 'string' && r.data && classCids.has(str(r.cid, 20)) && classCids.get(str(r.cid, 20)).mid === id) maint.onData(id, r.data);
    for (const r of b.results) setLog(L, str(r.cid, 20), r.ok ? 'ok' : 'fail', str(r.msg, 300) || (r.ok ? '完成' : '失敗'));
  }
  if (Array.isArray(b.hits)) {
    for (const h of b.hits.slice(0, 50)) {
      const proc = str(h.name, 80);
      const killed = !!h.killed;
      addAlert(id, 'blacklist', `${m.label || m.name} 執行了黑名單程式 ${proc}` + (killed ? '（已自動結束）' : ''),
        { proc, user: str(h.user, 80) || (L.stat && L.stat.user) || '', killed, pattern: str(h.pattern, 80) });
    }
  }

  if (Array.isArray(b.helps)) {
    for (const h of b.helps.slice(0, 5)) {
      const text = str(h.text, 300).trim();
      if (text) addAlert(id, 'help', `${m.label || m.name} 請求協助：${text}`, { user: str(h.user, 80), proc: text.slice(0, 30) }, 0);
    }
  }

  try { if (b.inv) topo.onSync(m); } catch (e) { console.error('拓樸資料處理失敗', e.message); }
  try { maint.onSync(m, b); } catch (e) { console.error('維護資料處理失敗', e.message); }
  if (Array.isArray(b.events)) {
    for (const e of b.events.slice(0, 10)) {
      if (e && e.kind === 'tray') {
        const user = str(e.user, 80);
        addAlert(id, 'tray', `${m.label || m.name} 的托盤圖示被關閉（${user.replace(/^.*\\/, '') || '未知使用者'}），已自動重新開啟`, { user }, 600000);
      }
      if (e && e.kind === 'usb') {
        const model = str(e.model, 120) || '未知裝置';
        addAlert(id, 'usb', `${m.label || m.name} 插入了 USB 隨身碟：${model}`, { user: (L.stat && L.stat.user) || '', proc: model }, 60000);
      }
    }
  }

  // 同一台電腦有舊的等待中連線，先結束它
  if (L.held) { const h = L.held; L.held = null; clearTimeout(h.timer); h.reply(); }

  const reply = () => {
    const t = Date.now();
    const cmds = [];
    for (const c of L.queue.splice(0)) {
      const ttl = c.type === 'deploy' ? CMD_TTL_DEPLOY_MS : CMD_TTL_MS;
      if (t - c.at > ttl) setLog(L, c.cid, 'fail', '逾時：電腦沒有在期限內連上，指令作廢');
      else { cmds.push(c); setLog(L, c.cid, 'sent', '已送達，執行中'); }
    }
    const out = { cmds, needInv: !m.inv || !!m.invStale, procs: t < L.wantProcsUntil, usb: maint.usbOn() };
    if (b.blv !== state.blacklist.version) out.bl = state.blacklist;
    const av = rollout.offer(m);
    if (av && b.av && b.av !== av) { out.av = av; if (rollout.retry(m)) out.avRetry = true; }
    if (!res.writableEnded) send(res, 200, out);
  };
  if (L.queue.length || !m.inv || b.blv !== state.blacklist.version) return reply();
  const held = { res, reply, timer: null };
  held.timer = setTimeout(() => { if (L.held === held) L.held = null; reply(); }, HOLD_MS);
  L.held = held;
  res.on('close', () => { if (L.held === held) { clearTimeout(held.timer); L.held = null; } });
}

// ---------- 管理者登入 ----------
function getCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
// 老師能用的功能一項一項列在這裡，沒列到的一律擋。回傳 true＝已經回覆
const TEACH_CMD = new Set(['lock', 'message', 'shutdown', 'restart', 'cancel', 'kill', 'screenshot']);
const TEACH_DEST = /^(?:[abd-z]:\\|c:\\users\\public\\)/i;   // C 槽只能放公用資料夾，免得寫進系統
async function teacherStop(p, req, res, url, me) {
  const no = (t) => { send(res, 403, { error: t || '這個功能只有管理員能用' }); return true; };
  const far = '有電腦不在你的教室，沒有送出', GET = req.method === 'GET', POST = req.method === 'POST', id = str(url.searchParams.get('id'), 64);
  if (GET && (p === '/api/state' || p === '/api/alerts')) return false;
  if (GET && (p === '/api/shot' || p === '/api/machine')) return acc.sees(me, id) ? false : no('這台不在你的教室');
  if (GET && p === '/api/class') return (url.searchParams.get('page') || 'class') === 'class' ? false : no();
  if (POST && p === '/api/class/upload') return docOk(url.searchParams.get('rel') || '') ? false : (req.resume(), no('老師帳號只能傳文件、圖片、影音和壓縮檔'));
  if (!POST || !['/api/command', '/api/wake', '/api/alerts', '/api/class/send', '/api/class/retry', '/api/class/delete'].includes(p)) return no();
  let b; try { b = await readJson(req); } catch { send(res, 400, { error: 'bad json' }); return true; }
  const all = (x) => Array.isArray(x) && x.length > 0 && x.every((i) => acc.sees(me, String(i)));
  if (p === '/api/alerts') return false;   // 裡面只會處理自己教室的
  if (p === '/api/wake') return all(b.ids) ? false : no(far);
  if (p === '/api/command') return !TEACH_CMD.has(b.type) ? no() : all(b.ids) ? false : no(far);
  if (p === '/api/class/send') {
    if (!all(b.ids)) return no(far);
    if (b.kind === 'files') {
      if ((Array.isArray(b.files) ? b.files : []).some((f) => { const x = state.classFiles[f]; return x && (x.by !== me.u || !docOk(x.rel)); })) return no('只能傳自己上傳的檔案');
      const d = str(b.dest, 200).trim(); if (d && !TEACH_DEST.test(d)) return no('老師帳號不能把檔案放進 C 槽的系統資料夾，請留空或改用 D 槽');
      return false;
    }
    if (b.kind === 'close') return false;
    if (b.kind !== 'open') return no();
    const t = str(b.target, 400).trim(), g = str(b.args, 400).trim();
    return (/^https?:\/\/[^\s"]+$/i.test(t) && !g) || state.classApps.some((x) => x.target === t && (x.args || '') === g) ? false : no('老師帳號只能打開網址（要寫 https://）或常用清單裡的軟體');
  }
  const j = state.classJobs.find((x) => x.jid === b.jid);
  if (!j || j.by !== me.u) return no('只能處理自己送出的');
  return p === '/api/class/retry' && !Object.keys(j.targets).every((i) => acc.sees(me, i)) ? no(far) : false;
}

// ---------- 看板 API ----------
// 這台的所有 IP：伺服器看到的 + 電腦自己的（NAT 後面或有兩張網卡時會不一樣）
function ipList(seen, own) {
  own = [...new Set(own)].filter((x) => /^\d+(\.\d+){3}$/.test(x) && !/^(127|169\.254)\./.test(x) && x !== '0.0.0.0');
  const nat = !!seen && !own.includes(seen);
  const priv = (x) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x);
  const tag = (x) => (/^127\./.test(x) ? '本機' : nat ? (x === seen ? '外網' : '內網') : priv(x) ? '內網' : '外網');
  return [...(seen ? [seen] : []), ...own.filter((x) => x !== seen)].slice(0, 4).map((x) => ({ t: tag(x), ip: x }));
}
function summary(m, now) {
  const L = live.get(m.id) || {};
  const s = L.stat || {};
  const inv = m.inv || {};
  const nics = (Array.isArray(inv.nics) ? inv.nics : []).filter((n) => n && typeof n === 'object');
  const nic = nics.find((n) => n.ip) || nics[0] || {};
  const seen = L.ip || m.lastIp || '';
  // C 槽：優先用即時回報，舊 agent 或離線時用盤點資料
  const dk = Number(s.cSize) > 0 ? { size: s.cSize, free: s.cFree } : (Array.isArray(inv.disks) ? inv.disks : []).find((x) => x && /^c:/i.test(x.d)) || {};
  const cSize = Number(dk.size) || 0, cFree = Math.min(Math.max(Number(dk.free) || 0, 0), cSize);
  const own = [str(s.lan, 40), ...nics.filter((n) => !n.status || /^up$/i.test(n.status)).flatMap((n) => String(n.ip || '').split(/[\s,;]+/))].filter(Boolean);
  return {
    id: m.id, plat: m.plat || '', waking: wol.waiting(m.id), canWake: wol.macsOf(m).length > 0, name: m.name, label: m.label || '', group: m.group || '',
    ips: ipList(seen, own),
    c: cSize > 0 ? { size: Math.round(cSize), free: Math.round(cFree * 10) / 10, used: Math.round((1 - cFree / cSize) * 100) } : null,
    online: now - (m.lastSeen || 0) < ONLINE_MS, lastSeen: m.lastSeen || 0,
    ip: L.ip || m.lastIp || '', mac: nic.mac || '', user: s.user || '',
    cpu: s.cpu, mem: s.memTotal ? Math.round((s.memUsed / s.memTotal) * 100) : null,
    rx: L.net ? L.net.rx : 0, tx: L.net ? L.net.tx : 0,
    os: inv.os ? `${inv.os.replace(/^Microsoft /, '')} ${inv.ver || ''}`.trim() : '',
    osb: str(inv.build, 30),
    alerts: state.alerts.filter((a) => !a.acked && a.machineId === m.id).length,
    shotAt: L.shot ? L.shot.at : 0,
    fg: L.act && now - L.act.at < 30000 ? L.act.fg : '',
    idle: L.act && now - L.act.at < 30000 ? L.act.idle : null,
  };
}
function localUrls() {
  const sc = global.__scheme || 'http';
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
    if (a.family === 'IPv4' && !a.internal) out.push(`${sc}://${a.address}:${PORT}`);
  }
  return out;
}

// ---------- 內建 ZIP 打包（store 法，純 Node 內建模組，給學生端安裝包用）----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n >>> 0;
    for (let k = 0; k < 8; k++) c = (c & 1) ? ((0xEDB88320 ^ (c >>> 1)) >>> 0) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipStore(files) {
  // files: [{ name, data(Buffer) }]，全部放在壓縮檔根目錄，不壓縮（store）
  const DOSTIME = 0, DOSDATE = 0x5D9D; // 2026-12-29，避免 0 日期被某些工具嫌
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(DOSTIME, 10); lh.writeUInt16LE(DOSDATE, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(DOSTIME, 12); cd.writeUInt16LE(DOSDATE, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38); cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuf, eocd]);
}
// 依「瀏覽器實際連進來的位址」決定伺服器網址（多網卡時最可靠），其次才用網卡清單
function pickServerUrl(req, override) {
  // 去掉換行與控制字元，避免寫進 設定.txt 時被注入多餘的行
  const clean = (u) => str(u, 200).replace(/[\x00-\x1F\x7F]/g, '').trim();
  const sc = global.__scheme || 'http';
  if (override) return clean(override);
  const host = req && req.headers && req.headers.host;
  if (host) return clean(`${sc}://${host}`);
  return localUrls()[0] || `http://127.0.0.1:${PORT}`;
}
// 找出伺服器端備妥的 UltraVNC 安裝檔（放進學生安裝包供離線安裝）
// 先找管理者上傳的覆蓋版（data/vnc），再退回隨伺服器附帶的 agent-dist 版
function vncInstallerInfo() {
  const scan = (dir, source) => {
    try {
      const f = fs.readdirSync(dir).filter((n) => /^UltraVNC.*\.exe$/i.test(n)).sort()[0];
      if (f) return { path: path.join(dir, f), source };
    } catch {}
    return null;
  };
  return scan(VNC_DIR, 'upload') || scan(path.join(__dirname, 'agent-dist'), 'bundled');
}
function vncInstaller() { const i = vncInstallerInfo(); return i ? i.path : null; }
// 產生 設定.txt 內容（含 BOM、CRLF）
function buildConfigTxt(serverUrl, opts) {
  opts = opts || {};
  let body = '\uFEFF' + `server=${str(serverUrl, 200)}\r\nkey=${config.agentKey}\r\n`;
  if (config.vncPassword && !opts.novnc) body += `vncpass=${config.vncPassword}\r\n`;
  if ((global.__scheme === 'https') && config.pin) body += `pin=${config.pin}\r\n`;
  return body;
}

async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/api/agent/sync' && req.method === 'POST') return agentSync(req, res);
  if (p === '/api/agent/shot' && req.method === 'POST') {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const mid = str(req.headers['x-machine-id'], 64);
    if (!state.machines[mid]) return send(res, 404, { error: 'unknown machine' });
    let buf;
    try { buf = await readBuffer(req, 8e6); } catch { return send(res, 413, { error: 'too large' }); }
    if (!buf.length) return send(res, 400, { error: 'empty' });
    getLive(mid).shot = { buf, at: Date.now() };
    return send(res, 200, { ok: true, bytes: buf.length });
  }
  if (p === '/api/agent/package') {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const pkg = state.packages[str(url.searchParams.get('pkg'), 40)];
    if (!pkg) return send(res, 404, { error: 'no package' });
    const fp = path.join(PKG_DIR, pkg.pkgId);
    if (!fs.existsSync(fp)) return send(res, 404, { error: 'file gone' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': pkg.size });
    return pipeFile(fp, res);
  }
  if (p === '/api/agent/seen') {   // 安裝程式用來確認這台有沒有真的連上來
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const n = str(url.searchParams.get('name'), 64).toLowerCase(), t = Date.now(), sid = str(url.searchParams.get('id'), 64);
    if (sid) return send(res, 200, { seen: !!state.machines[sid] && t - (state.machines[sid].lastSeen || 0) < 30000 });
    for (const m of Object.values(state.machines)) {
      const d = (live.get(m.id) || {}).dup, dup = d && t - d.at < 300000 && d.names.find((x) => x.toLowerCase() !== n);
      if (t - (m.lastSeen || 0) < 30000 && (String(m.name).toLowerCase() === n || (dup && d.names.some((x) => x.toLowerCase() === n)))) return send(res, 200, { seen: true, group: m.group || '', dup: dup ? `這台和「${dup}」的識別碼相同，看板上會互相蓋掉` : '' });
    }
    return send(res, 200, { seen: false });
  }
  if (p === '/api/agent/secret') {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    return send(res, 200, { pw: maint.takeSecret(str(url.searchParams.get('cid'), 20)) });
  }
  if (p === '/api/agent/classfile') {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const fid = str(url.searchParams.get('fid'), 40), f = state.classFiles[fid] || maint.file(fid), fp = path.join(CLASS_DIR, fid);
    if (!f || !fs.existsSync(fp)) return send(res, 404, { error: 'file gone' });
    if (classDl >= CLASS_DL_MAX) return send(res, 503, { error: 'busy' });
    classDl++;
    let freed = false;
    const free = () => { if (!freed) { freed = true; classDl--; } };
    res.on('close', free);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size });
    const rs = fs.createReadStream(fp);
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    return rs.pipe(res);
  }
  if (p === '/api/agent/unix') return unix.agentFile(req, res, url);
  if (p === '/api/health') {   // 給 health.js 用；版本只告訴本機
    const lo = /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || '');
    return send(res, 200, lo ? { ok: true, ver: versionMeta().version } : { ok: true });
  }
  if (p === '/api/agent/manifest') {   // 更新前先拿雜湊值，下載後核對
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const want = str(url.searchParams.get('ver'), 40), files = {};
    for (const n of ['agent.ps1', 'tray.ps1', 'version.txt', 'guard.ps1']) { const b = agentFileBuf(n, want); if (b) files[n] = crypto.createHash('sha256').update(b).digest('hex'); }
    return send(res, 200, { ver: /^test-/.test(want) ? want : agentVer(), files });
  }
  if (p === '/api/agent/file') {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    const name = str(url.searchParams.get('name'), 40);
    if (!['agent.ps1', 'tray.ps1', 'version.txt', 'maint.ps1', 'guard.ps1'].includes(name)) return send(res, 404, { error: 'no file' });
    const fb = agentFileBuf(name, str(url.searchParams.get('ver'), 40));
    if (!fb) return send(res, 404, { error: 'file gone' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fb);
  }
  if (req.method === 'GET' && ['/api/appearance', '/api/appearance/logo', '/api/appearance/background'].includes(p)) return appearance.get(p, res);
  if (p === '/api/login' && req.method === 'POST') return acc.login(req, res);
  if (p === '/api/logout') return acc.logout(req, res);
  if (p === '/api/local/status') {
    // 只給伺服器電腦自己的托盤程式用
    const ip = clientIp(req);
    if (ip !== '127.0.0.1' && ip !== '::1') return send(res, 403, { error: 'local only' });
    const now = Date.now();
    const ms = Object.values(state.machines);
    const names = {};
    for (const m of ms) names[m.id] = m.label || m.name;
    const top = state.alerts[0];
    return send(res, 200, {
      online: ms.filter((m) => now - (m.lastSeen || 0) < ONLINE_MS).length, total: ms.length,
      unacked: state.alerts.filter((x) => !x.acked).length,
      latest: top ? { aid: top.aid, at: top.at, kind: top.kind, text: top.text, acked: top.acked } : null,
      urls: localUrls(), port: PORT,
    });
  }
  const me = acc.current(req);
  if (!me) return send(res, 401, { error: 'login' });
  audit.watch(req, res, p, me, clientIp(req));
  if (p === '/api/me' || p === '/api/password' || /^\/api\/(me|accounts|audit)(\/|\.|$)/.test(p)) return acc.api(p, req, res, me, url);
  if (me.must) return send(res, 403, { error: '請先把臨時密碼改成自己的密碼' });
  const teach = me.role !== 'admin';
  if (teach && await teacherStop(p, req, res, url, me)) return;
  if (req.method === 'POST' && p === '/api/appearance') return appearance.save(req, res);
  const now = Date.now(), mine = (id) => !teach || acc.sees(me, id);

  if (p === '/api/state') {
    const machines = Object.values(state.machines).filter((m) => mine(m.id)).map((m) => summary(m, now));
    const meta = versionMeta();
    const av = meta.version;
    const uv = unix.ver(), agentOld = Object.values(state.machines).filter((m) => { const v = m.plat ? uv : av; return now - (m.lastSeen || 0) < ONLINE_MS && m.agentVer && v && m.agentVer !== v; }).length;
    if (teach) return send(res, 200, { now, machines, unacked: state.alerts.filter((a) => !a.acked && mine(a.machineId)).length, warn: [], ver: meta.version, date: meta.date, author: AUTHOR });
    return send(res, 200, { now, machines, unacked: state.alerts.filter((a) => !a.acked).length, warn: [...backup.warn(), ...srvWarn(), ...rollout.warn()], blv: state.blacklist.version,
      ver: meta.version, date: meta.date, author: AUTHOR, agentVer: av, agentOld });
  }
  if (p === '/api/shot') {
    const L = live.get(url.searchParams.get('id'));
    if (!L || !L.shot) return send(res, 404, { error: 'no screenshot' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    return res.end(L.shot.buf);
  }
  if (p === '/api/machine') {
    const m = state.machines[url.searchParams.get('id')];
    if (!m) return send(res, 404, { error: 'not found' });
    const L = getLive(m.id);
    L.wantProcsUntil = now + 15000; // 有人在看詳細資料時，電腦每次回報都附上程式清單
    if (teach) {   // 老師看得到上課需要的，看不到軟體清單、安全狀態、對外連線和管理員下過的指令
      const { software, sec, winget, ...inv } = m.inv || {};
      return send(res, 200, {
        summary: summary(m, now), machine: { id: m.id, name: m.name, label: m.label, group: m.group, plat: m.plat, inv, invAt: m.invAt, firstSeen: m.firstSeen, agentVer: m.agentVer }, mem: null,
        live: { stat: L.stat, net: L.net, hist: L.hist, procs: L.procs, procsAt: L.procsAt, log: L.log.filter((x) => TEACH_CMD.has(x.type) || /^class/.test(x.type) || x.type === 'wol').map((x) => ({ ...x, args: undefined })), shotAt: L.shot ? L.shot.at : 0, act: L.act, conns: [] },
        alerts: state.alerts.filter((a) => a.machineId === m.id).slice(0, 50),
      });
    }
    return send(res, 200, {
      summary: summary(m, now), machine: m, mem: now - (m.lastSeen || 0) < ONLINE_MS ? mem.diagnose(m) : null,
      live: { stat: L.stat, net: L.net, hist: L.hist, procs: L.procs, procsAt: L.procsAt, log: L.log, shotAt: L.shot ? L.shot.at : 0, act: L.act, conns: L.conns },
      alerts: state.alerts.filter((a) => a.machineId === m.id).slice(0, 50),
    });
  }
  if (p.startsWith('/api/mem/')) return mem.api(p, req, res);
  if (p === '/api/wake' && req.method === 'POST') { const b = await readJson(req); return send(res, 200, wol.wake((Array.isArray(b.ids) ? b.ids : []).slice(0, 2000).map((x) => str(x, 64)))); }
  if (p === '/api/command' && req.method === 'POST') {
    const b = await readJson(req);
    if (!CMD_TYPES.has(b.type)) return send(res, 400, { error: 'bad type' });
    const args = {};
    if (b.type === 'message') { args.text = str(b.args && b.args.text, 400); if (!args.text) return send(res, 400, { error: '訊息是空的' }); }
    if (b.type === 'shutdown' || b.type === 'restart') {
      args.delay = Math.min(3600, Math.max(5, parseInt(b.args && b.args.delay, 10) || 30));
      args.text = str(b.args && b.args.text, 200);
    }
    if (b.type === 'kill') {
      args.pid = parseInt(b.args && b.args.pid, 10) || 0;
      args.name = str(b.args && b.args.name, 80);
      if (!args.pid && !args.name) return send(res, 400, { error: '缺少程式' });
    }
    if (b.type === 'deploy') {
      const ba = b.args || {};
      if (ba.pkgId) {
        const pkg = state.packages[ba.pkgId];
        if (!pkg) return send(res, 400, { error: '找不到這個安裝檔' });
        args.pkgId = pkg.pkgId; args.ptype = pkg.type; args.fname = pkg.fname; args.sha = pkg.sha; args.iargs = pkg.iargs || ''; args.label = pkg.name;
      } else if (ba.cmd) {
        args.cmd = str(ba.cmd, 4000); args.label = (args.cmd.split('\n')[0] || '').slice(0, 40);
        if (!args.cmd.trim()) return send(res, 400, { error: '指令是空的' });
      } else return send(res, 400, { error: '缺少安裝檔或指令' });
    }
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter((id) => state.machines[id]);
    const out = ids.map((id) => ({ id, cid: enqueue(id, b.type, args) }));
    logEvent('cmd', ids.length === 1 ? ids[0] : '', `下達「${CMD_NAMES[b.type] || b.type}」給 ${ids.length} 台` + (args.label ? `：${args.label}` : ''), { cmd: b.type, n: ids.length });
    return send(res, 200, { ok: true, sent: out.length, offline: ids.filter((id) => now - (state.machines[id].lastSeen || 0) >= ONLINE_MS).length });
  }
  if (p === '/api/meta' && req.method === 'POST') {
    const b = await readJson(req);
    const m = state.machines[b.id];
    if (!m) return send(res, 404, { error: 'not found' });
    if ('label' in b) m.label = str(b.label, 40);
    if ('group' in b) m.group = str(b.group, 40);
    dirty = true;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/delete' && req.method === 'POST') {
    const b = await readJson(req);
    delete state.machines[b.id]; live.delete(b.id); maint.onGone(b.id);
    state.alerts = state.alerts.filter((a) => a.machineId !== b.id);
    dirty = true;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/blacklist') {
    if (req.method === 'POST') {
      const b = await readJson(req);
      const items = (Array.isArray(b.items) ? b.items : []).map((i) => ({
        pattern: normPattern(i.pattern), action: i.action === 'kill' ? 'kill' : 'warn', note: str(i.note, 80),
      })).filter((i) => i.pattern && i.pattern !== '*');
      state.blacklist = { version: Date.now(), items };
      dirty = true;
    }
    return send(res, 200, state.blacklist);
  }
  if (p === '/api/rules') {
    if (req.method === 'POST') {
      const b = await readJson(req);
      state.rules = (Array.isArray(b.rules) ? b.rules : []).slice(0, 100).map((r) => ({
        id: str(r.id, 20) || rand(5),
        name: str(r.name, 40) || '(未命名)',
        enabled: r.enabled !== false,
        pattern: str(r.pattern, 80).trim(),
        action: ['warn', 'message', 'lock'].includes(r.action) ? r.action : 'warn',
        msg: str(r.msg, 200),
        cooldownMs: Math.max(30000, Math.min(3600000, parseInt(r.cooldownMs, 10) || 120000)),
      })).filter((r) => r.pattern);
      dirty = true;
    }
    return send(res, 200, { rules: state.rules });
  }
  if (p === '/api/schedules') {
    if (req.method === 'POST') {
      const b = await readJson(req);
      state.schedules = (Array.isArray(b.schedules) ? b.schedules : []).slice(0, 100).map((s) => ({
        id: str(s.id, 20) || rand(5),
        name: str(s.name, 40) || '(未命名)',
        enabled: s.enabled !== false,
        days: Array.isArray(s.days) ? s.days.map((d) => parseInt(d, 10)).filter((d) => d >= 0 && d <= 6) : [],
        time: /^\d{2}:\d{2}$/.test(s.time) ? s.time : '12:00',
        action: ['lock', 'shutdown', 'restart', 'message', 'screenshot', 'clean', 'scan', 'wake'].includes(s.action) ? s.action : 'lock',
        args: { text: str(s.args && s.args.text, 200), delay: Math.max(5, Math.min(3600, parseInt(s.args && s.args.delay, 10) || 60)) },
        target: { kind: ['online', 'group'].includes(s.target && s.target.kind) ? s.target.kind : 'online', group: str(s.target && s.target.group, 40) },
        lastRun: str(s.lastRun, 20),
      }));
      dirty = true;
    }
    return send(res, 200, { schedules: state.schedules });
  }
  if (p === '/api/topo' || p.startsWith('/api/topo/')) return topo.api(p, req, res);
  if (p === '/api/host' && req.method === 'GET') return host.api(req, res, send);
  if (p === '/api/rollout' || p.startsWith('/api/rollout/')) return rollout.api(p, req, res);
  if (p === '/api/notify' || p.startsWith('/api/notify/')) return notify.api(p, req, res);
  if (p === '/api/unix' || p === '/api/unix/new') return unix.api(p, req, res);
  if (p === '/api/debug' || p.startsWith('/api/debug/')) return debug.api(p, req, res);
  if (p === '/api/backup/ack') { config.srvAck = Date.now(); saveConfig(); }
  if (p === '/api/backup' || p.startsWith('/api/backup/')) return backup.api(p, req, res, url);
  if (p === '/api/maint' || p.startsWith('/api/maint/')) return maint.api(p, req, res, url);
  if (p === '/api/class' || p.startsWith('/api/class/')) return classApi(p, req, res, url, me);
  if (p === '/api/packages') {
    return send(res, 200, { packages: Object.values(state.packages).sort((a, b) => b.at - a.at) });
  }
  if (p === '/api/package' && req.method === 'POST') {
    const name = str(url.searchParams.get('name'), 80).trim();
    const fname = str(url.searchParams.get('fname'), 120).trim();
    const iargs = str(url.searchParams.get('iargs'), 300);
    const ext = (fname.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    const type = { msi: 'msi', exe: 'exe', ps1: 'ps1', bat: 'bat', cmd: 'bat' }[ext];
    if (!type) return send(res, 400, { error: '只接受 .msi .exe .ps1 .bat 檔' });
    if (!name) return send(res, 400, { error: '缺少名稱' });
    const pkgId = rand(10);
    const fp = path.join(PKG_DIR, pkgId);
    const f = await saveUpload(req, res, fp); if (!f) return;
    state.packages[pkgId] = { pkgId, name, fname, type, iargs, size: f.size, sha: f.sha, at: Date.now() };
    dirty = true;
    return send(res, 200, { ok: true, pkgId });
  }
  if (p === '/api/package/delete' && req.method === 'POST') {
    const b = await readJson(req);
    const pkg = state.packages[str(b.pkgId, 40)];
    if (pkg) { try { fs.unlinkSync(path.join(PKG_DIR, pkg.pkgId)); } catch {} delete state.packages[pkg.pkgId]; dirty = true; }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/alerts') {
    if (req.method === 'POST') {
      const b = await readJson(req);
      for (const a of state.alerts) if ((b.all || (b.ids || []).includes(a.aid)) && mine(a.machineId)) a.acked = true;
      dirty = true;
    }
    const names = {};
    for (const m of Object.values(state.machines)) names[m.id] = m.label || m.name;
    return send(res, 200, { alerts: state.alerts.filter((a) => mine(a.machineId)).slice(0, 300).map((a) => Object.assign({ machine: names[a.machineId] || '(已刪除)' }, a)) });
  }
  if (p === '/api/events' || p === '/api/events.csv') {
    const kind = str(url.searchParams.get('kind'), 20);
    const mid = str(url.searchParams.get('machine'), 64);
    let ev = readEvents(8000).reverse(); // 新到舊
    if (kind) ev = ev.filter((e) => e.kind === kind);
    if (mid) ev = ev.filter((e) => e.machine === mid);
    ev = ev.slice(0, 2000);
    if (p === '/api/events.csv') {
      const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const rows = ['時間,類型,電腦,內容,使用者'];
      for (const e of ev) rows.push([new Date(e.at).toLocaleString('sv'), KIND_NAMES[e.kind] || e.kind, e.mname || e.machine, e.text, e.user || ''].map(esc).join(','));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': "attachment; filename=\"events.csv\"; filename*=UTF-8''" + encodeURIComponent('紀錄.csv') });
      return res.end('﻿' + rows.join('\r\n'));
    }
    return send(res, 200, { events: ev });
  }
  if (p === '/api/stats') {
    const days = Math.min(90, Math.max(1, parseInt(url.searchParams.get('days'), 10) || 7));
    const since = Date.now() - days * 86400000;
    const ev = readEvents(20000).filter((e) => e.at >= since);
    const bump = (o, k) => { if (k) o[k] = (o[k] || 0) + 1; };
    const byKind = {}, rules = {}, progs = {}, usbM = {}, cmds = {};
    for (const e of ev) {
      bump(byKind, e.kind);
      if (e.kind === 'rule') bump(rules, e.proc || e.text);
      if (e.kind === 'blacklist') bump(progs, e.proc);
      if (e.kind === 'usb') bump(usbM, e.mname || e.machine);
      if (e.kind === 'cmd') bump(cmds, e.cmd);
    }
    const top = (o, n = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, v }));
    // 使用時數（分鐘→小時），加總視窗內每天
    const useTotal = {};
    for (const [d, perM] of Object.entries(usage)) {
      if (d < new Date(since).toLocaleDateString('sv')) continue;
      for (const [mid, mins] of Object.entries(perM)) useTotal[mid] = (useTotal[mid] || 0) + mins;
    }
    const names = {};
    for (const m of Object.values(state.machines)) names[m.id] = m.label || m.name;
    const useTop = Object.entries(useTotal).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([mid, mins]) => ({ k: names[mid] || mid, v: Math.round(mins / 60 * 10) / 10 }));
    return send(res, 200, {
      days, total: ev.length, byKind,
      summary: {
        cmd: byKind.cmd || 0, deploy: (cmds.deploy || 0), blacklist: byKind.blacklist || 0,
        rule: byKind.rule || 0, usb: byKind.usb || 0, help: byKind.help || 0,
        remote: byKind.remote || 0, schedule: byKind.schedule || 0, login: byKind.login || 0,
      },
      topRules: top(rules), topProgs: top(progs), topUsb: top(usbM), useTop,
    });
  }
  if (p === '/api/update' && req.method === 'GET') {
    const vm = versionMeta(); updBusy();
    return send(res, 200, { ...updateState, mode: RUN, cant: cantUpdate(), curVer: vm.version, curDate: vm.date, autoUpdate: config.autoUpdate === true, progress: updateProgress(), ...backupInfo() });
  }
  if (p === '/api/update/check' && req.method === 'POST') {
    await checkGithubUpdate({ autoApply: false });
    const vm = versionMeta();
    return send(res, 200, { ...updateState, mode: RUN, cant: cantUpdate(), curVer: vm.version, curDate: vm.date, autoUpdate: config.autoUpdate === true, ...backupInfo() });
  }
  if (p === '/api/update/apply' && req.method === 'POST') {
    const r = triggerServerUpdate();
    if (!r.ok) return send(res, 400, { error: r.error });
    return send(res, 200, { ok: true, msg: '已開始更新伺服器，請稍候約 15～30 秒後重新整理頁面' });
  }
  if (p === '/api/update/rollback' && req.method === 'POST') {
    const r = triggerServerRollback();
    if (!r.ok) return send(res, 400, { error: r.error });
    return send(res, 200, { ok: true, msg: '已開始還原上一版，請稍候約 15～30 秒後重新整理頁面' });
  }
  if (p === '/api/update/settings' && req.method === 'POST') {
    const b = await readJson(req);
    config.autoUpdate = Boolean(b.autoUpdate);
    saveConfig();
    return send(res, 200, { ok: true, autoUpdate: config.autoUpdate });
  }
  if (p === '/api/setup') {
    const vi = vncInstallerInfo();
    let vsize = 0; if (vi) { try { vsize = fs.statSync(vi.path).size; } catch {} }
    return send(res, 200, { agentKey: config.agentKey, urls: localUrls(), connectedUrl: pickServerUrl(req), repo: GITHUB_REPO, port: PORT, scheme: global.__scheme || 'http', vncPassword: config.vncPassword || '', vncPort: VNC_PORT, vncBundled: !!vi, vncSize: vsize, vncSource: vi ? vi.source : '' });
  }
  if (p === '/api/vnc-status' && req.method === 'GET') {
    const m = state.machines[str(url.searchParams.get('id'), 64)];
    return send(res, 200, { error: m ? getLive(m.id).vncErr || null : null });
  }
  if (p === '/api/vnc-cred' && req.method === 'GET') return send(res, 200, { password: config.vncPassword || '' });
  if (p === '/api/vnc-password' && req.method === 'POST') {
    const b = await readJson(req);
    const pw = String(b.password || '').trim();
    if (pw.length < 4 || pw.length > 8) return send(res, 400, { error: 'VNC 密碼需為 4～8 個英數字（UltraVNC 上限 8 字）' });
    if (!/^[\x20-\x7E]+$/.test(pw)) return send(res, 400, { error: 'VNC 密碼只能使用半形英數符號' });
    config.vncPassword = pw;
    saveConfig();
    return send(res, 200, { ok: true, password: pw });
  }
  if (p === '/api/setup/vnc-upload' && req.method === 'POST') {
    const fname = str(url.searchParams.get('name'), 120).trim();
    if (!/\.exe$/i.test(fname)) return send(res, 400, { error: '只接受 UltraVNC 的 .exe 安裝檔' });
    // 先收到暫存檔，收好才換掉原本的，上傳失敗時舊的還在
    const tmp = path.join(DATA, 'vnc-upload.tmp'), f = await saveUpload(req, res, tmp); if (!f) return;
    try {
      for (const n of fs.readdirSync(VNC_DIR)) fs.unlinkSync(path.join(VNC_DIR, n));
      fs.renameSync(tmp, path.join(VNC_DIR, 'UltraVNC_setup.exe'));
    } catch (e) { fs.unlink(tmp, () => {}); return send(res, 500, { error: '檔案存不進去：' + e.message }); }
    return send(res, 200, { ok: true, size: f.size });
  }
  if (p === '/api/setup/vnc-clear' && req.method === 'POST') {
    try { for (const n of fs.readdirSync(VNC_DIR)) fs.unlinkSync(path.join(VNC_DIR, n)); } catch {}
    return send(res, 200, { ok: true });
  }
  if (p === '/api/setup/config') {
    const u = pickServerUrl(req, url.searchParams.get('server'));
    const body = buildConfigTxt(u, { novnc: url.searchParams.get('novnc') === '1' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Disposition': "attachment; filename=\"config.txt\"; filename*=UTF-8''" + encodeURIComponent('設定.txt') });
    return res.end(body);
  }
  if (p === '/api/setup/updater') {   // 手動更新用的 .bat，下載到伺服器的任何位置都能執行
    let body;
    try { body = fs.readFileSync(path.join(__dirname, '更新.bat')); } catch { return send(res, 404, { error: '伺服器資料夾裡找不到 更新.bat' }); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="PCWatch-update.bat"' });
    return res.end(body);
  }
  if (p === '/api/setup/package') {
    const u = pickServerUrl(req, url.searchParams.get('server'));
    const dir = path.join(__dirname, 'agent-dist');
    const names = ['agent.ps1', 'guard.ps1', 'tray.ps1', 'install.ps1', '安裝.bat', 'uninstall.ps1', '移除.bat', 'version.txt'];
    const files = [];
    for (const n of names) {
      const fp = path.join(dir, n);
      try { if (fs.existsSync(fp)) files.push({ name: n, data: fs.readFileSync(fp) }); } catch {}
    }
    files.push({ name: '設定.txt', data: Buffer.from(buildConfigTxt(u, { novnc: url.searchParams.get('novnc') === '1' }), 'utf8') });
    // 若伺服器已備妥 UltraVNC 安裝檔，一起包進去，讓學生端離線安裝（不走 winget）
    const vi = vncInstaller();
    if (vi && url.searchParams.get('novnc') !== '1') {
      try { files.push({ name: path.basename(vi), data: fs.readFileSync(vi) }); } catch {}
    }
    let zip;
    try { zip = zipStore(files); } catch (e) { return send(res, 500, { error: '打包失敗：' + e.message }); }
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store',
      'Content-Length': zip.length,
      'Content-Disposition': "attachment; filename=\"PCWatch-student.zip\"; filename*=UTF-8''" + encodeURIComponent('PCWatch學生端.zip') });
    return res.end(zip);
  }
  send(res, 404, { error: 'not found' });
}

// ---------- HTTP / HTTPS ----------
const PUB = path.join(__dirname, 'public');
const VNC_PORT = Number(config.vncPort || 5900);
const relayWaiters = new Map();   // 一次性 token → 等待電腦端連回來的遠端控制
const RELAY_WAIT_MS = 25000;
// 只提供這幾個靜態檔，避免路徑穿越
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/remote.html': ['remote.html', 'text/html; charset=utf-8'],
  '/login-term.js': ['login-term.js', 'text/javascript; charset=utf-8'],
  '/three.js': ['three.js', 'text/javascript; charset=utf-8', 'public, max-age=604800'],   // 登入動畫用，檔案大又很少變，讓瀏覽器記住
  '/novnc.js': ['novnc.js', 'text/javascript; charset=utf-8'],
};
const appearance = require('./appearance.js')({ config, saveConfig, send, writable: () => !frozen });
const debug = require('./debug.js')({ state, config, send, readJson, str, logEvent, clientIp, readBuffer, touch: () => { dirty = true; }, version: () => versionMeta().version, baseUrl: (req) => pickServerUrl(req) });
const unix = require('./unix.js')({ config, send, safeEq, str, baseUrl: (req) => pickServerUrl(req) });
const notify = require('./notify.js')({ DATA, config, saveConfig, state, send, readJson, logEvent, backupLast: () => backup.last() });
const rollout = require('./rollout.js')({ config, saveConfig, state, touch: () => { dirty = true; }, vers: (k) => (k === 'unix' ? unix.ver() : agentVer()), addAlert, logEvent, send, readJson, str, onlineMs: ONLINE_MS, notify: notify.add });
// 伺服器自己的狀況：異常重啟、更新後自動還原
const readData = (n) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, n), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
function srvWarn() {
  const w = [], x = readData('watch.json'), b = readData('update-bad.json'), ack = config.srvAck || 0, t = (at) => new Date(at).toLocaleString('sv').slice(5, 16);
  const l = x && Array.isArray(x.restarts) ? x.restarts[x.restarts.length - 1] : null;
  if (l && l.at > ack) w.push({ go: 'host', text: `伺服器在 ${t(l.at)} 沒有回應，已自動重新啟動（${str(l.why, 200)}）` });
  if (b && b.at > ack) w.push({ go: 'setup', text: `伺服器更新到 ${str(b.ver, 40)} 失敗，已自動還原（${str(b.why, 200)}）` });
  return w;
}
function srvNotify() {
  const x = readData('watch.json'), b = readData('update-bad.json');
  for (const l of (x && x.restarts || []).filter((r) => Date.now() - r.at < 86400000)) notify.add('srv:' + l.at, `伺服器在 ${new Date(l.at).toLocaleString('sv').slice(0, 16)} 沒有回應，已自動重新啟動（${str(l.why, 200)}）`);
  if (b && Date.now() - b.at < 86400000) notify.add('srv:bad' + b.at, `伺服器更新到 ${str(b.ver, 40)} 失敗，已自動還原（${str(b.why, 200)}）`);
}
const handler = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (await debug.pub(req, res, url)) return;
    if (unix.pub(req, res, url)) return;
    const st = STATIC[url.pathname];
    if (st) {
      const hdr = { 'Content-Type': st[1], 'Cache-Control': st[2] || 'no-store' };
      if (!st[1].startsWith('text/html')) { const fp = path.join(PUB, st[0]); if (!fs.existsSync(fp)) return send(res, 404, { error: 'not found' }); res.writeHead(200, hdr); return pipeFile(fp, res); }
      // 只准執行頁面裡原本就有的程式：就算有漏網的內容被放進畫面，瀏覽器也不會執行它
      const html = fs.readFileSync(path.join(PUB, st[0]), 'utf8').replace(/\r\n?/g, '\n');
      const ok = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((x) => `'sha256-${crypto.createHash('sha256').update(x[1]).digest('base64')}'`).join(' ');
      hdr['X-Frame-Options'] = 'DENY';
      hdr['Content-Security-Policy'] = `default-src 'self'; script-src 'self' ${ok}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
      res.writeHead(200, hdr); return res.end(html);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
};

// ---------- WebSocket ↔ VNC 橋接：看板點「遠端控制」時連到該電腦的 VNC ----------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsFrame(data) {
  const len = data.length;
  let head;
  if (len < 126) { head = Buffer.from([0x82, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x82; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x82; head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  return Buffer.concat([head, data]);
}
// 遠端控制失敗原因：寫進這台的紀錄，並讓 remote.html 查得到
function vncFail(id, msg) {
  const L = getLive(id);
  L.vncErr = { at: Date.now(), msg };
  L.log.unshift({ cid: rand(4), type: 'vnc', name: '遠端控制', at: Date.now(), status: 'fail', msg });
}
// 電腦端（agent）主動連回來的中繼：走同一個看板埠，要有電腦端金鑰＋這次的一次性 token
function handleRelay(req, socket, head) {
  const url = new URL(req.url, 'http://x');
  const token = str(url.searchParams.get('token'), 64);
  const w = relayWaiters.get(token);
  if (!safeEq(req.headers['x-agent-key'], config.agentKey)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
  if (!w || w.id !== url.searchParams.get('id')) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  socket.setTimeout(0);
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: pcwatch-vnc\r\nConnection: Upgrade\r\n\r\n');
  if (head && head.length) socket.unshift(head);
  w.onSocket(socket);
}
function handleVnc(req, socket) {
  const url = new URL(req.url, 'http://x');
  // 驗證：必須是已登入的管理員（用同一個 cookie）
  const me = acc.current(req);
  if (!me || me.role !== 'admin' || me.must) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
  const m = state.machines[str(url.searchParams.get('id'), 64)];
  const ip = m && (getLive(m.id).ip || m.lastIp);
  if (!m || !ip) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }

  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + accept];
  const proto = req.headers['sec-websocket-protocol'];
  if (proto) lines.push('Sec-WebSocket-Protocol: ' + proto.split(',')[0].trim());
  socket.write(lines.join('\r\n') + '\r\n\r\n');

  let t0 = 0, off = () => {}; const mname = m.label || m.name, uip = clientIp(req);
  let tcp = null, buf = Buffer.alloc(0), closed = false, pend = [], waiter = null;
  const removeWaiter = () => { if (waiter) { clearTimeout(waiter.timer); relayWaiters.delete(waiter.token); waiter = null; } };
  const shut = () => { if (closed) return; closed = true; off(); audit.add({ u: me.u, name: me.name, ip: uip, act: '遠端控制', info: t0 ? `用了 ${Math.max(1, Math.round((Date.now() - t0) / 60000))} 分鐘` : '', pcs: [mname], ok: !!t0, err: t0 ? undefined : '沒有連上' }); removeWaiter(); try { if (tcp) tcp.destroy(); } catch {} try { socket.destroy(); } catch {} };
  off = acc.onEnd(req, () => shut());
  if (m.plat) { vncFail(m.id, platNo(m)); return shut(); }
  const attach = (sock, how) => {
    if (closed) { try { sock.destroy(); } catch {} return; }
    tcp = sock; t0 = Date.now(); try { tcp.setNoDelay(true); } catch {}
    if (m) { getLive(m.id).log.unshift({ cid: rand(4), type: 'vnc', name: '遠端控制', at: Date.now(), status: 'sent', msg: (how === 'reverse' ? '開始連線（電腦端中繼）' : '開始連線 ') + ip }); logEvent('remote', m.id, `開始遠端控制 ${m.label || m.name}` + (how === 'reverse' ? '（電腦端中繼）' : ''), { mname: m.label || m.name }); }
    tcp.on('data', (d) => { try { socket.write(wsFrame(d)); } catch { shut(); } });
    relayN++; tcp.once('close', () => { relayN--; });
    tcp.on('close', shut); tcp.on('error', shut);
    for (const p of pend) { try { tcp.write(p); } catch {} } pend = [];
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b1 = buf[1], opcode = buf[0] & 0x0f, masked = b1 & 0x80;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = buf.readUInt32BE(6); off = 10; }
      let mask;
      if (masked) { if (buf.length < off + 4) break; mask = buf.slice(off, off + 4); off += 4; }
      if (buf.length < off + len) break;
      let payload = buf.slice(off, off + len);
      buf = buf.slice(off + len);
      if (masked) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]; }
      if (opcode === 0x8) { shut(); return; }         // close
      if (opcode === 0x9 || opcode === 0xA) continue;  // ping/pong：忽略
      if (payload.length) { if (tcp) { try { tcp.write(payload); } catch { shut(); } } else pend.push(Buffer.from(payload)); }
    }
  });
  socket.on('close', shut); socket.on('error', shut);

  // 先試直連（同網段最快）；連不到（跨 NAT）就請電腦端主動連回來中繼
  getLive(m.id).vncErr = null;
  let settled = false;
  const direct = net.connect(VNC_PORT, ip);
  const dto = setTimeout(() => { if (settled) return; settled = true; try { direct.destroy(); } catch {} startRelay(); }, 3000);
  direct.on('connect', () => { if (settled) { try { direct.destroy(); } catch {} return; } settled = true; clearTimeout(dto); attach(direct, 'direct'); });
  direct.on('error', () => { if (settled) return; settled = true; clearTimeout(dto); startRelay(); });

  function startRelay() {
    if (closed) return;
    const token = rand(24);
    const giveUp = (msg) => { if (!waiter) return; removeWaiter(); if (!tcp) { vncFail(m.id, msg); shut(); } };
    waiter = { token, id: m.id, cid: '', onSocket: (sock) => { removeWaiter(); attach(sock, 'relay'); }, fail: giveUp };
    waiter.timer = setTimeout(() => giveUp(`等了 ${RELAY_WAIT_MS / 1000} 秒，電腦端沒有連回來（agent 版本 ${m.agentVer || '未知'}，需要 ${agentVer() || '最新版'}）`), RELAY_WAIT_MS);
    relayWaiters.set(token, waiter);
    waiter.cid = enqueue(m.id, 'vncrelay', { token, port: VNC_PORT });
  }
}

// 有 data/server.pfx 就走 HTTPS（由 setup-server.ps1 產生），否則走 HTTP
const PFX = path.join(DATA, 'server.pfx');
let server, scheme = 'http';
if (fs.existsSync(PFX)) {
  try {
    server = require('https').createServer({ pfx: fs.readFileSync(PFX), passphrase: config.pfxPass || '' }, handler);
    scheme = 'https';
  } catch (e) { console.error('讀取憑證失敗，改用 HTTP：', e.message); }
}
// --init：只建立設定、印出金鑰與網址後結束（給一鍵安裝用，密碼在上面建立設定時已印出一次）
if (process.argv.includes('--init')) {
  console.log('設定已就緒。');
  console.log('  電腦端金鑰：' + config.agentKey);
  for (const u of localUrls()) console.log('  看板網址：' + u);
  process.exit(0);
}
if (!server) server = http.createServer(handler);
global.__scheme = scheme;
const host = require('./host.js')({ DATA, state, config, onlineMs: ONLINE_MS, readData, backupLast: () => backup.last(), version: () => versionMeta().version, port: () => PORT, run: RUN, https: scheme === 'https', relays: () => relayN });
host.attach(server);
let relayN = 0;   // 正在進行的遠端控制
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => { try { socket.destroy(); } catch {} });
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/vnc') { try { handleVnc(req, socket); } catch (e) { try { socket.destroy(); } catch {} } }
  else if (u.pathname === '/api/agent/vnc-relay') { try { handleRelay(req, socket, head); } catch (e) { try { socket.destroy(); } catch {} } }
  else socket.destroy();
});
server.requestTimeout = 30000;
server.keepAliveTimeout = 10000;
// ---------- GitHub 線上檢查與自動更版 ----------
const GITHUB_REPO = (config.githubRepo || 'mic1491/PCWatch').trim();
const updateState = {
  repo: GITHUB_REPO,
  latestVer: '',
  latestDate: '',
  releaseUrl: `https://github.com/${GITHUB_REPO}/releases`,
  zipUrl: `https://github.com/${GITHUB_REPO}/archive/refs/heads/main.zip`,
  hasUpdate: false,
  checkedAt: 0,
  updating: false,
  lastError: '',
};
function parseVer(v) {
  const s = String(v || '').trim().replace(/^v/i, '');
  const [core, pre = ''] = s.split('-', 2);
  const nums = core.split('.').map((x) => parseInt(x, 10) || 0);
  return { nums, pre, raw: s };
}
function isNewerVer(remote, local) {
  const r = parseVer(remote), l = parseVer(local);
  if (!r.raw || r.raw === l.raw) return false;
  const len = Math.max(r.nums.length, l.nums.length);
  for (let i = 0; i < len; i++) {
    const a = r.nums[i] || 0, b = l.nums[i] || 0;
    if (a !== b) return a > b;
  }
  // 主版號相同時：正式版 > beta/rc 預覽版，或預覽版字典序較新
  if (l.pre && !r.pre) return true;
  if (!l.pre && r.pre) return false;
  return r.pre > l.pre;
}
function httpsGetText(targetUrl, redirects = 3, max = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const req = https.get(targetUrl, { headers: { 'User-Agent': 'PCWatch-Server' }, timeout: 15000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return httpsGetText(res.headers.location, redirects - 1, max).then(resolve, reject);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; if (data.length > max) { req.destroy(); reject(new Error('response too large')); } });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}
const PROG_FILE = path.join(DATA, 'update-progress.json');
function updateProgress() {
  try { return JSON.parse(fs.readFileSync(PROG_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function writeProgress(o) { try { fs.writeFileSync(PROG_FILE, JSON.stringify(o)); } catch {} }
// 更新結束（成功或失敗）就解除「更新中」，不然失敗一次之後要重開伺服器才能再更新
function updBusy() {
  if (!updateState.updating) return false;
  const p = updateProgress(), t = p ? +new Date(p.at) : 0;
  if (p && p.id === updateState.runId && ['error', 'done'].includes(p.phase)) updateState.updating = false;
  else if (Date.now() - Math.max(t || 0, updateState.runAt || 0) > 15 * 60000) updateState.updating = false;
  return updateState.updating;
}
// Linux、macOS：伺服器沒有 root 權限，只留一張申請單，由系統服務叫 update-unix.js 處理
function askUnix(act, id) {
  const f = path.join(REQ_DIR, id);
  fs.writeFileSync(f + '.tmp', JSON.stringify({ act, id })); fs.renameSync(f + '.tmp', f + '.json');
}
const cantUpdate = () => (RUN === 'docker' ? 'Docker 版要在主機上執行指令更新，請看「安裝說明」' : RUN === 'manual' ? '這台伺服器不是用安裝程式裝的，不能從看板更新' : RUN === 'service' && !fs.existsSync(REQ_DIR) ? '找不到更新服務，請重新執行安裝指令' : '');
// 重新啟動伺服器（用排程工作）；不是用排程啟動的就要自己重開
function restartServer() {
  if (RUN === 'service' || RUN === 'docker') { setTimeout(() => process.exit(0), 1500); return true; }   // 外層的 run.js 會馬上再開
  if (RUN !== 'win') return false;
  try {
    const { spawnSync } = require('child_process');
    if (spawnSync('schtasks.exe', ['/query', '/tn', 'PCWatch Server'], { windowsHide: true, timeout: 15000 }).status !== 0) return false;
    spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command',
      "Start-Sleep 2; Stop-ScheduledTask -TaskName 'PCWatch Server'; Start-Sleep 3; Start-ScheduledTask -TaskName 'PCWatch Server'"], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  } catch { return false; }
}
const backup = backupLib.create({
  DATA, config, saveConfig, send, readJson, readBuffer, str, logEvent, notes: startNotes, version: () => versionMeta().version, restart: restartServer,
  flush: () => { dirty = true; save(); usageDirty = true; saveUsage(); }, freeze: () => { frozen = true; }, extraFiles: () => maint.keepFiles(),
});
// 看守排程：每分鐘檢查伺服器有沒有回應。只在伺服器是由排程以 SYSTEM 執行時建立
function ensureWatch() {
  if (process.platform !== 'win32') return;
  const has = (n) => { const { spawnSync } = require('child_process'); return spawnSync('schtasks.exe', ['/query', '/tn', n], { windowsHide: true, timeout: 15000 }).status === 0; };
  try {
    if (!has('PCWatch Server') || has('PCWatch Server Watch')) return;
    const q = (x) => `'${x.replace(/'/g, "''")}'`;
    spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command',
      `$a = New-ScheduledTaskAction -Execute ${q(process.execPath)} -Argument ${q(`"${path.join(__dirname, 'watch.js')}"`)} -WorkingDirectory ${q(__dirname)};` +
      '$t = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 1);' +
      "$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest;" +
      '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew;' +
      "Register-ScheduledTask -TaskName 'PCWatch Server Watch' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null"], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
  } catch (e) { console.error('建立看守排程失敗', e.message); }
}
function triggerServerUpdate() {
  if (updBusy()) return { ok: false, error: '更新正在進行中' };
  if (cantUpdate()) return { ok: false, error: cantUpdate() };
  const script = path.join(__dirname, 'update-server.ps1');
  if (RUN === 'win' && !fs.existsSync(script)) return { ok: false, error: '找不到 update-server.ps1' };
  try { backup.run('-update'); } catch (e) { return { ok: false, error: '更新前備份失敗，先不更新：' + e.message }; }
  updateState.updating = true;
  updateState.lastError = '';
  const runId = 'u' + Date.now().toString(36);
  updateState.runId = runId; updateState.runAt = Date.now();
  writeProgress({ id: runId, kind: 'update', phase: 'start', pct: 3, msg: '準備更新…', ok: true, ver: '', at: new Date().toISOString() });
  try {
    if (RUN === 'service') { askUnix('update', runId); logEvent('system', '', '觸發伺服器線上更版'); return { ok: true }; }
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', script, '-Repo', GITHUB_REPO, '-ZipUrl', updateState.zipUrl, '-RunId', runId,
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    logEvent('system', '', `觸發伺服器線上更版（目標版本 ${updateState.latestVer || 'main'}）`);
    return { ok: true };
  } catch (e) {
    updateState.updating = false;
    updateState.lastError = e.message;
    return { ok: false, error: e.message };
  }
}
function triggerServerRollback() {
  if (updBusy()) return { ok: false, error: '更新正在進行中' };
  if (cantUpdate()) return { ok: false, error: cantUpdate() };
  const script = path.join(__dirname, 'update-server.ps1');
  if (RUN === 'win' && !fs.existsSync(script)) return { ok: false, error: '找不到 update-server.ps1' };
  if (!backupInfo().hasBackup) return { ok: false, error: '沒有可還原的備份（還沒更新過）' };
  updateState.updating = true;
  updateState.lastError = '';
  const runId = 'r' + Date.now().toString(36);
  updateState.runId = runId; updateState.runAt = Date.now();
  writeProgress({ id: runId, kind: 'rollback', phase: 'start', pct: 5, msg: '準備還原…', ok: true, ver: '', at: new Date().toISOString() });
  try {
    if (RUN === 'service') { askUnix('rollback', runId); logEvent('system', '', '觸發伺服器還原上一版'); return { ok: true }; }
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', script, '-Rollback', '-RunId', runId,
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    logEvent('system', '', '觸發伺服器還原上一版');
    return { ok: true };
  } catch (e) {
    updateState.updating = false;
    updateState.lastError = e.message;
    return { ok: false, error: e.message };
  }
}
function backupInfo() {
  try {
    const bp = RUN === 'service' ? path.join(__dirname, '..', 'prev') : path.join(DATA, 'backup-prev');
    if (!fs.existsSync(path.join(bp, 'server.js'))) return { hasBackup: false, backupVer: '' };
    let v = '';
    try { v = fs.readFileSync(path.join(bp, '.ver'), 'utf8').trim(); } catch {}
    return { hasBackup: true, backupVer: v };
  } catch { return { hasBackup: false, backupVer: '' }; }
}
async function checkGithubUpdate({ autoApply = false } = {}) {
  updateState.lastError = '';
  try {
    const cur = versionMeta().version;
    let latestVer = '', latestDate = '';
    // 優先讀 raw version.txt（無 GitHub API 速率限制、格式與本機一致）
    try {
      const txt = await httpsGetText(`https://raw.githubusercontent.com/${GITHUB_REPO}/main/server/agent-dist/version.txt`);
      const lines = txt.replace(/^\uFEFF/, '').split(/\r?\n/);
      latestVer = (lines[0] || '').trim();
      latestDate = (lines[1] || '').trim();
    } catch {}
    // 補充查詢 GitHub Releases 取得 release 網址與 tag
    try {
      const relJson = await httpsGetText(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=1`);
      const arr = JSON.parse(relJson);
      if (Array.isArray(arr) && arr[0]) {
        const rel = arr[0];
        if (rel.html_url) updateState.releaseUrl = rel.html_url;
        if (!latestVer && rel.tag_name) latestVer = String(rel.tag_name).replace(/^v/i, '');
      }
    } catch {}
    if (!latestVer) throw new Error('無法從 GitHub 取得版本資訊');
    updateState.latestVer = latestVer;
    updateState.latestDate = latestDate;
    updateState.checkedAt = Date.now();
    updateState.hasUpdate = isNewerVer(latestVer, cur);
    if (updateState.hasUpdate && autoApply && config.autoUpdate === true && !updBusy() && !cantUpdate() && (readData('update-bad.json') || {}).ver !== latestVer) {
      console.log(`發現 GitHub 新版 ${latestVer}（目前 ${cur}），自動更新伺服器…`);
      triggerServerUpdate();
    }
  } catch (e) {
    updateState.checkedAt = Date.now();
    updateState.lastError = e.message;
  }
}

if (SMOKE) {
  setTimeout(() => { console.error('試開逾時'); process.exit(1); }, 25000);
  server.listen(0, '127.0.0.1', async () => {
    const pt = server.address().port, get = (u) => new Promise((ok, no) => require(scheme === 'https' ? 'https' : 'http').get({ host: '127.0.0.1', port: pt, path: u, rejectUnauthorized: false }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => (r.statusCode === 200 && b ? ok(b) : no(new Error(u + ' 回應 ' + r.statusCode)))); }).on('error', no));
    try { await get('/'); await get('/api/health'); Object.values(state.machines).map((m) => summary(m, Date.now())); console.log('SMOKE OK ' + versionMeta().version); process.exit(0); }
    catch (e) { console.error('試開失敗：' + e.message); process.exit(1); }
  });
} else server.listen(PORT, () => {
  try { fs.writeFileSync(path.join(DATA, 'server.pid'), JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
  setTimeout(ensureWatch, 5000).unref(); setTimeout(srvNotify, 20000).unref();
  console.log('PCWatch 伺服器已啟動' + (scheme === 'https' ? '（HTTPS 加密）' : ''));
  for (const u of localUrls()) console.log('  看板網址：' + u);
  if (RUN === 'win' || RUN === 'manual') console.log('  電腦端金鑰：' + config.agentKey);   // 服務和 Docker 會把畫面文字存成紀錄，不要把金鑰留在裡面
  console.log('  （忘記管理密碼可刪掉 data/config.json 重新產生，或用看板的「變更密碼」）');
  // 啟動 60 秒後檢查一次 GitHub 更新，之後每 6 小時檢查一次
  setTimeout(() => checkGithubUpdate({ autoApply: true }), 60 * 1000).unref();
  setInterval(() => checkGithubUpdate({ autoApply: true }), 6 * 3600 * 1000).unref();
});

'use strict';
// Linux、macOS、Docker 用的外層：執行 server.js，當掉或卡住就重開。Windows 用排程工作和 watch.js，不用這支。
// 環境變數 PCWATCH_RUN：service（系統服務）或 docker
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { decide } = require('./watch.js');
const { check } = require('./health.js');
const MODE = process.env.PCWATCH_RUN || 'service', DATA = path.join(__dirname, 'data'), FILE = path.join(DATA, 'watch.json');
const EVERY = Number(process.env.PCWATCH_WATCH_MS) || 60000, log = (t) => console.log(`${new Date().toLocaleString('sv')} ${t}`);
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// Docker 一開始是 root：把資料夾交給一般帳號，再放棄 root 權限
if (MODE === 'docker' && process.getuid() === 0) {
  const uid = Number(process.env.PCWATCH_UID) || 1000, gid = Number(process.env.PCWATCH_GID) || uid;
  fs.mkdirSync(DATA, { recursive: true });
  const own = (f) => { const s = fs.lstatSync(f); if (s.uid !== uid || s.gid !== gid) fs.lchownSync(f, uid, gid); if (s.isDirectory()) for (const n of fs.readdirSync(f)) own(path.join(f, n)); };
  try { own(DATA); } catch (e) { log(`資料夾權限改不了（${e.message}），可能存不進去`); }
  process.setgroups([gid]); process.setgid(gid); process.setuid(uid);
}
try { fs.mkdirSync(DATA, { recursive: true }); fs.accessSync(DATA, fs.constants.W_OK); } catch (e) { log(`資料夾不能寫入，沒辦法啟動：${e.message}`); process.exit(1); }

let child = null, upAt = 0, halting = false, stopping = false, quick = 0, state = read(FILE), busy = false;
function start() {
  const at = upAt = Date.now(); halting = false;
  child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname, stdio: 'inherit', env: { ...process.env, PCWATCH_RUN: MODE } });
  child.on('error', (e) => log('伺服器開不起來：' + e.message));
  child.on('exit', (code, sig) => {
    child = null;
    if (stopping) return process.exit(0);
    quick = Date.now() - at < 30000 ? quick + 1 : 0;   // 一開就當掉時越等越久，最多一分鐘
    const wait = code === 0 ? 500 : Math.min(60000, 2000 * 2 ** Math.min(quick, 5));
    log(`伺服器結束了（${sig || code}），${Math.round(wait / 1000)} 秒後重開`);
    setTimeout(start, wait);
  });
}
function halt(c, ms) { if (!c) return; c.kill('SIGTERM'); setTimeout(() => { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); }, ms); }
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { if (stopping) return; stopping = true; if (!child) process.exit(0); halt(child, 10000); });
if (state) state.fails = 0;
start();
setInterval(async () => {
  if (busy || stopping) return; busy = true;
  try {
    const now = Date.now(), r = child && !halting && now - upAt > Math.min(30000, EVERY * 4) ? await check(Math.min(10000, EVERY)) : { up: true };   // 剛開、正在關或等重開的不算卡住
    const { s, act } = decide(state, r.up, false, now); state = s;
    if (act === 'restart' && child) { s.restarts.push({ at: now, why: r.why }); log(`伺服器沒有回應（${r.why}），重新啟動`); halting = true; halt(child, 5000); }
    if (act === 'giveup') log(`一小時內已重啟 3 次還是沒回應（${r.why}），先停手`);
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(s)); fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { log('檢查失敗：' + e.message); }
  busy = false;
}, EVERY);

'use strict';
// Linux、macOS 伺服器的更新與還原，用 root 執行（伺服器程式本身沒有 root 權限，換不掉自己）。
//   --auto      處理看板送來的申請（上一層的 req/），先收拾上次中斷的更新
//   --repair    只把中斷的更新放回上一版，不動服務（伺服器啟動前執行）
//   update / rollback   在終端機手動執行
// data/ 屬於伺服器帳號，裡面的東西都不可信：不照它的內容決定下載來源，寫檔也不跟著連結走
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { interrupted, putBack } = require('./watch.js');
const SRV = __dirname, TOP = path.dirname(SRV), DATA = path.join(SRV, 'data'), PREV = path.join(TOP, 'prev'), JOURNAL = path.join(TOP, 'journal.json'), REQ = path.join(TOP, 'req'), MAC = process.platform === 'darwin';
const conf = (() => { try { return JSON.parse(fs.readFileSync(path.join(TOP, 'update.json'), 'utf8')); } catch { return {}; } })();
const URL_ = conf.url || `https://github.com/${conf.repo || 'mic1491/PCWatch'}/archive/refs/heads/main.tar.gz`;
const isRoot = process.getuid() === 0, owner = (() => { try { const s = fs.statSync(DATA); return { uid: s.uid, gid: s.gid }; } catch { return { uid: 0, gid: 0 }; } })();
const ver = (d) => { try { return fs.readFileSync(path.join(d, 'agent-dist/version.txt'), 'utf8').split(/\r?\n/)[0].trim(); } catch { return ''; } };
const sleep = (n) => new Promise((r) => setTimeout(r, n));
function log(t) { const l = `${new Date().toLocaleString('sv')} ${t}`; console.log(l); try { const f = path.join(TOP, 'update.log'); if (fs.existsSync(f) && fs.statSync(f).size > 1e6) fs.renameSync(f, f + '.1'); fs.appendFileSync(f, l + '\n'); } catch {} }

// 寫進 data/：先建新的暫存檔（已存在就失敗），再換掉舊檔，不會寫到連結指的地方
function putData(name, o) {
  const f = path.join(DATA, name), t = `${f}.${crypto.randomBytes(6).toString('hex')}`;
  try { const fd = fs.openSync(t, 'wx', 0o600); fs.writeSync(fd, JSON.stringify(o)); if (isRoot) fs.fchownSync(fd, owner.uid, owner.gid); fs.closeSync(fd); fs.renameSync(t, f); } catch { try { fs.unlinkSync(t); } catch {} }
}
const readData = (n) => { let fd; try { fd = fs.openSync(path.join(DATA, n), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd) : null; } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); } };
let run = { id: '', kind: 'update' };
const progress = (phase, pct, msg, ok = true, v = '') => putData('update-progress.json', { ...run, phase, pct, msg, ok, ver: v, at: new Date().toISOString() });

const sh = (c, a) => spawnSync(c, a, { encoding: 'utf8', timeout: 60000 });
const LABEL = 'com.pcwatch.server', PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
async function stop() {
  const r = MAC ? sh('launchctl', ['bootout', 'system/' + LABEL]) : sh('systemctl', ['stop', 'pcwatch-server']);
  if (!MAC && r.status !== 0) throw new Error('伺服器停不下來：' + (r.stderr || '').trim());
  if (MAC) await sleep(2000);
}
async function start() {
  for (let i = 0; i < 5; i++) {
    const r = MAC ? sh('launchctl', ['bootstrap', 'system', PLIST]) : sh('systemctl', ['start', 'pcwatch-server']);
    if (r.status === 0 || (MAC && sh('launchctl', ['print', 'system/' + LABEL]).status === 0)) return;
    await sleep(3000);
  }
  throw new Error('伺服器服務啟動不了');
}
// health.js 是另一個程序跑，讀的是剛換上的那一份
function healthy(sec, v) { const r = spawnSync(process.execPath, [path.join(SRV, 'health.js'), String(sec), ...(v ? [v] : [])], { encoding: 'utf8', timeout: (sec + 20) * 1000 }); return { ok: r.status === 0, why: (r.stdout || r.stderr || '沒有回應').trim().split('\n').pop() }; }

function begin(from, to) { const fd = fs.openSync(JOURNAL + '.tmp', 'w', 0o600); fs.writeSync(fd, JSON.stringify({ from, to, pid: process.pid, at: Date.now() })); fs.fsyncSync(fd); fs.closeSync(fd); fs.renameSync(JOURNAL + '.tmp', JOURNAL); }
const end = () => fs.rmSync(JOURNAL, { force: true });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function repair() {
  if (!fs.existsSync(JOURNAL)) return false;
  let j = {}; try { j = JSON.parse(fs.readFileSync(JOURNAL, 'utf8')); } catch {}
  if (!interrupted(j, Date.now(), Date.now() - os.uptime() * 1000, alive)) return false;
  if (!fs.existsSync(path.join(PREV, 'server.js'))) { log('更新到一半中斷，但找不到上一版，請重新安裝'); fs.renameSync(JOURNAL, JOURNAL + '.bad'); return false; }
  putBack(PREV, SRV); end();
  const v = ver(SRV); log(`更新到一半中斷，已放回 ${v}`);
  progress('error', 0, `更新到一半中斷（可能停電或關機），已自動放回 ${v}`, false);
  return true;
}
// 更新程式自己意外結束的話，同一時間可能有兩個在跑：用檔案鎖住
function lock() {
  const f = path.join(TOP, 'update.lock');
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); process.on('exit', () => fs.rmSync(f, { force: true })); return; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const p = Number(fs.readFileSync(f, 'utf8')), old = fs.statSync(f).mtimeMs; if (p && p !== process.pid && alive(p) && old > Date.now() - os.uptime() * 1000) throw new Error('另一個更新正在進行，請等它完成');
    fs.rmSync(f, { force: true });
  }
}

async function update() {
  const tmp = path.join(TOP, 'tmp'); let applied = false, bad = '', nv = ''; const cur = ver(SRV);
  try {
    fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { mode: 0o755 });
    progress('download', 10, '下載新版中…'); log(`開始更新（來源：${URL_}）`);
    const r = await fetch(URL_, { headers: { 'User-Agent': 'PCWatch-Updater' }, signal: AbortSignal.timeout(300000) }); if (!r.ok) throw new Error(`下載失敗（${r.status}）`);
    const f = path.join(tmp, 'p.tar.gz'); await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(f));
    progress('extract', 35, '解壓縮、驗證中…');
    const x = path.join(tmp, 'x'); fs.mkdirSync(x); const t = sh('tar', ['-xzf', f, '--no-same-owner', '-C', x]); if (t.status !== 0) throw new Error('解壓縮失敗，檔案可能不完整');
    const root = fs.readdirSync(x).filter((n) => fs.existsSync(path.join(x, n, 'server/server.js')))[0]; if (!root) throw new Error('下載的內容不對：找不到伺服器程式');
    const src = path.join(x, root, 'server'); nv = ver(src); if (!nv || !fs.existsSync(path.join(src, 'run.js')) || !fs.existsSync(path.join(src, 'update-unix.js'))) throw new Error('下載的版本不支援 Linux、macOS 伺服器');
    // 試開：用現在的資料，在暫存資料夾開一次。用伺服器的帳號，不用 root
    progress('extract', 45, '試開新版中…');
    const td = path.join(src, 'data'); fs.rmSync(td, { recursive: true, force: true }); fs.mkdirSync(td, { mode: 0o700 });
    for (const n of ['config.json', 'state.json', 'server.pfx']) { const b = readData(n); if (b) fs.writeFileSync(path.join(td, n), b, { mode: 0o600 }); }
    if (isRoot) for (const n of ['', ...fs.readdirSync(td)]) fs.chownSync(path.join(td, n), owner.uid, owner.gid);
    const s = spawnSync(process.execPath, ['server.js', '--smoke'], { cwd: src, encoding: 'utf8', timeout: 40000, env: { PATH: process.env.PATH }, ...(isRoot ? owner : {}) });
    fs.rmSync(td, { recursive: true, force: true });
    if (s.status !== 0) { bad = '試開失敗：' + ((s.stderr || s.stdout || '超過時間').trim().split('\n').pop()); throw new Error(`新版 ${nv} 沒有套用，${bad}`); }
    // 備份到旁邊，核對過才取代舊的
    const bk = PREV + '.new'; fs.rmSync(bk, { recursive: true, force: true }); fs.mkdirSync(bk); putBack(SRV, bk);
    if (!same(bk, SRV)) throw new Error('備份目前版本失敗，先不更新');
    fs.writeFileSync(path.join(bk, '.ver'), cur); fs.rmSync(PREV, { recursive: true, force: true }); fs.renameSync(bk, PREV);
    progress('apply', 70, '暫停服務、套用新檔…'); log(`已備份 ${cur}，套用 ${nv}`);
    begin(cur, nv); applied = true; await stop(); putBack(src, SRV);
    progress('restart', 90, '重新啟動伺服器，確認看板打得開…'); await start();
    const h = healthy(90, nv); if (!h.ok) { bad = h.why; throw new Error('看板打不開：' + h.why); }
    applied = false; end(); fs.rmSync(path.join(DATA, 'update-bad.json'), { force: true });
    progress('done', 100, `更新完成，版本 ${nv}`, true, nv); log(`更新完成（${nv}）`); return true;
  } catch (e) {
    let m = e.message; log('更新失敗：' + m);
    if (bad) putData('update-bad.json', { ver: nv, why: bad, at: Date.now() });
    if (applied) {
      try { progress('restart', 92, '新版有問題，自動還原上一版中…'); try { await stop(); } catch {} putBack(PREV, SRV); end(); await start(); const h = healthy(90, ''); if (!h.ok) throw new Error('看板還是打不開：' + h.why); m += `。已自動還原到 ${cur}，伺服器照常運作`; log(`已自動還原到 ${cur}`); }
      catch (x) { m += '。自動還原也失敗：' + x.message; log('自動還原失敗：' + x.message); }
    }
    progress('error', 0, '更新失敗：' + m, false); return false;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
function same(a, b) { return fs.readdirSync(a, { withFileTypes: true }).every((e) => { const x = path.join(a, e.name), y = path.join(b, e.name); try { return e.isDirectory() ? same(x, y) : fs.readFileSync(x).equals(fs.readFileSync(y)); } catch { return false; } }) && fs.existsSync(path.join(SRV, 'server.js')); }

async function rollback() {
  try {
    if (!fs.existsSync(path.join(PREV, 'server.js'))) throw new Error('沒有可還原的備份（可能還沒更新過）');
    const v = ver(PREV); progress('apply', 40, '還原上一版中…'); log(`開始還原上一版（${v}）`);
    begin('', v); await stop(); putBack(PREV, SRV); end(); progress('restart', 85, '重新啟動伺服器…'); await start();
    const h = healthy(90, v); if (!h.ok) throw new Error('已換回上一版，但看板還是打不開：' + h.why);
    progress('done', 100, `已還原到上一版（${v}）`, true, v); log('還原完成'); return true;
  } catch (e) { log('還原失敗：' + e.message); progress('error', 0, '還原失敗：' + e.message, false); try { await start(); } catch {} return false; }
}
// 看板送來的申請只看「要做什麼」和編號，其他一概不理
function takeRequest() {
  let r = null, l = []; try { l = fs.readdirSync(REQ).sort(); } catch { return null; }
  for (const n of l) {
    const f = path.join(REQ, n);
    try { const s = fs.lstatSync(f); if (s.isFile() && s.size < 500) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (['update', 'rollback'].includes(j.act)) r = { act: j.act, id: /^[a-z0-9]{1,20}$/.test(j.id) ? j.id : '' }; } } catch {}
    fs.rmSync(f, { recursive: true, force: true });
  }
  return r;
}
(async () => {
  const a = process.argv[2];
  if (a === '--repair') { repair(); return 0; }
  if (a === '--auto') {
    if (repair()) { try { await stop(); } catch {} await start(); }
    const r = takeRequest(); if (!r) return 0;
    run = { id: r.id, kind: r.act };
    try { lock(); } catch (e) { log(e.message); return 0; }
    await (r.act === 'update' ? update() : rollback()); return 0;   // 結果寫在進度檔；結束碼固定 0，系統才不會一直重跑
  }
  if (a !== 'update' && a !== 'rollback') { console.log('用法：update-unix.js update｜rollback｜--auto｜--repair'); return 2; }
  run = { id: '', kind: a }; lock(); repair(); return (await (a === 'update' ? update() : rollback())) ? 0 : 1;
})().then((c) => process.exit(c), (e) => { log('更新程式出錯：' + e.message); process.exit(1); });

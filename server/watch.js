'use strict';
// 看守伺服器：排程每分鐘執行一次就結束。連續 3 次沒回應就重啟，一小時最多 3 次
// 另外，更新換檔到一半斷電時，由它把上一版放回去（這時 server.js 可能已經壞了，所以這裡不用任何別的程式）
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const TASK = 'PCWatch Server', LIMIT = 3, HOUR = 3600000;
const DATA = path.join(__dirname, 'data'), FILE = path.join(DATA, 'watch.json');
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\ufeff/, '')); } catch { return null; } };
const age = (f, now) => { try { return now - fs.statSync(f).mtimeMs; } catch { return Infinity; } };

// 純判斷，方便測試：回傳 { s: 新狀態, act: ''|'restart'|'giveup' }
function decide(s, up, skip, now) {
  s = Object.assign({ fails: 0, restarts: [], stopped: false }, s);
  s.restarts = s.restarts.filter((x) => now - x.at < 30 * 24 * HOUR).slice(-50);
  if (skip) return { s: Object.assign(s, { fails: 0 }), act: '' };
  if (up) return { s: Object.assign(s, { fails: 0, stopped: false }), act: '' };
  s.fails++;
  if (s.fails < 3) return { s, act: '' };
  if (s.restarts.filter((x) => now - x.at < HOUR).length >= LIMIT) { const first = !s.stopped; s.stopped = true; return { s, act: first ? 'giveup' : '' }; }
  s.fails = 0; s.stopped = false;
  return { s, act: 'restart' };
}
const sch = (...a) => spawnSync('schtasks.exe', a, { windowsHide: true, timeout: 20000, encoding: 'utf8' });
function log(t) { try { const f = path.join(DATA, 'watch.log'); if (age(f, 0) !== Infinity && fs.statSync(f).size > 1e6) fs.renameSync(f, f + '.1'); fs.appendFileSync(f, `${new Date().toLocaleString('sv')} ${t}\n`); } catch {} }

// ---------- 更新到一半中斷 ----------
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 記號還在，而且寫記號的更新程式已經不在了（電腦重開過、程式結束，或超過一小時），才算中斷
function interrupted(j, now, boot, isAlive) { return !!j && (!j.at || !j.pid || boot > j.at || now - j.at > HOUR || !isAlive(j.pid)); }
function putBack(from, to) {
  const list = [];
  const walk = (rel) => { for (const e of fs.readdirSync(path.join(from, rel), { withFileTypes: true })) { const r = path.join(rel, e.name); if (!rel && (e.name === 'data' || e.name === '.ver')) continue; if (e.isDirectory()) walk(r); else if (e.isFile() && !e.name.endsWith('.pcwnew')) list.push(r); } };
  walk('');
  list.sort((a, b) => (path.basename(a) === 'version.txt') - (path.basename(b) === 'version.txt'));
  for (const r of list) {
    const d = path.join(to, r), t = `${d}.${process.pid}.pcwnew`, b = fs.readFileSync(path.join(from, r));
    fs.mkdirSync(path.dirname(d), { recursive: true });
    try { if (fs.readFileSync(d).equals(b)) continue; } catch {}
    const fd = fs.openSync(t, 'w'); try { fs.writeSync(fd, b); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.renameSync(t, d); } catch { fs.copyFileSync(t, d); fs.unlinkSync(t); }
  }
}
// 回傳 true：這一輪放回了上一版。做到一半又斷電沒關係，記號還在，下次會再做一遍
function repair(dir, now = Date.now(), boot = Date.now() - os.uptime() * 1000, isAlive = alive) {
  const data = path.join(dir, 'data'), f = path.join(data, 'update-journal.json'), bk = path.join(data, 'backup-prev');
  if (!fs.existsSync(f)) return false;
  const j = read(f) || {};
  if (!interrupted(j, now, boot, isAlive)) return false;
  if (!fs.existsSync(path.join(bk, 'server.js'))) { log('更新到一半中斷，但找不到上一版的備份，請重新下載完整程式覆蓋'); fs.renameSync(f, f + '.bad'); return false; }
  putBack(bk, dir);
  let v = ''; try { v = fs.readFileSync(path.join(bk, '.ver'), 'utf8').trim(); } catch {}
  try { fs.writeFileSync(path.join(data, 'update-progress.json'), JSON.stringify({ id: '', phase: 'error', pct: 0, msg: `更新到一半中斷（可能停電或關機），已自動放回 ${v || '上一版'}`, ok: false, ver: '', at: new Date().toLocaleString('sv').replace(' ', 'T') })); } catch {}
  fs.rmSync(path.join(data, 'update.lock'), { force: true });
  fs.unlinkSync(f);
  log(`更新到一半中斷，已放回 ${v || '上一版'}`);
  return true;
}
// 結束伺服器。卡住的程式不一定會跟著排程結束；確認那個編號真的是 node 才結束它
async function stopServer() {
  sch('/end', '/tn', TASK);
  const pid = read(path.join(DATA, 'server.pid'));
  if (pid && Number.isInteger(pid.pid) && /node\.exe/i.test(spawnSync('tasklist.exe', ['/fi', `PID eq ${pid.pid}`, '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8', timeout: 20000 }).stdout || '')) { try { process.kill(pid.pid); } catch {} }
  await new Promise((x) => setTimeout(x, 2000));
}
async function main() {
  const now = Date.now();
  if (repair(__dirname)) { await stopServer(); sch('/run', '/tn', TASK); return; }
  const skip = age(path.join(DATA, 'update.lock'), now) < 15 * 60000;   // 正在更新，讓更新程式自己處理
  const r = skip ? { up: true } : await require('./health.js').check(10000);
  const { s, act } = decide(read(FILE), r.up, skip, now);
  if (act === 'restart') {
    const q = sch('/query', '/tn', TASK, '/xml');
    if (q.status !== 0 || /<Settings>[\s\S]*<Enabled>false<\/Enabled>/.test(q.stdout || '')) { log('伺服器沒有回應，但排程不存在或被停用，不處理'); return; }
    // 剛當掉的話，原因在 crash.log 最後一筆
    const c = read(path.join(DATA, 'crash.json')), why = c && now - c.at < 10 * 60000 ? '程式出錯：' + c.msg : r.why;
    s.restarts.push({ at: now, why });
    await stopServer();
    const o = sch('/run', '/tn', TASK);
    log(`伺服器沒有回應（${why}），重新啟動${o.status === 0 ? '' : '失敗'}`);
  }
  if (act === 'giveup') log(`一小時內已重啟 ${LIMIT} 次還是沒回應（${r.why}），先停手`);
  try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(s)); fs.renameSync(FILE + '.tmp', FILE); } catch {}
}
module.exports = { decide, interrupted, putBack, repair };
if (require.main === module) main().catch((e) => { log('檢查失敗：' + e.message); process.exitCode = 1; });

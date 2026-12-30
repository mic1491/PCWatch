'use strict';
// 看守伺服器：排程每分鐘執行一次就結束。連續 3 次沒回應就重啟，一小時最多 3 次
const fs = require('fs');
const path = require('path');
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
async function main() {
  const now = Date.now();
  const skip = age(path.join(DATA, 'update.lock'), now) < 15 * 60000;   // 正在更新，讓更新程式自己處理
  const r = skip ? { up: true } : await require('./health.js').check(10000);
  const { s, act } = decide(read(FILE), r.up, skip, now);
  if (act === 'restart') {
    const q = sch('/query', '/tn', TASK, '/xml');
    if (q.status !== 0 || /<Settings>[\s\S]*<Enabled>false<\/Enabled>/.test(q.stdout || '')) { log('伺服器沒有回應，但排程不存在或被停用，不處理'); return; }
    // 剛當掉的話，原因在 crash.log 最後一筆
    const c = read(path.join(DATA, 'crash.json')), why = c && now - c.at < 10 * 60000 ? '程式出錯：' + c.msg : r.why;
    s.restarts.push({ at: now, why });
    sch('/end', '/tn', TASK);
    // 卡住的程式不一定會跟著結束；確認那個編號真的是 node 才結束它
    const pid = read(path.join(DATA, 'server.pid'));
    if (pid && Number.isInteger(pid.pid) && /node\.exe/i.test(spawnSync('tasklist.exe', ['/fi', `PID eq ${pid.pid}`, '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8', timeout: 20000 }).stdout || '')) { try { process.kill(pid.pid); } catch {} }
    await new Promise((x) => setTimeout(x, 2000));
    const o = sch('/run', '/tn', TASK);
    log(`伺服器沒有回應（${why}），重新啟動${o.status === 0 ? '' : '失敗'}`);
  }
  if (act === 'giveup') log(`一小時內已重啟 ${LIMIT} 次還是沒回應（${r.why}），先停手`);
  try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(s)); fs.renameSync(FILE + '.tmp', FILE); } catch {}
}
module.exports = { decide };
if (require.main === module) main().catch((e) => { log('檢查失敗：' + e.message); process.exitCode = 1; });

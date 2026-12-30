'use strict';
// 檢查本機的看板有沒有回應，不依賴 server.js（它壞掉時這支也要能跑）。
// 用法：node health.js [最多等幾秒] [要的版本]；正常結束碼 0
const fs = require('fs');
const path = require('path');
function check(timeout = 10000) {
  return new Promise((resolve) => {
    const DATA = path.join(__dirname, 'data');
    let port = 8787, tls = false;
    try { port = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8').replace(/^\ufeff/, '')).port || 8787; } catch {}
    try { tls = fs.existsSync(path.join(DATA, 'server.pfx')); } catch {}
    if (process.env.PORT) port = +process.env.PORT;
    let done = false; const end = (r) => { if (!done) { done = true; clearTimeout(t); try { rq.destroy(); } catch {} resolve(r); } };
    const t = setTimeout(() => end({ up: false, why: `${timeout / 1000} 秒內沒有回應` }), timeout);
    const rq = require(tls ? 'https' : 'http').get({ host: '127.0.0.1', port, path: '/api/health', rejectUnauthorized: false, agent: false }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; if (b.length > 5000) end({ up: false, why: '回應不正常' }); });
      // 舊版沒有這個網址，會回 401 或 404，也算有在運作
      res.on('end', () => { let v = ''; try { v = JSON.parse(b).ver || ''; } catch {} end(res.statusCode < 500 ? { up: true, ver: v } : { up: false, why: `看板回應錯誤 ${res.statusCode}` }); });
    });
    rq.on('error', (e) => end({ up: false, why: e.code === 'ECONNREFUSED' ? '伺服器程式沒有在執行' : e.message }));
  });
}
module.exports = { check };
if (require.main === module) (async () => {
  const until = Date.now() + (+process.argv[2] || 10) * 1000, want = process.argv[3] || ''; let r;
  do {
    r = await check(8000);
    if (r.up && want && r.ver !== want) r = { up: false, why: r.ver ? `版本是 ${r.ver}，不是 ${want}` : '看不到版本' };
    if (r.up) break;
    await new Promise((s) => setTimeout(s, 1500));
  } while (Date.now() < until);
  console.log(r.up ? 'ok' : r.why); process.exit(r.up ? 0 : 1);
})();

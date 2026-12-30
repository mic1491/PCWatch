'use strict';
// 除錯：看板產生一次性的短網址，有問題的電腦用它執行檢查或貼上錯誤，結果回到看板
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const LIFE = 2 * 3600000, MAX = 50;

module.exports = function debug(ctx) {
  const { state, config, send, readJson, str, logEvent, touch, clientIp, baseUrl, readBuffer } = ctx;
  const S = state.debug = Object.assign({ items: [] }, state.debug);
  let code = '', until = 0, hits = 0;
  const newCode = () => { const cs = 'abcdefghjkmnpqrstuvwxyz23456789'; code = [...crypto.randomBytes(8)].map((b) => cs[b % cs.length]).join(''); until = Date.now() + LIFE; hits = 0; };
  const valid = (c) => !!code && c === code && Date.now() < until;
  const add = (x) => { S.items.unshift(Object.assign({ did: crypto.randomBytes(5).toString('hex'), at: Date.now() }, x)); if (S.items.length > MAX) S.items.length = MAX; touch(); };
  const hide = (t) => { for (const k of [config.agentKey, config.vncPassword]) if (k && k.length >= 6) t = t.split(k).join('（已遮住）'); return t; };

  // 伺服器這邊看到的情形，幫忙判斷識別碼重複、名稱不同等狀況
  function serverSide(id, name, ip) {
    const now = Date.now(), out = [], ms = Object.values(state.machines), t = (m) => (now - (m.lastSeen || 0) < 30000 ? '在線' : '離線，最後 ' + new Date(m.lastSeen || 0).toLocaleString('sv').slice(0, 16));
    const show = (m) => `${m.name}${m.label ? `（${m.label}）` : ''}，群組 ${m.group || '無'}，${t(m)}，agent ${m.agentVer || '?'}`;
    const a = id && state.machines[id];
    out.push(a ? `看板上同識別碼的電腦：${show(a)}` : '看板上沒有這個識別碼');
    if (a && name && String(a.name).toLowerCase() !== name.toLowerCase()) out.push(`★ 名稱對不上：這台叫 ${name}，看板上那台叫 ${a.name}，可能是兩台識別碼相同`);
    const b = ms.filter((m) => m !== a && name && String(m.name).toLowerCase() === name.toLowerCase());
    for (const m of b) out.push(`看板上同名稱、不同識別碼：${show(m)}`);
    out.push(`來源 IP：${ip}；同一個 IP 的電腦：${ms.filter((m) => m.lastIp === ip).map((m) => `${m.name}（${t(m)}）`).join('、') || '沒有'}`);
    out.push(`伺服器版本：${ctx.version()}，現在時間 ${new Date().toLocaleString('sv')}`);
    return out.join('\n');
  }

  // 不用登入的部分：只認短網址裡的代碼，2 小時後失效
  async function pub(req, res, url) {
    const m = /^\/(d|p|u)\/([a-z0-9]{8})$/.exec(url.pathname);
    if (!m) return false;
    if (!valid(m[2])) { send(res, 404, { error: '這個除錯網址已經失效，請到看板「除錯」重新複製' }); return true; }
    if (++hits > 300) { send(res, 429, { error: '太多次了，請到看板重新產生' }); return true; }
    if (req.method === 'POST' && m[1] === 'u') {   // macOS、Linux 送純文字，不用在指令碼裡組 JSON
      const text = hide((await readBuffer(req, 200000)).toString('utf8').replace(/\x00/g, '').slice(0, 60000)).trim(), ip = clientIp(req);
      if (!text) { send(res, 400, { error: '沒有內容' }); return true; }
      const name = str((/^電腦名稱：(.*)$/m.exec(text) || [])[1], 64).trim();
      add({ kind: 'auto', name: name || ip, ip, text: `${text}\n--- 伺服器這邊 ---\n${serverSide(str(req.headers['x-id'], 40), name, ip)}` });
      logEvent('system', '', `收到除錯結果：${name || ip}`);
      send(res, 200, { ok: true }); return true;
    }
    if (req.method === 'POST') {
      const b = await readJson(req, 300000), text = hide(str(b.text, 60000)).trim(), name = str(b.name, 64).trim(), id = str(b.id, 40), ip = clientIp(req);
      if (!text) { send(res, 400, { error: '沒有內容' }); return true; }
      add({ kind: m[1] === 'd' ? 'auto' : 'note', name: name || ip, ip, text: m[1] === 'd' ? `${text}\n--- 伺服器這邊 ---\n${serverSide(id, name, ip)}` : text });
      logEvent('system', '', `收到除錯結果：${name || ip}`);
      send(res, 200, { ok: true }); return true;
    }
    if (m[1] === 'u') {
      const s = fs.readFileSync(path.join(__dirname, 'debug.sh'), 'utf8').replace(/\r/g, '').replace('__POST__', `${baseUrl(req).replace(/[^\w.:/[\]-]/g, '')}/u/${code}`);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(s); return true;
    }
    if (m[1] === 'd') {
      const s = fs.readFileSync(path.join(__dirname, 'debug.ps1'), 'utf8').replace(/^\ufeff/, '').replace('__POST__', `${baseUrl(req).replace(/'/g, '')}/d/${code}`);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(s); return true;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PCWatch 便利貼</title><style>body{font:16px/1.6 system-ui,sans-serif;background:#eef0f7;margin:0;padding:24px;color:#1f2937}main{max-width:640px;margin:auto;background:#fff7cc;border-radius:14px;padding:22px;box-shadow:0 6px 22px #0001}h1{font-size:20px;margin:0 0 6px}input,textarea{width:100%;box-sizing:border-box;font:inherit;padding:10px;border:1px solid #e5d98a;border-radius:9px;background:#fffdf0;margin:6px 0 12px}button{font:inherit;font-weight:700;background:#5156e0;color:#fff;border:0;border-radius:10px;padding:10px 22px}</style><main><h1>PCWatch 便利貼</h1><p>把錯誤訊息貼在這裡，會出現在看板的「除錯」頁。請不要貼密碼。</p><label>這台電腦的名稱<input id="n" maxlength="64"></label><label>錯誤訊息<textarea id="t" rows="12"></textarea></label><button id="b">送出</button> <span id="m" role="status"></span></main><script>b.onclick=async()=>{b.disabled=true;try{const r=await fetch(location.href,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:n.value,text:t.value})}),j=await r.json();m.textContent=r.ok?'已送出':j.error;if(r.ok)t.value=''}catch{m.textContent='送不出去，請再試一次'}b.disabled=false}</script></html>`);
    return true;
  }
  async function api(p, req, res) {
    if (p === '/api/debug' && req.method === 'GET') { if (!valid(code)) newCode(); return send(res, 200, { code, until, base: baseUrl(req), items: S.items }); }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const b = await readJson(req, 300000);
    if (p === '/api/debug/new') { newCode(); return send(res, 200, { ok: true }); }
    if (p === '/api/debug/note') { const t = hide(str(b.text, 60000)).trim(); if (!t) return send(res, 400, { error: '還沒貼內容' }); add({ kind: 'note', name: str(b.name, 64).trim() || '便利貼', ip: '', text: t }); return send(res, 200, { ok: true }); }
    if (p === '/api/debug/del') { S.items = b.all ? [] : S.items.filter((x) => x.did !== b.did); touch(); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'not found' });
  }
  return { api, pub };
};

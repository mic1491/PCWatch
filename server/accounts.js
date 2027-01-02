'use strict';
// 帳號：管理員（全部）、老師（只限指定教室的電腦）。資料放在 config.json 的 accounts
// admin 是主帳號：密碼沿用 config.adminSalt／adminHash，退回舊版時同一組密碼還能登入，所以不能停用或刪除
const crypto = require('crypto');
const qr = require('./qr.js');
const MAIN = 'admin', DAY = 86400000, TTL = 12 * 3600e3, MINPW = 8;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32 = (buf) => { let bits = '', o = ''; for (const x of buf) bits += x.toString(2).padStart(8, '0'); for (let i = 0; i + 5 <= bits.length; i += 5) o += B32[parseInt(bits.slice(i, i + 5), 2)]; return o; };
const unb32 = (s) => { let bits = ''; for (const c of s) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const o = []; for (let i = 0; i + 8 <= bits.length; i += 8) o.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(o); };
function totp(key, step) {
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unb32(key)).update(b).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function create(ctx) {
  const { config, saveConfig, hashPw, checkPw, genPw, send, readJson, str, rand, state, clientIp, getCookie, audit, logEvent, adoptReset } = ctx;
  const sessions = new Map(), fails = new Map();
  const fail = (m, code = 400) => { const e = new Error(m); e.user = code; return e; };
  if (!Array.isArray(config.accounts)) { config.accounts = [{ u: MAIN, name: '管理員', role: 'admin', groups: [], at: Date.now() }]; saveConfig(); }
  if (!config.accounts.some((a) => a.u === MAIN)) config.accounts.unshift({ u: MAIN, name: '管理員', role: 'admin', groups: [], at: Date.now() });
  const find = (u) => config.accounts.find((a) => a.u === u);
  const isMain = (a) => a.u === MAIN;
  const pwOk = (a, pw) => (isMain(a) ? checkPw(pw, config.adminSalt, config.adminHash) : checkPw(pw, a.salt, a.hash));
  const setPw = (a, pw) => { const h = hashPw(pw); if (isMain(a)) { config.adminSalt = h.salt; config.adminHash = h.hash; } else { a.salt = h.salt; a.hash = h.hash; } };

  // ---------- 登入次數限制：同一個 IP 5 次、同一個帳號 20 次，鎖 1 分鐘（帳號放寬，免得有人故意把管理員鎖住） ----------
  const hot = (k, max) => { const f = fails.get(k); return f && Date.now() - f.t < 60000 && f.n >= max; };
  const limited = (ip, u) => hot('i:' + ip, 5) || hot('u:' + u, 20);
  const miss = (ip, u) => { const now = Date.now(); if (fails.size > 5000) for (const [k, f] of fails) if (now - f.t > 60000) fails.delete(k); for (const k of ['i:' + ip, 'u:' + u]) { const f = fails.get(k); fails.set(k, { n: f && now - f.t < 60000 ? f.n + 1 : 1, t: now }); } };
  const clear = (ip, u) => { fails.delete('i:' + ip); fails.delete('u:' + u); };

  // ---------- 登入中 ----------
  function current(req) {
    const sid = getCookie(req, 'pcw_sid'), s = sid && sessions.get(sid);
    if (!s) return null;
    const a = find(s.u);
    if (s.exp < Date.now() || !a || a.off) { end(sid); return null; }
    return a;
  }
  // 一個登入結束（登出、到期、停用、改密碼）：它開著的遠端控制也一起切斷
  function end(sid) { const s = sessions.get(sid); sessions.delete(sid); if (s) closeAll(s); }
  function closeAll(s) { for (const f of [...s.open]) { try { f(); } catch {} } s.open.clear(); }
  function kick(u, keep) { for (const [k, s] of sessions) if (s.u === u && k !== keep) end(k); }
  const onEnd = (req, f) => { const s = sessions.get(getCookie(req, 'pcw_sid')); if (!s) { setImmediate(f); return () => {}; } s.open.add(f); return () => s.open.delete(f); };
  setInterval(() => { const now = Date.now(); for (const [k, s] of sessions) if (s.exp < now) end(k); }, 15000).unref();
  const cookie = (sid, age) => ({ 'Set-Cookie': `pcw_sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}` });

  // 驗證碼前後各放寬 30 秒；同一組不能用第二次。備用碼用過就刪
  function codeOk(a, code) {
    code = String(code || '').replace(/[\s-]/g, '').toLowerCase();
    if (/^\d{6}$/.test(code)) {
      const now = Math.floor(Date.now() / 30000);
      for (const st of [now - 1, now, now + 1]) if (st > (a.totp.last || 0) && totp(a.totp.key, st) === code) { a.totp.last = st; saveConfig(); return true; }
      return false;
    }
    const h = sha(code), i = (a.totp.codes || []).indexOf(h);
    if (i < 0) return false;
    a.totp.codes.splice(i, 1); saveConfig(); return true;
  }
  const NOPE = hashPw('x' + rand(8));
  async function login(req, res) {
    const ip = clientIp(req); let b; try { b = await readJson(req, 10000); } catch { return send(res, 400, { error: 'bad json' }); }
    adoptReset();
    const u = str(b.user, 30).trim().toLowerCase() || MAIN, a = find(u), known = a ? u : '（沒有這個帳號）';   // 有人會把密碼打在帳號欄，所以不記原文
    if (limited(ip, u)) return send(res, 429, { error: '錯誤太多次，請一分鐘後再試' });
    const bad = (why, msg, extra) => { miss(ip, u); logEvent('login-fail', '', '登入失敗', { ip }); audit.add({ u: known, name: a ? a.name : '', ip, act: '登入', info: '', pcs: [], ok: false, err: why }); return send(res, 401, { error: msg, ...extra }); };
    if (!a) { checkPw(String(b.password || ''), NOPE.salt, NOPE.hash); return bad('沒有這個帳號', '帳號或密碼錯誤'); }
    if (!pwOk(a, b.password || '')) return bad('密碼錯誤', '帳號或密碼錯誤');
    if (a.off) return bad('帳號已停用', '這個帳號已停用，請找管理員');
    if (a.totp && a.totp.on) {
      if (!b.code) return send(res, 401, { error: '請輸入手機上的 6 位數驗證碼', need: 'code' });
      if (!codeOk(a, b.code)) return bad('驗證碼錯誤', '驗證碼不對，請等下一組再試', { need: 'code' });
    }
    clear(ip, u);
    const now = Date.now(), sid = rand(24); for (const [k, s] of sessions) if (s.exp < now) end(k);
    sessions.set(sid, { u, exp: now + TTL, ip, open: new Set() }); a.last = now; saveConfig();
    logEvent('login', '', '管理者登入', { ip }); audit.add({ u, name: a.name, ip, act: '登入', info: '', pcs: [], ok: true });
    return send(res, 200, { ok: true }, cookie(sid, TTL / 1000));
  }
  function logout(req, res) {
    const sid = getCookie(req, 'pcw_sid'), a = current(req);
    if (a) audit.add({ u: a.u, name: a.name, ip: clientIp(req), act: '登出', info: '', pcs: [], ok: true });
    end(sid); return send(res, 200, { ok: true }, cookie('', 0));
  }

  // ---------- 老師的範圍 ----------
  const sees = (a, id) => { if (a.role === 'admin') return true; const m = state.machines[id]; return !!(m && m.group && (a.groups || []).includes(m.group)); };

  const me = (a) => ({ u: a.u, name: a.name, role: a.role, groups: a.role === 'admin' ? [] : a.groups || [], must: !!a.must, totp: !!(a.totp && a.totp.on), codes: a.totp && a.totp.on ? a.totp.codes.length : 0, now: Date.now() });
  const view = (a) => ({ u: a.u, name: a.name, role: a.role, groups: a.groups || [], main: isMain(a), off: !!a.off, must: !!a.must, totp: !!(a.totp && a.totp.on), last: a.last || 0, on: [...sessions.values()].filter((s) => s.u === a.u && s.exp > Date.now()).length });
  function needPw(a, req, pw) {
    const ip = clientIp(req); if (limited(ip, a.u)) throw fail('錯誤太多次，請一分鐘後再試', 429);
    if (!pwOk(a, pw || '')) { miss(ip, a.u); throw fail('目前的密碼不對'); }
  }
  const PW_RULE = `密碼要 ${MINPW} 到 200 個字`;
  async function api(p, req, res, a, url) {
    const sid = getCookie(req, 'pcw_sid');
    try {
      if (p === '/api/me' && req.method === 'GET') return send(res, 200, me(a));
      if (p.startsWith('/api/accounts') || p.startsWith('/api/audit')) {
        if (a.role !== 'admin' || a.must) return send(res, 403, { error: '這個功能只有管理員能用' });
        if (p === '/api/accounts' && req.method === 'GET') return send(res, 200, { list: config.accounts.map(view), me: a.u, groups: [...new Set(Object.values(state.machines).map((m) => m.group).filter(Boolean))].sort() });
        if (p === '/api/audit' && req.method === 'GET') { const l = audit.query(url.searchParams, 501); return send(res, 200, { list: l.slice(0, 500), more: l.length > 500, users: config.accounts.map((x) => x.u) }); }
        if (p === '/api/audit.csv' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': "attachment; filename=\"audit.csv\"; filename*=UTF-8''" + encodeURIComponent('操作紀錄.csv') });
          return res.end(audit.csv(audit.query(url.searchParams, 50000)));
        }
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      const b = await readJson(req, 50000);
      if (p === '/api/password') {
        needPw(a, req, b.old); const pw = String(b.new || '');
        if (pw.length < MINPW || pw.length > 200) throw fail(PW_RULE);
        if (pw === String(b.old)) throw fail('新密碼不能和目前的一樣');
        setPw(a, pw); delete a.must; saveConfig(); clear(clientIp(req), a.u); kick(a.u, sid); return send(res, 200, { ok: true });
      }
      if (p === '/api/me/logout-others') { kick(a.u, sid); return send(res, 200, { ok: true }); }
      if (p.startsWith('/api/me/totp-')) {
        if (a.role !== 'admin' || a.must) return send(res, 403, { error: '這個功能只有管理員能用' });
        if (p === '/api/me/totp-new') {
          if (a.totp && a.totp.on) throw fail('已經開啟了');
          const key = b32(crypto.randomBytes(20)); sessions.get(sid).totpKey = key;
          return send(res, 200, { key, svg: qr.svg(`otpauth://totp/PCWatch:${encodeURIComponent(a.u)}?secret=${key}&issuer=PCWatch`), now: Date.now() });
        }
        if (p === '/api/me/totp-on') {
          const key = sessions.get(sid).totpKey; if (!key) throw fail('請重新按一次「開啟」');
          needPw(a, req, b.password);
          const t = { on: true, key, last: 0, codes: [] }, tmp = { totp: t }; if (!/^\d{6}$/.test(String(b.code || '').replace(/\s/g, '')) || !codeOk(tmp, b.code)) { miss(clientIp(req), a.u); throw fail('驗證碼不對。請確認手機和伺服器的時間都是準的，再輸入一次'); }
          const codes = Array.from({ length: 8 }, () => b32(crypto.randomBytes(7)).toLowerCase().slice(0, 10)); t.codes = codes.map(sha);
          a.totp = t; delete sessions.get(sid).totpKey; saveConfig(); kick(a.u, sid); return send(res, 200, { ok: true, codes: codes.map((c) => c.slice(0, 5) + '-' + c.slice(5)) });
        }
        if (p === '/api/me/totp-off') { needPw(a, req, b.password); delete a.totp; saveConfig(); return send(res, 200, { ok: true }); }
      }
      if (p.startsWith('/api/accounts/')) {
        const u = str(b.u, 30).trim().toLowerCase(), x = find(u);
        if (p === '/api/accounts/save') {
          if (b.isNew ? !!x : !x) throw fail(b.isNew ? '這個帳號已經有人用了' : '找不到這個帳號');
          if (b.isNew && !/^[a-z0-9][a-z0-9._-]{1,29}$/.test(u)) throw fail('帳號要 2 到 30 個字，只能用小寫英文、數字、點、減號和底線');
          if (b.isNew && config.accounts.length >= 300) throw fail('帳號太多了');
          const role = b.role === 'admin' ? 'admin' : 'teacher', name = str(b.name, 30).trim() || u, groups = role === 'admin' ? [] : [...new Set((Array.isArray(b.groups) ? b.groups : []).map((g) => str(g, 40)).filter(Boolean))].slice(0, 100);
          if (x && role !== 'admin' && isMain(x)) throw fail('admin 一定要是管理員，不能改成老師');
          if (x && role !== 'admin' && x.u === a.u) throw fail('不能把自己改成老師，請由另一位管理員來改');
          let pw; const y = x || { u, at: Date.now() };
          if (role !== 'admin' && y.totp) delete y.totp;   // 老師沒有驗證碼的設定頁，留著會改不了
          Object.assign(y, { name, role, groups }); if (!x) { pw = genPw(10); setPw(y, pw); y.must = true; config.accounts.push(y); } else if (role !== 'admin') for (const z of sessions.values()) if (z.u === u) closeAll(z);
          saveConfig(); return send(res, 200, { ok: true, password: pw });
        }
        if (!x) throw fail('找不到這個帳號');
        if (p === '/api/accounts/totp-off') { delete x.totp; saveConfig(); return send(res, 200, { ok: true }); }
        if (x.u === a.u) throw fail('不能對自己做這個動作');
        if (isMain(x)) throw fail('admin 是主帳號，不能停用、刪除，也不能由別人重設密碼');
        if (p === '/api/accounts/reset') { const pw = genPw(10); setPw(x, pw); x.must = true; saveConfig(); kick(u); return send(res, 200, { ok: true, password: pw }); }
        if (p === '/api/accounts/off') { if (b.off) x.off = true; else delete x.off; saveConfig(); if (x.off) kick(u); return send(res, 200, { ok: true }); }
        if (p === '/api/accounts/delete') { config.accounts = config.accounts.filter((y) => y !== x); saveConfig(); kick(u); return send(res, 200, { ok: true }); }
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) { if (e.user) return send(res, e.user, { error: e.message }); throw e; }
  }
  const count = () => [...sessions.values()].filter((s) => s.exp > Date.now()).length;
  return { current, login, logout, api, sees, onEnd, find, count };
}
// 老師能傳的檔案：文件、圖片、影音、壓縮檔、課堂作品。沒列出來的一律不行
const DOCS = new Set('doc docx xls xlsx ppt pptx pps ppsx odt ods odp pdf txt rtf csv md jpg jpeg png gif bmp webp svg heic mp3 wav m4a ogg mp4 mov avi wmv mkv webm zip 7z rar psd ai xd blend sb2 sb3 ino html htm css ttf otf srt'.split(' '));
const docOk = (rel) => { const n = String(rel).split('/').pop(), i = n.lastIndexOf('.'); return i > 0 && DOCS.has(n.slice(i + 1).toLowerCase()); };
module.exports = { create, totp, docOk, MAIN };

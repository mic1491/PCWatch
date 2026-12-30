'use strict';
// macOS、Linux 學生端：一行指令安裝、下載程式、版本。程式放在 agent-dist/unix/，有自己的版本檔，
// 只有 agent-unix/ 改過才需要重新編譯（見 agent-unix/build.sh）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const LIFE = 2 * 3600000;
const PLATS = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64'];
// 這些要靠 Windows 才能做；電腦端也會拒絕，這裡先擋下來，看板上馬上看得到原因
const NO = new Set(['maint', 'screenshot', 'deploy', 'vncrelay']);

module.exports = function unix(ctx) {
  const { config, send, safeEq, str, baseUrl } = ctx;
  const DIR = path.join(__dirname, 'agent-dist', 'unix');
  const file = (p) => path.join(DIR, 'pcwatch-agent-' + p);
  const ver = () => { try { return fs.readFileSync(path.join(DIR, 'version.txt'), 'utf8').trim(); } catch { return ''; } };
  const sums = new Map();   // 算一次就好，檔案換過才重算
  function sum(p) {
    const st = fs.statSync(file(p)), k = st.size + '|' + st.mtimeMs, o = sums.get(p);
    if (o && o.k === k) return o.v;
    const v = crypto.createHash('sha256').update(fs.readFileSync(file(p))).digest('hex');
    sums.set(p, { k, v }); return v;
  }
  let code = '', until = 0, hits = 0;
  const newCode = () => { const cs = 'abcdefghjkmnpqrstuvwxyz23456789'; code = [...crypto.randomBytes(12)].map((b) => cs[b % cs.length]).join(''); until = Date.now() + LIFE; hits = 0; };
  function sendBin(res, p) {
    if (!PLATS.includes(p) || !fs.existsSync(file(p))) return send(res, 404, { error: 'no file' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file(p)).size, 'X-Sha256': sum(p), 'Cache-Control': 'no-store' });
    const rs = fs.createReadStream(file(p)); rs.on('error', () => res.destroy()); res.on('close', () => rs.destroy()); rs.pipe(res);
  }
  // 不用登入：只認短網址裡的代碼。指令碼裡有電腦端金鑰，所以代碼兩小時就失效
  function pub(req, res, url) {
    const m = /^\/i\/([a-z0-9]{12})(?:\/([a-z0-9-]+))?$/.exec(url.pathname);
    if (!m) return false;
    if (!code || m[1] !== code || Date.now() > until) { send(res, 404, { error: 'expired' }); return true; }
    if (++hits > 2000) { send(res, 429, { error: 'too many' }); return true; }
    if (m[2]) { sendBin(res, m[2]); return true; }
    const q = (v) => String(v || '').replace(/[^\w.:/[\]-]/g, '');   // 要放進單引號裡，只留網址和金鑰會用到的字
    const have = PLATS.filter((p) => fs.existsSync(file(p)));
    const s = fs.readFileSync(path.join(__dirname, 'unix-install.sh'), 'utf8').replace(/\r/g, '')
      .replace('__SERVER__', q(baseUrl(req))).replace('__CODE__', code).replace('__KEY__', q(config.agentKey)).replace('__PIN__', global.__scheme === 'https' ? q(config.pin) : '')
      .replace('__SUMS__', have.map((p) => `${p}) w=${sum(p)} ;;`).join(' ') + ' *) w= ;;');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(s);
    return true;
  }
  // 電腦端自動更新用
  function agentFile(req, res, url) {
    if (!safeEq(req.headers['x-agent-key'], config.agentKey)) return send(res, 401, { error: 'bad key' });
    return sendBin(res, str(url.searchParams.get('plat'), 20));
  }
  function api(p, req, res) {
    if (p === '/api/unix/new' && req.method === 'POST') newCode();
    else if (p !== '/api/unix' || req.method !== 'GET') return send(res, 404, { error: 'not found' });
    if (!code || Date.now() > until - 600000) newCode();
    return send(res, 200, { code, until, base: baseUrl(req), ver: ver(), ready: !!ver() && PLATS.every((x) => fs.existsSync(file(x))) });
  }
  return { pub, api, agentFile, ver, NO };
};

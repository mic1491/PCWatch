'use strict';
// 備份與還原：每天備份到 data/backup，另外可加密後寄到信箱
// 備份檔是一般的 .tar.gz；加密的 .pcwbak 前面多了檔頭（AES-256-GCM，金鑰由密碼用 scrypt 算出）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const net = require('net');
const tls = require('tls');
const os = require('os');
const crypto = require('crypto');

const CORE = ['config.json', 'state.json', 'usage.json', 'events.log', 'events.log.1', 'server.pfx'];
const AUDIT = /^audit-\d{6}\.log$/;     // 操作紀錄，每月一個
const NAME_RE = /^pcwatch-(\d{8})-(\d{6})(-before|-update)?\.tar\.gz$/;
const CLASS_RE = /^class\/[\w-]{8,30}$/;
const MAGIC = Buffer.from('PCWBK1\n');
const KEEP_DAYS = 14, KEEP_MONTHS = 6, KEEP_OTHER = 5, KEEP_LAST = 5;
const MAIL_MAX = 17 * 1048576;       // 信件編碼後會變大三成多，一般信箱上限 25MB
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const fail = (m) => { const e = new Error(m); e.user = true; return e; };

// 先寫到暫存檔並確實存到硬碟，再換上去；斷電時不會留下寫一半的檔案
function atomicWrite(file, data) {
  const tmp = file + '.tmp', fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

// ---------- 打包 ----------
function tarHeader(name, size, mtime) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100); h.write('0000600\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write(Math.floor(mtime / 1000).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148); h.write('0', 156); h.write('ustar\x0000', 257, 'latin1');
  let s = 0; for (const c of h) s += c;
  h.write(s.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
function pack(files) {
  const now = Date.now(), parts = [];
  for (const [name, buf] of files) { parts.push(tarHeader(name, buf.length, now), buf); if (buf.length % 512) parts.push(Buffer.alloc(512 - buf.length % 512)); }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}
function unpack(gz) {
  let t; try { t = zlib.gunzipSync(gz, { maxOutputLength: 600 * 1048576 }); } catch { throw fail('備份檔打不開，可能不完整'); }
  const out = new Map();
  for (let o = 0; o + 512 <= t.length;) {
    const h = t.subarray(o, o + 512); if (!h[0]) break;
    const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, ''), size = parseInt(h.toString('latin1', 124, 135), 8);
    if (!(size >= 0) || o + 512 + size > t.length) throw fail('備份檔不完整');
    out.set(name, Buffer.from(t.subarray(o + 512, o + 512 + size)));
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
// 還原前的檢查：每個檔案都要和清單對得上，而且只接受認得的檔名
function verify(gz) {
  const f = unpack(gz);
  let m; try { m = JSON.parse(f.get('manifest.json').toString('utf8')); } catch { throw fail('這不是 PCWatch 的備份檔'); }
  if (!m || m.app !== 'PCWatch' || !m.files) throw fail('這不是 PCWatch 的備份檔');
  f.delete('manifest.json');
  if (Object.keys(m.files).length !== f.size) throw fail('備份檔內容和清單不符');
  for (const [n, b] of f) {
    if (!CORE.includes(n) && !AUDIT.test(n) && !CLASS_RE.test(n)) throw fail('備份檔裡有不該有的檔案');
    if (m.files[n] !== sha(b)) throw fail('備份檔內容和清單不符，可能被改過');
  }
  let cfg, st;
  try { cfg = JSON.parse(f.get('config.json').toString('utf8').replace(/^\ufeff/, '')); st = JSON.parse(f.get('state.json').toString('utf8')); } catch { throw fail('備份檔裡的設定讀不出來'); }
  if (!cfg.agentKey || !cfg.adminHash || !st || typeof st.machines !== 'object') throw fail('備份檔裡的設定不完整');
  return { files: f, info: { at: m.at, ver: m.ver, machines: Object.keys(st.machines).length } };
}

// ---------- 加密 ----------
const makeKey = (pw, salt = crypto.randomBytes(16)) => ({ salt: salt.toString('hex'), key: crypto.scryptSync(String(pw), salt, 32).toString('hex') });
function encrypt(buf, k) {
  const iv = crypto.randomBytes(12), head = Buffer.concat([MAGIC, Buffer.from(k.salt, 'hex'), iv]);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(k.key, 'hex'), iv); c.setAAD(head);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([head, c.getAuthTag(), body]);
}
const isEnc = (b) => b.length > 60 && b.subarray(0, MAGIC.length).equals(MAGIC);
function decrypt(b, pw) {
  const p = MAGIC.length, head = b.subarray(0, p + 28), salt = b.subarray(p, p + 16), iv = b.subarray(p + 16, p + 28);
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(makeKey(pw, salt).key, 'hex'), iv);
  d.setAAD(head); d.setAuthTag(b.subarray(p + 28, p + 44));
  try { return Buffer.concat([d.update(b.subarray(p + 44)), d.final()]); } catch { throw fail('備份密碼不對，或檔案已損壞'); }
}

// ---------- 寄信（SMTP，一定要加密連線） ----------
function sendMail(o) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', wait = null, done = false, step = '連線';
    const end = (e) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch {} e ? reject(e) : resolve(); };
    const timer = setTimeout(() => end(new Error(`寄信逾時（${step}），可能是學校網路擋住寄信`)), 180000);
    const why = (e) => new Error(/ENOTFOUND|EAI_AGAIN/.test(e.code) ? '找不到寄信主機' : /ECONN|EHOST|ENET|ETIMEDOUT/.test(e.code) ? '連不上寄信主機，可能是學校網路擋住寄信' : /CERT|SELF_SIGNED|ALTNAME/.test(e.code) ? '寄信主機的憑證有問題，已停止' : `${step}失敗：${e.message}`);
    const bind = () => {
      sock.setEncoding('utf8');
      sock.on('data', (d) => {
        buf += d; if (buf.length > 100000) return end(new Error('寄信主機回應異常'));
        const m = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/.exec(buf);
        if (m && wait) { const w = wait, t = buf; wait = null; buf = ''; w(+m[1], t); }
      });
      sock.on('error', (e) => end(why(e))); sock.on('close', () => end(new Error(`寄信主機中斷連線（${step}）`)));
    };
    const cmd = (line, ok, name) => new Promise((res) => {
      step = name; wait = (code, text) => {
        if (ok.includes(code)) return res(text);
        end(new Error(code === 535 || code === 534 ? '寄信帳號或應用程式密碼不對' : `${name}被拒絕：${text.trim().slice(0, 200)}`));
      };
      if (line !== null) sock.write(line + '\r\n');
    });
    const b64 = (s) => Buffer.from(s).toString('base64'), wrap = (s) => s.replace(/.{76}/g, '$&\r\n');
    const run = async () => {
      const host = os.hostname().replace(/[^\w.-]/g, '') || 'pcwatch';
      await cmd(null, [220], '連線');
      let ehlo = await cmd('EHLO ' + host, [250], '連線');
      if (!sock.encrypted) {
        if (!/STARTTLS/i.test(ehlo)) return end(new Error('寄信主機不支援加密連線，為了安全不寄'));
        await cmd('STARTTLS', [220], '加密連線');
        const raw = sock; raw.removeAllListeners(); buf = '';
        sock = tls.connect({ socket: raw, servername: o.host }); bind();
        await new Promise((r) => sock.once('secureConnect', r));
        await cmd('EHLO ' + host, [250], '連線');
      }
      await cmd('AUTH PLAIN ' + b64(`\0${o.user}\0${o.pass}`), [235], '登入');
      await cmd(`MAIL FROM:<${o.user}>`, [250], '寄件人');
      await cmd(`RCPT TO:<${o.to}>`, [250, 251], '收件人');
      await cmd('DATA', [354], '傳送');
      const bd = 'pcw' + crypto.randomBytes(12).toString('hex');
      const msg = [`From: =?utf-8?B?${b64('PCWatch')}?= <${o.user}>`, `To: <${o.to}>`, `Subject: =?utf-8?B?${b64(o.subject)}?=`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${bd}@${host}>`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${bd}"`, '',
        '--' + bd, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap(b64(o.text))];
      if (o.file) msg.push('--' + bd, `Content-Type: application/octet-stream; name="${o.name}"`, `Content-Disposition: attachment; filename="${o.name}"`, 'Content-Transfer-Encoding: base64', '', wrap(o.file.toString('base64')));
      msg.push(`--${bd}--`, '.');
      await cmd(msg.join('\r\n'), [250], '傳送');
      try { sock.write('QUIT\r\n'); } catch {}
      end();
    };
    sock = o.port === 465 ? tls.connect({ host: o.host, port: o.port, servername: o.host }) : net.connect({ host: o.host, port: o.port });
    bind(); run().catch(end);
  });
}

// ---------- 啟動時：套用還原、救回損壞的檔案（要在讀設定之前呼叫） ----------
const localList = (dir) => { try { return fs.readdirSync(dir).filter((n) => NAME_RE.test(n)).sort().reverse(); } catch { return []; } };
function prepare(DATA) {
  const dir = path.join(DATA, 'backup'), pend = path.join(DATA, 'restore-pending'), notes = [];
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(pend + '.tmp', { recursive: true, force: true });
  if (fs.existsSync(path.join(pend, 'ok'))) {
    // 中途斷電也沒關係：做完才刪掉來源，下次啟動會從頭再做一次
    fs.mkdirSync(path.join(DATA, 'class'), { recursive: true });
    for (const n of CORE) {
      const src = path.join(pend, n), dst = path.join(DATA, n);
      if (fs.existsSync(src)) atomicWrite(dst, fs.readFileSync(src)); else fs.rmSync(dst, { force: true });
    }
    // 操作紀錄只補不蓋：現有的比較長就留著，還原不會把紀錄洗掉
    for (const n of fs.readdirSync(pend).filter((x) => AUDIT.test(x))) { const src = path.join(pend, n), dst = path.join(DATA, n); if (!fs.existsSync(dst) || fs.statSync(dst).size < fs.statSync(src).size) atomicWrite(dst, fs.readFileSync(src)); }
    for (const n of fs.existsSync(path.join(pend, 'class')) ? fs.readdirSync(path.join(pend, 'class')) : []) atomicWrite(path.join(DATA, 'class', n), fs.readFileSync(path.join(pend, 'class', n)));
    const at = fs.readFileSync(path.join(pend, 'ok'), 'utf8');
    fs.rmSync(pend, { recursive: true, force: true });
    notes.push({ ok: true, text: `已還原成 ${at} 的備份` });
  }
  const good = (n, t) => { try { const o = JSON.parse(t.replace(/^\ufeff/, '')); return !!o && typeof o === 'object' && !Array.isArray(o) && (n === 'config.json' ? !!o.agentKey : true); } catch { return false; } };
  for (const n of ['config.json', 'state.json']) {
    const f = path.join(DATA, n);
    if (!fs.existsSync(f) || good(n, fs.readFileSync(f, 'utf8'))) continue;
    const keep = n.replace('.json', `.bad-${stamp(new Date())}.json`), label = n === 'config.json' ? '設定檔' : '資料檔';
    fs.copyFileSync(f, path.join(DATA, keep));
    let from = '';
    for (const b of localList(dir).sort((x, y) => /-before/.test(x) - /-before/.test(y))) {   // 還原前留的那份放最後才用
      try { const v = verify(fs.readFileSync(path.join(dir, b))); atomicWrite(f, v.files.get(n)); from = v.info.at; break; } catch {} }
    if (from) notes.push({ text: `${label}損壞，已自動換成 ${new Date(from).toLocaleString('sv').slice(0, 16)} 的備份。壞掉的檔案留在 data/${keep}` });
    else if (n === 'config.json') throw new Error(`設定檔 data/config.json 損壞，也沒有備份可用。請把備份檔裡的 config.json 放回去再啟動（壞掉的留在 ${keep}）`);
    else { fs.rmSync(f); notes.push({ text: `${label}損壞，也沒有備份可用，改用空白資料。壞掉的檔案留在 data/${keep}，請先不要刪` }); }
    console.error(notes[notes.length - 1] && notes[notes.length - 1].text);
  }
  return notes;
}

// ---------- 主功能 ----------
function create(ctx) {
  const { DATA, config, saveConfig, flush, freeze, send, readJson, str, logEvent, version, extraFiles, readBuffer, restart, notes } = ctx;
  const DIR = path.join(DATA, 'backup'), LAST = path.join(DIR, 'last.json');
  const B = config.backup = Object.assign({ time: '12:30', key: null, mail: null }, config.backup);
  let last = { ok: 0, err: '', mail: 0, mailErr: '', mailTry: 0 }, busy = false, tryAt = 0;
  try { last = Object.assign(last, JSON.parse(fs.readFileSync(LAST, 'utf8'))); } catch {}
  const saveLast = () => { try { atomicWrite(LAST, JSON.stringify(last)); } catch {} };

  function build(withExtra = true) {
    flush();
    const files = [];
    for (const n of [...CORE, ...fs.readdirSync(DATA).filter((x) => AUDIT.test(x)).sort()]) { const f = path.join(DATA, n); if (fs.existsSync(f)) files.push([n, fs.readFileSync(f)]); }
    if (withExtra) for (const fid of extraFiles()) { const f = path.join(DATA, 'class', fid); if (fs.existsSync(f) && fs.statSync(f).size < 20 * 1048576) files.push(['class/' + fid, fs.readFileSync(f)]); }
    const m = { app: 'PCWatch', ver: version(), at: new Date().toISOString(), files: Object.fromEntries(files.map(([n, b]) => [n, sha(b)])) };
    return pack([['manifest.json', Buffer.from(JSON.stringify(m, null, 1))], ...files]);
  }
  function prune() {
    const l = localList(DIR), keep = new Set(), days = new Set(), months = new Set(); let other = 0, recent = 0;
    for (const n of l) {
      const [, d, , kind] = NAME_RE.exec(n);
      if (kind) { if (other++ < KEEP_OTHER) keep.add(n); continue; }
      if (recent++ < KEEP_LAST) keep.add(n);
      if (!days.has(d) && days.size < KEEP_DAYS) { days.add(d); keep.add(n); }
      const mo = d.slice(0, 6); if (!months.has(mo) && months.size < KEEP_MONTHS) { months.add(mo); keep.add(n); }
    }
    for (const n of l) if (!keep.has(n)) { try { fs.unlinkSync(path.join(DIR, n)); } catch {} }
  }
  function run(kind = '') {
    const buf = build(); verify(buf);   // 存之前先確定這份還原得回來
    let d = new Date(); while (fs.existsSync(path.join(DIR, `pcwatch-${stamp(d)}${kind}.tar.gz`))) d = new Date(+d + 1000);
    const name = `pcwatch-${stamp(d)}${kind}.tar.gz`;
    atomicWrite(path.join(DIR, name), buf);
    last.ok = Date.now(); last.err = ''; saveLast(); prune();
    return name;
  }
  const mailReady = () => !!(B.key && B.mail && B.mail.on && B.mail.to && B.mail.user && B.mail.pass);
  async function mail(test) {
    if (!B.key) throw fail('請先設定備份密碼');
    if (!B.mail || !B.mail.to || !B.mail.user || !B.mail.pass) throw fail('寄信資料還沒填完');
    let buf = build(); if (buf.length > MAIL_MAX) buf = build(false);
    if (buf.length > MAIL_MAX) throw fail(`備份有 ${Math.round(buf.length / 1048576)}MB，太大寄不出去`);
    const d = new Date(), t = d.toLocaleString('sv').slice(0, 16);
    await sendMail(Object.assign({}, B.mail, {
      subject: `PCWatch 備份 ${t}`, name: `pcwatch-${stamp(d)}.pcwbak`, file: encrypt(buf, B.key),
      text: `這是 PCWatch 伺服器在 ${t} 自動寄出的備份${test ? '（手動寄送）' : ''}。\n\n附件已加密，要用你設定的備份密碼才能打開。\n還原方式：看板「備份」頁 → 用備份檔還原 → 選這個附件 → 輸入備份密碼。\n`,
    }));
    last.mail = Date.now(); last.mailErr = ''; saveLast();
  }
  const lastDue = (now) => { const [h, m] = B.time.split(':').map(Number), d = new Date(now); d.setHours(h, m, 0, 0); if (d > now) d.setDate(d.getDate() - 1); return +d; };
  const gap = () => ({ week: 6.5, month: 29 }[B.mail && B.mail.freq] || 0) * 86400000;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      if (last.ok < lastDue(new Date(now)) && now - tryAt > 3600000) {
        tryAt = now;
        try { run(); logEvent('system', '', '自動備份完成'); } catch (e) { last.err = e.message; saveLast(); console.error('備份失敗', e.message); }
      }
      if (mailReady() && last.mail < lastDue(new Date(now)) && now - last.mail > gap() && now - last.mailTry > 3600000) {
        last.mailTry = now; saveLast();
        try { await mail(); logEvent('system', '', '備份已寄出'); } catch (e) { last.mailErr = e.message; saveLast(); logEvent('system', '', '備份寄送失敗：' + e.message); }
      }
    } finally { busy = false; }
  }
  setTimeout(() => tick().catch(() => {}), 30000).unref(); setInterval(() => tick().catch(() => {}), 60000).unref();

  function restore(gz) {
    const v = verify(gz);
    run('-before');
    const pend = path.join(DATA, 'restore-pending'), tmp = pend + '.tmp';
    fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(pend, { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, 'class'), { recursive: true });
    for (const [n, b] of v.files) atomicWrite(path.join(tmp, n), b);
    atomicWrite(path.join(tmp, 'ok'), new Date(v.info.at).toLocaleString('sv').slice(0, 16));
    logEvent('system', '', `還原備份（${new Date(v.info.at).toLocaleString('sv').slice(0, 16)}）`);
    fs.renameSync(tmp, pend);
    freeze();   // 從這裡開始不再存檔，免得舊資料蓋回去
    return { ok: true, info: v.info, auto: restart() };
  }

  function warn() {
    const w = notes.map((n) => ({ ok: !!n.ok, text: n.text }));
    if (last.err) w.push({ text: '自動備份失敗：' + last.err });
    if (B.mail && B.mail.on && last.mailErr) w.push({ text: '備份寄送失敗：' + last.mailErr });
    return w;
  }
  const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
  async function api(p, req, res, url) {
    try {
      if (p === '/api/backup' && req.method === 'GET') {
        const m = B.mail || {};
        return send(res, 200, {
          time: B.time, hasKey: !!B.key, last: { ok: last.ok, err: last.err, mail: last.mail, mailErr: last.mailErr },
          mail: { on: !!m.on, to: m.to || '', user: m.user || '', host: m.host || 'smtp.gmail.com', port: m.port || 465, freq: m.freq || 'day', hasPass: !!m.pass },
          list: localList(DIR).map((n) => { const x = NAME_RE.exec(n), t = x[1] + x[2]; return { name: n, at: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)}`, kind: x[3] || '', size: fs.statSync(path.join(DIR, n)).size }; }),
        });
      }
      const pick = (n) => { n = str(n, 60); if (!NAME_RE.test(n) || !fs.existsSync(path.join(DIR, n))) throw fail('找不到這份備份'); return path.join(DIR, n); };
      if (p === '/api/backup/download' && req.method === 'GET') {
        const f = pick(url.searchParams.get('name')); if (!B.key) throw fail('請先設定備份密碼，下載的檔案才會加密');
        const out = encrypt(fs.readFileSync(f), B.key);
        logEvent('system', '', '下載備份 ' + path.basename(f));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': out.length, 'Content-Disposition': `attachment; filename="${path.basename(f).replace('.tar.gz', '.pcwbak')}"` });
        return res.end(out);
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      if (p === '/api/backup/restore-upload') {
        let b; try { b = await readBuffer(req, 200 * 1048576); } catch { throw fail('檔案太大'); }
        if (isEnc(b)) { let pw = ''; try { pw = decodeURIComponent(req.headers['x-backup-pass'] || ''); } catch {} if (!pw) throw fail('這份有加密，請輸入備份密碼'); b = decrypt(b, pw); }
        return send(res, 200, restore(b));
      }
      const b = await readJson(req, 100000);
      if (p === '/api/backup/run') return send(res, 200, { ok: true, name: run() });
      if (p === '/api/backup/restore') return send(res, 200, restore(fs.readFileSync(pick(b.name))));
      if (p === '/api/backup/ack') { notes.length = 0; return send(res, 200, { ok: true }); }
      if (p === '/api/backup/password') {
        const pw = String(b.password || ''); if (pw.length < 8 || pw.length > 200) throw fail('備份密碼至少 8 個字');
        B.key = makeKey(pw); saveConfig(); logEvent('system', '', '設定備份密碼'); return send(res, 200, { ok: true });
      }
      if (p === '/api/backup/settings') {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) throw fail('時間不對');
        const m = b.mail || {}, old = B.mail || {}, n = { on: !!m.on, to: str(m.to, 200).trim(), user: str(m.user, 200).trim(), host: str(m.host, 100).trim().toLowerCase() || 'smtp.gmail.com', port: parseInt(m.port, 10) || 465, freq: ['day', 'week', 'month'].includes(m.freq) ? m.freq : 'day', pass: old.pass || '' };
        if (!/^[a-z0-9.-]+$/.test(n.host) || !(n.port > 0 && n.port < 65536)) throw fail('寄信主機或連接埠不對');
        for (const [k, t] of [['to', '收件信箱'], ['user', '寄信帳號']]) if (n[k] && !EMAIL.test(n[k])) throw fail(`${t}不對`);
        // 換了帳號或主機就不沿用舊密碼，免得把密碼送到別的主機
        if (old.user !== n.user || old.host !== n.host || old.port !== n.port) n.pass = '';
        if (m.pass) n.pass = str(m.pass, 200).replace(/\s+/g, '');
        if (n.on) { if (!B.key) throw fail('要寄出備份，請先設定備份密碼'); if (!n.to || !n.user || !n.pass) throw fail('請把收件信箱、寄信帳號和應用程式密碼填完'); }
        B.time = b.time; B.mail = n; last.mailErr = ''; last.mailTry = 0; saveLast(); saveConfig();
        return send(res, 200, { ok: true });
      }
      if (p === '/api/backup/mail') { try { await mail(true); } catch (e) { if (!e.user) { last.mailErr = e.message; saveLast(); } throw fail(e.message); } logEvent('system', '', '備份已手動寄出'); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'not found' });
    } catch (e) { if (e.user) return send(res, 400, { error: e.message }); throw e; }
  }
  return { api, run, warn, last: () => last };
}
module.exports = { prepare, create, atomicWrite, verify, encrypt, decrypt, makeKey, sendMail };

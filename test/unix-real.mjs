// 在真的 Linux（systemd）或 macOS（launchd）上安裝伺服器，再測更新、退回、中斷、移除。
// 會改動這台電腦的系統服務，所以只准在 GitHub 的測試機上跑：sudo node test/unix-real.mjs
import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net'; import os from 'node:os'; import { spawnSync, spawn } from 'node:child_process'; import { ROOT, copyServer, startServer, sleep, freePort } from './lib.mjs';
if (process.env.GITHUB_ACTIONS !== 'true' || process.platform === 'win32' || process.getuid() !== 0) { console.log('只能在 GitHub 的測試機上用 root 跑'); process.exit(2); }
const MAC = process.platform === 'darwin', D = '/opt/pcwatch-server', S = D + '/server', B = 'http://127.0.0.1:8787', VER = fs.readFileSync(path.join(ROOT, 'server/agent-dist/version.txt'), 'utf8').split(/\r?\n/)[0];
const enc = (s) => String(s).slice(-3000).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A'); let bad = 0; const rep = [];
const ok = (n, c, more = '') => { rep.push((c ? '✅ ' : '❌ ') + n); console.log((c ? 'ok - ' : 'not ok - ') + n); if (!c) { bad++; console.log(`::error title=${n}::${enc(more)}`); } return c; };
const sh = (c, env = {}) => new Promise((r) => { const p = spawn('sh', ['-c', c], { env: { ...process.env, ...env } }); let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); p.on('exit', (code) => r({ code, o })); });
const until = async (sec, fn) => { const t = Date.now(); while (Date.now() - t < sec * 1000) { try { const v = await fn(); if (v) return v; } catch {} await sleep(500); } return null; };
const ver = async () => (await (await fetch(B + '/api/health', { signal: AbortSignal.timeout(4000) })).json()).ver, is = (v) => until(120, async () => (await ver()) === v);
const logs = async () => (await sh('pcwatch-server log')).o; let ck = '';
const api = async (p, b) => { const r = await fetch(B + p, { method: b ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie: ck }, body: b ? JSON.stringify(b) : undefined }), c = r.headers.get('set-cookie'); if (c) ck = c.split(';')[0]; const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
const W = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pcw-web-'));
const pkg = (n, v, fn) => { const d = path.join(W, n, 'PCWatch-main'), s = path.join(d, 'server'); fs.cpSync(path.join(ROOT, 'server'), s, { recursive: true, filter: (f) => !/server\/data(\/|$)/.test(f) }); if (v) fs.writeFileSync(path.join(s, 'agent-dist/version.txt'), v + '\n2026-01-01\n'); if (fn) fn(s); spawnSync('tar', ['-czf', path.join(W, n + '.tgz'), '-C', path.join(W, n), 'PCWatch-main']); };
const web = http.createServer((q, s) => { const f = path.join(W, path.basename(q.url)); fs.existsSync(f) ? fs.createReadStream(f).pipe(s) : s.writeHead(404).end(); }), wp = await freePort(); await new Promise((r) => web.listen(wp, '127.0.0.1', r));
const url = (n) => `http://127.0.0.1:${wp}/${n}.tgz`, use = (n) => fs.writeFileSync(D + '/update.json', JSON.stringify({ url: url(n) })), prog = () => JSON.parse(fs.readFileSync(S + '/data/update-progress.json', 'utf8'));
const pid = () => JSON.parse(fs.readFileSync(S + '/data/server.pid')).pid, waitUpd = (re) => until(240, () => { const p = prog(); return ['done', 'error'].includes(p.phase) && re.test(p.msg) && p; });
try {
  pkg('now'); pkg('good', '9.1.0'); pkg('syntax', '9.2.0', (d) => fs.appendFileSync(d + '/server.js', '\nif ( {')); pkg('hang', '9.3.0', (d) => { const f = d + '/server.js'; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('} else server.listen(PORT, () => {', '} else setInterval(() => {}, 1000); if (0) server.listen(PORT, () => {')); });
  let r = await sh(`sh ${ROOT}/server/install-unix.sh`, { PCWATCH_URL: url('now') }); const pw = (/管理密碼：(\S+)/.exec(r.o) || [])[1];
  ok('一行指令安裝完成', r.code === 0 && pw && /安裝完成/.test(r.o), r.o); console.log(r.o.replace(pw, '***')); ok('看板打得開', (await ver()) === VER);
  await api('/api/login', { user: 'admin', password: pw }); ok('用顯示的密碼登入', (await api('/api/me')).u === 'admin');
  const u1 = (await sh(`ps -o user= -p ${pid()}`)).o.trim(); ok('伺服器不是用 root 執行', /pcwatch/.test(u1), u1);
  ok('專用帳號改不了程式', (await sh(`${MAC ? 'sudo -u _pcwatch' : 'runuser -u pcwatch --'} sh -c 'echo x >> ${S}/server.js'`)).code !== 0);
  ok('資料夾別人讀不到', (fs.statSync(S + '/data').mode & 0o77) === 0);
  const key = JSON.parse(fs.readFileSync(S + '/data/config.json')).agentKey; ok('紀錄裡沒有金鑰', !(await logs()).includes(key));
  const H = await api('/api/host'); ok('伺服器頁讀得到硬碟、處理器', H.disks.some((d) => d.home && d.size > 0) && H.live.memTotal > 0, JSON.stringify(H).slice(0, 1500)); console.log(`::notice title=伺服器頁::${enc(H.host.os + '\n' + H.checks.map((c) => `${c.st} ${c.name} ${c.text}`).join('\n'))}`);
  const sync = (id) => fetch(B + '/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': key }, body: JSON.stringify({ id, name: id.toUpperCase(), av: '0.0.1', stat: { cpu: 1 }, inv: { nics: [{ name: 'eth', mac: '02:00:00:00:00:01', ip: '127.0.0.1' }] } }) });
  await sync('pc1'); ok('學生端連得上', (await api('/api/state')).machines.some((m) => m.id === 'pc1'));
  const z = await fetch(B + '/api/setup/package', { headers: { cookie: ck } }), zb = Buffer.from(await z.arrayBuffer()), zf = W + '/s.zip'; fs.writeFileSync(zf, zb); const zl = (await sh(`unzip -l ${zf}`)).o; ok('做得出 Windows 學生端安裝包', z.status === 200 && /agent\.ps1/.test(zl) && /install\.ps1/.test(zl) && /UltraVNC/.test(zl), zl);
  // 遠端控制：這台自己當一台「電腦」，看資料有沒有來回
  const vs = net.createServer((s) => { s.on('error', () => {}); s.on('data', (d) => s.write(d)); }); if (await new Promise((q) => { vs.once('error', () => q(false)); vs.listen(5900, '127.0.0.1', () => q(true)); })) {
    const got = await new Promise((q) => { const t = setTimeout(() => q(''), 15000); http.get(B + '/api/vnc?id=pc1', { headers: { cookie: ck, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } }).on('upgrade', (a, s, h) => { s.on('error', () => {}); let b = h; s.on('data', (d) => { b = Buffer.concat([b, d]); if (b.includes('ABC')) { clearTimeout(t); s.destroy(); q('ABC'); } }); setTimeout(() => s.write(Buffer.from([0x82, 0x83, 0, 0, 0, 0, 65, 66, 67])), 500); }).on('response', (a) => q('狀態 ' + a.statusCode)).on('error', (e) => q(e.message)); });
    ok('遠端控制的資料能來回', got === 'ABC', got); vs.close();
  } else console.log('::notice::5900 埠被占用，沒有測遠端控制');

  // 當掉自己重開
  const a = pid(); process.kill(a, 'SIGKILL'); ok('程式當掉會自己重開', await until(40, async () => pid() !== a && (await ver())), await logs());
  const rp = (await sh("ps -axo pid=,command= | awk '/pcwatch-server\\/server\\/run.js/&&!/awk/{print $1}'")).o.trim().split('\n')[0]; process.kill(+rp, 'SIGKILL'); await sleep(1500); ok('外層程式被關掉，系統也會再開', await until(40, async () => { const n = (await sh("ps -axo pid=,command= | awk '/pcwatch-server\\/server\\/run.js/&&!/awk/{print $1}'")).o.trim(); return n && n !== rp && (await ver()); }), await logs());

  await sync('pc1');   // 上面強制結束過，還沒存檔的會不見，重新回報一次
  // 更新
  await api('/api/login', { user: 'admin', password: pw }); use('good'); await api('/api/update/apply', {}); ok('在看板按更新會成功', (await waitUpd(/9\.1\.0/)) && (await is('9.1.0')), await logs());
  await api('/api/login', { user: 'admin', password: pw }); ok('更新後資料還在', (await api('/api/state')).machines.some((m) => m.id === 'pc1'));
  use('syntax'); await api('/api/update/apply', {}); let p = await waitUpd(/失敗/); ok('壞的新版：試開就擋下', p && /試開失敗/.test(p.msg) && (await ver()) === '9.1.0', JSON.stringify(p) + await logs());
  use('hang'); r = await sh('pcwatch-server update'); ok('新版打不開：自動還原', r.code === 1 && /已自動還原到 9\.1\.0/.test(prog().msg) && (await is('9.1.0')), r.o);
  await api('/api/login', { user: 'admin', password: pw }); await api('/api/update/rollback', {}); ok('在看板按還原上一版', (await waitUpd(/已還原/)) && (await is('9.1.0')), await logs());
  // 換檔途中把更新程式強制結束
  pkg('cut', '9.4.0', (d) => { for (let i = 0; i < 1500; i++) fs.writeFileSync(`${d}/public/zz${i}.txt`, 'x'); }); use('cut'); const up = spawn(D + '/node/bin/node', [S + '/update-unix.js', 'update'], { stdio: 'ignore' }), dead = new Promise((q) => up.on('exit', q)); const hit = await until(120, () => fs.existsSync(D + '/journal.json') && fs.existsSync(S + '/public/zz5.txt')); up.kill('SIGKILL'); await dead;
  ok('換檔途中中斷：記號還在', hit && fs.existsSync(D + '/journal.json')); fs.writeFileSync(S + '/server.js', 'broken(');
  await sh(MAC ? 'launchctl kickstart -k system/com.pcwatch.server.update' : 'systemctl restart pcwatch-server'); ok('重開後自動放回上一版', (await is('9.1.0')) && !fs.existsSync(D + '/journal.json') && /已自動放回/.test(prog().msg), await logs());

  // 指令
  r = await sh('pcwatch-server status'); ok('status 看得到版本和網址', /運作中，版本 9\.1\.0/.test(r.o) && /http:\/\//.test(r.o), r.o);
  r = await sh('pcwatch-server password'); const np = (/設定為：(\S+)/.exec(r.o) || [])[1]; ck = ''; await api('/api/login', { user: 'admin', password: np }); ok('忘記密碼可以重設', (await api('/api/me')).u === 'admin');
  r = await sh(`sh ${ROOT}/server/install-unix.sh`, { PCWATCH_URL: url('now') }); ok('再裝一次會保留資料並更新', r.code === 0 && (await is(VER)) && !/管理密碼：/.test(r.o), r.o); ck = ''; await api('/api/login', { user: 'admin', password: np }); ok('重裝後電腦還在', (await api('/api/state')).machines.some((m) => m.id === 'pc1'));

  // 從別台搬過來：用備份檔還原
  const O = await startServer(); await O.sync('old-pc'); await O.api('/api/accounts/save', { u: 'wang', name: 'W', role: 'teacher', groups: [], isNew: true }); await O.api('/api/backup/run', {}).catch(() => {}); const od = path.join(O.dir, 'data/backup'), nm = fs.readdirSync(od).filter((n) => !n.includes('update')).sort().pop();
  if (ok('舊伺服器做得出備份', !!nm)) { fs.mkdirSync(S + '/data/backup', { recursive: true }); const st = fs.statSync(S + '/data'); fs.copyFileSync(path.join(od, nm), S + '/data/backup/' + nm); fs.chownSync(S + '/data/backup', st.uid, st.gid); fs.chownSync(S + '/data/backup/' + nm, st.uid, st.gid); const q = pid(); await api('/api/backup/restore', { name: nm }); await until(60, async () => pid() !== q && (await ver())); ck = ''; await api('/api/login', { user: 'admin', password: 'Test-only-1' }); ok('備份檔還原後，電腦和帳號都搬過來', (await api('/api/state')).machines.some((m) => m.id === 'old-pc') && (await api('/api/accounts')).list.some((x) => x.u === 'wang')); }
  await O.stop();

  r = await sh('pcwatch-server uninstall'); const kept = fs.readdirSync('/opt').find((n) => n.startsWith('pcwatch-server-data-')); ok('移除乾淨，資料有留下', r.code === 0 && !fs.existsSync(D) && kept && fs.existsSync(`/opt/${kept}/config.json`) && !(await ver().catch(() => '')), r.o);
} catch (e) { ok('測試中途出錯', false, e.stack + '\n' + await logs().catch(() => '')); }
console.log(`::notice title=結果::${enc(rep.join('\n'))}`); process.exit(bad ? 1 : 0);

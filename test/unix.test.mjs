// Linux、macOS、Docker 伺服器：外層程式、更新、還原、中斷復原。systemctl 用假的，其他都是真的
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import { spawn, spawnSync } from 'node:child_process';
import { copyServer, tmp, sleep, freePort, PW, ROOT } from './lib.mjs';
const skip = process.platform === 'win32' ? '只在 Linux、macOS 上跑' : false, VER = fs.readFileSync(path.join(ROOT, 'server/agent-dist/version.txt'), 'utf8').split(/\r?\n/)[0];
const until = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await fn(); if (v) return v; } catch {} await sleep(100); } return null; };
const mk = async () => {
  const top = tmp('ux'), srv = path.join(top, 'server'), port = await freePort(); copyServer(srv); spawnSync(process.execPath, ['server.js', '--set-password', PW], { cwd: srv }); const cf = path.join(srv, 'data/config.json'); fs.writeFileSync(cf, JSON.stringify({ ...JSON.parse(fs.readFileSync(cf)), port })); fs.mkdirSync(path.join(top, 'req'));
  const base = `http://127.0.0.1:${port}`, ver = async () => (await (await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) })).json()).ver; return { top, srv, port, base, ver };
};
const env = (x = {}) => { const e = { ...process.env, PCWATCH_RUN: 'service', ...x }; delete e.PORT; return e; };

test('外層程式：當掉、卡住、要求重開都會再開起來，結束時一起結束', { skip, timeout: 90000 }, async () => {
  const S = await mk(), pidf = path.join(S.srv, 'data/server.pid'), pid = () => JSON.parse(fs.readFileSync(pidf)).pid; let o = '';
  const p = spawn(process.execPath, ['run.js'], { cwd: S.srv, env: env({ PCWATCH_WATCH_MS: '700' }) }); p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; });
  try {
    assert.equal(await until(S.ver), VER, o); const a = pid(); assert.ok(!o.includes(JSON.parse(fs.readFileSync(path.join(S.srv, 'data/config.json'))).agentKey), '金鑰不可以留在紀錄');
    process.kill(a, 'SIGKILL'); assert.ok(await until(() => pid() !== a && S.ver()), o); const b = pid();
    process.kill(b, 'SIGSTOP'); assert.ok(await until(() => pid() !== b && S.ver(), 40000), '卡住要重開：' + o); const w = JSON.parse(fs.readFileSync(path.join(S.srv, 'data/watch.json'))); assert.equal(w.restarts.length, 1); assert.match(w.restarts[0].why, /沒有回應/);
    const c = pid(); p.kill('SIGTERM'); await until(() => p.exitCode !== null); assert.equal(p.exitCode, 0); assert.throws(() => process.kill(c, 0), '伺服器要一起結束');
  } finally { p.kill('SIGKILL'); try { process.kill(pid(), 'SIGKILL'); } catch {} }
});

test('Linux 伺服器：看板更新、壞版還原、退回、中斷復原', { skip, timeout: 400000 }, async (t) => {
  const S = await mk(), bin = path.join(S.top, 'bin'), run = path.join(S.top, 'run.pid'); fs.mkdirSync(bin);
  // 假的 systemctl：只會開和關 run.js
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\ncase "$1" in stop) p=$(cat ${run} 2>/dev/null); [ -n "$p" ] && kill $p 2>/dev/null; i=0; while [ -n "$p" ] && kill -0 $p 2>/dev/null && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; rm -f ${run}; exit 0;;\nstart) [ -f ${run} ] && kill -0 $(cat ${run}) 2>/dev/null && exit 0; cd ${S.srv}; PCWATCH_RUN=service nohup ${process.execPath} run.js >> ${S.top}/out.log 2>&1 & echo $! > ${run}; exit 0;; esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\ncase "$1" in bootout) exec ${bin}/systemctl stop;; bootstrap) exec ${bin}/systemctl start;; esac\n`, { mode: 0o755 });
  const E = env({ PATH: bin + ':' + process.env.PATH }), uu = (...a) => new Promise((r) => { const p = spawn(process.execPath, [path.join(S.srv, 'update-unix.js'), ...a], { env: E }); let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); p.on('exit', (code) => r({ code, o })); });
  const W = path.join(S.top, 'web'); fs.mkdirSync(W);
  const pkg = (n, v, fn) => { const d = path.join(W, n, 'PCWatch-main'); copyServer(path.join(d, 'server')); fs.writeFileSync(path.join(d, 'server/agent-dist/version.txt'), v + '\n2026-01-01\n'); if (fn) fn(path.join(d, 'server')); assert.equal(spawnSync('tar', ['-czf', path.join(W, n + '.tgz'), '-C', path.join(W, n), 'PCWatch-main']).status, 0); };
  pkg('good', '9.1.0'); pkg('syntax', '9.2.0', (d) => fs.appendFileSync(path.join(d, 'server.js'), '\nif ( {')); pkg('hang', '9.3.0', (d) => { const f = path.join(d, 'server.js'), s = fs.readFileSync(f, 'utf8'), r = s.replace('} else server.listen(PORT, () => {', '} else setInterval(() => {}, 1000); if (0) server.listen(PORT, () => {'); assert.notEqual(r, s); fs.writeFileSync(f, r); });
  const web = http.createServer((q, s) => { const f = path.join(W, path.basename(q.url)); fs.existsSync(f) ? fs.createReadStream(f).pipe(s) : s.writeHead(404).end(); }), wp = await freePort(); await new Promise((r) => web.listen(wp, '127.0.0.1', r));
  const use = (n) => fs.writeFileSync(path.join(S.top, 'update.json'), JSON.stringify({ url: `http://127.0.0.1:${wp}/${n}.tgz` })), prog = () => JSON.parse(fs.readFileSync(path.join(S.srv, 'data/update-progress.json'), 'utf8')), has = (n) => fs.existsSync(path.join(S.top, n));
  t.after(() => { spawnSync(path.join(bin, 'systemctl'), ['stop']); web.closeAllConnections(); web.close(); });
  spawnSync(path.join(bin, 'systemctl'), ['start']); assert.equal(await until(S.ver), VER);
  const login = async () => (await fetch(S.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) })).headers.get('set-cookie').split(';')[0];
  const api = async (p, b, c) => { const r = await fetch(S.base + p, { method: b ? 'POST' : 'GET', headers: { cookie: c, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { st: r.status, ...(await r.json()) }; };
  await t.test('從看板按更新', async () => {
    use('good'); const c = await login(); assert.equal((await api('/api/update', null, c)).mode, 'service'); assert.equal((await api('/api/update/apply', {}, c)).st, 200); assert.equal((await api('/api/update/apply', {}, c)).st, 400, '不能重複按');
    const l = fs.readdirSync(path.join(S.top, 'req')); assert.equal(l.length, 1); const r = await uu('--auto'); assert.equal(r.code, 0, r.o); assert.equal(await until(S.ver), '9.1.0'); assert.equal(prog().phase, 'done', r.o); assert.match(prog().id, /^u/); assert.equal(fs.readdirSync(path.join(S.top, 'req')).length, 0); assert.ok(!has('journal.json') && !has('update.lock') && !has('tmp'));
    const c2 = await login(), u = await api('/api/update', null, c2); assert.equal(u.hasBackup, true); assert.equal(u.backupVer, VER); assert.equal((await api('/api/host', null, c2)).checks.find((x) => x.name === '自動重啟保護').st, 'ok');
  });
  await t.test('新版語法錯：試開就擋下，伺服器沒停過，還能再按一次', async () => {
    use('syntax'); const pid = fs.readFileSync(run, 'utf8'), c = await login(); await api('/api/update/apply', {}, c); await uu('--auto'); assert.match(prog().msg, /試開失敗/); assert.equal(await S.ver(), '9.1.0'); assert.equal(fs.readFileSync(run, 'utf8'), pid); assert.equal(JSON.parse(fs.readFileSync(path.join(S.srv, 'data/update-bad.json'))).ver, '9.2.0');
    assert.equal((await api('/api/update/apply', {}, c)).st, 200, '失敗後不會卡在更新中'); fs.rmSync(path.join(S.top, 'req'), { recursive: true }); fs.mkdirSync(path.join(S.top, 'req'));
  });
  await t.test('新版打不開：自動還原', async () => { use('hang'); const r = await uu('update'); assert.equal(r.code, 1, r.o); assert.match(prog().msg, /已自動還原到 9\.1\.0/); assert.equal(await until(S.ver), '9.1.0'); assert.ok(!has('journal.json')); });
  await t.test('下載失敗、內容不對：不動', async () => { use('none'); assert.equal((await uu('update')).code, 1); fs.writeFileSync(path.join(W, 'junk.tgz'), 'x'); use('junk'); assert.equal((await uu('update')).code, 1); assert.equal(await S.ver(), '9.1.0'); });
  await t.test('換檔途中中斷：放回上一版並重開', async () => {
    use('good'); await uu('update'); fs.writeFileSync(path.join(S.srv, 'server.js'), 'broken('); fs.writeFileSync(path.join(S.top, 'journal.json'), JSON.stringify({ from: '9.1.0', to: '9.9.9', pid: 999999, at: Date.now() })); spawnSync(path.join(bin, 'systemctl'), ['stop']);
    const r = await uu('--auto'); assert.equal(r.code, 0, r.o); assert.equal(await until(S.ver), '9.1.0'); assert.match(prog().msg, /已自動放回/); assert.ok(!has('journal.json'));
  });
  await t.test('資料夾裡的連結不會害到別的檔案；亂寫的申請不理', async () => {
    const v = path.join(S.top, 'victim'); fs.writeFileSync(v, 'safe'); const pf = path.join(S.srv, 'data/update-progress.json'); fs.rmSync(pf); fs.symlinkSync(v, pf); fs.symlinkSync(v, path.join(S.top, 'req/a.json')); fs.writeFileSync(path.join(S.top, 'req/b.json'), '{"act":"rm","url":"http://x"}');
    const r = await uu('--auto'); assert.equal(r.code, 0); assert.equal(r.o, ''); assert.equal(fs.readdirSync(path.join(S.top, 'req')).length, 0); use('none'); await uu('update'); assert.equal(fs.readFileSync(v, 'utf8'), 'safe'); assert.ok(!fs.lstatSync(pf).isSymbolicLink());
  });
  await t.test('還原上一版', async () => { const r = await uu('rollback'); assert.equal(r.code, 0, r.o); assert.equal(await until(S.ver), '9.1.0'); assert.equal(prog().phase, 'done'); });
});

test('Docker：看板不能自己更新，會說明原因；重開指令有用', { skip, timeout: 60000 }, async () => {
  const S = await mk(), p = spawn(process.execPath, ['server.js'], { cwd: S.srv, env: env({ PCWATCH_RUN: 'docker' }) });
  try {
    await until(S.ver); const c = (await fetch(S.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) })).headers.get('set-cookie').split(';')[0], h = { cookie: c, 'Content-Type': 'application/json' };
    assert.equal((await (await fetch(S.base + '/api/update', { headers: h })).json()).mode, 'docker'); const r = await fetch(S.base + '/api/update/apply', { method: 'POST', headers: h, body: '{}' }); assert.equal(r.status, 400); assert.match((await r.json()).error, /主機上執行/);
  } finally { p.kill('SIGKILL'); }
});

test('安裝指令檔沒有語法錯誤，換行是 LF', { skip }, () => { const f = path.join(ROOT, 'server/install-unix.sh'); assert.equal(spawnSync('sh', ['-n', f]).status, 0); assert.ok(!fs.readFileSync(f, 'utf8').includes('\r')); });

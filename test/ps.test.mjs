// 用 PowerShell 跑的測試。Windows 用內建的 5.1，其他系統要有 pwsh（或設 PWSH）
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import crypto from 'node:crypto'; import { spawn, spawnSync } from 'node:child_process';
import { startServer, ROOT, tmp, copyServer, sleep, freePort, PW } from './lib.mjs';
const PS = [process.env.PWSH, process.platform === 'win32' ? 'powershell.exe' : 'pwsh'].filter(Boolean).find((x) => spawnSync(x, ['-NoProfile', '-Command', '1']).status === 0);
const env = { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' }, skip = PS ? false : '沒有 PowerShell';
const ps = (args, e = {}, ms = 300000) => new Promise((r) => { const p = spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { env: { ...env, ...e } }); let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); const t = setTimeout(() => p.kill(), ms); p.on('exit', (code) => { clearTimeout(t); r({ code, o }); }); });
const VER = fs.readFileSync(path.join(ROOT, 'agent/version.txt'), 'utf8').split(/\r?\n/)[0].trim(), sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('所有 PowerShell 檔語法正確', { skip }, async () => {
  const fsx = ['agent', 'server', 'server/agent-dist', 'extras', 'test'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.ps1')).map((f) => path.join(ROOT, d, f)));
  const f = path.join(tmp('syn'), 's.ps1'); fs.writeFileSync(f, '\ufeff$b=0; foreach($f in $args){ $e=$null; [void][Management.Automation.Language.Parser]::ParseFile($f,[ref]$null,[ref]$e); foreach($x in $e){ $b++; "$f $($x.Extent.StartLineNumber) $($x.Message)" } }; exit $b');
  const r = await ps(['-File', f, ...fsx]); assert.equal(r.code, 0, r.o);
});

test('學生端：看守與更新', { skip, timeout: 400000 }, async () => {
  const S = await startServer();
  // 前面加一層會送壞檔案的伺服器
  const good = fs.readFileSync(path.join(ROOT, 'agent/agent.ps1')), tray = fs.readFileSync(path.join(ROOT, 'agent/tray.ps1'));
  const px = http.createServer((q, s) => {
    const u = new URL(q.url, 'http://x');
    if (!u.pathname.startsWith('/__bad')) { const r = http.request(S.base + q.url, { method: q.method, headers: q.headers }, (a) => { s.writeHead(a.statusCode, a.headers); a.pipe(s); }); q.pipe(r); return; }
    const v = u.searchParams.get('ver') || '', kind = v.slice(2), n = u.searchParams.get('name');
    const F = { 'agent.ps1': kind === 'badsyntax' ? Buffer.concat([good, Buffer.from('\nif ( {')]) : good, 'tray.ps1': tray, 'version.txt': Buffer.from((kind === 'badver' ? '9.9.9' : v) + '\n') };
    if (u.pathname.endsWith('/manifest')) return s.end(JSON.stringify({ ver: v, files: Object.fromEntries(Object.entries(F).map(([k, b]) => [k, kind === 'badsha' && k === 'agent.ps1' ? '0'.repeat(64) : sha(b)])) }));
    if (kind === 'cut' && n === 'agent.ps1') return s.end(good.subarray(0, 20000));
    s.end(F[n]);
  });
  const port = await freePort(); await new Promise((r) => px.listen(port, '127.0.0.1', r));
  const r = await ps(['-File', path.join(ROOT, 'test/guard.test.ps1'), '-Url', `http://127.0.0.1:${port}`, '-Key', S.key, '-Ver', VER]);
  console.log(r.o.trim().split('\n').map((x) => '    ' + x).join('\n')); px.closeAllConnections(); px.close(); await S.stop(); assert.equal(r.code, 0, r.o.split('\n').filter((x) => !/^ok/.test(x)).join('\n'));
});

// 真的跑 update-server.ps1：排程工作用假的，實際啟動 node
test('伺服器：更新、壞版自動還原', { skip, timeout: 600000 }, async (t) => {
  const zip = async (dir, out) => { const r = await ps(['-Command', `Compress-Archive -Path '${dir}' -DestinationPath '${out}' -Force`]); assert.equal(r.code, 0, r.o); };
  const W = tmp('upd'), inst = path.join(W, 'inst', 'server'), port = await freePort(); copyServer(inst);
  spawnSync(process.execPath, ['server.js', '--set-password', PW], { cwd: inst });
  const cf = path.join(inst, 'data/config.json'); fs.writeFileSync(cf, JSON.stringify({ ...JSON.parse(fs.readFileSync(cf)), port }));
  const pkg = async (name, ver, fn) => { const d = path.join(W, name, 'PCWatch-main'); copyServer(path.join(d, 'server')); fs.writeFileSync(path.join(d, 'server/agent-dist/version.txt'), ver + '\r\n2026-01-01\r\n'); if (fn) fn(path.join(d, 'server')); await zip(d, path.join(W, name + '.zip')); };
  await pkg('good', '9.1.0'); await pkg('syntax', '9.2.0', (d) => fs.appendFileSync(path.join(d, 'server.js'), '\nif ( {'));
  await pkg('hang', '9.3.0', (d) => { const f = path.join(d, 'server.js'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace("} else server.listen(PORT, () => {", "} else setInterval(() => {}, 1000); if (0) server.listen(PORT, () => {")); });
  const web = http.createServer((q, s) => { const f = path.join(W, path.basename(q.url)); fs.existsSync(f) ? fs.createReadStream(f).pipe(s) : s.writeHead(404).end(); }); const wp = await freePort(); await new Promise((r) => web.listen(wp, '127.0.0.1', r));
  const pidf = path.join(W, 'srv.pid'), q = (x) => `'${x}'`;
  const wrap = path.join(W, 'run.ps1'); fs.writeFileSync(wrap, `\ufeffparam($Zip,[switch]$Rollback)
$env:TEMP=${q(path.join(W, 'tmp'))}; New-Item -ItemType Directory -Force $env:TEMP | Out-Null
function global:Get-ScheduledTask { param($TaskName,$ErrorAction) if ($TaskName -eq 'PCWatch Server') { [pscustomobject]@{ Actions=@([pscustomobject]@{ Execute=${q(process.execPath)} }) } } }
function global:Stop-ScheduledTask { param($TaskName,$ErrorAction) if ($TaskName -eq 'PCWatch Server' -and (Test-Path ${q(pidf)})) { Stop-Process -Id ([int](Get-Content ${q(pidf)})) -Force -ErrorAction SilentlyContinue; Start-Sleep 1 } }
function global:Start-ScheduledTask { param($TaskName,$ErrorAction) if ($TaskName -eq 'PCWatch Server') { $p=0; try { $p=[int](Get-Content ${q(pidf)} -ErrorAction Stop) } catch {}; if ($p -and (Get-Process -Id $p -ErrorAction SilentlyContinue)) { return }; $x = Start-Process ${q(process.execPath)} -ArgumentList 'server.js' -WorkingDirectory ${q(inst)} -PassThru -RedirectStandardOutput ${q(path.join(W, 'o.txt'))} -RedirectStandardError ${q(path.join(W, 'e.txt'))}; $x.Id | Set-Content ${q(pidf)} } }
function global:Remove-NetFirewallRule { param($DisplayName,$ErrorAction) }
Start-ScheduledTask -TaskName 'PCWatch Server'
if ($Rollback) { & ${q(path.join(inst, 'update-server.ps1'))} -Rollback } else { & ${q(path.join(inst, 'update-server.ps1'))} -ZipUrl "http://127.0.0.1:${wp}/$Zip" }
exit $LASTEXITCODE`);
  const ver = async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).ver; } catch { return '沒有回應'; } };
  const prog = () => JSON.parse(fs.readFileSync(path.join(inst, 'data/update-progress.json'), 'utf8').replace(/^\ufeff/, ''));
  t.after(async () => { web.close(); try { process.kill(+fs.readFileSync(pidf, 'utf8').replace(/^\ufeff/, '')); } catch {} });
  await t.test('正常更新', async () => { const r = await ps(['-File', wrap, '-Zip', 'good.zip']); assert.equal(r.code, 0, r.o); assert.equal(await ver(), '9.1.0'); assert.equal(prog().phase, 'done'); assert.equal(fs.existsSync(path.join(inst, 'data/update.lock')), false); });
  await t.test('新版語法錯：試開就擋下，伺服器沒停過', async () => { const pid = fs.readFileSync(pidf, 'utf8'), r = await ps(['-File', wrap, '-Zip', 'syntax.zip']); assert.equal(r.code, 1, r.o); assert.match(prog().msg, /試開失敗/); assert.equal(await ver(), '9.1.0'); assert.equal(fs.readFileSync(pidf, 'utf8'), pid); assert.equal(JSON.parse(fs.readFileSync(path.join(inst, 'data/update-bad.json'), 'utf8').replace(/^\ufeff/, '')).ver, '9.2.0'); });
  await t.test('新版開起來沒反應：自動還原', async () => { const r = await ps(['-File', wrap, '-Zip', 'hang.zip']); assert.equal(r.code, 1, r.o); assert.match(prog().msg, /已自動還原到 9\.1\.0/); assert.equal(await ver(), '9.1.0'); });
  await t.test('下載失敗：不動', async () => { const r = await ps(['-File', wrap, '-Zip', 'none.zip']); assert.equal(r.code, 1); assert.equal(await ver(), '9.1.0'); });
  await t.test('手動還原上一版', async () => { await ps(['-File', wrap, '-Zip', 'good.zip']); const r = await ps(['-File', wrap, '-Rollback']); assert.equal(r.code, 0, r.o); assert.equal(await ver(), '9.1.0'); });
  await sleep(200);
});

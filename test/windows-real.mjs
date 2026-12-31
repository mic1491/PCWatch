// 在真的 Windows 上安裝伺服器和學生端，再測更新、退回、重啟、移除。
// 會改動這台電腦的排程和 C:\ProgramData，所以只准在 GitHub 的測試機上跑
import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import { spawnSync, spawn } from 'node:child_process'; import { ROOT, copyServer, sleep, PW, freePort } from './lib.mjs';
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') { console.log('只能在 GitHub 的 Windows 測試機上跑'); process.exit(2); }
const W = 'C:\\pcwtest', SRV = W + '\\server', DATA = SRV + '\\data', PD = 'C:\\ProgramData\\PCWatch', PORT = 8787, B = `http://127.0.0.1:${PORT}`;
const enc = (s) => String(s).slice(-3000).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A');
let bad = 0; const rep = [];
const ok = (n, c, more = '') => { rep.push((c ? '✅ ' : '❌ ') + n); console.log((c ? 'ok - ' : 'not ok - ') + n); if (!c) { bad++; console.log(`::error title=${n}::${enc(more)}`); } return c; };
const ps = (cmd, ms = 300000) => { const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; " + cmd], { encoding: 'utf8', timeout: ms, maxBuffer: 1e8 }); return { code: r.status, o: (r.stdout || '') + (r.stderr || '') }; };
const tail = (f, n = 30) => { try { return fs.readFileSync(f, 'utf8').replace(/^\ufeff/, '').trim().split(/\r?\n/).slice(-n).join('\n'); } catch { return `（沒有 ${f}）`; } };
let ck = '';
const api = async (p, b) => { const r = await fetch(B + p, { method: b ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie: ck }, body: b ? JSON.stringify(b) : undefined }); const c = r.headers.get('set-cookie'); if (c) ck = c.split(';')[0]; const j = await r.json(); if (r.status === 401 && p !== '/api/login') { await api('/api/login', { password: PW }); return api(p, b); } if (r.status >= 400) throw new Error(j.error); return j; };
const until = async (sec, fn) => { const t = Date.now(); while (Date.now() - t < sec * 1000) { try { const v = await fn(); if (v) return v; } catch {} await sleep(2000); } return null; };
const ver = async () => { try { return (await (await fetch(B + '/api/health', { signal: AbortSignal.timeout(4000) })).json()).ver || ''; } catch { return ''; } };
const task = (n) => ps(`$t=Get-ScheduledTask -TaskName '${n}' -ErrorAction SilentlyContinue; if($t){"$($t.State) $((Get-ScheduledTaskInfo -TaskName '${n}').LastTaskResult)"}`).o.trim();
const me = async () => (await api('/api/state')).machines[0], ro = async () => (await api('/api/rollout')).win;
const dist = SRV + '\\agent-dist\\version.txt', VER = fs.readFileSync(path.join(ROOT, 'agent/version.txt'), 'utf8').split(/\r?\n/)[0].trim();

try {
  // ---------- 伺服器 ----------
  copyServer(SRV); spawnSync(process.execPath, ['server.js', '--set-password', PW], { cwd: SRV });
  let r = ps(`& '${SRV}\\setup-server.ps1'`); ok('伺服器設成開機自動執行', (await until(40, ver)) === VER, r.o + tail(DATA + '\\crash.log'));
  await api('/api/login', { password: PW }); const key = JSON.parse(fs.readFileSync(DATA + '\\config.json', 'utf8').replace(/^\ufeff/, '')).agentKey;
  ok('自動建立看守排程', await until(40, () => task('PCWatch Server Watch')));

  // ---------- 學生端 ----------
  fs.cpSync(path.join(ROOT, 'agent'), W + '\\agent', { recursive: true });
  r = ps(`& '${W}\\agent\\install.ps1' -Server '${B}' -Key '${key}' -SkipVnc`); ok('學生端安裝並出現在看板', /已經出現在看板上/.test(r.o), r.o + '\n' + tail(PD + '\\agent.log'));
  let m = await me(); const id = m.id; ok('看得到系統版本、硬碟、IP', !!(m.os && m.c && m.ip), JSON.stringify(m));
  ok('建立學生端看守排程', await until(90, async () => task('PCWatch Guard') && (await until(1, async () => (await api('/api/machine?id=' + id)).machine.guard))), tail(PD + '\\agent.log'));

  // ---------- 托盤不能留下黑色視窗 ----------
  const trayAct = () => ps("(Get-ScheduledTask 'PCWatch Tray').Actions[0] | ForEach-Object { \"$($_.Execute) $($_.Arguments)\" }").o.trim();
  ok('新安裝的托盤用 conhost 開', /conhost\.exe --headless powershell\.exe/.test(trayAct()), trayAct());
  const al = await until(30, () => fs.readdirSync('C:\\ProgramData\\PCWatchTray\\inbox').find((x) => x.startsWith('alive-'))); console.log(`::notice title=托盤::${al ? '有在執行' : '這台測試機沒有人登入，托盤沒有開'}`);
  if (al) {   // 選單文字：把托盤的選單部分拿出來建一次，看文字、顏色和提示長度
    const sj = JSON.parse(fs.readFileSync('C:\\ProgramData\\PCWatchTray\\status.json', 'utf8').replace(/^\ufeff/, '')); ok('托盤讀得到版本號', sj.ver === VER, JSON.stringify(sj));
    const src = fs.readFileSync('C:\\ProgramData\\PCWatchTray\\tray.ps1', 'utf8').replace(/^\ufeff/, ''), cut = src.replace('$timer.Start()', '').replace("'Local\\PCWatchTray'", "'Local\\PCWatchTrayTest'").replace('[System.Windows.Forms.Application]::Run()', "'OUT|' + $ni.Text.Length + '|' + ($ni.Text -replace \"`n\", '/') + '|' + (@($menu.Items | ForEach-Object { \"$($_.Text):$($_.Enabled)\" }) -join '/')");
    fs.writeFileSync('C:\\ProgramData\\PCWatchTray\\t2.ps1', '\ufeff' + cut); const tr = ps("& 'C:\\ProgramData\\PCWatchTray\\t2.ps1'").o; fs.unlinkSync('C:\\ProgramData\\PCWatchTray\\t2.ps1');
    ok('選單清楚寫出管理單位、狀態和版本', new RegExp('OUT\\|\\d\\d\\|.*IT 部門管理.*PCWatch ' + VER.replace(/\./g, '\\.') + '.*版本：' + VER.replace(/\./g, '\\.') + ':True').test(tr.replace(/\r?\n/g, ' ')), tr); console.log(`::notice title=選單::${enc((/OUT.*/.exec(tr) || [''])[0])}`);
  }
  // 用同一種方式開一支程式：要真的跑起來、沒有視窗、停止排程時跟著結束
  fs.writeFileSync(W + '\\h.ps1', `\ufeffwhile ($true) { Set-Content '${W}\\h.txt' ([Diagnostics.Process]::GetCurrentProcess().MainWindowHandle.ToString() + ' ' + $PID); Start-Sleep 1 }`);
  ps(`Register-ScheduledTask -TaskName 'pcwh' -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\conhost.exe" -Argument '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${W}\\h.ps1"') -Principal (New-ScheduledTaskPrincipal -UserId SYSTEM) -Force | Out-Null; Start-ScheduledTask pcwh`);
  const hv = await until(30, () => fs.existsSync(W + '\\h.txt') && fs.readFileSync(W + '\\h.txt', 'utf8').trim()); ok('conhost 開得起來，而且沒有視窗', /^0 \d+$/.test(hv || ''), String(hv));
ps('Stop-ScheduledTask pcwh; Unregister-ScheduledTask pcwh -Confirm:$false'); ps(`Stop-Process -Id ${(hv || '0 0').split(' ')[1]} -Force`);
  // 停止排程只會結束 conhost，所以 Stop-Tray 要自己把裡面的程式結束。用同樣路徑的假托盤驗證
  const T = 'C:\\ProgramData\\PCWatchTray\\tray.ps1', real = fs.readFileSync(T), cnt = () => +ps("@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*PCWatchTray\\tr*ay.ps1*' -and $_.CommandLine -like '*-File*' -and $_.ProcessId -ne $PID }).Count").o.trim();
  fs.writeFileSync(T, '\ufeffwhile ($true) { Start-Sleep 1 }'); spawnSync('schtasks', ['/create', '/tn', 'pcwt', '/sc', 'once', '/st', '00:00', '/ru', 'SYSTEM', '/f', '/tr', `conhost.exe --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${T}"`]); spawnSync('schtasks', ['/run', '/tn', 'pcwt']);
  const n1 = await until(20, cnt); fs.writeFileSync(W + '\\s.ps1', '\ufeff$a=[Management.Automation.Language.Parser]::ParseFile("' + PD + '\\agent.ps1",[ref]$null,[ref]$null); Invoke-Expression $a.Find({param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq "Stop-Tray"},$true).Extent.Text; Stop-Tray');
  const so = ps(`& '${W}\\s.ps1'`).o; await sleep(1500); ok('更新時舊的托盤會真的關掉', n1 >= 1 && cnt() === 0, `開之前 ${n1}，關之後 ${cnt()} ${so}`); spawnSync('schtasks', ['/delete', '/tn', 'pcwt', '/f']); fs.writeFileSync(T, real);

  // ---------- 更新 ----------
  fs.writeFileSync(dist, '9.0.1\r\n2026-01-01\r\n'); await sleep(15000);
  ok('沒選試用電腦：不更新', (await api('/api/machine?id=' + id)).machine.agentVer === VER);
  await api('/api/rollout/settings', { trial: [id] });
  ok('試用電腦更新到新版', await until(120, async () => { const s = (await ro()).trial[0]; return s.done && s.online; }), tail(PD + '\\agent.log'));
  ok('連上後清掉待確認', await until(30, () => !fs.existsSync(PD + '\\upd\\pending.json')), tail(PD + '\\agent.log'));
  await api('/api/rollout/release', { kind: 'win' });

  // ---------- 測試退回：完全照實際時間等 ----------
  await until(60, async () => (await ro()).trial[0].guard); await api('/api/rollout/test', { id });
  ok('壞版本裝上後離線', await until(120, async () => !(await me()).online), tail(PD + '\\agent.log'));
  const t0 = Date.now(), back = await until(18 * 60, async () => (await ro()).trial[0].test.st === 'ok'); console.log(`退回花了 ${Math.round((Date.now() - t0) / 60000)} 分鐘`);
  ok('自己換回舊版並重新上線', back && (await me()).online, tail(PD + '\\agent.log') + '\n看守排程：' + task('PCWatch Guard') + '\n主程式排程：' + task('PCWatch Agent'));
  await sleep(15000); ok('退回後不再裝同一個壞版本', (await me()).online && (await api('/api/machine?id=' + id)).machine.agentVer === '9.0.1');

  // ---------- 基本功能 ----------
  const cmd = async (type, args) => { await api('/api/command', { ids: [id], type, args }); return until(40, async () => { const l = (await api('/api/machine?id=' + id)).live.log.find((x) => x.type === type); return l && /ok|fail/.test(l.status) ? l : null; }); };
  let l = await cmd('deploy', { cmd: 'whoami' }); ok('派送指令，以 SYSTEM 執行', l && l.status === 'ok' && /system/i.test(l.msg), JSON.stringify(l));
  const fid = (await (await fetch(B + '/api/class/upload?rel=' + encodeURIComponent('講義.txt'), { method: 'POST', headers: { cookie: ck }, body: '內容' })).json()).fid;
  await api('/api/class/send', { kind: 'files', ids: [id], files: [fid] });
  ok('教室傳檔案到公用桌面', await until(60, () => fs.existsSync('C:\\Users\\Public\\Desktop\\老師派送\\講義.txt')), JSON.stringify((await api('/api/class')).jobs[0]));

  const ho = await api('/api/host'); ok('伺服器頁：讀得到 C 槽、記憶體、處理器', ho.disks.some((d) => d.name === 'C:' && d.home && d.free > 0) && ho.live.mem > 0 && ho.host.ips.length > 0 && ho.sizes.all > 0, JSON.stringify(ho).slice(0, 1500));
  ok('伺服器頁：看得出自動重啟保護有在運作', ho.checks.find((c) => c.name === '自動重啟保護').st === 'ok', JSON.stringify(ho.checks));

  const mm = await until(90, async () => { const x = await api('/api/machine?id=' + id); return x.mem && x.mem.list.length && x.live.stat.pool > 0 && x.live.procs.some((q) => q.v > 0) ? x.mem : null; }); ok('記憶體分析：讀得到程式、私有用量、核心用量', mm && mm.total > 1000 && mm.pool > 50, JSON.stringify(mm)); console.log(`::notice title=記憶體::${enc(JSON.stringify(mm))}`);
  const wolr = await api('/api/maint/run', { op: 'wol-check', ids: [id] }), wj = await until(90, async () => { const j = (await api('/api/class?page=maint')).jobs.find((x) => x.jid === wolr.jid); return j && /ok|fail/.test(j.targets[0].st) ? j.targets[0] : null; });
  ok('遠端開機：檢查得出網卡設定', wj && wj.st === 'ok' && !/例外|error|cannot|無法/i.test(wj.msg), JSON.stringify(wj || wolr)); console.log('  ' + JSON.stringify(wj));

  // ---------- 伺服器當掉 ----------
  ps("Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*pcwtest*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }");
  ok('伺服器被關掉', !(await ver())); ok('看守在 5 分鐘內重新啟動伺服器', await until(330, ver), tail(DATA + '\\watch.log') + '\n' + task('PCWatch Server Watch') + '\n' + task('PCWatch Server'));

  ok('伺服器頁：有留下異常重啟紀錄', await until(30, async () => (await api('/api/host')).restarts.length === 1), JSON.stringify((await api('/api/host')).restarts));

  // ---------- 伺服器更新 ----------
  const zip = (n, v, fn) => { const d = `${W}\\z-${n}\\PCWatch-main`; copyServer(d + '\\server'); fs.writeFileSync(d + '\\server\\agent-dist\\version.txt', v + '\r\n2026-01-01\r\n'); if (fn) fn(d + '\\server'); ps(`Compress-Archive -Path '${d}' -DestinationPath '${W}\\${n}.zip' -Force`); };
  zip('good', '9.1.0'); zip('hang', '9.3.0', (d) => { const f = d + '\\server.js'; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('} else server.listen(PORT, () => {', '} else setInterval(() => {}, 1000); if (0) server.listen(PORT, () => {')); });
  const wp = await freePort(); const web = spawn(process.execPath, ['-e', `require('http').createServer((q,s)=>require('fs').createReadStream('${W.replace(/\\/g, '/')}/'+require('path').basename(q.url)).on('error',()=>s.destroy()).pipe(s)).listen(${wp},'127.0.0.1')`], { stdio: 'ignore' }); await sleep(1500);
  const upd = (z) => new Promise((done) => { const c = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SRV + '\\update-server.ps1', '-ZipUrl', `http://127.0.0.1:${wp}/${z}.zip`], { stdio: 'ignore' }); c.on('exit', done); });
  await upd('good'); ok('伺服器更新成功', (await ver()) === '9.1.0', tail(DATA + '\\update.log'));
  await upd('hang'); ok('伺服器新版打不開：自動還原', (await ver()) === '9.1.0' && /已自動還原/.test(tail(DATA + '\\update.log')), tail(DATA + '\\update.log'));
  ok('還原後學生端仍然在線', await until(60, async () => (await me()).online)); web.kill();

  // ---------- 移除 ----------
  r = ps(`& '${W}\\agent\\uninstall.ps1'`); ok('學生端移除乾淨', !fs.existsSync(PD) && !task('PCWatch Agent') && !task('PCWatch Guard'), r.o);
} catch (e) { ok('測試程式沒有中斷', false, e.stack + '\n' + tail(PD + '\\agent.log')); }
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, rep.join('\n\n') + '\n');
console.log(`::notice title=結果::${enc(rep.join('\n'))}`);
process.exit(bad ? 1 : 0);

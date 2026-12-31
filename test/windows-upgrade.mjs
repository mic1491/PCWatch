// 在真的 Windows 上裝舊版，再用舊版自己的更新功能升級到目前這一版。舊版 = 環境變數 OLD，沒給就用 main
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
  const old = process.env.OLD || 'origin/main', git = (a) => { const x = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' }); if (x.status) throw new Error(x.stderr); return x.stdout; };
  fs.mkdirSync(W, { recursive: true }); git(['archive', '--format=zip', '-o', W + '\\old.zip', old]); git(['archive', '--format=zip', '--prefix=PCWatch-main/', '-o', W + '\\new.zip', 'HEAD']);
  ps(`Expand-Archive '${W}\\old.zip' '${W}' -Force`); const OV = fs.readFileSync(dist, 'utf8').split(/\r?\n/)[0].trim(); console.log(`${OV} → ${VER}`);
  spawnSync(process.execPath, ['server.js', '--set-password', PW], { cwd: SRV }); let r = ps(`& '${SRV}\\setup-server.ps1'`);
  ok(`舊版 ${OV} 伺服器啟動`, await until(40, async () => (await fetch(B)).ok), r.o); await api('/api/login', { password: PW });
  const key = JSON.parse(fs.readFileSync(DATA + '\\config.json', 'utf8').replace(/^\ufeff/, '')).agentKey;
  r = ps(`& '${W}\\agent\\install.ps1' -Server '${B}' -Key '${key}' -SkipVnc`); ok('舊版學生端上線', /已經出現在看板上/.test(r.o), r.o);
  const id = (await me()).id; await api('/api/meta', { id, label: '測試機', group: '圖書館' }); await sleep(12000);
  // 用舊版自己的更新程式升級
  const wp = await freePort(), web = spawn(process.execPath, ['-e', `require('http').createServer((q,s)=>require('fs').createReadStream('${W.replace(/\\/g, '/')}/new.zip').pipe(s)).listen(${wp},'127.0.0.1')`], { stdio: 'ignore' }); await sleep(1500);
  await new Promise((d) => spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SRV + '\\update-server.ps1', '-ZipUrl', `http://127.0.0.1:${wp}/new.zip`], { stdio: 'ignore' }).on('exit', d)); web.kill();
  ok('伺服器升級到新版', (await until(60, ver)) === VER, tail(DATA + '\\update.log'));
  if (OV !== VER) {
    const m = await until(60, async () => { const x = await me(); return x.online && x; }); ok('電腦、名稱、群組都還在，密碼不變', m && m.label === '測試機' && m.group === '圖書館', JSON.stringify(m));
    ok('自動建立伺服器看守', await until(60, () => task('PCWatch Server Watch')));
    await sleep(20000); ok('學生端沒有自己跟著更新', (await api('/api/machine?id=' + id)).machine.agentVer === OV);
    await api('/api/rollout/settings', { trial: [id] }); ok('選為試用電腦後才更新', await until(150, async () => { const s = (await ro()).trial[0]; return s.done && s.online; }), tail(PD + '\\agent.log'));
    ok('舊的托盤排程改成不顯示視窗', await until(40, () => /conhost\.exe --headless/.test(ps("(Get-ScheduledTask 'PCWatch Tray').Actions[0] | ForEach-Object { \"$($_.Execute) $($_.Arguments)\" }").o)), tail(PD + '\\agent.log'));
    ok('更新後有自動退回的功能', await until(120, async () => task('PCWatch Guard') && (await ro()).trial[0].guard), tail(PD + '\\agent.log'));
    await api('/api/rollout/test', { id }); ok('升級上來的電腦，壞版本也會自己退回', (await until(120, async () => !(await me()).online)) && (await until(18 * 60, async () => (await ro()).trial[0].test.st === 'ok')), tail(PD + '\\agent.log'));
  }
} catch (e) { ok('測試程式沒有中斷', false, e.stack + '\n' + tail(PD + '\\agent.log')); }
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, rep.join('\n\n') + '\n');
console.log(`::notice title=結果::${enc(rep.join('\n'))}`);
process.exit(bad ? 1 : 0);

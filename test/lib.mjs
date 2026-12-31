// 測試共用：把 server/ 複製到暫存資料夾啟動，不會碰到真正的 data
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http'; import net from 'node:net';
import { after } from 'node:test'; import { spawn, spawnSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
// 從 PowerShell 7 啟動時會把它的模組路徑傳下來，內建的 5.1 會載到不相容的模組
if (process.platform === 'win32') delete process.env.PSModulePath;
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (n) => new Promise((r) => setTimeout(r, n));
export const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), 'pcw-' + n + '-'));
export const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
export const PW = 'Test-only-1';
export function copyServer(dst) {
  fs.cpSync(path.join(ROOT, 'server'), dst, { recursive: true, filter: (f) => !/[\\/]server[\\/]data([\\/]|$)/.test(f) && !/UltraVNC_setup\.exe$|pcwatch-agent-(darwin|linux)/.test(f) });
}
// 測試中途失敗也要收掉伺服器，不然測試程式會一直等下去
const alive = new Set(); after(async () => { for (const p of alive) p.kill(); });
export async function startServer(opt = {}) {
  const dir = opt.dir || path.join(tmp('srv'), 'server'); if (!opt.dir) copyServer(dir);
  const port = opt.port || await freePort(), base = `http://127.0.0.1:${port}`;
  const CFG = path.join(dir, 'data', 'config.json');
  if (!fs.existsSync(CFG)) spawnSync(process.execPath, ['server.js', '--set-password', PW], { cwd: dir });
  if (opt.config) fs.writeFileSync(CFG, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(CFG)), opt.config)));
  if (opt.state) fs.writeFileSync(path.join(dir, 'data', 'state.json'), JSON.stringify(opt.state));
  let out = ''; const proc = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, PORT: port } });
  alive.add(proc); proc.on('exit', () => alive.delete(proc));
  proc.stdout.on('data', (d) => { out += d; }); proc.stderr.on('data', (d) => { out += d; });
  const S = { dir, port, base, proc, key: JSON.parse(fs.readFileSync(CFG)).agentKey, cookie: '', out: () => out };
  S.raw = (p, o = {}) => fetch(base + p, o);
  S.api = async (p, b) => { const r = await fetch(base + p, { method: b ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie: S.cookie }, body: b ? JSON.stringify(b) : undefined }); const c = r.headers.get('set-cookie'); if (c) S.cookie = c.split(';')[0]; const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } if (r.status >= 400) throw Object.assign(new Error((j && j.error) || t), { status: r.status }); return j; };
  // 假的電腦端：first=true 時附盤點
  S.sync = async (id, x = {}) => { const r = await fetch(base + '/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': S.key }, body: JSON.stringify({ id, name: id.toUpperCase(), av: '0.0.1', blv: -1, inv: { os: 'Microsoft Windows 11 Pro', ver: '25H2', disks: [], nics: [] }, ...x }) }); return r.json(); };
  S.stop = () => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on('exit', () => r()); proc.kill(); });
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch { await sleep(100); } }
  if (opt.login !== false) await S.api('/api/login', { password: PW });
  return S;
}
export { http };

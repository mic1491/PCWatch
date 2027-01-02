// 真的用 compose.yaml 開 Docker 伺服器，測更新、當掉重開、資料保留。只在 GitHub 的測試機上跑
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawnSync } from 'node:child_process'; import { ROOT, sleep } from './lib.mjs';
if (process.env.GITHUB_ACTIONS !== 'true') { console.log('只能在 GitHub 的測試機上跑'); process.exit(2); }
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'pcw-dk-')), B = 'http://127.0.0.1:8787', VER = fs.readFileSync(path.join(ROOT, 'server/agent-dist/version.txt'), 'utf8').split(/\r?\n/)[0];
const enc = (s) => String(s).slice(-3000).replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A'); let bad = 0; const rep = [];
const ok = (n, c, more = '') => { rep.push((c ? '✅ ' : '❌ ') + n); console.log((c ? 'ok - ' : 'not ok - ') + n); if (!c) { bad++; console.log(`::error title=${n}::${enc(more)}`); } return c; };
const sh = (c) => { const r = spawnSync('sh', ['-c', c], { cwd: W, encoding: 'utf8', timeout: 600000 }); return { code: r.status, o: (r.stdout || '') + (r.stderr || '') }; };
const until = async (sec, fn) => { const t = Date.now(); while (Date.now() - t < sec * 1000) { try { const v = await fn(); if (v) return v; } catch {} await sleep(500); } return null; };
const up = (v) => until(60, async () => { const j = await (await fetch(B + '/api/health')).json(); return j.ok && (!v || j.ver === v) && j.ver; }); let ck = '';
const api = async (p, b) => { const r = await fetch(B + p, { method: b ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', cookie: ck }, body: b ? JSON.stringify(b) : undefined }), c = r.headers.get('set-cookie'); if (c) ck = c.split(';')[0]; return { st: r.status, ...(await r.json()) }; };
const logs = () => sh('docker compose logs').o;
try {
  // 只把原始碼來源換成這次要測的版本，其他都用真正的 compose.yaml
  const src = path.join(W, 'src'); fs.cpSync(ROOT, src, { recursive: true, filter: (f) => !/\/\.git(\/|$)/.test(f) && !/server\/data(\/|$)/.test(f) });
  const y = fs.readFileSync(path.join(ROOT, 'compose.yaml'), 'utf8'), z = y.replace(/context: \S+/, 'context: ' + src); if (z === y) throw new Error('compose.yaml 格式變了'); fs.writeFileSync(path.join(W, 'compose.yaml'), z);
  let r = sh('docker compose up -d --build'); ok('一行指令開起來', r.code === 0 && (await up()) === VER, r.o + logs());
  const pw = (/管理密碼（[^）]*）：(\S+)/.exec(logs()) || [])[1]; await api('/api/login', { user: 'admin', password: pw }); ok('用紀錄裡的密碼登入', (await api('/api/me')).u === 'admin', logs());
  const key = JSON.parse(sh('sudo cat data/config.json').o).agentKey; ok('紀錄裡沒有金鑰', !logs().includes(key));
  ok('容器裡不是用 root 執行', sh("docker exec pcwatch sh -c 'cat /proc/1/status' | awk '/^Uid/{print $2}'").o.trim() === '1000'); ok('排程用台北時間', sh(`docker exec pcwatch node -p "new Date().getTimezoneOffset()"`).o.trim() === '-480');
  await fetch(B + '/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': key }, body: JSON.stringify({ id: 'pc1', name: 'PC1', av: '0.0.1' }) }); ok('學生端連得上', (await api('/api/state')).machines.some((m) => m.id === 'pc1'));
  const own = os.networkInterfaces(), ip = Object.values(own).flat().find((i) => i.family === 'IPv4' && !i.internal).address, H = await api('/api/host'); ok('看得到主機真正的 IP（主機網路）', H.host.ips.includes(ip), JSON.stringify(H.host)); ok('讀得到放資料的硬碟', H.disks.some((d) => d.home && d.size > 0), JSON.stringify(H.disks)); console.log(`::notice title=伺服器頁::${enc(H.host.os + '\n' + H.checks.map((c) => `${c.st} ${c.name} ${c.text}`).join('\n'))}`);
  const u = await api('/api/update'); ok('看板說明要在主機更新', u.mode === 'docker' && (await api('/api/update/apply', {})).st === 400);
  ok('健康檢查正常', await until(100, () => sh("docker inspect -f '{{.State.Health.Status}}' pcwatch").o.trim() === 'healthy'), logs());
  sh("docker exec pcwatch sh -c 'kill -9 $(pidof node | tr \" \" \"\\n\" | grep -v ^1$ | head -n 1)'"); await sleep(1000); ok('伺服器當掉會自己重開', await up(), logs());
  await fetch(B + '/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': key }, body: JSON.stringify({ id: 'pc1', name: 'PC1', av: '0.0.1' }) });   // 上面強制結束過，重新回報一次
  fs.writeFileSync(path.join(src, 'server/agent-dist/version.txt'), '9.1.0\n2026-01-01\n'); await sleep(2000); r = sh('docker compose build --pull && docker compose up -d'); ok('更新指令有用', r.code === 0 && (await up('9.1.0')), r.o + logs());
  ck = ''; await api('/api/login', { user: 'admin', password: pw }); ok('更新後帳號和電腦都在', (await api('/api/state')).machines.some((m) => m.id === 'pc1'));
  const t = Date.now(); r = sh('docker compose down'); ok('正常關閉，不用等強制結束', r.code === 0 && Date.now() - t < 9000, `${Date.now() - t} 毫秒`); ok('關掉後資料留在主機', /config\.json/.test(sh('sudo ls data').o));
  ok('映像檔裡沒有資料', sh('docker run --rm --entrypoint ls pcwatch-server /app/data').o.trim() === '');
} catch (e) { ok('測試中途出錯', false, e.stack + '\n' + logs()); }
console.log(`::notice title=結果::${enc(rep.join('\n'))}`); process.exit(bad ? 1 : 0);

// 大量連線測試：node test/load.mjs 100 200 300
// 模擬電腦每 5 秒回報一次（含程式清單、盤點），同時看板開著，再一起下載一個教室檔案
import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import { startServer, sleep } from './lib.mjs';
const Ns = process.argv.slice(2).map(Number).filter(Boolean); if (!Ns.length) Ns.push(100, 200, 300);
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
const procs = Array.from({ length: 180 }, (_, i) => ({ n: 'process-' + i, p: 1000 + i, s: i % 3 ? 0 : 1, m: 50 + i, u: 'student', c: i * 3 }));
const inv = (i) => ({ name: 'PC' + i, os: 'Microsoft Windows 11 Pro', ver: '25H2', build: '26200.1', maker: 'Dell', model: 'OptiPlex', cpu: 'i5', cores: 6, threads: 12, ramGB: 16, disks: [{ d: 'C:', size: 476, free: 200 }], nics: [{ name: '乙太網路', mac: 'AA-BB-CC-00-' + (i >> 8).toString(16).padStart(2, '0') + '-' + (i & 255).toString(16).padStart(2, '0'), ip: '10.0.' + (i >> 8) + '.' + (i & 255), prefix: 24, gw: '10.0.0.1', status: 'Up' }], software: Array.from({ length: 120 }, (_, k) => ({ n: '軟體 ' + k, v: '1.' + k, pub: '廠商' })), sec: {} });
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : 0; };
console.log('台數\t回報延遲中位/最慢1%\t看板讀取中位/最慢\t失敗\tCPU(單核)\t記憶體\t檔案送完');
for (const N of Ns) {
  const S = await startServer(), lat = [], ui = []; let stop = false, bad = 0; const files = new Map();
  const req = (method, p, body, h = {}) => new Promise((ok, no) => { const r = http.request(S.base + p, { method, agent, headers: { 'X-Agent-Key': S.key, ...h } }, (a) => { const c = []; a.on('data', (d) => c.push(d)); a.on('end', () => ok({ st: a.statusCode, b: Buffer.concat(c) })); }); r.on('error', no); r.end(body); });
  const one = async (i) => {
    await sleep(Math.random() * 5000); let first = true, k = 0, results = [];
    while (!stop) {
      const b = { id: 'pc' + i, name: 'PC' + i, av: '1', blv: 1, net: { rx: 1000, tx: 100 }, act: { fg: 'Chrome', idle: 1, wins: ['a', 'b'] }, upd: { guard: true, bad: '' } };
      if (first) b.inv = inv(i); if (k % 2 === 0) b.stat = { cpu: 5, memTotal: 16000, memUsed: 8000, cSize: 476, cFree: 200, user: 'student' }; if (k % 12 === 0) { b.procs = procs; b.conns = []; }
      if (results.length) { b.results = results; results = []; }
      const t = Date.now();
      try {
        const r = await req('POST', '/api/agent/sync', JSON.stringify(b)), j = JSON.parse(r.b); if (r.st !== 200) bad++;
        lat.push(Math.max(0, Date.now() - t - (j.cmds.length || first ? 0 : 5000))); first = false; k++;
        for (const c of j.cmds) if (c.type === 'classfile') (async () => { for (const f of c.args.files) for (;;) { const x = await req('GET', '/api/agent/classfile?fid=' + f.fid); if (x.st === 503) { await sleep(1500 + Math.random() * 2500); continue; } if (x.st !== 200 || x.b.length !== f.size) bad++; break; } files.set(i, Date.now()); results.push({ cid: c.cid, ok: true, msg: '完成' }); })().catch(() => bad++);
      } catch { bad++; await sleep(1000); }
      await sleep(200);
    }
  };
  const all = Array.from({ length: N }, (_, i) => one(i)); await sleep(12000);
  const st = () => { try { const f = fs.readFileSync(`/proc/${S.proc.pid}/stat`, 'utf8').split(') ')[1].split(' '); return +f[11] + +f[12]; } catch { return 0; } };
  const c0 = st(), t0 = Date.now(); lat.length = 0;
  for (let i = 0; i < 10; i++) { const t = Date.now(); await S.api('/api/state'); ui.push(Date.now() - t); await sleep(2000); }
  const cpu = Math.round((st() - c0) / 100 / ((Date.now() - t0) / 1000) * 100);
  const l1 = [...lat], fid = (await (await fetch(S.base + '/api/class/upload?rel=a.bin', { method: 'POST', headers: { cookie: S.cookie }, body: Buffer.alloc(20 * 1048576, 1) })).json()).fid;
  const t1 = Date.now(); await S.api('/api/class/send', { kind: 'files', ids: Array.from({ length: N }, (_, i) => 'pc' + i), files: [fid] });
  while (files.size < N && Date.now() - t1 < 240000) await sleep(300);
  const ft = Math.round((Date.now() - t1) / 1000); let mem = 0; try { mem = Math.round(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${S.proc.pid}/status`, 'utf8'))[1] / 1024); } catch {}
  const size = Math.round(fs.statSync(path.join(S.dir, 'data/state.json')).size / 1048576 * 10) / 10;
  console.log(`${N}\t${pct(l1, 0.5)}/${pct(l1, 0.99)} ms\t${pct(ui, 0.5)}/${Math.max(...ui)} ms\t${bad}\t${cpu}%\t${mem} MB\t${files.size}/${N} 台 ${ft} 秒（20MB，每台一份）　資料檔 ${size} MB`);
  stop = true; await Promise.all(all); await S.stop();
}
process.exit(0);

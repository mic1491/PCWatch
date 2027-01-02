'use strict';
// 「伺服器」頁：這台主機和 PCWatch 程式自己的狀況。每 5 分鐘留一筆平均值，保留 7 天
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');
const { atomicWrite } = require('./backup.js');
const STEP = 300000, KEEP = 7 * 86400000, GB = 2 ** 30;

module.exports = function host(ctx) {
  const { DATA, state, config, onlineMs, readData, backupLast, version, port, run, https, relays } = ctx;
  const FILE = path.join(DATA, 'host.json');
  let hist = []; try { const h = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (Array.isArray(h)) hist = h.filter((x) => Array.isArray(x) && x.length === 5 && x.every((v) => typeof v === 'number')); } catch {}
  const eld = monitorEventLoopDelay({ resolution: 20 }); eld.enable();
  const online = () => { const n = Date.now(); return Object.values(state.machines).filter((m) => n - (m.lastSeen || 0) < onlineMs).length; };
  const memPct = () => (1 - os.freemem() / os.totalmem()) * 100;

  // CPU 和傳輸量：每 5 秒量一次差值
  const ticks = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return [a[0] + t - c.times.idle, a[1] + t]; }, [0, 0]);
  const socks = new Set(); let gone = 0;
  const bytes = () => { let n = gone; for (const s of socks) n += (s.bytesRead || 0) + (s.bytesWritten || 0); return n; };
  function attach(server) { server.on('connection', (s) => { socks.add(s); s.on('close', () => { socks.delete(s); gone += (s.bytesRead || 0) + (s.bytesWritten || 0); }); }); }
  let pt = ticks(), pb = 0, pc = process.cpuUsage(), pAt = Date.now(), cpu = 0, bps = 0, own = 0, syncs = 0, rate = 0, lag = 0;
  let acc = [];
  function sample() {
    const t = ticks(), b = bytes(), c = process.cpuUsage(), now = Date.now(), dt = Math.max(1, now - pAt);
    if (t[1] > pt[1]) cpu = Math.max(0, Math.min(100, (t[0] - pt[0]) / (t[1] - pt[1]) * 100));
    bps = Math.max(0, (b - pb) / dt * 1000); own = (c.user + c.system - pc.user - pc.system) / 1000 / dt * 100 / Math.max(1, os.cpus().length);
    rate = syncs / dt * 60000; syncs = 0; lag = Math.max(0, eld.percentile(99) / 1e6 - 20); eld.reset();
    pt = t; pb = b; pc = c; pAt = now;
    acc.push([cpu, memPct(), bps, online()]);
  }
  function roll(now = Date.now()) {
    if (!acc.length) return;
    const av = (i) => acc.reduce((a, x) => a + x[i], 0) / acc.length;
    hist.push([now, Math.round(av(0)), Math.round(av(1)), Math.round(av(2)), Math.round(av(3))]); acc = [];
    hist = hist.filter((x) => x[0] > now - KEEP && x[0] <= now);
    try { atomicWrite(FILE, JSON.stringify(hist)); } catch {}
  }
  setInterval(sample, 5000).unref(); setInterval(roll, STEP).unref();

  // 硬碟：Windows 找 C 到 Z；其他系統看根目錄，資料放在別顆硬碟時也看那一顆。沒回應的（例如斷線的網路磁碟）不要拖住看板
  let disks = [], sizes = null, slowAt = 0, slowBusy = false;
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms, null))]);
  async function dirSize(d, depth = 0) {
    let n = 0; if (depth > 6) return 0;
    let es; try { es = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return 0; }
    for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) n += await dirSize(f, depth + 1); else if (e.isFile()) { try { n += (await fs.promises.stat(f)).size; } catch {} } }
    return n;
  }
  async function slow() {
    if (slowBusy) return; slowBusy = true;
    try {
      const win = process.platform === 'win32', dev = (f) => { try { return fs.statSync(f).dev; } catch { return 0; } }, apart = !win && dev('/') !== dev(DATA);
      const home = win ? path.resolve(DATA).slice(0, 2).toUpperCase() : apart ? '資料' : '/';
      const names = win ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => c + ':') : run === 'docker' && apart ? ['資料'] : apart ? ['/', '資料'] : ['/'];
      disks = (await Promise.all(names.map(async (n) => { const s = await within(fs.promises.statfs(win ? n + '\\' : n === '/' ? n : DATA).catch(() => null), 3000); const size = s ? s.blocks * s.bsize : 0; return size ? { name: n, size, free: s.bavail * s.bsize, home: n === home } : null; }))).filter(Boolean);
      const parts = [['packages', '派送的安裝檔'], ['class', '教室傳的檔案'], ['backup', '自動備份'], ['backup-prev', '上一版程式'], ['vnc', '遠端控制安裝檔']], out = [];
      for (const [d, n] of parts) out.push({ name: n, size: await dirSize(path.join(DATA, d)) });
      const all = await dirSize(DATA); out.push({ name: '電腦資料與紀錄', size: Math.max(0, all - out.reduce((a, x) => a + x.size, 0)) });
      sizes = { all, parts: out.filter((x) => x.size > 0).sort((a, b) => b.size - a.size) }; slowAt = Date.now();
    } finally { slowBusy = false; }
  }

  const age = (n) => { try { return Date.now() - fs.statSync(path.join(DATA, n)).mtimeMs; } catch { return Infinity; } };
  function checks() {
    const c = [], add = (st, name, text) => c.push({ st, name, text }), win = process.platform === 'win32', t = (x) => new Date(x).toLocaleString('sv').slice(0, 16);
    const last = hist.slice(-3), hot = last.length === 3 && last.every((x) => x[1] >= 90), mem = memPct();
    add(hot ? 'warn' : 'ok', '處理器', hot ? '已經連續 15 分鐘超過 90%' : `目前 ${Math.round(cpu)}%`);
    if (process.platform === 'darwin') add('ok', '記憶體', 'macOS 平常就會把記憶體用滿，不列警示');
    else add(mem >= 92 ? 'warn' : 'ok', '記憶體', mem >= 92 ? `用了 ${Math.round(mem)}%，快滿了` : `用了 ${Math.round(mem)}%`);
    const h = disks.find((d) => d.home);
    if (h) { const g = h.free / GB, bad = g < 5, w = bad || h.free / h.size < 0.1; add(bad ? 'bad' : w ? 'warn' : 'ok', `硬碟 ${h.name}`, `剩 ${g.toFixed(g < 10 ? 1 : 0)} GB${bad ? '，快滿了，資料可能存不進去' : w ? '，建議清一下' : ''}`); }
    add(lag > 300 ? 'warn' : 'ok', '看板反應', lag > 300 ? `程式有點忙，延遲 ${Math.round(lag)} 毫秒` : '順暢');
    const ba = backupLast(), ok = ba.ok && Date.now() - ba.ok < 3 * 86400000;
    add(ba.err ? 'bad' : ok ? 'ok' : 'warn', '自動備份', ba.err ? '上次失敗：' + ba.err : ba.ok ? `上次成功 ${t(ba.ok)}` : '還沒有備份過');
    if (ba.mailErr) add('warn', '備份寄信', '上次寄送失敗：' + ba.mailErr);
    if (win || run === 'service' || run === 'docker') { const a = age('watch.json'); add(a < 300000 || process.uptime() < 180 ? 'ok' : 'warn', '自動重啟保護', a < 300000 ? '運作中，卡住會自己重啟' : process.uptime() < 180 ? '剛啟動，準備中' : '沒有在運作，卡住時不會自己重啟'); }
    if (!win && new Date().getTimezoneOffset() === 0) add('warn', '時區', '伺服器用的是 UTC 時間，排程會差 8 小時。請把時區改成台北');
    add(https ? 'ok' : 'warn', '連線加密', https ? '已使用 https' : '沒有加密（http），不要開放校外連線');
    return c;
  }
  async function api(req, res, send) {
    if (Date.now() - slowAt > 600000) { const p = slow(); if (!slowAt) await within(p, 4000); }
    const W = readData('watch.json'), C = readData('crash.json'), cs = checks(), day = Date.now() - 30 * 86400000;
    return send(res, 200, {
      now: Date.now(), checks: cs, level: cs.some((x) => x.st === 'bad') ? 'bad' : cs.some((x) => x.st === 'warn') ? 'warn' : 'ok',
      host: { name: os.hostname(), os: osName(), cpu: ((os.cpus()[0] || {}).model || '').trim(), threads: os.cpus().length, upS: os.uptime(), ips: Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address) },
      app: { ver: version(), node: process.version, port: port(), upS: process.uptime(), rss: process.memoryUsage().rss, cpu: own, conns: socks.size, relays: relays(), rate },
      live: { cpu, mem: memPct(), memUsed: os.totalmem() - os.freemem(), memTotal: os.totalmem(), bps, online: online(), total: Object.keys(state.machines).length },
      disks, sizes, hist, restarts: (W && Array.isArray(W.restarts) ? W.restarts : []).filter((x) => x.at > day).slice(-10).reverse(), crash: C && C.at > day ? C : null,
      autoUpdate: config.autoUpdate === true,
    });
  }
  function osName() { try { const v = os.version(); if (process.platform === 'win32') return `${v}（${os.release()}）`; } catch {} 
    if (process.platform === 'darwin') return `macOS（Darwin ${os.release()}）`;
    let n = ''; try { n = (/^PRETTY_NAME="?([^"\n]+)/m.exec(fs.readFileSync('/etc/os-release', 'utf8')) || [])[1] || ''; } catch {}
    return run === 'docker' ? `Docker 容器（主機核心 ${os.release()}）` : n || `${os.type()} ${os.release()}`; }
  return { attach, api, onSync: () => { syncs++; }, sample, roll, _hist: () => hist };
};

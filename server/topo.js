'use strict';
// 拓樸：用每台回報的 IP、閘道，整理成 對外 IP → 網段 → 電腦
module.exports = function topo(ctx) {
  const { state, live, send, readJson, str, touch, netOf, clientOf, ONLINE_MS } = ctx;
  const S = state.topo = Object.assign({ names: {} }, state.topo);
  const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const num = (ip) => { const m = V4.exec(ip); return m ? m.slice(1).reduce((a, x) => a * 256 + +x, 0) : null; };
  const dot = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
  function subnet(ip, prefix) {
    const n = num(ip); if (n === null) return '';
    const p = prefix >= 8 && prefix <= 30 ? prefix : 24, size = 2 ** (32 - p);   // 舊版 agent 沒回報遮罩，先當 /24
    return `${dot(Math.floor(n / size) * size)}/${p}`;
  }
  // 一台電腦現在在哪裡
  function where(m) {
    const n = netOf(m), pub = clientOf(m), sub = subnet(n.ip, n.prefix), direct = !pub || pub === n.ip;
    const z = `z|${n.gwMac || `${direct ? 'lan' : pub}|${n.gw}`}|${sub}`;
    return { n, pub: direct ? '' : pub, direct, sub, z };
  }
  // 換了網路就記下前一個位置（只留一個）
  function onSync(m) {
    if (!m.inv) return;
    const w = where(m); if (!w.sub) return;
    const o = m.where; if (o && o.z === w.z) return;
    // 舊版 agent 沒有閘道 MAC，更新後才有，那不算換位置
    const moved = o && (o.sub !== w.sub || (o.gm && w.n.gwMac && o.gm !== w.n.gwMac));
    if (o && !moved && S.names[o.z] && !S.names[w.z]) S.names[w.z] = S.names[o.z];   // 自己取的名稱要跟過去
    if (moved) m.prev = { z: m.where.z, sub: m.where.sub, at: Date.now() };
    m.where = { z: w.z, sub: w.sub, gm: w.n.gwMac }; touch();
  }
  const sum = (l, f) => l.reduce((a, x) => a + (f(x) || 0), 0);
  function build() {
    const now = Date.now(), zones = new Map();
    for (const m of Object.values(state.machines)) {
      const w = where(m), L = live.get(m.id) || {}, on = now - (m.lastSeen || 0) < ONLINE_MS, st = L.stat || {};
      if (!zones.has(w.z)) zones.set(w.z, { z: w.z, pub: w.pub, sub: w.sub, gw: w.n.gw, gwMac: w.n.gwMac, dns: w.n.dns, name: S.names[w.z] || '', pcs: [] });
      const g = zones.get(w.z);
      if (!g.gw && w.n.gw) g.gw = w.n.gw; if (!g.dns && w.n.dns) g.dns = w.n.dns;
      const wired = w.n.wifi === false, slow = wired && /^(10|100) Mbps$/i.test(w.n.speed);
      g.pcs.push({
        id: m.id, name: m.label || m.name, group: m.group || '', on, last: m.lastSeen || 0, byCmd: !on && (L.log || []).some((c) => /^(shutdown|restart)$/.test(c.type) && c.status !== 'fail' && Math.abs((m.lastSeen || 0) - c.at) < 3700000), ip: w.n.ip, mac: w.n.mac, dhcp: w.n.dhcp, wifi: w.n.wifi, speed: w.n.speed, slow,
        laptop: !!(m.inv && m.inv.laptop), rtt: on && typeof st.rtt === 'number' ? st.rtt : null, rx: on && L.net ? L.net.rx : 0, tx: on && L.net ? L.net.tx : 0,
        prev: m.prev ? { name: S.names[m.prev.z] || m.prev.sub, at: m.prev.at } : null,
      });
    }
    for (const g of zones.values()) {
      const off = g.pcs.filter((x) => !x.on), ips = new Map();
      g.on = g.pcs.length - off.length;
      // 三台以上、幾乎同時不見，才說可能是網路問題；陸續關機不算
      const ls = off.map((x) => x.last);
      g.down = !g.on && off.length >= 3 && off.filter((x) => x.byCmd).length < off.length / 2 &&   // 從看板關機的不算
         Math.max(...ls) - Math.min(...ls) < 90000;
      for (const x of g.pcs) if (x.on && x.ip) { if (ips.has(x.ip)) { x.clash = ips.get(x.ip).clash = true; } else ips.set(x.ip, x); }
      g.rx = sum(g.pcs, (x) => x.rx); g.tx = sum(g.pcs, (x) => x.tx);
      g.warn = g.pcs.filter((x) => x.slow || x.clash).length;
      g.pcs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    }
    const names = {}; for (const [k, v] of Object.entries(S.names)) if (k.startsWith('p|')) names[k.slice(2)] = v;
    return { now, zones: [...zones.values()], pubs: names };
  }
  async function api(p, req, res) {
    if (p === '/api/topo' && req.method === 'GET') return send(res, 200, build());
    if (p === '/api/topo/name' && req.method === 'POST') {
      const b = await readJson(req, 5000), k = str(b.key, 200), n = str(b.name, 40).trim();
      if (!/^[zp]\|/.test(k)) return send(res, 400, { error: '找不到這一區' });
      if (n) S.names[k] = n; else delete S.names[k];
      touch(); return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }
  return { api, onSync };
};

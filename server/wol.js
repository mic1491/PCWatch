'use strict';
// 網路喚醒（Wake-on-LAN）。喚醒訊號只能在同一個網段裡廣播，過不了路由器，所以兩路一起送：
//   1. 伺服器自己廣播（電腦和伺服器同一個網段時有用）
//   2. 請同網段、正開著的電腦代送（電腦在別的內網時，只有這一路有用）
const dgram = require('dgram');
const os = require('os');
const WAIT = 5 * 60000, PEERS = 2;

module.exports = function wol(ctx) {
  const { state, getLive, live, enqueue, logEvent, onlineMs, rand, touch } = ctx;
  const on = (m) => Date.now() - (m.lastSeen || 0) < onlineMs, label = (m) => m.label || m.name;
  const norm = (x) => { const h = String(x || '').replace(/[^0-9a-f]/gi, '').toUpperCase(); return h.length === 12 && !/^(0{12}|F{12})$/.test(h) ? h : ''; };
  // 只有有線網卡能從關機喚醒；沒標是不是無線的（舊資料）也試
  const macsOf = (m) => [...new Set(((m.inv && m.inv.nics) || []).filter((n) => n && n.wifi !== true && !/wi-?fi|wireless|無線|bluetooth|藍牙/i.test(`${n.name} ${n.desc}`)).map((n) => norm(n.mac)).filter(Boolean))].slice(0, 4);
  const packet = (mac) => Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(Buffer.from(mac, 'hex'))]);
  const wait = new Map();   // 電腦 id → { cid, at, by }

  // 伺服器自己送：每張網卡的廣播位址都送
  function targets() {
    const l = new Set(['255.255.255.255']);
    for (const i of Object.values(os.networkInterfaces()).flat()) if (i && i.family === 'IPv4' && !i.internal) { const a = i.address.split('.').map(Number), k = i.netmask.split('.').map(Number); l.add(a.map((x, j) => (x & k[j]) | (~k[j] & 255)).join('.')); }
    return [...l];
  }
  function cast(macs) {
    const s = dgram.createSocket('udp4'); s.on('error', () => { try { s.close(); } catch {} });
    s.bind(0, () => {
      try { s.setBroadcast(true); } catch { return; }
      let n = 0; const go = () => { for (const mac of macs) for (const h of targets()) for (const p of [9, 7]) s.send(packet(mac), p, h, () => {}); if (++n < 3) setTimeout(go, 400); else setTimeout(() => { try { s.close(); } catch {} }, 500); };
      go();
    });
  }
  // 同一個網段、開著、會代送的電腦；有線的優先
  function peers(m) {
    const z = m.where && m.where.z; if (!z) return [];
    return Object.values(state.machines).filter((x) => x.id !== m.id && x.wol && on(x) && x.where && x.where.z === z).sort((a, b) => macsOf(b).length - macsOf(a).length).slice(0, PEERS);
  }
  function wake(ids, who = '') {
    const r = { sent: 0, already: 0, nomac: [], lone: [] }, all = [], per = new Map();
    for (const id of new Set(ids)) {
      const m = state.machines[id]; if (!m) continue;
      if (on(m)) { r.already++; continue; }
      const macs = macsOf(m); if (!macs.length) { r.nomac.push(label(m)); continue; }
      const p = peers(m); all.push(...macs); r.sent++;
      for (const x of p) { if (!per.has(x.id)) per.set(x.id, []); per.get(x.id).push(...macs); }
      if (!p.length) r.lone.push(label(m));
      const L = getLive(id), cid = rand(4);
      L.log.unshift({ cid, type: 'wol', name: '遠端開機', args: {}, at: Date.now(), status: 'sent', msg: p.length ? `已送出，由 ${p.map(label).join('、')} 代送` : '已從伺服器送出' }); if (L.log.length > 40) L.log.length = 40;
      wait.set(id, { cid, at: Date.now(), lone: !p.length });
    }
    if (all.length) { cast(all); for (const [id, macs] of per) for (let i = 0; i < macs.length; i += 100) enqueue(id, 'wol', { macs: macs.slice(i, i + 100) }); }
    if (r.sent) { logEvent('command', '', `${who}遠端開機，${r.sent} 台`, { n: r.sent }); touch(); }
    return r;
  }
  const done = (id, st, msg) => { const w = wait.get(id); wait.delete(id); const e = ((live.get(id) || {}).log || []).find((x) => x.cid === w.cid); if (e) { e.status = st; e.msg = msg; e.doneAt = Date.now(); } };
  function onSync(m, b) {
    m.wol = !!(b.upd && b.upd.wol);
    const w = wait.get(m.id); if (w) { m.wokeAt = Date.now(); done(m.id, 'ok', `開機了，花了 ${Math.max(1, Math.round((Date.now() - w.at) / 1000))} 秒`); }
  }
  setInterval(() => { for (const [id, w] of wait) if (Date.now() - w.at > WAIT) done(id, 'fail', w.lone ? '5 分鐘內沒有開機。同一個網段沒有其他開著的電腦可以代送，訊號可能到不了' : '5 分鐘內沒有開機。請確認 BIOS 已開啟網路喚醒，並到「維護 → 遠端開機」檢查這台的設定'); }, 15000).unref();
  return { wake, onSync, peers, macsOf, packet, waiting: (id) => (wait.has(id) ? wait.get(id).at : 0) };
};

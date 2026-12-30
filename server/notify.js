'use strict';
// 出事寄信通知。同一件事只寄一次，處理好之後再發生才會再寄；一小時最多一封，幾件事合成一封
const fs = require('fs');
const path = require('path');
const { atomicWrite, sendMail: realSend } = require('./backup.js');
const HOUR = 3600000, DAY = 86400000;

module.exports = function notify(ctx) {
  const { DATA, config, saveConfig, state, send, readJson, logEvent, backupLast } = ctx, sendMail = ctx.sendMail || realSend;
  const N = config.notify = Object.assign({ on: true, offDays: 7 }, config.notify);
  const FILE = path.join(DATA, 'notify.json');
  let S = { told: {}, queue: [], sentAt: 0, tryAt: 0, err: '' };
  try { S = Object.assign(S, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
  const keep = () => { try { atomicWrite(FILE, JSON.stringify(S)); } catch {} };
  const mailCfg = () => { const m = config.backup && config.backup.mail; return m && m.to && m.user && m.pass ? m : null; };

  function add(key, text) {   // 單次事件（更新失敗、伺服器重啟）
    if (!N.on) return;
    if (S.told[key]) return;
    S.told[key] = Date.now(); S.queue.push({ at: Date.now(), text: String(text).slice(0, 300) }); if (S.queue.length > 200) S.queue.shift(); keep();
  }
  function cond(key, bad, text) {   // 持續狀態：好了就清掉，下次再壞會再通知
    if (bad) add(key, text); else if (S.told[key]) { delete S.told[key]; keep(); }
  }
  function disk() { try { const s = fs.statfsSync(DATA); return { free: s.bavail * s.bsize, size: s.blocks * s.bsize }; } catch { return null; } }
  function check(now = Date.now()) {
    if (!N.on) return;
    const lost = [];
    for (const m of Object.values(state.machines)) {
      const k = 'off:' + m.id, bad = N.offDays > 0 && now - (m.lastSeen || 0) > N.offDays * DAY;
      if (bad && !S.told[k]) { S.told[k] = now; lost.push(m.label || m.name); }
      if (!bad && S.told[k]) delete S.told[k];
    }
    if (lost.length) { S.queue.push({ at: now, text: `${lost.length} 台電腦超過 ${N.offDays} 天沒有回報：${lost.slice(0, 30).join('、')}${lost.length > 30 ? '…' : ''}` }); keep(); }
    const d = disk();
    if (d) cond('disk', d.free < 5 * 2 ** 30, `伺服器硬碟只剩 ${(d.free / 2 ** 30).toFixed(1)} GB，快滿了`);
    const b = backupLast(); cond('backup', !!b.err, '自動備份失敗：' + b.err); cond('bmail', !!b.mailErr, '備份寄送失敗：' + b.mailErr);
    for (const [k, t] of Object.entries(S.told)) if (/^(update|stop|srv):/.test(k) && now - t > 90 * DAY) delete S.told[k];
  }
  const body = (l) => l.map((x) => `・${new Date(x.at).toLocaleString('sv').slice(0, 16)}　${x.text}`).join('\n');
  async function flush(now = Date.now()) {
    const m = mailCfg();
    if (!N.on || !m || !S.queue.length || now - S.sentAt < HOUR || now - S.tryAt < HOUR) return false;
    const l = S.queue.slice(); S.tryAt = now; keep();
    try {
      await sendMail(Object.assign({}, m, { subject: `PCWatch 通知：${l.length === 1 ? l[0].text.slice(0, 40) : l.length + ' 件事要注意'}`, text: `PCWatch 伺服器發現：\n\n${body(l)}\n\n請到看板查看。不想收到通知，可以在看板「備份」頁的「出事時通知我」關掉。\n` }));
      S.queue.splice(0, l.length); S.sentAt = now; S.err = ''; keep(); logEvent('system', '', `已寄出通知信（${l.length} 件）`); return true;
    } catch (e) { S.err = e.message; keep(); return false; }
  }
  let busy = false;
  async function tick() { if (busy) return; busy = true; try { check(); await flush(); } finally { busy = false; } }
  // 開機先等 10 分鐘，讓電腦有時間連回來
  setTimeout(() => { tick().catch(() => {}); setInterval(() => tick().catch(() => {}), 300000).unref(); }, 600000).unref();

  async function api(p, req, res) {
    if (p === '/api/notify' && req.method === 'GET') return send(res, 200, { on: N.on, offDays: N.offDays, mail: !!mailCfg(), to: mailCfg() ? mailCfg().to : '', wait: S.queue.length, sentAt: S.sentAt, err: S.err });
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const b = await readJson(req);
    if (p === '/api/notify') { N.on = !!b.on; N.offDays = Math.max(0, Math.min(365, parseInt(b.offDays, 10) || 0)); if (!N.on) { S.queue = []; keep(); } saveConfig(); return send(res, 200, { ok: true }); }
    if (p === '/api/notify/test') {
      const m = mailCfg(); if (!m) return send(res, 400, { error: '請先在上面填好寄信資料並儲存' });
      try { await sendMail(Object.assign({}, m, { subject: 'PCWatch 通知測試', text: '收到這封信，代表出事時的通知寄得到你的信箱。\n' })); return send(res, 200, { ok: true }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    return send(res, 404, { error: 'not found' });
  }
  return { add, check, flush, api, _s: () => S };
};

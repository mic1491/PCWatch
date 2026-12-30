'use strict';
// 分批更新：新版先給試用電腦，確認沒問題才放給全部。
// 電腦端看到伺服器回報的版本（av）和自己不同就會更新，所以只要由這裡決定「要不要告訴它」。
// Windows 和 macOS／Linux 版本分開算（key = win / unix）。
const crypto = require('crypto');
const DAY = 86400000, STOP_AFTER = 3;   // 放給全部之後，這麼多台退回就停

module.exports = function rollout(ctx) {
  const { config, saveConfig, state, touch, vers, addAlert, logEvent, send, readJson, str, onlineMs, notify } = ctx;
  const R = config.rollout = Object.assign({ trial: [], released: {}, auto: false }, config.rollout);
  const kindOf = (m) => (m.plat ? 'unix' : 'win');
  const all = (k) => Object.values(state.machines).filter((m) => kindOf(m) === k);
  const on = (m, now = Date.now()) => now - (m.lastSeen || 0) < onlineMs;
  const label = (m) => m.label || m.name;
  // 全新的伺服器還沒有任何電腦，沒有舊版要保護
  let fresh = false;
  if (!Object.keys(state.machines).length) for (const k of ['win', 'unix']) if (!R.released[k] && vers(k)) { R.released[k] = { ver: vers(k), at: Date.now() }; fresh = true; }
  if (fresh) saveConfig();

  const isReleased = (k) => !!vers(k) && !!R.released[k] && R.released[k].ver === vers(k);
  const bads = (k) => all(k).filter((m) => m.updBad && m.updBad.ver === vers(k));
  // 該告訴這台哪個版本；空字串 = 維持現在的
  function offer(m) {
    const k = kindOf(m), cur = vers(k);
    if (m.updTest && m.updTest.st === 'wait') return m.updTest.ver;
    if (!cur) return '';
    if (m.updBad && m.updBad.ver === cur && !m.updRetry) return '';
    if (isReleased(k)) return !R.released[k].stop || m.agentVer === cur ? cur : '';
    return R.trial.includes(m.id) ? cur : '';
  }
  // 每次回報：記下換版本的時間、有沒有退回
  function onSync(m, b, oldVer) {
    const now = Date.now(), u = b.upd && typeof b.upd === 'object' ? b.upd : null, k = kindOf(m);
    m.guard = !!(u && u.guard);
    if (m.agentVer !== oldVer) { m.updAt = now; if (m.updRetry && m.agentVer === vers(k)) delete m.updRetry; }
    const bad = u ? str(u.bad, 40) : '', why = u ? str(u.why, 200) : '';
    const T = m.updTest;
    if (T && T.st === 'wait' && bad === T.ver) {
      T.st = 'ok'; T.done = now; logEvent('system', m.id, `${label(m)} 測試退回成功，${Math.round((now - T.at) / 60000)} 分鐘內自己回來`, { mname: label(m) }); touch(); return;
    }
    if (T && T.st === 'wait' && now - T.at > 30 * 60000) { T.st = 'fail'; T.done = now; touch(); }
    if (/^test-/.test(bad)) return;
    // 開機會還原的電腦，重開後不記得自己失敗過，所以要真的更新成功（或又有更新的版本）才清掉
    if (!bad) { if (m.updBad && (m.agentVer === m.updBad.ver || m.updBad.ver !== vers(k))) { delete m.updBad; touch(); } return; }
    if (m.updBad && m.updBad.ver === bad) return;
    m.updBad = { ver: bad, why, at: now }; delete m.updRetry; touch();
    addAlert(m.id, 'update', `${label(m)} 更新到 ${bad} 失敗，已自動退回 ${m.agentVer || '舊版'}${why ? `（${why}）` : ''}`, { proc: bad }, 0);
    notify('update:' + m.id + bad, `${label(m)} 更新到 ${bad} 失敗，已自動退回舊版${why ? `（${why}）` : ''}`);
    const rl = R.released[k];
    if (isReleased(k) && !rl.stop && bads(k).filter((x) => x.updBad.at > rl.at).length >= STOP_AFTER) {
      rl.stop = true; saveConfig();
      logEvent('system', '', `${bad} 已有 ${STOP_AFTER} 台退回，停止放給其他電腦`);
      notify('stop:' + bad, `學生端 ${bad} 已有 ${STOP_AFTER} 台更新失敗，已停止放給其他電腦。`);
    }
  }
  function status(k) {
    const now = Date.now(), cur = vers(k), ms = all(k), trial = ms.filter((m) => R.trial.includes(m.id)), bad = bads(k);
    const done = trial.filter((m) => m.agentVer === cur), old = ms.filter((m) => m.agentVer !== cur);
    return {
      kind: k, cur, total: ms.length, old: old.length, released: isReleased(k), stopped: !!(isReleased(k) && R.released[k].stop),
      since: done.length ? Math.max(...done.map((m) => m.updAt || now)) : 0,   // 最晚更新的那台從什麼時候開始算
      trial: trial.map((m) => ({ id: m.id, name: label(m), ver: m.agentVer || '', done: m.agentVer === cur, online: on(m, now), at: m.updAt || 0, guard: !!m.guard, test: m.updTest || null })),
      bad: bad.map((m) => ({ id: m.id, name: label(m), why: m.updBad.why, at: m.updBad.at, retry: !!m.updRetry })),
    };
  }
  const canAuto = (s) => s.old > 0 && !s.released && !s.bad.length && s.trial.length > 0 && s.trial.every((t) => t.done) && s.trial.some((t) => t.online) && Date.now() - s.since >= DAY;
  function release(k, how) {
    R.released[k] = { ver: vers(k), at: Date.now() }; saveConfig();
    logEvent('system', '', `學生端 ${vers(k)}（${k === 'win' ? 'Windows' : 'macOS、Linux'}）放給全部電腦${how}`);
  }
  function tick() { if (R.auto) for (const k of ['win', 'unix']) if (canAuto(status(k))) release(k, '（試用滿 24 小時，自動放行）'); }
  setInterval(() => { try { tick(); } catch (e) { console.error('分批更新檢查失敗', e.message); } }, 600000).unref();

  function warn() {
    const w = [];
    for (const k of ['win', 'unix']) {
      const s = status(k), n = k === 'win' ? 'Windows' : 'macOS、Linux';
      if (!s.cur || !s.old) continue;
      if (s.stopped) w.push({ go: 'setup', text: `${n} 學生端 ${s.cur} 有電腦更新失敗，已停止放給其他電腦` });
      else if (s.released) continue;
      else if (s.bad.length) w.push({ go: 'setup', text: `試用電腦更新到 ${s.cur} 失敗，已自動退回，先不要放給全部` });
      else if (!s.trial.length) w.push({ go: 'setup', ok: true, text: `${n} 學生端有新版 ${s.cur}，請先指定試用電腦` });
    }
    return w;
  }
  // 測試退回用的壞版本：開得起來，但永遠不會連上看板
  function testFile(ver, name, text) {
    if (!/^test-[a-z0-9]{8}$/.test(ver) || !Object.values(state.machines).some((m) => m.updTest && m.updTest.ver === ver && m.updTest.st === 'wait')) return null;
    if (name === 'version.txt') return ver + '\r\n測試退回用\r\n';
    if (name !== 'agent.ps1') return text;
    const mark = "$ErrorActionPreference = 'Continue'";
    const i = text.indexOf(mark); if (i < 0) return null;
    return text.slice(0, i) + '# PCWatch 測試退回：故意不連線\r\nif (-not $Job) { while ($true) { Start-Sleep -Seconds 30 } }\r\n' + text.slice(i);
  }
  async function api(p, req, res) {
    if (p === '/api/rollout' && req.method === 'GET') return send(res, 200, { auto: R.auto, trial: R.trial, win: status('win'), unix: status('unix') });
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const b = await readJson(req), k = b.kind === 'unix' ? 'unix' : 'win';
    if (p === '/api/rollout/settings') {
      if (Array.isArray(b.trial)) R.trial = [...new Set(b.trial.map((x) => str(x, 64)))].filter((x) => state.machines[x]).slice(0, 20);
      if (b.auto !== undefined) R.auto = !!b.auto;
      saveConfig(); return send(res, 200, { ok: true });
    }
    if (p === '/api/rollout/release') { release(k, ''); return send(res, 200, { ok: true }); }
    const m = state.machines[str(b.id, 64)]; if (!m) return send(res, 404, { error: '找不到這台電腦' });
    if (p === '/api/rollout/retry') { m.updRetry = true; touch(); return send(res, 200, { ok: true }); }
    if (p === '/api/rollout/test') {
      if (m.plat) return send(res, 400, { error: '測試退回目前只有 Windows' });
      if (!on(m)) return send(res, 400, { error: '這台沒有在線' });
      if (!m.guard) return send(res, 400, { error: '這台還沒有自動退回的功能，請先更新到最新版，等幾分鐘再試' });
      if (m.updTest && m.updTest.st === 'wait' && Date.now() - m.updTest.at < 30 * 60000) return send(res, 400, { error: '這台正在測試中' });
      m.updTest = { ver: 'test-' + crypto.randomBytes(4).toString('hex'), at: Date.now(), st: 'wait' }; touch();
      logEvent('system', m.id, `${label(m)} 開始測試退回`, { mname: label(m) });
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }
  return { offer, onSync, warn, api, testFile, status, tick, retry: (m) => !!m.updRetry };
};

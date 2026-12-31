'use strict';
// 誰在吃記憶體：把同名程式加總、看有沒有越用越多、換成白話原因和建議。只給建議，不會自己動手
const HIGH = 90, CALM = 80, HOLD = 10 * 60000, STEP = 5 * 60000, KEEP = 6 * 3600000, AGAIN = 6 * 3600000;
const gb = (mb) => (mb / 1024).toFixed(1) + ' GB';
// [比對, 顯示名稱, 種類, 原因, 建議]。種類：app 可以關、doc 可能有沒存的檔案、sys 不能關、av 防毒、self 我們自己、game 遊戲
const KNOWN = [
  [/^(chrome|msedge|firefox|brave|opera|google chrome|microsoft edge|safari)$/i, (n) => ({ chrome: 'Chrome', msedge: 'Edge', firefox: 'Firefox' }[n.toLowerCase()] || n), 'app', '分頁或擴充功能開太多', '請使用者關掉不用的分頁，或直接關閉瀏覽器'],
  [/^msedgewebview2$/i, () => 'WebView2（其他軟體內嵌的網頁）', 'app', '由 Teams、Widgets 這類軟體開的', '關掉用不到的 Teams 或小工具'],
  [/^(winword|excel|powerpnt|onenote|outlook|soffice\.bin|microsoft (word|excel|powerpoint))$/i, (n) => ({ winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint', outlook: 'Outlook', onenote: 'OneNote', 'soffice.bin': 'LibreOffice' }[n.toLowerCase()] || n), 'doc', '開了大檔案或很多份文件', '先傳訊息請使用者存檔，再關閉'],
  [/^(photoshop|illustrator|premiere|afterfx|indesign|acad|sketchup|blender|unity|devenv|code)/i, (n) => n, 'doc', '繪圖、剪輯或開發軟體本來就吃很多', '正在上課用就不用處理；沒在用再請使用者存檔關閉'],
  [/^(msmpeng|mssense|nissrv|avastsvc|avp|ekrn|coreserviceshell|ntrtscan)$/i, () => '防毒軟體', 'av', '可能正在掃描', '先等掃描完，通常一小時內會降。每天同一時間都這樣，就改掃描時間'],
  [/^(teams|ms-teams|line|discord|slack|zoom|webex|telegram)$/i, (n) => ({ 'ms-teams': 'Teams', line: 'LINE' }[n.toLowerCase()] || n), 'app', '通訊軟體常駐在背景', '沒在用就關閉，並取消開機自動啟動'],
  [/^(onedrive|googledrivefs|dropbox)$/i, (n) => ({ googledrivefs: 'Google 雲端硬碟' }[n.toLowerCase()] || n), 'app', '正在同步大量檔案', '等同步完，或先關閉'],
  [/^(steam|steamwebhelper|epicgameslauncher|roblox.*|riotclient.*|leagueclient.*|league of legends|valorant.*|garena.*|battle\.net|minecraft.*|tlauncher.*)$/i, (n) => n, 'game', '這是遊戲或遊戲平台', '關閉，也可以加進黑名單'],
  [/^(vmmem|vmmemwsl|vmwp|vmware-vmx|virtualboxvm|qemu.*)$/i, () => '虛擬機器', 'sys', '有虛擬機器或 WSL 在執行', '到那台電腦關掉虛擬機器；不需要就停用'],
  [/^memory compression$/i, () => 'Windows 記憶體壓縮', 'sys', '記憶體不夠，Windows 在壓縮資料，是結果不是原因', '看其他吃最多的程式'],
  [/^(searchindexer|searchhost)$/i, () => 'Windows 搜尋', 'sys', '正在建立搜尋索引', '等它做完；一直很高就重新開機'],
  [/^(tiworker|trustedinstaller|wuauserv|musnotification)$/i, () => 'Windows 更新', 'sys', '正在安裝更新', '等更新裝完再重新開機'],
  [/^(svchost|system|registry|lsass|csrss|wininit|winlogon|services|smss|dwm|explorer|sihost|fontdrvhost|wmiprvse|spoolsv|launchd|kernel_task|windowserver|systemd|gnome-shell|xorg)$/i, (n) => (/^svchost$/i.test(n) ? 'Windows 背景服務' : n), 'sys', '系統程式', '不能關閉。明顯比別台高，就重新開機'],
];
function know(n) { for (const [re, nm, kind, why, tip] of KNOWN) if (re.test(n)) return { name: nm(n), kind, why, tip }; return { name: n, kind: 'app', why: '', tip: '不認得這個程式。先確認是不是正常安裝的軟體，再決定要不要關' }; }

module.exports = function memcheck(ctx) {
  const { state, live, onlineMs, addAlert, enqueue, send, readJson, str, touch, logEvent } = ctx;
  const T = new Map();   // 電腦 id → { hist:[{at,pct,pool,top}], hi, told }
  const of = (id) => T.get(id) || T.set(id, { hist: [], hi: 0, told: 0 }).get(id);
  const usage = (st) => (st && st.memTotal > 0 ? { total: st.memTotal, used: st.memUsed, pct: Math.round(st.memUsed / st.memTotal * 100), pool: Math.max(0, +st.pool || 0) } : null);
  // 工作集含共用的部分，同名程式一多就會重複算；有私有用量時取小的那個比較接近實際
  function groups(ps) {
    const g = new Map();
    for (const p of Array.isArray(ps) ? ps : []) {
      const n = str(p.n, 80); if (!n || /^idle$/i.test(n)) continue;
      const m = Math.max(0, Math.min(+p.m || 0, p.v > 0 ? +p.v : Infinity)), k = n.toLowerCase(), o = g.get(k) || g.set(k, { n, mb: 0, c: 0, u: 0 }).get(k);
      o.mb += m; o.c++; if (p.s > 0) o.u++;
    }
    return [...g.values()].sort((a, b) => b.mb - a.mb);
  }
  // 越用越多：兩小時以上，多了 0.5 GB 而且是一開始的 1.5 倍，中間大致一路往上
  function leaking(h, pick) {
    const v = h.map((x) => [x.at, pick(x)]).filter((x) => x[1] > 0); if (v.length < 12) return 0;
    const [t0, a] = v[0], [t1, b] = v[v.length - 1]; if (t1 - t0 < 2 * 3600000 || b - a < 512 || b < a * 1.5) return 0;
    const q = [0, 0.25, 0.5, 0.75, 1].map((f) => v[Math.round(f * (v.length - 1))][1]);
    return q.every((x, i) => !i || x >= q[i - 1] * 0.97) ? b - a : 0;
  }
  function onSync(m, b) {
    const L = live.get(m.id), u = usage(L && L.stat), now = Date.now(); if (!u) return;
    const t = of(m.id), last = t.hist[t.hist.length - 1];
    if (Array.isArray(b.procs) && (!last || now - last.at >= STEP)) {
      t.hist.push({ at: now, pct: u.pct, pool: u.pool, top: Object.fromEntries(groups(b.procs).slice(0, 12).map((x) => [x.n.toLowerCase(), Math.round(x.mb)])) });
      t.hist = t.hist.filter((x) => now - x.at < KEEP);
      if (last && now - last.at > 20 * 60000) t.hist = t.hist.slice(-1);   // 關機過，重新開始記
    }
    if (!b.stat) return;
    if (u.pct < CALM) { t.hi = 0; return; }
    if (u.pct < HIGH) return;
    if (!t.hi) t.hi = now;
    if (now - t.hi < HOLD || m.memMute || now - (m.memTold || 0) < AGAIN) return;
    const d = diagnose(m); if (!d) return;
    m.memTold = now; touch();
    addAlert(m.id, 'mem', `${m.label || m.name} 記憶體用了 ${u.pct}%，${d.short}`, { proc: d.list[0] ? d.list[0].name : '' }, 0);
  }
  function diagnose(m) {
    const L = live.get(m.id); const u = usage(L && L.stat); if (!u) return null;
    const G = groups(L.procs), t = of(m.id), st = L.stat, up = +st.uptimeH || 0, sum = G.reduce((a, x) => a + x.mb, 0);
    const out = { ...u, at: L.procsAt || 0, level: u.pct >= HIGH ? 'bad' : u.pct >= CALM ? 'warn' : 'ok', mute: !!m.memMute, list: [], notes: [], restart: false, title: '', short: '' };
    if (!G.length) { out.title = '還沒收到程式清單，請等一分鐘'; out.short = '還不知道原因'; return out; }
    for (const g of G.slice(0, 5)) {
      const k = know(g.n), pc = Math.round(g.mb / u.total * 100), up2 = leaking(t.hist, (x) => x.top[g.n.toLowerCase()] || 0);
      let { why, tip, kind } = k;
      if (up2) { why = `越用越多，最近多了 ${gb(up2)}，可能是程式沒有釋放記憶體`; tip = kind === 'sys' ? '重新開機會恢復；常常這樣就更新軟體或驅動程式' : '關閉再重開就會恢復；常常這樣就更新這個軟體'; }
      if (/^powershell$/i.test(g.n) && g.mb > 600) { why = '可能是 PCWatch 自己或正在執行的派送'; tip = '先看「紀錄」有沒有派送還在跑，沒有的話請回報給作者'; kind = 'self'; }
      if (/^powershell$/i.test(g.n)) kind = 'self';
      const can = ['app', 'doc', 'game'].includes(kind) && g.u > 0 && !m.plat ? true : ['app', 'doc', 'game'].includes(kind) && !!m.plat;
      out.list.push({ proc: g.n, name: k.name, mb: Math.round(g.mb), pc, c: g.c, kind, why, tip, leak: up2, close: can, big: pc >= 20 || (up2 > 0 && pc >= 10) });
    }
    // 算不到任何程式的：多半是驅動程式
    const poolBig = u.pool > 2048 && u.pool > u.total * 0.15, poolUp = leaking(t.hist, (x) => x.pool), lost = u.used - sum - u.pool;
    if (poolBig || poolUp) { out.notes.push(`系統核心和驅動程式用了 ${gb(u.pool)}${poolUp ? `，而且最近多了 ${gb(poolUp)}` : ''}，比正常多。多半是某個驅動程式的問題，關程式沒有用。建議先重新開機，再更新網卡、顯示卡和防毒的版本`); out.restart = true; }
    else if (lost > u.total * 0.3 && lost > 2048) { out.notes.push(`有 ${gb(lost)} 不屬於任何程式，可能是驅動程式或虛擬機器。建議先重新開機`); out.restart = true; }
    const big = out.list.filter((x) => x.big && !/記憶體壓縮/.test(x.name)), small = u.total < 4700;
    if (small) out.notes.push(`這台只有 ${gb(u.total)} 記憶體，光開機就會用掉大半。最有效的是加記憶體到 8 GB 以上`);
    if (up > 168 && out.level !== 'ok') { out.notes.push(`已經 ${Math.floor(up / 24)} 天沒有重新開機，重開通常會好一些`); out.restart = true; }
    if (out.level === 'ok') { out.title = '記憶體正常'; out.short = '正常'; return out; }
    if (poolBig || poolUp) { out.title = '元兇可能是驅動程式'; out.short = `系統核心和驅動程式用了 ${gb(u.pool)}`; }
    else if (big.length) { out.title = `元兇是 ${big[0].name}，用了 ${gb(big[0].mb)}`; out.short = `吃最多的是 ${big[0].name}（${gb(big[0].mb)}）${big[0].why ? '：' + big[0].why : ''}`; }
    else if (small) { out.title = '沒有單一元兇，是記憶體太少'; out.short = `沒有單一元兇，這台只有 ${gb(u.total)}`; }
    else { out.title = '沒有單一元兇，是很多程式加起來'; out.short = `沒有單一元兇，最多的是 ${out.list[0].name}（${gb(out.list[0].mb)}）`; out.restart = out.restart || up > 72; }
    return out;
  }
  async function api(p, req, res) {
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const b = await readJson(req), m = state.machines[str(b.id, 64)]; if (!m) return send(res, 404, { error: '找不到這台電腦' });
    if (p === '/api/mem/mute') { m.memMute = !!b.on; touch(); return send(res, 200, { ok: true }); }
    if (p === '/api/mem/close') {
      if (Date.now() - (m.lastSeen || 0) >= onlineMs) return send(res, 400, { error: '這台沒有在線' });
      const d = diagnose(m), x = d && d.list.find((y) => y.proc === b.proc && y.close); if (!x) return send(res, 400, { error: '這個程式不能從這裡關，或已經不在清單上' });
      const cid = enqueue(m.id, 'classclose', { target: x.proc }); logEvent('cmd', m.id, `關閉 ${x.name}（記憶體 ${gb(x.mb)}）`, { mname: m.label || m.name });
      return send(res, 200, { ok: true, cid });
    }
    return send(res, 404, { error: 'not found' });
  }
  return { onSync, diagnose, api, _of: of };
};

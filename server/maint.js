'use strict';
// 維護頁：標準設定、桌面、清潔、軟體與 Windows 更新、Office、電腦名稱與 IP、隨身碟紀錄
// 工作和結果沿用教室頁的 classJobs；這裡負責檢查參數、整理每台的結果
const fs = require('fs');
const path = require('path');

const OPS = {
  'profile-check': { n: '檢查標準設定', t: 300 },
  'profile-apply': { n: '套用標準設定', t: 600 },
  'profile-undo': { n: '還原標準設定', t: 600 },
  'desk-list': { n: '查看桌面', t: 120 },
  'desk-tidy': { n: '整理桌面', t: 600 },
  clean: { n: '清潔', t: 3600 },
  'sw-scan': { n: '檢查軟體更新', t: 600, batch: 10 },
  'sw-update': { n: '更新軟體', t: 5400, batch: 5 },
  'wu-scan': { n: '檢查 Windows 更新', t: 1800, batch: 10 },
  'wu-install': { n: '安裝 Windows 更新', t: 10800, batch: 5 },
  office: { n: 'Office', t: 10800, batch: 3 },
  net: { n: '名稱與 IP', t: 400, batch: 5 },
  'acct-list': { n: '查看帳號', t: 120 }, 'acct-add': { n: '新增帳號', t: 180 }, 'acct-pass': { n: '改密碼', t: 180 },
  'acct-off': { n: '停用帳號', t: 180 }, 'acct-on': { n: '啟用帳號', t: 180 }, 'acct-demote': { n: '改成一般使用者', t: 180 },
  'lock-set': { n: '軟體限制', t: 300 }, 'lock-off': { n: '解除軟體限制', t: 300 }, 'lock-log': { n: '查看擋到什麼', t: 300 },
  'sw-remove': { n: '移除軟體', t: 1800, batch: 10 },
  'game-scan': { n: '找遊戲', t: 600 },
  'wol-check': { n: '檢查遠端開機', t: 180 }, 'wol-set': { n: '開啟遠端開機', t: 300 },
};
const CLEAN_KEYS = ['temp', 'wu', 'thumbs', 'wer', 'browser', 'recycle', 'class', 'downloads'];
const OFFICE = {
  O365ProPlusRetail: { n: 'Microsoft 365 Apps', ch: 'Current' },
  ProPlus2024Volume: { n: 'Office LTSC 2024 專業增強版', ch: 'PerpetualVL2024' },
  Standard2024Volume: { n: 'Office LTSC 2024 標準版', ch: 'PerpetualVL2024' },
  ProPlus2021Volume: { n: 'Office LTSC 2021 專業增強版（已停止支援）', ch: 'PerpetualVL2021' },
  Standard2021Volume: { n: 'Office LTSC 2021 標準版（已停止支援）', ch: 'PerpetualVL2021' },
  ProPlus2019Volume: { n: 'Office 2019 專業增強版（已停止支援）', ch: 'PerpetualVL2019' },
};
const OFFICE_APPS = ['Access', 'Excel', 'OneNote', 'Outlook', 'PowerPoint', 'Publisher', 'Word', 'Teams', 'OneDrive', 'Groove', 'Lync'];
// 常見遊戲平台：名稱、已安裝軟體與資料夾的比對、黑名單用的程式名稱
const GAMES = [
  ['Steam', '^Steam$', ['steam', 'steamwebhelper']], ['Epic Games', '^Epic Games', ['EpicGamesLauncher']], ['Roblox', 'Roblox', ['Roblox*']],
  ['Riot（英雄聯盟、特戰英豪）', 'Riot|League of Legends|VALORANT', ['RiotClient*', 'LeagueClient*', 'VALORANT*']], ['Garena', 'Garena', ['Garena*']],
  ['Battle.net', 'Battle\\.net', ['Battle.net']], ['Minecraft', 'Minecraft|^\\.minecraft|TLauncher', ['Minecraft*', 'TLauncher*']], ['EA', '^EA (app|Games|Desktop)|^Origin$', ['EADesktop', 'Origin']],
  ['Ubisoft Connect', 'Ubisoft', ['UbisoftConnect', 'upc']], ['GOG Galaxy', '^GOG Galaxy', ['GalaxyClient']], ['BlueStacks', 'BlueStacks', ['HD-Player', 'BlueStacks*']],
  ['雷電模擬器', 'LDPlayer|雷電', ['dnplayer', 'LDPlayer*']], ['夜神模擬器', '^Nox', ['Nox']], ['MuMu 模擬器', 'MuMu', ['MuMuPlayer*', 'MuMuNxDevice']],
];
const APPX = { 'Microsoft.WindowsCalculator': '小算盤', 'Microsoft.WindowsNotepad': '記事本', 'Microsoft.Paint': '小畫家', 'Microsoft.ScreenSketch': '剪取工具' };
const USB_MAX = 5000;
// 停止支援日期（微軟產品生命週期）。沒列到的版本一律當作還在支援，不誤報
const WIN_EOL = {   // 版本: [家用版/專業版, 企業版/教育版]
  11: { '21H2': ['2023-10-10', '2024-10-08'], '22H2': ['2024-10-08', '2025-10-14'], '23H2': ['2025-11-11', '2026-11-10'], '24H2': ['2026-10-13', '2027-10-12'], '25H2': ['2027-10-12', '2028-10-10'] },
};
const APP_EOL = [
  [/Office.*\b(2010|2013|2016|2019)\b/i, '2025-10-14', '舊版 Office（2019 以前）'],
  [/Office.*\b2021\b/i, '2026-10-13', 'Office 2021'],
  [/Adobe Flash Player/i, '2020-12-31', 'Adobe Flash Player'],
  [/Adobe (Acrobat )?Reader (9|X|XI|2015|2017)\b/i, '2022-06-06', '舊版 Adobe Reader'],
];
// CISA「已知被利用漏洞」清單裡，教室電腦常見的軟體：[清單的廠商＋產品, 已安裝軟體的名稱]
const KEV_APPS = [
  ['Google Chrome', /^Google (Chrome|Chromium)/i, /^Google Chrome\b/i], ['Microsoft Edge', /^Microsoft (Edge|Internet Explorer and Edge)|^Google Chromium/i, /^Microsoft Edge$/i],
  ['Mozilla Firefox', /^Mozilla.*Firefox/i, /Firefox/i], ['Thunderbird', /^Mozilla.*Thunderbird/i, /Thunderbird/i],
  ['Adobe Acrobat / Reader', /^Adobe.*(Acrobat|Reader)/i, /Adobe.*(Acrobat|Reader)/i], ['WinRAR', /WinRAR/i, /WinRAR/i], ['7-Zip', /7-Zip/i, /7-Zip/i],
  ['Notepad++', /Notepad\+\+/i, /Notepad\+\+/i], ['Git', /^Git Git$/i, /^Git\b(?!Hub)/i], ['WPS Office', /WPS Office/i, /WPS Office/i], ['TeamViewer', /^TeamViewer/i, /TeamViewer/i],
  ['Java', /^Oracle Java (SE|Runtime)/i, /^Java\b.*(\d|Runtime|Update)/i], ['VirtualBox', /VirtualBox/i, /VirtualBox/i], ['VMware Workstation', /VMware.*Workstation/i, /VMware (Workstation|Player)/i],
];

module.exports = function maint(ctx) {
  const { state, DATA, getText, FILE_DIR, send, readJson, str, rand, logEvent, live, getLive, ONLINE_MS, enqueue, runJob, recvFile, touch, machineName, trackCid } = ctx;
  const S = state.maint = Object.assign({ pcs: {}, profiles: [], files: {}, odt: null, swSkip: [], roster: {}, usb: { on: false, days: 30 }, usbLog: [], clean: { temp: true, wu: true, thumbs: true, wer: true, days: 30, idleMin: 10 } }, state.maint);
  const pc = (id) => S.pcs[id] || (S.pcs[id] = {});
  const online = (id) => state.machines[id] && Date.now() - (state.machines[id].lastSeen || 0) < ONLINE_MS;
  const bad = (m) => { const e = new Error(m); e.user = true; return e; };
  const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  const isUrl = (v) => /^https?:\/\/[^\s"<>]+$/i.test(v);

  // ---------- 標準設定 ----------
  function cleanProfile(b) {
    const s = b.set || {};
    const p = { id: str(b.id, 12) || rand(5), name: str(b.name, 40).trim() || '標準設定', auto: !!b.auto, set: {} };
    for (const k of ['noSleep', 'fastBoot', 'ads']) p.set[k] = !!s[k];
    p.set.home = str(s.home, 300).trim();
    if (p.set.home && !isUrl(p.set.home)) throw bad('首頁網址要用 http 或 https 開頭');
    p.set.startup = arr(s.startup, 60).map((x) => str(x, 100).trim()).filter((x) => x && !/^[*?]+$/.test(x));
    p.set.icons = arr(s.icons, 40).map((x) => ({ name: str(x && x.name, 60).trim().replace(/[\\/:*?"<>|]/g, '_'), target: str(x && x.target, 400).trim() })).filter((x) => x.name && x.target);
    for (const i of p.set.icons) if (/^[a-z][a-z0-9+.-]+:/i.test(i.target) && !/^[a-z]:\\/i.test(i.target) && !isUrl(i.target)) throw bad(`「${i.name}」的網址只能用 http 或 https`);
    p.set.wallpaper = null;
    if (s.wallpaper && S.files[s.wallpaper.fid]) {
      const f = S.files[s.wallpaper.fid], ext = path.extname(f.rel).slice(1).toLowerCase();
      if (!['jpg', 'jpeg', 'png', 'bmp'].includes(ext)) throw bad('桌布請用 JPG、PNG 或 BMP');
      p.set.wallpaper = { fid: s.wallpaper.fid, name: f.rel, sha: f.sha, ext };
    }
    return p;
  }
  // ---------- 弱點比對 ----------
  const KEV_FILE = path.join(DATA, 'kev.json');
  const KEV_URL = 'https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json';
  let kev = { at: 0, ver: '', apps: {}, cves: [] }, kevSet = new Set(), kevErr = '', kevTry = 0;
  try { kev = JSON.parse(fs.readFileSync(KEV_FILE, 'utf8')); kevSet = new Set(kev.cves); } catch {}
  function kevParse(txt) {
    const d = JSON.parse(txt), l = Array.isArray(d.vulnerabilities) ? d.vulnerabilities : [];
    if (l.length < 500) throw new Error('清單內容不完整');
    const k = { at: Date.now(), ver: str(d.catalogVersion, 20), apps: {}, cves: l.map((v) => str(v.cveID, 30)).filter((x) => /^CVE-\d{4}-\d+$/.test(x)) };
    for (const [n, re] of KEV_APPS) { const h = l.filter((v) => re.test(`${v.vendorProject} ${v.product}`)); if (h.length) k.apps[n] = { n: h.length, last: h.map((v) => str(v.dateAdded, 10)).sort().pop(), cve: h.sort((a, b) => String(b.dateAdded).localeCompare(a.dateAdded))[0].cveID }; }
    return k;
  }
  async function kevUpdate(force) {
    if (!force && (Date.now() - kev.at < 86400000 || Date.now() - kevTry < 3600000)) return;
    kevTry = Date.now();
    try { const k = kevParse(await getText(KEV_URL)); fs.writeFileSync(KEV_FILE, JSON.stringify(k)); kev = k; kevSet = new Set(k.cves); kevErr = ''; }
    catch (e) { kevErr = e.message || '下載失敗'; }
  }
  setTimeout(() => kevUpdate(), 20000).unref();
  const isKev = (i) => String(i.cve || '').split(' ').some((c) => kevSet.has(c));
  function winEol(inv) {
    const os = String(inv.os || ''), today = new Date().toISOString().slice(0, 10);
    if (/LTS[BC]|Server/i.test(os)) return '';
    if (/Windows (7|8)/i.test(os)) return os.replace(/^Microsoft /, '');
    if (/Windows 10/i.test(os)) return today > '2025-10-14' ? 'Windows 10' : '';
    if (/Windows 11/i.test(os)) { const e = WIN_EOL[11][String(inv.ver || '').toUpperCase()]; if (e && today > e[/Enterprise|企業|Education|教育/i.test(os) && !/Pro Education|專業教育/i.test(os) ? 1 : 0]) return `Windows 11 ${inv.ver}`; }
    return '';
  }
  function vuln() {
    const f = new Map(), today = new Date().toISOString().slice(0, 10), noSw = [], noWu = [];
    const add = (key, sev, title, why, fix, id, go) => { if (!f.has(key)) f.set(key, { sev, title, why, fix, go: go || null, pcs: [] }); const x = f.get(key); if (!x.pcs.includes(id)) x.pcs.push(id); return x; };
    for (const m of Object.values(state.machines)) {
      const x = S.pcs[m.id] || {}, inv = m.inv || {}, sec = inv.sec || {}, st = (live.get(m.id) || {}).stat || {};
      if (m.plat) continue;   // 比對的是 Windows 的更新和軟體
      if (!x.swAt) noSw.push(m.id); if (!x.wuAt) noWu.push(m.id);
      for (const u of x.wu || []) {
        const k = isKev(u), c = u.sev === 'Critical';
        if (k || c || u.sev === 'Important') add('wu|' + u.id, k || c ? 3 : 2, u.t, k ? '修補的漏洞已經有人在利用' : c ? '微軟列為「重大」' : '微軟列為「重要」', '安裝這個更新', m.id, { k: 'wu', id: u.id });
      }
      for (const s of x.sw || []) for (const [n, , re] of KEV_APPS) if (kev.apps[n] && re.test(s.n)) {
        const y = kev.apps[n]; add('kev|' + s.id, 3, s.n, `這個軟體出現在「已被利用漏洞」清單 ${y.n} 次，最近一次 ${y.last}（${y.cve}），而這些電腦不是最新版`, `更新到 ${s.av}`, m.id, S.swSkip.includes(s.id) ? null : { k: 'sw', id: s.id });
      }
      const w = winEol(inv);
      if (w) add('os|' + w, 3, `${w} 已停止支援`, '微軟不再提供安全修補' + (/10/.test(w) ? '（有另外購買延伸支援 ESU 的除外）' : ''), '升級到支援中的 Windows 11 版本', m.id);
      for (const s of arr(inv.software, 2000)) for (const [re, d, n] of APP_EOL) if (today > d && re.test(s && s.n)) add('app|' + n, 3, `${n} 已停止支援`, '不再有安全修補', /Flash|Reader/.test(n) ? '移除，或換成新版' : '換成 Microsoft 365 或 Office LTSC 2024', m.id, /Office/.test(n) ? { k: 'office' } : null);
      if (Array.isArray(sec.firewall) && sec.firewall.length < 3) add('fw', 2, '防火牆沒有全開', '有些網路類型下沒有保護', '在 Windows 安全性裡把三種網路的防火牆都打開', m.id);
      const av = arr(inv.av, 10);
      if (av.length && !av.some((a) => a && a.enabled)) add('av', 3, '防毒沒有啟用', '', '打開 Windows Defender 或學校的防毒', m.id);
      else if (av.some((a) => a && a.enabled && !a.updated)) add('avold', 2, '病毒碼過舊', '', '更新防毒的病毒碼', m.id);
      const days = sec.lastUpdate ? Math.round((Date.now() - Date.parse(sec.lastUpdate)) / 86400000) : 0;
      if (days > 60) add('old', 2, '超過 60 天沒裝 Windows 更新', '', '檢查並安裝 Windows 更新', m.id, { k: 'upd' });
      const user = String(st.user || '').toLowerCase();
      if (user && arr(sec.admins, 50).some((a) => String(a).toLowerCase() === user)) add('adm', 1, '目前登入的帳號是系統管理員', '惡意程式可以直接取得完整權限', '到「帳號」分頁改成一般使用者', m.id, { k: 'acct' });
    }
    const list = [...f.values()].sort((a, b) => b.sev - a.sev || b.pcs.length - a.pcs.length);
    return { list: list.slice(0, 300), noSw, noWu, kev: { at: kev.at, ver: kev.ver, n: kev.cves.length, err: kevErr } };
  }
  const profile = (id) => S.profiles.find((p) => p.id === id);

  // ---------- 工作 ----------
  function officeXml(o) {
    if (o.xml) {
      const x = str(o.xml, 20000).trim();
      if (!/^(<\?xml[^>]*>\s*)?<Configuration[\s>]/i.test(x) || !/<\/Configuration>\s*$/i.test(x)) throw bad('設定檔內容不對，要從 <Configuration> 開始');
      return x;
    }
    const p = OFFICE[o.product]; if (!p) throw bad('請選 Office 版本');
    const bits = o.bits === '32' ? '32' : '64', lang = /^[a-z]{2}-[a-z]{2}$/i.test(o.lang || '') ? o.lang.toLowerCase() : 'zh-tw';
    const src = str(o.source, 250).trim();
    if (src && !/^(\\\\[^<>"&|?*]+|https?:\/\/[^\s<>"&]+)$/i.test(src)) throw bad('安裝來源要是網路資料夾，例如 \\\\主機\\Office');
    const ex = arr(o.exclude, 20).filter((a) => OFFICE_APPS.includes(a));
    return `<Configuration><Add OfficeClientEdition="${bits}" Channel="${p.ch}"${src ? ` SourcePath="${src}" AllowCdnFallback="TRUE"` : ''}><Product ID="${o.product}"><Language ID="${lang}" />${ex.map((a) => `<ExcludeApp ID="${a}" />`).join('')}</Product></Add><RemoveMSI /><Property Name="FORCEAPPSHUTDOWN" Value="TRUE" /><Display Level="None" AcceptEULA="TRUE" /></Configuration>`;
  }
  const IP = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  const ipNum = (ip) => ip.split('.').reduce((a, x) => a * 256 + +x, 0);
  function netRows(b, ids) {
    const prefix = parseInt(b.prefix, 10), gw = str(b.gw, 20).trim(), dns = str(b.dns, 80).split(/[\s,，、]+/).filter(Boolean);
    const per = {}, names = new Map(), ips = new Map();
    for (const id of ids) {
      const x = (b.rows || {})[id] || {}, who = machineName(id);
      const name = str(x.name, 40).trim(), ip = str(x.ip, 20).trim(), o = {};
      if (name) {
        if (!/^(?!\d+$)[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/i.test(name)) throw bad(`${who} 的名稱「${name}」不能用：限英文、數字和 -，最多 15 個字，不能全是數字`);
        if (names.has(name.toLowerCase())) throw bad(`名稱「${name}」重複了`); names.set(name.toLowerCase(), 1); o.name = name;
      }
      if (b.dhcp) o.dhcp = true;
      else if (ip) {
        if (!IP.test(ip)) throw bad(`${who} 的 IP「${ip}」不對`);
        if (ips.has(ip)) throw bad(`IP ${ip} 重複了`); ips.set(ip, 1);
        if (!(prefix >= 8 && prefix <= 30)) throw bad('子網路遮罩不對');
        if (gw && !IP.test(gw)) throw bad('閘道不對');
        for (const d of dns) if (!IP.test(d)) throw bad(`DNS「${d}」不對`);
        const size = 2 ** (32 - prefix), n = ipNum(ip);
        if (n % size === 0 || n % size === size - 1) throw bad(`${ip} 不能給電腦用（網段的頭尾）`);
        if (gw && Math.floor(ipNum(gw) / size) !== Math.floor(n / size)) throw bad(`${ip} 和閘道 ${gw} 不在同一個網段`);
        if (gw === ip) throw bad(`${ip} 是閘道，不能給電腦用`);
        Object.assign(o, { ip, prefix, gw, dns: dns.slice(0, 3) });
      }
      if (Object.keys(o).length) per[id] = o;
    }
    // 名稱、IP 也不能撞到沒選到的電腦
    for (const m of Object.values(state.machines)) {
      if (per[m.id]) continue;
      if (names.has(String(m.name).toLowerCase())) throw bad(`名稱「${m.name}」已經有電腦在用`);
      for (const ip of [((live.get(m.id) || {}).stat || {}).lan, netOf(m).ip]) if (ips.has(ip)) throw bad(`IP ${ip} 是「${machineName(m.id)}」在用`);
    }
    return per;
  }
  // ---------- IP 清單匯出、匯入（用 MAC 對電腦） ----------
  const normMac = (v) => { const h = String(v || '').replace(/[^0-9a-f]/gi, '').toUpperCase(); return h.length === 12 && !/^0+$/.test(h) ? h.match(/../g).join('-') : ''; };
  const nicsOf = (m) => arr(m.inv && m.inv.nics, 20).filter((n) => n && typeof n === 'object');
  function netOf(m) {
    const st = (live.get(m.id) || {}).stat || {}, nics = nicsOf(m), has = (n, ip) => ip && String(n.ip || '').split(/[,\s]+/).includes(ip);
    const n = nics.find((x) => has(x, st.lan)) || nics.find((x) => has(x, m.lastIp)) || nics.find((x) => x.ip && x.gw) || nics.find((x) => x.ip) || nics[0] || {};
    return { mac: normMac(n.mac), ip: str(st.lan || String(n.ip || '').split(',')[0] || m.lastIp, 20), prefix: +n.prefix || 0, gw: str(n.gw, 20), dns: str(n.dns, 80), dhcp: n.dhcp, gwMac: normMac(n.gwMac), wifi: n.wifi, speed: str(n.speed, 20) };
  }
  const maskOf = (p) => (p >= 1 && p <= 32 ? [0, 1, 2, 3].map((i) => 256 - 2 ** (8 - Math.max(0, Math.min(8, p - i * 8)))).join('.') : '');
  function prefixOf(v) {
    v = str(v, 20).trim().replace(/^\//, '');
    if (/^\d{1,2}$/.test(v)) return +v;
    for (let p = 8; p <= 30; p++) if (maskOf(p) === v) return p;
    return 0;
  }
  const csvCell = (v) => { v = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const IP_HEAD = ['群組', '顯示名稱', '電腦名稱', 'IP', 'MAC', '子網路遮罩', '閘道', 'DNS', '取得方式'];
  function ipRows() {
    const rows = Object.values(state.machines).map((m) => { const n = netOf(m); return [m.group || '', m.label || '', m.name, n.ip, n.mac, maskOf(n.prefix), n.gw, n.dns, n.dhcp === true ? '自動' : n.dhcp === false ? '固定' : '']; });
    const seen = new Set(rows.map((x) => x[4]));
    for (const [mac, x] of Object.entries(S.roster)) if (!seen.has(mac)) rows.push([x.group, x.label, x.name, x.ip, mac, '', '', '', '尚未加入']);
    return rows.sort((a, b) => a[0].localeCompare(b[0]) || String(a[1] || a[2]).localeCompare(String(b[1] || b[2]), undefined, { numeric: true }));
  }
  function ipImport(b) {
    const byMac = new Map();
    for (const m of Object.values(state.machines)) for (const n of nicsOf(m)) { const k = normMac(n.mac); if (k) byMac.set(k, m); }
    const out = { rows: {}, diff: [], same: 0, wait: 0, bad: [], prefix: 0, gw: '', dns: '' }, seen = new Set(), roster = {}, meta = [];
    arr(b.rows, 3000).forEach((x, i) => {
      const mac = normMac(x && x.mac);
      if (!mac) { out.bad.push(`第 ${i + 2} 列：MAC 不對`); return; }
      if (seen.has(mac)) { out.bad.push(`第 ${i + 2} 列：MAC 重複`); return; }
      seen.add(mac);
      const v = { group: str(x.group, 40).trim(), label: str(x.label, 40).trim(), name: str(x.name, 40).trim(), ip: str(x.ip, 20).trim() };
      if (v.ip && !IP.test(v.ip)) { out.bad.push(`第 ${i + 2} 列：IP「${v.ip}」不對`); return; }
      if (!out.prefix) out.prefix = prefixOf(x.mask);
      if (!out.gw && IP.test(str(x.gw, 20).trim())) out.gw = str(x.gw, 20).trim();
      if (!out.dns) out.dns = str(x.dns, 80).trim();
      const m = byMac.get(mac);
      if (!m) { roster[mac] = v; out.wait++; return; }
      const n = netOf(m), ch = [], r = {};
      if (v.group && v.group !== (m.group || '')) ch.push(`群組 ${m.group || '（無）'} → ${v.group}`);
      if (v.label && v.label !== (m.label || '')) ch.push(`顯示名稱 ${m.label || '（無）'} → ${v.label}`);
      if (ch.length) meta.push([m, v]);
      if (v.name && v.name.toLowerCase() !== String(m.name).toLowerCase()) { ch.push(`電腦名稱 ${m.name} → ${v.name}`); r.name = v.name; }
      if (v.ip && v.ip !== n.ip) { ch.push(`IP ${n.ip || '？'} → ${v.ip}`); r.ip = v.ip; }
      if (Object.keys(r).length) out.rows[m.id] = r;
      if (ch.length) out.diff.push({ id: m.id, name: machineName(m.id), ch: ch.join('；') }); else out.same++;
    });
    if (b.apply) {
      for (const [m, v] of meta) { if (v.group) m.group = v.group; if (v.label) m.label = v.label; }
      Object.assign(S.roster, roster);
      for (const k of Object.keys(S.roster)) if (byMac.has(k)) delete S.roster[k];
      logEvent('maint', '', `匯入 IP 清單：更新 ${meta.length} 台的群組或名稱，${out.wait} 台等待加入`);
      touch();
    }
    return out;
  }
  // 名單上的新電腦第一次連上來：填好群組和顯示名稱（電腦名稱與 IP 仍由管理員確認後才改）
  function joinRoster(m) {
    for (const n of nicsOf(m)) {
      const k = normMac(n.mac), v = k && S.roster[k];
      if (!v) continue;
      if (v.group && !m.group) m.group = v.group;
      if (v.label && !m.label) m.label = v.label;
      if (v.name || v.ip) pc(m.id).plan = { name: v.name, ip: v.ip };
      delete S.roster[k]; touch();
    }
  }
  const cleanOpts = (o) => { const r = {}; for (const k of CLEAN_KEYS) r[k] = !!(o && o[k]); r.days = Math.max(1, Math.min(365, parseInt(o && o.days, 10) || 30)); return r; };

  // 密碼只放在記憶體，每台只能拿一次；工作做完、10 分鐘後或伺服器重開就沒了
  const secrets = new Map();
  function takeSecret(cid) {
    const e = [...secrets.values()].find((x) => x.cids.has(cid));
    if (!e) return '';
    e.cids.delete(cid); return e.pw;
  }
  const hasSecret = (jid) => secrets.has(jid);

  // 某台要收到的參數
  function argsFor(job, mid, cid) {
    const o = job.opts, a = Object.assign({ op: job.kind }, o.common);
    if (o.per) Object.assign(a, o.per[mid]);
    if (o.until) a.mins = Math.ceil((o.until - Date.now()) / 60000) || -1;
    if (o.until && a.mins <= 0) a.mins = -1;
    const sec = secrets.get(job.jid);
    if (sec && cid) sec.cids.add(cid);
    return a;
  }
  function make(op, ids, b) {
    const d = OPS[op];
    if (!d) throw bad('不支援的動作');
    const job = { jid: rand(6), at: Date.now(), page: 'maint', kind: op, title: '', targets: {}, limit: d.t, batch: d.batch || 0, opts: { common: {} } };
    const c = job.opts.common;
    if (op === 'profile-check' || op === 'profile-apply') {
      const p = profile(b.pid); if (!p) throw bad('請先選一份標準設定');
      c.pid = p.id; c.set = p.set; job.title = p.name;
      if (op === 'profile-apply') for (const id of ids) if (!state.machines[id].plat) state.machines[id].profile = p.id;
    } else if (op === 'profile-undo') {
      for (const id of ids) delete state.machines[id].profile;
    } else if (op === 'desk-tidy') {
      const p = profile(b.pid);
      c.keep = [...(p ? p.set.icons.map((i) => i.name) : []), ...arr(b.keep, 100).map((x) => str(x, 80).trim())].filter((x) => x && x !== '*');
    } else if (op === 'clean') {
      c.opts = cleanOpts(b.opts); c.dry = !!b.dry;
      if (!CLEAN_KEYS.some((k) => c.opts[k])) throw bad('還沒勾要清什麼');
      job.idleMin = b.dry ? 0 : Math.max(0, Math.min(240, parseInt(b.idleMin, 10) || 0));
      job.title = b.dry ? '試算，不刪除' : '';
    } else if (op === 'sw-update' || op === 'wu-install') {
      const sw = op === 'sw-update', key = sw ? 'sw' : 'wu';
      const want = new Set(arr(b.items, 300).map(String));
      job.opts.per = {};
      const names = new Set();
      for (const id of ids) {
        const l = ((S.pcs[id] || {})[key] || []).filter((x) => want.has(x.id) && !(sw && S.swSkip.includes(x.id)));
        if (l.length) { job.opts.per[id] = { ids: l.map((x) => x.id) }; l.forEach((x) => names.add(x.n || x.t)); }
      }
      ids = Object.keys(job.opts.per);
      if (!ids.length) throw bad('選到的電腦都不需要這些更新');
      job.title = [...names][0].slice(0, 60) + (names.size > 1 ? ` 等 ${names.size} 項` : '');
    } else if (op === 'office') {
      if (!S.odt || !S.files[S.odt.fid]) throw bad('請先上傳微軟的 Office 部署工具');
      const o = b.office || {};
      c.odt = { fid: S.odt.fid, sha: S.files[S.odt.fid].sha, pack: S.odt.pack };
      c.remove = !!o.remove;
      if (o.install) c.xml = officeXml(o);
      if (!c.remove && !c.xml) throw bad('請選要移除還是安裝');
      job.title = [c.remove ? '移除' : '', c.xml ? '安裝 ' + (o.xml ? '自訂設定檔' : OFFICE[o.product].n) : ''].filter(Boolean).join('後');
    } else if (op.startsWith('acct-') && op !== 'acct-list') {
      const n = str(b.name, 40).trim();
      if (!n || n.length > 20 || /["/\\[\]:;|=,+*?<>@%\x00-\x1f]/.test(n) || /^[. ]+$|\.$/.test(n)) throw bad('帳號名稱不能用：最多 20 個字，不能有特殊符號');
      if (op === 'acct-add' && /^(administrator|guest|system|defaultaccount|admin|users|everyone)$/i.test(n)) throw bad('這個名稱是系統保留的，請換一個');
      c.name = n; job.title = n;
      if (op === 'acct-add' || op === 'acct-pass') {
        const pw = String(b.password || '');
        if (pw.length < 4 || pw.length > 100) throw bad('密碼至少 4 個字');
        if (op === 'acct-add') c.fixed = !!b.fixed;
        secrets.set(job.jid, { pw, cids: new Set() });
        setTimeout(() => secrets.delete(job.jid), 600000).unref();
      }
    } else if (op === 'lock-set') {
      c.mode = b.mode === 'strict' ? 'strict' : 'normal'; c.audit = !!b.audit; c.noStore = !!b.noStore; c.mins = 0;
      c.apps = arr(b.apps, 80).map((x) => str(x, 400).trim()).filter(Boolean);
      c.appx = arr(b.appx, 20).filter((x) => APPX[x]);
      for (const x of c.apps) if (/^[a-z]+:\/\//i.test(x)) throw bad('要放行的請填軟體，不是網址');
      if (c.mode === 'strict' && !c.apps.length && !c.appx.length) throw bad('嚴格模式要先填可以開的軟體');
      const mins = Math.max(0, Math.min(43200, parseInt(b.mins, 10) || 0));
      if (mins) job.opts.until = Date.now() + mins * 60000;
      job.title = (c.audit ? '只記錄' : c.mode === 'strict' ? '嚴格模式' : '一般模式') + (mins ? `，${mins} 分鐘` : '');
    } else if (op === 'sw-remove') {
      c.name = str(b.name, 300).trim(); if (!c.name) throw bad('沒有指定軟體');
      job.title = c.name.slice(0, 80);
    } else if (op === 'game-scan') {
      c.games = GAMES.map(([n, re]) => ({ n, re }));
    } else if (op === 'net') {
      job.opts.per = netRows(b, ids); ids = Object.keys(job.opts.per);
      if (!ids.length) throw bad('還沒填名稱或 IP');
      job.title = '';
      for (const id of ids) if (S.pcs[id]) delete S.pcs[id].plan;
    }
    return { job, ids };
  }
  function start(op, ids, b, who) {
    const r = make(op, ids, b || {});
    state.classJobs.unshift(r.job);
    runJob(r.job, r.ids);
    logEvent('maint', '', `${who || ''}${OPS[op].n}${r.job.title ? '：' + r.job.title : ''}，${r.ids.length} 台`, { n: r.ids.length });
    touch();
    return r.job;
  }

  // ---------- 收結果 ----------
  function onData(id, raw) {
    if (!raw || raw.length > 400000) return;
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (!d || typeof d !== 'object') return;
    const x = pc(id), now = Date.now();
    const list = (v, n) => arr(Array.isArray(v) ? v : v ? [v] : [], n).filter((i) => i && typeof i === 'object');
    if ('profile' in d) {
      const p = d.profile;
      x.profile = p ? { at: now, pid: str(p.pid, 12), items: list(p.items, 20).map((i) => ({ k: str(i.k, 20), ok: !!i.ok, note: str(i.note, 200) })) } : null;
      if (p && p.startup) x.startup = list(p.startup, 80).map((i) => ({ n: str(i.n, 100), off: !!i.off }));
    }
    if ('desktop' in d) { x.desktop = list(d.desktop, 300).map((i) => ({ n: str(i.n, 200), w: str(i.w, 40), d: !!i.d, s: +i.s || 0 })); x.desktopAt = now; }
    if (d.clean) x.clean = { at: now, dry: !!d.clean.dry, bytes: +d.clean.bytes || 0, files: +d.clean.files || 0, parts: list(d.clean.parts, 12).map((i) => ({ k: str(i.k, 20), bytes: +i.bytes || 0, files: +i.files || 0 })) };
    if ('sw' in d) {
      x.sw = list(d.sw, 100).map((i) => ({ n: str(i.n, 120), id: str(i.id, 150), cur: str(i.cur, 40), av: str(i.av, 40) })).filter((i) => /^[\w.+…-]{2,150}$/.test(i.id)); x.swAt = now;
      const m = state.machines[id];
      if (m && m.inv) m.inv.winget = { count: x.sw.length, items: x.sw.slice(0, 40).map((i) => ({ n: i.n, cur: i.cur, avail: i.av })) };
    }
    if ('wu' in d) { x.wu = list(d.wu, 200).map((i) => ({ t: str(i.t, 200), id: str(i.id, 40), mb: +i.mb || 0, sev: str(i.sev, 20), cve: str(i.cve, 4000) })).filter((i) => /^[0-9a-f-]{30,40}$/i.test(i.id)); x.wuAt = now; }
    if ('reboot' in d) { x.reboot = !!d.reboot; x.rebootAt = now; }
    if ('removed' in d && state.machines[id]) {
      const m = state.machines[id], n = str(d.removed, 300); m.invStale = true;
      if (m.inv && Array.isArray(m.inv.software)) m.inv.software = m.inv.software.filter((x) => !x || x.n !== n);
    }
    if ('named' in d && state.machines[id]) state.machines[id].invStale = true;   // 名稱或 IP 改過，重新盤點
    if (d.accounts) { x.accounts = list(d.accounts, 60).map((i) => ({ n: str(i.n, 40), on: !!i.on, adm: !!i.adm, last: str(i.last, 12) })); x.acctAt = now; }
    if ('lock' in d) x.lock = d.lock ? { mode: d.lock.mode === 'strict' ? 'strict' : 'normal', audit: !!d.lock.audit, at: now, until: +d.lock.mins > 0 ? now + d.lock.mins * 60000 : 0 } : null;
    if ('locklog' in d) x.locklog = list(d.locklog, 100).map((i) => ({ p: str(i.p, 300), n: +i.n || 0, real: !!i.real, last: str(i.last, 20) }));
    if (d.wol && typeof d.wol === 'object') x.wol = { ok: !!d.wol.ok, bad: list(d.wol.bad, 6).map((i) => str(i, 80)), nic: str(d.wol.nic, 80), at: now };
    if ('games' in d) { x.games = list(d.games, 40).map((i) => ({ n: str(i.n, 60), p: str(i.p, 300) })); x.gamesAt = now; }
    if ('office' in d) x.office = str(d.office, 120);
    touch();
  }

  // 開機或換人登入時，自動檢查並修正（那份標準設定有打開「自動維持」才會）
  function onSync(m, b) {
    const L = getLive(m.id), now = Date.now();
    if (b.inv) joinRoster(m);
    const x = S.pcs[m.id];
    if (b.stat && x && x.reboot && +b.stat.uptimeH * 3600000 < now - x.rebootAt - 60000) x.reboot = false;   // 已經重開過了
    if (Array.isArray(b.usbUse) && S.usb.on) {
      for (const u of b.usbUse.slice(0, 60)) if (u && u.f) S.usbLog.push({ at: now, id: m.id, t: u.t === 'run' ? 'run' : 'open', f: str(u.f, 400), u: str(u.u, 80) });
      if (S.usbLog.length > USB_MAX) S.usbLog.splice(0, S.usbLog.length - USB_MAX);
    }
    const p = m.profile && profile(m.profile);
    if (!p || !p.auto || !b.stat) return;
    const who = str(b.stat.user, 80) + '|' + (L.bootSeq || 0);
    if (L.autoWho === who || now - (L.autoAt || 0) < 60000) return;
    L.autoWho = who; L.autoAt = now;
    const cid = enqueue(m.id, 'maint', { label: '自動維持標準設定', timeout: 600, json: '' }, (c, cmd) => { cmd.args.json = JSON.stringify({ cid: c, op: 'profile-apply', pid: p.id, set: p.set }); });
    trackCid(cid, m.id);
  }
  function onGone(id) { delete S.pcs[id]; }

  const keepFiles = () => S.profiles.map((p) => p.set.wallpaper && p.set.wallpaper.fid).concat(S.odt && S.odt.fid).filter(Boolean);
  function sweep() {
    const cut = Date.now() - S.usb.days * 86400000;
    kevUpdate();
    const n = S.usbLog.length; S.usbLog = S.usbLog.filter((x) => x.at > cut);
    if (S.usbLog.length !== n) touch();
    const used = new Set(keepFiles());
    for (const [fid, f] of Object.entries(S.files)) if (!used.has(fid) && Date.now() - f.at > 7200000) { try { fs.unlinkSync(path.join(FILE_DIR, fid)); } catch {} delete S.files[fid]; touch(); }
  }

  // ---------- 看板 ----------
  function gamesOf(m, x) {
    const o = new Set((x.games || []).map((g) => g.n));
    for (const s of arr(m.inv && m.inv.software, 2000)) for (const [n, re] of GAMES) if (new RegExp(re, 'i').test(String((s && s.n) || ''))) o.add(n);
    return [...o];
  }
  const blHas = (p) => state.blacklist.items.some((i) => String(i.pattern).toLowerCase() === p.toLowerCase());
  function lockAgg() {
    const m = new Map();
    for (const [id, x] of Object.entries(S.pcs)) if (state.machines[id]) for (const e of x.locklog || []) {
      // 每個使用者的資料夾不同，合成同一項
      const k = e.p.replace(/^(%OSDRIVE%|[A-Z]:)\\USERS\\[^\\]+/i, '$1\\USERS\\*');
      if (!m.has(k)) m.set(k, { p: k, n: 0, real: false, last: '', pcs: [] });
      const y = m.get(k); y.n += e.n; y.real = y.real || e.real; if (e.last > y.last) y.last = e.last; if (!y.pcs.includes(id)) y.pcs.push(id);
    }
    return [...m.values()].sort((a, b) => b.pcs.length - a.pcs.length || b.n - a.n).slice(0, 200);
  }
  function view() {
    const agg = (key, keep) => {
      const map = new Map();
      for (const [id, x] of Object.entries(S.pcs)) if (state.machines[id]) for (const i of x[key] || []) {
        if (!map.has(i.id)) map.set(i.id, Object.assign(keep(i), { id: i.id, pcs: [] }));
        map.get(i.id).pcs.push(id);
      }
      return [...map.values()].sort((a, b) => b.pcs.length - a.pcs.length).slice(0, 400);
    };
    const pcs = {};
    for (const [id, x] of Object.entries(S.pcs)) if (state.machines[id]) pcs[id] = { wol: x.wol || null, profile: x.profile || null, clean: x.clean || null, desk: x.desktop ? x.desktop.length : null, swAt: x.swAt || 0, wuAt: x.wuAt || 0, sw: (x.sw || []).length, wu: (x.wu || []).length, reboot: !!x.reboot, office: x.office || '', plan: x.plan || null, accounts: x.accounts || null, lock: x.lock && !(x.lock.until && x.lock.until < Date.now()) ? x.lock : null, games: gamesOf(state.machines[id], x), gamesAt: x.gamesAt || 0 };
    const startup = new Map();
    for (const [id, x] of Object.entries(S.pcs)) if (state.machines[id]) for (const n of new Set((x.startup || []).map((i) => i.n))) startup.set(n, (startup.get(n) || 0) + 1);
    const assigned = {}; for (const m of Object.values(state.machines)) if (m.profile) assigned[m.id] = m.profile;
    return {
      profiles: S.profiles, assigned, pcs, startup: [...startup].map(([n, c]) => ({ n, c })).sort((a, b) => b.c - a.c).slice(0, 200),
      sw: agg('sw', (i) => ({ n: i.n, av: i.av })), wu: agg('wu', (i) => ({ t: i.t, mb: i.mb, sev: i.sev, kev: isKev(i) })), swSkip: S.swSkip, clean: S.clean,
      odt: S.odt && S.files[S.odt.fid] ? { name: S.files[S.odt.fid].rel, size: S.files[S.odt.fid].size } : null,
      office: Object.entries(OFFICE).map(([id, o]) => ({ id, n: o.n })), officeApps: OFFICE_APPS, appx: APPX, gameBlocked: GAMES.every((g) => g[2].every((p) => blHas(p))),
      locklog: lockAgg(), usb: Object.assign({ n: S.usbLog.length }, S.usb),
    };
  }
  async function api(p, req, res, url) {
    try {
      if (req.method === 'GET') {
        if (p === '/api/maint') return send(res, 200, view());
        if (p === '/api/maint/vuln') { kevUpdate(); return send(res, 200, vuln()); }
        if (p === '/api/maint/desktop') return send(res, 200, { pcs: arr((url.searchParams.get('ids') || '').split(','), 300).filter((id) => state.machines[id] && S.pcs[id] && S.pcs[id].desktop).map((id) => ({ id, name: machineName(id), at: S.pcs[id].desktopAt, items: S.pcs[id].desktop })) });
        if (p === '/api/maint/usb') return send(res, 200, { log: S.usbLog.slice(-300).reverse().map((x) => Object.assign({ name: machineName(x.id) }, x)) });
        if (p === '/api/maint/usb.csv') {
          const rows = [['時間', '電腦', '使用者', '動作', '檔案']].concat(S.usbLog.map((x) => [new Date(x.at).toLocaleString('sv'), machineName(x.id), x.u, x.t === 'run' ? '執行程式' : '打開', x.f]));
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': "attachment; filename=\"usb.csv\"; filename*=UTF-8''" + encodeURIComponent('隨身碟紀錄.csv') });
          return res.end('\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n'));
        }
        if (p === '/api/maint/ip.csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': "attachment; filename=\"ip.csv\"; filename*=UTF-8''" + encodeURIComponent('電腦IP清單.csv') });
          return res.end('\ufeff' + [IP_HEAD, ...ipRows()].map((r) => r.map(csvCell).join(',')).join('\r\n'));
        }
        if (p === '/api/maint/net') { const o = {}; for (const m of Object.values(state.machines)) o[m.id] = Object.assign(netOf(m), { name: m.name }); return send(res, 200, { pcs: o, roster: Object.keys(S.roster).length }); }
        return send(res, 404, { error: 'not found' });
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      if (p === '/api/maint/upload') {
        const f = await recvFile(req, res, url); if (!f) return;
        S.files[f.fid] = f.info;
        if (url.searchParams.get('for') === 'odt') {
          if (!/\.exe$/i.test(f.info.rel)) return send(res, 400, { error: '請上傳 .exe' });
          S.odt = { fid: f.fid, pack: !/^setup.*\.exe$/i.test(f.info.rel) };
        }
        touch();
        return send(res, 200, { ok: true, fid: f.fid, name: f.info.rel });
      }
      const b = await readJson(req, 1e6);
      if (p === '/api/maint/run') {
        const ids = [...new Set(arr(b.ids, 2000).map(String))].filter((id) => state.machines[id]);
        if (!ids.length) throw bad('還沒選電腦');
        return send(res, 200, { ok: true, jid: start(b.op, ids, b).jid });
      }
      if (p === '/api/maint/ip-import') return send(res, 200, ipImport(b));
      if (p === '/api/maint/roster-clear') { S.roster = {}; touch(); return send(res, 200, { ok: true }); }
      if (p === '/api/maint/profile') {
        const x = cleanProfile(b.profile || {}), i = S.profiles.findIndex((y) => y.id === x.id);
        if (i >= 0) S.profiles[i] = x; else { if (S.profiles.length >= 30) throw bad('標準設定太多份了'); S.profiles.push(x); }
        touch(); return send(res, 200, { ok: true, id: x.id });
      }
      if (p === '/api/maint/profile-del') {
        if (Object.values(state.machines).some((m) => m.profile === b.id)) throw bad('還有電腦在用這份，請先還原那些電腦');
        S.profiles = S.profiles.filter((x) => x.id !== b.id); touch(); return send(res, 200, { ok: true });
      }
      if (p === '/api/maint/clean') { S.clean = Object.assign(cleanOpts(b), { idleMin: Math.max(0, Math.min(240, parseInt(b.idleMin, 10) || 0)) }); touch(); return send(res, 200, { ok: true }); }
      if (p === '/api/maint/kev') { await kevUpdate(true); return kevErr ? send(res, 400, { error: '清單下載失敗：' + kevErr }) : send(res, 200, { ok: true }); }
      if (p === '/api/maint/block-games') {
        const add = GAMES.flatMap((g) => g[2].map((x) => ({ pattern: x, action: 'kill', note: '遊戲：' + g[0] }))).filter((x) => !blHas(x.pattern));
        if (add.length) { state.blacklist = { version: Date.now(), items: [...state.blacklist.items, ...add] }; logEvent('maint', '', `把 ${add.length} 個遊戲程式加進黑名單`); touch(); }
        return send(res, 200, { ok: true, n: add.length });
      }
      if (p === '/api/maint/skip') { S.swSkip = arr(b.ids, 300).map((x) => str(x, 150)).filter(Boolean); touch(); return send(res, 200, { ok: true }); }
      if (p === '/api/maint/usb') { S.usb = { on: !!b.on, days: Math.max(1, Math.min(365, parseInt(b.days, 10) || 30)) }; logEvent('maint', '', `隨身碟使用紀錄${b.on ? '開啟' : '關閉'}`); sweep(); touch(); return send(res, 200, { ok: true }); }
      if (p === '/api/maint/usb-clear') { S.usbLog = []; logEvent('maint', '', '清空隨身碟使用紀錄'); touch(); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'not found' });
    } catch (e) { if (e.user) return send(res, 400, { error: e.message }); throw e; }
  }

  // 排程用
  function scheduled(action, ids, name) {
    ids = ids.filter(online); if (!ids.length) return;
    const who = `排程「${name}」`;
    if (action === 'clean') start('clean', ids, { opts: S.clean, idleMin: S.clean.idleMin }, who);
    if (action === 'scan') { start('sw-scan', ids, {}, who); start('wu-scan', ids, {}, who); }
  }
  return { api, netOf, keepFiles, onData, onSync, onGone, sweep, argsFor, takeSecret, hasSecret, scheduled, OPS, file: (fid) => S.files[fid], usbOn: () => S.usb.on };
};

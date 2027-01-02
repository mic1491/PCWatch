'use strict';
// 學生端回報的內容一律當成不可信：數字欄位強制變數字、文字限長度、清單一定是清單。
// 任何一台電腦被改過，都不能讓看板執行它塞進來的東西，也不能讓看板打不開
const ID = /^[\w.-]{1,64}$/;
const okId = (v) => typeof v === 'string' && ID.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const num = (v) => { const n = typeof v === 'boolean' || v === '' ? NaN : Number(v); return v == null || !Number.isFinite(n) ? null : n; };
const NUM = new Set(['size', 'free', 'cores', 'threads', 'ramGB', 'prefix', 'count']);
const BOOL = new Set(['laptop', 'default', 'network', 'enabled', 'updated', 'dhcp', 'wifi', 'activated']);
const LIST = new Set(['disks', 'health', 'nics', 'monitors', 'printers', 'av', 'gpu', 'software', 'items', 'admins', 'firewall']);
const OBJ = new Set(['sec', 'winget']);
const text = (v, n) => (v == null ? '' : typeof v === 'object' ? '' : String(v).slice(0, n));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// 硬體盤點：照欄位名稱決定型別
function inv(o, depth = 0) {
  const out = {};
  if (!isObj(o) || depth > 3) return out;
  for (const k of Object.keys(o).slice(0, 80)) {
    if (!/^[A-Za-z]\w{0,23}$/.test(k) || k === 'constructor' || k === 'prototype') continue;
    const v = o[k];
    if (NUM.has(k)) out[k] = num(v);
    else if (BOOL.has(k)) out[k] = v == null ? null : !!v;
    else if (LIST.has(k)) out[k] = v == null ? (k === 'firewall' ? null : []) : (Array.isArray(v) ? v : [v]).slice(0, 3000).map((x) => (isObj(x) ? inv(x, depth + 1) : text(x, 300))).filter((x) => x !== '');
    else if (OBJ.has(k)) out[k] = inv(v, depth + 1);
    else out[k] = text(v, 500);
  }
  return out;
}
const pick = (o, nums, texts) => { const r = {}; for (const k of nums) if (k in o) r[k] = num(o[k]); for (const k in texts) if (k in o) r[k] = text(o[k], texts[k]); return r; };
const stat = (o) => pick(o, ['cSize', 'cFree', 'cpu', 'memTotal', 'memUsed', 'pool', 'rtt', 'uptimeH'], { user: 120, lan: 60 });
const rows = (l, n, f) => l.slice(0, n).filter(isObj).map(f);
const procs = (l) => rows(l, 1000, (x) => pick(x, ['p', 's', 'm', 'v', 'c'], { n: 260, u: 120 })).filter((x) => x.n);
const conns = (l) => rows(l, 200, (x) => pick(x, ['pid'], { proc: 260, remote: 80 }));
module.exports = { okId, num, inv, stat, procs, conns, isObj };

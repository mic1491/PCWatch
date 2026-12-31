'use strict';
// 操作紀錄：誰、什麼時候、從哪裡、做了什麼、對哪幾台、結果。每月一個檔，留 365 天
const fs = require('fs');
const path = require('path');
const NAME = /^audit-(\d{4})(\d{2})\.log$/;
const KEEP = 365 * 86400000;

const OP = {
  '/api/appearance': '儲存或還原外觀',
  '/api/meta': '改電腦標籤或群組', '/api/delete': '從清單移除電腦', '/api/wake': '開機', '/api/alerts': '警示標為已讀', '/api/blacklist': '改程式黑名單', '/api/rules': '改視窗規則', '/api/schedules': '改排程',
  '/api/class/send': '教室', '/api/class/retry': '教室：重送', '/api/class/delete': '刪除派送紀錄', '/api/class/apps': '改常用軟體', '/api/class/upload': '上傳上課檔案',
  '/api/package': '上傳安裝檔', '/api/package/delete': '刪除安裝檔', '/api/password': '改自己的密碼', '/api/logout': '登出',
  '/api/mem/close': '關閉吃記憶體的程式', '/api/mem/mute': '改記憶體警示', '/api/topo/name': '改拓樸名稱',
  '/api/debug/new': '換除錯碼', '/api/debug/note': '新增除錯便利貼', '/api/debug/del': '刪除除錯便利貼',
  '/api/backup/run': '立即備份', '/api/backup/restore': '還原備份', '/api/backup/restore-upload': '用上傳的檔案還原備份', '/api/backup/password': '改備份密碼', '/api/backup/settings': '改備份設定', '/api/backup/mail': '寄出備份', '/api/backup/ack': '關閉伺服器提醒', '/api/backup/download': '下載備份',
  '/api/notify': '改寄信通知', '/api/notify/test': '試寄通知', '/api/unix/new': '換 Mac／Linux 安裝碼',
  '/api/rollout/settings': '改學生端更新設定', '/api/rollout/release': '學生端更新放給全部', '/api/rollout/retry': '學生端更新再試', '/api/rollout/test': '測試退回',
  '/api/update/apply': '更新伺服器', '/api/update/rollback': '伺服器還原上一版', '/api/update/settings': '改自動更新設定',
  '/api/vnc-password': '改 VNC 密碼', '/api/setup/vnc-upload': '上傳 VNC 安裝檔', '/api/setup/vnc-clear': '清除 VNC 安裝檔', '/api/setup/package': '下載學生端安裝包', '/api/setup/config': '下載學生端設定檔',
  '/api/maint/upload': '上傳維護檔案', '/api/maint/run': '維護', '/api/maint/ip-import': '匯入 IP 名單', '/api/maint/roster-clear': '清空 IP 名單', '/api/maint/profile': '改標準設定', '/api/maint/profile-del': '刪除標準設定', '/api/maint/clean': '改清潔設定', '/api/maint/block-games': '封鎖遊戲', '/api/maint/skip': '改略過的更新', '/api/maint/usb': '改隨身碟紀錄設定', '/api/maint/usb-clear': '清空隨身碟紀錄',
  '/api/accounts/save': '新增或修改帳號', '/api/accounts/reset': '重設別人的密碼', '/api/accounts/off': '停用或啟用帳號', '/api/accounts/delete': '刪除帳號', '/api/accounts/totp-off': '關閉別人的手機驗證碼',
  '/api/me/totp-on': '開啟手機驗證碼', '/api/me/totp-off': '關閉手機驗證碼', '/api/me/logout-others': '登出其他地方', '/api/events.csv': '匯出紀錄', '/api/audit.csv': '匯出操作紀錄', '/api/maint/ip.csv': '匯出 IP 清單', '/api/maint/usb.csv': '匯出隨身碟紀錄',
};
const SKIP = new Set(['/api/update/check', '/api/maint/kev', '/api/class/scan', '/api/me/totp-new', '/api/logout']);   // 只是查詢或準備，不算動作
const GETS = new Set(['/api/backup/download', '/api/setup/package', '/api/setup/config', '/api/events.csv', '/api/audit.csv', '/api/maint/ip.csv', '/api/maint/usb.csv']);

module.exports = (ctx) => {
  const { DATA, state, str, cmdNames, opNames } = ctx;
  const recent = new Map(), last = { month: '' };
  const file = (t) => { const d = new Date(t); return path.join(DATA, `audit-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}.log`); };
  const files = () => { try { return fs.readdirSync(DATA).filter((n) => NAME.test(n)).sort().reverse(); } catch { return []; } };
  function add(x) {
    const now = Date.now(), f = file(now);
    try { fs.appendFileSync(f, JSON.stringify({ at: now, ...x }) + '\n'); } catch (e) { console.error('操作紀錄寫不進去', e.message); }
    if (last.month !== f) { last.month = f; sweep(now); }
  }
  // 整個月都超過一年才刪那個檔
  function sweep(now) { for (const n of files()) { const m = NAME.exec(n); if (+new Date(+m[1], +m[2], 1) < now - KEEP) { try { fs.unlinkSync(path.join(DATA, n)); } catch {} } } }

  const pc = (id) => { const m = state.machines[id]; return m ? m.label || m.name : ''; };
  // 只挑看得懂又不敏感的欄位；密碼、驗證碼一律不碰
  function describe(p, b) {
    b = b && typeof b === 'object' ? b : {};
    const q = b.args && typeof b.args === 'object' ? b.args : {}, s = (v, n = 80) => str(v, n).replace(/\s+/g, ' ').trim(); let act = OP[p] || p, info = '';
    if (p === '/api/command') { act = cmdNames[b.type] || '指令'; info = b.type === 'message' ? s(q.text, 200) : b.type === 'kill' ? s(q.name) : b.type === 'deploy' ? (q.pkgId ? s((state.packages[q.pkgId] || {}).name) : s(String(q.cmd || '').split('\n')[0], 40)) : ''; }
    else if (p === '/api/class/send') { act = '教室：' + ({ files: '傳檔案', open: '打開', close: '關閉程式' }[b.kind] || ''); info = b.kind === 'files' ? (Array.isArray(b.files) ? b.files : []).slice(0, 5).map((f) => s((state.classFiles[f] || {}).rel)).filter(Boolean).join('、') + (b.files && b.files.length > 5 ? ` 等 ${b.files.length} 個` : '') : s(b.target, 200); }
    else if (p === '/api/maint/run') { act = '維護：' + (opNames[b.op] ? opNames[b.op].n : s(b.op, 30)); info = s(b.name); }
    else if (p === '/api/meta') info = ['label' in b ? `標籤「${s(b.label, 40)}」` : '', 'group' in b ? `群組「${s(b.group, 40)}」` : ''].filter(Boolean).join('、');
    else if (p === '/api/accounts/save') info = `${s(b.u, 30)}（${b.role === 'admin' ? '管理員' : '老師：' + ((Array.isArray(b.groups) ? b.groups : []).map((g) => s(g, 40)).join('、') || '沒有教室')}）`;
    else if (p === '/api/accounts/off') { act = b.off ? '停用帳號' : '啟用帳號'; info = s(b.u, 30); }
    else if (p.startsWith('/api/accounts/')) info = s(b.u, 30);
    else if (p === '/api/alerts') info = b.all ? '全部' : '';
    else if (p === '/api/mem/close') info = s(b.proc);
    else if (p === '/api/package/delete') info = s((state.packages[b.pkgId] || {}).name);
    else if (p === '/api/backup/restore') info = s(b.name);
    else if (p === '/api/blacklist') info = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map((i) => s(i && i.pattern, 40)).join('、');
    else if (p === '/api/update/settings') info = b.autoUpdate ? '開啟自動更新' : '關閉自動更新';
    const ids = Array.isArray(b.ids) && p !== '/api/alerts' ? b.ids : b.id && state.machines[b.id] ? [b.id] : [];
    return { act, info, pcs: [...new Set(ids.map(String))].slice(0, 2000).map(pc).filter(Boolean) };
  }
  // 掛在每個已登入的請求上，回覆完才記，所以知道成功還是失敗
  function watch(req, res, p, me, ip) {
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (SKIP.has(p)) return;
    let pre = null;   // 刪除類的動作，做完就查不到名稱了，所以先記
    req._onBody = (b) => { pre = describe(p, b); };
    res.on('finish', () => {
      const ok = res.statusCode < 400;
      if (get && !GETS.has(p) && res.statusCode !== 403) return;
      if (p === '/api/class/upload' && ok) return;   // 送出時會記檔名
      const d = pre || describe(p, null), key = `${me.u}|${p}|${d.act}|${d.pcs.length}|${d.pcs[0] || ''}|${ok}`, now = Date.now();
      // 畫面牆會一直自動截圖、被擋的畫面會一直重試：同樣的 10 分鐘記一次
      if ((d.act === cmdNames.screenshot || !ok) && now - (recent.get(key) || 0) < 600000) return;
      recent.set(key, now); if (recent.size > 2000) recent.clear();
      add({ u: me.u, name: me.name, ip, act: d.act, info: d.info, pcs: d.pcs, ok, err: ok ? undefined : str(res._err, 200) || String(res.statusCode) });
    });
  }
  function query(q, max) {
    const out = [], who = str(q.get('u'), 30), text = str(q.get('q'), 60).trim().toLowerCase(), day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? +new Date(v + 'T00:00:00') : 0);
    const from = Math.max(day(q.get('from')), Date.now() - KEEP), to = day(q.get('to')) ? day(q.get('to')) + 86400000 : Infinity;
    for (const n of files()) {
      const m = NAME.exec(n); if (+new Date(+m[1], +m[2], 1) <= from) break; if (+new Date(+m[1], +m[2] - 1, 1) >= to) continue;
      let lines; try { lines = fs.readFileSync(path.join(DATA, n), 'utf8').split('\n'); } catch { continue; }
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue; let x; try { x = JSON.parse(lines[i]); } catch { continue; }
        if (x.at < from || x.at >= to || (who && x.u !== who)) continue;
        if (text && ![x.act, x.info, x.ip, x.name, x.u, ...(x.pcs || [])].join('\n').toLowerCase().includes(text)) continue;
        out.push(x); if (out.length >= max) return out;
      }
    }
    return out;
  }
  // 開頭是 = + - @ 的字，試算表會當成公式執行，前面補一個 '
  const cell = (v) => { v = String(v == null ? '' : v); return '"' + (/^[=+\-@\t\r]/.test(v) ? "'" + v : v).replace(/"/g, '""') + '"'; };
  const csv = (rows) => '\ufeff' + ['時間,帳號,姓名,IP,動作,內容,電腦,結果', ...rows.map((x) => [new Date(x.at).toLocaleString('sv'), x.u, x.name, x.ip, x.act, x.info, (x.pcs || []).join('、'), x.ok ? '成功' : '沒成功：' + (x.err || '')].map(cell).join(','))].join('\r\n');
  return { add, watch, query, csv, describe, sweep };
};

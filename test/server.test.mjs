import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path'; import crypto, { createHash } from 'node:crypto'; import net from 'node:net'; import { createRequire } from 'node:module'; import { spawnSync } from 'node:child_process'; import { pathToFileURL } from 'node:url';
import { startServer, sleep, tmp, copyServer, ROOT, http, PW } from './lib.mjs';
const require = createRequire(import.meta.url);
const VER = fs.readFileSync(path.join(ROOT, 'server/agent-dist/version.txt'), 'utf8').split(/\r?\n/)[0].trim();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('agent 和 server/agent-dist 的檔案一致', () => {
  for (const f of ['agent.ps1', 'guard.ps1', 'install.ps1', 'uninstall.ps1', 'tray.ps1', 'version.txt']) assert.ok(fs.readFileSync(path.join(ROOT, 'agent', f)).equals(fs.readFileSync(path.join(ROOT, 'server/agent-dist', f))), f);
});
test('PowerShell 檔都有 BOM（沒有的話 Windows 會把中文讀錯）', () => {
  for (const d of ['agent', 'server', 'server/agent-dist', 'extras']) for (const f of fs.readdirSync(path.join(ROOT, d)).filter((x) => x.endsWith('.ps1'))) assert.equal(fs.readFileSync(path.join(ROOT, d, f)).subarray(0, 3).toString('hex'), 'efbbbf', `${d}/${f}`);
});
test('看板的程式沒有語法錯誤', () => {
  const s = fs.readFileSync(path.join(ROOT, 'server/public/index.html'), 'utf8'), f = path.join(tmp('ui'), 'ui.js');
  fs.writeFileSync(f, [...s.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n'));
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr);
});

test('分批更新', async (t) => {
  const S = await startServer({ state: { machines: { a: { id: 'a', name: 'A', agentVer: '0.0.1' } } } });
  t.after(() => S.stop());
  await t.test('沒選試用電腦：誰都不更新，並提醒', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) assert.equal((await S.sync(id)).av, undefined);
    assert.ok((await S.api('/api/state')).warn.some((w) => /請先指定試用電腦/.test(w.text)));
  });
  await t.test('只有試用電腦會更新', async () => {
    await S.api('/api/rollout/settings', { trial: ['a', '不存在'] });
    assert.equal((await S.sync('a')).av, VER); assert.equal((await S.sync('b')).av, undefined);
    assert.deepEqual((await S.api('/api/rollout')).trial, ['a']);
  });
  await t.test('試用電腦退回：不再更新、有警示、提醒不要放行', async () => {
    assert.equal((await S.sync('a', { upd: { guard: true, bad: VER, why: '更新後連不上看板' } })).av, undefined);
    const st = await S.api('/api/state'); assert.ok(st.warn.some((w) => /先不要放給全部/.test(w.text))); assert.equal(st.unacked >= 1, true);
    assert.equal((await S.sync('a')).av, undefined, '開機還原後忘記失敗過，也不能再裝');
    await S.api('/api/rollout/retry', { id: 'a' });
    const r = await S.sync('a', { upd: { guard: true, bad: VER, why: 'x' } }); assert.equal(r.av, VER); assert.equal(r.avRetry, true);
  });
  await t.test('更新成功後清掉失敗紀錄', async () => {
    await S.sync('a', { av: VER, upd: { guard: true, bad: '', why: '' } });
    const w = (await S.api('/api/rollout')).win; assert.equal(w.bad.length, 0); assert.equal(w.trial[0].done, true); assert.equal(w.trial[0].guard, true);
  });
  await t.test('放給全部；3 台退回就停', async () => {
    await S.api('/api/rollout/release', { kind: 'win' });
    assert.equal((await S.sync('b')).av, VER);
    for (const id of ['b', 'c', 'd']) await S.sync(id, { upd: { guard: true, bad: VER, why: '測試' } });
    assert.equal((await S.api('/api/rollout')).win.stopped, true); assert.equal((await S.sync('e')).av, undefined);
  });
  await t.test('Mac／Linux 分開算', async () => {
    const uv = fs.readFileSync(path.join(ROOT, 'server/agent-dist/unix/version.txt'), 'utf8').trim();
    assert.equal((await S.sync('m', { plat: 'mac' })).av, undefined);
    await S.api('/api/rollout/settings', { trial: ['a', 'm'] }); assert.equal((await S.sync('m', { plat: 'mac' })).av, uv);
  });
  await t.test('測試退回：送出的檔案和雜湊值相符，只給那個版本', async () => {
    await assert.rejects(S.api('/api/rollout/test', { id: 'e' }));
    await S.sync('a', { av: VER, upd: { guard: true, bad: '', why: '' } }); await S.api('/api/rollout/test', { id: 'a' });
    const v = (await S.sync('a', { av: VER, upd: { guard: true } })).av; assert.match(v, /^test-[a-z0-9]{8}$/);
    const H = { headers: { 'X-Agent-Key': S.key } }, mf = await (await S.raw('/api/agent/manifest?ver=' + v, H)).json(); assert.equal(mf.ver, v);
    for (const n of ['agent.ps1', 'tray.ps1', 'version.txt']) { const b = Buffer.from(await (await S.raw(`/api/agent/file?name=${n}&ver=${v}`, H)).arrayBuffer()); assert.equal(sha(b), mf.files[n], n); if (n === 'agent.ps1') { assert.equal(b.subarray(0, 3).toString('hex'), 'efbbbf'); assert.match(b.toString(), /故意不連線/); } }
    assert.equal((await S.raw('/api/agent/file?name=agent.ps1&ver=test-00000000', H)).status, 404);
    await S.sync('a', { av: VER, upd: { guard: true, bad: v, why: '更新後連不上看板' } });
    const w = (await S.api('/api/rollout')).win; assert.equal(w.trial.find((x) => x.id === 'a').test.st, 'ok'); assert.equal(w.bad.some((x) => x.id === 'a'), false);
    assert.equal((await S.sync('a', { av: VER, upd: { guard: true, bad: v } })).av, undefined);
  });
  await t.test('一般版本的雜湊值', async () => {
    const mf = await (await S.raw('/api/agent/manifest?ver=' + VER, { headers: { 'X-Agent-Key': S.key } })).json();
    for (const n of ['agent.ps1', 'tray.ps1', 'version.txt', 'guard.ps1']) assert.equal(mf.files[n], sha(fs.readFileSync(path.join(ROOT, 'agent', n))));
    assert.equal((await S.raw('/api/agent/manifest')).status, 401);
  });
});

test('全新的伺服器不需要分批；滿 24 小時自動放行', async () => {
  const S = await startServer(); assert.equal((await S.sync('x')).av, VER); await S.stop();
  const make = require(path.join(ROOT, 'server/rollout.js')), old = Date.now() - 25 * 3600000;
  const mk = (over) => { const state = { machines: { a: { id: 'a', name: 'A', agentVer: '2', updAt: old, lastSeen: Date.now(), ...over }, b: { id: 'b', name: 'B', agentVer: '1' } } }; const config = { rollout: { trial: ['a'], released: {}, auto: true } }; make({ config, state, saveConfig() {}, touch() {}, vers: (k) => (k === 'win' ? '2' : ''), addAlert() {}, logEvent() {}, onlineMs: 20000, notify() {} }).tick(); return !!config.rollout.released.win; };
  assert.equal(mk({}), true); assert.equal(mk({ updAt: Date.now() - 3600000 }), false); assert.equal(mk({ agentVer: '1' }), false); assert.equal(mk({ updBad: { ver: '2', at: 1 } }), false); assert.equal(mk({ lastSeen: 0 }), false);
});

test('伺服器看守：3 次才重啟、1 小時最多 3 次、更新中不動', () => {
  const { decide } = require(path.join(ROOT, 'server/watch.js')); let s = null, now = 1e12; const acts = [];
  for (let i = 0; i < 30; i++) { now += 60000; const r = decide(s, false, false, now); s = r.s; if (r.act === 'restart') s.restarts.push({ at: now }); acts.push(r.act); }
  assert.equal(acts.slice(0, 3).join(), ',,restart'); assert.equal(acts.filter((x) => x === 'restart').length, 3); assert.equal(acts.filter((x) => x === 'giveup').length, 1);
  assert.equal(decide({ fails: 2, restarts: [] }, true, false, now).s.fails, 0); assert.equal(decide({ fails: 2, restarts: [] }, false, true, now).act, '');
  now += 2 * 3600000; assert.equal(decide({ ...s, fails: 2 }, false, false, now).act, 'restart');
});

test('健康檢查、試開、當掉時留下原因', async () => {
  const S = await startServer(), run = (a, env = {}) => spawnSync(process.execPath, a, { cwd: S.dir, encoding: 'utf8', env: { ...process.env, PORT: S.port, ...env } });
  assert.equal(run(['health.js', '3', VER]).status, 0); assert.equal(run(['health.js', '1', '9.9.9']).status, 1);
  const d = path.join(tmp('smoke'), 'server'); copyServer(d);
  const sm = () => spawnSync(process.execPath, ['server.js', '--smoke'], { cwd: d, encoding: 'utf8' }); assert.equal(sm().status, 0);
  fs.appendFileSync(path.join(d, 'rollout.js'), '\nthrow new Error("壞掉");'); assert.notEqual(sm().status, 0);
  await S.stop(); assert.equal(run(['health.js', '1']).status, 1);
  // 裝一個會丟錯誤的地方
  fs.appendFileSync(path.join(S.dir, 'server.js'), '\nsetTimeout(() => { throw new Error("測試當掉"); }, 1500);');
  const C = await startServer({ dir: S.dir, port: S.port }); await C.sync('zz'); await sleep(2500);
  assert.equal(C.proc.exitCode, 1); assert.match(JSON.parse(fs.readFileSync(path.join(S.dir, 'data/crash.json'))).msg, /測試當掉/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(S.dir, 'data/state.json'))).machines.zz, '當掉前有存檔');
});

test('寄信通知：只寄一次、合併、一小時一封、好了再壞會再寄', async () => {
  const sent = [], H = 3600000, D = 24 * H; let last = { err: '', mailErr: '' }, down = false;
  const state = { machines: { a: { id: 'a', name: 'PC1', lastSeen: Date.now() }, b: { id: 'b', name: 'PC2', lastSeen: Date.now() - 8 * D } } };
  const N = require(path.join(ROOT, 'server/notify.js'))({ DATA: tmp('nt'), config: { backup: { mail: { to: 'a@b.c', user: 'u@b.c', pass: 'x' } } }, saveConfig() {}, state, send() {}, readJson() {}, logEvent() {}, backupLast: () => last, sendMail: async (m) => { if (down) throw new Error('連不上'); sent.push(m); } });
  let t = Date.now(); N.check(t); N.add('update:x', 'PC1 更新失敗'); N.add('update:x', 'PC1 更新失敗'); assert.equal(await N.flush(t), true);
  assert.equal(sent.length, 1); assert.match(sent[0].text, /PC2/); assert.equal(sent[0].text.match(/PC1 更新失敗/g).length, 1);
  N.check(t); last = { err: '硬碟滿' }; N.check(t); assert.equal(await N.flush(t + 60000), false); assert.equal(await N.flush(t + H + 1), true); assert.match(sent[1].text, /硬碟滿/); assert.doesNotMatch(sent[1].text, /PC2/);
  last = {}; N.check(t); last = { err: '硬碟滿' }; N.check(t); t += 3 * H; down = true; assert.equal(await N.flush(t), false); down = false; assert.equal(await N.flush(t + 60000), false); assert.equal(await N.flush(t + H + 1), true); assert.equal(sent.length, 3);
});

test('伺服器主機狀況', async () => {
  const S = await startServer(), now = Date.now(), H = path.join(S.dir, 'data/host.json'); await S.stop();
  fs.writeFileSync(H, JSON.stringify([[now - 8 * 86400000, 1, 1, 1, 1], [now - 600000, 20, 50, 1000, 3], ['壞的'], null]));
  const T = await startServer({ dir: S.dir, port: S.port }); await T.sync('a'); await sleep(5500); const h = await T.api('/api/host');
  assert.ok(h.live.mem > 0 && h.live.mem <= 100); assert.ok(h.live.cpu >= 0 && h.live.cpu <= 100); assert.equal(h.live.total, 1); assert.equal(h.app.ver, VER); assert.ok(h.disks.some((d) => d.home && d.size > d.free)); assert.ok(h.sizes.all > 0);
  assert.ok(h.checks.find((c) => c.name === '連線加密').st === 'warn'); assert.equal(h.hist.length, 2); assert.doesNotMatch(JSON.stringify(h), new RegExp(T.key));
  assert.equal((await T.raw('/api/host')).status, 401); await T.stop();
});

test('遠端開機：封包、代送、沒開起來會說原因', async () => {
  const S = await startServer(), nic = (mac, ip, x = {}) => ({ name: '乙太網路', desc: 'Intel', mac, ip, prefix: 24, gw: '192.168.100.1', gwMac: 'AA-AA-AA-AA-AA-AA', status: 'Up', wifi: false, ...x }), inv = (...n) => ({ os: 'Windows 11', disks: [], nics: n }), upd = { wol: true };
  await S.sync('off1', { inv: inv(nic('00-11-22-33-44-01', '192.168.100.11'), nic('00-11-22-33-44-99', '', { name: 'Wi-Fi', wifi: true })) }); await S.sync('off2', { inv: inv(nic('00-11-22-33-44-02', '192.168.100.12', { wifi: true })) });
  await S.sync('far', { inv: inv(nic('00-11-22-33-44-03', '10.9.9.9', { gw: '10.9.9.1', gwMac: 'BB-BB-BB-BB-BB-BB' })) }); await sleep(20500);
  await S.sync('peer', { upd, inv: inv(nic('00-11-22-33-44-10', '192.168.100.20')) }); await S.sync('old', { inv: inv(nic('00-11-22-33-44-11', '192.168.100.21')) });
  const r = await S.api('/api/wake', { ids: ['off1', 'off2', 'far', 'peer', '不存在'] });
  assert.equal(r.sent, 2); assert.equal(r.already, 1); assert.deepEqual(r.nomac, ['OFF2']); assert.deepEqual(r.lone, ['FAR']);
  const c = (await S.sync('peer', { upd })).cmds; assert.equal(c.length, 1); assert.equal(c[0].type, 'wol'); assert.deepEqual(c[0].args.macs, ['001122334401']);
  assert.ok((await S.api('/api/state')).machines.find((m) => m.id === 'off1').waking); await S.sync('off1'); const l = (await S.api('/api/machine?id=off1')).live.log[0]; assert.equal(l.status, 'ok'); assert.match(l.msg, /開機了/);
  const W = require(path.join(ROOT, 'server/wol.js'))({ state: { machines: {} }, live: new Map() }), p = W.packet('001122334401'); assert.equal(p.length, 102); assert.equal(p.toString('hex'), 'f'.repeat(12) + '001122334401'.repeat(16));
  await S.stop();
});

test('誰在吃記憶體：找元兇、給建議、不亂關', async () => {
  const S = await startServer(), G = 1024, P = (n, m, c = 1, s = 1, v) => Array.from({ length: c }, (_, i) => ({ n, p: i + 1, s, m: m / c, v: v === undefined ? m / c : v / c, u: '' })), st = (pct, x = {}) => ({ memTotal: 8 * G, memUsed: 8 * G * pct / 100, uptimeH: 5, ...x });
  const see = async (id, stat, procs, x = {}) => { await S.sync(id, { stat, procs, ...x }); return (await S.api('/api/machine?id=' + id)).mem; };
  let d = await see('a', st(91), [...P('chrome', 3.5 * G, 30), ...P('svchost', 900, 60, 0), ...P('explorer', 150)]); assert.equal(d.level, 'bad'); assert.match(d.title, /Chrome.*3\.5 GB/); assert.equal(d.list[0].c, 30); assert.equal(d.list[0].close, true); assert.equal(d.list.find((x) => x.proc === 'svchost').close, false);
  assert.equal((await S.api('/api/mem/close', { id: 'a', proc: 'chrome' })).ok, true); const c = (await S.sync('a')).cmds.find((x) => x.type === 'classclose'); assert.equal(c.args.target, 'chrome');
  await assert.rejects(S.api('/api/mem/close', { id: 'a', proc: 'svchost' })); await assert.rejects(S.api('/api/mem/close', { id: 'a', proc: 'nothere' }));
  d = await see('b', st(92, { pool: 3500 }), [...P('chrome', 900, 9), ...P('svchost', 800, 60, 0)]); assert.match(d.title, /驅動程式/); assert.equal(d.restart, true);
  d = await see('c', { memTotal: 3900, memUsed: 3600, uptimeH: 200 }, [...P('msedge', 500, 9), ...P('svchost', 600, 60, 0)]); assert.match(d.title, /記憶體太少/); assert.ok(d.notes.some((x) => /8 天沒有重新開機/.test(x)));
  d = await see('d', st(91), [...P('MsMpEng', 2.5 * G, 1, 0)]); assert.match(d.title, /防毒/); assert.equal(d.list[0].close, false);
  d = await see('e', st(50), P('chrome', 3 * G, 9)); assert.equal(d.title, '記憶體正常'); assert.equal((await see('f', st(91), P('chrome', 6 * G, 20, 1, 2 * G))).list[0].mb, 2 * G);
  await S.stop();
  // 趨勢與警示：直接推時間
  const state = { machines: { m: { id: 'm', name: 'M', lastSeen: 0 } } }, live = new Map([['m', {}]]), al = []; const M = require(path.join(ROOT, 'server/memcheck.js'))({ state, live, onlineMs: 1, addAlert: (...a) => al.push(a), str: (x) => String(x || ''), touch() {}, enqueue() {}, send() {}, readJson() {}, logEvent() {} });
  const real = Date.now; let t = real(); Date.now = () => t;
  try {
    const go = (pct, mb) => { const b = { stat: st(pct), procs: [...P('foo', mb), ...P('chrome', 1500, 9)] }; Object.assign(live.get('m'), { stat: b.stat, procs: b.procs, procsAt: t }); M.onSync(state.machines.m, b); };
    for (let i = 0; i < 36; i++) { go(70, 700 + i * 60); t += 300000; } go(91, 2900); d = M.diagnose(state.machines.m); assert.ok(d.list[0].leak > 1500); assert.match(d.list[0].why, /越用越多/); assert.equal(al.length, 0, '還沒滿 10 分鐘');
    t += 660000; go(91, 2900); assert.equal(al.length, 1); assert.match(al[0][2], /foo/); t += 660000; go(91, 2900); assert.equal(al.length, 1, '6 小時內不重複');
    t += 7 * 3600000; state.machines.m.memMute = true; go(91, 2900); t += 660000; go(91, 2900); assert.equal(al.length, 1, '關掉警示'); assert.equal(M.diagnose(state.machines.m).list[0].leak, 0, '關機過就重新記');
  } finally { Date.now = real; }
});

test('自動更新預設關閉，之後照管理者的選擇', async () => {
  const S = await startServer({ config: { autoUpdate: true, autoUpdateAsk: undefined } }); assert.equal((await S.api('/api/update')).autoUpdate, false);
  await S.api('/api/update/settings', { autoUpdate: true }); await S.stop();
  const T = await startServer({ dir: S.dir, port: S.port }); assert.equal((await T.api('/api/update')).autoUpdate, true); await T.stop();
});

// 每個人各自的登入，不共用 cookie
const client = (S, ck = '') => { const C = { ck, call: async (p, b, h = {}) => { const r = await fetch(S.base + p, { method: b === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', cookie: C.ck, ...h }, body: b === undefined ? undefined : JSON.stringify(b) }); const c = r.headers.get('set-cookie'); if (c) C.ck = c.split(';')[0]; const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {} return { st: r.status, j, t }; } }; return C; };
const teacher = async (S, u = 'wang', groups = ['甲班']) => { const { password } = await S.api('/api/accounts/save', { u, name: '王老師', role: 'teacher', groups, isNew: true }); const T = client(S); await T.call('/api/login', { user: u, password }); return { T, password }; };
const audits = (S) => fs.readdirSync(path.join(S.dir, 'data')).filter((n) => /^audit-/.test(n)).map((n) => fs.readFileSync(path.join(S.dir, 'data', n), 'utf8')).join('');

test('帳號：升級、登入、臨時密碼、停用、刪除', async () => {
  const S = await startServer(), CFG = path.join(S.dir, 'data/config.json'), cfg = () => JSON.parse(fs.readFileSync(CFG, 'utf8')); const { checkOld } = { checkOld: (pw) => crypto.scryptSync(pw, cfg().adminSalt, 32).toString('hex') === cfg().adminHash };
  const A = client(S); assert.equal((await A.call('/api/login', { user: ' Admin ', password: 'Test-only-1' })).st, 200, '原本的密碼用 admin 登入'); assert.equal((await A.call('/api/me')).j.role, 'admin');
  const { T, password } = await teacher(S); assert.equal((await T.call('/api/me')).j.must, true); assert.equal((await T.call('/api/state')).st, 403, '還沒改臨時密碼，什麼都不能用');
  assert.equal((await T.call('/api/password', { old: password, new: '1234567' })).st, 400); assert.equal((await T.call('/api/password', { old: 'xx', new: 'Teach-only-1' })).st, 400); assert.equal((await T.call('/api/password', { old: password, new: 'Teach-only-1' })).st, 200);
  assert.equal((await T.call('/api/state')).st, 200); const T2 = client(S); assert.equal((await T2.call('/api/login', { user: 'wang', password })).st, 401); assert.equal((await T2.call('/api/login', { user: 'wang', password: 'Teach-only-1' })).st, 200);
  await T.call('/api/me/logout-others', {}); assert.equal((await T2.call('/api/me')).st, 401); assert.equal((await T.call('/api/me')).st, 200);
  await S.api('/api/accounts/off', { u: 'wang', off: true }); assert.equal((await T.call('/api/me')).st, 401, '停用後馬上失效'); assert.equal((await T.call('/api/login', { user: 'wang', password: 'Teach-only-1' })).st, 401);
  await S.api('/api/accounts/off', { u: 'wang', off: false }); await T.call('/api/login', { user: 'wang', password: 'Teach-only-1' }); const np = (await S.api('/api/accounts/reset', { u: 'wang' })).password; assert.equal((await T.call('/api/me')).st, 401); assert.equal((await T.call('/api/login', { user: 'wang', password: np })).st, 200);
  await S.api('/api/accounts/delete', { u: 'wang' }); assert.equal((await T.call('/api/me')).st, 401);
  for (const [p, b] of [['off', { u: 'admin', off: true }], ['delete', { u: 'admin' }], ['reset', { u: 'admin' }], ['save', { u: 'admin', role: 'teacher' }], ['save', { u: 'a b', role: 'teacher', isNew: true }], ['save', { u: 'admin', role: 'admin', isNew: true }], ['off', { u: 'nobody', off: true }]]) await assert.rejects(S.api('/api/accounts/' + p, b), undefined, p + JSON.stringify(b));
  const o = await S.api('/api/accounts/save', { u: 'boss2', name: 'B', role: 'admin', isNew: true }); const B = client(S); await B.call('/api/login', { user: 'boss2', password: o.password }); await B.call('/api/password', { old: o.password, new: 'Boss2-only-1' }); assert.equal((await B.call('/api/accounts')).st, 200); assert.equal((await B.call('/api/accounts/save', { u: 'boss2', role: 'teacher' })).st, 400); assert.equal((await B.call('/api/accounts/reset', { u: 'admin' })).st, 400);
  await S.api('/api/password', { old: 'Test-only-1', new: 'Changed-1234' }); assert.ok(checkOld('Changed-1234'), '退回舊版時，舊的欄位也是新密碼'); assert.doesNotMatch(JSON.stringify((await S.api('/api/accounts'))), /hash|salt/);
  // 伺服器開著的時候用指令重設
  spawnSync(process.execPath, ['server.js', '--set-password', 'Reset-by-cmd-1'], { cwd: S.dir }); await B.call('/api/me/logout-others', {}); await S.api('/api/update/settings', { autoUpdate: false }); assert.equal((await A.call('/api/login', { user: 'admin', password: 'Reset-by-cmd-1' })).st, 200); assert.ok(checkOld('Reset-by-cmd-1')); assert.ok(cfg().accounts.some((a) => a.u === 'boss2'));
  await S.stop();
});

test('帳號：老師只能碰自己教室，其他一律擋', async () => {
  const S = await startServer(); for (const id of ['a1', 'a2', 'b1', 'none']) await S.sync(id); for (const id of ['a1', 'a2']) await S.api('/api/meta', { id, group: '甲班' }); await S.api('/api/meta', { id: 'b1', group: '乙班' });
  for (const id of ['a1', 'b1']) await S.sync(id, { helps: [{ user: 'stu', text: '幫忙' + id }] });
  const { T, password } = await teacher(S); await T.call('/api/password', { old: password, new: 'Teach-only-1' });
  const st = (await T.call('/api/state')).j; assert.deepEqual(st.machines.map((m) => m.id).sort(), ['a1', 'a2']); assert.equal(st.warn.length, 0); assert.doesNotMatch(JSON.stringify(st), /B1|乙班|NONE/);
  const al = (await T.call('/api/alerts')).t; assert.match(al, /幫忙a1/); assert.doesNotMatch(al, /幫忙b1/); await T.call('/api/alerts', { all: true }); assert.ok((await S.api('/api/alerts')).alerts.find((a) => /幫忙b1/.test(a.text)).acked === false); assert.ok((await S.api('/api/alerts')).alerts.find((a) => /幫忙a1/.test(a.text)).acked);
  await S.sync('a1', { inv: { os: 'W', software: [{ n: '秘密軟體' }], sec: { admins: ['x'] } }, conns: [{ proc: 'p', remote: '1.2.3.4' }] }); await S.api('/api/command', { ids: ['a1'], type: 'deploy', args: { cmd: 'secretcmd' } }); const mc = await T.call('/api/machine?id=a1'); assert.equal(mc.st, 200); assert.doesNotMatch(mc.t, /秘密軟體|1\.2\.3\.4|secretcmd|admins/); assert.equal((await T.call('/api/machine?id=b1')).st, 403); assert.equal((await T.call('/api/shot?id=b1')).st, 403);
  const cmd = async (b) => (await T.call('/api/command', b)).st; assert.equal(await cmd({ ids: ['a1', 'a2'], type: 'lock' }), 200); assert.equal(await cmd({ ids: ['a1'], type: 'shutdown', args: { delay: 60 } }), 200);
  for (const b of [{ ids: ['a1', 'b1'], type: 'lock' }, { ids: ['none'], type: 'lock' }, { ids: [], type: 'lock' }, { type: 'lock' }, { ids: ['a1'], type: 'deploy', args: { cmd: 'calc' } }, { ids: ['a1'], type: 'inventory' }]) assert.equal(await cmd(b), 403, JSON.stringify(b));
  assert.equal((await S.sync('b1')).cmds.length, 0, '混到別間的，整批都沒送'); assert.equal((await T.call('/api/wake', { ids: ['b1'] })).st, 403); assert.equal((await T.call('/api/wake', { ids: ['a1'] })).st, 200);
  // 教室頁
  const up = async (C, rel) => (await fetch(S.base + '/api/class/upload?rel=' + encodeURIComponent(rel), { method: 'POST', headers: { cookie: C }, body: 'x' })), bad = ['a.exe', 'a.pdf.exe', 'a.bat', 'x/y.ps1', 'a.docm', 'a.lnk', 'a.vbs', 'a.js', 'noext', '.exe', 'a.pdf.', 'a.exe '];
  for (const n of bad) assert.equal((await up(T.ck, n)).status, 403, n); const fid = (await (await up(T.ck, '講義/第一課.pdf')).json()).fid, other = (await (await up(S.cookie, 'admin.pdf')).json()).fid;
  const cls = async (b) => (await T.call('/api/class/send', { ids: ['a1'], ...b })); await S.api('/api/class/apps', { apps: [{ name: 'Word', target: 'winword', args: '' }, { name: 'P', target: 'powershell', args: '-File x' }] });
  const job = await cls({ kind: 'files', files: [fid], open: true }); assert.equal(job.st, 200); for (const b of [{ kind: 'open', target: 'winword' }, { kind: 'open', target: 'https://example.com/a?b=1' }, { kind: 'close', target: 'chrome' }, { kind: 'open', target: 'powershell', args: '-File x' }, { kind: 'files', files: [fid], dest: 'D:\\教材' }]) assert.equal((await cls(b)).st, 200, JSON.stringify(b));
  for (const b of [{ kind: 'files', files: [other] }, { kind: 'files', files: [fid], dest: 'C:\\Windows\\System32' }, { kind: 'files', files: [fid], dest: 'C:\\PROGRA~1\\x' }, { kind: 'files', files: [fid], dest: '\\\\srv\\x' }, { kind: 'open', target: 'cmd' }, { kind: 'open', target: 'powershell', args: '-c calc' }, { kind: 'open', target: 'winword', args: '/x' }, { kind: 'open', target: 'example.com/x' }, { kind: 'open', target: 'file:///c:/x' }, { kind: 'x' }, { ids: ['a1', 'b1'], kind: 'close', target: 'chrome' }]) assert.equal((await cls(b)).st, 403, JSON.stringify(b));
  await S.api('/api/class/send', { ids: ['b1'], kind: 'open', target: 'https://admin.example' }); const list = (await T.call('/api/class')); assert.doesNotMatch(list.t, /admin\.example/); const aj = (await S.api('/api/class')).jobs.find((j) => /admin\.example/.test(j.title)); assert.equal((await T.call('/api/class/retry', { jid: aj.jid })).st, 403); assert.equal((await T.call('/api/class/delete', { jid: aj.jid })).st, 403);
  await S.api('/api/meta', { id: 'a1', group: '乙班' }); assert.equal((await T.call('/api/class/retry', { jid: job.j.jid })).st, 403, '電腦換教室後不能再重送'); assert.equal((await T.call('/api/state')).j.machines.length, 1); await S.api('/api/meta', { id: 'a1', group: '甲班' });
  // 程式裡出現過的每個網址，用老師身分各打一次
  const all = new Set(); for (const f of fs.readdirSync(path.join(ROOT, 'server')).filter((n) => n.endsWith('.js'))) for (const m of fs.readFileSync(path.join(ROOT, 'server', f), 'utf8').matchAll(/['"`](\/api\/[a-z0-9/._-]+)['"`]/g)) all.add(m[1].replace(/\/$/, '')); assert.ok(all.size > 90, '有抓到網址清單 ' + all.size);
  const publicAppearance = ['/api/appearance', '/api/appearance/background', '/api/appearance/logo'];
  const openGet = new Set([...publicAppearance, '/api/state', '/api/alerts', '/api/class', '/api/me', '/api/health', '/api/local/status', '/api/logout']), openPost = new Set(['/api/alerts', '/api/login', '/api/logout', '/api/health', '/api/local/status', '/api/me/logout-others', '/api/password']);
  for (const p of all) { if (p.startsWith('/api/agent/')) { assert.ok([401, 403, 404].includes((await T.call(p)).st), p); continue; } if (!openGet.has(p)) assert.ok([403, 404].includes((await T.call(p)).st), 'GET ' + p); if (!openPost.has(p)) assert.ok([403, 404].includes((await T.call(p, {})).st), 'POST ' + p); }
  for (const p of all) if (!p.startsWith('/api/agent/') && ![...publicAppearance, '/api/health', '/api/local/status', '/api/login', '/api/logout'].includes(p)) assert.equal((await fetch(S.base + p)).status, 401, '沒登入 ' + p);
  assert.equal((await S.api('/api/state')).machines.length, 4, '什麼都沒被刪掉');
  // 遠端控制：老師不行
  const ws = (ck) => new Promise((ok) => { http.get(S.base + '/api/vnc?id=a1', { headers: { cookie: ck, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } }, (r) => { ok(r.statusCode); r.resume(); }).on('upgrade', (r, s) => { ok(r.statusCode); s.destroy(); }).on('error', () => ok(0)); });
  assert.equal(await ws(T.ck), 401); assert.equal(await ws(S.cookie), 101); await S.api('/api/accounts/save', { u: 'b2', name: 'B', role: 'admin', isNew: true });
  // 操作紀錄
  const L = audits(S), rows = L.trim().split('\n').map((x) => JSON.parse(x)); assert.ok(rows.some((r) => r.u === 'wang' && r.act === '鎖定' && r.ok && r.pcs.join() === 'A1,A2')); assert.ok(rows.some((r) => r.u === 'wang' && r.act === '鎖定' && !r.ok && r.pcs.includes('B1'))); assert.ok(rows.some((r) => r.act === '教室：傳檔案' && /第一課\.pdf/.test(r.info)));
  for (const w of [password, 'Teach-only-1', 'Test-only-1']) assert.ok(!L.includes(w), '紀錄裡不能有密碼');
  assert.ok((await S.api('/api/audit?u=wang&q=B1')).list.every((r) => r.u === 'wang' && r.pcs.includes('B1'))); assert.equal((await S.api('/api/audit?from=2099-01-01')).list.length, 0); const csv = await (await S.raw('/api/audit.csv', { headers: { cookie: S.cookie } })).text(); assert.match(csv, /王老師/); await S.stop();
});

test('帳號：手機驗證碼、備用碼、亂猜會鎖', async () => {
  const S = await startServer(), { totp } = require(path.join(ROOT, 'server/accounts.js')), code = (k, d = 0) => totp(k, Math.floor(Date.now() / 30000) + d);
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082'); assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30)), '081804', 'RFC 6238 的標準答案');
  const x = await S.api('/api/me/totp-new', {}); assert.match(x.svg, /^<svg/); await assert.rejects(S.api('/api/me/totp-on', { code: code(x.key), password: 'no' })); const { codes } = await S.api('/api/me/totp-on', { code: code(x.key, -1), password: 'Test-only-1' }); assert.equal(codes.length, 8);
  const C = client(S), go = (c) => C.call('/api/login', { user: 'admin', password: 'Test-only-1', code: c }); let r = await go(); assert.equal(r.st, 401); assert.equal(r.j.need, 'code'); assert.equal((await C.call('/api/login', { user: 'admin', password: 'wrong' })).j.need, undefined, '密碼錯時不透露有沒有驗證碼');
  const now = code(x.key); assert.equal((await go(now)).st, 200); assert.equal((await go(now)).st, 401, '同一組不能用第二次'); assert.equal((await go(codes[0])).st, 200); assert.equal((await go(codes[0])).st, 401, '備用碼只能用一次'); assert.equal((await go(codes[1].toUpperCase())).st, 200); assert.equal((await C.call('/api/me')).j.codes, 6);
  for (const w of [x.key, ...codes, now]) assert.ok(!audits(S).includes(w)); assert.ok(!codes.some((c) => fs.readFileSync(path.join(S.dir, 'data/config.json'), 'utf8').includes(c.replace('-', ''))));
  for (let i = 0; i < 5; i++) await C.call('/api/login', { user: 'admin', password: '我把密碼打在這' + i }); assert.equal((await go(codes[2])).st, 429); await C.call('/api/login', { user: 'MyPassword!9', password: 'x' }); assert.ok(!audits(S).includes('mypassword!9'), '打錯欄位的密碼不會留在紀錄');
  spawnSync(process.execPath, ['server.js', '--set-password', 'Reset-by-cmd-1'], { cwd: S.dir }); await S.stop(); const N = await startServer({ dir: S.dir, port: S.port, login: false }); assert.equal((await client(N).call('/api/login', { user: 'admin', password: 'Reset-by-cmd-1' })).st, 200, '手機不見時，用指令重設會關掉驗證碼'); await N.stop();
});

test('操作紀錄：放進備份、還原不會洗掉、一年後才刪、試算表公式', async () => {
  const S = await startServer(); await S.api('/api/backup/run', {}); const bk = (await S.api('/api/backup')).list[0].name; await S.api('/api/blacklist', { items: [{ pattern: '=cmd|x' }] }); const before = audits(S); assert.match(before, /立即備份/); await S.api('/api/backup/restore', { name: bk }); await S.stop().catch(() => {});
  const N = await startServer({ dir: S.dir, port: S.port }); assert.ok(audits(N).includes('改程式黑名單'), '還原之後新的紀錄還在'); assert.ok(audits(N).startsWith(before.slice(0, 200))); await N.stop();
  const D = tmp('au'), old = new Date(Date.now() - 420 * 86400000), nm = (d) => `audit-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}.log`; fs.writeFileSync(path.join(D, nm(old)), '{}\n'); const half = new Date(Date.now() - 200 * 86400000); fs.writeFileSync(path.join(D, nm(half)), JSON.stringify({ at: +half, u: 'x', act: '鎖定', pcs: ['=1+1'], ok: true }) + '\n壞掉的一行\n');
  const Q = require(path.join(ROOT, 'server/audit.js'))({ DATA: D, state: { machines: {}, packages: {}, classFiles: {} }, str: (v, n = 200) => String(v ?? '').slice(0, n), cmdNames: {}, opNames: {} }); Q.add({ u: 'y', act: '登入', pcs: [], ok: true }); assert.ok(!fs.existsSync(path.join(D, nm(old)))); const l = Q.query(new URLSearchParams(), 100); assert.deepEqual(l.map((r) => r.u), ['y', 'x']); assert.match(Q.csv(l), /"'=1\+1"/);
});

test('外觀：公開讀取、舊帳號與管理員權限', async () => {
  const S = await startServer({ login: false });
  const guest = client(S);
  const defaults = { layout: 'split', color: 'purple', board: 'white', name: 'PCWatch 電腦管理系統', background: '', logo: '' };
  assert.deepEqual((await guest.call('/api/appearance')).j, defaults);
  assert.equal((await guest.call('/api/appearance/logo')).st, 404);
  assert.equal((await guest.call('/api/appearance', { reset: true })).st, 401);
  await S.api('/api/login', { user: 'admin', password: PW });
  const { T, password } = await teacher(S);
  assert.equal((await T.call('/api/appearance', defaults)).st, 403);
  await T.call('/api/password', { old: password, new: 'Teach-only-1' });
  assert.equal((await T.call('/api/appearance', { ...defaults, logo: 'upload' })).st, 403);
  assert.equal((await T.call('/api/appearance', { reset: true })).st, 403);
  assert.deepEqual((await T.call('/api/appearance')).j, defaults);
  await S.stop();
});

test('外觀：檢查圖片與欄位，重開及還原備份後保留', async () => {
  let S = await startServer();
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=', 'base64');
  const data = { layout: 'wall', color: 'green', board: 'kraft', name: '<b>示範系統</b>' };
  for (const invalid of [
    { color: 'url(example)' }, { layout: 'unknown' }, { board: 'red;}' },
    { logo: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') },
    { background: Buffer.from('不是圖片').toString('base64') },
    { logo: image.subarray(0, 32).toString('base64') },
  ]) await assert.rejects(S.api('/api/appearance', { ...data, ...invalid }), { status: 400 });
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64');
  await assert.rejects(S.api('/api/appearance', { ...data, logo: oversized }), { status: 413 });
  await assert.rejects(S.api('/api/appearance', { ...data, logo: oversized, background: oversized }), { status: 413 });
  const saved = await S.api('/api/appearance', { ...data, logo: image.toString('base64'), background: image.toString('base64') });
  assert.deepEqual(Object.keys(saved).sort(), ['background', 'board', 'color', 'layout', 'logo', 'name']);
  assert.equal(saved.name, data.name);
  const checkImages = async () => {
    for (const url of [saved.logo, saved.background]) {
      const r = await S.raw(url);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'image/png');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), image);
    }
  };
  await checkImages();
  await S.stop();
  S = await startServer({ dir: S.dir, port: S.port });
  assert.deepEqual(await S.api('/api/appearance'), saved);
  await S.api('/api/backup/run', {});
  const backup = (await S.api('/api/backup')).list[0].name;
  await S.api('/api/appearance', { ...data, logo: null });
  assert.equal((await S.raw(saved.logo)).status, 404);
  assert.equal((await S.raw(saved.background)).status, 200);
  await S.api('/api/appearance', { reset: true });
  assert.equal((await S.api('/api/appearance')).layout, 'split');
  assert.equal((await S.raw(saved.background)).status, 404);
  await S.api('/api/backup/restore', { name: backup });
  await S.stop();
  S = await startServer({ dir: S.dir, port: S.port });
  assert.deepEqual(await S.api('/api/appearance'), saved);
  await checkImages();
  assert.ok(!audits(S).includes(image.toString('base64')));
  await S.stop();
});

test('外觀：登入頁的裝飾不連外、不放真實資料，登入欄位和署名都在', async () => {
  const S = await startServer(); await S.sync('real-pc-77', { name: 'REALPC77' }); const html = await (await fetch(S.base + '/')).text(), login = html.slice(html.indexOf('<div id="login"'), html.indexOf('<div class="layout">'));
  for (const id of ['loginForm', 'lgIn', 'lgUser', 'pw', 'lgCodeBox', 'lgCode', 'lgHint', 'lgNew', 'lgN1', 'lgN2', 'loginErr', 'lgGo']) assert.equal(login.split(`id="${id}"`).length, 2, id);
  assert.match(login, /Matt@IT診療室/); assert.doesNotMatch(login, /https?:|<script|<image|REALPC77/); assert.doesNotMatch(html, /url\(["']?(https?:)?\/\//); for (const l of ['split', 'center', 'wall', 'school']) assert.ok(html.includes(`<option value="${l}">`));
  // 舊設定或被改壞的設定：用回原本的樣子，不能卡住登入
  await S.stop(); const f = path.join(S.dir, 'data/config.json'), c = JSON.parse(fs.readFileSync(f, 'utf8')); c.appearance = { layout: 'x', color: '}body{', name: 5, logo: '壞掉', background: '' }; fs.writeFileSync(f, JSON.stringify(c));
  const N = await startServer({ dir: S.dir, port: S.port }), a = await N.api('/api/appearance'); assert.equal(a.layout, 'split'); assert.equal(a.color, 'purple'); assert.equal(a.board, 'white'); assert.equal(a.name, 'PCWatch 電腦管理系統'); assert.equal((await N.raw('/api/appearance/logo')).status, 404); assert.equal((await N.api('/api/me')).u, 'admin'); await N.stop();
});

test('外觀：終端機的程式真的能跑、不碰網路和帳號，動畫檔由自己的伺服器提供', async () => {
  const { run, programs } = await import(pathToFileURL(path.join(ROOT, 'server/public/login-term.js')).href); assert.ok(programs.length >= 5);
  for (const p of programs) { const out = run(p); assert.ok(out.length >= 3 && out.length < 60, p.src); assert.doesNotMatch(p.src, /fetch|document|window|cookie|localStorage|import|api/); assert.ok(p.src.split('\n').length <= 9, '最多 9 行，不然會超出畫面'); }
  assert.ok(programs.some((p) => run(p).includes('29 31 37 41 43 47'))); assert.ok(programs.some((p) => run(p).at(-1) === '1 2 3 4 5'));
  const S = await startServer({ login: false }); for (const f of ['/login-term.js', '/three.js']) { const r = await fetch(S.base + f); assert.equal(r.status, 200, f); assert.match(r.headers.get('content-type'), /javascript/); assert.ok((await r.text()).length > 1000); }
  await S.api('/api/login', { user: 'admin', password: PW }); assert.equal((await S.api('/api/appearance', { layout: 'school', color: 'gray', name: '測試' })).layout, 'school'); await S.stop();
});

// ---------- 0.9.40：外部審查找到的問題，每一項都留一個測試 ----------
test('學生端回報的內容：識別碼不對就拒收，數字和文字都先過濾，網頁只准執行自己的程式', async () => {
  const S = await startServer(), T = '"><u>x</u>';
  for (const id of ['x" a="1', '<b>', '__proto__', '', 5, { a: 1 }, 'a'.repeat(65)]) { const r = await S.raw('/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': S.key }, body: JSON.stringify({ id, name: 'N' }) }); assert.equal(r.status, 400, String(id)); }
  await S.raw('/api/agent/sync', { method: 'POST', headers: { 'X-Agent-Key': S.key }, body: 'null' });
  await S.sync('f1', { stat: { cpu: T, memTotal: T, cSize: '12.5', uptimeH: [1], user: { a: 1 } }, procs: [{ n: 'a.exe', p: T, m: T }, null, 5], conns: [{ proc: 'a', remote: 'b', pid: T }], inv: { os: { a: 1 }, cores: T, ramGB: 16, disks: { id: 'C:', size: T, free: 3 }, software: 'x', nics: [null, { ip: '1.2.3.4', prefix: T }], sec: { av: [{ name: 'A', enabled: 1 }] } } });
  const m = (await S.api('/api/state')).machines.find((x) => x.id === 'f1'); assert.ok(m); assert.ok(!JSON.stringify([m.cpu, m.mem]).includes('<'));
  const d = await S.api('/api/machine?id=f1'), inv = d.inv || d.machine.inv; assert.equal(inv.cores, null); assert.equal(inv.ramGB, 16); assert.equal(inv.os, ''); assert.deepEqual(inv.disks, [{ id: 'C:', size: null, free: 3 }]); assert.equal(inv.nics[0].prefix, null); assert.equal(inv.sec.av[0].enabled, true);
  for (const u of ['/', '/remote.html']) { const r = await S.raw(u); if (r.status !== 200) continue; const c = r.headers.get('content-security-policy'), h = await r.text(); assert.match(c, /object-src 'none'/); assert.doesNotMatch(c, /script-src[^;]*unsafe/); const js = [...h.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].filter((x) => x[1].trim()); assert.ok(js.length); for (const x of js) assert.ok(c.includes(createHash('sha256').update(x[1]).digest('base64')), u); assert.doesNotMatch(h.replace(/<script[\s\S]*?<\/script>/g, ''), /<[^>]+\son\w+=/); }
  await S.stop();
  // 升級前就存著的壞資料（直接寫檔，因為 Windows 結束程式時不會先存檔）
  const state = { machines: { 'bad"id': { id: 'bad"id', name: 'X' }, f1: { id: 'f1', name: 'F1', inv: { cores: T, ramGB: 8 } } } };
  const N = await startServer({ dir: S.dir, port: S.port, state }), l = (await N.api('/api/state')).machines; assert.deepEqual(l.map((x) => x.id), ['f1']); const o = await N.api('/api/machine?id=f1'), oi = o.inv || o.machine.inv; assert.equal(oi.cores, null); assert.equal(oi.ramGB, 8); await N.stop();
});

test('上傳時寫不進硬碟：只有這一筆失敗，伺服器照常運作', async () => {
  const S = await startServer(), up = async (u, body = 'echo') => (await S.raw(u, { method: 'POST', headers: { cookie: S.cookie }, body })).status;
  assert.equal(await up('/api/package?name=a&fname=a.bat', ''), 400); assert.equal(await up('/api/package?name=a&fname=a.bat'), 200);
  for (const d of ['packages', 'class']) fs.rmSync(path.join(S.dir, 'data', d), { recursive: true });
  assert.equal(await up('/api/package?name=a&fname=a.bat'), 500); assert.equal(await up('/api/class/upload?rel=a.txt'), 500);
  const V = path.join(S.dir, 'data/vnc'); fs.mkdirSync(V, { recursive: true }); fs.writeFileSync(path.join(V, 'UltraVNC_setup.exe'), 'old'); assert.equal(await up('/api/setup/vnc-upload?name=a.exe', ''), 400); assert.equal(fs.readFileSync(path.join(V, 'UltraVNC_setup.exe'), 'utf8'), 'old', '上傳失敗時舊的還在');
  assert.equal(await up('/api/setup/vnc-upload?name=a.exe', 'new'), 200); assert.equal(fs.readFileSync(path.join(V, 'UltraVNC_setup.exe'), 'utf8'), 'new');
  await sleep(300); assert.equal((await S.raw('/api/health')).status, 200); assert.equal(S.proc.exitCode, null); await S.stop();
});

test('登入結束就切斷遠端控制；別的登入不受影響；老師收回教室後看不到舊紀錄', async (t) => {
  const vs = net.createServer((s) => { s.on('data', (d) => s.write(d)); s.on('error', () => {}); });
  if (!await new Promise((r) => { vs.once('error', () => r(false)); vs.listen(5900, '127.0.0.1', () => r(true)); })) return t.skip('5900 埠被占用');
  const S = await startServer(); await S.sync('v1');
  const login = async (user, password) => (await S.raw('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user, password }) })).headers.get('set-cookie').split(';')[0];
  const vnc = (cookie) => new Promise((ok, no) => http.get(S.base + '/api/vnc?id=v1', { headers: { cookie, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' } }).on('upgrade', (r, s) => { s.on('error', () => {}); s.on('data', () => {}); s.on('close', () => { s.gone = true; }); ok(s); }).on('response', (r) => no(new Error('狀態 ' + r.statusCode))).on('error', no));
  const a = await login('admin', PW), b = await login('admin', PW), wa = await vnc(a), wb = await vnc(b); await sleep(300); assert.ok(!wa.gone && !wb.gone);
  await S.raw('/api/logout', { headers: { cookie: a } }); await sleep(400); assert.ok(wa.gone, '登出的那個要斷'); assert.ok(!wb.gone, '另一個登入不受影響'); wb.destroy(); vs.close();
  await S.sync('r1'); await S.sync('r2'); for (const id of ['r1', 'r2']) await S.api('/api/meta', { id, group: id === 'r1' ? '甲班' : '乙班' });
  const { password } = await S.api('/api/accounts/save', { u: 'wang', name: 'W', role: 'teacher', groups: ['甲班', '乙班'], isNew: true }), H = { cookie: await login('wang', password), 'Content-Type': 'application/json' }, P = (u, x) => S.raw(u, { method: 'POST', headers: H, body: JSON.stringify(x) });
  await P('/api/password', { old: password, new: 'Teach-only-1' }); await P('/api/class/send', { ids: ['r1'], kind: 'open', target: 'https://example.com' }); await P('/api/class/send', { ids: ['r1', 'r2'], kind: 'open', target: 'https://example.com' });
  const jobs = async () => (await (await S.raw('/api/class', { headers: H })).json()).jobs.map((j) => j.targets.map((x) => x.id)); assert.deepEqual(await jobs(), [['r1', 'r2'], ['r1']]);
  await S.api('/api/accounts/save', { u: 'wang', name: 'W', role: 'teacher', groups: ['乙班'] }); assert.deepEqual(await jobs(), [['r2']]); await S.stop();
});

test('更新換檔到一半中斷：看守放回上一版，做到一半再中斷也能接著做', async () => {
  const { interrupted, repair } = require(path.join(ROOT, 'server/watch.js')), now = Date.now(), j = { pid: 9, at: now - 60000 };
  assert.equal(interrupted(null, now, 0, () => true), false); assert.equal(interrupted(j, now, now - 9e6, () => true), false, '更新程式還在跑，不能插手'); assert.equal(interrupted(j, now, now - 9e6, () => false), true); assert.equal(interrupted(j, now, now - 5000, () => true), true, '電腦重開過'); assert.equal(interrupted({ pid: 9, at: now - 4e6 }, now, 0, () => true), true);
  const d = path.join(tmp('jr'), 'server'); copyServer(d); const D = path.join(d, 'data'), bk = path.join(D, 'backup-prev'); fs.mkdirSync(D, { recursive: true }); copyServer(bk); fs.writeFileSync(path.join(bk, '.ver'), VER); fs.writeFileSync(path.join(D, 'keep.json'), '1');
  const jf = path.join(D, 'update-journal.json'), mess = () => { fs.writeFileSync(path.join(d, 'server.js'), 'new'); fs.writeFileSync(path.join(d, 'rollout.js'), ''); fs.rmSync(path.join(d, 'public/index.html'), { force: true }); fs.writeFileSync(path.join(d, 'agent-dist/version.txt'), '9.9.9\n'); fs.writeFileSync(jf, JSON.stringify({ from: VER, to: '9.9.9', pid: 999999, at: Date.now() })); fs.writeFileSync(path.join(D, 'update.lock'), 'x'); };
  const same = (...f) => f.every((n) => fs.readFileSync(path.join(d, n)).equals(fs.readFileSync(path.join(ROOT, 'server', n)))), ALL = ['server.js', 'rollout.js', 'public/index.html', 'agent-dist/version.txt'];
  mess(); assert.equal(repair(d, Date.now(), 0, () => true), false); assert.ok(!same('server.js'), '更新還在跑時不動');
  // 資料夾擋住其中一個檔：放到一半失敗，記號要留著
  fs.mkdirSync(path.join(d, 'public/index.html')); assert.throws(() => repair(d)); assert.ok(fs.existsSync(jf)); fs.rmSync(path.join(d, 'public/index.html'), { recursive: true });
  assert.equal(repair(d), true); assert.ok(same(...ALL)); assert.ok(!fs.existsSync(jf)); assert.ok(!fs.existsSync(path.join(D, 'update.lock'))); assert.equal(fs.readFileSync(path.join(D, 'keep.json'), 'utf8'), '1'); assert.match(JSON.parse(fs.readFileSync(path.join(D, 'update-progress.json'), 'utf8')).msg, /已自動放回/); assert.equal(repair(d), false);
  const S = await startServer({ dir: d }); await S.stop();
});

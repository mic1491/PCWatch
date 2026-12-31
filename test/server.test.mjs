import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'; import { createRequire } from 'node:module'; import { spawnSync } from 'node:child_process';
import { startServer, sleep, tmp, copyServer, ROOT } from './lib.mjs';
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

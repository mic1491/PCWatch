'use strict';
// 產生 QR 碼（位元組模式、容錯 M、版本 1～10），給手機驗證碼用。在本機產生，不送到外面
const V = { 1: [10, 1, 16], 2: [16, 1, 28], 3: [26, 1, 44], 4: [18, 2, 32], 5: [24, 2, 43], 6: [16, 4, 27], 7: [18, 4, 31], 8: [22, 2, 38, 2, 39], 9: [22, 3, 36, 2, 37], 10: [26, 4, 43, 1, 44] };   // 每塊校正碼數、塊數、每塊資料數（、第二組）
const ALIGN = { 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function ecc(data, n) {
  let g = [1];
  for (let i = 0; i < n; i++) { const t = new Array(g.length + 1).fill(0); g.forEach((c, j) => { t[j] ^= c; t[j + 1] ^= mul(c, EXP[i]); }); g = t; }
  const r = [...data, ...new Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = r[i]; if (f) for (let j = 1; j < g.length; j++) r[i + j] ^= mul(g[j], f); }
  return r.slice(data.length);
}
const bch = (v, poly, bits) => { let r = v << bits; for (let i = 31 - Math.clz32(r); i >= bits; i--) if (r >> i & 1) r ^= poly << (i - bits); return v << bits | r; };
const MASK = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2, (r, c) => r * c % 2 + r * c % 3, (r, c) => (r * c % 2 + r * c % 3) % 2, (r, c) => ((r + c) % 2 + r * c % 3) % 2];

function matrix(text) {
  const bytes = [...Buffer.from(text, 'utf8')];
  let ver = 0, cap = 0;
  for (const k of Object.keys(V)) { const [, a, b, c = 0, d = 0] = V[k]; cap = a * b + c * d; if (bytes.length + (k > 9 ? 3 : 2) <= cap) { ver = +k; break; } }
  if (!ver) throw new Error('內容太長，做不成 QR 碼');
  const bits = [], put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push(v >> i & 1); };
  put(4, 4); put(bytes.length, ver > 9 ? 16 : 8); for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  const cw = []; for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; cw.length < cap; i++) cw.push(i % 2 ? 0x11 : 0xec);
  const [en, a, b, c = 0, d = 0] = V[ver], blocks = []; let o = 0;
  for (let i = 0; i < a + c; i++) { const n = i < a ? b : d; blocks.push(cw.slice(o, o + n)); o += n; }
  const ec = blocks.map((x) => ecc(x, en)), out = [];
  for (let i = 0; i < Math.max(b, d); i++) for (const x of blocks) if (i < x.length) out.push(x[i]);
  for (let i = 0; i < en; i++) for (const x of ec) out.push(x[i]);

  const N = ver * 4 + 17, m = Array.from({ length: N }, () => new Array(N).fill(0)), fix = Array.from({ length: N }, () => new Array(N).fill(false));
  const set = (r, k, v) => { if (r >= 0 && k >= 0 && r < N && k < N) { m[r][k] = v ? 1 : 0; fix[r][k] = true; } };
  for (const [r, k] of [[3, 3], [3, N - 4], [N - 4, 3]]) for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) { const q = Math.max(Math.abs(i), Math.abs(j)); set(r + i, k + j, q !== 2 && q !== 4); }
  const al = ALIGN[ver] || [];
  for (const r of al) for (const k of al) { if (fix[r][k]) continue; for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) set(r + i, k + j, Math.max(Math.abs(i), Math.abs(j)) !== 1); }
  for (let i = 8; i < N - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const format = (mask) => {
    const f = bch(mask, 0x537, 10) ^ 0x5412, g = (i) => f >> i & 1;   // 容錯 M 的代碼是 00
    for (let i = 0; i <= 5; i++) set(i, 8, g(i)); set(7, 8, g(6)); set(8, 8, g(7)); set(8, 7, g(8)); for (let i = 9; i < 15; i++) set(8, 14 - i, g(i));
    for (let i = 0; i < 8; i++) set(8, N - 1 - i, g(i)); for (let i = 8; i < 15; i++) set(N - 15 + i, 8, g(i)); set(N - 8, 8, 1);
  };
  format(0);
  if (ver >= 7) { const v = bch(ver, 0x1f25, 12); for (let i = 0; i < 18; i++) { const x = v >> i & 1, p = N - 11 + i % 3, q = Math.floor(i / 3); set(q, p, x); set(p, q, x); } }
  let n = 0;
  for (let k = N - 1, up = true; k > 0; k -= 2, up = !up) { if (k === 6) k--; for (let i = 0; i < N; i++) { const r = up ? N - 1 - i : i; for (const x of [k, k - 1]) if (!fix[r][x]) { m[r][x] = n < out.length * 8 ? out[n >> 3] >> (7 - (n & 7)) & 1 : 0; n++; } } }
  const flip = (k) => { for (let r = 0; r < N; r++) for (let x = 0; x < N; x++) if (!fix[r][x] && !MASK[k](r, x)) m[r][x] ^= 1; };
  const score = () => {
    let s = 0, dark = 0;
    for (const get of [(i, j) => m[i][j], (i, j) => m[j][i]]) for (let i = 0; i < N; i++) {
      let run = 1, line = ''; for (let j = 0; j < N; j++) { line += get(i, j); if (j) { if (get(i, j) === get(i, j - 1)) { run++; if (run === 5) s += 3; else if (run > 5) s++; } else run = 1; } }
      for (const p of ['10111010000', '00001011101']) for (let q = line.indexOf(p); q >= 0; q = line.indexOf(p, q + 1)) s += 40;
    }
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { dark += m[i][j]; if (i && j && m[i][j] === m[i - 1][j] && m[i][j] === m[i][j - 1] && m[i][j] === m[i - 1][j - 1]) s += 3; }
    return s + Math.floor(Math.abs(dark * 20 - N * N * 10) / (N * N)) * 10;
  };
  let best = 0, low = Infinity; for (let k = 0; k < 8; k++) { flip(k); format(k); const s = score(); if (s < low) { low = s; best = k; } flip(k); }
  flip(best); format(best);
  return m;
}
function svg(text) {
  const m = matrix(text), N = m.length + 8; let d = '';
  m.forEach((r, i) => r.forEach((v, j) => { if (v) d += `M${j + 4} ${i + 4}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${N} ${N}" shape-rendering="crispEdges" role="img" aria-label="QR 碼"><rect width="${N}" height="${N}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
module.exports = { matrix, svg };

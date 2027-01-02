// 登入畫面的終端機。打出來的程式就是真的拿去執行的那一份，結果也是當場在這個瀏覽器算出來的。
// 有 WebGL 用 three.js（字從鍵盤飛進螢幕）；沒有、太慢或載入失敗時改用一般文字，內容相同。
// 不用登入就看得到，所以這裡不可以放、也不可以讀取任何真實的電腦或帳號資料。
const PROGRAMS = [
  (print) => {
    // 找出 50 以內的質數
    const found = []
    for (let n = 2; n <= 50; n++) {
      if (found.every(p => n % p)) found.push(n)
    }
    print('共', found.length, '個')
    print(found.slice(0, 9).join(' '))
    print(found.slice(9).join(' '))
  },
  (print) => {
    // 氣泡排序：每換一次就印一次
    const a = [5, 2, 4, 1, 3]
    for (let i = a.length; i > 1; i--)
      for (let j = 1; j < i; j++)
        if (a[j - 1] > a[j]) {
          [a[j - 1], a[j]] = [a[j], a[j - 1]]
          print(a.join(' '))
        }
  },
  (print) => {
    // 費氏數列：前兩個加起來
    let x = 0, y = 1
    for (let i = 1; i <= 12; i++) {
      print('第', i, '個 =', y)
      const next = x + y
      x = y
      y = next
    }
  },
  (print) => {
    // 電腦自己猜數字：二分搜尋
    const goal = 1 + Math.floor(Math.random() * 100)
    let low = 1, high = 100, mid
    do {
      mid = (low + high) >> 1
      print('猜', mid)
      mid < goal ? low = mid + 1 : high = mid - 1
    } while (mid !== goal)
    print('猜到了！')
  },
  (print) => {
    // 十進位換成二進位
    for (let n = 15; n > 0; n--) {
      const bin = n.toString(2).padStart(4, '0')
      print(n, '=', bin)
    }
  },
  (print) => {
    // 畢氏定理：找出整數的直角三角形
    for (let a = 1; a < 30; a++)
      for (let b = a; b < 30; b++) {
        const c = Math.sqrt(a * a + b * b)
        if (c < 30 && c % 1 === 0) print(a, b, c)
      }
  },
].map((fn) => ({ fn, src: fn.toString().split('\n').slice(1, -1).map((l) => l.replace(/^ {4}/, '')).join('\n') }));   // 畫面上的字就是這個函式自己的原始碼
export function run(p) {
  const out = [];
  p.fn((...a) => { if (out.length < 60) out.push(a.join(' ')); });
  return out;
}
export const programs = PROGRAMS;

const COLOR = { k: '#a55535', c: '#6b8478', s: '#7a6a1f', n: '#2b6c8a', t: '#234c46' };
function tint(line) {   // 每個字的顏色
  const kinds = new Array(line.length).fill('t');
  const mark = (re, k) => { for (const m of line.matchAll(re)) kinds.fill(k, m.index, m.index + m[0].length); };
  mark(/\b\d+\b/g, 'n'); mark(/\b(const|let|for|if|do|while|new)\b/g, 'k'); mark(/'[^']*'/g, 's'); mark(/\/\/.*/g, 'c');
  return kinds;
}
const wide = (ch) => (ch.charCodeAt(0) > 0x2e7f ? 2 : 1);   // 中文佔兩格

// ---------- 一般文字版 ----------
function flat(code, log) {
  const html = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  let lines = [], at = null;
  const draw = () => {
    code.innerHTML = lines.map((l, r) => {
      let h = '', last = ''; for (const c of l) { if (c.k !== last) { h += (last ? '</i>' : '') + `<i style="color:${COLOR[c.k]}">`; last = c.k; } h += html(c.ch); }
      return h + (last ? '</i>' : '') + (at && at.pre === code && at.row === r ? '<span class="cur"></span>' : '');
    }).join('\n');
  };
  return {
    put(pre, ch, col, row, k) { if (pre !== code) return; for (let i = 0; i <= row; i++) lines[i] ||= []; const l = lines[row]; l.w ||= 0; while (l.w < col) { l.push({ ch: ' ', k: 't' }); l.w++; } l.push({ ch, k }); l.w += wide(ch); },
    cursor(pre, col, row) { at = { pre, col, row }; if (pre === code) lines[row] ||= []; draw(); },
    out(l) { log.textContent = l.join('\n'); }, clear() { lines = []; log.textContent = ''; draw(); }, frame() {}, stop() { code.textContent = log.textContent = ''; },
  };
}

// ---------- three.js 版 ----------
async function solid(term, code, log) {
  const T = await import('./three.js');
  const canvas = document.createElement('canvas'); canvas.className = 'term-3d';
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!gl) throw new Error('no webgl');
  const R = new T.WebGLRenderer({ canvas, context: gl, alpha: true, antialias: true });
  const scene = new T.Scene(), stage = new T.Group(), cam = new T.PerspectiveCamera(36, 1, 10, 6000); scene.add(stage);
  // 字的圖集：用到才畫
  const CELL = 64, SIDE = 16, sheet = document.createElement('canvas'); sheet.width = sheet.height = CELL * SIDE;
  const g = sheet.getContext('2d'); g.font = '600 44px ui-monospace,Consolas,"DejaVu Sans Mono","Microsoft JhengHei",monospace'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#fff';
  const tex = new T.CanvasTexture(sheet); tex.minFilter = T.LinearFilter; tex.generateMipmaps = false; tex.flipY = false;
  const slot = new Map(), glyph = (ch) => { if (!slot.has(ch)) { const i = slot.size % (SIDE * SIDE); slot.set(ch, i); g.fillText(ch, (i % SIDE + .5) * CELL, (Math.floor(i / SIDE) + .53) * CELL); tex.needsUpdate = true; } return slot.get(ch); };
  const MAX = 1400, geo = new T.InstancedBufferGeometry(), quad = new T.PlaneGeometry(1, 1); geo.index = quad.index; geo.setAttribute('position', quad.getAttribute('position')); geo.setAttribute('uv', quad.getAttribute('uv')); geo.instanceCount = 0;
  const attr = (n, name) => { const a = new T.InstancedBufferAttribute(new Float32Array(MAX * n), n); a.setUsage(T.DynamicDrawUsage); geo.setAttribute(name, a); return a; };
  const aPos = attr(3, 'aPos'), aLife = attr(3, 'aLife'), aTint = attr(3, 'aTint'), aCell = attr(1, 'aCell');   // 位置與大小；出生、離開、亂數
  const mat = new T.ShaderMaterial({ transparent: true, depthTest: false, depthWrite: false, side: T.DoubleSide, uniforms: { map: { value: tex }, time: { value: 0 }, dim: { value: 1 } },
    vertexShader: `attribute vec3 aPos,aLife,aTint;attribute float aCell;uniform float time;varying vec2 vUv;varying vec3 vTint;varying float vA;
      void main(){float r=aLife.z,a=clamp((time-aLife.x)/.5,0.,1.),e=1.-pow(1.-a,3.),d=aLife.y>0.?clamp((time-aLife.y)/.7,0.,1.):0.;
      float t=(1.-e)*(2.+r*3.)-d*r*2.;vec2 q=position.xy*aPos.z*(1.+.5*(1.-e));q=vec2(q.x*cos(t),q.y);
      vec3 p=vec3(aPos.xy+q,position.x*aPos.z*sin(t));
      p+=(1.-e)*vec3((r-.5)*160.,-150.-90.*r,330.);p.z+=sin(e*3.1416)*26.;p+=d*d*vec3((r-.5)*120.,60.+120.*r,-420.);
      vUv=(vec2(mod(aCell,16.),floor(aCell/16.))+vec2(uv.x,1.-uv.y))/16.;vTint=aTint;vA=smoothstep(0.,.35,a)*(1.-d);gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);}`,
    fragmentShader: `uniform sampler2D map;uniform float dim;varying vec2 vUv;varying vec3 vTint;varying float vA;void main(){float a=texture2D(map,vUv).a*vA*dim;if(a<.01)discard;gl_FragColor=vec4(vTint,a);}` });
  const text = new T.Mesh(geo, mat); text.frustumCulled = false; stage.add(text);
  const curMat = new T.MeshBasicMaterial({ color: COLOR.t, transparent: true, depthTest: false }), cur = new T.Mesh(new T.PlaneGeometry(1, 1), curMat); cur.visible = false; stage.add(cur);
  const tints = Object.fromEntries(Object.entries(COLOR).map(([k, v]) => { const n = parseInt(v.slice(1), 16); return [k, [(n >> 16) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]]; }));
  let W = 0, H = 0, now = 0, items = [], want = null, tiltX = 0, tiltY = 0, mx = 0, my = 0; const box = new Map();
  // 位置和字級跟著同一個 <pre> 的 CSS 走，所以手機、桌機的排版只寫一份
  function measure() {
    const r = term.getBoundingClientRect(); W = r.width; H = r.height; if (!W || !H) return;
    for (const pre of [code, log]) { const c = getComputedStyle(pre), b = pre.getBoundingClientRect(), fs = parseFloat(c.fontSize); box.set(pre, { x: b.left - r.left + parseFloat(c.paddingLeft), y: b.top - r.top + parseFloat(c.paddingTop), fs, cw: fs * .602, lh: parseFloat(c.lineHeight) || fs * 1.6, on: c.display !== 'none' }); }
    mat.uniforms.dim.value = parseFloat(getComputedStyle(term).getPropertyValue('--term-dim')) || 1; curMat.opacity = mat.uniforms.dim.value;
    R.setPixelRatio(Math.min(devicePixelRatio || 1, 2)); R.setSize(W, H, false); cam.aspect = W / H; cam.position.z = H / 2 / Math.tan(Math.PI / 10); cam.updateProjectionMatrix();
  }
  const place = (pre, col, row, w) => { const b = box.get(pre); return [b.x + (col + w / 2) * b.cw - W / 2, H / 2 - b.y - (row + .5) * b.lh, b.fs]; };
  function upload() {
    items = items.filter((i) => !i.die || now - i.die < .8).slice(-MAX); geo.instanceCount = items.length;
    items.forEach((i, n) => { const [x, y, fs] = place(i.pre, i.col, i.row, wide(i.ch)); aPos.setXYZ(n, x, y, box.get(i.pre).on ? fs * CELL / 44 : 0); aLife.setXYZ(n, i.born, i.die, i.r); aTint.setXYZ(n, ...tints[i.k]); aCell.setX(n, i.g); });
    for (const a of [aPos, aLife, aTint, aCell]) a.needsUpdate = true;
  }
  const move = (e) => { const r = term.getBoundingClientRect(); mx = Math.max(-1, Math.min(1, (e.clientX - r.left) / r.width * 2 - 1)); my = Math.max(-1, Math.min(1, (e.clientY - r.top) / r.height * 2 - 1)); };
  addEventListener('pointermove', move); const watch = new ResizeObserver(() => { measure(); if (W && H) upload(); }); watch.observe(term);
  term.append(canvas); term.classList.add('is3d'); measure();
  let shown = [];
  return {
    put(pre, ch, col, row, k, late = 0) { items.push({ pre, ch, col, row, k, born: now + late, die: 0, r: Math.random(), g: glyph(ch) }); },
    cursor(pre, col, row) { want = [pre, col, row]; upload(); },
    out(l) {
      // 滿了要往上捲：舊的行直接移到新位置，新的行才飛進來
      const same = (n) => l.every((s, i) => i + n >= shown.length || shown[i + n] === s); let n = 0; while (n < shown.length && !same(n)) n++;
      items = items.filter((i) => { if (i.pre !== log || i.die) return true; i.row -= n; return i.row >= 0; });
      l.forEach((s, row) => { if (row + n < shown.length) return; let col = 0; for (const ch of s) { if (ch !== ' ') this.put(log, ch, col, row, 'n', col * .012); col += wide(ch); } }); shown = [...l]; upload();
    },
    clear() { for (const i of items) i.die ||= now + Math.random() * .25; shown = []; upload(); },
    frame(t) {
      now = t; mat.uniforms.time.value = t;
      if (want && box.has(want[0])) { const b = box.get(want[0]), [x, y, fs] = place(want[0], want[1], want[2], 1); cur.visible = b.on && t % 1 < .62; cur.position.x += (x - cur.position.x) * .5; cur.position.y += (y - cur.position.y) * .5; cur.scale.set(fs * .55, fs * 1.08, 1); }
      tiltY += (mx * .07 + Math.sin(t * .5) * .018 - tiltY) * .06; tiltX += (my * .045 + Math.cos(t * .4) * .012 - tiltX) * .06; stage.rotation.set(tiltX, tiltY, 0);
      R.render(scene, cam);
    },
    stop() { removeEventListener('pointermove', move); watch.disconnect(); canvas.remove(); term.classList.remove('is3d'); geo.dispose(); mat.dispose(); tex.dispose(); cur.geometry.dispose(); curMat.dispose(); R.dispose(); R.forceContextLoss(); },
  };
}

// ---------- 打字、執行、印結果 ----------
export function mount(term, { still = false, done = () => {} } = {}) {
  const code = term.querySelector('.term-code'), log = term.querySelector('.term-log'), state = term.querySelector('.term-state');
  const outRows = () => Math.max(1, parseInt(getComputedStyle(term).getPropertyValue('--term-out')) || 3);
  const say = (s) => { state.textContent = s; };
  let view = flat(code, log), dead = false, raf = 0, timer = 0, n = Math.floor(Math.random() * PROGRAMS.length), job;
  function begin() {
    const prog = PROGRAMS[n++ % PROGRAMS.length], src = prog.src, keys = []; let at = .35;
    src.split('\n').forEach((line, row) => { const kinds = tint(line); let col = 0; [...line].forEach((ch, i) => { if (ch !== ' ') { at += .026 + Math.random() * .034; keys.push({ at, ch, col, row, k: kinds[i] }); } col += wide(ch); }); at += .16; keys.push({ at, col: 0, row: row + 1 }); });
    keys.pop(); job = { prog, keys, i: 0, t0: null, end: at + .35, out: null, shown: 0, next: 0, bye: 0 }; say('輸入中');
  }
  function step(t) {
    const j = job; if (j.t0 === null) j.t0 = t; const s = t - j.t0; let moved = null;
    while (j.i < j.keys.length && j.keys[j.i].at <= s) { const k = j.keys[j.i++]; if (k.ch) view.put(code, k.ch, k.col, k.row, k.k); moved = k; }
    if (moved) view.cursor(code, moved.col + (moved.ch ? wide(moved.ch) : 0), moved.row);
    if (!j.out && s > j.end) { try { j.out = run(j.prog); } catch (e) { j.out = [String(e.message)]; } say('執行中'); j.next = s + .3; }   // 真的在這裡執行
    if (j.out && j.shown < j.out.length && s > j.next) { j.shown++; view.out(j.out.slice(0, j.shown).slice(-outRows())); j.next = s + .2; if (j.shown === j.out.length) { say('完成'); j.bye = s + 3.2; } }
    if (j.bye && s > j.bye) { view.clear(); begin(); }
  }
  function whole() { const j = job; for (const k of j.keys) if (k.ch) view.put(code, k.ch, k.col, k.row, k.k); const l = j.keys.at(-1); view.cursor(code, l.col + 1, l.row); view.out(run(j.prog).slice(-outRows())); say('完成'); }
  function stop() { if (dead) return; dead = true; cancelAnimationFrame(raf); clearInterval(timer); view.stop(); done(); }
  const seen = () => term.isConnected && term.getClientRects().length > 0;
  const plain = () => { timer = setInterval(() => { if (!seen()) return stop(); step(performance.now() / 1000); }, 60); };
  begin();
  if (still) { whole(); return { stop }; }
  const slow = []; let prev = 0;
  solid(term, code, log).then((v) => {
    if (dead) return v.stop();
    view.stop(); view = v; term.dataset.mode = '3d'; begin();
    const loop = (ms) => {
      if (dead) return; if (!seen()) return stop();
      // 太慢的電腦（沒有顯示卡加速）改用一般文字
      if (prev && slow.length < 40) { slow.push(ms - prev); if (slow.length === 40 && slow.slice(10).sort((a, b) => a - b)[15] > 110) { view.stop(); view = flat(code, log); term.dataset.mode = 'text'; begin(); return plain(); } } prev = ms;
      view.frame(ms / 1000); step(ms / 1000); raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
  }).catch(() => { term.classList.remove('is3d'); term.querySelector('.term-3d')?.remove(); term.dataset.mode = 'text'; if (!dead) plain(); });
  return { stop };
}

'use strict';
/* ════════════════════════════════════════════════════════════════════
   Pixel dust: a picture assembles out of its own pixels, or dissolves
   into them, in a circle spreading from a point.

   The same effect as the Features gallery (gallery() in js/media.js),
   with the same shaders and timing, packaged on its own so other pages
   can use it without touching the gallery. Used by the download popup
   (js/download-guide.js). If you change the look here, change it there too.

     const d = createDust(canvas);       // a fixed, full-screen canvas
     d.warm(img);                        // decode + upload while idle
     await d.run(node, img, { mode: 'in' | 'out', ox, oy, ms, delay });

   node is the element that holds the picture; while the shader draws
   it, node gets .gl (hide the real picture with CSS); on 'in' it is
   removed again once the real picture has taken over.
   Without WebGL 2 the picture is masked and blurred with CSS instead.
   light(): true on a light page, so the dust is painted on, not added as light.
   ════════════════════════════════════════════════════════════════════ */

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const K = Math.log(1 / 3) / Math.log(0.67);           // 67 % of the way in 33 % of the time
const ease = t => 1 - Math.pow(1 - t, K);
const LIFE = 0.55, SWAP = 0.86;
const DENSITY = { in: 420000, out: 560000 };

const PVS = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uTex;
uniform vec2 uView, uCell, uO;
uniform vec4 uPic, uArea, uRing;
uniform int uCols;
uniform float uIn, uDpr;
uniform uint uSeed;
out vec4 vC;
out float vSoft;
uint hsh(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16; return x; }
float rn(inout uint s) { s = hsh(s); return float(s >> 8) * (1.0 / 16777216.0); }
void main() {
  gl_Position = vec4(-9.0, -9.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  vC = vec4(0.0);
  vSoft = 0.0;
  int id = gl_VertexID;
  uint s = (uint(id) * 0x9e3779b9u) ^ uSeed;
  float hx = rn(s); float hy = rn(s); float hk = rn(s); float hu = rn(s); float hs = rn(s);
  float hw = rn(s); float hp = rn(s); float hz = rn(s); float hz2 = rn(s);
  vec2 P = uArea.xy + (vec2(float(id % uCols), float(id / uCols)) + 0.5 + (vec2(hx, hy) - 0.5) * 0.96) * uCell;
  ivec2 ts = textureSize(uTex, 0);
  vec4 tx = texelFetch(uTex, clamp(ivec2((P - uPic.xy) / uPic.zw * vec2(ts)), ivec2(0), ts - 1), 0);
  float lum = dot(tx.rgb, vec3(0.2126, 0.7152, 0.0722));
  if (lum < 0.07 && hk > (uIn > 0.5 ? 0.1 : 0.2)) return;
  vec2 d = P - uO;
  float dist = max(length(d), 1.0);
  vec2 dir = d / dist;
  float u = clamp((dist - uRing.x) / uRing.y, 0.0, 1.0) * 0.88 + hu * 0.12;
  float age = uIn > 0.5 ? (u - uRing.z) / uRing.w : (uRing.z - u) / uRing.w;
  if (age <= 0.0 || age >= 1.0) return;
  float e = 1.0 - (1.0 - age) * (1.0 - age);
  float sp = 70.0 + hs * 260.0;
  float reach = uIn > 0.5 ? -min(dist * 0.92, sp * 1.4) : sp;
  float sw = (hw < 0.5 ? -1.0 : 1.0) * (14.0 + fract(hw * 7.31) * 30.0) * sin(age * 3.14159);
  float ph = hp * 6.28318;
  vec2 q = P + dir * (reach * e) + vec2(-dir.y, dir.x) * sw + vec2(sin(ph + age * 5.0), cos(ph + age * 4.0)) * (6.0 * age);
  if (uIn < 0.5) q.y -= 40.0 * e * e;
  gl_Position = vec4(q.x / uView.x * 2.0 - 1.0, 1.0 - q.y / uView.y * 2.0, 0.0, 1.0);
  float sz = hz < 0.62 ? 1.0 : (hz < 0.92 ? 1.35 + hz2 * 0.5 : 2.0 + hz2 * 0.9);
  sz *= uIn > 0.5 ? 1.0 - age * 0.2 : 1.0 - age * 0.35;
  gl_PointSize = max(1.0, sz * uDpr);
  vSoft = step(1.7, gl_PointSize);
  float a = min(1.0, 0.32 + lum * 1.8) * (uIn > 0.5 ? sin(age * 3.14159) * 0.9 + (1.0 - age) * 0.1 : pow(1.0 - age, 1.15));
  vC = vec4(min(vec3(1.0), tx.rgb * 1.3 + vec3(0.055, 0.07, 0.118)), a);
}`;
const PFS = `#version 300 es
precision mediump float;
in vec4 vC;
in float vSoft;
out vec4 o;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float a = vC.a * mix(1.0, clamp(1.25 - dot(q, q), 0.0, 1.0), vSoft);
  o = vec4(vC.rgb * a, a);
}`;
const SVS = `#version 300 es
precision highp float;
uniform vec2 uView;
uniform vec4 uArea;
out vec2 vP;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vP = uArea.xy + c * uArea.zw;
  gl_Position = vec4(vP.x / uView.x * 2.0 - 1.0, 1.0 - vP.y / uView.y * 2.0, 0.0, 1.0);
}`;
const SFS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uO;
uniform vec4 uPic, uRing;
uniform float uIn, uQ, uA, uDpr, uRad;
in vec2 vP;
out vec4 o;
void main() {
  vec2 rel = vP - uPic.xy;
  vec2 uv = rel / uPic.zw;
  vec2 h = uPic.zw * 0.5;
  vec2 k = abs(rel - h) - (h - uRad);
  float sd = length(max(k, 0.0)) + min(max(k.x, k.y), 0.0) - uRad;
  float a = clamp(0.5 - sd * uDpr, 0.0, 1.0);
  float r = distance(vP, uO), f = uRing.z;
  a *= uIn > 0.5
    ? 1.0 - smoothstep(uRing.x + (f - 0.16) * uRing.y, uRing.x + (f + 0.04) * uRing.y, r)
    : smoothstep(uRing.x + (f - 0.04) * uRing.y, uRing.x + (f + 0.16) * uRing.y, r);
  a *= uA * (1.0 - uQ * 0.65);
  if (a <= 0.002) discard;
  vec3 c;
  float sig = uQ * 16.0;
  if (sig < 0.25) c = texture(uTex, uv).rgb;
  else {
    vec2 tpp = vec2(textureSize(uTex, 0)) / uPic.zw;
    float rad = sig * 2.0;
    float lod = log2(max(1.0, rad * 0.62 * max(tpp.x, tpp.y)));
    c = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      float fi = float(i) + 0.5;
      float th = fi * 2.39996323;
      c += textureLod(uTex, uv + vec2(cos(th), sin(th)) * (sqrt(fi / 8.0) * rad) / uPic.zw, lod).rgb;
    }
    c /= 8.0;
  }
  c *= 1.0 + uQ * 0.7;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = clamp(mix(vec3(l), c, 1.0 + uQ * 0.6), 0.0, 1.0);
  o = vec4(c * a, a);
}`;
const PN = ['uTex', 'uView', 'uCell', 'uO', 'uPic', 'uArea', 'uRing', 'uCols', 'uIn', 'uDpr', 'uSeed'];
const SN = ['uTex', 'uView', 'uArea', 'uO', 'uPic', 'uRing', 'uIn', 'uQ', 'uA', 'uDpr', 'uRad'];

export function createDust(canvas, { radius = 10, light = () => false } = {}) {
  const dpr = () => devicePixelRatio || 1;
  let gl = null, eng = null, tried = false;
  const tex = new Map();                    // img -> texture
  const systems = new Set();
  let raf = 0, last = 0, gaps = [], quality = 1;

  function makeGpu() {
    try { gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false }); } catch { /* none */ }
    if (!gl) return null;
    const program = (vs, fs, names) => {
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return null;
      const u = {};
      for (const n of names) u[n] = gl.getUniformLocation(p, n);
      gl.useProgram(p);
      gl.uniform1i(u.uTex, 0);
      return { p, u };
    };
    const e = { pp: program(PVS, PFS, PN), sp: program(SVS, SFS, SN), lost: false };
    if (!e.pp || !e.sp) return null;
    e.vao = gl.createVertexArray();
    gl.bindVertexArray(e.vao);
    gl.enable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    canvas.addEventListener('webglcontextlost', ev => { ev.preventDefault(); e.lost = true; tex.clear(); });
    return e;
  }
  const engine = () => { if (!tried) { tried = true; eng = makeGpu(); } return eng; };

  function texture(src) {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); gl.generateMipmap(gl.TEXTURE_2D); }
    catch { gl.deleteTexture(t); return null; }
    return t;
  }
  // decode off the main thread and put it on the graphics chip, so a click never waits
  const pending = new Map();
  function warm(img) {
    if (!engine() || tex.has(img)) return Promise.resolve();
    if (pending.has(img)) return pending.get(img);
    const p = fetch(img.currentSrc || img.src).then(r => r.blob()).then(b => createImageBitmap(b))
      .then(b => { if (eng && !eng.lost) { const t = texture(b); if (t) tex.set(img, t); } b.close(); })
      .catch(() => {}).finally(() => pending.delete(img));
    pending.set(img, p);
    return p;
  }
  function size() {
    const d = dpr();
    canvas.width = Math.round(innerWidth * d);
    canvas.height = Math.round(innerHeight * d);
  }

  function ring(r, ox, oy) {
    const nx = clamp(ox, r.left, r.right), ny = clamp(oy, r.top, r.bottom);
    const dmin = Math.hypot(ox - nx, oy - ny);
    const dmax = Math.max(...[[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]]
      .map(([x, y]) => Math.hypot(ox - x, oy - y)));
    return { dmin, span: Math.max(1, dmax - dmin) };
  }
  const haze = (mode, f) => mode === 'in' ? clamp(1 - (f + 0.1) / 1.2, 0, 1) : clamp((f + 0.12) / 1.3, 0, 1);
  function css(s, f) {                       // no WebGL: a circular mask at the ring, plus blur and fade
    const R = x => `${(s.dmin + x * s.span).toFixed(1)}px`;
    const at = `circle at ${s.cx.toFixed(1)}px ${s.cy.toFixed(1)}px`;
    const st = s.node.style;
    st.webkitMaskImage = st.maskImage = s.mode === 'in'
      ? `radial-gradient(${at}, #000 ${R(f - 0.16)}, transparent ${R(f + 0.04)})`
      : `radial-gradient(${at}, transparent ${R(f - 0.04)}, #000 ${R(f + 0.16)})`;
    const q = haze(s.mode, f);
    st.filter = q > 0.001 ? `blur(${(q * 16).toFixed(2)}px) brightness(${(1 + q * 0.7).toFixed(3)}) saturate(${(1 + q * 0.6).toFixed(3)})` : '';
    st.opacity = String(1 - q * 0.65);
  }
  function settle(node) {
    const st = node.style;
    st.webkitMaskImage = st.maskImage = st.filter = st.opacity = '';
    node.classList.remove('gl');
  }

  function run(node, img, { mode = 'in', ox, oy, ms = 1250, delay = 0 } = {}) {
    return new Promise(resolve => {
      if (!systems.size) size();
      const r = img.getBoundingClientRect();
      if (ox == null) { ox = r.left + r.width / 2; oy = r.top + r.height / 2; }
      const now = performance.now();
      const s = { node, img, mode, ms, resolve, start: now + delay, ox, oy, ...ring(r, ox, oy),
        cx: ox - node.getBoundingClientRect().left, cy: oy - node.getBoundingClientRect().top,
        front: mode === 'in' ? -1 : -0.06, q: mode === 'in' ? 1 : 0, a: 1 };
      const e = engine(), t = tex.get(img);
      if (e && !e.lost && t) {
        const x0 = Math.max(r.left, 0), y0 = Math.max(r.top, 0);
        const aw = Math.max(1, Math.min(r.right, innerWidth) - x0), ah = Math.max(1, Math.min(r.bottom, innerHeight) - y0);
        const pitch = Math.max(1.1, Math.sqrt(aw * ah / (DENSITY[mode] * quality)));
        const cols = Math.max(1, Math.round(aw / pitch)), rows = Math.max(1, Math.round(ah / pitch));
        Object.assign(s, { gl: true, tex: t, pic: [r.left, r.top, r.width, r.height], area: [x0, y0, aw, ah],
          cell: [aw / cols, ah / rows], cols, count: cols * rows, seed: (Math.random() * 4294967295) >>> 0 });
        node.classList.add('gl');
      } else css(s, s.front);
      systems.add(s);
      if (!raf) { last = 0; raf = requestAnimationFrame(tick); }
    });
  }
  function stop(node) { for (const s of [...systems]) if (s.node === node) { systems.delete(s); settle(node); s.resolve(false); } }

  function draw(list) {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!list.length) return;
    gl.bindVertexArray(eng.vao);
    gl.activeTexture(gl.TEXTURE0);
    const W = innerWidth, H = innerHeight, D = dpr();
    let u = eng.sp.u;
    gl.useProgram(eng.sp.p);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform2f(u.uView, W, H); gl.uniform1f(u.uDpr, D); gl.uniform1f(u.uRad, radius);
    for (const s of list) {
      if (!(s.a > 0)) continue;
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      gl.uniform4f(u.uArea, ...s.area); gl.uniform4f(u.uPic, ...s.pic);
      gl.uniform2f(u.uO, s.ox, s.oy); gl.uniform4f(u.uRing, s.dmin, s.span, s.front, 0);
      gl.uniform1f(u.uIn, s.mode === 'in' ? 1 : 0); gl.uniform1f(u.uQ, s.q); gl.uniform1f(u.uA, s.a);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    u = eng.pp.u;
    gl.useProgram(eng.pp.p);
    // dark ground: the dust's light adds up; light ground: it is laid on like paint, or it would vanish
    if (light()) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); else gl.blendFunc(gl.ONE, gl.ONE);
    gl.uniform2f(u.uView, W, H); gl.uniform1f(u.uDpr, D);
    for (const s of list) {
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      gl.uniform4f(u.uPic, ...s.pic); gl.uniform4f(u.uArea, ...s.area);
      gl.uniform2f(u.uCell, ...s.cell); gl.uniform1i(u.uCols, s.cols);
      gl.uniform2f(u.uO, s.ox, s.oy); gl.uniform4f(u.uRing, s.dmin, s.span, s.front, LIFE);
      gl.uniform1f(u.uIn, s.mode === 'in' ? 1 : 0); gl.uniform1ui(u.uSeed, s.seed);
      gl.drawArrays(gl.POINTS, 0, s.count);
    }
  }
  function tick(now) {
    if (last) gaps.push(now - last);
    last = now;
    const list = [...systems];
    for (const s of list) {
      let t = clamp((now - s.start) / s.ms, 0, 1);
      if (s.gl && s.mode === 'in' && !s.shown && t >= SWAP) { s.shown = true; s.node.classList.remove('gl'); }
      s.front = s.mode === 'in' ? -LIFE + (1.2 + LIFE) * ease(t) : -0.06 + (1.06 + LIFE) * Math.pow(t, 1.12);
      s.t = t;
      if (s.gl) {
        s.q = haze(s.mode, s.front);
        s.a = s.mode === 'in' && s.shown ? clamp(1 - (t - SWAP) / (1 - SWAP), 0, 1) : 1;
      } else css(s, s.front);
    }
    if (eng && !eng.lost) draw(list.filter(s => s.gl));
    for (const s of list) if (s.t >= 1) {
      systems.delete(s);
      if (s.mode === 'in') settle(s.node);
      s.resolve(true);
    }
    if (systems.size) raf = requestAnimationFrame(tick);
    else {
      raf = 0;
      if (eng && !eng.lost) draw([]);
      canvas.width = canvas.height = 1;      // give the memory back while idle
      judge();
    }
  }
  function judge() {                         // missed frames: the next run uses fewer particles
    const d = gaps.slice(3);
    gaps = []; last = 0;
    if (d.length < 8) return;
    const beat = Math.max(6, Math.min(...d));
    const slow = d.filter(x => x > beat * 1.5 + 2).length / d.length;
    if (slow > 0.4) quality = Math.max(0.25, quality * 0.5);
    else if (slow > 0.15) quality = Math.max(0.25, quality * 0.72);
  }

  return { warm, run, stop, settle, engine };
}

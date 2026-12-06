// Fit a garment onto the base body: body landmarks → thin-plate-spline warp per part → WebGL mesh → layered composite
import { cv } from './base.js';

const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], add = (a, b) => [a[0] + b[0], a[1] + b[1]], mul = (a, k) => [a[0] * k, a[1] * k];
const nrm = a => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };

/* ---------- body landmarks (image-left = the person's right side) ---------- */
export function bodyLandmarks(B){
  const { kp, seg } = B, W = seg.W, H = seg.H, P = (k, x, y) => seg.P[k][Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))];
  const fg = (x, y) => seg.fg[Math.min(H - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))];
  const pt = k => [kp[k].x, kp[k].y];
  const sL = pt('rightShoulder'), sR = pt('leftShoulder'), eL = pt('rightElbow'), eR = pt('leftElbow'), wL = pt('rightWrist'), wR = pt('leftWrist'), hL = pt('rightHip'), hR = pt('leftHip');
  const span = Math.hypot(sR[0] - sL[0], sR[1] - sL[1]), mid = lerp(sL, sR, .5), shY = mid[1];
  // outer edge of the shoulders on the body outline
  const edge = (p, dir) => { let x = p[0]; while(x > 0 && x < W - 1 && fg(x, p[1]) > .5) x += dir; return x; };
  const diag = (p, dx) => { let q = [p[0], p[1]]; for(let k = 0; k < span; k++){ const n = [q[0] + dx * .74, q[1] - .67]; if(fg(n[0], n[1]) < .5) break; q = n; } return [q[0] - dx * span * .01, q[1] + span * .01]; };
  const tipL = diag(sL, -1), tipR = diag(sR, 1);
  // chin = lowest face/beard pixel near the middle; the collar sits between chin and shoulders
  let chin = shY - span * .3; for(let y = Math.round(shY); y > shY - span; y--){ let f = 0; for(let x = mid[0] - span * .12; x < mid[0] + span * .12; x += 2) f = Math.max(f, P(3, x, y)); if(f > .5){ chin = y; break; } }
  const collarY = chin + (shY - chin) * .3;
  let nw = 0; { const y = (chin + shY) / 2; let a = mid[0], b = mid[0]; while(a > 0 && fg(a, y) > .5) a--; while(b < W && fg(b, y) > .5) b++; nw = Math.min(b - a, span * .5); }
  const neckW = Math.max(nw, span * .3);
  const armL = [sL[0] + span * .08, shY + span * .39], armR = [sR[0] - span * .08, shY + span * .39];
  // waist: just above the belt, measured on the clothes between the arms
  const waistY = (hL[1] + hR[1]) / 2 - span * .1, hipC = (hL[0] + hR[0]) / 2;
  const run = (y, k) => { let a = hipC, b = hipC; while(a > 0 && P(k, a, y) > .45) a--; while(b < W && P(k, b, y) > .45) b++; return [a, b]; };
  const wr = run(waistY - span * .04, 4);
  return { W, H, span, sL, sR, eL, eR, wL, wR, hL, hR, tipL, tipR, armL, armR, chin, collarY, neckW, mid, shY, waistY, waist: wr, hipC };
}

/* ---------- thin-plate spline ---------- */
export function tps(src, dst, lambda = 1e-6){
  const n = src.length, xs = src.map(p => p[0]), ys = src.map(p => p[1]), ox = Math.min(...xs), oy = Math.min(...ys), sc = Math.max(Math.max(...xs) - ox, Math.max(...ys) - oy) || 1;
  const S = src.map(p => [(p[0] - ox) / sc, (p[1] - oy) / sc]), U = r2 => r2 > 1e-12 ? r2 * Math.log(r2) : 0, N = n + 3;
  const A = Array.from({ length: N }, () => new Float64Array(N));
  for(let i = 0; i < n; i++){ for(let j = 0; j < n; j++) A[i][j] = U((S[i][0] - S[j][0]) ** 2 + (S[i][1] - S[j][1]) ** 2) + (i === j ? lambda : 0); A[i][n] = 1; A[i][n + 1] = S[i][0]; A[i][n + 2] = S[i][1]; A[n][i] = 1; A[n + 1][i] = S[i][0]; A[n + 2][i] = S[i][1]; }
  const solve = b => { const M = A.map((r, i) => [...r, b[i]]); for(let c = 0; c < N; c++){ let p = c; for(let r = c + 1; r < N; r++) if(Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]];
      for(let r = 0; r < N; r++){ if(r === c) continue; const f = M[r][c] / M[c][c]; for(let k = c; k <= N; k++) M[r][k] -= f * M[c][k]; } } return M.map((r, i) => r[N] / r[i]); };
  const wx = solve([...dst.map(p => p[0]), 0, 0, 0]), wy = solve([...dst.map(p => p[1]), 0, 0, 0]);
  return p => { const x = (p[0] - ox) / sc, y = (p[1] - oy) / sc; let fx = wx[n] + wx[n + 1] * x + wx[n + 2] * y, fy = wy[n] + wy[n + 1] * x + wy[n + 2] * y;
    for(let i = 0; i < n; i++){ const u = U((x - S[i][0]) ** 2 + (y - S[i][1]) ** 2); fx += wx[i] * u; fy += wy[i] * u; } return [fx, fy]; };
}

/* ---------- WebGL textured mesh ---------- */
let GL = null;
function gl(W, H){
  if(!GL){ const c = cv(W, H), g = c.getContext('webgl2', { premultipliedAlpha:true, preserveDrawingBuffer:true, antialias:true });
    const sh = (t, s) => { const o = g.createShader(t); g.shaderSource(o, s); g.compileShader(o); if(!g.getShaderParameter(o, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(o)); return o; };
    const pr = g.createProgram();
    g.attachShader(pr, sh(g.VERTEX_SHADER, `#version 300 es
in vec2 p; in vec2 t; in float s; uniform vec2 S; out vec2 vt; out float vs;
void main(){ vt = t; vs = s; gl_Position = vec4(p.x / S.x * 2. - 1., 1. - p.y / S.y * 2., 0., 1.); }`));
    g.attachShader(pr, sh(g.FRAGMENT_SHADER, `#version 300 es
precision highp float; in vec2 vt; in float vs; uniform sampler2D T; out vec4 o;
void main(){ vec4 c = texture(T, vt); o = vec4(c.rgb * vs, c.a); }`));
    g.linkProgram(pr); GL = { c, g, pr }; }
  GL.c.width = W; GL.c.height = H; return GL;
}
export function drawMesh(W, H, tex, verts, uvs, shade, idx){
  const { c, g, pr } = gl(W, H); g.viewport(0, 0, W, H); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT); g.useProgram(pr);
  const buf = (a, name, n) => { const b = g.createBuffer(); g.bindBuffer(g.ARRAY_BUFFER, b); g.bufferData(g.ARRAY_BUFFER, a, g.STATIC_DRAW); const l = g.getAttribLocation(pr, name); g.enableVertexAttribArray(l); g.vertexAttribPointer(l, n, g.FLOAT, false, 0, 0); };
  buf(verts, 'p', 2); buf(uvs, 't', 2); buf(shade, 's', 1);
  const ib = g.createBuffer(); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, ib); g.bufferData(g.ELEMENT_ARRAY_BUFFER, idx, g.STATIC_DRAW);
  const t = g.createTexture(); g.bindTexture(g.TEXTURE_2D, t); g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, tex);
  g.generateMipmap(g.TEXTURE_2D); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
  g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
  g.uniform2f(g.getUniformLocation(pr, 'S'), W, H); g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
  g.drawElements(g.TRIANGLES, idx.length, g.UNSIGNED_INT, 0);
  const o = cv(W, H); o.getContext('2d').drawImage(c, 0, 0); g.deleteTexture(t); return o;
}
// one garment part: grid over its box in the garment photo, every vertex moved by the spline
function part(G, mask, box, f, W, H, shadeFn, n = [36, 54]){
  const tex = cv(G.W, G.H), tx = tex.getContext('2d'); tx.drawImage(G.c, 0, 0); const d = tx.getImageData(0, 0, G.W, G.H);
  for(let i = 0; i < G.W * G.H; i++) if(!mask(i % G.W, (i / G.W) | 0)) d.data[i * 4 + 3] = 0; tx.putImageData(d, 0, 0);
  const [nx, ny] = n, V = new Float32Array((nx + 1) * (ny + 1) * 2), T = new Float32Array((nx + 1) * (ny + 1) * 2), Sh = new Float32Array((nx + 1) * (ny + 1)), I = [];
  for(let j = 0; j <= ny; j++) for(let i = 0; i <= nx; i++){ const k = j * (nx + 1) + i, gx = box[0] + (box[2] - box[0]) * i / nx, gy = box[1] + (box[3] - box[1]) * j / ny, p = f([gx, gy]);
    V[k * 2] = p[0]; V[k * 2 + 1] = p[1]; T[k * 2] = gx / G.W; T[k * 2 + 1] = gy / G.H; Sh[k] = shadeFn ? shadeFn(gx, gy) : 1; }
  for(let j = 0; j < ny; j++) for(let i = 0; i < nx; i++){ const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, e = c + 1; I.push(a, b, c, b, e, c); }
  return drawMesh(W, H, tex, V, T, Sh, new Uint32Array(I));
}

/* ---------- a top on the body ---------- */
export function fitTop(B, G, lm, o = {}){
  const b = bodyLandmarks(B), { W, H, span } = b, ease = o.ease ?? .06;
  const side = (P, A, Cu) => (x, y) => { // is (x,y) on the sleeve side of the line tip→armpit→cuff-inner?
    const s = P[0] < lm.cx ? -1 : 1; if(y < P[1]) return false;
    const line = y < A[1] ? P[0] + (A[0] - P[0]) * (y - P[1]) / (A[1] - P[1]) : A[0] + (Cu[0] - A[0]) * (y - A[1]) / Math.max(1, Cu[1] - A[1]);
    return s < 0 ? x < line : x > line; };
  const cuL = lm.cuffL ? lm.cuffL.i : [lm.armL[0], lm.y1], cuR = lm.cuffR ? lm.cuffR.i : [lm.armR[0], lm.y1];
  const isSL = side(lm.tipL, lm.armL, cuL), isSR = side(lm.tipR, lm.armR, cuR);
  // torso: collar, shoulders, armpits, chest line, hem tucked in at the waist
  const tuck = o.tuck !== false, hemBodyY = tuck ? b.waistY + span * .12 : (b.hL[1] + b.hR[1]) / 2 + span * .3;
  const wHalf = (b.waist[1] - b.waist[0]) / 2 * (1 + ease), wc = (b.waist[0] + b.waist[1]) / 2;
  const nC = b.mid[0], gw = lm.tipR[0] - lm.tipL[0];
  const src = [[lm.cx, lm.y0], lm.nL, lm.nR, lm.tipL, lm.tipR, lm.armL, lm.armR, [lm.cx, (lm.armL[1] + lm.armR[1]) / 2], [lm.armL[0], lm.hemY], [lm.armR[0], lm.hemY], [lm.cx, lm.hemY]];
  const dst = [[nC, b.collarY - span * .05], [nC - b.neckW * .62, b.collarY + span * .03], [nC + b.neckW * .62, b.collarY + span * .03], b.tipL, b.tipR, b.armL, b.armR, [nC * .5 + wc * .5, b.armL[1]],
    [wc - wHalf, hemBodyY], [wc + wHalf, hemBodyY], [wc, hemBodyY + span * .02]];
  if(lm.vY - lm.y0 > (lm.y1 - lm.y0) * .06){ src.push([lm.cx, lm.vY]); dst.push([nC, b.shY + span * .1]); }
  const fT = tps(src, dst);
  const cyl = (x0, x1) => x => { const u = Math.abs((x - (x0 + x1) / 2) / ((x1 - x0) / 2)); return 1 - .16 * Math.max(0, u - .35) ** 1.6; };
  const shT = cyl(lm.armL[0], lm.armR[0]);
  const torso = part(G, (x, y) => !isSL(x, y) && !isSR(x, y), [lm.tipL[0] - gw * .05, lm.y0, lm.tipR[0] + gw * .05, lm.hemY + 2], fT, W, H, (x, y) => shT(x));
  // sleeves: a strip along the arm. Garment: axis from the top of the sleeve (between shoulder tip and armpit) to the cuff.
  // Body: shoulder → elbow → wrist, with a width at each point; the direction across turns smoothly at the elbow.
  const sleeve = (s) => {
    const L = s < 0, tip = L ? lm.tipL : lm.tipR, arm = L ? lm.armL : lm.armR, cf = L ? lm.cuffL : lm.cuffR; if(!cf) return null;
    const el = L ? b.eL : b.eR, wr = L ? b.wL : b.wR, btip = L ? b.tipL : b.tipR, barm = L ? b.armL : b.armR;
    const gA = lerp(tip, arm, .5), gB = lerp(cf.o, cf.i, .5), gLen = Math.hypot(gB[0] - gA[0], gB[1] - gA[1]), gD = nrm(sub(gB, gA)), gN = (() => { const n = [gD[1], -gD[0]]; return (n[0] < 0) === L ? n : mul(n, -1); })();
    const gH0 = Math.hypot(tip[0] - arm[0], tip[1] - arm[1]) / 2, gH1 = Math.hypot(cf.o[0] - cf.i[0], cf.o[1] - cf.i[1]) / 2;
    // garment half-width at t from its real outline (outer edge) and the armpit→cuff line (inner edge)
    const gPos = (t, u) => { const c = add(gA, mul(gD, gLen * t)); return add(c, mul(gN, u * (gH0 + (gH1 - gH0) * t))); };
    const bA = lerp(btip, barm, .5), wEnd = add(wr, mul(nrm(sub(wr, el)), span * .03));
    const l1 = Math.hypot(el[0] - bA[0], el[1] - bA[1]), l2 = Math.hypot(wEnd[0] - el[0], wEnd[1] - el[1]), tE = o.elbowAt ?? .52;
    const out = d => { const n = [d[1], -d[0]]; return (n[0] < 0) === L ? n : mul(n, -1); };
    const nU = out(nrm(sub(el, bA))), nF = out(nrm(sub(wEnd, el))), bH0 = Math.hypot(btip[0] - barm[0], btip[1] - barm[1]) / 2;
    const hw = t => t < tE ? bH0 + (span * .155 - bH0) * (t / tE) : span * .155 + (span * .115 - span * .155) * ((t - tE) / (1 - tE));
    const bPos = (t, u) => { const c = t < tE ? lerp(bA, el, t / tE) : lerp(el, wEnd, (t - tE) / (1 - tE));
      const k = Math.max(0, Math.min(1, (t - tE + .12) / .24)), n = nrm(add(mul(nU, 1 - k), mul(nF, k))); return add(c, mul(n, u * hw(t))); };
    const NT = 48, NU = 10, V = [], T = [], Sh = [], I = [];
    for(let a = 0; a <= NT; a++) for(let c = 0; c <= NU; c++){ const t = a / NT, u = -1.25 + 2.5 * c / NU, g = gPos(t, u), p = bPos(t, u); V.push(p[0], p[1]); T.push(g[0] / G.W, g[1] / G.H); Sh.push(1 - .22 * Math.max(0, Math.abs(u) - .25) ** 1.4); }
    for(let a = 0; a < NT; a++) for(let c = 0; c < NU; c++){ const k = a * (NU + 1) + c; I.push(k, k + 1, k + NU + 1, k + 1, k + NU + 2, k + NU + 1); }
    const tex = cv(G.W, G.H), tx = tex.getContext('2d'); tx.drawImage(G.c, 0, 0); const d = tx.getImageData(0, 0, G.W, G.H), msk = L ? isSL : isSR;
    for(let q = 0; q < G.W * G.H; q++) if(!msk(q % G.W, (q / G.W) | 0)) d.data[q * 4 + 3] = 0; tx.putImageData(d, 0, 0);
    return drawMesh(W, H, tex, new Float32Array(V), new Float32Array(T), new Float32Array(Sh), new Uint32Array(I));
  };
  return { b, torso, sl: sleeve(-1), sr: sleeve(1) };
}

/* ---------- composite ---------- */
// fill every transparent pixel from the nearest colours of a layer (pull-push on premultiplied colour)
function pullPush(l){
  const W = l.width, H = l.height, d = l.getContext('2d').getImageData(0, 0, W, H).data; let lv = [{ W, H, a: new Float32Array(W * H * 4) }];
  for(let i = 0; i < W * H; i++){ const a = d[i * 4 + 3] / 255; lv[0].a[i * 4] = d[i * 4] * a; lv[0].a[i * 4 + 1] = d[i * 4 + 1] * a; lv[0].a[i * 4 + 2] = d[i * 4 + 2] * a; lv[0].a[i * 4 + 3] = a; }
  while(lv[lv.length - 1].W > 2 && lv[lv.length - 1].H > 2){ const p = lv[lv.length - 1], w = Math.ceil(p.W / 2), h = Math.ceil(p.H / 2), a = new Float32Array(w * h * 4);
    for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){ let s0 = 0, s1 = 0, s2 = 0, s3 = 0; for(let dy = 0; dy < 2; dy++) for(let dx = 0; dx < 2; dx++){ const xx = Math.min(p.W - 1, x * 2 + dx), yy = Math.min(p.H - 1, y * 2 + dy), k = (yy * p.W + xx) * 4; s0 += p.a[k]; s1 += p.a[k + 1]; s2 += p.a[k + 2]; s3 += p.a[k + 3]; }
      const k = (y * w + x) * 4, f = s3 > 0 ? Math.min(1, s3) / s3 : 0; a[k] = s0 * f; a[k + 1] = s1 * f; a[k + 2] = s2 * f; a[k + 3] = Math.min(1, s3); }
    lv.push({ W: w, H: h, a }); }
  for(let k = lv.length - 2; k >= 0; k--){ const p = lv[k], q = lv[k + 1];
    const smp = (fx, fy, c) => { fx = Math.max(0, Math.min(q.W - 1, fx)); fy = Math.max(0, Math.min(q.H - 1, fy)); const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(q.W - 1, x0 + 1), y1 = Math.min(q.H - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
      return (q.a[(y0 * q.W + x0) * 4 + c] * (1 - tx) + q.a[(y0 * q.W + x1) * 4 + c] * tx) * (1 - ty) + (q.a[(y1 * q.W + x0) * 4 + c] * (1 - tx) + q.a[(y1 * q.W + x1) * 4 + c] * tx) * ty; };
    for(let y = 0; y < p.H; y++) for(let x = 0; x < p.W; x++){ const i = (y * p.W + x) * 4, r = 1 - p.a[i + 3]; if(r <= 0) continue; const fx = (x + .5) / 2 - .5, fy = (y + .5) / 2 - .5;
      for(let c = 0; c < 4; c++) p.a[i + c] += smp(fx, fy, c) * r; } }
  return lv[0].a;
}
export function compose(B, F, o = {}){
  const { c, seg } = B, b = F.b, { W, H, span } = b, n = W * H;
  const out = cv(W, H), x = out.getContext('2d'), g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#E6E6E6'); g.addColorStop(1, '#D9D9D9'); x.fillStyle = g; x.fillRect(0, 0, W, H);
  const D = c.getContext('2d').getImageData(0, 0, W, H).data, P = seg.P;
  // the person = the biggest connected piece of foreground (drops stray leaves)
  let fgm = new Uint8Array(n); for(let i = 0; i < n; i++) fgm[i] = seg.fg[i] > .5 ? 1 : 0;
  { const mr = (m, r, dil) => { const o2 = new Uint8Array(n); for(let y = 0; y < H; y++) for(let xx = 0; xx < W; xx++){ let v = dil ? 0 : 1; for(let dy = -r; dy <= r && (dil ? !v : v); dy++) for(let dx = -r; dx <= r; dx++){ const yy = y + dy, x2 = xx + dx; const s2 = yy < 0 || yy >= H || x2 < 0 || x2 >= W ? 0 : m[yy * W + x2]; if(dil ? s2 : !s2){ v = dil ? 1 : 0; break; } } o2[y * W + xx] = v; } return o2; };
    fgm = mr(mr(fgm, 2, false), 2, true); }
  const lab = new Int32Array(n).fill(-1); let best = -1, bestN = 0, id = 0;
  for(let s0 = 0; s0 < n; s0++){ if(!fgm[s0] || lab[s0] >= 0) continue; let cnt = 0; const q = [s0]; lab[s0] = id; while(q.length){ const i = q.pop(); cnt++; const xx = i % W, yy = (i / W) | 0; for(const j of [xx > 0 ? i - 1 : -1, xx < W - 1 ? i + 1 : -1, yy > 0 ? i - W : -1, yy < H - 1 ? i + W : -1]) if(j >= 0 && fgm[j] && lab[j] < 0){ lab[j] = id; q.push(j); } } if(cnt > bestN){ bestN = cnt; best = id; } id++; }
  const near = new Uint8Array(n); { const r = 3; for(let y = 0; y < H; y++) for(let xx = 0; xx < W; xx++){ const i = y * W + xx; if(lab[i] !== best) continue; for(let dy = -r; dy <= r; dy += r) for(let dx = -r; dx <= r; dx += r){ const yy = y + dy, x2 = xx + dx; if(yy >= 0 && yy < H && x2 >= 0 && x2 < W) near[yy * W + x2] = 1; } } }
  const alpha = i => near[i] ? Math.min(1, Math.max(0, (seg.fg[i] - .42) / .3)) : 0;
  const despill = (r, gg, bb, a) => { if(a < .98 && gg > Math.max(r, bb)) gg = Math.max(r, bb); return [r, gg, bb]; };
  let sr = 0, sg = 0, sb = 0, sn = 0; for(let i = 0; i < n; i += 3) if(P[2][i] > .8){ sr += D[i * 4]; sg += D[i * 4 + 1]; sb += D[i * 4 + 2]; sn++; } const skin = sn ? [sr / sn, sg / sn, sb / sn] : [190, 140, 110];
  const layer = (fn) => { const l = cv(W, H), lx = l.getContext('2d'), d = lx.createImageData(W, H); for(let i = 0; i < n; i++){ const r = fn(i); if(!r) continue; d.data[i * 4] = r[0]; d.data[i * 4 + 1] = r[1]; d.data[i * 4 + 2] = r[2]; d.data[i * 4 + 3] = r[3]; } lx.putImageData(d, 0, 0); return l; };
  // new top as one layer (body + sleeve shadow + sleeves)
  const top = cv(W, H), tp = top.getContext('2d'), t = F.torso, tx = t.getContext('2d');
  for(const s of [F.sl, F.sr]) if(s){ tx.save(); tx.globalCompositeOperation = 'source-atop'; tx.filter = `blur(${Math.round(span * .02)}px)`; tx.globalAlpha = .35; tx.drawImage(s, 0, span * .01); tx.restore(); }
  tp.drawImage(t, 0, 0); for(const s of [F.sl, F.sr]) if(s) tp.drawImage(s, 0, 0);
  if(o.tuck !== false){ tp.save(); tp.globalCompositeOperation = 'source-atop'; const gg = tp.createLinearGradient(0, b.waistY - span * .1, 0, b.waistY + span * .01);
    gg.addColorStop(0, 'rgba(0,0,0,0)'); gg.addColorStop(.7, 'rgba(0,0,0,.08)'); gg.addColorStop(1, 'rgba(0,0,0,.28)'); tp.fillStyle = gg; tp.fillRect(0, b.waistY - span * .1, W, span * .11); tp.restore(); }
  const fill = pullPush(top), TA = tp.getImageData(0, 0, W, H).data, nC = b.mid[0];
  // 1. the person; where the old top shows past the new one: the new fabric's colour, or skin inside the open collar
  x.drawImage(layer(i => { const a = alpha(i); if(a <= 0) return null; const y = (i / W) | 0, xx = i % W;
    const old = P[4][i] > .35 && y < b.waistY && y > b.chin;
    if(old && TA[i * 4 + 3] < 250){ const opening = Math.abs(xx - nC) < b.neckW * .55 && y < b.shY + span * .25;
      if(opening){ const dpt = Math.max(0, Math.min(1, (y - b.collarY) / (b.shY + span * .2 - b.collarY))), side = Math.abs(xx - nC) / (b.neckW * .55), k = 1 - .28 * dpt - .18 * side ** 2; return [skin[0] * k, skin[1] * k, skin[2] * k, a * 255]; }
      const fa = fill[i * 4 + 3] || 1; return [fill[i * 4] / fa, fill[i * 4 + 1] / fa, fill[i * 4 + 2] / fa, a * 255]; }
    const px = despill(D[i * 4], D[i * 4 + 1], D[i * 4 + 2], a); return [px[0], px[1], px[2], a * 255]; }), 0, 0);
  // 2. the new top, with a soft contact shadow
  x.save(); x.filter = `drop-shadow(0 ${Math.round(span * .01)}px ${Math.round(span * .02)}px rgba(0,0,0,.18))`; x.drawImage(top, 0, 0); x.restore();
  // 3. back on top: head and neck above the collar, trousers below the waist (top tucked in), hands, watch
  x.drawImage(layer(i => { const y = (i / W) | 0, a = alpha(i); if(a <= 0) return null;
    const head = y < b.collarY + span * .02 && (P[1][i] + P[3][i] + P[2][i]) > .5, low = y > b.waistY && (P[4][i] > .5 || P[5][i] > .5);
    const hand = P[2][i] > .5 && (y > Math.min(b.wL[1], b.wR[1]) - span * .02), acc = P[5][i] > .5 && y > b.waistY - span * .4 && y < b.waistY + span * .1;
    if(!(head || low || hand || acc)) return null; const px = despill(D[i * 4], D[i * 4 + 1], D[i * 4 + 2], a); return [px[0], px[1], px[2], a * 255 * (head ? Math.min(1, (b.collarY + span * .02 - y) / (span * .03)) : 1)]; }), 0, 0);
  return out;
}

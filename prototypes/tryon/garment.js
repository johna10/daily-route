// Garment photo → cut-out + landmarks (front view of a top, sleeves hanging down)
import { cv } from './base.js';

const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
function kmeans2(px){
  let c = [px[0].slice(), px[px.length >> 1].slice()]; if(d2(c[0], c[1]) < 1) c[1] = c[1].map(v => v * .8);
  let lab = new Uint8Array(px.length);
  for(let it = 0; it < 12; it++){
    const s = [[0, 0, 0, 0], [0, 0, 0, 0]];
    px.forEach((p, i) => { const k = d2(p, c[0]) <= d2(p, c[1]) ? 0 : 1; lab[i] = k; s[k][0] += p[0]; s[k][1] += p[1]; s[k][2] += p[2]; s[k][3]++; });
    c = s.map((v, k) => v[3] ? [v[0] / v[3], v[1] / v[3], v[2] / v[3]] : c[k]);
  }
  const n0 = lab.reduce((a, b) => a + (b === 0), 0);
  return { c, share: [n0 / px.length, 1 - n0 / px.length], lab };
}
// background: a plain colour, or a baked-in "transparency" checkerboard
function background(c){
  const W = c.width, H = c.height, D = c.getContext('2d').getImageData(0, 0, W, H).data, at = (x, y) => { const i = (y * W + x) * 4; return [D[i], D[i + 1], D[i + 2]]; };
  const px = []; for(let x = 0; x < W; x += 1){ px.push(at(x, 1)); px.push(at(x, H - 2)); } for(let y = 0; y < H; y += 1){ px.push(at(1, y)); px.push(at(W - 2, y)); }
  const k = kmeans2(px), checker = Math.min(...k.share) > .22 && d2(k.c[0], k.c[1]) > 15 ** 2;
  let cell = 0, ph = [0, 0];
  if(checker){
    // cell size + phase from the colour changes along the top row and the left column
    const trans = (get, n) => { const t = []; let prev = d2(get(0), k.c[0]) <= d2(get(0), k.c[1]) ? 0 : 1; for(let i = 1; i < n; i++){ const l = d2(get(i), k.c[0]) <= d2(get(i), k.c[1]) ? 0 : 1; if(l !== prev){ t.push(i); prev = l; } } return t; };
    const tx = trans(i => at(i, 1), W), ty = trans(i => at(1, i), H), diffs = [...tx.slice(1).map((v, i) => v - tx[i]), ...ty.slice(1).map((v, i) => v - ty[i])].filter(v => v > 3).sort((a, b) => a - b);
    cell = diffs.length ? diffs[diffs.length >> 1] : 16;
    // refine the size as a float with a least-squares fit of transition positions
    const fit = t => { if(t.length < 3) return [cell, t[0] || 0]; const ks = t.map(v => Math.round((v - t[0]) / cell)), n = t.length, mk = ks.reduce((a, b) => a + b) / n, mt = t.reduce((a, b) => a + b) / n;
      let num = 0, den = 0; ks.forEach((kk, i) => { num += (kk - mk) * (t[i] - mt); den += (kk - mk) ** 2; }); const s = den ? num / den : cell; return [s, mt - s * mk]; };
    const fx = fit(tx), fy = fit(ty); cell = (fx[0] + fy[0]) / 2; ph = [fx[1], fy[1]];
  }
  const first = d2(at(Math.round(ph[0] + cell / 2) || 2, Math.round(ph[1] + cell / 2) || 2), k.c[0]) <= d2(at(Math.round(ph[0] + cell / 2) || 2, Math.round(ph[1] + cell / 2) || 2), k.c[1]) ? 0 : 1;
  const expect = (x, y) => { if(!checker) return null; const i = Math.floor((x - ph[0]) / cell), j = Math.floor((y - ph[1]) / cell); return k.c[((i + j) & 1) ? 1 - first : first]; };
  return { checker, cell, ph, c: k.c, share: k.share, expect, D, W, H };
}
export function cutGarment(src){
  const W = src.width, H = src.height, B = background(src), D = B.D, n = W * H, bg = new Uint8Array(n);
  const col = i => [D[i * 4], D[i * 4 + 1], D[i * 4 + 2]];
  const TOL = B.checker ? 16 : 30;
  // which pixels look like background
  const like = new Uint8Array(n);
  if(B.checker){
    // whole cells first (robust to JPEG blur on the cell edges), then pixels inside mixed cells
    const cs = B.cell, cellsX = Math.ceil((W - B.ph[0]) / cs) + 2, cellsY = Math.ceil((H - B.ph[1]) / cs) + 2;
    for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){ const i = y * W + x, e = B.expect(x, y);
      const fx = ((x - B.ph[0]) % cs + cs) % cs, fy = ((y - B.ph[1]) % cs + cs) % cs, edge = fx < 1.6 || fy < 1.6 || cs - fx < 1.6 || cs - fy < 1.6;
      const segd = (() => { const p = col(i), a = B.c[0], b = B.c[1], ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2))); return d2(p, [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]); })();
      like[i] = d2(col(i), e) < TOL * TOL || (edge && segd < 10 * 10) ? 1 : 0; }
  } else {
    const ref = B.share[0] >= B.share[1] ? B.c[0] : B.c[1];
    for(let i = 0; i < n; i++) like[i] = Math.min(d2(col(i), B.c[0]), d2(col(i), B.c[1]), d2(col(i), ref)) < TOL * TOL ? 1 : 0;
  }
  // flood fill from the border
  const st = []; for(let x = 0; x < W; x++){ st.push(x, (H - 1) * W + x); } for(let y = 0; y < H; y++){ st.push(y * W, y * W + W - 1); }
  while(st.length){ const i = st.pop(); if(bg[i] || !like[i]) continue; bg[i] = 1; const x = i % W, y = (i / W) | 0;
    if(x > 0) st.push(i - 1); if(x < W - 1) st.push(i + 1); if(y > 0) st.push(i - W); if(y < H - 1) st.push(i + W); }
  // biggest piece only (drops watermark letters), holes filled
  const lab = new Int32Array(n).fill(-1); let best = -1, bestN = 0, id = 0;
  for(let s = 0; s < n; s++){ if(bg[s] || lab[s] >= 0) continue; let cnt = 0; const q = [s]; lab[s] = id;
    while(q.length){ const i = q.pop(); cnt++; const x = i % W, y = (i / W) | 0; for(const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) if(j >= 0 && !bg[j] && lab[j] < 0){ lab[j] = id; q.push(j); } }
    if(cnt > bestN){ bestN = cnt; best = id; } id++; }
  let m = new Uint8Array(n); for(let i = 0; i < n; i++) m[i] = lab[i] === best ? 1 : 0;
  // close small bites on the outline (checkerboard cells that matched a white garment), radius ~ a third of a cell
  if(B.checker){ const r = Math.max(2, Math.round(B.cell / 3)); m = erode(dilate(m, W, H, r), W, H, r); }
  // fill holes: background not reachable from the border
  const out = new Uint8Array(n), q = []; for(let x = 0; x < W; x++){ q.push(x, (H - 1) * W + x); } for(let y = 0; y < H; y++) q.push(y * W, y * W + W - 1);
  while(q.length){ const i = q.pop(); if(out[i] || m[i]) continue; out[i] = 1; const x = i % W, y = (i / W) | 0; if(x > 0) q.push(i - 1); if(x < W - 1) q.push(i + 1); if(y > 0) q.push(i - W); if(y < H - 1) q.push(i + W); }
  for(let i = 0; i < n; i++) m[i] = out[i] ? 0 : 1;
  // soft 1-px edge, and background colour taken out of the edge pixels
  const a = new Float32Array(n), er = erode(m, W, H, 1);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){ const i = y * W + x; let s = 0, c = 0; for(let dy = -1; dy <= 1; dy++) for(let dx = -1; dx <= 1; dx++){ const xx = x + dx, yy = y + dy; if(xx >= 0 && yy >= 0 && xx < W && yy < H){ s += er[yy * W + xx]; c++; } } a[i] = s / c; }
  const o = cv(W, H), ox = o.getContext('2d'), od = ox.createImageData(W, H);
  const bgc = B.share[0] >= B.share[1] ? B.c[0] : B.c[1];
  for(let i = 0; i < n; i++){ const al = a[i]; let r = D[i * 4], g = D[i * 4 + 1], b = D[i * 4 + 2];
    if(al > 0 && al < 1 && !B.checker){ r = (r - (1 - al) * bgc[0]) / al; g = (g - (1 - al) * bgc[1]) / al; b = (b - (1 - al) * bgc[2]) / al; }
    od.data[i * 4] = r; od.data[i * 4 + 1] = g; od.data[i * 4 + 2] = b; od.data[i * 4 + 3] = Math.round(al * 255); }
  ox.putImageData(od, 0, 0);
  return { c: o, m: er, W, H, bg: B };
}
export function dilate(m, W, H, r){ return morph(m, W, H, r, 1); }
export function erode(m, W, H, r){ return morph(m, W, H, r, 0); }
function morph(m, W, H, r, isDil){
  // separable square structuring element
  const t = new Uint8Array(W * H), o = new Uint8Array(W * H);
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){ let v = isDil ? 0 : 1; for(let k = -r; k <= r; k++){ const xx = x + k; const s = xx < 0 || xx >= W ? (isDil ? 0 : 1) : m[y * W + xx]; if(isDil ? s : !s){ v = isDil ? 1 : 0; break; } } t[y * W + x] = v; }
  for(let y = 0; y < H; y++) for(let x = 0; x < W; x++){ let v = isDil ? 0 : 1; for(let k = -r; k <= r; k++){ const yy = y + k; const s = yy < 0 || yy >= H ? (isDil ? 0 : 1) : t[yy * W + x]; if(isDil ? s : !s){ v = isDil ? 1 : 0; break; } } o[y * W + x] = v; }
  return o;
}
// a photo that cuts the garment off at the bottom: continue it by repeating its last pattern band
export function extendCut(G, wantLen){
  const { W, H, m } = G; let bottom = 0; for(let x = 0; x < W; x++) bottom += m[(H - 1) * W + x];
  let y0 = H, x0 = W, x1 = 0; for(let y = 0; y < H; y++) for(let x = 0; x < W; x++) if(m[y * W + x]){ if(y < y0) y0 = y; if(x < x0) x0 = x; if(x > x1) x1 = x; }
  if(bottom < .3 * (x1 - x0)) return { ...G, cut: false };
  const need = Math.round(y0 + wantLen(x1 - x0)); if(need <= H) return { ...G, cut: false };
  const D = G.c.getContext('2d').getImageData(0, 0, W, H).data, mg = 6, Hb = H - mg, band = Math.min(Hb - y0 - 2, 260);
  // buttons: bright round blobs down the middle → their column, spacing and one clean sample
  const cx0 = (x0 + x1) / 2, pw = Math.round((x1 - x0) * .06), rowsB = [];
  for(let y = Math.round(y0 + (Hb - y0) * .15); y < Hb; y++){ let c = 0, sx = 0; for(let x = Math.round(cx0 - pw); x <= cx0 + pw; x++){ const i = (y * W + x) * 4; if(Math.min(D[i], D[i + 1], D[i + 2]) > 205){ c++; sx += x; } } rowsB.push(c > 3 ? sx / c : -1); }
  const btn = []; let st = -1; rowsB.forEach((v, k) => { if(v >= 0 && st < 0) st = k; if((v < 0 || k === rowsB.length - 1) && st >= 0){ const ks = rowsB.slice(st, k).filter(u => u >= 0); if(k - st >= 6) btn.push({ y: Math.round(y0 + (Hb - y0) * .15) + (st + k) / 2, x: ks.reduce((a, b) => a + b, 0) / ks.length, r: (k - st) / 2 + 2 }); st = -1; } });
  const sp = btn.length > 1 ? btn.slice(1).map((b, k) => b.y - btn[k].y).sort((a, b) => a - b)[(btn.length - 1) >> 1] : 0;
  const ref = btn.filter(b => b.y + b.r < Hb - 2).pop(), last = btn.length ? btn[btn.length - 1] : null;
  // pattern repeat: first lag where rows match again after the pattern has moved on
  const diff = lag => { let s = 0, c = 0; for(let y = Hb - band + lag; y < Hb; y++) for(let x = Math.round(x0); x <= x1; x += 3){ if(Math.abs(x - cx0) < pw) continue; const i = (y * W + x) * 4, j = ((y - lag) * W + x) * 4; if(D[i + 3] > 200 && D[j + 3] > 200){ s += Math.abs(D[i] - D[j]) + Math.abs(D[i + 1] - D[j + 1]) + Math.abs(D[i + 2] - D[j + 2]); c++; } } return c ? s / c : 1e9; };
  const sc = []; for(let lag = 2; lag < band * .7; lag++) sc.push([lag, diff(lag)]); const mx = Math.max(...sc.map(v => v[1])), start = sc.findIndex(v => v[1] > mx * .8), rest = sc.slice(Math.max(0, start)), best = Math.min(...rest.map(v => v[1]));
  const P = rest.find(v => v[1] === best)[0], F = Math.max(4, Math.round(P * .3));
  if(Hb - 2 * P < y0) return { ...G, cut: false };
  // the repeating band, its last rows faded into the rows just before it so the seams don't show
  const tile = cv(W, P), tx = tile.getContext('2d'); tx.drawImage(G.c, 0, Hb - P, W, P, 0, 0, W, P);
  for(let t = P - F; t < P; t++){ tx.globalAlpha = (t - (P - F) + 1) / (F + 1); tx.drawImage(G.c, 0, Hb - 2 * P + t, W, 1, 0, t, W, 1); } tx.globalAlpha = 1;
  const o = cv(W, need), ox = o.getContext('2d'); ox.drawImage(G.c, 0, 0, W, Hb, 0, 0, W, Hb);
  for(let y = Hb; y < need; y += P) ox.drawImage(tile, 0, 0, W, Math.min(P, need - y), 0, y, W, Math.min(P, need - y));
  ox.drawImage(tile, 0, P - F, W, F, 0, Hb - F, W, F);   // the photo's own last rows fade the same way, so the first repeat joins smoothly
  // buttons copied by the tile are painted out, then placed again at their real spacing
  if(ref && sp > 0){
    const rr = Math.ceil(ref.r), R = rr + 3, inTile = btn.filter(b => b.y > Hb - P - R && b.y < Hb + R).map(b => b.y - (Hb - P));
    // each copied button is covered with the fabric just above it (same columns, one button-width higher)
    for(let k = 0; Hb + k * P < need; k++) for(const off of inTile){ const by = Hb + k * P + off; if(by + R < Hb - F) continue;
      ox.save(); ox.beginPath(); ox.arc(ref.x, by, R, 0, 7); ox.clip(); ox.drawImage(o, ref.x - R, by - R - 2 * R - 2, 2 * R, 2 * R, ref.x - R, by - R, 2 * R, 2 * R); ox.restore(); }
    for(let by = (last?.y ?? ref.y) + sp; by < need - rr; by += sp){ if(by - rr < Hb - 2) continue; ox.save(); ox.beginPath(); ox.arc(ref.x, by, rr, 0, 7); ox.clip(); ox.drawImage(G.c, ref.x - rr, ref.y - rr, rr * 2, rr * 2, ref.x - rr, by - rr, rr * 2, rr * 2); ox.restore(); }
  }
  const m2 = new Uint8Array(W * need); m2.set(m.subarray(0, Hb * W)); for(let y = Hb; y < need; y++){ const sy = Hb - P + ((y - Hb) % P); m2.set(m.subarray(sy * W, sy * W + W), y * W); }
  return { ...G, c: o, m: m2, H: need, cut: true, period: P, buttons: sp };
}
// landmarks of a front-view top: collar, shoulder tips, armpits, cuffs, hem
export function topLandmarks(G){
  const { W, H, m } = G; const L = new Int32Array(H).fill(-1), R = new Int32Array(H).fill(-1); let y0 = -1, y1 = -1;
  for(let y = 0; y < H; y++){ for(let x = 0; x < W; x++) if(m[y * W + x]){ if(L[y] < 0) L[y] = x; R[y] = x; } if(L[y] >= 0){ if(y0 < 0) y0 = y; y1 = y; } }
  const hh = y1 - y0, top = []; for(let y = y0; y < y0 + Math.max(3, hh * .03); y++) for(let x = L[y]; x <= R[y]; x++) if(m[y * W + x]) top.push(x);
  let cx = top.reduce((a, b) => a + b, 0) / top.length;
  // shoulder tip = the corner of the outline between the shoulder slope and the hanging sleeve (farthest from the chord)
  const knee = side => { const yE = Math.round(y0 + hh * .7), E = side < 0 ? L : R; let best = null, bd = -1; const ax = E[y0], ay = y0, bx = E[yE], by = yE, len = Math.hypot(bx - ax, by - ay);
    for(let y = y0; y <= yE; y++){ if(E[y] < 0) continue; const chord = ax + (bx - ax) * (y - ay) / (by - ay), dd = side < 0 ? chord - E[y] : E[y] - chord; if(dd > bd){ bd = dd; best = [E[y], y]; } } return best; };
  const tipL = knee(-1), tipR = knee(1), span = tipR[0] - tipL[0];
  cx = (tipL[0] + tipR[0]) / 2 * .5 + cx * .5;
  // armpit: top of the gap between sleeve and body, if there is one
  const runs = y => { const r = []; let s = -1; for(let x = 0; x <= W; x++){ const v = x < W && m[y * W + x]; if(v && s < 0) s = x; if(!v && s >= 0){ r.push([s, x - 1]); s = -1; } } return r; };
  const pit = side => { let yTop = -1, gx = 0; for(let y = y1; y > tipL[1]; y--){ const r = runs(y); if(r.length < 2){ if(yTop >= 0) break; continue; }
      const sl = side < 0 ? r[0] : r[r.length - 1], nb = side < 0 ? r[1] : r[r.length - 2], g = side < 0 ? (sl[1] + nb[0]) / 2 : (sl[0] + nb[1]) / 2;
      if(side * (g - cx) < span * .18){ if(yTop >= 0) break; continue; }
      yTop = y; gx = g; }
    const tip = side < 0 ? tipL : tipR, est = [tip[0] - side * span * .2, tip[1] + span * .32];
    if(yTop < 0 || yTop - tip[1] < span * .12) return { p: est, gap: false };
    return { p: [gx, Math.min(yTop, tip[1] + span * .34)], gap: true, gapTop: yTop }; };
  const pL = pit(-1), pR = pit(1), armL = pL.p, armR = pR.p;
  // sleeve bottoms (cuffs) and the hem
  const cuff = side => { const arm = side < 0 ? armL : armR; for(let y = y1; y > arm[1]; y--){ const xs = []; for(let x = 0; x < W; x++) if(m[y * W + x] && (side < 0 ? x < arm[0] + span * .02 : x > arm[0] - span * .02)) xs.push(x);
      if(xs.length > span * .1){ const o = side < 0 ? xs[0] : xs[xs.length - 1], i_ = side < 0 ? Math.min(xs[xs.length - 1], arm[0]) : Math.max(xs[0], arm[0]); return { o: [o, y], i: [i_, y], c: [(o + i_) / 2, y] }; } } return null; };
  const cL = cuff(-1), cR = cuff(1);
  let hemY = y0; for(let y = y1; y > y0; y--){ let c = 0; for(let x = Math.round(armL[0]); x <= armR[0]; x++) c += m[y * W + x]; if(c > (armR[0] - armL[0]) * .5){ hemY = y; break; } }
  // collar: outer width of the collar band, and the front point where the collar closes
  const cy = Math.round(y0 + hh * .035), nL = [L[cy], cy], nR = [R[cy], cy];
  let vY = y0; for(let y = y0; y < y0 + hh * .4; y++) if(m[y * W + Math.round(cx)]){ vY = y; break; }
  return { y0, y1, cx, tipL, tipR, armL, armR, gapL: pL.gap, gapR: pR.gap, cuffL: cL, cuffR: cR, hemY, nL, nR, vY, span, L, R };
}

// ---- learned background removal (ISNet / DIS, Apache-2.0) in the browser with onnxruntime-web ----
let ORT = null, SESS = {};
export async function isnetAlpha(src, model = './isnet.onnx'){
  ORT ||= await import('./ort/package/dist/ort.wasm.min.mjs');
  ORT.env.wasm.wasmPaths = new URL('./ort/package/dist/', location.href).href; ORT.env.wasm.numThreads = 1;
  SESS[model] ||= await ORT.InferenceSession.create(model, { executionProviders:['wasm'], graphOptimizationLevel:'all' });
  const S = 1024, c = cv(S, S), x = c.getContext('2d'); x.drawImage(src, 0, 0, S, S);
  const d = x.getImageData(0, 0, S, S).data, inp = new Float32Array(3 * S * S);
  let mx = 1; for(let i = 0; i < S * S; i++) mx = Math.max(mx, d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
  for(let i = 0; i < S * S; i++) for(let k = 0; k < 3; k++) inp[k * S * S + i] = d[i * 4 + k] / mx - .5;
  const s = SESS[model], t0 = performance.now(), r = await s.run({ [s.inputNames[0]]: new ORT.Tensor('float32', inp, [1, 3, S, S]) }), ms = performance.now() - t0;
  const o = r[s.outputNames[0]].data; let lo = 1e9, hi = -1e9; for(let i = 0; i < S * S; i++){ lo = Math.min(lo, o[i]); hi = Math.max(hi, o[i]); }
  // back to the photo's size
  const m = cv(S, S), mx2 = m.getContext('2d'), md = mx2.createImageData(S, S); for(let i = 0; i < S * S; i++){ md.data[i * 4 + 3] = Math.round((o[i] - lo) / (hi - lo) * 255); } mx2.putImageData(md, 0, 0);
  const W = src.width, H = src.height, f = cv(W, H), fx = f.getContext('2d'); fx.drawImage(m, 0, 0, W, H);
  const a = fx.getImageData(0, 0, W, H).data, al = new Float32Array(W * H); for(let i = 0; i < W * H; i++) al[i] = a[i * 4 + 3] / 255;
  return { al, ms: Math.round(ms) };
}
// cut-out from an alpha matte: binary mask (biggest piece, holes kept closed), soft edge, colour from the photo
export function cutFromAlpha(src, al){
  const W = src.width, H = src.height, n = W * H, D = src.getContext('2d').getImageData(0, 0, W, H).data, m = new Uint8Array(n);
  for(let i = 0; i < n; i++) m[i] = al[i] > .5 ? 1 : 0;
  const lab = new Int32Array(n).fill(-1); let best = -1, bestN = 0, id = 0;
  for(let s = 0; s < n; s++){ if(!m[s] || lab[s] >= 0) continue; let cnt = 0; const q = [s]; lab[s] = id;
    while(q.length){ const i = q.pop(); cnt++; const x = i % W, y = (i / W) | 0; for(const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) if(j >= 0 && m[j] && lab[j] < 0){ lab[j] = id; q.push(j); } }
    if(cnt > bestN){ bestN = cnt; best = id; } id++; }
  for(let i = 0; i < n; i++) m[i] = lab[i] === best ? 1 : 0;
  const o = cv(W, H), ox = o.getContext('2d'), od = ox.createImageData(W, H);
  for(let i = 0; i < n; i++){ const a = m[i] ? Math.min(1, al[i] * 1.15) : al[i] > .5 ? 0 : Math.max(0, (al[i] - .25) * 2) * (lab[i] === -1 ? 1 : 0);
    od.data[i * 4] = D[i * 4]; od.data[i * 4 + 1] = D[i * 4 + 1]; od.data[i * 4 + 2] = D[i * 4 + 2]; od.data[i * 4 + 3] = Math.round(a * 255); }
  ox.putImageData(od, 0, 0);
  return { c: o, m, W, H, bg: { checker: false, cell: 0 } };
}

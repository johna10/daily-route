// Base body analysis: 17 body points (Human / MoveNet) + per-pixel classes (MediaPipe selfie multiclass)
// classes: 0 background, 1 hair, 2 body skin, 3 face skin, 4 clothes, 5 accessories
import { FilesetResolver, ImageSegmenter } from './mp/package/vision_bundle.mjs';

export const cv = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
export async function loadImg(url, max = 1600){
  const i = new Image(); i.src = url; await i.decode();
  const k = Math.min(1, max / Math.max(i.naturalWidth, i.naturalHeight)), c = cv(Math.round(i.naturalWidth * k), Math.round(i.naturalHeight * k));
  c.getContext('2d').drawImage(i, 0, 0, c.width, c.height); return c;
}
let H = null, SEG = null;
async function human(){
  if(H) return H;
  const M = await import('./vendor/human/human.esm.js'), Human = M.Human || M.default;
  H = new Human({ modelBasePath:'./vendor/human/models/', backend:'wasm', wasmPath:'./vendor/human/wasm/', wasmPlatformFetch:false, debug:false, cacheSensitivity:0, warmup:'none', filter:{ enabled:false },
    face:{ enabled:false }, body:{ enabled:true, modelPath:'movenet-lightning.json', minConfidence:.15 }, hand:{ enabled:false }, object:{ enabled:false }, gesture:{ enabled:false }, segmentation:{ enabled:false } });
  await H.load(); await H.init(); return H;
}
async function segmenter(){
  if(SEG) return SEG;
  const fs = await FilesetResolver.forVisionTasks('./mp/package/wasm');
  SEG = await ImageSegmenter.createFromOptions(fs, { baseOptions:{ modelAssetPath:'./mp/multiclass.tflite', delegate:'CPU' }, runningMode:'IMAGE', outputCategoryMask:false, outputConfidenceMasks:true });
  return SEG;
}
// MoveNet on a square crop around the person is more accurate than on the whole tall photo
export async function keypoints(c){
  const h = await human(), r = await h.detect(c), b = r.body?.[0];
  const P = {}; for(const k of b?.keypoints || []) P[k.part] = { x: k.position[0], y: k.position[1], s: k.score };
  return P;
}
// confidence masks (6 × float) at full image size, with edges refined by a guided filter on the photo
export async function classes(c){
  const s = await segmenter(), r = s.segment(c), W = c.width, Hh = c.height;
  const m = r.confidenceMasks.map(x => { const w = x.width, h = x.height, a = x.getAsFloat32Array().slice(); x.close?.(); return { w, h, a }; });
  // bilinear upsample to image size
  const up = ({ w, h, a }) => { const o = new Float32Array(W * Hh); for(let y = 0; y < Hh; y++){ const fy = Math.max(0, (y + .5) * h / Hh - .5), y0 = Math.floor(fy), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for(let x = 0; x < W; x++){ const fx = Math.max(0, (x + .5) * w / W - .5), x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      o[y * W + x] = (a[y0 * w + x0] * (1 - tx) + a[y0 * w + x1] * tx) * (1 - ty) + (a[y1 * w + x0] * (1 - tx) + a[y1 * w + x1] * tx) * ty; } } return o; };
  const g = grey(c), P = m.map(up).map(p => guided(g, p, W, Hh, Math.round(Math.max(W, Hh) / 160), 1e-3));
  // normalise
  for(let i = 0; i < W * Hh; i++){ let t = 0; for(const p of P){ p[i] = Math.max(0, p[i]); t += p[i]; } if(t > 0) for(const p of P) p[i] /= t; }
  return { W, H: Hh, P, fg: P[0].map(v => 1 - v) };
}
export function grey(c){ const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, g = new Float32Array(c.width * c.height); for(let i = 0; i < g.length; i++) g[i] = (d[i * 4] * .299 + d[i * 4 + 1] * .587 + d[i * 4 + 2] * .114) / 255; return g; }
// He et al. guided filter (box filters via integral images)
export function guided(I, p, W, H, r, eps){
  const box = a => { const S = new Float64Array((W + 1) * (H + 1)); for(let y = 0; y < H; y++){ let row = 0; for(let x = 0; x < W; x++){ row += a[y * W + x]; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row; } }
    const o = new Float32Array(W * H); for(let y = 0; y < H; y++){ const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1); for(let x = 0; x < W; x++){ const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
      o[y * W + x] = (S[y1 * (W + 1) + x1] - S[y0 * (W + 1) + x1] - S[y1 * (W + 1) + x0] + S[y0 * (W + 1) + x0]) / ((y1 - y0) * (x1 - x0)); } } return o; };
  const n = W * H, Ip = new Float32Array(n), II = new Float32Array(n); for(let i = 0; i < n; i++){ Ip[i] = I[i] * p[i]; II[i] = I[i] * I[i]; }
  const mI = box(I), mp = box(p), mIp = box(Ip), mII = box(II), a = new Float32Array(n), b = new Float32Array(n);
  for(let i = 0; i < n; i++){ const v = mII[i] - mI[i] * mI[i], cv_ = mIp[i] - mI[i] * mp[i]; a[i] = cv_ / (v + eps); b[i] = mp[i] - a[i] * mI[i]; }
  const ma = box(a), mb = box(b), q = new Float32Array(n); for(let i = 0; i < n; i++) q[i] = Math.min(1, Math.max(0, ma[i] * I[i] + mb[i])); return q;
}
export async function analyseBase(url){
  const c = await loadImg(url, 1600), t0 = performance.now();
  const kp = await keypoints(c), t1 = performance.now(), seg = await classes(c), t2 = performance.now();
  return { c, kp, seg, ms: { kp: Math.round(t1 - t0), seg: Math.round(t2 - t1) } };
}

/* Daily Route · Style & Grooming avatar pipeline: the parts that don't touch Firestore (so they can be tested locally).
   prompts → Gemini (identity-preserving image generation/editing) → checks (face match, full body, one person, facing front)
   → studio 1024×1536 WebP + transparent cut-out + pose points for the 2D fallback. */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

export const W = 1024, H = 1536;                       // final portrait size
export const MAX_DOC = 880000;                         // a Firestore document holds ≤ 1 MiB; leave room for the other fields
export const MIN_SIM = +(process.env.AV_MIN_SIM || .5);      // face similarity needed for a new avatar (0–1)
export const TRY_SIM = +(process.env.AV_TRY_SIM || .55);     // face similarity a try-on must keep with the avatar
export const MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';

/* ---------- small helpers ---------- */
export const dataUrlToBuf = u => { const m = /^data:([^;]+);base64,(.*)$/s.exec(u || ''); return m ? { mime: m[1], buf: Buffer.from(m[2], 'base64') } : null; };
export const bufToDataUrl = (buf, mime) => `data:${mime};base64,${buf.toString('base64')}`;
export const ms = t0 => Date.now() - t0;
export const png = async buf => (await import('sharp')).default(buf).png().toBuffer();   // saved avatars are WebP; Gemini gets PNG

/* ---------- prompts ---------- */
const word = (n, words) => words[Math.max(0, Math.min(words.length - 1, Math.round(n) + 2))];
// p = job.p from the app: { gender, h, w, body, sh, wa, hp (-2..2), meas:{ch,wa,hp} cm, skinName, hairCName, hairName, hairLen, beardName }
export function bodyText(p){
  const g = p.gender === 'woman' ? 'woman' : p.gender === 'man' ? 'man' : 'person';
  const bits = [g];
  if(+p.h) bits.push(`${Math.round(+p.h)} cm tall`);
  if(+p.w) bits.push(`${Math.round(+p.w)} kg`);
  const type = { slim:'slim', regular:'average', athletic:'athletic', broad:'broad, solid', curvy:'curvy' }[p.body];
  if(type) bits.push(`${type} build`);
  if(+p.h && +p.w && !['athletic', 'broad'].includes(p.body)){ const bmi = +p.w / (+p.h / 100) ** 2; bits.push(bmi < 18.5 ? 'lean frame' : bmi < 25 ? 'healthy proportions' : bmi < 30 ? 'a little extra weight around the middle' : 'a heavier, fuller frame'); }
  const rel = [['sh', ['very narrow shoulders', 'narrow shoulders', '', 'broad shoulders', 'very broad shoulders']],
    ['wa', ['a very slim waist', 'a slim waist', '', 'a wider waist', 'a much wider waist']],
    ['hp', ['very narrow hips', 'narrow hips', '', 'wider hips', 'much wider hips']]];
  for(const [k, w] of rel){ const t = word(+p[k] || 0, w); if(t) bits.push(t); }
  const m = p.meas || {}, mm = [['ch', p.gender === 'woman' ? 'bust' : 'chest'], ['wa', 'waist'], ['hp', 'hips']].filter(([k]) => +m[k]).map(([k, n]) => `${n} ${Math.round(+m[k])} cm`);
  if(mm.length) bits.push(`measurements: ${mm.join(', ')}`);
  return bits.join(', ');
}
export function baseOutfit(p){
  return p.gender === 'woman'
    ? 'a plain fitted short-sleeved crew-neck top in soft heather grey and slim straight dark charcoal trousers, no logos, no jewellery, plain neutral flat shoes'
    : 'a plain fitted short-sleeved crew-neck t-shirt in soft heather grey and slim dark charcoal trousers, no logos, no accessories, plain neutral low sneakers';
}
export function avatarPrompt(p, i = 0, hasBody = false){
  const look = [p.skinName && `${p.skinName.toLowerCase()} skin tone exactly as in the photo`, p.hairName && `${p.hairName.toLowerCase()} hairstyle`, p.hairCName && `${p.hairCName.toLowerCase()} hair`,
    p.gender !== 'woman' && p.beardName && (/clean|shaven/i.test(p.beardName) ? 'clean shaven' : /beard|stubble|goatee|moustache|mustache/i.test(p.beardName) ? p.beardName.toLowerCase() : `${p.beardName.toLowerCase()} beard`)].filter(Boolean).join(', ');
  const vary = ['a calm, natural, relaxed expression', 'a soft, friendly hint of a smile', 'a confident, neutral expression'][i % 3];
  return `Create a photorealistic full-length studio photograph of the person shown in the reference photo${hasBody ? 's (image 1 is their face, image 2 is their full body)' : ''}.
IDENTITY: it must be exactly the same person — same face shape, eyes, eyebrows, nose, lips, ears, jawline, skin tone and texture, hairline and hair. ${look ? `Keep: ${look}.` : ''} Do not beautify, slim, age or change their ethnicity; they should instantly recognise themselves.
BODY: ${bodyText(p)}. Keep the body proportions true to this description${hasBody ? ' and to the full-body photo' : ''}.
POSE: standing naturally and facing the camera straight on, the whole body visible from the top of the head to the feet with a little empty space above the head and below the feet, arms relaxed and held slightly away from the body, hands open and relaxed, feet slightly apart, ${vary}.
CLOTHING: ${baseOutfit(p)}. Clothes fit cleanly so other garments can be tried on over them later.
BACKGROUND: an empty seamless studio backdrop, a smooth vertical gradient from light grey #E6E6E6 at the top to #D9D9D9 at the bottom. No props, no text, no logos, no watermark.
LIGHT: soft, even, diffused studio lighting from the front, no harsh shadows on the face, a gentle soft shadow on the floor under the feet.
CAMERA: portrait orientation, camera at chest height with an 85 mm lens, sharp focus, natural skin texture, true-to-life colours. Exactly one person in the picture.`;
}
// one try-on pass: dress the avatar in this group of garments
export function tryPrompt(group, nImg){
  let n = 1;   // image numbers follow only the garments that have a photo (run.mjs sends them in this order)
  const what = group.items.map(it => `${it.img ? `image ${++n}` : 'described'}: ${garmentText(it)}`).join('; ');
  const where = { onepiece:'as a complete outfit (one piece covering the top and the bottom)', bottom:'on the lower body, replacing the current trousers', top:'on the upper body, replacing the current top',
    outer:'as an outer layer worn open over the current top', shoes:'on the feet, replacing the current footwear (keep any accessories natural and small)' }[group.slot];
  return `Image 1 is a full-length studio photo of a person. ${nImg > 1 ? 'The other images show garments.' : ''} Dress the person in image 1 in these garments ${where}: ${what}.
Keep everything else exactly the same: the same face, identity, expression, hair, skin, body shape, hands, pose, framing, background, lighting and floor shadow. Do not change any other clothing.
Make the garment fit this body naturally, with realistic drape, folds and shadows, and keep its exact colour, pattern, fabric, buttons, prints and details. Output the full image at the same framing.`;
}
export const garmentText = it => [it.col && it.col.toLowerCase(), it.pat && it.pat !== 'solid' && it.pat, it.fab && it.fab.toLowerCase(), (it.sub || it.cat || 'garment').toLowerCase(), it.name && `("${it.name}")`].filter(Boolean).join(' ');
// try-on order: bottom → top → outerwear → shoes (+ accessories); a one-piece outfit is one pass
export function tryGroups(items){
  const slot = it => {
    const c = it.cat, s = it.sub || '';
    if(c === 'ethnic') return /Saree|Lehenga/.test(s) ? 'onepiece' : /Nehru/.test(s) ? 'outer' : /Dhoti|Mundu|Salwar/.test(s) ? 'bottom' : 'top';
    if(c === 'active') return /pants|shorts/i.test(s) ? 'bottom' : /shoe/i.test(s) ? 'shoes' : 'top';
    if(/dress|jumpsuit/i.test(s)) return 'onepiece';
    return ['top','bottom','shoes','outer'].includes(c) ? c : 'acc';
  };
  const by = {}; for(const it of items){ const s = slot(it); (by[s] ||= []).push(it); }
  // a kurta with its salwar/dhoti is a set: one pass
  if(by.top?.some(i => i.cat === 'ethnic') && by.bottom?.some(i => i.cat === 'ethnic')){ by.onepiece = [...(by.onepiece || []), ...by.top, ...by.bottom]; delete by.top; delete by.bottom; }
  const out = [];
  if(by.onepiece) out.push({ slot:'onepiece', items: by.onepiece.slice(0, 3) });
  for(const s of ['bottom','top','outer']) if(by[s] && !(by.onepiece && s !== 'outer')) out.push({ slot:s, items: by[s].slice(0, 1) });
  if(by.shoes || by.acc) out.push({ slot:'shoes', items: [...(by.shoes || []).slice(0, 1), ...(by.acc || []).slice(0, 2)] });
  return out;
}

/* ---------- Gemini ---------- */
let AI = null;
export async function gemini(images, prompt, { seed } = {}){
  if(!AI){ const { GoogleGenAI } = await import('@google/genai'); AI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }); }
  const parts = [...images.map(u => { const d = dataUrlToBuf(u); return { inlineData: { mimeType: d.mime, data: d.buf.toString('base64') } }; }), { text: prompt }];
  const config = { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '2:3', ...(/gemini-3/.test(MODEL) ? { imageSize: '2K' } : {}) }, ...(seed != null ? { seed } : {}) };
  const r = await AI.models.generateContent({ model: MODEL, contents: [{ role: 'user', parts }], config });
  const part = r.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
  if(!part){ const why = r.candidates?.[0]?.finishReason || r.promptFeedback?.blockReason || 'no image'; throw Object.assign(new Error(`Gemini returned no image (${why})`), { code: 'noimage', why }); }
  return Buffer.from(part.inlineData.data, 'base64');
}

/* ---------- face + body analysis (Human, on the runner's CPU) ---------- */
let HUMAN = null, TF = null;
export async function human(){
  if(HUMAN) return HUMAN;
  TF = await import('@tensorflow/tfjs-node');
  const M = require('@vladmandic/human'), Human = M.Human || M.default;
  HUMAN = new Human({ modelBasePath: 'file://' + path.join(here, 'node_modules/@vladmandic/human/models/'), backend: 'tensorflow', debug: false, cacheSensitivity: 0,
    face: { enabled: true, detector: { rotation: true, maxDetected: 4, minConfidence: .35, return: false }, mesh: { enabled: true }, iris: { enabled: true }, description: { enabled: true },
      emotion: { enabled: false }, antispoof: { enabled: false }, liveness: { enabled: false } },
    body: { enabled: true, modelPath: 'movenet-lightning.json', minConfidence: .2 }, hand: { enabled: false }, object: { enabled: false }, gesture: { enabled: false }, segmentation: { enabled: false } });
  await HUMAN.load(); return HUMAN;
}
export async function analyse(buf){
  const h = await human(), sharp = (await import('sharp')).default;
  const { data, info } = await sharp(buf).rotate().removeAlpha().resize({ width: 768, height: 1152, fit: 'inside' }).jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
  const t = TF.node.decodeImage(data, 3), r = await h.detect(t); TF.dispose(t);
  const faces = (r.face || []).filter(f => f.score > .4).sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3]);
  const kp = {}; for(const k of r.body?.[0]?.keypoints || []) if(k.score > .25) kp[k.part] = [k.position[0] / info.width, k.position[1] / info.height, k.score];
  return { w: info.width, h: info.height, faces, face: faces[0] || null, kp };
}
export const similarity = (a, b) => a?.embedding && b?.embedding ? HUMAN.match.similarity(a.embedding, b.embedding) : 0;
// checks for a generated full-body avatar (or try-on render)
export function checkResult(a, ref, minSim){
  const why = [];
  if(a.faces.length !== 1) why.push(a.faces.length ? 'more than one person' : 'no face found');
  const f = a.face, sim = f ? similarity(f, ref) : 0;
  if(f && sim < minSim) why.push(`face match ${sim.toFixed(2)} < ${minSim}`);
  if(f && Math.abs(f.rotation?.angle?.yaw || 0) > .45) why.push('not facing the camera');
  const k = a.kp, feet = (k.leftAnkle || k.rightAnkle), head = f ? f.box[1] / a.h : 0;
  if(!feet || Math.max(k.leftAnkle?.[1] || 0, k.rightAnkle?.[1] || 0) > .985) why.push('feet not visible');
  if(f && head < .005) why.push('top of the head cut off');
  if(k.leftHip && k.leftKnee && k.leftAnkle && !(k.leftHip[1] < k.leftKnee[1] && k.leftKnee[1] < k.leftAnkle[1])) why.push('not standing');
  return { ok: !why.length, sim: +sim.toFixed(3), why };
}
// pose points (0–1 of the image) used by the app to place clothes when a try-on render isn't available
export function poseOf(a){
  const p = {}, map = { n:'nose', ls:'leftShoulder', rs:'rightShoulder', le:'leftElbow', re:'rightElbow', lw:'leftWrist', rw:'rightWrist', lh:'leftHip', rh:'rightHip', lk:'leftKnee', rk:'rightKnee', la:'leftAnkle', ra:'rightAnkle' };
  for(const [k, n] of Object.entries(map)) if(a.kp[n]) p[k] = [+a.kp[n][0].toFixed(4), +a.kp[n][1].toFixed(4)];
  if(a.face){ const [x, y, w, h] = a.face.box; p.fb = [+(x / a.w).toFixed(4), +(y / a.h).toFixed(4), +(w / a.w).toFixed(4), +(h / a.h).toFixed(4)]; }
  return p;
}

/* ---------- images ---------- */
// the studio version: exactly 1024×1536, the model's output centred on the same grey gradient
export async function studio(buf){
  const sharp = (await import('sharp')).default;
  const grad = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#E6E6E6"/><stop offset="1" stop-color="#D9D9D9"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`);
  const img = await sharp(buf).rotate().removeAlpha().resize({ width: W, height: H, fit: 'contain', background: '#DFDFDF', kernel: 'lanczos3' }).toBuffer();
  return sharp(grad).composite([{ input: img }]).removeAlpha().toBuffer();
}
// background → transparent: flood fill from the border, comparing each pixel with its own row's backdrop colour
export async function cutout(buf){
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, n = w * h, bg = new Uint8Array(n), out = Buffer.alloc(n * 4);
  const row = new Float32Array(h * 3);
  for(let y = 0; y < h; y++){ let r = 0, g = 0, b = 0, c = 0; for(const x of [0, 1, 2, 3, w - 4, w - 3, w - 2, w - 1]){ const i = (y * w + x) * 3; r += data[i]; g += data[i + 1]; b += data[i + 2]; c++; } row[y * 3] = r / c; row[y * 3 + 1] = g / c; row[y * 3 + 2] = b / c; }
  const dist = p => { const y = (p / w) | 0, i = p * 3, j = y * 3; const dr = data[i] - row[j], dg = data[i + 1] - row[j + 1], db = data[i + 2] - row[j + 2]; return Math.sqrt(dr * dr + dg * dg + db * db); };
  const TOL = 22, st = [];
  for(let x = 0; x < w; x++){ st.push(x, (h - 1) * w + x); } for(let y = 0; y < h; y++){ st.push(y * w, y * w + w - 1); }
  for(const p of st) if(dist(p) < TOL) bg[p] = 1;
  const q = st.filter(p => bg[p]);
  while(q.length){ const p = q.pop(), x = p % w;
    for(const nb of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < n - w ? p + w : -1]) if(nb >= 0 && !bg[nb] && dist(nb) < TOL){ bg[nb] = 1; q.push(nb); } }
  // floor (bottom 16%): pale, colourless pixels joined to the backdrop are floor or its soft shadow, not the person
  const floor = Math.floor(h * .84), sat = p => { const i = p * 3, mx = Math.max(data[i], data[i + 1], data[i + 2]), mn = Math.min(data[i], data[i + 1], data[i + 2]); return [mx - mn, (mx + mn) / 2]; };
  const f = []; for(let p = floor * w; p < n; p++) if(bg[p]) f.push(p);
  while(f.length){ const p = f.pop(), x = p % w;
    for(const nb of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w >= floor * w ? p - w : -1, p < n - w ? p + w : -1]){ if(nb < 0 || bg[nb]) continue; const [s, l] = sat(nb); if(s < 14 && l > 150){ bg[nb] = 1; f.push(nb); } } }
  for(let p = 0; p < n; p++){
    const i = p * 3, o = p * 4; out[o] = data[i]; out[o + 1] = data[i + 1]; out[o + 2] = data[i + 2];
    if(bg[p]){ out[o + 3] = 0; continue; }
    const x = p % w; let e = 0; if(x > 0 && bg[p - 1]) e++; if(x < w - 1 && bg[p + 1]) e++; if(p >= w && bg[p - w]) e++; if(p < n - w && bg[p + w]) e++;
    out[o + 3] = e ? 255 - e * 48 : 255;     // feathered edge
  }
  const fg = n - bg.reduce((a, v) => a + v, 0);
  return { png: await sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(), share: fg / n };
}
// WebP data URL that fits in one Firestore document
export async function toDataUrl(buf, alpha = false){
  const sharp = (await import('sharp')).default;
  let img = sharp(buf), meta = await img.metadata(), width = meta.width;
  for(let i = 0; i < 8; i++){
    for(const q of [84, 76, 68, 60]){
      const out = await sharp(buf).resize({ width, withoutEnlargement: true }).webp({ quality: q, alphaQuality: alpha ? 80 : 100, effort: 5 }).toBuffer();
      const u = bufToDataUrl(out, 'image/webp'); if(u.length <= MAX_DOC) return u;
    }
    width = Math.round(width * .85);
  }
  throw new Error('image too large even after compression');
}
// what's sent to Gemini: ≤ 1280 px, JPEG (keeps requests small and fast)
export async function forUpload(dataUrl, max = 1280){
  const sharp = (await import('sharp')).default, d = dataUrlToBuf(dataUrl);
  const out = await sharp(d.buf).rotate().flatten({ background: '#DFDFDF' }).resize({ width: max, height: max, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  return bufToDataUrl(out, 'image/jpeg');
}

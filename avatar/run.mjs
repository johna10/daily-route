/* Daily Route · Style & Grooming avatar generator — runs on GitHub Actions every 5 minutes (.github/workflows/avatar.yml).

   The app never sees the Gemini key. It writes a request and this job does the work:
     users/{uid}/avph/{face|body}  = { d: data URL, at }     the photos (written by the app, readable only by that user)
     users/{uid}/avjobs/{id}       = { kind:'avatar'|'tryon', st:'queued', createdAt, p | ver,key,items }   a request
         → this job sets st 'working' → 'done' | 'failed', with res, err, ms, doneAt
     users/{uid}/avimg/{id}        = { d: WebP data URL, kind:'v'|'cut'|'try', job, at }   results (written only here)
     users/{uid}/avlim/{YYYY-MM-DD}= { av, tr }                daily counters (written only here; AV_DAY / TRY_DAY)
   Avatar: 3 variations from the face (+ full-body) photo, each checked against the face photo (face embeddings,
   MIN_SIM), full body, one person, facing front; failed ones are retried up to 2 times.
   Try-on: passes bottom → top → outerwear → shoes (one-piece outfits in one pass), each checked so the face stays the same.
   Every morning (05:00–12:00 local time) today's planned outfit is rendered on the active avatar, so the app shows it at once.

   Usage: node run.mjs            process everything that's waiting
          node run.mjs --check    only report whether there is work (sets work=true|false for GitHub Actions); queues morning renders
          node run.mjs --local face.jpg [body.jpg] --out dir [--mock]   run the image pipeline on local files (no Firestore)
   Needs env FIREBASE_SERVICE_ACCOUNT and GEMINI_API_KEY (GitHub repository secrets). Logs never contain photos, names or emails. */
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import * as L from './lib.mjs';

const args = process.argv.slice(2), CHECK = args.includes('--check'), LOCAL = args.includes('--local'), MOCK = args.includes('--mock');
const AV_DAY = +(process.env.AV_DAY || 10), TRY_DAY = +(process.env.TRY_DAY || 50), VARIANTS = 3, RETRIES = 2;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ---------- local test mode: the whole image pipeline on files, no Firestore ---------- */
if(LOCAL){
  const files = args.filter(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--out'), out = args[args.indexOf('--out') + 1] || 'out';
  mkdirSync(out, { recursive: true });
  const toUrl = f => L.bufToDataUrl(readFileSync(f), f.endsWith('.png') ? 'image/png' : 'image/jpeg');
  const face = await L.forUpload(toUrl(files[0]), 1024), body = files[1] ? await L.forUpload(toUrl(files[1])) : null;
  const p = { gender:'man', h:178, w:80, body:'athletic', sh:1, wa:0, hp:0, meas:{ ch:100 }, skinName:'Medium', hairCName:'Black', hairName:'Side part', beardName:'Full beard' };
  console.log('PROMPT:\n' + L.avatarPrompt(p, 0, !!body) + '\n');
  const ref = await L.analyse(L.dataUrlToBuf(face).buf); console.log('reference face found:', !!ref.face);
  const gen = MOCK ? L.dataUrlToBuf(body || face).buf : await L.gemini([face, body].filter(Boolean), L.avatarPrompt(p, 0, !!body));
  const t0 = Date.now(), st = await L.studio(gen), a = await L.analyse(st), chk = L.checkResult(a, ref.face, L.MIN_SIM), cut = await L.cutout(st);
  const u1 = await L.toDataUrl(st), u2 = await L.toDataUrl(cut.png, true);
  writeFileSync(`${out}/avatar.webp`, L.dataUrlToBuf(u1).buf); writeFileSync(`${out}/cutout.webp`, L.dataUrlToBuf(u2).buf);
  console.log('check:', JSON.stringify(chk), '| pose:', JSON.stringify(L.poseOf(a)), `| sizes ${Math.round(u1.length / 1024)}KB / ${Math.round(u2.length / 1024)}KB | foreground ${(cut.share * 100).toFixed(0)}% | ${L.ms(t0)}ms`);
  console.log('try-on passes for kurta+salwar+loafers:', JSON.stringify(L.tryGroups([{ cat:'ethnic', sub:'Kurta' }, { cat:'ethnic', sub:'Salwar' }, { cat:'shoes', sub:'Loafers' }]).map(g => g.slot)));
  console.log('try-on passes for jeans+tee+jacket+sneakers+watch:', JSON.stringify(L.tryGroups([{ cat:'top' }, { cat:'bottom' }, { cat:'outer' }, { cat:'shoes' }, { cat:'watch' }]).map(g => g.slot)));
  process.exit(0);
}

/* ---------- Firestore ---------- */
const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
const noWork = why => { console.log(`::notice::${why} — skipping until it is added (see avatar/README.md)`); if(process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'work=false\n'); process.exit(0); };
// the 5-minute check passes quietly until the secrets exist, so setting up doesn't flood the inbox with failed runs
if(!sa){ if(CHECK) noWork('The FIREBASE_SERVICE_ACCOUNT secret is not set'); console.error('FIREBASE_SERVICE_ACCOUNT is not set'); process.exit(1); }
if(CHECK && process.env.HAS_GEMINI === 'false') noWork('The GEMINI_API_KEY secret is not set');
const { initializeApp, cert } = await import('firebase-admin/app');
const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
const { getMessaging } = await import('firebase-admin/messaging');
initializeApp({ credential: cert(JSON.parse(sa)) });
const db = getFirestore();
const pad = n => String(n).padStart(2, '0');
const localNow = tz => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour }; };
const tzOf = async uref => { const tz = (await uref.collection('notify').doc('settings').get()).data()?.tz; try{ if(tz){ localNow(tz); return tz; } }catch{} return 'UTC'; };
const parseJ = d => { try{ return JSON.parse(d.data().j); }catch{ return null; } };
const newId = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-5);

// today's planned outfit on the active avatar, rendered before the user opens the app
async function queueMorning(uref){
  const av = (await uref.collection('style').doc('av').get()); if(!av.exists) return false;
  const a = parseJ(av); if(!a?.aiVer?.img) return false;
  const tz = await tzOf(uref), now = localNow(tz); if(now.hour < 5 || now.hour >= 12) return false;
  const pl = await uref.collection('style').doc(`pl_${now.date}`).get(); if(!pl.exists) return false;
  const items = [...(parseJ(pl)?.items || [])].filter(x => !String(x).startsWith('wl-')).sort(); if(!items.length) return false;
  const key = `${a.aiVer.img}|${items.join(',')}`.slice(0, 400);
  const seen = await uref.collection('avjobs').where('key', '==', key).limit(5).get();
  if(!seen.empty) return false;   // already rendered, waiting, or failed today (no automatic retry loop)
  await uref.collection('avjobs').doc(newId()).set({ kind:'tryon', st:'queued', createdAt: Date.now(), ver: a.aiVer.img, key, items, auto: true });
  log(`user ${uref.id.slice(0, 6)}…: queued this morning's outfit render`);
  return true;
}
async function waiting(uref){
  const q = await uref.collection('avjobs').where('st', 'in', ['queued', 'working']).limit(10).get();
  return q.docs.filter(d => d.data().st === 'queued' || Date.now() - (d.data().startedAt || 0) > 20 * 60e3);   // a run that died mid-way is picked up again
}

const users = await db.collection('users').listDocuments();
if(CHECK){
  let work = false;
  for(const u of users){ try{ if(await queueMorning(u)) work = true; if((await waiting(u)).length) work = true; }catch(e){ log(`user ${u.id.slice(0, 6)}… check failed: ${e.message}`); } }
  log(work ? 'work waiting' : 'nothing to do');
  if(process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `work=${work}\n`);
  process.exit(0);
}
if(!process.env.GEMINI_API_KEY){ console.error('GEMINI_API_KEY is not set'); process.exit(1); }

/* ---------- jobs ---------- */
async function take(uref, ref){
  const lim = uref.collection('avlim').doc(new Date().toISOString().slice(0, 10));
  return db.runTransaction(async tx => {
    const [j, l] = await Promise.all([tx.get(ref), tx.get(lim)]);
    const d = j.data(); if(!d) return null;
    const stale = d.st === 'working' && Date.now() - (d.startedAt || 0) > 20 * 60e3;
    if(d.st !== 'queued' && !stale) return null;
    if(stale && (d.tries || 0) >= 2){ tx.update(ref, { st:'failed', err:'It took too long. Please try again.', doneAt: Date.now() }); return null; }
    const k = d.kind === 'avatar' ? 'av' : 'tr', used = l.data()?.[k] || 0, max = k === 'av' ? AV_DAY : TRY_DAY;
    if(!stale && used >= max){ tx.update(ref, { st:'failed', err: k === 'av' ? `You've used today's ${max} avatar generations. Try again tomorrow.` : `Today's ${max} try-on renders are used up. Try again tomorrow.`, code:'limit', doneAt: Date.now() }); return null; }
    tx.update(ref, { st:'working', startedAt: Date.now(), tries: FieldValue.increment(1) });
    if(!stale) tx.set(lim, { [k]: used + 1, at: Date.now() }, { merge: true });
    return d;
  });
}
async function saveImg(uref, kind, job, dataUrl){
  // the user may have deleted their avatar data while this was running: then nothing is saved
  if(!(await uref.collection('avjobs').doc(job).get()).exists) throw Object.assign(new Error('request deleted meanwhile'), { gone: true });
  const id = newId(); await uref.collection('avimg').doc(id).set({ d: dataUrl, kind, job, at: Date.now() }); return id;
}
async function push(uref, title, body, url){
  const devs = (await uref.collection('devices').get()).docs.map(d => d.data().token).filter(Boolean);
  if(!devs.length) return;
  try{ await getMessaging().sendEachForMulticast({ tokens: devs, data: { title, body, url, tag: 'avatar' }, webpush: { headers: { Urgency: 'high', TTL: '21600' } } }); }catch(e){ log('push failed:', e.code || e.message); }
}
const friendly = e => e?.code === 'noimage' ? 'The image service declined these photos. Try a different, clearer photo.'
  : /API key|PERMISSION|403|401/i.test(e?.message || '') ? 'The avatar service is not set up correctly (API key). Check the GEMINI_API_KEY secret.'
  : /quota|429|RESOURCE_EXHAUSTED|billing/i.test(e?.message || '') ? 'The avatar service is busy or out of quota. Please try again later.'
  : 'Something went wrong while making your avatar. Please try again.';

async function doAvatar(uref, id, job){
  const [fd, bd] = await Promise.all(['face', 'body'].map(k => uref.collection('avph').doc(k).get()));
  if(!fd.exists) throw Object.assign(new Error('no face photo'), { user: 'Your face photo is missing. Add it in the Photos step.' });
  const face = await L.forUpload(fd.data().d, 1024), body = bd.exists ? await L.forUpload(bd.data().d) : null;
  const ref = await L.analyse(L.dataUrlToBuf(face).buf);
  if(!ref.face) throw Object.assign(new Error('no face in photo'), { user: "We couldn't find a face in your photo. Please use a clear, front-facing photo." });
  const kept = [], notes = []; let lastErr = null;
  for(let round = 0; round <= RETRIES && kept.length < VARIANTS; round++){
    const need = VARIANTS - kept.length;
    const outs = await Promise.allSettled(Array.from({ length: need }, (_, i) => (async () => {
      const t = Date.now(), seed = (round * 7 + i) * 101 + 13;
      const raw = await L.gemini([face, body].filter(Boolean), L.avatarPrompt(job.p || {}, kept.length + i, !!body), { seed });
      const st = await L.studio(raw), a = await L.analyse(st), chk = L.checkResult(a, ref.face, L.MIN_SIM);
      log(`  variation r${round}#${i}: ${chk.ok ? 'ok' : 'rejected'} sim=${chk.sim}${chk.why.length ? ' (' + chk.why.join('; ') + ')' : ''} ${L.ms(t)}ms`);
      return { st, a, chk };
    })()));
    for(const o of outs){ if(o.status === 'rejected'){ lastErr = o.reason; log('  generation error:', o.reason?.message); continue; }
      if(o.value.chk.ok) kept.push(o.value); else notes.push(...o.value.chk.why); }
  }
  if(!kept.length) throw Object.assign(lastErr || new Error('no result passed'), { user: lastErr ? friendly(lastErr) : "We couldn't get a close enough likeness this time. A sharper, well-lit, front-facing photo usually helps — try again." });
  kept.sort((a, b) => b.chk.sim - a.chk.sim);
  const res = [];
  for(const k of kept.slice(0, VARIANTS)){
    const cut = await L.cutout(k.st);
    res.push({ img: await saveImg(uref, 'v', id, await L.toDataUrl(k.st)), cut: await saveImg(uref, 'cut', id, await L.toDataUrl(cut.png, true)), sim: k.chk.sim, pose: L.poseOf(k.a) });
  }
  return { res };
}
async function doTryon(uref, id, job){
  const avd = await uref.collection('avimg').doc(job.ver).get();
  if(!avd.exists) throw Object.assign(new Error('avatar missing'), { user: 'Your avatar was deleted. Create it again first.' });
  let cur = L.dataUrlToBuf(avd.data().d).buf;
  const ref = await L.analyse(cur);
  const items = (await Promise.all((job.items || []).slice(0, 8).map(i => uref.collection('style').doc(`it_${i}`).get()))).filter(d => d.exists).map(parseJ).filter(Boolean);
  if(!items.length) throw Object.assign(new Error('no items'), { user: 'Those clothes are no longer in your closet.' });
  let sim = 1;
  for(const g of L.tryGroups(items)){
    const imgs = await Promise.all(g.items.filter(i => i.img).map(i => L.forUpload(i.img, 1024)));
    let done = false;
    for(let t = 0; t <= 1 && !done; t++){
      const t0 = Date.now(), raw = await L.gemini([L.bufToDataUrl(cur, 'image/png'), ...imgs], L.tryPrompt(g, 1 + imgs.length), { seed: 7 + t });
      const st = await L.studio(raw), a = await L.analyse(st), chk = L.checkResult(a, ref.face, L.TRY_SIM);
      log(`  pass ${g.slot}: ${chk.ok ? 'ok' : 'rejected'} sim=${chk.sim}${chk.why.length ? ' (' + chk.why.join('; ') + ')' : ''} ${L.ms(t0)}ms`);
      if(chk.ok){ cur = st; sim = Math.min(sim, chk.sim); done = true; }
    }
    if(!done) throw Object.assign(new Error(`pass ${g.slot} failed`), { user: "This outfit couldn't be rendered without changing your look. Showing the quick preview instead." });
  }
  return { res: [{ img: await saveImg(uref, 'try', id, await L.toDataUrl(cur)), sim: +sim.toFixed(3) }] };
}

let n = 0, failed = 0;
for(const u of users){
  let jobs; try{ jobs = await waiting(u); }catch(e){ log(`user ${u.id.slice(0, 6)}… failed to read jobs: ${e.message}`); continue; }
  for(const d of jobs.sort((a, b) => (a.data().kind === 'avatar' ? 0 : 1) - (b.data().kind === 'avatar' ? 0 : 1))){
    const job = await take(u, d.ref); if(!job) continue;
    const t0 = Date.now(); n++;
    log(`user ${u.id.slice(0, 6)}… job ${d.id}: ${job.kind}${job.auto ? ' (morning)' : ''}`);
    try{
      const r = job.kind === 'avatar' ? await doAvatar(u, d.id, job) : await doTryon(u, d.id, job);
      await d.ref.update({ st:'done', ...r, ms: L.ms(t0), doneAt: Date.now(), model: L.MODEL });
      log(`  done in ${(L.ms(t0) / 1000).toFixed(1)}s, ${r.res.length} image(s)`);
      if(job.kind === 'avatar') await push(u, '✨ Your avatar is ready', `${r.res.length} looks to choose from — pick the one most like you.`, '/#g-me');
    }catch(e){
      if(e.gone){ log('  request was deleted meanwhile, nothing saved'); continue; }
      failed++; log(`  FAILED after ${(L.ms(t0) / 1000).toFixed(1)}s: ${e.message}`);
      await d.ref.update({ st:'failed', err: e.user || friendly(e), ms: L.ms(t0), doneAt: Date.now() }).catch(() => {});
      if(job.kind === 'avatar') await push(u, "Your avatar couldn't be made", e.user || friendly(e), '/#g-me');
    }
  }
}
log(`done · ${users.length} user(s) checked · ${n} job(s)${failed ? ` · ${failed} failed` : ''}`);
process.exit(0);

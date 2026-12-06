/* Daily Route notifier — sends push notifications for free.
   Runs every 30 minutes on GitHub Actions (.github/workflows/notify.yml), reads Firestore with the
   Admin SDK and sends through Firebase Cloud Messaging. Both are free on Firebase's Spark plan.

   Settings are per area: users/{uid}/notify/settings = { v:2, tz, r, f, l, p, s, g }, each block
   { on, at:'HH:MM', days:[0-6], ...options } (old single-sheet docs are converted by norm(), like ntSet() in the app).
   For every user with at least one area on and at least one device, each area sends its own message at its own time,
   on the days picked:
     • r Daily Routine: each chosen habit (r.hab) at its start time (r.mode 'start') or its custom time (r.ct, mode 'custom'),
       skipped if already ticked; plus an optional evening catch-up (r.sum) at r.at of habits not ticked yet.
     • f Finance: repeating bills coming up (0/1/3/7 days ahead) and yesterday's spending summary.
       Budget alerts (80% / 100%, once per budget per level per month) are checked on every run from 08:00 to 22:00.
     • l Lifetime Goals: milestones ending within a day or overdue, goals due within 1/3/7/14 days or overdue.
     • p Project & Business: tasks due within 0–3 days and overdue tasks.
     • s Skill Up: daily learning goal left, streak at risk, skills with no sessions lately.
     • g Style & Grooming: today's outfit (the saved plan, or a new one picked by the same rules as the app and saved
       so the app shows the same look), events today / 1–3 days ahead, haircut / beard trim due, products expiring or low.
   What was sent is remembered in users/{uid}/notify/log, so nothing repeats.

   Usage: node send.mjs            normal run
          node send.mjs --dry      print instead of sending (and don't write the log)
          node send.mjs --test     send one test notification to every enabled device
   Needs env FIREBASE_SERVICE_ACCOUNT = the service-account JSON (a GitHub Actions secret). */
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const DRY = process.argv.includes('--dry'), TEST = process.argv.includes('--test');
const WINDOW = 180;
const HWIN = 90;      // same for a single habit's reminder: later than this it's no longer useful   // minutes after a slot's time in which it may still be sent (GitHub cron runs can be late)

const sa = process.env.FIREBASE_SERVICE_ACCOUNT;
if(!sa){
  // scheduled runs pass quietly until the secret is added (no failed-run e-mail every 30 minutes); a run started by hand still fails
  if(process.env.GITHUB_EVENT_NAME === 'schedule'){ console.log('::notice::The FIREBASE_SERVICE_ACCOUNT secret is not set — skipping until it is added (see notifier/README.md)'); process.exit(0); }
  console.error('FIREBASE_SERVICE_ACCOUNT is not set'); process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(sa)) });
const db = getFirestore(), fcm = getMessaging();

/* ---------- dates (plain 'YYYY-MM-DD' strings, computed in UTC so no machine time zone leaks in) ---------- */
const pad = n => String(n).padStart(2, '0');
const key = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const kDate = k => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (k, n) => { const d = kDate(k); d.setUTCDate(d.getUTCDate() + n); return key(d); };
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();   // m = 1..12
const mins = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
function localNow(tz){
  let f; try{ f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }); }
  catch{ f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }); }
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const shortDate = k => { const d = kDate(k); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`; };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/* ---------- finance (same rules as the app's budgetWarn / occ) ---------- */
const DEF_ACCTS = [{ id:'bank' }, { id:'cash' }, { id:'upi' }, { id:'card' }];
function occ(r, n){
  if(r.freq === 'o') return n ? '9999-12-31' : r.start;   // one-off future entry
  const [y, m, d] = r.start.split('-').map(Number);
  if(r.freq === 'd' || r.freq === 'w') return key(new Date(Date.UTC(y, m - 1, d + (r.freq === 'd' ? n : 7 * n))));
  const mo = (m - 1) + (r.freq === 'm' ? n : 12 * n), yy = y + Math.floor(mo / 12), mm = mo % 12;
  return key(new Date(Date.UTC(yy, mm, Math.min(d, dim(yy, mm + 1)))));
}
function occBetween(r, after, upto){
  const out = [];
  for(let n = 0; n < 6000; n++){ const k = occ(r, n); if(k > upto) break; if(k > after) out.push(k); }
  return out;
}
function moneyFmt(cur){
  let f; try{ f = new Intl.NumberFormat(cur === 'INR' ? 'en-IN' : 'en-US', { style:'currency', currency: cur, maximumFractionDigits: 0 }); }
  catch{ f = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }); }
  return v => f.format(Math.round(v));
}
// budget = default for every month, mb = { 'YYYY-MM': n } a month's own budget, yb = { 'YYYY': n } yearly (same as the app's monthBud / yearBud)
const monthBud = (src, ym) => +src?.mb?.[ym] || +src?.budget || 0;
const yearBud = (src, y) => +src?.yb?.[y] || 0;
// every budget check: [limit, category|null, bank id|null, name, key, period prefix]   (txns = this year so far)
function budgetAlerts(fin, txns, ym, log, set, day){
  const banks = fin.banks?.length ? fin.banks : [{ id:'main', n:'My Bank' }];
  const accts = fin.accts?.length ? fin.accts : DEF_ACCTS;
  const acctOf = t => (accts.some(a => a.id === t.acct) ? t.acct : accts[0].id);
  const bankOf = id => { const a = accts.find(x => x.id === id); return a && banks.some(b => b.id === a.b) ? a.b : banks[0].id; };
  const M = MONTHS[+ym.slice(5) - 1], Y = ym.slice(0, 4), money = moneyFmt(fin.currency || 'INR'), multi = banks.length > 1;
  // [limit, category, bank, name, log key, period prefix, kind]
  const checks = [[monthBud(fin, ym), null, null, `${multi ? 'overall ' : ''}${M} budget`, 'all', ym, 'bm'], [yearBud(fin, Y), null, null, `${multi ? 'overall ' : ''}${Y} budget`, 'y/all', Y + '-', 'by'],
    ...Object.entries(fin.cb || {}).map(([c, l]) => [l, c, null, `${c} budget`, `all/${c}`, ym, 'bc'])];
  for(const b of banks){
    checks.push([monthBud(b, ym), null, b.id, `${b.n} ${M} budget`, b.id, ym, 'bm'], [yearBud(b, Y), null, b.id, `${b.n} ${Y} budget`, `y/${b.id}`, Y + '-', 'by']);
    for(const [c, l] of Object.entries(b.cb || {})) checks.push([l, c, b.id, `${b.n} ${c} budget`, `${b.id}/${c}`, ym, 'bc']);
  }
  const LV = set.lv, days = dim(+Y, +ym.slice(5));
  const old = v => v === 1 ? 80 : v === 2 ? 100 : v || 0;   // logs from before levels were picked stored 1 = 80%, 2 = 100%
  const out = [], lv = { ...(log.b || {}) };
  for(const [l, c, bid, name, k, per, kind] of checks){
    const lim = +l; if(!(lim > 0) || !set[kind]) continue;
    const spent = txns.reduce((a, t) => a + (t.type === 'out' && t.date.startsWith(per) && (!c || t.cat === c) && (!bid || bankOf(acctOf(t)) === bid) ? t.amount : 0), 0);
    const lvl = LV.filter(p => spent >= lim * p / 100).pop() || 0, lk = `${per === ym ? ym : Y}|${k}`;   // yearly levels are kept for the whole year
    if(lvl > old(lv[lk])){
      lv[lk] = lvl;
      out.push({ tag:`b-${lk}`, body: lvl >= 100 ? (spent > lim ? `Over your ${name} by ${money(spent - lim)}` : `You've used all of your ${name}`) : `${Math.round(spent / lim * 100)}% of your ${name} used · ${money(lim - spent)} left` });
    }
    // pace: from the 7th, once a month, when spending at today's daily rate would end the month over budget
    if(set.pace && kind === 'bm' && !c && day >= 7 && spent < lim && !lv[`${ym}|pace/${k}`]){
      const proj = spent / day * days;
      if(proj > lim){ lv[`${ym}|pace/${k}`] = 1; out.push({ tag:`b-${ym}|pace/${k}`, body:`🔮 At this pace you'll spend about ${money(proj)} this month — ${money(proj - lim)} over your ${name}. ${money(lim - spent)} left for ${days - day} days.` }); }
    }
  }
  // keep only this month's levels so the log stays small
  for(const k of Object.keys(lv)) if(!k.startsWith(ym) && !k.startsWith(Y + '|')) delete lv[k];
  return { out, lv };
}

/* ---------- settings (same shape and defaults as NT_AREAS / ntSet() in public/index.html) ---------- */
const ALL = [0, 1, 2, 3, 4, 5, 6];
const AREAS = {
  r:{ at:'21:00', def:{ list:true, sum:true, mode:'start', hab:null, ct:{} } },
  f:{ at:'09:00', def:{ bills:true, pend:true, sum:false, rep:true, budget:true, bm:true, by:true, bc:true, lv:[80, 100], pace:false, ahead:1 } },
  l:{ at:'08:00', def:{ ms:true, goals:true, ahead:3 } },
  p:{ at:'08:00', def:{ due:true, late:true, ahead:0 } },
  s:{ at:'19:00', def:{ goal:true, streak:true, idle:true, ahead:7 } },
  g:{ at:'07:00', def:{ outfit:true, event:true, hair:true, prod:true, ahead:1 } },
};
const isHm = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const LVS = [50, 80, 90, 100];
const area = (k, raw) => { const A = AREAS[k], o = { on:false, at:A.at, days:ALL, ...A.def, ...(raw || {}) };
  if(k === 'f'){ const lv = Array.isArray(o.lv) ? o.lv.filter(v => LVS.includes(v)).sort((a, b) => a - b) : []; o.lv = lv.length ? lv : [80, 100]; }
  return { ...o, on:!!o.on, at: isHm(o.at) ? o.at : A.at, days: Array.isArray(o.days) ? o.days : ALL }; };
function norm(s){
  if(s.v === 2) return { tz:s.tz, r:area('r', s.r), f:area('f', s.f), l:area('l', s.l), p:area('p', s.p), s:area('s', s.s), g:area('g', s.g) };
  const on = !!s.on, am = isHm(s.am) ? s.am : undefined;   // old single-sheet settings
  return { tz:s.tz, r:area('r', { on: on && s.habits !== false, at: isHm(s.pm) ? s.pm : undefined }),
    f:area('f', { on: on && (s.budget !== false || s.bills !== false), at: am, budget: s.budget !== false, bills: s.bills !== false }),
    l:area('l', { on: on && s.life !== false, at: am }), p:area('p', { on: on && s.tasks !== false, at: am }), s:area('s', {}), g:area('g', {}) };
}

/* ---------- what to say, one message per area ---------- */
async function routine(uref, now, set){
  const habits = (await uref.collection('habits').get()).docs.map(d => ({ id:d.id, ...d.data() })).filter(h => !h.archivedYm)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if(!habits.length) return null;
  const ticks = (await uref.collection('months').doc(now.date.slice(0, 7)).get()).data()?.ticks || {}, day = String(+now.date.slice(8));
  const left = habits.filter(h => ticks[h.id]?.[day] !== 1);
  if(!left.length) return null;
  const done = habits.length - left.length;
  return { title: done ? `🔥 ${left.length} of ${habits.length} habits left today` : `🔥 Your route is waiting · ${habits.length} habits`,
           body: set.list ? left.slice(0, 4).map(h => `${h.icon || ''} ${h.name}`.trim()).join(' · ') + (left.length > 4 ? ` +${left.length - 4} more` : '')
                          : `Tick them off before the day ends.`,
           url:'/#home', tag:'r' };
}
// the daily Finance update (same rules as ntFinMsg() in public/index.html)
const rTxId = (rid, k) => `r${rid}${k.replace(/-/g, '')}`;
async function finance(uref, now, set, fin, money){
  const today = now.date, lines = [], ym = today.slice(0, 7), Y = today.slice(0, 4), M = MONTHS[+ym.slice(5) - 1];
  const fmt = k => k === today ? 'today' : k === addDays(today, 1) ? 'tomorrow' : 'on ' + shortDate(k);
  let recur = null, done = null;
  const rules = async () => recur ??= (await uref.collection('recur').get()).docs.map(d => ({ id:d.id, ...d.data() })).filter(r => !r.paused && r.start);
  // planned rules (end date set) and one-offs: every date up to `upto` that isn't ticked or skipped
  const pending = async upto => {
    const out = [];
    for(const r of await rules()) if(r.end){
      const skip = new Set(r.skip || []);
      for(const k of occBetween(r, r.last || addDays(r.start, -1), r.end < upto ? r.end : upto)) if(!skip.has(k)) out.push({ r, k });
    }
    if(done == null){   // which of them are already ticked (their entry has the id rTxId)
      const ids = [...new Set(out.map(x => rTxId(x.r.id, x.k)))].slice(0, 300);
      done = new Set(ids.length ? (await db.getAll(...ids.map(id => uref.collection('txns').doc(id)))).filter(d => d.exists).map(d => d.id) : []);
    }
    return out.filter(x => !done.has(rTxId(x.r.id, x.k)));
  };
  const horizon = addDays(today, Math.max(set.ahead || 0, 0));
  if(set.bills){
    const upto = horizon, due = [];
    for(const r of await rules()) if(!r.end) for(const k of occBetween(r, addDays(today, -1), upto)) due.push({ r, k });
    for(const x of await pending(upto)) if(set.pend ? x.k > today : x.k >= today) due.push(x);   // due-today planned ones are under "to confirm"
    due.sort((a, b) => a.k.localeCompare(b.k));
    if(due.length) lines.push(`🧾 ${due.slice(0, 4).map(({ r, k }) => `${r.note || r.cat} ${money(r.amount)} ${fmt(k)}`).join(' · ')}${due.length > 4 ? ` +${due.length - 4} more` : ''}`);
  }
  if(set.pend){
    const late = (await pending(horizon)).filter(x => x.k <= today).sort((a, b) => a.k.localeCompare(b.k));
    if(late.length) lines.push(`✅ ${late.length} ${late.length === 1 ? 'entry' : 'entries'} to confirm: ${late.slice(0, 3).map(({ r, k }) => `${r.note || r.cat} ${money(r.amount)} (${shortDate(k)})`).join(' · ')}${late.length > 3 ? ` +${late.length - 3} more` : ''}`);
  }
  if(set.sum || (set.rep && today.endsWith('-01'))){
    const pm = addDays(`${ym}-01`, -1).slice(0, 7), cands = [];
    if(set.sum) cands.push(yearBud(fin, Y) ? `${Y}-01-01` : `${ym}-01`, addDays(today, -1));   // year so far (if a yearly budget) and yesterday
    if(set.rep && today.endsWith('-01')) cands.push(`${pm}-01`);                              // last month for the report
    const lo = cands.sort()[0];
    const txns = (await uref.collection('txns').where('date', '>=', lo).where('date', '<=', `${ym}-31`).get()).docs.map(d => d.data());
    const out = p => txns.reduce((a, t) => a + (t.type === 'out' && p(t) ? t.amount : 0), 0), inc = p => txns.reduce((a, t) => a + (t.type === 'in' && p(t) ? t.amount : 0), 0);
    if(set.sum){
      const y = addDays(today, -1), sy = out(t => t.date === y), sm = out(t => t.date.startsWith(ym)), sY = out(t => t.date.startsWith(Y)), lm = monthBud(fin, ym), ly = yearBud(fin, Y);
      lines.push(`📊 Spent ${money(sy)} yesterday · ${lm ? (sm > lm ? `${money(sm - lm)} over ${M}'s budget` : `${money(lm - sm)} left in ${M}`) : `${money(sm)} this month`}${ly ? ` · ${sY > ly ? money(sY - ly) + ' over' : money(ly - sY) + ' left'} for ${Y}` : ''}`);
    }
    if(set.rep && today.endsWith('-01')){
      const p = t => t.date.startsWith(pm), so = out(p), si = inc(p), lb = monthBud(fin, pm);
      lines.push(`📅 ${MONTHS[+pm.slice(5) - 1]}: spent ${money(so)}${lb ? ` of ${money(lb)} (${so > lb ? money(so - lb) + ' over' : money(lb - so) + ' under'})` : ''} · income ${money(si)} · saved ${money(si - so)}`);
    }
  }
  return lines.length ? { title:'💰 Your money today', body: lines.join('\n'), url:'/#f-home', tag:'f' } : null;
}
async function life(uref, now, set){
  const today = now.date, tomorrow = addDays(today, 1), nowStr = `${today}T${now.time}`, soon = `${tomorrow}T${now.time}`;
  const flat = l => (l || []).flatMap(m => [m, ...flat(m.c)]);
  let late = 0; const ending = [], goals = [];
  for(const d of (await uref.collection('life').get()).docs){
    const g = d.data(); if(g.done != null) continue;
    if(set.ms) for(const m of flat(g.ms)){ if(m.d || !m.e) continue; if(m.e < nowStr) late++; else if(m.e <= soon) ending.push(m.n); }
    if(set.goals && g.due && g.due <= addDays(today, set.ahead)) goals.push(g.due < today ? `${g.name} (overdue)` : g.due === today ? `${g.name} (today)` : `${g.name} (${shortDate(g.due)})`);
  }
  const bits = [];
  if(ending.length) bits.push(`${ending.slice(0, 2).join(', ')}${ending.length > 2 ? ` +${ending.length - 2}` : ''} ending soon`);
  if(late) bits.push(`${plural(late, 'milestone')} overdue`);
  if(goals.length) bits.push(`goal due: ${goals.slice(0, 2).join(', ')}${goals.length > 2 ? ` +${goals.length - 2}` : ''}`);
  return bits.length ? { title:'🎯 Your goals today', body: bits.join(' · '), url:'/#l-home', tag:'l' } : null;
}
async function tasks(uref, now, set){
  const today = now.date, upto = addDays(today, set.ahead);
  const pm = (await uref.collection('pm').where('k', 'in', ['t', 'pr']).get()).docs.map(d => d.data());
  const parse = x => { try{ return JSON.parse(x.j); }catch{ return null; } };
  const archived = new Set(pm.filter(x => x.k === 'pr').map(parse).filter(p => p?.archived).map(p => p.id));
  const open = pm.filter(x => x.k === 't').map(parse).filter(t => t && t.status !== 'done' && t.due && !archived.has(t.pid));
  const due = set.due ? open.filter(t => t.due >= today && t.due <= upto) : [], late = set.late ? open.filter(t => t.due < today) : [];
  const when = set.ahead === 0 ? 'today' : set.ahead === 1 ? 'by tomorrow' : `within ${set.ahead} days`;
  const bits = [];
  if(due.length) bits.push(`${plural(due.length, 'task')} due ${when}${due.length <= 2 ? ': ' + due.map(t => t.title).join(', ') : ''}`);
  if(late.length) bits.push(`${late.length} overdue`);
  return bits.length ? { title:'📋 Your tasks today', body: bits.join(' · '), url:'/#pm', tag:'p' } : null;
}

// Skill Up (mirror of skStreak / skCfg in public/index.html): goal left today, streak at risk, quiet skills
async function skillUp(uref, now, set){
  const cfg = { goal:60, min:15, ...((await uref.collection('scfg').doc('settings').get()).data() || {}) };
  const skills = (await uref.collection('skills').get()).docs.map(d => ({ id:d.id, ...d.data() })).filter(s => s.st === 'active');
  if(!skills.length) return null;
  const from = addDays(now.date, -Math.max(400, set.ahead + 1));
  const sess = (await uref.collection('sessions').where('date', '>=', from).get()).docs.map(d => d.data()).filter(x => x.type !== 'break');
  const day = new Map(); for(const x of sess) day.set(x.date, (day.get(x.date) || 0) + (x.min || 0));
  const today = day.get(now.date) || 0, hm = m => m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ' ' + (m % 60) + 'm' : ''}` : `${m}m`;
  let k = addDays(now.date, -1), streak = 0; while((day.get(k) || 0) >= cfg.min){ streak++; k = addDays(k, -1); }
  const bits = [];
  if(set.goal && today < cfg.goal) bits.push(today ? `${hm(cfg.goal - today)} left of your ${hm(cfg.goal)} goal` : `nothing logged yet · goal ${hm(cfg.goal)}`);
  if(set.streak && streak && today < cfg.min) bits.push(`🔥 learn ${cfg.min} min to keep your ${plural(streak, 'day')} streak`);
  if(set.idle){
    const quiet = skills.map(s => { const l = sess.filter(x => x.sid === s.id).map(x => x.date).sort().pop(); return [s.name, l ? Math.round((kDate(now.date) - kDate(l)) / 864e5) : null]; })
      .filter(([, d]) => d != null && d >= set.ahead).sort((a, b) => b[1] - a[1]);
    if(quiet.length) bits.push(`${quiet.slice(0, 2).map(([n, d]) => `${n} quiet for ${d} days`).join(', ')}${quiet.length > 2 ? ` +${quiet.length - 2}` : ''}`);
  }
  return bits.length ? { title:'🧠 Time to learn', body: bits.join(' · '), url:'/#s-home', tag:'s' } : null;
}

/* ---------- Style & Grooming: outfit rules (mirror of gSlot / gFull / gHash / gRng / gSeason / gGen in public/index.html) ---------- */
const G_NEUTRAL = new Set(['Black','White','Grey','Charcoal','Navy','Beige','Cream','Khaki','Brown','Tan','Denim','Olive','Silver']);
const G_OCC = [['work','Work','💼',4],['casual','Casual','☕',2],['gym','Gym','🏋️',1],['party','Party','🎉',3],['formal','Formal','🎩',5],['trad','Traditional','🪔',4],['date','Date','🌹',3]];
const gOcc = id => G_OCC.find(o => o[0] === id) || G_OCC[1];
function gSlot(it){
  const c = it.cat, s = it.sub || '';
  if(['top','bottom','shoes','outer','watch','bag'].includes(c)) return c;
  if(c === 'ethnic') return /Nehru/.test(s) ? 'outer' : /Dhoti|Mundu|Salwar/.test(s) ? 'bottom' : 'top';
  if(c === 'active') return /pants|shorts/i.test(s) ? 'bottom' : /shoe/i.test(s) ? 'shoes' : 'top';
  return 'acc';
}
const gFull = it => it.cat === 'ethnic' && /Saree|Lehenga/.test(it.sub || '');
const gHash = s => { let h = 2166136261; for(let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
const gRng = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
function gSeason(date, wx){
  if(wx){ if(wx.r >= 60) return 'monsoon'; if(wx.t >= 27) return 'summer'; if(wx.t <= 18) return 'winter'; }
  const m = +date.slice(5, 7); return m >= 3 && m <= 5 ? 'summer' : m >= 6 && m <= 9 ? 'monsoon' : 'winter';
}
function gGen(items, o){
  const rnd = gRng(gHash(`${o.date}|${o.occ}|${o.seed || 0}`)), T = gOcc(o.occ)[3], seas = gSeason(o.date, o.wx);
  const ok = items.filter(i => (i.st || 'ok') === 'ok');
  const since = id => { const l = o.recent?.get(id); return l ? Math.round((Date.parse(o.date) - Date.parse(l)) / 864e5) : 999; };
  const pick = (o.lock || []).map(id => items.find(i => i.id === id)).filter(Boolean);
  const has = s => pick.some(i => gSlot(i) === s || (s === 'bottom' && gFull(i)));
  const fit = (i, lv) => {
    const oc = i.occ || [];
    if(lv >= 1 && oc.length && !oc.includes(o.occ)) return false;
    if(lv >= 1 && Math.abs((+i.form || 3) - T) > (lv >= 2 ? 1 : 2)) return false;
    if(lv >= 2 && i.seas?.length && !i.seas.includes('all') && !i.seas.includes(seas)) return false;
    if(lv >= 2 && since(i.id) < (o.avoid ?? 7)) return false;
    return true;
  };
  const goes = i => (G_NEUTRAL.has(i.col) || !pick.some(p => !G_NEUTRAL.has(p.col))) && (!i.pat || i.pat === 'solid' || !pick.some(p => p.pat && p.pat !== 'solid'));
  const w = i => (1 + (i.fav ? 1.5 : 0) + 1.5 / (1 + (+i.wc || 0))) * (1 + Math.min(30, since(i.id)) / 30)
    * (o.occ === 'trad' && i.cat === 'ethnic' ? 5 : 1) * (o.occ === 'gym' && i.cat === 'active' ? 5 : 1) * (o.occ !== 'gym' && i.cat === 'active' ? .2 : 1);
  const choose = slot => {
    const pool = ok.filter(i => gSlot(i) === slot && !pick.includes(i));
    for(const lv of [2, 1, 0]) for(const col of [true, false]){
      const c = pool.filter(i => fit(i, lv) && (!col || goes(i)));
      if(!c.length) continue;
      let r = rnd() * c.reduce((a, i) => a + w(i), 0);
      for(const i of c){ r -= w(i); if(r <= 0) return i; }
      return c[c.length - 1];
    }
    return null;
  };
  for(const s of ['top','bottom','shoes']){ if(has(s) || (s === 'bottom' && pick.some(gFull))) continue; const i = choose(s); if(i) pick.push(i); }
  const cold = o.wx ? (o.wx.t < 18 || o.wx.r >= 60) : seas === 'winter', bare = pick.some(i => /Shorts|Skirt/.test(i.sub || ''));
  if(o.outer !== false && !has('outer') && !pick.some(gFull) && !bare && (cold || (T >= 4 && rnd() < .5))){ const i = choose('outer'); if(i) pick.push(i); }
  if(o.acc !== false){
    if(!has('watch') && rnd() < .75){ const i = choose('watch'); if(i) pick.push(i); }
    if(!has('bag') && (o.occ === 'work' || o.occ === 'gym' || o.occ === 'party') && rnd() < .6){ const i = choose('bag'); if(i) pick.push(i); }
  }
  return pick.map(i => i.id);
}
// today's weather from Open-Meteo (free, no key) at the rounded location saved in the style settings (cfg.loc)
async function gWeather(loc, date){
  if(!loc || typeof loc.lat !== 'number' || typeof loc.lon !== 'number') return null;
  try{
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`);
    if(!r.ok) return null; const d = (await r.json()).daily, i = d.time.indexOf(date); if(i < 0) return null;
    return { t: Math.round((d.temperature_2m_max[i] + d.temperature_2m_min[i]) / 2), r: d.precipitation_probability_max?.[i] ?? 0, c: d.weather_code?.[i] };
  }catch{ return null; }
}
const gWxIcon = c => c == null ? '🌤️' : c === 0 ? '☀️' : c <= 2 ? '🌤️' : c === 3 ? '☁️' : c <= 48 ? '🌫️' : c <= 67 ? '🌧️' : c <= 77 ? '❄️' : c <= 82 ? '🌦️' : '⛈️';
const gItemName = i => !i.col || i.name.toLowerCase().includes(i.col.toLowerCase()) ? i.name : `${i.col} ${i.name[0].toLowerCase()}${i.name.slice(1)}`;

// Style & Grooming (mirror of gPlan / gEnsureToday / gNextCut / gProdAlert in public/index.html)
async function style(uref, now, set){
  const docs = (await uref.collection('style').get()).docs, G = { it:[], cb:[], lg:[], pl:[], ev:[], hc:[], pr:[], cfg:{}, refs:{} };
  for(const d of docs){ let r; try{ r = JSON.parse(d.data().j); }catch{ continue; } const k = d.data().k;
    if(k === 'cfg') G.cfg = r || {}; else if(Array.isArray(G[k])) G[k].push(r); }
  const cfg = { occ:'work', avoid:7, cutEvery:28, trim:7, outer:true, acc:true, ...G.cfg }, t = now.date, bits = [];
  let title = '👔 Style & Grooming';
  const ev = G.ev.filter(e => e.date === t).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
  if(set.outfit && G.it.length){
    let p = G.pl.find(x => x.id === t);
    if(!p){
      if(ev && (ev.cb || ev.items?.length)) p = { id:t, date:t, items: ev.cb ? (G.cb.find(c => c.id === ev.cb)?.items || []) : ev.items, lock:[], occ: ev.occ || 'party', st:'planned', seed:0 };
      else {
        const dw = kDate(t).getUTCDay(), occ = ev?.occ || cfg.days?.[dw] || (dw === 0 || dw === 6 ? 'casual' : cfg.occ || 'work');
        const recent = new Map(); for(const i of G.it) if(i.lw) recent.set(i.id, i.lw);
        for(const l of G.lg) for(const id of l.items || []) if(!recent.get(id) || recent.get(id) < l.date) recent.set(id, l.date);
        const wx = await gWeather(cfg.loc, t);
        p = { id:t, date:t, items: gGen(G.it, { date:t, occ, wx, lock:[], avoid:cfg.avoid, seed:0, outer:cfg.outer, acc:cfg.acc, recent }), lock:[], occ, st:'planned', seed:0 };
        p.wx = wx;
      }
      // save it so the app shows the same look this morning
      if(p.items.length && !DRY){ const { wx, ...rec } = p; await uref.collection('style').doc(`pl_${t}`).set({ k:'pl', j: JSON.stringify(rec) }); }
    }
    const items = p.items.map(id => G.it.find(i => i.id === id)).filter(Boolean)
      .sort((a, b) => ['outer','top','bottom','shoes','watch','bag','acc'].indexOf(gSlot(a)) - ['outer','top','bottom','shoes','watch','bag','acc'].indexOf(gSlot(b)));
    if(items.length){
      const o = gOcc(p.occ), wx = p.wx;
      title = ev ? `🎉 ${ev.name} today · ${o[2]} ${o[1]}` : `👔 Today's look · ${o[2]} ${o[1]}`;
      bits.push(items.slice(0, 4).map(gItemName).join(' · ') + (items.length > 4 ? ` +${items.length - 4}` : '') + (wx ? ` · ${wx.t}° ${gWxIcon(wx.c)}` : ''));
    }
  }
  if(set.event){
    const soon = G.ev.filter(e => e.date > t && e.date <= addDays(t, set.ahead)).sort((a, b) => a.date.localeCompare(b.date));
    if(ev && !set.outfit) bits.push(`🎉 ${ev.name} is today`);
    for(const e of soon.slice(0, 2)){ const n = Math.round((kDate(e.date) - kDate(t)) / 864e5);
      bits.push(`🎉 ${e.name} ${n === 1 ? 'tomorrow' : `in ${n} days`}${e.cb || e.items?.length ? ' — outfit ready' : ' — pick an outfit'}`); }
  }
  if(set.hair){
    const last = [...G.hc].sort((a, b) => b.date.localeCompare(a.date))[0];
    if(last){ const left = Math.round((kDate(addDays(last.date, cfg.cutEvery)) - kDate(t)) / 864e5);
      if(left <= 0) bits.push(left === 0 ? '✂️ haircut due today' : `✂️ haircut ${plural(-left, 'day')} overdue`); else if(left <= 2) bits.push(`✂️ haircut due in ${plural(left, 'day')}`); }
    if(cfg.lastTrim){ const left = cfg.trim - Math.round((kDate(t) - kDate(cfg.lastTrim)) / 864e5); if(left <= 0) bits.push('🧔 beard trim due'); }
  }
  if(set.prod){
    const al = G.pr.map(p => {
      if(p.st === 'empty') return `${p.name} finished`;
      if(p.exp && p.exp < t) return `${p.name} expired`;
      if(p.exp){ const n = Math.round((kDate(p.exp) - kDate(t)) / 864e5); if(n <= 7) return `${p.name} expires in ${plural(n, 'day')}`; }
      if(p.st === 'low') return `${p.name} running low`;
      return null; }).filter(Boolean);
    if(al.length) bits.push(`🧴 ${al.slice(0, 2).join(', ')}${al.length > 2 ? ` +${al.length - 2}` : ''}`);
  }
  if(!bits.length) return null;
  return { title, body: bits.join('\n'), url:'/#g-home', tag:'g' };
}

// habits whose reminder time has come (and that aren't ticked yet or already reminded today)
async function habitsDue(uref, now, set, log){
  const habits = (await uref.collection('habits').get()).docs.map(d => ({ id:d.id, ...d.data() })).filter(h => !h.archivedYm)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const pick = set.hab ? habits.filter(h => set.hab.includes(h.id)) : habits;
  const sent = log.h?.d === now.date ? log.h.s || [] : [], t = mins(now.time);
  const timeOf = h => set.mode === 'custom' ? (isHm(set.ct?.[h.id]) ? set.ct[h.id] : isHm(h.start) ? h.start : '08:00') : (isHm(h.start) ? h.start : '');
  const cand = pick.filter(h => { const at = timeOf(h); return at && !sent.includes(h.id) && t >= mins(at) && t - mins(at) < HWIN; });
  if(!cand.length) return { msgs:[], ids:[] };
  const ticks = (await uref.collection('months').doc(now.date.slice(0, 7)).get()).data()?.ticks || {}, day = String(+now.date.slice(8));
  const due = cand.filter(h => ticks[h.id]?.[day] !== 1), ids = cand.map(h => h.id);
  const nm = h => `${h.icon || ''} ${h.name}`.trim();
  if(due.length >= 3) return { ids, msgs:[{ title:`⏰ ${due.length} habits are due now`, body: due.slice(0, 5).map(nm).join(' · ') + (due.length > 5 ? ` +${due.length - 5} more` : ''), url:'/#home', tag:'h' }] };
  return { ids, msgs: due.map(h => ({ title:`⏰ Time for ${nm(h)}`,
    body: set.mode === 'start' && h.end && h.end !== h.start ? `${h.start}–${h.end} · tap to tick it off` : `${timeOf(h)} · tap to tick it off`, url:'/#home', tag:`h-${h.id}` })) };
}

/* ---------- sending ---------- */
async function send(uref, devices, msgs){
  if(!msgs.length || !devices.length) return;
  for(const m of msgs){
    if(DRY){ console.log(`  → ${m.title}\n    ${m.body.replace(/\n/g, '\n    ')}`); continue; }
    const res = await fcm.sendEachForMulticast({
      tokens: devices.map(d => d.token),
      data: { title: m.title, body: m.body, url: m.url || '/#hub', tag: m.tag || '' },
      webpush: { headers: { Urgency: 'high', TTL: String(6 * 3600) } },
    });
    // forget devices that uninstalled the app or turned notifications off
    await Promise.all(res.responses.map((r, i) => {
      const c = r.error?.code || '';
      if(/registration-token-not-registered|invalid-registration-token|invalid-argument/.test(c)) return uref.collection('devices').doc(devices[i].id).delete();
    }));
    console.log(`  sent "${m.title}" to ${res.successCount}/${devices.length} device(s)`);
  }
}

async function runUser(uref){
  const raw = (await uref.collection('notify').doc('settings').get()).data();
  if(!raw) return;
  const set = norm(raw);
  if(!['r', 'f', 'l', 'p', 's', 'g'].some(k => set[k].on)) return;
  const devices = (await uref.collection('devices').get()).docs.map(d => ({ id:d.id, ...d.data() })).filter(d => d.token);
  if(!devices.length) return;
  console.log(`user ${uref.id.slice(0, 6)}…: ${devices.length} device(s), ${set.tz}`);
  if(TEST) return send(uref, devices, [{ title:'🔔 Test from Daily Route', body:`Scheduled notifications are working. Sent at ${localNow(set.tz || 'UTC').time} — if you see this later, your phone held it back.`, tag:'test', url:'/#hub' }]);

  const now = localNow(set.tz || 'UTC'), t = mins(now.time), wd = kDate(now.date).getUTCDay();
  const logRef = uref.collection('notify').doc('log'), log = (await logRef.get()).data() || {};
  const due = k => { const a = set[k]; return a.on && (k !== 'r' || a.sum) && a.days.includes(wd) && log[k] !== now.date && t >= mins(a.at) && t - mins(a.at) < WINDOW; };
  const budgetNow = set.f.on && set.f.budget && (set.f.bm || set.f.by || set.f.bc) && t >= 8 * 60 && t < 22 * 60;
  const habitsNow = set.r.on && set.r.days.includes(wd) && (!set.r.hab || set.r.hab.length);
  const run = ['r', 'f', 'l', 'p', 's', 'g'].filter(due);
  if(!run.length && !budgetNow && !habitsNow) return;

  const msgs = [], patch = {};
  if(habitsNow){
    const { msgs:hm, ids } = await habitsDue(uref, now, set.r, log);
    msgs.push(...hm);
    if(ids.length) patch.h = { d: now.date, s: [...(log.h?.d === now.date ? log.h.s || [] : []), ...ids] };
  }
  const fin = run.includes('f') || budgetNow ? (await uref.collection('fin').doc('settings').get()).data() || {} : {}, money = moneyFmt(fin.currency || 'INR');
  for(const k of run){
    const m = k === 'r' ? await routine(uref, now, set.r) : k === 'f' ? await finance(uref, now, set.f, fin, money)
            : k === 'l' ? await life(uref, now, set.l) : k === 's' ? await skillUp(uref, now, set.s) : k === 'g' ? await style(uref, now, set.g) : await tasks(uref, now, set.p);
    if(m) msgs.push(m);
    patch[k] = now.date;
  }
  if(budgetNow){
    const ym = now.date.slice(0, 7);
    const yearly = set.f.by && (yearBud(fin, ym.slice(0, 4)) || (fin.banks || []).some(b => yearBud(b, ym.slice(0, 4))));   // a yearly budget needs the whole year
    const txns = (await uref.collection('txns').where('date', '>=', yearly ? `${ym.slice(0, 4)}-01-01` : `${ym}-01`).where('date', '<=', `${ym}-31`).get()).docs.map(d => d.data());
    const { out, lv } = budgetAlerts(fin, txns, ym, log, set.f, +now.date.slice(8));
    out.forEach(b => msgs.push({ title:'💰 Budget alert', body:b.body, url:'/#f-home', tag:b.tag }));
    if(out.length || JSON.stringify(lv) !== JSON.stringify(log.b || {})) patch.b = lv;
  }
  await send(uref, devices, msgs);
  if(!DRY && Object.keys(patch).length) await logRef.set(patch, { mergeFields: Object.keys(patch) });   // each field replaced whole (old months drop out of b)
}

const users = await db.collection('users').listDocuments();
let failed = 0;
for(const u of users){
  try{ await runUser(u); }
  catch(e){ failed++; console.error(`user ${u.id.slice(0, 6)}… failed:`, e.message); }
}
console.log(`done · ${users.length} user(s) checked${failed ? ` · ${failed} failed` : ''}`);
process.exit(failed ? 1 : 0);

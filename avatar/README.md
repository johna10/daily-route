# Photo avatar generator

Style & Grooming's "My Avatar" turns your face photo (and an optional full-body photo) into a photorealistic studio
photo of you, then renders your outfits on it. Firebase's free Spark plan has no Cloud Functions, so the work runs here on
GitHub Actions. Actions minutes are unlimited for a public repository. The app never sees the Gemini key.

```
app ─ writes ─▶ users/{uid}/avph/{face|body|head}   your photos (only you can read them)
    ─ writes ─▶ users/{uid}/avjobs/{id}             a request: st 'queued'
GitHub Actions, every 5 minutes (.github/workflows/avatar.yml)
    1. "Anything to do?"  quick check with firebase-admin only; also queues the morning outfit renders
    2. only if there is work: installs Gemini + face matching + sharp, then runs run.mjs
       ─ writes ─▶ users/{uid}/avimg/{id}   result images (WebP data URLs, ≤ 880 KB each)
       ─ updates ─▶ users/{uid}/avjobs/{id} st 'working' → 'done' | 'failed', res, err, ms, model, tries
       ─ updates ─▶ users/{uid}/avlim/{UTC date}  { av, tr } daily counters
       ─ sends ──▶ a push to your devices when it's ready
```

A request is usually picked up within 5 minutes. A GitHub cron can run late when GitHub is busy, so allow 5–15 minutes.

## Setup (once)

1. **Gemini API key** (Google AI Studio → Get API key). Use a project with billing turned on: on the paid tier Google
   does not use your prompts or images to train its models, and the free tier offers few or no image generations.
   Repository → Settings → Secrets and variables → Actions → New repository secret: `GEMINI_API_KEY`.
2. **Firebase service account**: the same `FIREBASE_SERVICE_ACCOUNT` secret the notifier uses (see
   `notifier/README.md`). Paste the whole JSON file as the secret's value. Never commit it.
3. Repository → Actions: enable workflows. Open "Avatar generator" → Run workflow once to check it works.
4. Deploy the app and the rules: `firebase deploy`.

Optional repository **variables** (Settings → Secrets and variables → Actions → Variables):

| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` | Gemini image model |
| `AV_DAY` | 10 | avatar generations per person per day (keep `G_AI_LIM.av` in the app the same) |
| `TRY_DAY` | 50 | try-on renders per person per day (keep `G_AI_LIM.tr` the same) |
| `AV_MIN_SIM` | 0.5 | face similarity (0–1) a new avatar needs with your face photo |
| `AV_TRY_SIM` | 0.55 | face similarity a try-on needs with your avatar |

## What it checks

- **Avatar**: 3 variations. Each one is scored against your face photo with face embeddings (@vladmandic/human,
  above 0.5 is a match). It must show one person, the whole body, facing forward. A failed variation is retried up to
  2 times. The best ones are kept, sorted by likeness, each as a studio image (1024×1536, grey `#E6E6E6`→`#D9D9D9`) and a
  transparent cut-out.
- **Try-on**: one pass per layer, bottom → top → outerwear → shoes (one-piece outfits and kurta sets in one pass).
  After each pass the face must still match the avatar. Results are cached by avatar version + the sorted item ids.
- **Morning**: between 05:00 and 12:00 in your time zone, today's planned outfit is rendered on your active avatar.
- A job stuck for 20 minutes is retried (at most 2 tries). If you delete your avatar data while a job runs, its
  results are thrown away.

## Privacy

The repository is public, so the logs are too: they never contain photos, names or e-mail addresses, only job ids,
timings and error kinds. Photos and results live in your own Firestore documents and only you can read them. Deleting
from Profile removes your photos, every generated image and every request.

## Local test (no Firestore)

```
cd avatar && npm ci
node run.mjs --local face.jpg [body.jpg] --out out --mock   # whole pipeline without Gemini (uses your photo as the "result")
GEMINI_API_KEY=… node run.mjs --local face.jpg --out out    # real generation
```

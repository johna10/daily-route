# Daily Route notifications (free)

Everything here is free: Firebase Cloud Messaging (Spark plan), the Firestore free quota and GitHub Actions.

## One-time setup (about 10 minutes)

1. **Web Push key.** Firebase console → ⚙ Project settings → **Cloud Messaging** → *Web Push certificates* → **Generate key pair**.
   Copy the key into `public/index.html` as `const VAPID_KEY = '…';`. It is a public key, so it's safe to publish.
2. **Deploy** the app and the rules: `firebase deploy`
3. **Service account key.** Firebase console → ⚙ Project settings → **Service accounts** → **Generate new private key**.
   A JSON file downloads. Keep it secret and never commit it (`.gitignore` already blocks it).
4. **GitHub repository.** Push this project (or just `notifier/` and `.github/`) to a GitHub repo.
   A private repo is fine: each run takes about 1 minute, and 48 runs a day is about 1,440 of the 2,000 free minutes a month.
   A public repo has unlimited free minutes, and the key still stays in Secrets, never in the code.
5. **Secret.** Repo → Settings → Secrets and variables → Actions → **New repository secret**.
   Name it `FIREBASE_SERVICE_ACCOUNT` and paste the whole content of the JSON file as the value.
6. **On your phone:** open the site and install it.
   - iPhone: Share → *Add to Home Screen*, then open it from that icon.
   - Android: menu → *Install app*.

   Then open **Settings → Notifications** in each area you want reminders from (Daily Routine: Profile → Notifications),
   tap *Allow notifications*, switch that area's reminders on, pick its time and days → Save.
7. **Test:** repo → Actions → *Daily Route notifications* → **Run workflow** → mode `test`. Your phone should buzz.

## What gets sent

Each area has its own settings, time and days, and sends its own notification:

| Area | When (default) | What |
|---|---|---|
| Daily Routine · habits | Each chosen habit's start time, or the custom time picked for it | "⏰ Time for …" for that habit, skipped if already ticked (3 or more at once are grouped) |
| Daily Routine · catch-up | 21:00, if switched on | Habits not ticked yet today (optionally listing up to 4) |
| Finance | 09:00, every day | Bills coming up (on the day, or 1 / 3 / 7 days before), planned/future entries waiting to be confirmed, yesterday's spending with the month's and year's budget left, and on the 1st a report on last month (each part can be switched off) |
| Finance · budget alerts | Any run from 08:00 to 22:00 | Spending past the levels you pick (50 / 80 / 90 / 100%) of monthly, yearly and category budgets — once per level per month (yearly: per year) — plus an optional once-a-month pace warning |
| Lifetime Goals | 08:00, every day | Milestones ending within a day or overdue, goals due within 1 / 3 / 7 / 14 days or overdue |
| Project & Business | 08:00, every day | Tasks due today (or within 1–3 days) and overdue tasks |
| Skill Up | 19:00, every day | How much of the daily learning goal is left, a streak-at-risk warning, and skills with no sessions for 3 / 5 / 7 / 14 days (only sent when one applies) |
| Skill Up · focus timer | When a session ends (in the app) | "Focus session done" or "Break is over", from the timer on this device |
| Style & Grooming | 07:00, every day | Today's outfit from your closet (a new random look each day, the same one the app shows, following the occasion, weather and your rules), events today or 1–3 days ahead, haircut or beard trim due, and products expiring or running low |
| Instantly, in the app | — | Budget alerts when a save crosses one of your levels (if Finance budget alerts are on, for the budget kinds you picked) |

Nothing is sent when there's nothing to say. GitHub's scheduler can be up to about 30 minutes late.

## Run it by hand

```
cd notifier && npm install
FIREBASE_SERVICE_ACCOUNT="$(cat path/to/key.json)" node send.mjs --dry    # print only
FIREBASE_SERVICE_ACCOUNT="$(cat path/to/key.json)" node send.mjs --test   # send a test push
```

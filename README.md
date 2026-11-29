# Rep Lab on Netlify

Calorie diary with barcode scanning, saved foods, workouts, weight forecast and a training log, plus logins and an admin area.

## What's in here

| Path | What it does |
|---|---|
| `public/index.html` | The whole app (one page) |
| `netlify/functions/api.mjs` | The server: logins, saving each user's data, admin, barcode lookup, optional label reading |
| `netlify.toml` | Tells Netlify where things are |
| `package.json` | One dependency, `@netlify/blobs` (Netlify's built-in storage, nothing extra to sign up for) |

## Deploy (about 10 minutes)

Netlify Drop (drag and drop) only hosts static files, so use Git or the CLI so the server function is built.

**Option A, GitHub (recommended)**
1. Create a new GitHub repo and push this folder to it.
2. In Netlify: **Add new site → Import an existing project → GitHub**, pick the repo. Leave the build settings as they are (they come from `netlify.toml`).
3. Before the first deploy finishes, add the environment variables below, then **Deploys → Trigger deploy**.

**Option B, Netlify CLI**
```bash
npm install -g netlify-cli
netlify login
netlify init        # create the site
netlify env:set SESSION_SECRET "$(openssl rand -hex 32)"
netlify env:set ADMIN_USERNAME anthony
netlify env:set ADMIN_PASSWORD 'pick-a-strong-one'
netlify deploy --prod
```

## Environment variables

Set these in **Site configuration → Environment variables**:

| Name | Required | Value |
|---|---|---|
| `SESSION_SECRET` | yes | A long random string, 32+ characters. Signs login cookies. Changing it logs everyone out. |
| `ADMIN_USERNAME` | yes | Your username, for example `anthony` |
| `ADMIN_PASSWORD` | yes | Your first password. Your admin account is created the first time you log in with it. Change it in the app afterwards (More → Account); after that this variable is no longer used. |
| `ANTHROPIC_API_KEY` | optional | Turns on "Photo the nutrition label" and "describe a food" estimates. Get a key at console.anthropic.com. Each user is capped at 60 requests a day. |
| `AI_MODEL` | optional | Claude model for those features. Default `claude-haiku-5-5`. |
| `OFF_CONTACT` | optional | Your email, sent to Open Food Facts in the request header as they ask. |

## Using it

- **Log in** at your site address with the admin username and password.
- **Add users:** More → Account → *Admin: manage users* → Add a user. Give them their username and password; they can change the password under More.
- **Track users:** the admin page shows each user's calories today, 7-day average, days logged, limit and weight. *View* opens their diary, history and forecast read-only.
- **Reset password / disable / delete / make admin** from each user's card. Disabling or resetting a password logs that user out everywhere.

## Barcode scanning

1. The phone camera reads the barcode live (it needs the site on https, which Netlify gives you).
2. The server checks its shared barcode list first, then Open Food Facts (free, about 3 million products).
3. If neither has it, the user enters it once (typing it or photographing the label), and it's added to the shared list, so it scans instantly for everyone on your site from then on.

Results are cached on the server, so popular products are instant and Open Food Facts isn't asked twice.

## Data and privacy

- Each user's diary is stored in Netlify Blobs under their username and synced to every device they log in on. It also stays on the device, so the app works offline and catches up when the phone is back online.
- Passwords are stored as salted scrypt hashes, never in plain text. Sessions are signed, HttpOnly cookies that last 30 days.
- Eight wrong passwords in a row lock that account for 15 minutes.
- Admins can see every user's food and weight data. Tell people that when you give them an account.

## Limits worth knowing

- **Apple Health** can't be read by a website; Apple only allows apps installed on the phone. Users type steps and active energy, or paste them from an iPhone Shortcut (steps are in the app).
- Netlify's free tier is plenty for a handful of users: 125k function calls a month.

## Weekly backups to Google Drive

Every Sunday at 03:00 UTC a scheduled function saves all user data to a **Rep Lab backups** folder in your Google Drive. Two backups are kept; each new one overwrites the oldest. From the Admin page you can back up now, restore either backup, import a backup file, download the current data, and undo the last restore. A restore makes every user's device drop its local copy and reload from the server.

One-time setup (Google Cloud Console, free):
1. Go to console.cloud.google.com and create a project (e.g. "Rep Lab").
2. **APIs & Services → Library**: enable **Google Drive API**.
3. **Google Auth Platform** (OAuth consent screen): choose **External**, fill in the app name and your email. Under **Audience**, press **Publish app** so access doesn't expire after 7 days. The app only asks for `drive.file` (files it creates), which doesn't need Google's review.
4. **Clients → Create client → Web application**. Add this authorised redirect URI:
   `https://YOUR-SITE.netlify.app/api/gdrive/callback`
5. Copy the client ID and secret into Netlify environment variables `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then redeploy.
6. In the app: More → Admin → Backups → **Connect Google Drive**, and approve.

Backups contain every user's diary, saved foods and account records (passwords are stored only as salted hashes).

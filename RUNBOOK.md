# Runbook

How to operate the SEO Asset Machine. Written for the owner. Each phase adds sections; nothing here assumes engineering experience.

**Phase 0, 1a, 1b and 2 sections are below.** Dashboard, adding clients and sites, resuming a domain and offboarding are added in later phases, as each becomes real.

---

## Connecting to the server

From your Mac's Terminal:

```bash
ssh root@186.242.209.46
```

- The first time, it asks whether to trust the server: type `yes`.
- Type your password only into Terminal. Never paste a password, key or token into a chat or an email.
- To leave the server, type `exit`.

## Running the read-only audit

This changes nothing on the server. Use it now, after the KVM 2 upgrade, and any time you want a health snapshot.

1. Put `scripts/vps-audit.sh` in your Mac's `Downloads` folder.
2. In Terminal on your Mac (not on the server):

   ```bash
   cd ~/Downloads
   ssh root@186.242.209.46 'bash -s' < vps-audit.sh > vps-audit-output.txt 2>&1
   ```

3. Attach `vps-audit-output.txt` to the build chat.

## Checking the portal (project 1) is fine

Open https://portal.monetizebrands.com in a browser. You should see the "Client sign-in" page. Do this before and after every change on the server. If it doesn't load after a change, run that change's rollback (listed in `docs/VPS-AUDIT.md` section 3.6) before doing anything else.

## Upgrading the VPS to KVM 2

1. In hPanel, open the VPS and take a **snapshot** first.
2. On the server, confirm the portal restarts by itself after a reboot:

   ```bash
   systemctl is-enabled client-portal portal-review caddy
   ```

   It must print `enabled` three times. If not, stop and tell the build chat.
3. Upgrade the plan in hPanel and wait for the reboot (a few minutes).
4. Check the portal loads, then run the audit again and attach the output.

**If anything goes wrong:** restore the snapshot from step 1 in hPanel.

---

## Installing or updating: the quick way (recommended)

One paste into Terminal on your Mac. Put `seo-machine.zip` (from the build chat) in your Downloads folder first.

```bash
scp ~/Downloads/seo-machine.zip root@186.242.209.46:/root/ && ssh -t root@186.242.209.46 'apt-get install -y -qq unzip >/dev/null && mkdir -p /opt/seo && unzip -oq /root/seo-machine.zip -d /opt/seo && bash /opt/seo/seo-machine/deploy/install.sh'
```

- It asks for the **server password** twice (once to copy the file, once to log in).
- **First time only:** it shows a **master key** once. Write it down or print it and keep it offline, then type `SAVED`. Without it, backups can't be restored.
- It asks for your **OpenRouter key** (hidden as you type, which is normal), unless one is already saved.
- **First time only:** it offers to set up alerts, the backup bucket, monitoring, Google and DataForSEO. Answer `n` to skip any of them; each can be done later (sections below). At the end it lists what's still not set up, with the command for each.
- If no owner account exists yet, it asks you to **choose your password** for seo.monetizebrands.com (12+ characters).
- Everything else is automatic and takes about 5 minutes the first time. It ends with "Done." Open https://seo.monetizebrands.com, sign in, and scan the QR code with an authenticator app (section "Signing in").

If anything goes wrong it stops with a red **STOPPED** line and undoes its Caddy change by itself; send that screen to the build chat. It checks the portal before and after and never touches the portal's settings.

**To update later** (new version from the build chat): the same command with the new zip. Your data, key and password are kept.
**To replace the OpenRouter key** (lost, leaked or rotated): first create a new key on openrouter.ai (Keys) and delete the old one there, then run `ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --new-key'` and paste the new key.

Then do the reboot test (step 6 below).

## Deploying Phase 1a: the manual steps (reference only)

You don't need these if you used the quick way: `deploy/install.sh` does steps 2 to 5 for you. They're here so every step is visible. It takes about 20 minutes. Everything runs as `root` on the server. Before and after, check the portal (section above).

What it adds: four containers (database, queue, API, worker) under `/opt/seo`, one Caddy site file, and one line in the Caddyfile. It doesn't touch `client-portal`, `portal-review`, Hermes or the portal's Caddy block.

### 1. Get the code onto the server
**Option A, GitHub (once Claude's GitHub app has access to `elevationagcy/seo-machine` and the code is pushed):**
```bash
mkdir -p /opt/seo && cd /opt/seo
git clone https://github.com/elevationagcy/seo-machine.git app
```
The repo is private, so `git clone` asks for your GitHub username and a personal access token (read-only, this repo only). Type them into Terminal only.

**Option B, the zip from the build chat:** on your Mac, `scp ~/Downloads/seo-machine-phase1a.zip root@186.242.209.46:/opt/seo/`, then on the server:
```bash
cd /opt/seo && apt-get install -y unzip && unzip seo-machine-phase1a.zip -d app
```

### 2. Create the secrets file (only you, only over SSH)
```bash
cd /opt/seo
cp app/.env.example secrets.env && chmod 600 secrets.env && chown root:root secrets.env
openssl rand -hex 32   # run twice: one value for POSTGRES_PASSWORD, one for REDIS_PASSWORD
nano secrets.env
```
Fill in `POSTGRES_PASSWORD`, `REDIS_PASSWORD` (the two random values) and `OPENROUTER_API_KEY` (from openrouter.ai, Keys; set a monthly limit on the key there too, for example $150). Leave the rest empty for now. Save with Ctrl+O, Enter, Ctrl+X. Never paste these values anywhere else.

### 3. Start the containers
```bash
systemctl is-enabled docker        # must print "enabled" (so the containers come back after a reboot)
cd /opt/seo/app
docker compose --env-file /opt/seo/secrets.env up -d --build
docker compose --env-file /opt/seo/secrets.env ps      # all four "running", api "healthy" after ~30 s
curl -s 127.0.0.1:3411/api/health                        # {"ok":true,"db":true,"redis":true}
```
The worker's log should name both models and their prices: `docker compose --env-file /opt/seo/secrets.env logs worker | head`. A "WARNING: OpenRouter does not know these model IDs" line means a model ID in `config/owner.yaml` is wrong. Stop and tell the build chat.

### 4. Import the v2 data (once)
```bash
docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/import-legacy.js
```
It prints the counts: clients 1, assets 12, pages 4. `"ok": true` means every document was read back and matches the export.

### 5. Put the site behind Caddy, with a password
```bash
caddy hash-password                 # type the password you want for the site; copy the $2a$... line it prints
mkdir -p /etc/caddy/sites
cp /opt/seo/app/deploy/caddy/seo.monetizebrands.com.caddy /etc/caddy/sites/
nano /etc/caddy/sites/seo.monetizebrands.com.caddy     # replace REPLACE_WITH_HASH with the $2a$... line
cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%F)
echo 'import /etc/caddy/sites/*.caddy' >> /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile            # must end with "Valid configuration"
systemctl reload caddy
```
If `validate` fails, **don't reload**. Restore with `cp /etc/caddy/Caddyfile.bak-<date> /etc/caddy/Caddyfile`, delete the site file, and tell the build chat.

Then open https://portal.monetizebrands.com (must still work) and https://seo.monetizebrands.com. Sign in with user `stepan` and your password, and you should see the machine with Monetize Brands loaded.

### 6. The reboot test (the Phase 1a acceptance check, on the real server)
1. On https://seo.monetizebrands.com, open Keywords, tick one keyword, press Queue, open Run and press Start. This makes one real job (about $0.40 of OpenRouter credit).
2. When the first step shows done, close the browser.
3. On the server: `reboot`. Wait two minutes and reconnect.
4. Check: `cd /opt/seo/app && docker compose --env-file /opt/seo/secrets.env logs worker | grep -i resum` shows "resuming 1 interrupted job(s)".
5. Open the site again. The job finishes on its own and the new asset appears in Library. Check the portal too.

### Everyday commands
| What | Command (in `/opt/seo/app`) |
|---|---|
| Status | `docker compose --env-file /opt/seo/secrets.env ps` |
| Logs | `docker compose --env-file /opt/seo/secrets.env logs --tail 100 worker` (or `api`) |
| Restart the machine (portal unaffected) | `docker compose --env-file /opt/seo/secrets.env restart api worker`. Running jobs pick up where they were. |
| Update after a new version | `git pull` (or unzip the new zip), then `docker compose --env-file /opt/seo/secrets.env up -d --build` |

### Removing Phase 1a completely (rollback)
```bash
cd /opt/seo/app && docker compose --env-file /opt/seo/secrets.env down        # add -v to also delete the database
rm /etc/caddy/sites/seo.monetizebrands.com.caddy
sed -i '\#^import /etc/caddy/sites/\*.caddy$#d' /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

---

## Signing in (Phase 1b)

- Go to https://seo.monetizebrands.com and sign in with your email and password.
- **First sign-in:** the page shows a QR code. Scan it with an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator, 1Password or Authy. Then type the 6-digit code.
- **Recovery codes:** you then see 10 of them. Print them or put them in a password manager. Each one signs you in once if you lose your phone.
- **Every later sign-in:** password, then the 6-digit code from the app.
- **Owner changes need a fresh code:** adding people, changing budgets or changing the scoring method asks for a code if your last one was more than 12 hours ago.
- **Account page:** use the **Account** link at the bottom of the app (or open /account). From there:
  - change your password,
  - make new recovery codes,
  - sign out other devices.

### Lost your phone
1. On the code screen, type one of your recovery codes instead of the 6-digit code.
2. To move 2FA to your new phone, or if no recovery codes are left, clear it from the server with the command below (written to the audit log). At your next sign-in you scan a new QR code.
   ```bash
   cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js reset-2fa stepan@monetizebrands.com
   ```
3. Forgot your password:
   ```bash
   docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js set-password stepan@monetizebrands.com
   ```

### Adding people
Go to the Account page, then People, then "Add a person". Pick a role and tick the clients they may work on.
- **Editor:** writes, fact-checks and runs jobs for those clients.
- **Viewer:** can only look.

You get a temporary password. Give it to them in person or by phone, not by email. At first sign-in they choose their own password and set up 2FA. To take access away, use "Disable".

## AI budgets

Your spend this month, the projected month-end spend and the budgets are on the Account page.
- **Starting budgets:** $150 a month in total, $50 per client per month, and $1.50 per job.
- **Alerts:** at 80% of a budget, and at 100%.
- **At 100%:** jobs that need AI pause (they don't fail). Raise the budget and press Resume, or wait for the new month.
- **From the server:** `... exec api node apps/server/dist/cli.js budget` shows the same numbers.

## Alerts (Telegram and email)

Set up with `ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --alerts'`. Press Enter to skip any item. Then send a test from the Account page, under Alerts.
- **Telegram:**
  1. In Telegram, open **@BotFather**, send `/newbot` and follow the steps. It gives you a **bot token**.
  2. Send your new bot any message, such as "hi".
  3. On your computer, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, with your token in place of `<TOKEN>`. Find `"chat":{"id":123456789`. That number is your **chat id**.
- **Email, option 1 (Resend):** create an account at resend.com and add the domain monetizebrands.com. Resend shows a few DNS records; add them where the domain's DNS is managed (Netlify). Then create an API key. Alerts can then come from, for example, `alerts@monetizebrands.com`.
- **Email, option 2 (SMTP):** if your email is Google Workspace, create an app password for your account and use `smtps://you@monetizebrands.com:APP-PASSWORD@smtp.gmail.com:465`.
- **What you'll get alerts for:**
  - a job stopped with an error,
  - a budget at 80% or reached,
  - an OpenRouter key or credit problem,
  - a failed backup,
  - backups that are only on the server (no bucket yet).

## Backups

They run every night at 3:15 a.m. (Los Angeles time) and are encrypted with your master key. A copy stays on the server for 7 days, and the offsite bucket keeps 30 days. The Account page lists recent backups and has "Back up now".

**Setting up the offsite bucket (Backblaze B2, recommended):**
1. Create an account at backblaze.com, then go to B2 Cloud Storage and create a bucket. Make it **Private**, give it any name (for example `monetizebrands-seo-backups`), and turn **off** Object Lock.
2. Go to Application Keys and add a key. Allow access to that bucket only, with **Read and Write**. Note the **keyID** and the **applicationKey**; the application key is shown once.
3. The bucket's page shows its **Endpoint**, such as `s3.us-west-004.backblazeb2.com`. The region is the middle part (`us-west-004`).
4. Run `ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --backups'` and enter:
   - the endpoint, starting with `https://`,
   - the region,
   - the bucket name,
   - the keyID,
   - the application key.
5. On the Account page, press "Back up now". Then run the restore test below.

**Restore test** (do it once after setup, and every few months). It downloads the newest offsite backup and restores it into a scratch database, never the live one. Then it checks every table:
```bash
ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/restore.sh'
```
It ends with "Restore OK". To test the copy on the server instead, add `--file /backups/<name>` (names are listed on the Account page).

**The master key.** Backups and stored secrets are encrypted with it, so keep the copy you wrote down at install somewhere safe and offline. If the server is lost, restoring needs the backup and that key. To replace the key (for example if it may have been seen), ask the build chat. It's one command, `cli.js rotate-master-key`, with the new key in `NEW_MASTER_KEY`.

## Monitoring

- **Healthchecks.io (free):** it tells you if the scheduler stops.
  1. Create an account, add a check, and set **Period 5 minutes** and **Grace 10 minutes**.
  2. Copy its ping URL (`https://hc-ping.com/...`).
  3. Run `install.sh --monitoring` and paste it.
  4. In Healthchecks, under Integrations, add email and Telegram, so a missed ping reaches you.
- **Uptime check (free):** in UptimeRobot (or Better Stack), add an HTTP(S) keyword monitor for `https://seo.monetizebrands.com/api/health` with the keyword `"ok":true`. This page is public and only says whether the database and queue are up.

## Calibration

**What it is for.** Calibration asks the AI reviewer to score your finished pages again, so you can see how its scores compare with the scores v2 gave them. It never changes a page. Use it to check the reviewer after install, and to compare the two scoring methods (v2 and v3, see `docs/SCORING-V3.md`) before you choose one.

All three commands are run on the server. Connect first (see "Connecting to the server"), then paste one of these.

**1. See what the last run found (free).** No AI calls, no cost, no question asked. For each page it shows the old score, the new score, the five criterion scores, whether the "accuracy + 1" cap pulled the score down, and the invented claims the reviewer listed. It ends with a short summary.
```bash
cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/calibrate.js --explain
```

**2. A plain run.** One fresh review of each page with the machine's current scoring method. For the 12 pages it costs about $0.80. It shows the cost and asks "Go ahead? (y/N)" before spending; type `y` and press Enter.
```bash
cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/calibrate.js
```

**3. Try v3 scoring.** Two reviews of each page with v3, so you can also see how much the score moves between two reviews of the same text. That is 24 reviews at about $0.07 each, so about $1.70 for the 12 pages. It asks before spending. When every page is done, it asks "Switch the machine to v3 scoring now? (y/N)". Type `y` to switch, or press Enter to keep the current method.
```bash
cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/calibrate.js --scoring v3 --repeat 2
```
Every review counts against the AI budgets like any job. If a budget is reached, the run stops cleanly, prints what it managed, and doesn't offer the switch.

**How to read the report.**
- **Fair baseline:** "v2 kept" was the best of about four reviews of each page, so a single fresh review usually scores lower. Compare the new mean with "v2 all rounds" first.
- **Noise:** how far two reviews of the same text land apart. Smaller is steadier. v2's figure is an upper bound, because its rounds were different versions of the page.
- **Caps and claims:** how often "overall capped at accuracy + 1" pulled a score down. For v3 it also counts the invented facts (fabricated) and the unbacked statements about how the business works (unsupported) that were confirmed in the text.
- **Checks failed most often (v3):** the checklist items that fail most. These show what to fix in the writing, or which facts to add to the client profile.
- **Verdict:** a plain summary of the numbers above. Paste the whole report into the build chat if you want a second opinion.

The report is also saved in the audit log (Account page, Audit log, search for `calibration.`).

**Switching the scoring method on the Account page.**
1. Open the Account page and find the **Scoring method** panel. It shows the method in use now.
2. Choose `v3` (or `v2`) in the list and press **Save scoring method**.
3. If it asks for your 6-digit code, type it. Owner changes need a code from the last 12 hours.
4. The page says "Scoring method saved". Jobs that start from now on use the new method. A job already running keeps the method it started with. Test (mock) jobs always use v2.

To switch back, do the same and choose `v2`. Every switch is recorded in the audit log as `runner.scoring.changed`.

## Audit log

The Account page has an Audit log link (owner only). Every sign-in, change, job, alert and backup is recorded there. Nothing in it can be edited or deleted, not even by the database owner.

---

## Phase 2: measurement setup

This connects the machine to Google Search Console, Google Analytics (GA4), PageSpeed and DataForSEO, so it can measure what each page does. Do it once, in this order. It takes about 45 minutes. Do the Google Cloud and Search Console steps signed in to the Google account that owns monetizebrands.com in Search Console and GA4.

Nothing here is pasted into a chat. Keys go only into the server's Terminal, where they're hidden as you type.

### 1. Google Cloud: a project, three APIs and a service account
A service account is a "robot" Google user that the machine signs in as. It only sees what you share with it in steps 3 and 4.

1. Go to https://console.cloud.google.com. If asked, accept the terms.
2. At the top left, click the project picker (next to "Google Cloud"), then **New project**. Name it `seo-machine` and click **Create**. Make sure the picker now shows `seo-machine`.
3. Turn on the three APIs. Open the menu (☰) > **APIs & Services** > **Library**. For each of these, search the name, click it, and click **Enable**:
   - **Google Search Console API**
   - **Google Analytics Data API**
   - **PageSpeed Insights API**
4. Create the service account. Menu > **IAM & Admin** > **Service accounts** > **+ Create service account**.
   - Name: `seo-machine`. Click **Create and continue**.
   - "Grant this service account access to project": leave empty (no roles are needed). Click **Continue**, then **Done**.
5. Create its key. Click the new service account in the list > **Keys** tab > **Add key** > **Create new key** > **JSON** > **Create**. A `.json` file downloads to your Mac's Downloads folder. Treat it like a password: don't email it, don't put it in a chat or a shared drive.
   - If Google says **"Service account key creation is disabled"**, your Google Workspace has a security policy turned on. See Troubleshooting below.
6. Copy the key to the server and install it. In Terminal on your Mac, with the real file name in place of `<file>` (type `~/Downloads/` and press Tab to see it):

   ```bash
   scp ~/Downloads/<file>.json root@186.242.209.46:/root/
   ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --google /root/<file>.json'
   ```

   - It checks the file, saves its own copy, and prints the **service-account email** (it looks like `seo-machine@seo-machine-123456.iam.gserviceaccount.com`). Copy that email: you need it in steps 3 and 4. It isn't a secret.
   - It asks whether to delete the uploaded copy in `/root`. Answer `y`.
   - It then asks for a **PageSpeed API key** (step 2 below). If you don't have it yet, press Enter; you can run the same command again later (the list at the end shows how).
   - Then delete the file from your Mac's Downloads folder too (and empty the Trash). The server keeps its copy.

### 2. A PageSpeed API key (recommended)
Without it, the weekly speed checks share Google's public limit and can fail.
1. In Google Cloud (project `seo-machine`): menu > **APIs & Services** > **Credentials** > **+ Create credentials** > **API key**. Copy the key it shows.
2. Click **Edit API key** (or the key's name). Under **API restrictions**, choose **Restrict key**, tick **PageSpeed Insights API** only, and click **Save**.
3. On the server, paste it when `install.sh --google` asks for it (hidden as you type). To add it later: `ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --google /opt/seo/secrets/google-sa.json'` (this re-uses the key that's already installed and just asks for the PageSpeed key).

### 3. Search Console: share the site with the service account
1. Go to https://search.google.com/search-console and pick the monetizebrands.com property.
2. **Settings** (bottom left) > **Users and permissions** > **Add user**.
3. Paste the service-account email. Permission: **Full**. Click **Add**.
   - Full is recommended: the URL Inspection checks (is each page indexed?) need it for complete results. With Restricted, inspection results are limited.
4. Note which kind of property it is. You'll type it on the Data page (step 6):
   - The property picker shows just `monetizebrands.com` (a **Domain** property): enter `sc-domain:monetizebrands.com`
   - It shows `https://monetizebrands.com/` (a **URL-prefix** property): enter `https://monetizebrands.com/`, exactly, with the slash at the end.

#### If Search Console says "Failed to add user: email not found"
This is a Google-side problem with newer service accounts, not something you did wrong. Instead of adding the email as a user, let the service account prove it owns the domain:

1. In Google Cloud (project `seo-machine`): menu > **APIs & Services** > **Library**, search **Google Site Verification API**, click **Enable**.
2. In Terminal on your Mac:

   ```bash
   ssh -t root@186.242.209.46 'cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js google-verify monetizebrands.com monetize-brands'
   ```

3. It prints a TXT record. Add it in Netlify: **Domains** > `monetizebrands.com` > **DNS records** > **Add new record**. Type **TXT**, Name **@**, Value exactly as printed (it starts with `google-site-verification=`). Save. Leave your other TXT records alone.
4. Back in Terminal, press Enter. It checks every 30 seconds until Google sees the record (usually a few minutes, up to an hour), then sets the Search Console property to `sc-domain:monetizebrands.com` for you.
5. Keep the TXT record. Removing it removes the access.

This makes the service account a verified **owner** of the domain property, which is a higher permission than the Full user it would otherwise be. The machine still only reads.

### 4. Google Analytics (GA4): share the property and mark key events
1. Go to https://analytics.google.com and pick the monetizebrands.com property.
2. **Admin** (gear icon, bottom left) > under Property, **Property access management** > the blue **+** (top right) > **Add users**.
3. Paste the service-account email, untick "Notify new users by email", choose the role **Viewer**, and click **Add**.
4. Find the **Property ID**: Admin > **Property details**. It's a number such as `412345678` (top right). Note it for step 6. (Not the "G-..." measurement ID.)
5. Mark your **key events** (what counts as a lead): Admin > **Data display** > **Events**. In the list, find:
   - the **form-submit** event (usually `generate_lead` or `form_submit`),
   - the **click-to-call** event (for example `click_to_call` or `phone_call`).
   For each, click the **star** (or the ⋮ menu > **Mark as key event**). Events appear in this list only after they've happened at least once, so submit the form yourself first if it's missing.
6. **If there's no click-to-call event yet**, it has to be created; a tap on your phone number isn't recorded by default. Two ways:
   - **Google Tag Manager** (if the site uses it): add a trigger "Click – Just Links" that fires when **Click URL** starts with `tel:`, and a **GA4 Event** tag on that trigger with the event name `click_to_call`. Publish the container.
   - **GA4 "Create event"**, only if GA4 already records a `click` event when the phone number is tapped (tap it on your phone, then check Reports > **Realtime**): Admin > Events > **Create event** > **Create**, name `click_to_call`, conditions `event_name` equals `click` and `link_url` contains `tel:`.
   If neither fits, ask the build chat. Then mark `click_to_call` as a key event once it shows in the list (it can take a day).

### 5. DataForSEO (rank tracking and AI Overview checks)
1. Sign up at https://dataforseo.com and confirm your email.
2. Add prepaid credit (Billing / Payments in the dashboard). The machine's data budget is **$150 a month in total and $50 per domain** by default, and it stops making data calls at those limits. Rank tracking for one domain costs roughly **$10–25 a month**, so a first top-up of about $50 lasts a while.
3. In the dashboard, open **API Access**. Your **API login** is your account email, and the **API password** is shown there. It is *not* the password you sign in with.
4. On the server:

   ```bash
   ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --dataforseo'
   ```

   Type the login (your email), then paste the API password (hidden as you type). Press Enter at either question to keep what's already saved.

### 6. Turn it on in the machine
1. Open https://seo.monetizebrands.com/data and sign in (or use the **Data** link at the top of any page).
2. Enter the **Search Console property** from step 3 (`sc-domain:monetizebrands.com` or `https://monetizebrands.com/`) and the **GA4 property ID** from step 4 (just the number). Leave the sitemap empty (it's found automatically) and the device on Mobile. Press **Save setup**.
3. Under **Rank location**, keep `Los Angeles,California` in the box and press **Look up**. Pick "Los Angeles,California,United States" and press **Use this location**.
4. In the **Connections** table, press **Test connection** on each row: Search Console, Index status, Sitemap, GA4, PageSpeed and Rank tracking. Each should say "Connected" or list what it found. If one fails, see Troubleshooting below.
5. Press **Take baseline**. This records where every page stands today, so later changes can be measured against it. It fills in over the next minutes (rank results arrive from DataForSEO's queue); refresh the page to watch. If anything above is missing, it says exactly what.
6. Optional: **Sync now** runs the daily data pull straight away instead of waiting for 5 a.m.

Spending limits for DataForSEO ($150 a month in total, $50 per domain) are on the **Account** page under "Data budget". When a limit would be passed, rank checks pause (the Data page shows "Paused (budget)"); nothing fails.

### What runs when (Los Angeles time)
| What | When |
|---|---|
| Sitemap check, Search Console and GA4 data | Every day, about 5:00–6:00 a.m. |
| URL Inspection (is each page indexed?) | Every day, at most 2,000 pages per property per day (Google's limit). New pages go first. |
| Rank checks (DataForSEO) | Sent every day at about 5 a.m.; results are collected every 15 minutes. |
| PageSpeed (speed and Core Web Vitals) | Weekly, on Mondays |
| AI Overview check | Weekly, on Mondays (part of that day's rank checks) |

Search Console and GA4 data are always a few days behind; that's how Google reports it, not a fault.

### Troubleshooting
- **"Service account key creation is disabled"** (step 1.5): your Google Workspace blocks key files by default. Someone with Organization Policy Administrator access (you, as the Workspace admin, may first need to give yourself that role under IAM & Admin > IAM at the organization level) opens IAM & Admin > **Organization Policies**, finds **Disable service account key creation**, and turns it off for the `seo-machine` project only (Manage policy > Override parent's policy > Not enforced). Then create the key again. Or ask the build chat.
- **403 / "permission denied" from Google** on Test connection: the service-account email isn't added on that property. Repeat step 3 (Search Console) or step 4 (GA4) for the exact property you entered, and check the Search Console property is typed as described in step 3.4.
- **"API has not been used in project … or it is disabled"**: one of the three APIs in step 1.3 isn't enabled in the `seo-machine` project. Enable it, wait five minutes, and test again.
- **DataForSEO error 40100**: wrong login or API password. Check the API Access page and run `install.sh --dataforseo` again.
- **DataForSEO error 40200 or 40210**: the balance is used up. Top up in the DataForSEO dashboard; checks resume on their own.
- **Lost or leaked key file**: in Google Cloud, Service accounts > `seo-machine` > Keys, delete the old key, create a new one (step 1.5) and install it with step 1.6. The old one stops working at once.


## Phase 3: strategy and inbox

**1. Install the new version.** Put `seo-machine-3.zip` (from the build chat) in your Downloads folder, then paste this into Terminal on your Mac. It asks for the server password twice. Your data, keys and passwords are kept; it adds the new tables by itself.

```bash
scp ~/Downloads/seo-machine-3.zip root@186.242.209.46:/root/ && ssh -t root@186.242.209.46 'apt-get install -y -qq unzip >/dev/null && mkdir -p /opt/seo && unzip -oq /root/seo-machine-3.zip -d /opt/seo && bash /opt/seo/seo-machine/deploy/install.sh'
```

It ends with "Done." If it stops with a red **STOPPED** line, send that screen to the build chat.

**2. Build the target list.** Open https://seo.monetizebrands.com/strategy?client=monetize-brands and press **Build a target list**. It shows the cost first (about $0.31: search volume, difficulty and two AI passes). Confirm. The page refreshes itself; it takes a minute or two.

**3. Tidy the draft.** For each row you can untick **Keep** (it won't be tracked or written), tick **Money** (the searches that bring paying clients), and change the action (new page, improve an existing page, skip) and the page type. Add a keyword with the box under the table. The page shows what tracking the kept keywords will cost per month.

**4. Approve.** Tick 6 to 12 money keywords and press **Approve**. If it asks for your authenticator code, enter it; you come back to the Strategy page, then press Approve again. From then on rank tracking follows this list and the unrelated searches stop.

**5. Write one page.** On the Keywords screen, queue one keyword from the list and press Start on the Run screen. If the site already shows a page for that search, a box explains which page and asks for a reason before it will write a new one. For a keyword that has not had a rank check in the last 7 days, the job first asks for the live Google results, which can take up to 3 minutes before writing starts.

**6. Review it in the Inbox.** Open https://seo.monetizebrands.com/inbox. Open the item, read it against the highlighted facts and claims, tick the fact check, then approve, approve with edits, reject or snooze. Approving does **not** publish anything yet; publishing is the next phase.

**To add or remove a keyword after the list is approved (free).** On the Strategy page, under "Change the approved list", type the keyword (or leave the box empty) and press **Start a new version from this list**. Edit the copy, then press **Save and approve**. The old version stays in use until you approve the new one.

**Where approval happens.** Only the Inbox approves a page. The "fact-checked" and "Approved" ticks on the old Library screen are notes and do not count. In the Inbox, **Approve** stays unavailable until every `[ADD: ...]` placeholder is filled in (use **Edit the text**) and the **Facts checked** box is ticked for the text as it is now. Any edit after that needs a new tick.

**YMYL clients (Consult Pros).** Before activating one, fill `approved_source_list` for it in `config/owner.yaml` with the official sites its pages may cite (for example `[dhcs.ca.gov, carf.org]`), then run the install command again.


## Phase 4: publishing setup (Netlify)

Nothing is published until you press Publish on a page, and the machine never writes to the live branch directly: it proposes a change on GitHub, you look at Netlify's preview, and only your Publish merges it.

**1. Install the new version.** Put `seo-machine-4.zip` (from the build chat) in your Downloads folder, then paste this into Terminal on your Mac. It asks for the server password twice and ends with "Done."

```bash
scp ~/Downloads/seo-machine-4.zip root@186.242.209.46:/root/ && ssh -t root@186.242.209.46 'apt-get install -y -qq unzip >/dev/null && mkdir -p /opt/seo && unzip -oq /root/seo-machine-4.zip -d /opt/seo && bash /opt/seo/seo-machine/deploy/install.sh'
```

**2. Create the GitHub token** (a key that lets the server work on the website's repository and nothing else).
1. Open https://github.com/settings/personal-access-tokens/new while signed in to the GitHub account that owns `elevationagcy/monetizebrands-site` (if the repository belongs to the `elevationagcy` organization, choose it under **Resource owner**).
2. **Token name:** `seo-machine publishing`. **Expiration:** 1 year.
3. **Repository access:** "Only select repositories", then pick `monetizebrands-site` only.
4. **Permissions, Repository permissions:** set **Contents** to "Read and write", **Pull requests** to "Read and write", **Commit statuses** to "Read-only". Leave everything else as it is.
5. Press **Generate token** and copy it (it starts with `github_pat_`). Do not paste it into any chat.

**3. Store the token on the server.** Paste this into Terminal. When it asks for the value, paste the token and press Enter (nothing shows while you paste).

```bash
ssh -t root@186.242.209.46 'cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js credential-set monetize-brands github'
```

**4. Enter the Netlify project name.** In Netlify, open the monetizebrands.com project. Its Netlify address looks like `something.netlify.app`; the name is the `something`. Open https://seo.monetizebrands.com/publishing?client=monetize-brands, type it under **Enter the Netlify project name** and press **Save the name**.

**5. Check the connection.** Paste this into Terminal. It should say everything is in order; if not, it says what to change.

```bash
ssh -t root@186.242.209.46 'cd /opt/seo/seo-machine && docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js publish-check monetize-brands'
```

**6. Publish one page (the canary).** In the Inbox, open an approved page. In its **Publish** panel press **Make a preview**, wait a minute or two, press **Check again** until the preview link appears, and open it. Read the notes beside it (for example links shown as plain text because their pages aren't live yet). If it looks right, tick **I looked at the preview** and press **Publish**. The page goes live within about 5 minutes, between 8 AM and 6 PM Los Angeles time. The panel then shows **Live and checked**. Until this first page is checked, no second page can be published.

**If something is wrong with a live page:** open it in the Inbox and press **Roll back**, look at the preview of the rollback, then **Publish the rollback**.

**Limits.** At first: 2 pages a day and 8 a week for this site, 8 a day across all sites. You change them on the Publishing page (authenticator code needed).

**In Netlify, leave these as they are:** Deploy Previews on for pull requests, and previews not password-protected (the server has to open the preview to confirm it).

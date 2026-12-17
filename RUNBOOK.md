# Runbook

How to operate the SEO Asset Machine. Written for the owner. Each phase adds sections; nothing here assumes engineering experience.

**Phase 0 and Phase 1a sections are below.** Dashboard, alerts, restore, credential rotation, adding clients and sites, resuming a domain and offboarding are added in Phases 1b to 4, as each becomes real.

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

## Deploying Phase 1a: the quick way (recommended)

One paste into Terminal on your Mac. Put `seo-machine.zip` (from the build chat) in your Downloads folder first.

```bash
scp ~/Downloads/seo-machine.zip root@186.242.209.46:/root/ && ssh -t root@186.242.209.46 'apt-get install -y -qq unzip >/dev/null && mkdir -p /opt/seo && unzip -oq /root/seo-machine.zip -d /opt/seo && bash /opt/seo/seo-machine/deploy/install.sh'
```

- It asks for the **server password** twice (once to copy the file, once to log in).
- Then it asks for your **OpenRouter key**. Paste it; nothing shows as you type, which is normal.
- Then it asks you to choose a **password for seo.monetizebrands.com**, twice.
- Everything else is automatic and takes about 5 minutes the first time. It ends with "Done." Open https://seo.monetizebrands.com and sign in as `stepan`.

If anything goes wrong it stops with a red **STOPPED** line and undoes its Caddy change by itself; send that screen to the build chat. It checks the portal before and after and never touches the portal's settings.

**To update later** (new version from the build chat): the same command with the new zip. Your data, key and password are kept.
**To change the site password:** `ssh -t root@186.242.209.46 'bash /opt/seo/seo-machine/deploy/install.sh --new-password'`.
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

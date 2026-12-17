#!/usr/bin/env bash
# SEO Asset Machine: install or update on the VPS with one command.
#
#   bash /opt/seo/seo-machine/deploy/install.sh               install, or update after new code
#   bash /opt/seo/seo-machine/deploy/install.sh --new-key     replace the OpenRouter key
#   bash /opt/seo/seo-machine/deploy/install.sh --alerts      set up Telegram and email alerts
#   bash /opt/seo/seo-machine/deploy/install.sh --backups     set up the offsite backup bucket
#   bash /opt/seo/seo-machine/deploy/install.sh --monitoring  set up the Healthchecks.io ping
#   bash /opt/seo/seo-machine/deploy/install.sh --google /root/<key>.json
#                                                             connect Google (Search Console, GA4, PageSpeed)
#   bash /opt/seo/seo-machine/deploy/install.sh --dataforseo  set up DataForSEO (rank tracking)
#
# Run as root on the server. Safe to run again: anything already done is left as it is.
# What you type (keys, passwords) goes only into /opt/seo/secrets.env (mode 600) or into the
# app's own account database; nothing is shown, logged or sent anywhere else. The Google key
# file is copied to /opt/seo/secrets/google-sa.json (readable only by the app's container user).
#
# It never edits the portal's Caddy block, never restarts Caddy (only a graceful reload, after
# `caddy validate`), and checks https://portal.monetizebrands.com before and after. If anything
# about Caddy goes wrong it puts the previous config back by itself.
set -euo pipefail

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SEO_DIR=${SEO_DIR:-/opt/seo}
SECRETS=$SEO_DIR/secrets.env
CADDY_DIR=${CADDY_DIR:-/etc/caddy}
CADDYFILE=$CADDY_DIR/Caddyfile
SITES_DIR=$CADDY_DIR/sites
SITE=seo.monetizebrands.com
SITE_FILE=$SITES_DIR/$SITE.caddy
TEMPLATE=$APP_DIR/deploy/caddy/$SITE.caddy
IMPORT_LINE="import $SITES_DIR/*.caddy"
PORTAL_URL=${PORTAL_URL:-https://portal.monetizebrands.com}
SITE_URL=${SITE_URL:-https://$SITE}
KEY_DIR=$SEO_DIR/secrets       # bind-mounted read-only at /run/secrets in api, worker and scheduler
GOOGLE_KEY=$KEY_DIR/google-sa.json
APP_UID=1000                   # the containers' "node" user
NEW_KEY=0; DO_ALERTS=0; DO_BACKUPS=0; DO_MONITORING=0; DO_DATAFORSEO=0; GOOGLE_SRC=""; GOOGLE_FLAG=0
while [ $# -gt 0 ]; do
  case "$1" in
    --new-key) NEW_KEY=1 ;;
    --alerts) DO_ALERTS=1 ;;
    --backups) DO_BACKUPS=1 ;;
    --monitoring) DO_MONITORING=1 ;;
    --dataforseo) DO_DATAFORSEO=1 ;;
    --google)
      if [ $# -lt 2 ] || [ -z "$2" ]; then echo "--google needs the key file, e.g. --google /root/my-key.json" >&2; exit 2; fi
      GOOGLE_SRC=$2; GOOGLE_FLAG=1; shift ;;
    --google=?*) GOOGLE_SRC=${1#--google=}; GOOGLE_FLAG=1 ;;
    --new-password) echo "The site password now lives in your account: change it on the Account page." >&2; exit 2 ;;
    *) echo "unknown option: $1 (use --new-key, --alerts, --backups, --monitoring, --google <file> or --dataforseo)" >&2; exit 2 ;;
  esac
  shift
done

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok   %s\n' "$*"; }
note() { printf '   ..   %s\n' "$*"; }
die()  { printf '\n\033[1;31m   STOPPED:\033[0m %s\n   Nothing else was changed. Send this screen to the build chat.\n' "$*" >&2; exit 1; }
dc()   { docker compose --project-directory "$APP_DIR" --env-file "$SECRETS" "$@"; }
portal_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$PORTAL_URL" || true; }
has_secret() { grep -qE "^$1=.+" "$SECRETS"; }
# storable VALUE: false for the few values docker compose's env-file parser can't read back
# exactly: a trailing backslash, or a backslash right before a quote
storable() { [[ "$1" != *\\ && "$1" != *"\\'"* ]]; }
# env_value VALUE: as is if it has only safe characters (every generated value does), otherwise
# in single quotes, where compose takes $, #, spaces and " literally; a ' inside is written \'
env_value() {
  local v=$1 safe='^[A-Za-z0-9_./:@+=,-]+$' q="'"
  if [[ "$v" =~ $safe ]]; then printf '%s' "$v"; else printf "'%s'" "${v//$q/\\$q}"; fi
}
# set_secret NAME VALUE: replace or add one line, keeping the file mode 600
set_secret() {
  storable "$2" || die "the value for $1 ends with a backslash or has one before a quote, which the secrets file can't hold"
  local tmp; tmp=$(mktemp "$SEO_DIR/.secrets.XXXXXX")
  grep -v "^$1=" "$SECRETS" > "$tmp" || true
  printf '%s=%s\n' "$1" "$(env_value "$2")" >> "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$SECRETS"
}
# ask_secret NAME "prompt" [hidden]: Enter keeps the current value / skips
ask_secret() {
  local v=""
  while :; do
    if [ "${3:-}" = hidden ]; then read -rsp "   $2: " v || true; echo; else read -rp "   $2: " v || true; fi
    storable "$v" && break
    note "that value ends with a backslash or has one before a quote, which can't be stored. Try again, or press Enter to skip."
  done
  if [ -n "$v" ]; then set_secret "$1" "$v"; fi
}
yes_no() { local a=""; read -rp "   $1 (y/N) " a || true; [[ "$a" =~ ^[Yy] ]]; }
# google_key_email FILE: prints the client_email if FILE is a Google service-account key, else
# explains why not and fails. It never prints the private key.
google_key_email() {
  python3 -I -c '
import json, os, sys
path = sys.argv[1]
def bad(why):
    print("   the key file " + why, file=sys.stderr)
    sys.exit(1)
if not os.path.isfile(path): bad("was not found")
if os.path.getsize(path) > 65536: bad("is too big to be a service-account key")
try:
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
except (OSError, UnicodeDecodeError, ValueError):
    bad("is not valid JSON")
if not isinstance(d, dict) or d.get("type") != "service_account":
    bad("is not a service-account key (its \"type\" must be \"service_account\")")
email = d.get("client_email")
if not isinstance(email, str) or "@" not in email: bad("has no client_email")
key = d.get("private_key")
if not isinstance(key, str) or "PRIVATE KEY-----" not in key: bad("has no private_key")
print(email)
' "$1"
}
# install_google_key FILE EMAIL: copy into $KEY_DIR, readable only by the containers' user
install_google_key() {
  local tmp; tmp=$(mktemp "$KEY_DIR/.google-sa.XXXXXX")
  cat "$1" > "$tmp"
  chown "$APP_UID:$APP_UID" "$tmp"; chmod 400 "$tmp"; mv -f "$tmp" "$GOOGLE_KEY"
  GOOGLE_CHANGED=1
  ok "Google key saved as $GOOGLE_KEY"
  echo
  echo "   Service-account email:  $2"
  echo "   Add this email in Search Console (Settings > Users and permissions, permission Full) and in"
  echo "   Google Analytics (Admin > Property access management, role Viewer). RUNBOOK, 'Phase 2: measurement setup'."
  echo
  if ! [ "$1" -ef "$GOOGLE_KEY" ] && yes_no "Delete the uploaded copy $1 now? (The server keeps its own copy.)"; then
    if command -v shred >/dev/null; then shred -u "$1"; else rm -f "$1"; fi
    ok "uploaded copy deleted"
  fi
  if has_secret PAGESPEED_API_KEY; then note "a PageSpeed API key is saved. Paste a new one to replace it, or press Enter to keep it."
  else note "optional: a PageSpeed API key makes the weekly speed checks reliable (RUNBOOK). Press Enter to skip."; fi
  ask_secret PAGESPEED_API_KEY "PageSpeed API key (hidden)" hidden
  if has_secret PAGESPEED_API_KEY; then ok "PageSpeed key saved"; fi
}

# ---------------------------------------------------------------- 1. checks
echo "SEO Asset Machine installer, Phase 2"
step "1/7  Checking the server"
[ "$(id -u)" = 0 ] || die "run this as root (you are $(id -un))"
command -v docker >/dev/null || die "Docker is not installed"
docker compose version >/dev/null 2>&1 || die "Docker Compose is not available"
command -v caddy >/dev/null || die "Caddy is not installed"
command -v openssl >/dev/null || die "openssl is not installed"
[ -f "$CADDYFILE" ] || die "$CADDYFILE not found"
[ -f "$TEMPLATE" ] || die "missing $TEMPLATE (is the code complete?)"
if [ "$(systemctl is-enabled docker 2>/dev/null || true)" != enabled ]; then
  systemctl enable docker >/dev/null 2>&1 && note "Docker set to start at boot"
fi
ok "Docker, Compose and Caddy present; Docker starts at boot"
GOOGLE_EMAIL=""; GOOGLE_CHANGED=0
if [ "$GOOGLE_FLAG" = 1 ]; then
  command -v python3 >/dev/null || die "python3 is needed to check the Google key file"
  [ -f "$GOOGLE_SRC" ] || die "no file at $GOOGLE_SRC. Copy the key to the server first (RUNBOOK, 'Phase 2: measurement setup')."
  GOOGLE_EMAIL=$(google_key_email "$GOOGLE_SRC") || die "$GOOGLE_SRC is not a Google service-account key file (see the line above)"
  ok "Google key file checked ($GOOGLE_EMAIL)"
fi
PORTAL_BEFORE=$(portal_code)
case "$PORTAL_BEFORE" in
  200|301|302|303|307|308) ok "portal answers ($PORTAL_BEFORE) before any change" ;;
  *) die "the portal answers '$PORTAL_BEFORE' even before this script changes anything. Fix that first." ;;
esac

# ---------------------------------------------------------------- 2. secrets
step "2/7  Secrets file ($SECRETS)"
mkdir -p "$SEO_DIR"; chmod 700 "$SEO_DIR"
FIRST_INSTALL=0
if [ ! -f "$SECRETS" ]; then
  umask 077
  echo "# Created by deploy/install.sh on $(date -u +%F). Mode 600, root only. Never share these values." > "$SECRETS"
  FIRST_INSTALL=1
fi
chmod 600 "$SECRETS"; chown root:root "$SECRETS"
for name in POSTGRES_PASSWORD APP_DB_PASSWORD BACKUP_DB_PASSWORD REDIS_PASSWORD; do
  if ! has_secret "$name"; then set_secret "$name" "$(openssl rand -hex 32)"; note "created $name"; fi
done
if ! has_secret MASTER_KEY; then
  MK=$(openssl rand -base64 32)
  set_secret MASTER_KEY "$MK"
  echo
  echo "   A new MASTER KEY was created. It encrypts stored credentials, 2FA secrets and every backup."
  echo "   Without it, backups CAN'T be restored. Write it down or print it now, and keep it offline"
  echo "   (not in email, not in a chat). It is shown only this once:"
  echo
  echo "        $MK"
  echo
  while :; do
    a=""; read -rp "   Type SAVED once you've written it down: " a || die "no answer; the master key is saved in $SECRETS (MASTER_KEY) on the server"
    [ "$a" = SAVED ] && break
  done
  unset MK
  clear 2>/dev/null || true
fi
ok "database, queue and master keys in place"
# The key folder must always exist: compose bind-mounts it read-only into the app containers.
# Root-owned, mode 711: the container user can open a file whose name it knows, but can't list.
mkdir -p "$KEY_DIR"; chown root:root "$KEY_DIR"; chmod 711 "$KEY_DIR"
if [ -f "$GOOGLE_KEY" ]; then chown "$APP_UID:$APP_UID" "$GOOGLE_KEY"; chmod 400 "$GOOGLE_KEY"; fi
if [ "$NEW_KEY" = 1 ] || ! has_secret OPENROUTER_API_KEY; then
  echo
  echo "   Paste your OpenRouter API key (openrouter.ai > Keys). It is hidden as you type."
  echo "   Press Enter without typing to skip; the machine then runs, but can't write until you add it."
  ask_secret OPENROUTER_API_KEY "OpenRouter key" hidden
  if has_secret OPENROUTER_API_KEY; then ok "OpenRouter key saved"; else note "skipped. To add it later: install.sh --new-key"; fi
fi
grep -qE '^ALERT_EMAIL_TO=' "$SECRETS" || set_secret ALERT_EMAIL_TO "stepan@monetizebrands.com"
if [ "$DO_ALERTS" = 1 ] || { [ "$FIRST_INSTALL" = 1 ] && yes_no "Set up alerts (Telegram and email) now? You can do it later with --alerts."; }; then
  echo "   Telegram: create a bot with @BotFather and paste its token; send the bot a message, then paste your chat id"
  echo "   (RUNBOOK, 'Alerts', shows how to find it). Email: a Resend API key, or an SMTP URL. Enter skips any item."
  ask_secret TELEGRAM_BOT_TOKEN "Telegram bot token" hidden
  ask_secret TELEGRAM_CHAT_ID "Telegram chat id"
  ask_secret RESEND_API_KEY "Resend API key (or Enter to use SMTP instead)" hidden
  has_secret RESEND_API_KEY || ask_secret SMTP_URL "SMTP URL, e.g. smtps://user:app-password@smtp.gmail.com:465" hidden
  ask_secret ALERT_EMAIL_FROM "Send alerts from (an address on a domain your email provider has verified)"
  ok "alert settings saved (send a test from the Account page)"
fi
if [ "$DO_BACKUPS" = 1 ] || { [ "$FIRST_INSTALL" = 1 ] && yes_no "Set up the offsite backup bucket now? You can do it later with --backups."; }; then
  echo "   Backblaze B2: create a private bucket and an application key for it (RUNBOOK, 'Backups'). Enter skips any item."
  ask_secret BACKUP_S3_ENDPOINT "S3 endpoint, e.g. https://s3.us-west-004.backblazeb2.com"
  ask_secret BACKUP_S3_REGION "Region, e.g. us-west-004"
  ask_secret BACKUP_S3_BUCKET "Bucket name"
  ask_secret BACKUP_S3_KEY_ID "Key ID"
  ask_secret BACKUP_S3_SECRET "Application key" hidden
  ok "backup settings saved"
fi
if [ "$DO_MONITORING" = 1 ] || { [ "$FIRST_INSTALL" = 1 ] && yes_no "Set up the Healthchecks.io ping now? You can do it later with --monitoring."; }; then
  ask_secret HEALTHCHECKS_URL "Ping URL from healthchecks.io (https://hc-ping.com/...)"
  ok "monitoring saved"
fi
if [ "$GOOGLE_FLAG" = 1 ]; then
  install_google_key "$GOOGLE_SRC" "$GOOGLE_EMAIL"
elif [ "$FIRST_INSTALL" = 1 ] && yes_no "Connect Google (Search Console, Analytics, PageSpeed) now? You can do it later with --google."; then
  echo "   The service-account key file (.json) must already be on this server (RUNBOOK, 'Phase 2: measurement setup')."
  read -rp "   Path of the key file, e.g. /root/my-key.json (Enter skips): " GOOGLE_SRC || true
  if [ -n "$GOOGLE_SRC" ]; then
    if ! command -v python3 >/dev/null; then note "python3 is missing, so the key can't be checked; skipped"
    elif GOOGLE_EMAIL=$(google_key_email "$GOOGLE_SRC"); then install_google_key "$GOOGLE_SRC" "$GOOGLE_EMAIL"
    else note "skipped. Fix the file, then run: install.sh --google <file>"; fi
  fi
fi
if [ "$DO_DATAFORSEO" = 1 ] || { [ "$FIRST_INSTALL" = 1 ] && yes_no "Set up DataForSEO (rank tracking) now? You can do it later with --dataforseo."; }; then
  echo "   Use the API password from the DataForSEO dashboard (API Access), not your account password."
  echo "   Enter keeps what's already saved."
  ask_secret DATAFORSEO_LOGIN "DataForSEO login (your account email)"
  ask_secret DATAFORSEO_PASSWORD "DataForSEO API password (hidden)" hidden
  if has_secret DATAFORSEO_LOGIN && has_secret DATAFORSEO_PASSWORD; then ok "DataForSEO saved (press Test connection on the Data page)"
  else note "DataForSEO isn't complete yet. To finish later: install.sh --dataforseo"; fi
fi

# ---------------------------------------------------------------- 3. containers
step "3/7  Starting the machine (first time: a few minutes to build)"
# containers whose settings changed (for example a new key in the secrets file) are recreated here
dc up -d --build --remove-orphans
if [ "$GOOGLE_CHANGED" = 1 ]; then dc restart api worker scheduler >/dev/null; note "restarted so the new Google key is read"; fi
note "waiting for it to answer"
healthy=0
for _ in $(seq 1 60); do
  if curl -s --max-time 3 http://127.0.0.1:3411/api/health | grep -q '"ok":true'; then healthy=1; break; fi
  sleep 3
done
[ "$healthy" = 1 ] || { dc ps -a; dc logs --tail 40 migrate api worker; die "the machine didn't become healthy within 3 minutes"; }
ok "database, queue, API, worker and scheduler running"
if dc logs worker 2>/dev/null | grep -q "does not know these model IDs"; then
  note "WARNING: OpenRouter doesn't recognise a model ID in config/owner.yaml (see: docker compose logs worker)"
fi
psql_count() { dc exec -T postgres psql -U seo -d seo -tAc "$1" 2>/dev/null | tr -d '[:space:]' || echo "?"; }

# ---------------------------------------------------------------- 4. data
step "4/7  Your v2 data"
CLIENTS=$(psql_count "SELECT count(*) FROM clients")
if [ "$CLIENTS" = "0" ]; then
  OUT=$(dc exec -T api node apps/server/dist/import-legacy.js) || { echo "$OUT"; die "the import failed"; }
  echo "$OUT" | grep -q '"ok": true' || { echo "$OUT"; die "the import ran but its check failed"; }
  ok "imported: 1 client, 12 assets, 4 page snapshots (checked against the export)"
elif [[ "$CLIENTS" =~ ^[0-9]+$ ]]; then
  ok "already imported ($CLIENTS client(s) in the database); left as it is"
else
  die "couldn't read the database to check the import"
fi

# ---------------------------------------------------------------- 5. owner account
step "5/7  Your sign-in"
OWNERS=$(psql_count "SELECT count(*) FROM users WHERE role = 'owner'")
if [ "$OWNERS" = "0" ]; then
  echo "   Create your owner account. You'll set up two-step sign-in (an authenticator app) at your first sign-in."
  dc exec api node apps/server/dist/cli.js create-owner stepan@monetizebrands.com || die "couldn't create the owner account"
  ok "owner account created"
elif [[ "$OWNERS" =~ ^[0-9]+$ ]]; then
  ok "owner account exists"
else
  die "couldn't read the accounts table"
fi

# ---------------------------------------------------------------- 6. caddy
step "6/7  Web address $SITE"
NEED_SITE_FILE=1
if [ -f "$SITE_FILE" ] && cmp -s "$SITE_FILE" "$TEMPLATE"; then NEED_SITE_FILE=0; fi
NEED_IMPORT=1
grep -qxF "$IMPORT_LINE" "$CADDYFILE" && NEED_IMPORT=0
if [ "$NEED_SITE_FILE" = 0 ] && [ "$NEED_IMPORT" = 0 ]; then
  ok "site already set up"
else
  STAMP=$(date +%Y%m%d-%H%M%S)
  cp -p "$CADDYFILE" "$CADDYFILE.bak-$STAMP"
  OLD_SITE=""
  # backups of the site file go next to the Caddyfile, not into sites/ (which Caddy imports)
  if [ -f "$SITE_FILE" ]; then OLD_SITE="$CADDY_DIR/$SITE.caddy.bak-$STAMP"; cp -p "$SITE_FILE" "$OLD_SITE"; fi
  rollback() {
    cp -p "$CADDYFILE.bak-$STAMP" "$CADDYFILE"
    if [ -n "$OLD_SITE" ]; then cp -p "$OLD_SITE" "$SITE_FILE"; else rm -f "$SITE_FILE"; fi
  }
  mkdir -p "$SITES_DIR"
  if [ "$NEED_SITE_FILE" = 1 ]; then
    cp "$TEMPLATE" "$SITE_FILE"; chmod 644 "$SITE_FILE"
    if [ -n "$OLD_SITE" ] && grep -q basic_auth "$OLD_SITE"; then note "the temporary Caddy password is removed: the app's own sign-in (with 2FA) replaces it"; fi
  fi
  if [ "$NEED_IMPORT" = 1 ]; then printf '\n%s\n' "$IMPORT_LINE" >> "$CADDYFILE"; fi
  if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/tmp/seo-caddy-validate.log 2>&1; then
    rollback
    tail -5 /tmp/seo-caddy-validate.log
    die "Caddy rejected the new config, so it was put back exactly as it was (Caddy was not reloaded)"
  fi
  ok "Caddy config valid"
  if ! systemctl reload caddy; then
    rollback; systemctl reload caddy || true
    die "Caddy failed to reload; the previous config was put back"
  fi
  sleep 3
  PORTAL_AFTER=$(portal_code)
  if [ "$PORTAL_AFTER" != "$PORTAL_BEFORE" ]; then
    rollback; systemctl reload caddy || true
    die "the portal answered $PORTAL_AFTER instead of $PORTAL_BEFORE after the change, so the change was undone"
  fi
  ok "Caddy reloaded; portal still answers ($PORTAL_AFTER)"
fi

# ---------------------------------------------------------------- 7. final check
step "7/7  Final check"
code=""
for _ in $(seq 1 20); do   # the HTTPS certificate is issued on first use; give it up to a minute
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$SITE_URL" || true)
  [ "$code" = 302 ] && break
  sleep 3
done
if [ "$code" = 302 ]; then ok "$SITE_URL sends visitors to the sign-in page (as it should)"
else note "$SITE_URL answered '$code' (expected 302). If it's 000, wait a minute and open it in your browser."; fi
PORTAL_END=$(portal_code)
if [ "$PORTAL_END" = "$PORTAL_BEFORE" ]; then ok "portal unchanged ($PORTAL_END)"
else note "portal answered $PORTAL_END (was $PORTAL_BEFORE): check it in your browser now"; fi

printf '\n\033[1mDone.\033[0m Open %s in your browser and sign in. The QR code for two-step sign-in\nappears there, in the browser, at your first sign-in (not in this terminal).\n' "$SITE_URL"
# what's still optional and not set up (each can be done any time)
LATER=""
has_secret TELEGRAM_BOT_TOKEN || has_secret RESEND_API_KEY || has_secret SMTP_URL || LATER="$LATER\n   alerts      bash $APP_DIR/deploy/install.sh --alerts"
has_secret BACKUP_S3_BUCKET || LATER="$LATER\n   backups     bash $APP_DIR/deploy/install.sh --backups   (until then backups stay on the server only)"
has_secret HEALTHCHECKS_URL || LATER="$LATER\n   monitoring  bash $APP_DIR/deploy/install.sh --monitoring"
if [ ! -f "$GOOGLE_KEY" ]; then
  LATER="$LATER\n   google      bash $APP_DIR/deploy/install.sh --google /root/<key-file>.json   (RUNBOOK, 'Phase 2')"
elif ! has_secret PAGESPEED_API_KEY; then
  LATER="$LATER\n   pagespeed   bash $APP_DIR/deploy/install.sh --google $GOOGLE_KEY   (keeps the Google key, asks for the PageSpeed key)"
fi
if ! has_secret DATAFORSEO_LOGIN || ! has_secret DATAFORSEO_PASSWORD; then
  LATER="$LATER\n   dataforseo  bash $APP_DIR/deploy/install.sh --dataforseo"
fi
[ -n "$LATER" ] && printf '\nNot set up yet (optional, any time):%b\n' "$LATER"
printf 'Status any time:  cd %s && docker compose --env-file %s ps\n' "$APP_DIR" "$SECRETS"
printf 'Restore test:     bash %s/deploy/restore.sh\n' "$APP_DIR"
printf 'Calibration:      cd %s && docker compose --env-file %s exec api node apps/server/dist/calibrate.js\n\n' "$APP_DIR" "$SECRETS"

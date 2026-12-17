#!/usr/bin/env bash
# SEO Asset Machine: install or update on the VPS with one command.
#
#   bash /opt/seo/seo-machine/deploy/install.sh            install, or update after new code
#   bash /opt/seo/seo-machine/deploy/install.sh --new-password   change the site password
#   bash /opt/seo/seo-machine/deploy/install.sh --new-key        replace the OpenRouter key
#
# Run as root on the server. Safe to run again: anything already done is left as it is.
# You type only two things, into this terminal: your OpenRouter key and the site password.
# Nothing you type is shown, logged or sent anywhere except into /opt/seo/secrets.env
# (key) and Caddy's config (password, stored only as a bcrypt hash).
#
# It never edits the portal's Caddy block, never restarts Caddy (only a graceful reload,
# after `caddy validate`), and checks https://portal.monetizebrands.com before and after.
# If anything about Caddy goes wrong it puts the previous config back by itself.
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
NEW_PASSWORD=0; NEW_KEY=0
for arg in "$@"; do
  case "$arg" in
    --new-password) NEW_PASSWORD=1 ;;
    --new-key) NEW_KEY=1 ;;
    *) echo "unknown option: $arg (use --new-password and/or --new-key)" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok   %s\n' "$*"; }
note() { printf '   ..   %s\n' "$*"; }
die()  { printf '\n\033[1;31m   STOPPED:\033[0m %s\n   Nothing else was changed. Send this screen to the build chat.\n' "$*" >&2; exit 1; }
dc()   { docker compose --project-directory "$APP_DIR" --env-file "$SECRETS" "$@"; }
portal_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$PORTAL_URL" || true; }

# ---------------------------------------------------------------- 1. checks
step "1/6  Checking the server"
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
PORTAL_BEFORE=$(portal_code)
case "$PORTAL_BEFORE" in
  200|301|302|303|307|308) ok "portal answers ($PORTAL_BEFORE) before any change" ;;
  *) die "the portal answers '$PORTAL_BEFORE' even before this script changes anything. Fix that first." ;;
esac

# ---------------------------------------------------------------- 2. secrets
step "2/6  Secrets file ($SECRETS)"
mkdir -p "$SEO_DIR"
if [ ! -f "$SECRETS" ]; then
  umask 077
  {
    echo "# Created by deploy/install.sh on $(date -u +%F). Mode 600, root only. Never share these values."
    echo "POSTGRES_PASSWORD=$(openssl rand -hex 32)"
    echo "REDIS_PASSWORD=$(openssl rand -hex 32)"
    echo "OPENROUTER_API_KEY="
  } > "$SECRETS"
  ok "created, with new random database and queue passwords"
else
  ok "already exists, kept as it is"
fi
chmod 600 "$SECRETS"; chown root:root "$SECRETS"
if [ "$NEW_KEY" = 1 ] || ! grep -qE '^OPENROUTER_API_KEY=.+' "$SECRETS"; then
  echo
  echo "   Paste your OpenRouter API key (openrouter.ai > Keys). It is hidden as you type."
  echo "   Press Enter without typing to skip; the machine then runs, but can't write until you add it."
  read -rsp "   OpenRouter key: " ORKEY; echo
  if [ -n "$ORKEY" ]; then
    case "$ORKEY" in sk-or-*) ;; *) note "that doesn't start with sk-or-; saving it anyway" ;; esac
    tmp=$(mktemp "$SEO_DIR/.secrets.XXXXXX")
    grep -v '^OPENROUTER_API_KEY=' "$SECRETS" > "$tmp" || true
    printf 'OPENROUTER_API_KEY=%s\n' "$ORKEY" >> "$tmp"
    chmod 600 "$tmp"; mv "$tmp" "$SECRETS"
    ok "key saved"
  else
    note "skipped. To add it later, run this script again."
  fi
  unset ORKEY
fi

# ---------------------------------------------------------------- 3. containers
# (a changed key is picked up because `up -d` recreates containers whose settings changed)
step "3/6  Starting the machine (first time: a few minutes to build)"
dc up -d --build --remove-orphans
note "waiting for it to answer"
healthy=0
for _ in $(seq 1 60); do
  if curl -s --max-time 3 http://127.0.0.1:3411/api/health | grep -q '"ok":true'; then healthy=1; break; fi
  sleep 3
done
[ "$healthy" = 1 ] || { dc ps; dc logs --tail 40 api worker; die "the machine didn't become healthy within 3 minutes"; }
ok "database, queue, API and worker running"
if dc logs worker 2>/dev/null | grep -q "does not know these model IDs"; then
  note "WARNING: OpenRouter doesn't recognise a model ID in config/owner.yaml (see: docker compose logs worker)"
fi

# ---------------------------------------------------------------- 4. data
step "4/6  Your v2 data"
CLIENTS=$(dc exec -T postgres psql -U seo -d seo -tAc "SELECT count(*) FROM clients" 2>/dev/null | tr -d '[:space:]' || echo "?")
if [ "$CLIENTS" = "0" ]; then
  OUT=$(dc exec -T api node apps/server/dist/import-legacy.js) || { echo "$OUT"; die "the import failed"; }
  echo "$OUT" | grep -q '"ok": true' || { echo "$OUT"; die "the import ran but its check failed"; }
  ok "imported: 1 client, 12 assets, 4 page snapshots (checked against the export)"
elif [[ "$CLIENTS" =~ ^[0-9]+$ ]]; then
  ok "already imported ($CLIENTS client(s) in the database); left as it is"
else
  die "couldn't read the database to check the import"
fi

# ---------------------------------------------------------------- 5. caddy
step "5/6  Web address $SITE (behind a password)"
NEED_SITE_FILE=1
if [ -f "$SITE_FILE" ] && ! grep -q REPLACE_WITH_HASH "$SITE_FILE" && [ "$NEW_PASSWORD" = 0 ]; then
  NEED_SITE_FILE=0; ok "site already set up; password unchanged (use --new-password to change it)"
fi
NEED_IMPORT=1
grep -qxF "$IMPORT_LINE" "$CADDYFILE" && NEED_IMPORT=0

if [ "$NEED_SITE_FILE" = 1 ] || [ "$NEED_IMPORT" = 1 ]; then
  HASH=""
  if [ "$NEED_SITE_FILE" = 1 ]; then
    echo
    echo "   Choose a password for $SITE (user name: stepan). Hidden as you type; at least 12 characters."
    while :; do
      read -rsp "   Password: " PW1; echo
      read -rsp "   Same again: " PW2; echo
      if [ "$PW1" != "$PW2" ]; then echo "   They don't match; try again."; continue; fi
      if [ "${#PW1}" -lt 12 ]; then echo "   Too short; use at least 12 characters."; continue; fi
      break
    done
    # Without --plaintext, Caddy reads the password from stdin and prints only the hash:
    # https://caddyserver.com/docs/command-line#caddy-hash-password
    HASH=$(printf '%s\n' "$PW1" | caddy hash-password 2>/dev/null | tail -n 1)
    unset PW1 PW2
    [[ "$HASH" =~ ^\$2[aby]\$ ]] || die "caddy hash-password didn't return a bcrypt hash"
  fi

  STAMP=$(date +%Y%m%d-%H%M%S)
  cp -p "$CADDYFILE" "$CADDYFILE.bak-$STAMP"
  OLD_SITE=""
  if [ -f "$SITE_FILE" ]; then OLD_SITE="$SITE_FILE.bak-$STAMP"; cp -p "$SITE_FILE" "$OLD_SITE"; fi
  rollback() {
    cp -p "$CADDYFILE.bak-$STAMP" "$CADDYFILE"
    if [ -n "$OLD_SITE" ]; then cp -p "$OLD_SITE" "$SITE_FILE"; else rm -f "$SITE_FILE"; fi
  }

  mkdir -p "$SITES_DIR"
  if [ "$NEED_SITE_FILE" = 1 ]; then
    content=$(<"$TEMPLATE")
    content=${content//REPLACE_WITH_HASH/"$HASH"}
    printf '%s\n' "$content" > "$SITE_FILE"
    chmod 644 "$SITE_FILE"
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

# ---------------------------------------------------------------- 6. final check
step "6/6  Final check"
code=""
for _ in $(seq 1 20); do   # the HTTPS certificate is issued on first use; give it up to a minute
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$SITE_URL" || true)
  [ "$code" = 401 ] && break
  sleep 3
done
if [ "$code" = 401 ]; then ok "$SITE_URL asks for the password (as it should)"
else note "$SITE_URL answered '$code' (expected 401). If it's 000, wait a minute and open it in your browser."; fi
PORTAL_END=$(portal_code)
if [ "$PORTAL_END" = "$PORTAL_BEFORE" ]; then ok "portal unchanged ($PORTAL_END)"
else note "portal answered $PORTAL_END (was $PORTAL_BEFORE): check it in your browser now"; fi

printf '\n\033[1mDone.\033[0m Open %s and sign in as "stepan" with your password.\n' "$SITE_URL"
printf 'Status any time:  cd %s && docker compose --env-file %s ps\n\n' "$APP_DIR" "$SECRETS"

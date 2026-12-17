#!/usr/bin/env bash
# Restore test: downloads the newest offsite backup (or a given one), decrypts it, restores it
# into a scratch database and checks every table count. The live database is not touched.
#   bash /opt/seo/seo-machine/deploy/restore.sh                    newest offsite backup
#   bash /opt/seo/seo-machine/deploy/restore.sh <key>              a specific offsite backup
#   bash /opt/seo/seo-machine/deploy/restore.sh --file /backups/seo-....dump.enc   a local copy
#   add --keep to leave the scratch database "seo_restore_test" for inspection
set -euo pipefail
APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SECRETS=${SEO_DIR:-/opt/seo}/secrets.env
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
exec docker compose --project-directory "$APP_DIR" --env-file "$SECRETS" --profile tools run --rm -T tools node apps/server/dist/restore.js "$@"

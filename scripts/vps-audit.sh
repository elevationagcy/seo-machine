#!/usr/bin/env bash
# =============================================================================
# SEO Asset Machine, Phase 0: read-only VPS audit
#
# THIS SCRIPT CHANGES NOTHING. It only reads system state: no installs, no
# restarts, no config edits, no file writes on the server.
#
# It never prints environment variables, .env files, keys or passwords.
#
# Run it FROM YOUR MAC (not on the server), in the folder where you saved it:
#
#   ssh root@186.242.209.46 'bash -s' < vps-audit.sh > vps-audit-output.txt 2>&1
#
# If SSH asks for a password, type it into your own terminal. Never paste it
# into a chat. When it finishes, attach vps-audit-output.txt to the chat.
# =============================================================================
set +e
export LC_ALL=C

# Run as root directly, or via passwordless sudo if logged in as another user.
# "sudo -n" never prompts: if a password would be needed, that check is skipped.
if [ "$(id -u)" -eq 0 ]; then S=""; else S="sudo -n"; fi

section() { printf '\n\n===== %s =====\n' "$1"; }
run() {
  # run "<label>" <command...>; prints the command, then its output (max 60 s)
  local label="$1"; shift
  printf '\n--- %s\n$ %s\n' "$label" "$*"
  timeout 60 "$@" 2>&1 || printf '(exit %s)\n' "$?"
}
have() { command -v "$1" >/dev/null 2>&1; }

section "0. Identity"
run "date (UTC)" date -u
run "hostname" hostname
run "whoami" whoami
run "uptime" uptime
run "OS release" cat /etc/os-release
run "kernel" uname -a

section "1. Capacity"
run "CPU count" nproc
run "memory" free -h
run "swap" swapon --show
run "disks" df -h -x tmpfs -x devtmpfs -x squashfs -x overlay
run "biggest directories" bash -c "$S du -sh /var/lib/docker /var/log /opt /srv /home /root /var/www 2>/dev/null"

section "2. Running services"
run "systemd services (running)" systemctl list-units --type=service --state=running --no-pager --no-legend
run "failed units" systemctl --failed --no-pager --no-legend

section "3. Listening ports"
if have ss; then run "listening TCP sockets" $S ss -tlnp
else run "listening TCP sockets (netstat)" $S netstat -tlnp; fi

section "4. Reverse proxy"
for b in nginx caddy apache2 httpd traefik haproxy; do
  if have "$b"; then printf 'found: %s at %s\n' "$b" "$(command -v "$b")"; fi
done
if have nginx; then
  run "nginx version" nginx -v
  run "nginx config test" $S nginx -t
  run "sites-enabled" ls -la /etc/nginx/sites-enabled /etc/nginx/conf.d
  run "full nginx config (nginx -T)" $S nginx -T
fi
if have caddy; then
  run "caddy version" caddy version
  # How Caddy is started tells us whether config lives in the Caddyfile or was
  # pushed through the admin API (--resume). Editing a Caddyfile on an
  # API-managed server would wipe the live config, so this decides the method.
  run "caddy unit (start command and user)" systemctl show caddy -p ExecStart -p ExecReload -p User
  run "caddy config folder" $S ls -la /etc/caddy
  run "caddy autosave (API-managed config?)" $S ls -la /var/lib/caddy/.config/caddy
fi
if [ -f /etc/caddy/Caddyfile ]; then
  printf '\n(If a line below holds a password, token or key, it will show as written.\n Caddyfiles normally reference secrets as {env.NAME}, which is safe to share.)\n'
  run "Caddyfile" $S cat /etc/caddy/Caddyfile
fi

section "5. TLS certificates"
if have certbot; then run "certbot certificates" $S certbot certificates
else printf 'certbot not installed\n'; fi
run "letsencrypt live dirs" $S ls -la /etc/letsencrypt/live

section "6. Docker"
if have docker; then
  run "docker version" docker --version
  run "docker compose version" docker compose version
  run "containers (all)" $S docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
  run "compose projects" $S docker compose ls -a
  run "networks" $S docker network ls
  run "volume names" $S docker volume ls --format '{{.Name}}'
  run "docker disk usage" $S docker system df
else
  printf 'docker not installed\n'
fi

section "7. Node and PM2 (project 1 is likely here)"
run "node version" bash -c 'command -v node && node -v'
run "npm version" bash -c 'command -v npm && npm -v'
if have pm2; then run "pm2 list (current user)" pm2 list; fi
run "pm2 homes" bash -c "$S ls -d /root/.pm2 /home/*/.pm2 2>/dev/null"
for d in /home/*/.pm2; do
  [ -d "$d" ] || continue
  u="$(basename "$(dirname "$d")")"
  if [ "$(id -u)" -eq 0 ]; then run "pm2 list as $u" runuser -l "$u" -c 'pm2 list'
  else run "pm2 list as $u" sudo -n -u "$u" bash -lc 'pm2 list'; fi
done
# Process list: user, pid, memory, command name and the first 100 characters of
# its arguments only (environment variables are never shown by ps).
run "top processes by memory" bash -c "ps -eo user,pid,%cpu,%mem,rss,comm,args --sort=-%mem | head -25 | cut -c1-200"

section "7b. Who runs each long-lived service (no environment values printed)"
for s in client-portal portal-review hermes-console-worker up-hermes-dashboard caddy docker; do
  run "$s" systemctl show "$s" -p User -p Group -p SupplementaryGroups -p WorkingDirectory -p MemoryCurrent -p NRestarts
done
run "hermes and gunicorn processes" bash -c "ps -o user,pid,rss,etime,comm -C hermes,gunicorn,python3,python"
run "docker group members" getent group docker
run "user 1000" getent passwd 1000
run "who can read /opt" ls -la /opt

section "8. Databases and caches already on the host"
for b in psql postgres redis-server redis-cli mysql mysqld mongod; do
  if have "$b"; then printf 'found: %s\n' "$b"; fi
done

section "9. Firewall"
if have ufw; then run "ufw status" $S ufw status verbose; fi
run "iptables rule count" bash -c "$S iptables -S 2>/dev/null | wc -l"

section "10. Scheduled jobs"
run "root crontab" $S crontab -l
run "/etc/cron.d" ls -la /etc/cron.d
run "systemd timers" systemctl list-timers --no-pager --no-legend

section "11. Project 1 health (read-only HTTP checks)"
if have curl; then
  run "portal.monetizebrands.com status" curl -sS -o /dev/null -w 'HTTP %{http_code} in %{time_total}s\n' https://portal.monetizebrands.com
  run "seo.monetizebrands.com DNS" getent hosts seo.monetizebrands.com
  run "this server's public IPv4" curl -sS -4 https://api.ipify.org
fi

section "12. Tooling"
run "git" bash -c 'command -v git && git --version'
run "unattended upgrades" bash -c "systemctl is-enabled unattended-upgrades 2>&1"

section "DONE"
printf 'Audit finished at %s. Nothing on the server was changed.\n' "$(date -u)"

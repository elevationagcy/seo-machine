# VPS audit and coexistence plan (Phase 0)

**Status: first audit received 14 Dec 2026 (owner's own command set, run as root). One short follow-up check is outstanding (section 4).**

The first paste that day came from the owner's Mac, not the server (zsh, macOS disks, no `nginx`/`ss`/`free`/`systemctl`). It was discarded. Everything below comes from the server output.

---

## 1. What the server is running

| Item | Found | Prompt assumed |
|---|---|---|
| CPU | **1 vCPU** | 1 vCPU (KVM 1) |
| RAM | **3.8 GB total, 1.7 GB used, 2.2 GB available** | 4 GB |
| Swap | **2 GB already present** (44 MB used) | "add 2 GB if none" (not needed) |
| Disk | **48 GB, 24 GB used, 25 GB free (49%)** | ~50 GB, ~23 GB used |
| OS | Ubuntu (apt suggestions confirm it); exact version not printed | Ubuntu 26.04 LTS |
| Reverse proxy | **Caddy** (`caddy.service`), listening on `*:80`, `*:443`, admin API on `127.0.0.1:2019` | **nginx**. There is no nginx on this server. |
| Project 1 | **`client-portal.service`** ("Agency client reporting portal"): gunicorn (Python) on `127.0.0.1:8924`, behind Caddy | PM2 / Node. There is no PM2 on this server. |
| Other project 1 parts | `portal-review.service` ("MonetizeBrands Telegram portal review worker") | not mentioned |
| **Hermes agent** | **Already installed and running:** `hermes-console-worker.service`, `up-hermes-dashboard.service` (loopback only), `hermes` processes listening on `127.0.0.1:9119` and `127.0.0.1:34263` | "Don't install Hermes until the owner asks" (Phase 7) |
| Docker | **29.10.1, Compose v5.8.1, running, zero containers** | present |
| Other | chrony, cron, unattended-upgrades, qemu-guest-agent | not mentioned |

### Ports in use (all others free)

| Port | Bound to | Owner |
|---|---|---|
| 22 | all interfaces | sshd |
| 53 | 127.0.0.53, 127.0.0.54 | systemd-resolved |
| 80, 443 | all interfaces | Caddy (public) |
| 2019 | 127.0.0.1 | Caddy admin API |
| 8924 | 127.0.0.1 | client portal (gunicorn) |
| 9119, 34263 | 127.0.0.1 | Hermes |

---

## 2. Consequences for the build

### 2.1 Reverse proxy: reuse the host's Caddy (not nginx)
The prompt says to reuse the host's existing proxy and names nginx as the likely one. The host proxy is Caddy, so the plan reuses Caddy, and **certbot is not needed**: Caddy obtains and renews the certificate for `seo.monetizebrands.com` by itself once the DNS points here (which it does, per the owner).

The exact method depends on how Caddy is configured, which the follow-up check shows:
- **If Caddy runs from `/etc/caddy/Caddyfile`** (the normal Ubuntu package setup): add one new site block for `seo.monetizebrands.com`, in its own file, pulled in with a single `import` line. Project 1's site block is never edited.
- **If Caddy's config was pushed through its admin API** (`--resume` in the start command, or a populated autosave file): editing the Caddyfile and reloading would **wipe the live config and take the portal down**. In that case the new site is added through the same API as a separate route, never by replacing the whole config.

Every change is validated before it goes live (`caddy validate --config /etc/caddy/Caddyfile`, the Caddy equivalent of `nginx -t`), then applied with `systemctl reload caddy`, which is graceful (no dropped connections). `systemctl restart caddy` is never used.

### 2.2 Docker is free to use, carefully
Project 1 doesn't use Docker (zero containers), so our compose stack can't disturb it. Docker daemon settings still aren't changed, so the daemon never needs a restart.

### 2.3 Hermes is already on the host. This is the most important finding.
Section 12.3 of the build prompt requires any agent runtime to run in its own container with:
- no Docker socket,
- no access to the secrets file,
- no network route to Postgres, Redis or the API,
- terminal and file tools turned off,
- only the MCP endpoint and a scoped token.

**The Hermes that is running today does not meet that design.** It runs as ordinary host processes. What it can reach depends on which Linux user runs it, which the follow-up check shows:

| If Hermes runs as | It could | Risk to guardrails 5 and 7 |
|---|---|---|
| **root** | read `/opt/seo/secrets.env`, use the Docker socket, read the database files, and connect to container IPs directly | **High.** The secrets file and the publish gate can't be protected from it. |
| a normal user in the `docker` group | control Docker, which is equivalent to root | **High** |
| a normal user, not in `docker` | reach `127.0.0.1` ports and container IPs on the Docker bridge, but not read root-owned files | **Medium.** Manageable with the hardening below. |

**Hardening built in from Phase 1 either way**, because a process on the host can open connections to Docker container IPs even when no ports are published:
- Postgres uses a strong password with scram authentication, and the audit-log role has no UPDATE or DELETE rights.
- Redis requires a password (`requirepass`, plus ACLs).
- `/opt/seo/secrets.env` is owned by root with mode 600, and the master encryption key lives only there.
- The API accepts nothing without authentication, and API tokens can never create publish authorizations (guardrail 3).

**Owner decision needed (D-009):** keep Hermes as it is and accept the matching risk level, move it into the isolated container design now, or stop it until Phase 7. My recommendation depends on the follow-up output. If Hermes runs as root, it should be moved or stopped before any client credential is stored on this server.

### 2.4 Memory: the upgrade is required, and maybe KVM 4
- Today: 2.2 GB available with the portal and Hermes running, on 1 vCPU.
- Project 2 at steady state is estimated at 1.2 to 1.8 GB (Postgres, Redis, API, worker, scheduler), plus spikes for builds and report PDF rendering (headless Chromium).
- On KVM 1 that would push the server into swap and slow the portal. **KVM 2 (2 vCPU, 8 GB) before Phase 1 is confirmed as necessary.**
- The prompt says to recommend KVM 4 "only if an agent runtime is added later". An agent runtime is **already** running, so the follow-up check measures Hermes's memory. If Hermes plus the portal use more than about 2.5 GB, KVM 4 is the safer choice.

---

## 3. Coexistence plan

### 3.1 Principles
1. `client-portal.service`, `portal-review.service`, Caddy's existing site blocks and the Hermes services are never edited, restarted or stopped by this build.
2. Every project 2 port binds to `127.0.0.1` only. Postgres and Redis publish no host ports at all.
3. Every change has a rollback, run and checked before the next change.
4. `https://portal.monetizebrands.com` is checked before and after every change. **Baseline: it loaded its "Client sign-in" page on 15 Dec 2026.**

### 3.2 Ports

| Service | Host binding | Notes |
|---|---|---|
| `web` | `127.0.0.1:3410` | free |
| `api` | `127.0.0.1:3411` | free |
| `mcp` | `127.0.0.1:3412` | free (Phase 5) |
| `postgres`, `redis` | none | internal Docker network `seo_internal` only, passwords required |
| `worker`, `scheduler` | none | no inbound ports |
| `wordpress-test` | none | test network only |

### 3.3 Caddy site block (Caddyfile case)
New file `/etc/caddy/sites/seo.monetizebrands.com.caddy`:

```caddy
seo.monetizebrands.com {
    encode zstd gzip
    handle /api/* {
        reverse_proxy 127.0.0.1:3411
    }
    handle {
        reverse_proxy 127.0.0.1:3410
    }
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options nosniff
        Referrer-Policy strict-origin-when-cross-origin
        -Server
    }
}
```

Plus one line at the end of `/etc/caddy/Caddyfile`: `import /etc/caddy/sites/*.caddy`. That's the only edit to the shared file, and it touches no existing block.

### 3.4 Docker
- Compose project `seo` in `/opt/seo`, network `seo_internal` on a subnet that doesn't clash with anything (none exist yet).
- Log rotation per service in the compose file (`json-file`, 10 MB x 3), so `/etc/docker/daemon.json` is never touched.
- Memory limits per container on KVM 2 (8 GB): postgres 1.5 GB, worker 1.5 GB, api 512 MB, web 256 MB, redis 256 MB, scheduler 128 MB, mcp 256 MB.
- Restart policy `unless-stopped`.

### 3.5 The KVM 2 upgrade (before Phase 1)
Hostinger's plan upgrade reboots the server.
1. Take a Hostinger snapshot (hPanel, VPS, Snapshots).
2. Confirm the portal comes back after a reboot: `systemctl is-enabled client-portal portal-review caddy` must print `enabled` three times (the follow-up check includes this).
3. Upgrade. After the reboot, check that the portal loads and run the follow-up check again.

### 3.6 Rollback for every change

| Change | Rollback |
|---|---|
| `/opt/seo` compose stack | `cd /opt/seo && docker compose down` (data volumes kept) |
| Caddy import line and site file | delete the line and the file, `caddy validate --config /etc/caddy/Caddyfile`, `systemctl reload caddy` |
| Caddy API route (API-managed case) | `DELETE` the route by its `@id` through the admin API |
| KVM upgrade | restore the Hostinger snapshot |

---

## 4. Follow-up check (read-only, about 10 seconds)

On the server, as root, paste this one block. It changes nothing and prints no environment values. Then attach `server-check-2.txt`.

```bash
{ echo "=== OS ==="; head -4 /etc/os-release
  echo "=== CADDY START COMMAND ==="; systemctl show caddy -p ExecStart -p ExecReload -p User
  echo "=== CADDY FILES ==="; ls -la /etc/caddy; ls -la /var/lib/caddy/.config/caddy 2>/dev/null
  echo "=== CADDYFILE ==="; cat /etc/caddy/Caddyfile
  echo "=== SERVICE USERS AND MEMORY ==="
  for s in client-portal portal-review hermes-console-worker up-hermes-dashboard caddy; do
    echo "-- $s"; systemctl show $s -p User -p Group -p SupplementaryGroups -p MemoryCurrent -p UnitFileState; done
  echo "=== PROCESSES ==="; ps -o user,pid,rss,etime,comm -C hermes,gunicorn
  echo "=== DOCKER GROUP ==="; getent group docker
  echo "=== USER 1000 ==="; getent passwd 1000
  echo "=== /opt ==="; ls -la /opt
  echo "=== PORTAL ==="; curl -sS -o /dev/null -w "HTTP %{http_code}\n" https://portal.monetizebrands.com
  echo "=== SEO DNS ==="; getent hosts seo.monetizebrands.com
} > ~/server-check-2.txt 2>&1; cat ~/server-check-2.txt
```

**Before sending:** if the Caddyfile section shows anything that looks like a password, token or API key written out in full, replace it with `XXX`. (References like `{env.SOMETHING}` are fine.)

The full script `scripts/vps-audit.sh` covers all of this too and can be re-run any time, for example after the KVM 2 upgrade.

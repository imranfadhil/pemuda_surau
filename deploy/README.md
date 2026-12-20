# Deploying to DigitalOcean (doctl)

Windows (`.bat`) and Linux (`.sh`) scripts that provision and manage the Pemuda Surau
Al-Abqori droplet entirely through **`doctl`** — no need to look up or paste an IP address.
The scripts create the droplet, resolve its public IP automatically, push the code, and can
destroy everything when done.

## Folder layout

```text
deploy/
  configure-env.sh    Shared remote script (patches droplet .env over SSH)
  userdata.sh         Shared DigitalOcean cloud-init script
  windows/            Windows batch scripts (*.bat, seed-config.ps1, config.bat)
  linux/              Linux bash scripts (*.sh, config.sh)
```

## Prerequisites

- `doctl` installed and authenticated: `doctl auth init`
  (install: https://docs.digitalocean.com/reference/doctl/how-to/install/)
- **Windows:** OpenSSH (`ssh`, `scp`, `ssh-keygen`) and `tar` on PATH (built into Windows 10/11)
- **Linux:** `bash`, OpenSSH (`ssh`, `scp`, `ssh-keygen`), `tar`, and `openssl` (optional, for encrypted backup pulls)

## Setup

### Windows (`deploy/windows/`)

1. Create `config.bat` — either let the scripts seed it from your `.env`, or copy `config.example.bat`:
   ```bat
   cd deploy\windows
   seed-config.bat          REM generate config.bat, pre-filled from ..\..\.env
   ```
   `deploy.bat` and `sync.bat` also run this automatically if `config.bat` is missing.
2. Review `deploy\windows\config.bat` and set the infrastructure values that can't come from `.env`
   (at minimum `ADMIN_PHONES`, and `DOMAIN` if you have one).

### Linux (`deploy/linux/`)

1. Create `config.sh` — either let the scripts seed it from your `.env`, or copy `config.example.sh`:
   ```bash
   cd deploy/linux
   ./seed-config.sh         # generate config.sh, pre-filled from ../../.env
   ```
   `deploy.sh` also runs this automatically if `config.sh` is missing.
2. Review `deploy/linux/config.sh` and set the infrastructure values that can't come from `.env`
   (at minimum `ADMIN_PHONES`, and `DOMAIN` if you have one).

Both `deploy/windows/config.bat` and `deploy/linux/config.sh` are gitignored, so your secrets stay local.

### Seeding from `.env`

`seed-config.bat` / `seed-config.sh` reads the project `.env` and pre-fills the matching
app-level settings, so you don't type them twice:

| `config.bat` / `config.sh` | from `.env` |
| --- | --- |
| `ADMIN_PHONES` | `ADMIN_PHONES` |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_BOT_USERNAME` | same names |
| `OTP_CHANNEL` | `OTP_CHANNEL` |
| `SMS_PROVIDER` / `SMS_API_KEY` / `SMS_SENDER_ID` | same names |
| `DOMAIN` | derived from `PUBLIC_URL` |

Infrastructure settings (`PROJECT_NAME`, `REGION`, `SIZE`, `IMAGE`, SSH key) keep the
template defaults. Regenerate at any time with `seed-config.bat -Force` (Windows) or
`./seed-config.sh --force` (Linux).

## Scripts

| Windows (`deploy/windows/`) | Linux (`deploy/linux/`) | What it does |
| --- | --- | --- |
| `deploy.bat` | `deploy.sh` | Create droplet (if needed) → push code → start stack |
| `sync.bat` | `sync.sh` | Push code changes and restart (keeps server `.env`) |
| `sync.bat --restart` | `sync.sh --restart` | Push code and force a Docker rebuild |
| `seed-config.bat` | `seed-config.sh` | Generate `config.bat` / `config.sh` from `.env` (`-Force` / `--force` to regenerate) |
| `backup.bat` | `backup.sh` | Manage database backups (`--pull`, `--latest`, `--list`, `--restore`, `--logs`) |
| `simulate.bat` | `simulate.sh` | Seed / clear demo data (`--clear`, `--status`, `--total`, `--teachers`, `--ajk`, `--days`) |
| `destroy.bat` | `destroy.sh` | Delete the droplet and the DO SSH key (prompts twice; see [Shared droplets](#shared-droplets)) |

## Typical workflow

Windows (`deploy\windows\`):
```bat
REM First time (creates the droplet)
deploy.bat

REM After changing code
sync.bat

REM Force a full rebuild
sync.bat --restart

REM Tear everything down
destroy.bat
```

Linux (`deploy/linux/`):
```bash
# First time (creates the droplet)
./deploy.sh

# After changing code
./sync.sh

# Force a full rebuild
./sync.sh --restart

# Tear everything down
./destroy.sh
```

## Backups

The stack runs a `backup` service that takes a nightly `pg_dump` and can upload
it to Cloudflare R2 (free tier). See **[../backup/README.md](../backup/README.md)**
for setup and restore instructions.

```bat
backup.bat              REM take a backup now (on the droplet)
backup.bat --latest     REM download the newest dump to your machine
backup.bat --pull <file.dump>   REM download a specific dump
backup.bat --list       REM list local + remote backups
backup.bat --restore    REM restore the latest backup (DESTRUCTIVE)
```

## Demo data

`simulate.bat` seeds realistic dummy members (with backdated attendance, Quran logs and
merits) so the dashboard and leaderboards can be demoed before go-live. Every account is
tagged `is_dummy = TRUE`, so clearing only ever removes demo data — real accounts are
untouched.

```bat
simulate.bat                       REM seed 60 members over 90 days
simulate.bat --status              REM show dummy vs real counts
simulate.bat --clear               REM remove all demo data
simulate.bat --total 70 --teachers 6 --ajk 10 --days 90
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--total` | `60` | Total dummy members |
| `--teachers` | `5` | How many are teachers |
| `--ajk` | `10` | How many are AJK / committee |
| `--days` | `90` | How many days to backdate |

> Demo accounts use fake phone numbers (`+6019000xxxx`), so they cannot log in — they exist
> only to populate the dashboard and leaderboards.

## What `deploy.bat` does

1. Verifies `doctl` is installed and authenticated
2. Creates a local SSH key (if needed) and registers it with DigitalOcean
3. Creates the droplet (skips if it already exists) with cloud-init user-data
4. Resolves the public IP via `doctl` and caches it in `%TEMP%`
5. Waits for boot, then calls `sync.bat` to push code and start the stack

## What `sync.bat` does

1. Resolves the droplet IP (cached file, else `doctl`)
2. Packages the repo (excludes `node_modules`, `.git`, `dist`, `.env`, `deploy`)
3. Uploads over SSH and extracts to `/opt/pemuda_surau`
4. Creates `.env` on first deploy and **auto-generates** strong `JWT_SECRET` and
   `POSTGRES_PASSWORD` values (generated whenever the line is missing or still a
   placeholder, so `.env.example` ships without them)
5. Applies `CORS_ORIGIN`, `ADMIN_PHONES`, and SMS settings from `config.bat` by piping
   `configure-env.sh` over SSH (values passed as positional args, so tokens with `:` or `+`
   are never re-parsed by `cmd.exe`). The whole edit runs in one SSH call with `set -e`, so a
   dropped connection aborts the sync instead of silently leaving `.env.example` defaults.
6. Runs `docker compose up -d [--build]`, then reads the quick-tunnel URL from the
   `quicktunnel` logs and prints it

> Secrets are generated on the server and never overwritten on later syncs, so your data
> and sessions stay intact across deploys.

> **Transient SSH failures.** Connections to the droplet occasionally time out (network
> blips, not droplet load). Every SSH call is retried up to 4 times with a short backoff,
> so a single blip no longer aborts the sync. If all retries fail, the script stops with a
> clear error instead of continuing with a half-applied state.

### Admin bootstrap

On every API start the container runs `migrate` → `seedAdmins` → `index`. `seedAdmins`
creates an active **admin** for each phone in `ADMIN_PHONES` (and promotes an existing
account if it isn't an admin yet). This means a fresh deploy always has an admin who can
sign in and reach the admin panel — no need to register first. It is idempotent and never
overwrites a name or other profile fields.

## HTTPS via Cloudflare Quick Tunnel

The stack always runs a **Cloudflare Quick Tunnel** (`quicktunnel` service in
`docker-compose.yml`). It runs `cloudflared tunnel --url http://web:80`, which prints a
random `https://<words>.trycloudflare.com` URL. No Cloudflare account, domain, or token is
needed, and `sync.bat` reads the URL from the container logs and prints it when the deploy
finishes.

Caveats: the URL is **random and changes every time the tunnel container restarts**, and it
is intended for testing/demos rather than production. A normal `sync.bat` does **not**
recreate the `quicktunnel` container, so the URL is **retained across ordinary syncs** — it
only changes on `docker compose down`/`up`, a droplet reboot, or a compose-file change.
Telegram uses **long-polling**, so OTP delivery keeps working regardless of the URL — no
webhook re-registration needed.

> **Custom domain alongside Quick Tunnel:** Set both `DOMAIN` and `CLOUDFLARE_TUNNEL_TOKEN` in `config.bat` /
> `config.sh` (or `.env`). In Cloudflare Zero Trust → **Networks** → **Tunnels**,
> point a **Public Hostname** for your domain at `HTTP` / `web:80`. When
> `CLOUDFLARE_TUNNEL_TOKEN` is set, `sync.bat` / `sync.sh` automatically enables
> `COMPOSE_PROFILES=custom-domain` so the named `tunnel` service runs alongside
> `quicktunnel`, keeping both URLs active.

## Configuration reference

| Setting | Purpose |
| --- | --- |
| `PROJECT_NAME` | Prefix for the droplet and SSH key names |
| `REMOTE_DIR` | App directory on the droplet (`/opt/pemuda_surau`) |
| `REGION` | `sgp1` (Singapore) by default |
| `SIZE` | `s-1vcpu-2gb` default; `s-1vcpu-1gb` to save cost |
| `IMAGE` | `docker-20-04` (Docker + Compose preinstalled) |
| `DOMAIN` | Public domain (used for CORS + shown after deploy) |
| `ADMIN_PHONES` | Phones seeded as admins on startup |
| `OTP_CHANNEL` | `telegram` (free), `sms` (paid), or `console` |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_BOT_USERNAME` | Telegram bot credentials |
| `SMS_PROVIDER` / `SMS_API_KEY` / `SMS_SENDER_ID` | SMS settings (only when `OTP_CHANNEL=sms`) |
| `LOCAL_BACKUP_DIR` | Where `backup.bat` / `backup.sh --pull` saves dumps (`%USERPROFILE%\pemuda-surau-backups` / `$HOME/pemuda-surau-backups`) |
| `BACKUP_ENCRYPT_PASSPHRASE` | Optional; encrypts pulled dumps (AES-256). Blank = plain dumps |

## Troubleshooting

**`doctl not found` / `doctl not authenticated`**
- Install doctl, then run `doctl auth init`

**`Could not resolve droplet public IP`**
- The droplet may still be provisioning. Check: `doctl compute droplet list`

**`Upload failed. Droplet may still be booting`**
- Wait a minute and run `sync.bat --restart`

**Tunnel not starting**
- Check logs: `ssh -i %KEY_FILE% root@<ip> "cd /opt/pemuda_surau && docker compose logs quicktunnel"`
- The quick tunnel needs outbound internet access; no inbound ports are opened.

**Camera / face check-in not working**
- The site must be served over HTTPS. Use the Cloudflare Tunnel or a domain with TLS.

## Notes

- The `docker-20-04` marketplace image ships with Docker + Compose, so first boot is quick;
  deploy waits ~45s before the first code push.
- Droplet user is `root`; the app lives in `/opt/pemuda_surau`.
- Data persists on the droplet's disk across restarts; `destroy.bat` deletes it.
- The local SSH key file is kept when destroying, so re-deploying is fast.

## Shared droplets

`deploy.bat` always creates a **dedicated** droplet per `DROPLET_NAME`, so by default this
stack cannot interfere with anything else. Everything the stack creates is namespaced by the
Compose project name (the basename of `REMOTE_DIR`, e.g. `pemuda_surau`) — its own bridge
network, named volumes, and containers — and it never runs host-global Docker commands
(`system prune`, `stop`, `rm`, …).

Two things to know if you deliberately co-locate other apps on the same droplet:

- **`destroy.bat` deletes the whole droplet**, not just this app. Before deleting, it counts
  the host's containers against the ones belonging to this Compose project and, if foreign
  containers are found, lists them and demands the droplet name be typed a second time.
  Always use a separate droplet unless you intend to tear down everything.
- **Give each app a unique `WEB_PORT`.** `web` is the only service publishing a host port
  (loopback-only by default); if the port is taken, `docker compose up` fails rather than
  disturbing the app that owns it.

One more check is scoped for the same reason: `configure-env.sh` rotates
`POSTGRES_PASSWORD` only when *this* project's `db_data` volume is absent, so an unrelated
stack's volume can no longer mask a fresh database and leave the placeholder password in
place.

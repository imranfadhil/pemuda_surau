# ===================================================================
#  DigitalOcean deployment config (Linux)
#  Copy this file to config.sh (or run ./seed-config.sh) and fill in
#  your values. config.sh is gitignored so your secrets stay local.
#
#  Prereq: doctl installed & authenticated  ->  doctl auth init
# ===================================================================

# ---- Project ----
PROJECT_NAME="pemuda-surau"
# Directory on the droplet where the app lives
REMOTE_DIR="/opt/pemuda_surau"

# ---- Droplet ----
DROPLET_NAME="${PROJECT_NAME}-server"
# Region: sgp1 = Singapore (lowest DO latency to Malaysia).
REGION="sgp1"
# Size: s-1vcpu-2gb (~$12/mo, hourly-billed). 2 GB RAM gives headroom for
# Postgres + API + web + tunnel. Use s-1vcpu-1gb (~$6/mo) to trim cost.
SIZE="s-1vcpu-2gb"
# Docker 1-click marketplace image on Ubuntu (Docker + Compose preinstalled).
IMAGE="docker-20-04"

# ---- SSH Key ----
# A key of this name is registered with DO (from your local public key).
KEY_NAME="${PROJECT_NAME}-do-key"
KEY_FILE="${HOME}/.ssh/${KEY_NAME}"
PUB_FILE="${HOME}/.ssh/${KEY_NAME}.pub"

# ---- App config ----
# Your public domain. Used for CORS + PUBLIC_URL + shown after deploy.
# Leave blank if you only use the random trycloudflare.com URL.
DOMAIN=""

# Optional named Cloudflare Tunnel token (Zero Trust -> Networks -> Tunnels).
# When set, sync.sh runs a named `tunnel` container alongside `quicktunnel`
# so both your custom DOMAIN and the *.trycloudflare.com URL stay active.
CLOUDFLARE_TUNNEL_TOKEN=""

# Where backup.sh --pull saves dumps on your machine.
# Leave blank to use the default: $HOME/pemuda-surau-backups
LOCAL_BACKUP_DIR="${HOME}/pemuda-surau-backups"

# Optional passphrase to encrypt pulled dumps with openssl (AES-256). If set,
# the .dump file lands locally as .dump.enc and is useless without this value,
# so store it in a password manager. Leave blank for plain dumps.
BACKUP_ENCRYPT_PASSPHRASE=""

# Comma-separated phone numbers that get admin rights on first login
ADMIN_PHONES=""

# ---- Telegram (free OTP delivery) ----
# Create a bot with @BotFather -> /newbot, then paste the token + username here.
TELEGRAM_BOT_TOKEN=""
TELEGRAM_BOT_USERNAME=""

# How login codes are delivered: telegram | sms | console
OTP_CHANNEL="telegram"

# SMS provider: console | twilio | vonage (only used when OTP_CHANNEL=sms)
SMS_PROVIDER="console"
SMS_API_KEY=""
SMS_SENDER_ID=""

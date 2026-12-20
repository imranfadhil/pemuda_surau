#!/bin/sh
# Configure the droplet's .env from deploy/windows/config.bat or deploy/linux/config.sh.
#
# Piped over stdin by sync.bat / sync.sh (`ssh ... "bash -s -- <args>" < configure-env.sh`)
# so cmd.exe never has to quote the shell code. Values arrive as positional
# args, so tokens containing ':' or '+' are never re-parsed by cmd.exe.
#
#   $1  REMOTE_DIR
#   $2  ADMIN_PHONES
#   $3  OTP_CHANNEL
#   $4  TELEGRAM_BOT_TOKEN
#   $5  TELEGRAM_BOT_USERNAME
#   $6  SMS_PROVIDER
#   $7  SMS_API_KEY
#   $8  SMS_SENDER_ID
#   $9  DOMAIN
#   $10 CLOUDFLARE_TUNNEL_TOKEN
set -e

REMOTE_DIR="$1"; shift
cd "$REMOTE_DIR"

# Generate secrets only while the line is still a placeholder, so they are
# never overwritten on later syncs.
if grep -q '^JWT_SECRET=change_this' .env; then
  sed -i "s#^JWT_SECRET=.*#JWT_SECRET=$(openssl rand -hex 32)#" .env
fi

# Rotate the DB password ONLY before the database volume exists. Postgres
# applies POSTGRES_PASSWORD on first init only, so rotating it after the volume
# is created would leave the DB expecting the old password and break the API.
#
# Scope the check to THIS compose project (`-p` defaults to the basename of the
# working directory, i.e. the app dir name). Listing every volume on the host
# would match an unrelated stack's `db_data` and wrongly treat a fresh database
# as already initialised, leaving the weak .env.example password in place.
VOLUME_SCOPE=$(basename "$REMOTE_DIR")
if ! docker volume ls -q | grep -q "^${VOLUME_SCOPE}_db_data$"; then
  if grep -q '^POSTGRES_PASSWORD=change_this' .env; then
    sed -i "s#^POSTGRES_PASSWORD=.*#POSTGRES_PASSWORD=$(openssl rand -hex 16)#" .env
  fi
fi

# Set a key only when a value was supplied (empty config values are skipped).
# Updates the line if present, or appends it if missing (for older droplets).
set_kv() {
  if [ -n "$2" ]; then
    if grep -q "^$1=" .env; then
      sed -i "s#^$1=.*#$1=$2#" .env
    else
      printf '%s=%s\n' "$1" "$2" >> .env
    fi
  fi
}

set_kv ADMIN_PHONES "$1"
set_kv OTP_CHANNEL "$2"
set_kv TELEGRAM_BOT_TOKEN "$3"
set_kv TELEGRAM_BOT_USERNAME "$4"
set_kv SMS_PROVIDER "$5"
set_kv SMS_API_KEY "$6"
set_kv SMS_SENDER_ID "$7"

if [ -n "$8" ]; then
  set_kv CORS_ORIGIN "https://$8"
  set_kv PUBLIC_URL "https://$8"
fi

if [ -n "$9" ]; then
  set_kv CLOUDFLARE_TUNNEL_TOKEN "$9"
  CURRENT_PROFILES=$(grep '^COMPOSE_PROFILES=' .env | head -n 1 | cut -d= -f2- || true)
  case ",$CURRENT_PROFILES," in
    *,custom-domain,*) ;;
    ,,) set_kv COMPOSE_PROFILES "custom-domain" ;;
    *) set_kv COMPOSE_PROFILES "${CURRENT_PROFILES},custom-domain" ;;
  esac
fi

echo '--- applied ---'
grep -E '^(ADMIN_PHONES|OTP_CHANNEL|TELEGRAM_BOT_USERNAME|SMS_PROVIDER|CORS_ORIGIN|PUBLIC_URL|COMPOSE_PROFILES)=' .env || true

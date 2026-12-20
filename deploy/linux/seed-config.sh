#!/usr/bin/env bash
# ===================================================================
#  seed-config.sh - create deploy/linux/config.sh from
#  config.example.sh, pre-filling app-level values from the project
#  .env file.
#
#  Usage:
#    ./seed-config.sh           create config.sh if missing
#    ./seed-config.sh --force   regenerate, overwriting config.sh
#    ./seed-config.sh -Force    alias for --force
#
#  Only app-level settings are copied from .env. Infrastructure
#  settings (droplet name, region, size, SSH key) keep the template
#  defaults, and anything not present in .env is left blank.
# ===================================================================
set -euo pipefail

FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force|-f|-Force)
      FORCE=1
      ;;
    *)
      echo "[seed] Unknown argument: $1" >&2
      exit 1
      ;;
  esac
  shift
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/../../.env"
TEMPLATE="${SCRIPT_DIR}/config.example.sh"
OUT_FILE="${SCRIPT_DIR}/config.sh"

if [[ ! -f "$TEMPLATE" ]]; then
  echo "[seed] config.example.sh not found at $TEMPLATE" >&2
  exit 1
fi

if [[ -f "$OUT_FILE" && "$FORCE" -ne 1 ]]; then
  echo "[seed] config.sh already exists - leaving it untouched (use --force to regenerate)."
  exit 0
fi

# ---- Parse .env -----------------------------------------------------------
declare -A DOTENV=()
if [[ -f "$ENV_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    # Strip trailing CR if .env uses CRLF
    line="${line%$'\r'}"
    # Trim leading/trailing whitespace
    trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -z "$trimmed" || "$trimmed" == \#* ]] && continue
    [[ "$trimmed" != *=* ]] && continue
    key="${trimmed%%=*}"
    val="${trimmed#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    if [[ -n "$key" ]]; then
      DOTENV["$key"]="$val"
    fi
  done < "$ENV_FILE"
else
  echo "[seed] No .env found at $ENV_FILE - using template defaults."
fi

# ---- Map config.sh keys to .env keys --------------------------------------
DIRECT_KEYS=(
  ADMIN_PHONES
  TELEGRAM_BOT_TOKEN
  TELEGRAM_BOT_USERNAME
  OTP_CHANNEL
  SMS_PROVIDER
  SMS_API_KEY
  SMS_SENDER_ID
  CLOUDFLARE_TUNNEL_TOKEN
)

declare -A VALUES=()
for key in "${DIRECT_KEYS[@]}"; do
  if [[ -n "${DOTENV[$key]+x}" && -n "${DOTENV[$key]}" ]]; then
    VALUES["$key"]="${DOTENV[$key]}"
  fi
done

# Derive DOMAIN from PUBLIC_URL (https://surau.example.com -> surau.example.com)
if [[ -n "${DOTENV[PUBLIC_URL]+x}" && -n "${DOTENV[PUBLIC_URL]}" ]]; then
  domain="${DOTENV[PUBLIC_URL]}"
  domain="${domain#http://}"
  domain="${domain#https://}"
  domain="${domain%%/*}"
  if [[ -n "$domain" ]]; then
    VALUES["DOMAIN"]="$domain"
  fi
fi

# Escape a value safely for a double-quoted bash assignment
escape_dq() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//\$/\\\$}"
  s="${s//\`/\\\`}"
  printf '%s' "$s"
}

# ---- Render config.sh -----------------------------------------------------
FILLED=()
{
  echo "# AUTO-GENERATED from .env by seed-config.sh - regenerate with: ./seed-config.sh --force"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)= ]]; then
      key="${BASH_REMATCH[1]}"
      if [[ -n "${VALUES[$key]+x}" ]]; then
        escaped="$(escape_dq "${VALUES[$key]}")"
        printf '%s="%s"\n' "$key" "$escaped"
        FILLED+=("$key")
        continue
      fi
    fi
    printf '%s\n' "$line"
  done < "$TEMPLATE"
} > "$OUT_FILE"

chmod 600 "$OUT_FILE"

echo "[seed] Wrote $OUT_FILE"
if [[ ${#FILLED[@]} -gt 0 ]]; then
  echo "[seed] Pre-filled from .env: $(IFS=', '; echo "${FILLED[*]}")"
else
  echo "[seed] No matching values found in .env - template defaults used."
fi

#!/usr/bin/env bash
# ===================================================================
#  sync.sh - Push code to the DigitalOcean droplet over SSH
#  Resolves the droplet IP automatically via doctl (no manual IP).
#
#  Usage:
#    ./sync.sh                push code + restart containers
#    ./sync.sh --restart      force docker rebuild
#    ./sync.sh --from-deploy  called by deploy.sh (first push)
# ===================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_ROOT="$(cd "${DEPLOY_ROOT}/.." && pwd)"
CONFIG_FILE="${SCRIPT_DIR}/config.sh"
TMP_DIR="${TMPDIR:-/tmp}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "[sync] config.sh not found. Run ./deploy.sh first." >&2
  exit 1
fi

PUBLIC_IP=""
# shellcheck source=/dev/null
source "$CONFIG_FILE"

BUILD=0
case "${1:-}" in
  --restart|--from-deploy)
    BUILD=1
    ;;
esac

echo ""
echo "=== SYNC - Pemuda Surau (DigitalOcean) ==="
echo ""

# -- Resolve public IP ----------------------------------------------
# Order: config.sh PUBLIC_IP -> deploy/<project>-do-ip.txt -> deploy/linux/<project>-do-ip.txt -> $TMP_DIR -> doctl
PUBLIC_IP="${PUBLIC_IP:-}"
for ip_file in \
  "${DEPLOY_ROOT}/${PROJECT_NAME}-do-ip.txt" \
  "${SCRIPT_DIR}/${PROJECT_NAME}-do-ip.txt" \
  "${TMP_DIR}/${PROJECT_NAME}-do-ip.txt"; do
  if [[ -z "$PUBLIC_IP" && -f "$ip_file" ]]; then
    PUBLIC_IP="$(tr -d '[:space:]' < "$ip_file")"
  fi
done
if [[ -z "$PUBLIC_IP" ]]; then
  PUBLIC_IP="$(doctl compute droplet get "$DROPLET_NAME" --format PublicIPv4 --no-header 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
fi
if [[ -z "$PUBLIC_IP" ]]; then
  echo "[ERROR] No droplet IP found. Run ./deploy.sh first, or place the IP in deploy/${PROJECT_NAME}-do-ip.txt." >&2
  exit 1
fi
echo "[INFO] Target: $PUBLIC_IP"

if [[ ! -f "$KEY_FILE" ]]; then
  echo "[ERROR] SSH key not found: $KEY_FILE" >&2
  exit 1
fi

# ConnectTimeout bounds how long a dead/rebooting droplet can hang the script;
# ServerAlive* detects a connection that dies mid-command.
SSH_OPTS=(
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
  -o ServerAliveInterval=5
  -o ServerAliveCountMax=3
  -i "$KEY_FILE"
)

# Transient network blips between here and the droplet are common, so every
# SSH call is retried a few times before the sync is considered failed.
SSH_RETRIES=5

ssh_run() {
  local try=0
  while (( try < SSH_RETRIES )); do
    try=$((try + 1))
    if ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" "$@" </dev/null; then
      return 0
    fi
    if (( try < SSH_RETRIES )); then
      echo "[WARN] SSH attempt ${try}/${SSH_RETRIES} failed - retrying..." >&2
      sleep 4
    fi
  done
  return 1
}

ssh_pipe() {
  local file="$1"
  shift
  local try=0
  while (( try < SSH_RETRIES )); do
    try=$((try + 1))
    if ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" "$@" < "$file"; then
      return 0
    fi
    if (( try < SSH_RETRIES )); then
      echo "[WARN] SSH attempt ${try}/${SSH_RETRIES} failed - retrying..." >&2
      sleep 4
    fi
  done
  return 1
}

TAR_FILE=""
ENV_TMP=""
cleanup() {
  [[ -n "$TAR_FILE" ]] && rm -f "$TAR_FILE"
  [[ -n "$ENV_TMP" ]] && rm -f "$ENV_TMP"
}
trap cleanup EXIT

# -- Package code (exclude node_modules, .git, build output) --------
echo "[1/5] Packaging project..."
TAR_FILE="$(mktemp "${TMP_DIR}/${PROJECT_NAME}-XXXXXX.tar")"
if ! tar -cf "$TAR_FILE" \
  -C "$PROJECT_ROOT" \
  --exclude="node_modules" \
  --exclude=".git" \
  --exclude="dist" \
  --exclude=".env" \
  --exclude="deploy" \
  --exclude="*.log" \
  .; then
  echo "[ERROR] tar packaging failed." >&2
  exit 1
fi
echo "[OK] Packaged."

# -- Copy to droplet ------------------------------------------------
echo "[2/5] Ensuring remote directory exists..."
if ! ssh_run "mkdir -p '${REMOTE_DIR}'"; then
  echo "[ERROR] Could not create remote directory. Droplet may still be booting." >&2
  exit 1
fi
echo "[OK] Remote directory ready."

echo "[3/5] Copying to droplet..."
if ! ssh_pipe "$TAR_FILE" "cat > '${REMOTE_DIR}/app.tar'"; then
  echo "[ERROR] Upload failed. Droplet may still be booting, or SSH not ready yet." >&2
  exit 1
fi
rm -f "$TAR_FILE"
TAR_FILE=""
echo "[OK] Uploaded."

# -- Extract + configure .env ---------------------------------------
echo "[4/5] Extracting and configuring environment..."
if ! ssh_run "cd '${REMOTE_DIR}' && tar -xf app.tar && rm -f app.tar"; then
  echo "[ERROR] Extraction failed." >&2
  exit 1
fi

if ! ssh_run "cd '${REMOTE_DIR}' && (test -f .env || cp .env.example .env)"; then
  echo "[ERROR] Could not create/verify remote .env. Droplet may be unreachable." >&2
  exit 1
fi

# Strip any CRLF defensively and pipe deploy/configure-env.sh over stdin.
ENV_TMP="$(mktemp "${TMP_DIR}/${PROJECT_NAME}-configure-env-XXXXXX.sh")"
tr -d '\r' < "${DEPLOY_ROOT}/configure-env.sh" > "$ENV_TMP"

# Safely shell-quote arguments passed to the remote bash -s call.
REMOTE_ARGS="$(printf '%q ' \
  "$REMOTE_DIR" \
  "${ADMIN_PHONES:-}" \
  "${OTP_CHANNEL:-}" \
  "${TELEGRAM_BOT_TOKEN:-}" \
  "${TELEGRAM_BOT_USERNAME:-}" \
  "${SMS_PROVIDER:-}" \
  "${SMS_API_KEY:-}" \
  "${SMS_SENDER_ID:-}" \
  "${DOMAIN:-}" \
  "${CLOUDFLARE_TUNNEL_TOKEN:-}")"

if ! ssh_pipe "$ENV_TMP" "bash -s -- ${REMOTE_ARGS}"; then
  echo "[ERROR] Failed to configure remote .env - SSH error or sed failure." >&2
  echo "        Nothing was started. Re-run ./sync.sh once the droplet is reachable." >&2
  exit 1
fi
rm -f "$ENV_TMP"
ENV_TMP=""
echo "[OK] Environment ready."

# -- Start containers -----------------------------------------------
echo "[5/5] Starting containers..."
REMOTE_CMD="cd '${REMOTE_DIR}' && docker compose up -d"
if [[ "$BUILD" -eq 1 ]]; then
  REMOTE_CMD="${REMOTE_CMD} --build"
fi

if ! ssh_run "$REMOTE_CMD"; then
  echo "[ERROR] Remote deploy failed. Check the droplet:" >&2
  echo "        ssh -i ${KEY_FILE} root@${PUBLIC_IP}" >&2
  exit 1
fi

echo ""
echo "[OK] Sync complete."
if [[ "$BUILD" -eq 1 ]]; then
  echo "[OK] Containers rebuilt."
fi

echo ""
echo "[INFO] Container status:"
ssh_run "cd '${REMOTE_DIR}' && docker compose ps"

# -- Quick tunnel URL (random *.trycloudflare.com) ------------------
QUICK_URL=""
echo ""
echo "[INFO] Waiting for the quick tunnel URL..."
for _ in $(seq 1 15); do
  QUICK_URL="$(ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" \
    "cd '${REMOTE_DIR}' && docker compose logs quicktunnel | grep -o 'https://[a-z0-9-]*\\.trycloudflare\\.com' | tail -1" \
    </dev/null 2>/dev/null || true)"
  if [[ -n "$QUICK_URL" ]]; then
    break
  fi
  sleep 2
done

echo ""
if [[ -n "${DOMAIN:-}" ]]; then
  echo "[OK] Custom URL: https://${DOMAIN}/"
fi
if [[ -n "$QUICK_URL" ]]; then
  echo "[OK] Quick URL:  $QUICK_URL"
  echo "[INFO] The quick URL is random and changes whenever the tunnel restarts."
  echo "[INFO] Telegram uses long-polling, so OTP works regardless of the URL."
else
  echo "[WARN] Quick tunnel URL not ready yet. Check:"
  echo "       ssh -i ${KEY_FILE} root@${PUBLIC_IP} \"cd '${REMOTE_DIR}' && docker compose logs quicktunnel\""
fi

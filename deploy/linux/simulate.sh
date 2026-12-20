#!/usr/bin/env bash
# ===================================================================
#  simulate.sh - Seed / clear demo data on the droplet
#  Resolves the droplet IP automatically via doctl (no manual IP).
#
#  Usage:
#    ./simulate.sh                       seed 60 dummy members (90 days)
#    ./simulate.sh --clear               remove all dummy data
#    ./simulate.sh --status              show dummy vs real counts
#    ./simulate.sh --total 70 --teachers 6 --ajk 10 --days 90
#
#  Only rows tagged is_dummy = TRUE are ever removed, so real accounts
#  (including the admin) are never touched.
# ===================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_FILE="${SCRIPT_DIR}/config.sh"
TMP_DIR="${TMPDIR:-/tmp}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "[simulate] config.sh not found. Run ./deploy.sh first." >&2
  exit 1
fi

PUBLIC_IP=""
# shellcheck source=/dev/null
source "$CONFIG_FILE"

# -- Parse args -----------------------------------------------------
MODE="seed"
SIM_TOTAL=""
SIM_TEACHERS=""
SIM_AJK=""
SIM_DAYS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --clear)
      MODE="clear"
      ;;
    --status)
      MODE="status"
      ;;
    --total)
      SIM_TOTAL="${2:-}"
      shift
      ;;
    --teachers)
      SIM_TEACHERS="${2:-}"
      shift
      ;;
    --ajk)
      SIM_AJK="${2:-}"
      shift
      ;;
    --days)
      SIM_DAYS="${2:-}"
      shift
      ;;
  esac
  shift || true
done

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

if [[ ! -f "$KEY_FILE" ]]; then
  echo "[ERROR] SSH key not found: $KEY_FILE" >&2
  exit 1
fi

SSH_OPTS=(
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
  -o ServerAliveInterval=5
  -o ServerAliveCountMax=3
  -i "$KEY_FILE"
)
SSH_RETRIES=4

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

echo ""
echo "=== SIMULATE - Pemuda Surau (${PUBLIC_IP}) ==="
echo ""

case "$MODE" in
  status)
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T db psql -U surau -d pemuda_surau -c 'SELECT is_dummy, count(1) AS members FROM users GROUP BY is_dummy ORDER BY is_dummy;'"
    ;;
  clear)
    echo "[INFO] Removing all dummy data (is_dummy = TRUE)..."
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T api node scripts/simulate.mjs --clear"
    ;;
  seed)
    SIM_ENV=""
    [[ -n "$SIM_TOTAL" ]]    && SIM_ENV+=" -e SIM_TOTAL=$(printf '%q' "$SIM_TOTAL")"
    [[ -n "$SIM_TEACHERS" ]] && SIM_ENV+=" -e SIM_TEACHERS=$(printf '%q' "$SIM_TEACHERS")"
    [[ -n "$SIM_AJK" ]]      && SIM_ENV+=" -e SIM_AJK=$(printf '%q' "$SIM_AJK")"
    [[ -n "$SIM_DAYS" ]]     && SIM_ENV+=" -e SIM_DAYS=$(printf '%q' "$SIM_DAYS")"

    echo "[INFO] Seeding demo data${SIM_ENV}"
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T${SIM_ENV} api node scripts/simulate.mjs"
    ;;
esac

echo ""
echo "[OK] Done."

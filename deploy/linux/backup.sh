#!/usr/bin/env bash
# ===================================================================
#  backup.sh - Manage PostgreSQL backups on the droplet
#
#  Usage:
#    ./backup.sh                 take a backup now (on the droplet)
#    ./backup.sh --pull [name]   download a dump to your machine
#    ./backup.sh --latest        download the newest dump to your machine
#    ./backup.sh --list          list available backups (local + remote)
#    ./backup.sh --restore       restore the latest backup (DESTRUCTIVE)
#    ./backup.sh --logs          show recent backup logs
# ===================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_FILE="${SCRIPT_DIR}/config.sh"
TMP_DIR="${TMPDIR:-/tmp}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "[backup] config.sh not found. Run ./deploy.sh first." >&2
  exit 1
fi

PUBLIC_IP=""
# shellcheck source=/dev/null
source "$CONFIG_FILE"

LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-${HOME}/pemuda-surau-backups}"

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
echo "=== BACKUP - Pemuda Surau (${PUBLIC_IP}) ==="
echo ""

MODE="${1:-}"

case "$MODE" in
  --list)
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T backup restore.sh --list"
    exit 0
    ;;
  --logs)
    ssh_run "cd '${REMOTE_DIR}' && docker compose logs backup --tail 40"
    exit 0
    ;;
  --restore)
    echo "[WARN] This will DROP and recreate the database from the latest backup."
    read -r -p "Type YES to continue: " CONFIRM
    if [[ "${CONFIRM^^}" != "YES" ]]; then
      echo "[backup] aborted."
      exit 0
    fi
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T -e FORCE=1 backup restore.sh --latest"
    exit 0
    ;;
  --pull|--latest|--download)
    ;;
  "")
    # Default: take a backup now.
    ssh_run "cd '${REMOTE_DIR}' && docker compose exec -T backup backup.sh --once"
    exit 0
    ;;
  *)
    echo "[backup] Unknown option: $MODE" >&2
    exit 1
    ;;
esac

# -------------------------------------------------------------------
#  Download a dump to this machine.
#    ./backup.sh --latest             newest dump on the droplet
#    ./backup.sh --pull <name>.dump   a specific dump
# -------------------------------------------------------------------
DUMP_NAME=""
if [[ "$MODE" == "--pull" && -n "${2:-}" ]]; then
  DUMP_NAME="$2"
fi

echo "[1/3] Creating local backup folder..."
if ! mkdir -p "$LOCAL_BACKUP_DIR"; then
  echo "[ERROR] Could not create local backup folder: $LOCAL_BACKUP_DIR" >&2
  echo "        Set LOCAL_BACKUP_DIR in deploy/linux/config.sh to a writable path." >&2
  exit 1
fi

if [[ -z "$DUMP_NAME" ]]; then
  echo "[INFO] Looking up the newest dump on the droplet..."
  DUMP_PATH="$(ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" \
    "ls -t '${REMOTE_DIR}'/backups/*.dump 2>/dev/null | head -1" </dev/null || true)"
  if [[ -z "$DUMP_PATH" ]]; then
    echo "[ERROR] No dump found on the droplet." >&2
    echo "        Take one first:  ./backup.sh" >&2
    echo "        Or list them:    ./backup.sh --list" >&2
    exit 1
  fi
  DUMP_NAME="$(basename "$DUMP_PATH")"
fi

# Only plain filenames are accepted, so nothing can escape the backups folder
# or write outside LOCAL_BACKUP_DIR.
if [[ ! "$DUMP_NAME" =~ ^[A-Za-z0-9._-]+\.dump$ ]]; then
  echo "[ERROR] Not a dump filename: $DUMP_NAME" >&2
  echo "        Expected something like pemuda_surau_2026-10-18_030000.dump" >&2
  exit 1
fi

ENCRYPT=0
OUT_SUFFIX=""
if [[ -n "${BACKUP_ENCRYPT_PASSPHRASE:-}" ]]; then
  ENCRYPT=1
  OUT_SUFFIX=".enc"
  if ! command -v openssl >/dev/null 2>&1; then
    echo "[ERROR] BACKUP_ENCRYPT_PASSPHRASE is set but openssl is not on PATH." >&2
    echo "        Install OpenSSL, or clear BACKUP_ENCRYPT_PASSPHRASE for plain dumps." >&2
    exit 1
  fi
fi

OUT_FILE="${LOCAL_BACKUP_DIR}/${DUMP_NAME}${OUT_SUFFIX}"
REMOTE_FILE="${REMOTE_DIR}/backups/${DUMP_NAME}"

PASS_FILE=""
cleanup() {
  [[ -n "$PASS_FILE" ]] && rm -f "$PASS_FILE"
}
trap cleanup EXIT

echo "[2/3] Downloading ${DUMP_NAME} to ${OUT_FILE}"
PULL_TRY=0
PULL_OK=0
while (( PULL_TRY < SSH_RETRIES )); do
  PULL_TRY=$((PULL_TRY + 1))
  if [[ "$ENCRYPT" -eq 1 ]]; then
    PASS_FILE="$(mktemp "${TMP_DIR}/pemuda_surau-pass-XXXXXX.tmp")"
    chmod 600 "$PASS_FILE"
    printf '%s' "$BACKUP_ENCRYPT_PASSPHRASE" > "$PASS_FILE"
    if ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" "cat '${REMOTE_FILE}'" </dev/null \
      | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:${PASS_FILE}" -out "$OUT_FILE"; then
      PULL_OK=1
    fi
    rm -f "$PASS_FILE"
    PASS_FILE=""
  else
    if ssh "${SSH_OPTS[@]}" "root@${PUBLIC_IP}" "cat '${REMOTE_FILE}'" </dev/null > "$OUT_FILE"; then
      PULL_OK=1
    fi
  fi

  if [[ "$PULL_OK" -eq 1 ]]; then
    break
  fi
  if (( PULL_TRY < SSH_RETRIES )); then
    echo "[WARN] Download attempt ${PULL_TRY}/${SSH_RETRIES} failed - retrying..." >&2
    sleep 4
  fi
done

if [[ "$PULL_OK" -ne 1 ]]; then
  echo "[ERROR] Download failed after ${PULL_TRY} attempts." >&2
  rm -f "$OUT_FILE"
  exit 1
fi

# Guard against a "successful" ssh that transferred nothing.
FILE_SIZE=0
if [[ -f "$OUT_FILE" ]]; then
  FILE_SIZE="$(wc -c < "$OUT_FILE" | tr -d '[:space:]')"
fi
if (( FILE_SIZE < 1024 )); then
  echo "[ERROR] Downloaded only ${FILE_SIZE} bytes - the dump was not transferred." >&2
  echo "        Check what exists on the droplet:  ./backup.sh --list" >&2
  rm -f "$OUT_FILE"
  exit 1
fi

echo "[3/3] Verifying..."
if [[ "$ENCRYPT" -eq 1 ]]; then
  echo "       ${FILE_SIZE} bytes - contents are ENCRYPTED, so they cannot be verified here."
  echo "       To verify, put the passphrase in pass.txt (one line, no trailing newline):"
  echo "         openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:pass.txt -in \"${OUT_FILE}\" -out check.dump"
  echo "         pg_restore --list check.dump"
  echo "       Keep BACKUP_ENCRYPT_PASSPHRASE safe - the file is unrecoverable without it."
else
  if command -v pg_restore >/dev/null 2>&1; then
    if pg_restore --list "$OUT_FILE" >/dev/null 2>&1; then
      echo "[OK] Dump verified with pg_restore - it is a readable custom-format backup."
    else
      echo "[WARN] pg_restore could not read the file - the download may be truncated."
    fi
  else
    echo "[INFO] pg_restore not on PATH - skipped verification (${FILE_SIZE} bytes)."
  fi
fi

echo ""
echo "[OK] Saved: ${OUT_FILE}"
if [[ "$ENCRYPT" -eq 1 ]]; then
  echo "[INFO] It is encrypted. Decrypt first, then restore:"
  echo "         openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:pass.txt -in \"${OUT_FILE}\" -out restore.dump"
  echo "         pg_restore -d <db> restore.dump"
else
  echo "[INFO] Restore locally with:  pg_restore -d <db> \"${OUT_FILE}\""
fi
echo "[INFO] Restore on the droplet: ./backup.sh --restore"

#!/usr/bin/env bash
# ===================================================================
#  deploy.sh - Provision Surau Al-Abqori on a DigitalOcean Droplet
#  Creates the droplet with doctl (no manual IP needed), then pushes
#  the code and starts the stack.
#
#  Prereqs: doctl (authenticated), ssh + scp + ssh-keygen (OpenSSH), tar
# ===================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CONFIG_FILE="${SCRIPT_DIR}/config.sh"
TMP_DIR="${TMPDIR:-/tmp}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "[deploy] config.sh not found - seeding from .env via config.example.sh"
  bash "${SCRIPT_DIR}/seed-config.sh"
  if [[ ! -f "$CONFIG_FILE" ]]; then
    echo "[deploy] Could not create config.sh. Edit deploy/linux/config.sh, then re-run." >&2
    exit 1
  fi
  echo "[deploy] Review deploy/linux/config.sh - set infra settings like DOMAIN, then re-run."
  exit 1
fi

# shellcheck source=/dev/null
source "$CONFIG_FILE"

echo ""
echo "==============================================================="
echo "   SURAU AL-ABQORI - DIGITALOCEAN DEPLOY"
echo "==============================================================="
echo ""

# -- Prerequisites --------------------------------------------------
if ! command -v doctl >/dev/null 2>&1; then
  echo "[ERROR] doctl not found. Install: https://docs.digitalocean.com/reference/doctl/how-to/install/" >&2
  exit 1
fi
if ! doctl account get >/dev/null 2>&1; then
  echo "[ERROR] doctl not authenticated. Run: doctl auth init" >&2
  exit 1
fi
echo "[OK] doctl authenticated."

# -- Step 1: Ensure a local SSH key + register it with DO -----------
echo ""
echo "[1/5] Ensuring SSH key..."
if [[ ! -f "$KEY_FILE" ]]; then
  mkdir -p "${HOME}/.ssh"
  chmod 700 "${HOME}/.ssh"
  ssh-keygen -t ed25519 -N "" -f "$KEY_FILE" -C "$KEY_NAME"
  echo "[OK] Key generated: $KEY_FILE"
else
  echo "[OK] Local key exists: $KEY_FILE"
fi

# Register (import) the public key with DO if not already there.
# DO reports MD5 fingerprints, so compare against `ssh-keygen -E md5`.
KEY_FP=""
while read -r name fp _; do
  if [[ "${name,,}" == "${KEY_NAME,,}" ]]; then
    KEY_FP="$fp"
    break
  fi
done < <(doctl compute ssh-key list --format Name,FingerPrint --no-header)

if [[ -n "$KEY_FP" ]]; then
  echo "[OK] SSH key already registered with DO (by name)."
else
  LOCAL_FP="$(ssh-keygen -lf "$PUB_FILE" -E md5 | awk '{print $2}')"
  LOCAL_FP="${LOCAL_FP#MD5:}"
  while read -r name fp _; do
    if [[ "${fp,,}" == "${LOCAL_FP,,}" ]]; then
      KEY_FP="$fp"
      break
    fi
  done < <(doctl compute ssh-key list --format Name,FingerPrint --no-header)

  if [[ -n "$KEY_FP" ]]; then
    echo "[OK] SSH key already registered with DO (matched by fingerprint)."
  else
    if ! doctl compute ssh-key import "$KEY_NAME" --public-key-file "$PUB_FILE" >/dev/null; then
      echo "[ERROR] Failed to import SSH key to DO." >&2
      echo "        The key may already exist under a different name." >&2
      echo "        Check: doctl compute ssh-key list" >&2
      exit 1
    fi
    echo "[OK] SSH key registered with DO."
    while read -r name fp _; do
      if [[ "${name,,}" == "${KEY_NAME,,}" ]]; then
        KEY_FP="$fp"
        break
      fi
    done < <(doctl compute ssh-key list --format Name,FingerPrint --no-header)
  fi
fi

if [[ -z "$KEY_FP" ]]; then
  echo "[ERROR] Could not resolve SSH key fingerprint." >&2
  exit 1
fi

# -- Step 2: Create the droplet -------------------------------------
echo ""
echo "[2/5] Creating droplet..."

if doctl compute droplet get "$DROPLET_NAME" >/dev/null 2>&1; then
  echo "[OK] Droplet already exists: $DROPLET_NAME"
else
  USERDATA_TMP="$(mktemp "${TMP_DIR}/do-userdata-XXXXXX.sh")"
  trap 'rm -f "$USERDATA_TMP"' EXIT
  tr -d '\r' < "${DEPLOY_ROOT}/userdata.sh" > "$USERDATA_TMP"

  if ! doctl compute droplet create "$DROPLET_NAME" \
    --region "$REGION" \
    --size "$SIZE" \
    --image "$IMAGE" \
    --ssh-keys "$KEY_FP" \
    --user-data-file "$USERDATA_TMP" \
    --wait; then
    echo "[ERROR] Droplet creation failed." >&2
    exit 1
  fi
  rm -f "$USERDATA_TMP"
  trap - EXIT
  echo "[OK] Droplet created: $DROPLET_NAME"
fi

# -- Step 3: Resolve public IP --------------------------------------
echo ""
echo "[3/5] Resolving public IP..."
PUBLIC_IP="$(doctl compute droplet get "$DROPLET_NAME" --format PublicIPv4 --no-header | head -n 1 | tr -d '[:space:]')"
if [[ -z "$PUBLIC_IP" ]]; then
  echo "[ERROR] Could not resolve droplet public IP." >&2
  exit 1
fi
echo "[OK] Public IP: $PUBLIC_IP"
printf '%s\n' "$PUBLIC_IP" > "${TMP_DIR}/${PROJECT_NAME}-do-ip.txt"
[[ -f "${DEPLOY_ROOT}/${PROJECT_NAME}-do-ip.txt" ]] && printf '%s\n' "$PUBLIC_IP" > "${DEPLOY_ROOT}/${PROJECT_NAME}-do-ip.txt"
[[ -f "${SCRIPT_DIR}/${PROJECT_NAME}-do-ip.txt" ]] && printf '%s\n' "$PUBLIC_IP" > "${SCRIPT_DIR}/${PROJECT_NAME}-do-ip.txt"

# -- Step 4: Wait for Docker/boot to settle -------------------------
echo ""
echo "[4/5] Waiting for the droplet to finish booting..."
sleep 45

# -- Step 5: Push code and start the app ----------------------------
echo ""
echo "[5/5] Deploying code..."
if ! bash "${SCRIPT_DIR}/sync.sh" --from-deploy; then
  echo "[WARN] Initial sync failed - droplet may still be booting."
  echo "       Wait a minute and run:  ./sync.sh --restart"
fi

echo ""
echo "==============================================================="
echo "   DIGITALOCEAN DEPLOY COMPLETE"
echo "==============================================================="
echo "   Droplet:    ${DROPLET_NAME}  (${SIZE}, ${REGION})"
echo "   Public IP:  ${PUBLIC_IP}"
echo "   Key File:   ${KEY_FILE}"
echo ""
if [[ -n "${DOMAIN:-}" ]]; then
  echo "   App:        https://${DOMAIN}/"
else
  echo "   App:        http://${PUBLIC_IP}/"
fi
echo ""
echo "   SSH:  ssh -i ${KEY_FILE} root@${PUBLIC_IP}"
echo "==============================================================="

#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────
# 🚀 DEPLOY VIA SSH + RSYNC
# ──────────────────────────────────────────────────────────
# Safety:
#   - Repo lock: refuses to deploy into a folder owned by another repository/environment
#   - Path traversal protection for source_folder, project_dir and the htaccess setting
#   - Preview (rsync --dry-run) before the real rsync --delete
#   - Server-side runtime data (Mailform Pro logs/uploads, iplogs counters) is never
#     deleted or overwritten; new data files are only seeded when missing
#   - Mailform Pro permissions are applied and verified after every deploy
#
# Requirements:
#   - SSH key loaded by webfactory/ssh-agent
#   - Environment: SSH_HOST, SSH_USER, ROOT_PATH, DEPLOY_ENV (SSH_PORT, FTP_GIT, DEPLOY_BRANCH optional)
#   - Optional: SSH_KNOWN_HOSTS (host key pinning), DEPLOY_DRY_RUN=true (preview only)
#   - File: deploy-config.json
# ──────────────────────────────────────────────────────────

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MFP_TOOL="$SCRIPT_DIR/mailformpro.cjs"

echo ""
echo "================================================"
echo "   SAFE DEPLOY - SSH/RSYNC"
echo "================================================"
echo ""

# ─────────────────────────────────────────────
# 1. Read the configuration
# ─────────────────────────────────────────────

DEPLOY_ENV="${DEPLOY_ENV:-production}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-}"
GITHUB_REPO="${GITHUB_REPO:-}"
DRY_RUN=false
[ "${DEPLOY_DRY_RUN:-false}" = "true" ] && DRY_RUN=true

echo "Branch: ${DEPLOY_BRANCH:-'(unknown)'} -> Environment: $(echo "$DEPLOY_ENV" | tr 'a-z' 'A-Z')"
[ "$DRY_RUN" = true ] && echo "DRY RUN: nothing is written to the server."

if [ ! -f "deploy-config.json" ]; then
    echo "[ERROR] deploy-config.json was not found."
    exit 1
fi

SOURCE_FOLDER=$(jq -r '.source_folder | select(. != null and . != "") // "public"' deploy-config.json)
PROJECT_DIR=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].project_dir // .project_dir // ""' deploy-config.json)

# Basic auth (optional)
BASIC_AUTH_USER=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].basic_auth.username // ""' deploy-config.json)
BASIC_AUTH_PASS=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].basic_auth.password // ""' deploy-config.json)

# .htaccess handling (default: merge)
HTACCESS_CONFIG=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].htaccess // .htaccess // "merge"' deploy-config.json)
HTACCESS_CONFIG="${HTACCESS_CONFIG:-merge}"

# Mailform Pro permission profile: "standard" (CGI runs as the web server user) or "suexec" (CGI runs as the owner)
MFP_MODE=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].mailformpro_permissions // .mailformpro_permissions // "standard"' deploy-config.json)
MFP_MODE="${MFP_MODE:-standard}"

echo "   Project Dir: $PROJECT_DIR"
echo "   Source:      $SOURCE_FOLDER/"
echo "   Htaccess:    $HTACCESS_CONFIG"
echo ""

# ─────────────────────────────────────────────
# 2. Safety checks
# ─────────────────────────────────────────────

# 2a. The source folder must exist
if [ ! -d "$SOURCE_FOLDER" ]; then
    echo "[ERROR] Source folder \"$SOURCE_FOLDER\" does not exist!"
    echo "   Make sure the build ran, or check source_folder in deploy-config.json."
    exit 1
fi

# 2a-1. Path traversal and confinement: source_folder
if [[ ! "$SOURCE_FOLDER" =~ ^[a-zA-Z0-9_-]+$ ]] || [[ "$SOURCE_FOLDER" =~ ^(src|scripts|\.git|node_modules|workbench)$ ]]; then
    echo "[ERROR] CRITICAL: [SECURITY P0] source_folder \"$SOURCE_FOLDER\" is not allowed!"
    echo "   Use a plain folder name (e.g. public, dist) that is not src, scripts or .git."
    echo "   Server protection: deploy stopped."
    exit 1
fi

# 2b. Path traversal: project_dir may only contain safe characters
if [[ ! "$PROJECT_DIR" =~ ^[a-zA-Z0-9_.-]+$ ]] || [[ "$PROJECT_DIR" == "." || "$PROJECT_DIR" == ".." ]]; then
    echo "[ERROR] CRITICAL: project_dir \"$PROJECT_DIR\" contains unsafe characters!"
    echo "   Allowed: a-z, A-Z, 0-9, dot (.), dash (-), underscore (_)."
    echo "   Server protection: deploy stopped."
    exit 1
fi

# 2c. Validation and path confinement: htaccess mode / custom file path
HTACCESS_MODE=""
HTACCESS_SOURCE_FILE=""
case "$HTACCESS_CONFIG" in
    merge)
        HTACCESS_MODE="merge"
        HTACCESS_SOURCE_FILE="${SOURCE_FOLDER}/.htaccess"
        ;;
    basic_auth_only)
        HTACCESS_MODE="basic_auth_only"
        HTACCESS_SOURCE_FILE=""
        ;;
    preserve)
        HTACCESS_MODE="preserve"
        HTACCESS_SOURCE_FILE=""
        ;;
    *)
        if [[ ! "$HTACCESS_CONFIG" =~ ^[a-zA-Z0-9_./-]+$ ]] \
            || [[ "$HTACCESS_CONFIG" == /* ]] \
            || [[ "$HTACCESS_CONFIG" =~ (^|/)\.\.(/|$) ]] \
            || [[ "$HTACCESS_CONFIG" =~ ^(\.git(/|$)|\.env($|\.)|node_modules(/|$)|\.htpasswd$) ]]; then
            echo "[ERROR] CRITICAL: [SECURITY P0] htaccess \"$HTACCESS_CONFIG\" is invalid or contains path traversal!"
            echo "   Allowed: \"merge\", \"basic_auth_only\", \"preserve\", or a safe relative file path inside the repository."
            exit 1
        fi
        if [ ! -f "$HTACCESS_CONFIG" ]; then
            echo "[ERROR] Custom htaccess file not found: \"$HTACCESS_CONFIG\"!"
            exit 1
        fi
        REPO_ROOT_REAL=$(pwd -P)
        HT_DIR_REAL=$(cd "$(dirname "$HTACCESS_CONFIG")" 2>/dev/null && pwd -P || true)
        if [ -z "$HT_DIR_REAL" ] || { [ "$HT_DIR_REAL" != "$REPO_ROOT_REAL" ] && [[ "$HT_DIR_REAL" != "$REPO_ROOT_REAL/"* ]]; }; then
            echo "[ERROR] CRITICAL: [SECURITY P0] htaccess \"$HTACCESS_CONFIG\" points outside the project folder!"
            exit 1
        fi
        if [ -L "$HTACCESS_CONFIG" ]; then
            HT_TARGET_REAL=$(realpath "$HTACCESS_CONFIG" 2>/dev/null || true)
            if [ -z "$HT_TARGET_REAL" ] || [[ "$HT_TARGET_REAL" != "$REPO_ROOT_REAL/"* ]]; then
                echo "[ERROR] CRITICAL: [SECURITY P0] htaccess symlink \"$HTACCESS_CONFIG\" points outside the project folder!"
                exit 1
            fi
        fi
        HTACCESS_MODE="file"
        HTACCESS_SOURCE_FILE="$HTACCESS_CONFIG"
        ;;
esac

case "$MFP_MODE" in
    standard|suexec) ;;
    *)
        echo "[ERROR] mailformpro_permissions \"$MFP_MODE\" is not supported. Use \"standard\" or \"suexec\"."
        exit 1
        ;;
esac

# ─────────────────────────────────────────────
# 3. Server settings (passed in by deploy.yml from the server secret)
# ─────────────────────────────────────────────

SSH_PORT="${SSH_PORT:-22}"

if [ -z "${SSH_HOST:-}" ] || [ -z "${SSH_USER:-}" ] || [ -z "${ROOT_PATH:-}" ]; then
    echo "[ERROR] The server secret is missing required values."
    echo "   Required: host, user, root_path"
    echo "   Optional: ssh_port (default: 22), known_hosts"
    exit 1
fi
FTP_GIT="${FTP_GIT:-}"

TARGET_DIR="${ROOT_PATH}/${PROJECT_DIR}"

if [ -n "$FTP_GIT" ]; then
    REMOTE_META_DIR="${FTP_GIT}/.deploy/${PROJECT_DIR}"
else
    REMOTE_META_DIR="${TARGET_DIR}/.deploy"
fi

echo "Config:"
echo "   Server: ${SSH_USER}@${SSH_HOST}:${SSH_PORT}"
echo "   Target: ${TARGET_DIR}"
echo "   Meta:   ${REMOTE_META_DIR}"
echo ""

# Local working folder (outside the source folder, so rsync never picks it up)
LOCAL_META_DIR=$(mktemp -d)

# Host key: verified when known_hosts is configured, otherwise accepted with a warning (previous behaviour).
KNOWN_HOSTS_FILE="${LOCAL_META_DIR}/known_hosts"
if [ -n "${SSH_KNOWN_HOSTS:-}" ]; then
    printf '%s\n' "$SSH_KNOWN_HOSTS" > "$KNOWN_HOSTS_FILE"
    HOST_KEY_OPTS="-o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KNOWN_HOSTS_FILE}"
    echo "[OK] Host key: verified against the configured known_hosts."
else
    HOST_KEY_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"
    echo "[WARNING] No known_hosts configured, so the server host key is not verified."
    echo "   Add \"known_hosts\" to the server secret (or an SSH_KNOWN_HOSTS secret) to enable verification."
fi

# Shared SSH options (ControlMaster reuses one connection)
SSH_CONTROL_PATH="/tmp/ssh-deploy-%r@%h:%p"
SSH_OPTS="${HOST_KEY_OPTS} -o LogLevel=ERROR -p ${SSH_PORT} -o ControlMaster=auto -o ControlPath=${SSH_CONTROL_PATH} -o ControlPersist=60"

# Runs a command on the server
ssh_exec() {
    ssh $SSH_OPTS "${SSH_USER}@${SSH_HOST}" "$@"
}

# Close the shared connection and remove local temp files on exit
cleanup_ssh() {
    ssh -O exit -o ControlPath="${SSH_CONTROL_PATH}" "${SSH_USER}@${SSH_HOST}" 2>/dev/null || true
    if [ -n "${LOCAL_META_DIR:-}" ] && [ -d "${LOCAL_META_DIR}" ]; then
        rm -rf "${LOCAL_META_DIR}" 2>/dev/null || true
    fi
}
trap cleanup_ssh EXIT

# ─────────────────────────────────────────────
# 4. SECURITY: repo lock (prevents deploying into the wrong folder)
# ─────────────────────────────────────────────

LOCK_ID="${GITHUB_REPO}:${DEPLOY_ENV}"
IS_FIRST_DEPLOY=false

DIR_EXISTS=$(ssh_exec "[ -d '${TARGET_DIR}' ] && echo 'yes' || echo 'no'")

if [ "$DIR_EXISTS" = "yes" ]; then
    echo "[INFO] Target folder exists, checking the repo lock..."

    LOCK_CONTENT=$(ssh_exec "cat '${REMOTE_META_DIR}/.repo_lock' 2>/dev/null || cat '${TARGET_DIR}/.deploy/.repo_lock' 2>/dev/null || cat '${TARGET_DIR}/.repo_lock' 2>/dev/null || echo ''")

    if [ -z "$LOCK_CONTENT" ]; then
        echo "========================================"
        echo "   [ERROR] TARGET FOLDER EXISTS"
        echo "   WITHOUT A .repo_lock FILE"
        echo "========================================"
        echo "The folder [${PROJECT_DIR}] already exists on the server but has no .repo_lock."
        echo "It was probably created by hand or by another system."
        echo ""
        echo "To continue:"
        echo "  1. Remove the folder on the server, then deploy again, or"
        echo "  2. Create ${REMOTE_META_DIR}/.repo_lock containing: ${LOCK_ID}"
        echo ""
        echo "DEPLOY STOPPED to protect the existing data."
        exit 1
    fi

    # Compare the lock (the older format without ":env" is still accepted)
    if [ "$LOCK_CONTENT" != "$LOCK_ID" ] && [ "$LOCK_CONTENT" != "$GITHUB_REPO" ]; then
        echo "[SECURITY] The folder [${PROJECT_DIR}] belongs to [${LOCK_CONTENT}]."
        echo "   This deploy is [${LOCK_ID}]. DEPLOY STOPPED!"
        exit 1
    fi

    echo "[OK] Repo lock matches [${LOCK_CONTENT}]."

    if [ "$DRY_RUN" = false ]; then
        # Migrate metadata written by older deploys to the current layout
        ssh_exec "mkdir -p '${REMOTE_META_DIR}'"
        if [ "$REMOTE_META_DIR" != "${TARGET_DIR}/.deploy" ]; then
            ssh_exec "
                [ -f '${TARGET_DIR}/.deploy/.repo_lock' ] && mv '${TARGET_DIR}/.deploy/.repo_lock' '${REMOTE_META_DIR}/.repo_lock'
                [ -f '${TARGET_DIR}/.deploy/.deploy_sha' ] && mv '${TARGET_DIR}/.deploy/.deploy_sha' '${REMOTE_META_DIR}/.deploy_sha'
                [ -f '${TARGET_DIR}/.deploy/.deploy_manifest.json' ] && mv '${TARGET_DIR}/.deploy/.deploy_manifest.json' '${REMOTE_META_DIR}/.deploy_manifest.json'
                rm -rf '${TARGET_DIR}/.deploy' 2>/dev/null
            " 2>/dev/null || true
        fi
        ssh_exec "
            [ -f '${TARGET_DIR}/.repo_lock' ] && mv '${TARGET_DIR}/.repo_lock' '${REMOTE_META_DIR}/.repo_lock'
            [ -f '${TARGET_DIR}/.deploy_sha' ] && mv '${TARGET_DIR}/.deploy_sha' '${REMOTE_META_DIR}/.deploy_sha'
            [ -f '${TARGET_DIR}/.deploy_manifest.json' ] && mv '${TARGET_DIR}/.deploy_manifest.json' '${REMOTE_META_DIR}/.deploy_manifest.json'
            rm -f '${TARGET_DIR}/.repo_lock' '${TARGET_DIR}/.deploy_sha' '${TARGET_DIR}/.deploy_manifest.json' 2>/dev/null
        " 2>/dev/null || true
    fi
else
    IS_FIRST_DEPLOY=true
    echo "[INFO] Target folder does not exist yet - first deploy."
fi

# ─────────────────────────────────────────────
# 5. Local metadata
# ─────────────────────────────────────────────

echo "$LOCK_ID" > "${LOCAL_META_DIR}/.repo_lock"
echo "[OK] .repo_lock: ${LOCK_ID}"

CURRENT_SHA=$(git rev-parse HEAD)
echo "$CURRENT_SHA" > "${LOCAL_META_DIR}/.deploy_sha"
echo "[OK] SHA: ${CURRENT_SHA:0:8}"

# CGI scripts with CRLF line endings fail on the server (500).
CONVERTED=$(node "$MFP_TOOL" normalize "$SOURCE_FOLDER" | wc -l)
if [ "$CONVERTED" -gt 0 ]; then
    echo "[OK] Converted ${CONVERTED} CGI/Perl file(s) to LF line endings."
fi

# ─────────────────────────────────────────────
# 6. Helpers and the .htpasswd / Basic Auth block
# ─────────────────────────────────────────────

strip_auto_basic_auth() {
    tr -d '\r' | awk '
        BEGIN { skip = 0; started = 0; blanks = "" }
        /^# BEGIN AUTO BASIC AUTH[[:space:]]*$/ { skip = 1; next }
        /^# END AUTO BASIC AUTH[[:space:]]*$/ { skip = 0; next }
        skip { next }
        /^[[:space:]]*$/ {
            if (started) blanks = blanks "\n"
            next
        }
        {
            if (started) printf "%s", blanks
            blanks = ""
            started = 1
            print
        }
    '
}

compose_htaccess() {
    local auth_file="$1"
    local body_file="$2"
    local out_file="$3"
    : > "$out_file"
    if [ -n "$auth_file" ] && [ -s "$auth_file" ] && [ -n "$body_file" ] && [ -s "$body_file" ]; then
        cat "$auth_file" > "$out_file"
        printf '\n' >> "$out_file"
        cat "$body_file" >> "$out_file"
    elif [ -n "$auth_file" ] && [ -s "$auth_file" ]; then
        cat "$auth_file" > "$out_file"
    elif [ -n "$body_file" ] && [ -s "$body_file" ]; then
        cat "$body_file" > "$out_file"
    fi
}

HTACCESS_AUTH_FILE="${LOCAL_META_DIR}/.htaccess.auth"
HTACCESS_BODY_FILE="${LOCAL_META_DIR}/.htaccess.body"
HTACCESS_FINAL_FILE="${LOCAL_META_DIR}/.htaccess.final"
: > "$HTACCESS_AUTH_FILE"

if [ -n "$BASIC_AUTH_USER" ] && [ -n "$BASIC_AUTH_PASS" ]; then
    echo ""
    echo "--- Preparing .htpasswd and the Basic Auth block ---"

    # .htpasswd hashed with openssl (available on the Ubuntu runner)
    HASHED_PASS=$(openssl passwd -apr1 "$BASIC_AUTH_PASS")
    printf '%s:%s\n' "$BASIC_AUTH_USER" "$HASHED_PASS" > "${LOCAL_META_DIR}/.htpasswd"

    # Marked block, so later deploys can update or remove it safely
    cat > "$HTACCESS_AUTH_FILE" << HTEOF
# BEGIN AUTO BASIC AUTH
<Files ~ "^\.">
Deny from all
</Files>
AuthType Basic
AuthName "Restricted Area"
AuthUserFile ${TARGET_DIR}/.htpasswd
Require valid-user
# END AUTO BASIC AUTH
HTEOF

    echo "[OK] .htpasswd and the Basic Auth block are ready."
else
    echo "[INFO] No basic_auth configured - no Basic Auth block."
fi

# ─────────────────────────────────────────────
# 7. Skip when the deployed commit has not changed
# ─────────────────────────────────────────────

if [ "$IS_FIRST_DEPLOY" = false ]; then
    LAST_SHA=$(ssh_exec "cat '${REMOTE_META_DIR}/.deploy_sha' 2>/dev/null || echo ''")
    if [ -n "$LAST_SHA" ]; then
        echo "Previous SHA: ${LAST_SHA:0:8}"
        echo "Current SHA:  ${CURRENT_SHA:0:8}"
        if [ "$LAST_SHA" = "$CURRENT_SHA" ]; then
            echo "[INFO] Same commit as the last deploy - nothing to update."
            echo ""
            echo "[OK] Deploy finished (no changes)."
            exit 0
        fi
    fi
fi

# ─────────────────────────────────────────────
# 8. RSYNC: source -> server
# ─────────────────────────────────────────────

echo ""
echo "--- RSYNC: syncing files ---"

# Default exclusions. Root-anchored entries ("/") do not block .htaccess files in subfolders.
# Unanchored entries protect server-side runtime data in any folder; excluded paths are also
# protected from --delete.
EXCLUDE_FILE="${LOCAL_META_DIR}/rsync-exclude.txt"
cat > "$EXCLUDE_FILE" << 'EOF'
/.htaccess
/.htpasswd
/.deploy
/.deploy_sha
/.deploy_manifest.json
/.repo_lock
mailformpro/data/
iplogs/*.dat.cgi
EOF

# Extra exclusions (ignore_paths) from deploy-config.json keep user uploads on the server
IGNORE_PATHS=$(jq -r --arg env "$DEPLOY_ENV" '.[$env].ignore_paths[]? // empty' deploy-config.json)
if [ -n "$IGNORE_PATHS" ]; then
    echo "--- Excluded paths from the config ---"
    echo "$IGNORE_PATHS"
    echo "$IGNORE_PATHS" >> "$EXCLUDE_FILE"
fi

# The trailing "/" makes rsync copy the folder contents, not the folder itself
RSYNC_SRC="${SOURCE_FOLDER}/"
RSYNC_DEST="${SSH_USER}@${SSH_HOST}:${TARGET_DIR}/"

echo "Source:  ${RSYNC_SRC}"
echo "Dest:    ${RSYNC_DEST}"
echo ""

if [ "$IS_FIRST_DEPLOY" = true ] && [ "$DRY_RUN" = true ]; then
    echo "--- Preview: first deploy, every file would be uploaded ---"
    (cd "$SOURCE_FOLDER" && find . -type f | sed 's|^\./||' | sort | head -50)
    echo "[INFO] Total files: $(find "$SOURCE_FOLDER" -type f | wc -l)"
    echo ""
    echo "[OK] DRY RUN finished - nothing was written to the server."
    exit 0
fi

if [ "$IS_FIRST_DEPLOY" = true ]; then
    echo ""
    echo "--- FIRST DEPLOY: creating folders ---"
    ssh_exec "mkdir -p '${TARGET_DIR}' && mkdir -p '${REMOTE_META_DIR}'"
    echo "[OK] Created ${TARGET_DIR} and ${REMOTE_META_DIR}"
fi

# Preview first: shows what will change
echo "--- Preview (rsync --dry-run) ---"
DRY_RUN_OUTPUT=$(rsync -avz --dry-run --delete \
    --exclude-from="$EXCLUDE_FILE" \
    -e "ssh ${SSH_OPTS}" \
    "$RSYNC_SRC" "$RSYNC_DEST" 2>&1)
DRY_RUN_COUNT=$(echo "$DRY_RUN_OUTPUT" | grep -c '^[^.]\|^\.' || true)
echo "$DRY_RUN_OUTPUT" | tail -30
echo ""
echo "[INFO] Total changes detected: ~${DRY_RUN_COUNT} items"

if [ "$DRY_RUN" = true ]; then
    echo ""
    echo "[OK] DRY RUN finished - nothing was written to the server."
    exit 0
fi

echo ""
echo "--- Running rsync ---"

# Full sync (add, update, delete) inside project_dir only
rsync -avz --delete \
    --exclude-from="$EXCLUDE_FILE" \
    --chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r \
    -e "ssh ${SSH_OPTS}" \
    "$RSYNC_SRC" "$RSYNC_DEST"

# Runtime data files are only uploaded when they do not exist on the server yet
rsync -avz --ignore-existing \
    --include='*/' --include='mailformpro/data/***' --include='iplogs/*.dat.cgi' --exclude='*' \
    -e "ssh ${SSH_OPTS}" \
    "$RSYNC_SRC" "$RSYNC_DEST"

echo ""
echo "[OK] Rsync finished."

# ─────────────────────────────────────────────
# 9. Mailform Pro (CGI): permissions and interpreter check
# ─────────────────────────────────────────────
DEPLOY_FAILED=0
echo ""
echo "--- Mailform Pro permissions (mode: ${MFP_MODE}) ---"
MFP_PLAN="${LOCAL_META_DIR}/mfp_plan"
node "$MFP_TOOL" plan "$SOURCE_FOLDER" "$MFP_MODE" > "$MFP_PLAN"
if [ -s "$MFP_PLAN" ]; then
    # Apply the plan on the server, then read the modes back and compare.
    awk -v base="$TARGET_DIR" '{ printf "chmod %s \"%s/%s\"\n", $1, base, substr($0, index($0, " ") + 1) }' "$MFP_PLAN" > "${LOCAL_META_DIR}/mfp_chmod.sh"
    awk -v base="$TARGET_DIR" '{ printf "stat -c \"%%a %%n\" \"%s/%s\"\n", base, substr($0, index($0, " ") + 1) }' "$MFP_PLAN" > "${LOCAL_META_DIR}/mfp_stat.sh"
    ssh_exec "sh -s" < "${LOCAL_META_DIR}/mfp_chmod.sh" || true
    ssh_exec "sh -s" < "${LOCAL_META_DIR}/mfp_stat.sh" > "${LOCAL_META_DIR}/mfp_actual" 2>/dev/null || true
    declare -A ACTUAL_MODE=()
    while read -r actual_mode actual_path; do
        ACTUAL_MODE["$actual_path"]="$actual_mode"
    done < "${LOCAL_META_DIR}/mfp_actual"
    MISMATCH=0
    while read -r mode rel; do
        actual="${ACTUAL_MODE["$TARGET_DIR/$rel"]:-}"
        if [ "$actual" != "$mode" ]; then
            echo "   [ERROR] $rel: expected $mode, found ${actual:-missing}"
            MISMATCH=$((MISMATCH + 1))
        fi
    done < "$MFP_PLAN"
    TOTAL=$(wc -l < "$MFP_PLAN")
    if [ "$MISMATCH" -gt 0 ]; then
        echo "[ERROR] Mailform Pro permissions: $MISMATCH of $TOTAL path(s) differ. Fix them on the server, or set mailformpro_permissions in deploy-config.json."
        DEPLOY_FAILED=1
    else
        echo "[OK] Mailform Pro permissions verified ($TOTAL paths)."
    fi
    # The CGI interpreter named on the first line must exist on the server.
    node "$MFP_TOOL" interpreters "$SOURCE_FOLDER" | while read -r interpreter rel; do
        if ssh_exec "[ -x \"$interpreter\" ]" < /dev/null; then
            echo "[OK] $rel: interpreter $interpreter found."
        else
            echo "[WARNING] $rel starts with #!$interpreter, which does not exist on the server (the form will answer 500)."
        fi
    done
else
    echo "[INFO] Mailform Pro is not used in this site."
fi

# ─────────────────────────────────────────────
# 10. .htpasswd and .htaccess (depends on the htaccess setting)
# ─────────────────────────────────────────────

echo ""
echo "--- Syncing .htpasswd and .htaccess (mode: ${HTACCESS_MODE}) ---"

if [ -n "$BASIC_AUTH_USER" ] && [ -n "$BASIC_AUTH_PASS" ]; then
    cat "${LOCAL_META_DIR}/.htpasswd" | ssh_exec "cat > '${TARGET_DIR}/.htpasswd'"
    ssh_exec "chmod 644 '${TARGET_DIR}/.htpasswd'"
    echo "[OK] .htpasswd uploaded."
else
    ssh_exec "rm -f '${TARGET_DIR}/.htpasswd' 2>/dev/null" || true
fi

if [ "$HTACCESS_MODE" = "preserve" ]; then
    REMOTE_RAW="${LOCAL_META_DIR}/.htaccess.remote_raw"
    REMOTE_CLEAN="${LOCAL_META_DIR}/.htaccess.remote_clean"
    REMOTE_EXISTS=$(ssh_exec "[ -f '${TARGET_DIR}/.htaccess' ] && echo 'yes' || echo 'no'")
    HAS_AUTO_MARKER="no"
    : > "$HTACCESS_BODY_FILE"

    if [ "$REMOTE_EXISTS" = "yes" ]; then
        ssh_exec "cat '${TARGET_DIR}/.htaccess'" > "$REMOTE_RAW"
        tr -d '\r' < "$REMOTE_RAW" > "$REMOTE_CLEAN"
        if grep -qE '^# BEGIN AUTO BASIC AUTH[[:space:]]*$' "$REMOTE_CLEAN"; then
            HAS_AUTO_MARKER="yes"
        fi
        strip_auto_basic_auth < "$REMOTE_CLEAN" > "$HTACCESS_BODY_FILE"
    fi

    if [ -s "$HTACCESS_AUTH_FILE" ]; then
        compose_htaccess "$HTACCESS_AUTH_FILE" "$HTACCESS_BODY_FILE" "$HTACCESS_FINAL_FILE"
        cat "$HTACCESS_FINAL_FILE" | ssh_exec "cat > '${TARGET_DIR}/.htaccess'"
        ssh_exec "chmod 644 '${TARGET_DIR}/.htaccess'"
        echo "[OK] .htaccess: Basic Auth block updated, server rules kept (mode: preserve)."
    elif [ "$HAS_AUTO_MARKER" = "yes" ]; then
        if [ -s "$HTACCESS_BODY_FILE" ]; then
            cat "$HTACCESS_BODY_FILE" | ssh_exec "cat > '${TARGET_DIR}/.htaccess'"
            ssh_exec "chmod 644 '${TARGET_DIR}/.htaccess'"
            echo "[OK] Removed the automatic Basic Auth block, server rules kept (mode: preserve)."
        else
            ssh_exec "rm -f '${TARGET_DIR}/.htaccess' 2>/dev/null" || true
            echo "[OK] Removed .htaccess (it only held the automatic Basic Auth block)."
        fi
    else
        echo "[INFO] htaccess=preserve -> the server .htaccess is kept as is."
    fi
else
    : > "$HTACCESS_BODY_FILE"
    if [ -n "$HTACCESS_SOURCE_FILE" ] && [ -f "$HTACCESS_SOURCE_FILE" ]; then
        strip_auto_basic_auth < "$HTACCESS_SOURCE_FILE" > "$HTACCESS_BODY_FILE"
    fi

    compose_htaccess "$HTACCESS_AUTH_FILE" "$HTACCESS_BODY_FILE" "$HTACCESS_FINAL_FILE"

    if [ -s "$HTACCESS_FINAL_FILE" ]; then
        cat "$HTACCESS_FINAL_FILE" | ssh_exec "cat > '${TARGET_DIR}/.htaccess'"
        # 644 (not 640) so the Apache user can read it
        ssh_exec "chmod 644 '${TARGET_DIR}/.htaccess'"
        echo "[OK] .htaccess uploaded (mode: ${HTACCESS_MODE})."
    else
        ssh_exec "rm -f '${TARGET_DIR}/.htaccess' 2>/dev/null" || true
        echo "[OK] Removed .htaccess (no basic_auth and no source .htaccess rules)."
    fi
fi

# ─────────────────────────────────────────────
# 11. Deploy metadata (.repo_lock, .deploy_sha)
# ─────────────────────────────────────────────
echo "--- Updating deploy metadata ---"
cat "${LOCAL_META_DIR}/.repo_lock" | ssh_exec "cat > '${REMOTE_META_DIR}/.repo_lock'"
cat "${LOCAL_META_DIR}/.deploy_sha" | ssh_exec "cat > '${REMOTE_META_DIR}/.deploy_sha'"
echo "[OK] Deploy metadata recorded."

echo "================================================"
if [ "$DEPLOY_FAILED" -ne 0 ]; then
    echo "   DEPLOY FINISHED WITH ERRORS (see above)"
else
    echo "   DEPLOY FINISHED SUCCESSFULLY"
fi
echo "================================================"
echo ""
echo "  Environment: $(echo "$DEPLOY_ENV" | tr 'a-z' 'A-Z')"
echo "  Server:      ${SSH_USER}@${SSH_HOST}:${SSH_PORT}"
echo "  Target:      ${TARGET_DIR}"
echo "  SHA:         ${CURRENT_SHA:0:8}"
echo ""
exit "$DEPLOY_FAILED"

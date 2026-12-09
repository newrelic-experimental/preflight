#!/bin/bash
#
# install-preflight.sh: install and configure New Relic Preflight for one user.
#
# Run it as root from an MDM tool (Jamf and similar), once per machine. It:
#   1. checks the machine (OS, user, Node.js, npm, jq, npm registry, key file). With
#      --install-node (macOS) it installs a pinned Node.js first when it is missing
#   2. installs @newrelic/preflight globally, pinned to --version
#   3. installs the licenseKeyCommand helper and the IT license key file
#   4. backs up the user's config, then runs `preflight install --tier-file` for that
#      user, which merges the IT tier into their config (their own account stays as
#      the "default" tier)
#   5. registers the Preflight MCP server at user scope, proves the helper works as
#      that user, then validates the config
#
# By default the IT tier is placed first (--tier-position first), which makes it the
# primary tier. The primary tier alone receives the audit log entries (tool names, file
# paths, commands), so the IT account sees that detail for every developer. Pass
# --tier-position last to keep a developer's own account primary.
#
# Re-running with the same arguments changes nothing. Re-running with a newer
# --version upgrades the package and keeps the config.
#
# Files it needs next to it: it-tier.json, nr-preflight-key.
# Use --check first: it reports every problem at once and changes nothing.
#
# Jamf passes the mount point, computer name and user name as $1 to $3 before the
# policy's own parameters. The script drops them when $1 is "/", so the policy
# parameters can be the options below.
#
# Exit codes: 0 success, 1 a check or step failed, 2 bad arguments, 3 installed but the
# machine will not send data yet (for example the Claude Code CLI is missing, so the MCP
# server could not be registered). Treat 3 as a failure to retry after fixing the cause.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly PACKAGE="@newrelic/preflight"
readonly MIN_NODE_MAJOR=22
# --install-node installs exactly this release from nodejs.org, and only when the
# download matches this SHA-256 (from https://nodejs.org/dist/v22.23.5/SHASUMS256.txt)
# and is signed by the Node.js Foundation. To move to a newer Node 22, change all three
# NODE_ lines together, after checking the new hash on nodejs.org.
readonly NODE_VERSION="22.23.5"
readonly NODE_PKG_SHA256="89fadefd7798158d8990ca9ed7dbb58f8ca7593adb92fe3da8a445db99415533"
readonly NODE_PKG_TEAM_ID="HX7739G8FX"
# The key `preflight install` writes its MCP server under in ~/.mcp.json.
readonly MCP_SERVER_KEY="newrelic-preflight"
readonly TIER_TEMPLATE="$SCRIPT_DIR/it-tier.json"
readonly HELPER_SOURCE="$SCRIPT_DIR/nr-preflight-key"

VERSION=""
REQUESTED_VERSION=""
readonly MIN_VERSION="1.79.0"
ACCOUNT_ID=""
KEY_SOURCE=""
TARGET_USER=""
LIBEXEC_DIR="/usr/local/libexec"
KEY_DIR=""
REGISTRY=""
LOG_FILE="/var/log/nr-preflight-rollout.log"
CHECK_ONLY=0
INSTALL_NODE=0
NODE_PENDING=0
CLAUDE_BIN=""
TIER_POSITION="first"
BACKUP_PATH=""
# Set to 1 when the install ran but the machine will not send data yet.
INCOMPLETE=0

PROBLEMS=0
USER_HOME=""
NODE_BIN=""
NPM_BIN=""
JQ_BIN=""
ROOT_GROUP="root"
PREFLIGHT_BIN=""

usage() {
  cat <<'EOF'
Usage: install-preflight.sh --version X.Y.Z --account-id N --key-file PATH [options]

Required:
  --version X.Y.Z     Exact @newrelic/preflight version to install (no ranges), or the
                      word "latest". "latest" is looked up once at the start of the run and
                      then treated as that exact version, so the log shows what it meant.
                      Minimum 1.79.0, the first release with `preflight install --tier-file`
                      and the per-tier collectorHost. A lower version is refused before
                      anything is installed.
  --account-id N      The IT New Relic account ID (1 to 12 digits).
  --key-file PATH     File holding the IT ingest license key (one line). It is copied to
                      the key directory. Never a user API key (NRAK-...).

Options:
  --user NAME         User to configure. Default: the macOS console user, or $SUDO_USER.
  --libexec-dir DIR   Where the helper goes. Default: /usr/local/libexec
  --key-dir DIR       Where it-license-key goes. Default: macOS
                      "/Library/Application Support/NewRelic/Preflight",
                      Linux /etc/newrelic/preflight
  --registry URL      npm registry for the version check and the install, when the
                      machine must use a mirror.
  --log FILE          Log file. Default: /var/log/nr-preflight-rollout.log
  --tier-position P   "first" (default) makes the IT tier primary, so the IT account also
                      receives the audit log (tool names, file paths, commands).
                      "last" keeps a developer's own account primary. A machine with no key
                      of its own ends up with the IT tier as primary either way.
  --install-node      macOS only, needs root. When Node.js 22 or later is not installed,
                      install the pinned official release (see NODE_VERSION in this
                      script) from nodejs.org before the Preflight install. The download
                      must match a pinned SHA-256 and be signed by the Node.js Foundation,
                      or nothing is installed. Without this flag a missing Node.js is a
                      problem and nothing is changed.
  --check             Check the machine and print the plan. Changes nothing.
  -h, --help          Show this help.
EOF
}

# ---------------------------------------------------------------------------
# Logging. The license key is never printed or logged.
# ---------------------------------------------------------------------------

stamp() { date '+%Y-%m-%dT%H:%M:%S%z'; }

log() {
  local line
  line="$(stamp) $*"
  printf '%s\n' "$line"
  printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true
}

# Use the requested log file when it can be written. Otherwise fall back to a file
# in the temp directory, so command output always has somewhere to go.
init_log() {
  if ! : >>"$LOG_FILE" 2>/dev/null; then
    LOG_FILE="${TMPDIR:-/tmp}/nr-preflight-rollout.log"
    : >>"$LOG_FILE" 2>/dev/null || LOG_FILE=/dev/null
  fi
  if [ "$LOG_FILE" != /var/log/nr-preflight-rollout.log ]; then
    printf 'Log file: %s\n' "$LOG_FILE"
  fi
}

warn() { log "WARN  $*"; }

problem() {
  PROBLEMS=$((PROBLEMS + 1))
  log "FAIL  $*"
}

die() {
  log "ERROR $*"
  exit 1
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

is_root() { [ "$(id -u)" -eq 0 ]; }

npm_cmd() {
  if [ -n "$REGISTRY" ]; then
    "$NPM_BIN" --registry "$REGISTRY" "$@"
  else
    "$NPM_BIN" "$@"
  fi
}

# Runs a command as the target user. As root it uses sudo with the user's HOME;
# otherwise the target user is the current user and it runs the command directly.
as_user() {
  if is_root; then
    sudo -n -u "$TARGET_USER" -H env "PATH=$PATH" "$@"
  else
    "$@"
  fi
}

resolve_home() {
  local user="$1"
  case "$(uname -s)" in
    Darwin) dscl . -read "/Users/$user" NFSHomeDirectory 2>/dev/null | awk '{print $2}' ;;
    *) getent passwd "$user" 2>/dev/null | cut -d: -f6 ;;
  esac
}

default_user() {
  case "$(uname -s)" in
    Darwin) stat -f '%Su' /dev/console 2>/dev/null || true ;;
    *) printf '%s' "${SUDO_USER:-}" ;;
  esac
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------

parse_args() {
  # A Jamf Scripts payload passes "/", the computer name and the user name first.
  if [ "${1:-}" = "/" ] && [ $# -ge 3 ]; then
    shift 3
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --tier-position) TIER_POSITION="${2:-}"; shift 2 ;;
      --version) VERSION="${2:-}"; shift 2 ;;
      --account-id) ACCOUNT_ID="${2:-}"; shift 2 ;;
      --key-file) KEY_SOURCE="${2:-}"; shift 2 ;;
      --user) TARGET_USER="${2:-}"; shift 2 ;;
      --libexec-dir) LIBEXEC_DIR="${2:-}"; shift 2 ;;
      --key-dir) KEY_DIR="${2:-}"; shift 2 ;;
      --registry) REGISTRY="${2:-}"; shift 2 ;;
      --log) LOG_FILE="${2:-}"; shift 2 ;;
      --install-node) INSTALL_NODE=1; shift ;;
      --check) CHECK_ONLY=1; shift ;;
      -h | --help) usage; exit 0 ;;
      *) printf 'Unknown argument: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
    esac
  done

  local missing=0
  [ -n "$VERSION" ] || { printf 'Missing --version\n' >&2; missing=1; }
  [ -n "$ACCOUNT_ID" ] || { printf 'Missing --account-id\n' >&2; missing=1; }
  [ -n "$KEY_SOURCE" ] || { printf 'Missing --key-file\n' >&2; missing=1; }
  if [ "$missing" -eq 1 ]; then
    usage >&2
    exit 2
  fi

  if [ "$VERSION" != "latest" ] && ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    printf '%s\n' '--version must be an exact version such as 1.77.0, or "latest"' >&2
    exit 2
  fi
  REQUESTED_VERSION="$VERSION"
  if [ "$TIER_POSITION" != "first" ] && [ "$TIER_POSITION" != "last" ]; then
    printf '%s\n' '--tier-position must be "first" or "last"' >&2
    exit 2
  fi
  if ! printf '%s' "$ACCOUNT_ID" | grep -Eq '^[0-9]{1,12}$'; then
    printf '%s\n' '--account-id must be 1 to 12 digits' >&2
    exit 2
  fi

  if [ -z "$KEY_DIR" ]; then
    case "$(uname -s)" in
      Darwin) KEY_DIR="/Library/Application Support/NewRelic/Preflight" ;;
      *) KEY_DIR="/etc/newrelic/preflight" ;;
    esac
  fi
}

# ---------------------------------------------------------------------------
# Checks. Each one records problems and keeps going, so one run lists them all.
# ---------------------------------------------------------------------------

check_os() {
  case "$(uname -s)" in
    Darwin) ROOT_GROUP="wheel"; log "OK    macOS $(sw_vers -productVersion 2>/dev/null || uname -r)" ;;
    Linux) log "OK    Linux $(uname -r)" ;;
    *) problem "Unsupported OS $(uname -s). Preflight's --target-user install supports macOS and Linux." ;;
  esac
}

check_user() {
  if [ -z "$TARGET_USER" ]; then
    TARGET_USER="$(default_user)"
  fi
  case "$TARGET_USER" in
    '' | root | loginwindow | _mbsetupuser)
      problem "No logged-in user to configure (got '${TARGET_USER:-none}'). Re-run when a user is logged in, or pass --user NAME."
      return
      ;;
  esac
  if ! id -u "$TARGET_USER" >/dev/null 2>&1; then
    problem "User '$TARGET_USER' does not exist."
    return
  fi
  USER_HOME="$(resolve_home "$TARGET_USER")"
  if [ -z "$USER_HOME" ] || [ ! -d "$USER_HOME" ]; then
    problem "Could not find a home directory for '$TARGET_USER' (got '${USER_HOME:-none}')."
    USER_HOME=""
    return
  fi
  log "OK    configuring user '$TARGET_USER' (home $USER_HOME)"
}

check_privilege() {
  if is_root; then
    log "OK    running as root"
    return
  fi
  if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "$(id -un)" ]; then
    if [ "$CHECK_ONLY" -eq 1 ]; then
      warn "not running as root. A real run for '$TARGET_USER' needs root (MDM runs scripts as root)."
    else
      problem "Not running as root, and '$TARGET_USER' is not the current user. Run this through your MDM tool or with sudo."
    fi
  else
    warn "not running as root. Fine for your own user, but a fleet run needs root."
  fi
}

# Called when Node.js is missing or too old. Returns 0 and marks the install as pending
# when --install-node can fix it here; returns 1 (caller records the problem) otherwise.
plan_node_install() {
  [ "$INSTALL_NODE" -eq 1 ] || return 1
  if [ "$(uname -s)" != "Darwin" ]; then
    problem "$1 --install-node only supports macOS. Install Node.js $MIN_NODE_MAJOR or later with your package manager."
    return 0
  fi
  if ! is_root; then
    problem "$1 --install-node needs root (MDM runs scripts as root)."
    return 0
  fi
  NODE_PENDING=1
  log "NOTE  $1 Node.js $NODE_VERSION will be installed from nodejs.org (--install-node)."
  return 0
}

check_tools() {
  # A script run by MDM has a minimal PATH. Add the usual Node.js locations.
  PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  export PATH

  if JQ_BIN="$(command -v jq)"; then
    log "OK    jq at $JQ_BIN"
  else
    JQ_BIN=""
    problem "jq is not installed. macOS 15 and later ships /usr/bin/jq. Otherwise install it (for example 'brew install jq')."
  fi

  if NODE_BIN="$(command -v node)"; then
    local major
    major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "$major" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null; then
      log "OK    Node.js $("$NODE_BIN" -v) at $NODE_BIN"
    elif plan_node_install "Node.js $MIN_NODE_MAJOR or later is required, found $("$NODE_BIN" -v 2>/dev/null || echo unknown) at $NODE_BIN."; then
      :
    else
      problem "Node.js $MIN_NODE_MAJOR or later is required, found $("$NODE_BIN" -v 2>/dev/null || echo unknown) at $NODE_BIN."
    fi
    case "$NODE_BIN" in
      /var/root/* | /root/*) problem "Node.js at $NODE_BIN is inside root's home, which the user cannot read." ;;
    esac
    if [ -n "$USER_HOME" ]; then
      case "$NODE_BIN" in
        "$USER_HOME"/*) warn "Node.js at $NODE_BIN is managed inside the user's home (nvm, volta, fnm). The global install will live there too." ;;
      esac
    fi
  else
    NODE_BIN=""
    plan_node_install "Node.js is not installed." ||
      problem "Node.js is not installed. Install Node.js $MIN_NODE_MAJOR or later system-wide first, or pass --install-node (macOS) to have this script do it."
  fi

  if [ "$NODE_PENDING" -eq 1 ]; then
    # The npm found now (if any) belongs to the Node.js that is about to be replaced.
    NPM_BIN=""
  elif NPM_BIN="$(command -v npm)"; then
    log "OK    npm $("$NPM_BIN" --version 2>/dev/null || echo '?') at $NPM_BIN"
  else
    NPM_BIN=""
    problem "npm is not installed. It ships with Node.js, so reinstall Node.js $MIN_NODE_MAJOR or later system-wide."
  fi
}

# True when $1 is at least $2 (both X.Y.Z).
version_at_least() {
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]
}

check_registry_version() {
  [ -n "$NPM_BIN" ] || return 0
  local found
  if [ "$REQUESTED_VERSION" = "latest" ]; then
    # Resolved once, here, so every later step sees one exact version.
    if found="$(npm_cmd view "$PACKAGE@latest" version --fetch-retries=1 --fetch-timeout=20000 2>/dev/null)" &&
      printf '%s' "$found" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
      VERSION="$found"
      log "OK    'latest' is $PACKAGE@$VERSION on the npm registry"
      version_at_least "$VERSION" "$MIN_VERSION" ||
        problem "'latest' is $VERSION, which is older than the minimum $MIN_VERSION (the first release with 'install --tier-file')."
      return 0
    fi
    problem "Could not look up $PACKAGE@latest on the npm registry (or the registry is unreachable). If this machine needs a mirror, pass --registry URL."
    return 0
  fi
  if ! version_at_least "$VERSION" "$MIN_VERSION"; then
    problem "--version $VERSION is older than the minimum $MIN_VERSION (the first release with 'install --tier-file' and the per-tier collectorHost)."
    return 0
  fi
  if found="$(npm_cmd view "$PACKAGE@$VERSION" version --fetch-retries=1 --fetch-timeout=20000 2>/dev/null)" &&
    [ "$found" = "$VERSION" ]; then
    log "OK    $PACKAGE@$VERSION is available from the npm registry"
  else
    problem "$PACKAGE@$VERSION was not found on the npm registry (or the registry is unreachable). If this machine needs a mirror, pass --registry URL."
  fi
}

check_payload_files() {
  local f
  for f in "$TIER_TEMPLATE" "$HELPER_SOURCE"; do
    if [ -r "$f" ]; then
      log "OK    found $(basename "$f")"
    else
      problem "Missing $f. Keep it in the same folder as this script."
    fi
  done
  if [ -r "$HELPER_SOURCE" ] && ! sh -n "$HELPER_SOURCE" 2>/dev/null; then
    problem "$HELPER_SOURCE has a shell syntax error."
  fi
  if [ -n "$JQ_BIN" ] && [ -r "$TIER_TEMPLATE" ] && ! "$JQ_BIN" -e '.name and .destination.type == "nr" and (.eventTypes | length > 0)' "$TIER_TEMPLATE" >/dev/null 2>&1; then
    problem "$TIER_TEMPLATE is not a valid nr tier (needs name, destination.type nr, and eventTypes)."
  fi
}

check_key_file() {
  if [ ! -r "$KEY_SOURCE" ]; then
    problem "Cannot read the license key file '$KEY_SOURCE'."
    return
  fi
  local key
  key="$(head -n 1 "$KEY_SOURCE" | tr -d '[:space:]')"
  if [ -z "$key" ]; then
    problem "The license key file '$KEY_SOURCE' is empty."
  elif printf '%s' "$key" | grep -qi 'REPLACE'; then
    problem "The license key file '$KEY_SOURCE' still holds the placeholder text."
  elif printf '%s' "$key" | grep -q '^NRAK-'; then
    problem "The key in '$KEY_SOURCE' starts with NRAK-, which is a user API key. Preflight needs an ingest license key."
  elif [ "${#key}" -lt 20 ]; then
    problem "The key in '$KEY_SOURCE' is only ${#key} characters, too short for a license key."
  else
    log "OK    license key file is present (${#key} characters, value not logged)"
    case "$key" in
      *NRAL) ;;
      *) warn "The key does not end in NRAL, which ingest license keys normally do. Check you have the right key." ;;
    esac
  fi
}

check_existing_config() {
  [ -n "$USER_HOME" ] || return 0
  local cfg="$USER_HOME/.newrelic-preflight/config.json"
  if [ ! -e "$cfg" ]; then
    log "OK    no existing config (a fresh one will be created)"
    return
  fi
  if [ ! -r "$cfg" ]; then
    problem "Cannot read the existing config $cfg."
  elif [ -n "$JQ_BIN" ] && ! "$JQ_BIN" empty "$cfg" >/dev/null 2>&1; then
    problem "The existing config $cfg is not valid JSON. Fix or remove it, then re-run."
  else
    log "OK    existing config is valid JSON (it will be backed up, then merged, not replaced)"
    local host want
    host="$("$JQ_BIN" -r '.collectorHost // empty' "$cfg" 2>/dev/null || true)"
    want="$("$JQ_BIN" -r '.destination.collectorHost // .collectorHost // empty' "$TIER_TEMPLATE" 2>/dev/null || true)"
    if [ -n "$want" ]; then
      if [ -n "$host" ]; then
        log "NOTE  nr-it will send to region '$want' (its own collectorHost). The user's config sets collectorHost '$host', which is left alone."
      else
        log "NOTE  nr-it will send to region '$want' (its own collectorHost). The user's config has no collectorHost, so their own account is unaffected."
      fi
    elif [ -n "$host" ]; then
      log "NOTE  The IT tier sets no collectorHost, so nr-it uses the user's collectorHost '$host', which overrides the region of the IT key. Set one in it-tier.json if the IT account is elsewhere."
    fi
  fi
}

print_plan() {
  if [ "$NODE_PENDING" -eq 1 ]; then
    log "PLAN  install Node.js $NODE_VERSION (pinned hash, Node.js Foundation signature). The npm registry check for $PACKAGE@$REQUESTED_VERSION is skipped in --check and run right after the install."
  fi
  log "PLAN  install $PACKAGE@$VERSION globally${REGISTRY:+ from $REGISTRY}"
  log "PLAN  install helper to $LIBEXEC_DIR/nr-preflight-key and the key to $KEY_DIR/it-license-key"
  log "PLAN  back up, run 'preflight install --tier-file' for '$TARGET_USER' to add the nr-it tier for account $ACCOUNT_ID"
  log "PLAN  register the Preflight MCP server at user scope for '$TARGET_USER' (claude mcp add --scope user), so it starts without an approval prompt"
  log "PLAN  verify the helper as '$TARGET_USER', then run 'preflight validate' and 'preflight doctor'"
}

# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------

# Installs the pinned Node.js release. Fails closed: a download that does not match the
# pinned hash or is not signed by the Node.js Foundation is deleted and nothing is installed.
install_node() {
  local tmp_dir pkg got major
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/nr-node.XXXXXX")"
  pkg="$tmp_dir/node.pkg"
  local url="https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION.pkg"

  log "STEP  downloading Node.js $NODE_VERSION from $url"
  if ! curl -fsSL --retry 2 --connect-timeout 20 --max-time 300 -o "$pkg" "$url" >>"$LOG_FILE" 2>&1; then
    rm -f "$pkg"; rmdir "$tmp_dir" 2>/dev/null || true
    die "Could not download $url. If this machine needs a proxy, set https_proxy for the script, or install Node.js with a separate MDM policy."
  fi

  got="$(shasum -a 256 "$pkg" | awk '{print $1}')"
  if [ "$got" != "$NODE_PKG_SHA256" ]; then
    rm -f "$pkg"; rmdir "$tmp_dir" 2>/dev/null || true
    die "The Node.js download has SHA-256 $got, expected $NODE_PKG_SHA256. Nothing was installed."
  fi
  if ! pkgutil --check-signature "$pkg" 2>&1 | grep -q "($NODE_PKG_TEAM_ID)"; then
    rm -f "$pkg"; rmdir "$tmp_dir" 2>/dev/null || true
    die "The Node.js package is not signed by Apple Developer Team $NODE_PKG_TEAM_ID (Node.js Foundation). Nothing was installed."
  fi
  log "OK    Node.js package hash and signature verified"

  log "STEP  installing Node.js $NODE_VERSION"
  if ! installer -pkg "$pkg" -target / >>"$LOG_FILE" 2>&1; then
    rm -f "$pkg"; rmdir "$tmp_dir" 2>/dev/null || true
    die "installer failed for the Node.js package. See $LOG_FILE."
  fi
  rm -f "$pkg"; rmdir "$tmp_dir" 2>/dev/null || true

  # The package puts node and npm in /usr/local/bin. Use those from here on, ahead of
  # anything else on PATH.
  PATH="/usr/local/bin:$PATH"
  export PATH
  hash -r
  NODE_BIN="$(command -v node)" || die "Node.js was installed but 'node' is not on PATH."
  major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$major" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null || die "After the install, $NODE_BIN is Node.js $("$NODE_BIN" -v 2>/dev/null || echo unknown), not $MIN_NODE_MAJOR or later."
  NPM_BIN="$(command -v npm)" || die "Node.js was installed but 'npm' is not on PATH."
  log "OK    Node.js $("$NODE_BIN" -v) at $NODE_BIN, npm $("$NPM_BIN" --version 2>/dev/null || echo '?') at $NPM_BIN"
  NODE_PENDING=0
}

installed_version() {
  # shellcheck disable=SC2016  # $p is a jq variable, not a shell one
  npm_cmd ls -g "$PACKAGE" --depth=0 --json 2>/dev/null |
    "$JQ_BIN" -r --arg p "$PACKAGE" '.dependencies[$p].version // empty' 2>/dev/null || true
}

install_package() {
  local current
  current="$(installed_version)"
  if [ "$current" = "$VERSION" ]; then
    log "STEP  $PACKAGE@$VERSION is already installed globally"
  else
    log "STEP  installing $PACKAGE@$VERSION globally (was: ${current:-not installed})"
    # --ignore-scripts: root should not run the install scripts of third-party dependencies.
    npm_cmd install -g "$PACKAGE@$VERSION" --ignore-scripts --no-audit --no-fund >>"$LOG_FILE" 2>&1 ||
      die "npm install -g $PACKAGE@$VERSION failed. See $LOG_FILE."
  fi

  PREFLIGHT_BIN="$(npm_cmd prefix -g)/bin/preflight"
  [ -x "$PREFLIGHT_BIN" ] || die "Expected $PREFLIGHT_BIN after the install, but it is not executable."
  local got
  got="$("$PREFLIGHT_BIN" --version 2>/dev/null || true)"
  [ "$got" = "$VERSION" ] || die "$PREFLIGHT_BIN reports version '$got', expected $VERSION."
  log "OK    preflight $got at $PREFLIGHT_BIN"
  "$PREFLIGHT_BIN" install --help 2>/dev/null | grep -q -- '--tier-file' ||
    die "preflight $got has no 'install --tier-file'. Use a release that includes it. Nothing was changed except the global package."
}

install_file() {
  # install_file MODE SOURCE DEST. Owned by root:ROOT_GROUP when running as root.
  local mode="$1" src="$2" dest="$3"
  if is_root; then
    install -o root -g "$ROOT_GROUP" -m "$mode" "$src" "$dest"
  else
    install -m "$mode" "$src" "$dest"
  fi
}

install_dir() {
  if is_root; then
    install -d -o root -g "$ROOT_GROUP" -m 755 "$1"
  else
    install -d -m 755 "$1"
  fi
}

deploy_helper_and_key() {
  local helper_dest="$LIBEXEC_DIR/nr-preflight-key"
  local key_dest="$KEY_DIR/it-license-key"
  install_dir "$LIBEXEC_DIR"
  install_dir "$KEY_DIR"

  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/nr-preflight-key.XXXXXX")"
  # Point the helper at this machine's key file. awk avoids sed escaping of the path.
  awk -v kf="$key_dest" '/^KEY_FILE=/ { print "KEY_FILE=\"" kf "\""; next } { print }' "$HELPER_SOURCE" >"$tmp"
  grep -Fxq "KEY_FILE=\"$key_dest\"" "$tmp" || die "Could not set KEY_FILE in the helper."
  install_file 755 "$tmp" "$helper_dest"
  rm -f "$tmp"
  install_file 644 "$KEY_SOURCE" "$key_dest"
  log "OK    helper at $helper_dest, key file at $key_dest (value not logged)"
}

backup_config() {
  local cfg="$USER_HOME/.newrelic-preflight/config.json"
  [ -e "$cfg" ] || return 0
  # A tier of that name is left as it is by the merge, so a rerun (for example a
  # scheduled one) has nothing to protect and would only pile up backups.
  local tier_name
  tier_name="$("$JQ_BIN" -r '.name' "$TIER_TEMPLATE" 2>/dev/null || true)"
  # shellcheck disable=SC2016  # $n is a jq variable
  if [ -n "$tier_name" ] && "$JQ_BIN" -e --arg n "$tier_name" '(.tiers // []) | map(.name) | index($n) != null' "$cfg" >/dev/null 2>&1; then
    log "OK    the config already has the '$tier_name' tier, so no backup is needed"
    return 0
  fi
  # The folder belongs to the user, so make the backup as that user: root following a
  # planted symlink at a guessable name could overwrite any file. mktemp creates a new
  # file with mode 600 and refuses to follow a link at the name.
  local backup
  backup="$(as_user mktemp "$cfg.pre-it-rollout.$(date '+%Y%m%d%H%M%S').XXXXXX")" ||
    die "Could not create a backup file next to $cfg."
  as_user cp -p "$cfg" "$backup" || die "Could not back up $cfg to $backup."
  as_user chmod 600 "$backup" || die "Could not set mode 600 on $backup."
  BACKUP_PATH="$backup"
  log "OK    backed up the existing config to $backup"
}

# Writes the IT tier file and hands it to `preflight install --tier-file`, which does
# the merge: the user's own key stays as the "default" tier, the IT tier goes where
# --tier-position says, local or unset mode becomes both, and the tier keeps its own
# collectorHost without touching the user's. Running it again changes nothing.
run_preflight_install() {
  local helper="$LIBEXEC_DIR/nr-preflight-key"
  local tier_dir tier_file tier_name status=0
  log "STEP  running 'preflight install --tier-file' for $TARGET_USER"

  # The install child reads the file as the target user, so the directory and file must
  # be readable by them. The file holds no key, only the helper path.
  tier_dir="$(mktemp -d "${TMPDIR:-/tmp}/nr-it-tier.XXXXXX")"
  chmod 755 "$tier_dir"
  tier_file="$tier_dir/tier.json"
  # shellcheck disable=SC2016  # $acct and $helper are jq variables
  "$JQ_BIN" --arg acct "$ACCOUNT_ID" --arg helper "$helper" \
    '.destination.accountId = $acct | .destination.licenseKeyCommand = [$helper]' "$TIER_TEMPLATE" >"$tier_file"
  chmod 644 "$tier_file"
  tier_name="$("$JQ_BIN" -r '.name' "$tier_file")"

  local restore_hint="Nothing in this run changed the config, so there is nothing to restore."
  [ -z "$BACKUP_PATH" ] || restore_hint="Restore the backup at $BACKUP_PATH if the config changed."
  if is_root; then
    "$PREFLIGHT_BIN" install --target-user "$TARGET_USER" --tier-file "$tier_file" --tier-position "$TIER_POSITION" >>"$LOG_FILE" 2>&1 || status=$?
  else
    "$PREFLIGHT_BIN" install --tier-file "$tier_file" --tier-position "$TIER_POSITION" >>"$LOG_FILE" 2>&1 || status=$?
  fi
  rm -f "$tier_file"
  rmdir "$tier_dir" 2>/dev/null || true
  [ "$status" -eq 0 ] || die "'preflight install --tier-file' failed for $TARGET_USER. See $LOG_FILE. $restore_hint"

  # The result must contain the IT tier, with unique tier names. Its position is not
  # checked: a tier that already existed on an earlier run keeps the position it had.
  local cfg="$USER_HOME/.newrelic-preflight/config.json"
  # shellcheck disable=SC2016  # $n is a jq variable
  "$JQ_BIN" -e --arg n "$tier_name" \
    '(.tiers | map(.name) | index($n) != null) and ((.tiers | map(.name) | unique | length) == (.tiers | length))' "$cfg" >/dev/null ||
    die "The config at $cfg does not have the '$tier_name' tier, or has duplicate tier names. $restore_hint"
  log "OK    hooks, MCP server and the '$tier_name' tier set for $TARGET_USER ($("$JQ_BIN" -r '.tiers | map(.name) | join(", ")' "$cfg"))"
}

verify() {
  local helper="$LIBEXEC_DIR/nr-preflight-key"
  local out
  # The key is held only in this variable and never printed.
  if out="$(as_user "$helper" 2>/dev/null)" && [ -n "$out" ]; then
    log "OK    the helper prints a key when run as $TARGET_USER"
  else
    die "The helper failed when run as $TARGET_USER. Preflight would stop at startup. Check that '$KEY_DIR/it-license-key' is readable by that user."
  fi
  out=""

  if as_user "$PREFLIGHT_BIN" validate >>"$LOG_FILE" 2>&1; then
    log "OK    'preflight validate' ran for $TARGET_USER"
  else
    warn "'preflight validate' exited non-zero for $TARGET_USER, so the config may not load. See $LOG_FILE."
    INCOMPLETE=1
  fi
  # Keep the doctor output in the log, and repeat its failures and warnings in the
  # script's own output so they show up in the MDM result, not only in the log file.
  local doctor_out esc doctor_status=0
  doctor_out="$(as_user "$PREFLIGHT_BIN" doctor 2>&1)" || doctor_status=$?
  printf '%s\n' "$doctor_out" >>"$LOG_FILE" 2>/dev/null || true
  if [ "$doctor_status" -eq 0 ]; then
    log "OK    'preflight doctor' ran for $TARGET_USER"
  else
    warn "'preflight doctor' exited $doctor_status for $TARGET_USER. Its failures and warnings are repeated below and the full output is in $LOG_FILE."
  fi
  esc=$'\033'
  printf '%s\n' "$doctor_out" | sed "s/${esc}\[[0-9;]*m//g" | grep -E '^(✗|⚠)' |
    while IFS= read -r line; do log "WARN  doctor: $line"; done || true
}

# Claude Code does not start a server that only lives in ~/.mcp.json until the user
# approves it in an interactive prompt, and it does not find that file at all when it is
# opened in a folder outside the user's home. So `preflight install` alone leaves a new
# user with hooks that write events and no server to send them. Registering the server
# at user scope with Claude Code's own CLI makes it start everywhere, with no prompt.
find_claude() {
  CLAUDE_BIN=""
  local dir
  for dir in "$USER_HOME/.local/bin" "$USER_HOME/.claude/local" "/opt/homebrew/bin" "/usr/local/bin" "$USER_HOME/.npm-global/bin"; do
    if [ -x "$dir/claude" ]; then
      CLAUDE_BIN="$dir/claude"
      return 0
    fi
  done
  CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"
  [ -n "$CLAUDE_BIN" ]
}

check_claude() {
  [ -n "$USER_HOME" ] || return 0
  if find_claude; then
    log "OK    Claude Code CLI at $CLAUDE_BIN"
  else
    warn "The Claude Code CLI was not found for $TARGET_USER. The Preflight server is written to ~/.mcp.json, but Claude Code will not start it until the user approves it. Install Claude Code, then re-run this script (it is safe to re-run) to register the server at user scope."
  fi
}

register_user_mcp() {
  local mcp="$USER_HOME/.mcp.json" claude_json="$USER_HOME/.claude.json"
  # `preflight install` writes the server under this key. Reading it by name keeps an
  # unrelated server that also takes --stdio from being registered in its place.
  local name="$MCP_SERVER_KEY" cmd
  # shellcheck disable=SC2016  # $n is a jq variable
  cmd="$("$JQ_BIN" -r --arg n "$name" '.mcpServers[$n].command // empty' "$mcp" 2>/dev/null || true)"
  if [ -z "$cmd" ]; then
    warn "Could not read the '$name' server entry from $mcp, so it was not registered at user scope."
    INCOMPLETE=1
    return 0
  fi
  if ! find_claude; then
    warn "The Claude Code CLI was not found for $TARGET_USER, so '$name' is only in $mcp. Claude Code will ask the user to approve it on first use, and sends nothing until then. Re-run this script after Claude Code is installed."
    INCOMPLETE=1
    return 0
  fi
  # `claude mcp add` fails when the name exists, so look first. Only the one key is read.
  if [ -r "$claude_json" ] && "$JQ_BIN" -e --arg n "$name" '.mcpServers[$n] != null' "$claude_json" >/dev/null 2>&1; then
    log "OK    '$name' is already registered at user scope for $TARGET_USER"
    return 0
  fi
  log "STEP  registering '$name' at user scope for $TARGET_USER with $CLAUDE_BIN"
  if as_user "$CLAUDE_BIN" mcp add --scope user "$name" -- "$cmd" --stdio >>"$LOG_FILE" 2>&1 &&
    "$JQ_BIN" -e --arg n "$name" --arg c "$cmd" '.mcpServers[$n].command == $c' "$claude_json" >/dev/null 2>&1; then
    log "OK    '$name' is registered at user scope in $claude_json, so Claude Code starts it in every folder without an approval prompt"
  else
    warn "Registering '$name' at user scope failed for $TARGET_USER. See $LOG_FILE. The server is still in $mcp, but Claude Code will not start it until the user approves it."
    INCOMPLETE=1
  fi
}

# The install exits 0 when it wrote its files, but the script's job is a machine that
# sends data. Read back what the install should have left behind, as the files stand
# on disk, and fail loudly when something is missing. Hooks without the MCP server (or
# the other way round) is a machine that looks installed and sends nothing.
verify_wiring() {
  local settings="$USER_HOME/.claude/settings.json"
  local mcp="$USER_HOME/.mcp.json"
  local cfg="$USER_HOME/.newrelic-preflight/config.json"
  local bad=0

  if "$JQ_BIN" -e '[.hooks // {} | .[] | .[]? | .hooks[]? | .command? // empty | select(test("preflight-collector"))] | length > 0' "$settings" >/dev/null 2>&1; then
    log "OK    Claude Code hooks for Preflight are in $settings"
  else
    problem "No Preflight hook found in $settings. Tool calls would not be captured."
    bad=1
  fi

  # shellcheck disable=SC2016  # $n is a jq variable
  if "$JQ_BIN" -e --arg n "$MCP_SERVER_KEY" '.mcpServers[$n].args // [] | index("--stdio") != null' "$mcp" >/dev/null 2>&1; then
    log "OK    the Preflight MCP server '$MCP_SERVER_KEY' is registered in $mcp"
  else
    problem "No '$MCP_SERVER_KEY' MCP server entry found in $mcp. Nothing would drain the hook events to New Relic."
    bad=1
  fi

  if "$JQ_BIN" -e '.mode == "cloud" or .mode == "both"' "$cfg" >/dev/null 2>&1; then
    log "OK    config mode is '$("$JQ_BIN" -r '.mode' "$cfg")', so events go to New Relic"
  else
    problem "The config mode is '$("$JQ_BIN" -r '.mode // "unset"' "$cfg" 2>/dev/null)', not cloud or both. Nothing would be sent to New Relic."
    bad=1
  fi

  [ "$bad" -eq 0 ] || die "The install finished but $TARGET_USER's Preflight wiring is incomplete (see the FAIL lines above).${BACKUP_PATH:+ The config backup is at $BACKUP_PATH if you need to roll back.}"
}

# Claude Code reads its MCP servers and hooks when a session starts. A user who already
# has it open keeps the old setup until they restart it, and nobody sees the script's log.
warn_if_claude_running() {
  command -v pgrep >/dev/null 2>&1 || return 0
  if pgrep -u "$TARGET_USER" -x claude >/dev/null 2>&1; then
    warn "Claude Code is running for $TARGET_USER right now. They must quit it fully and start it again before Preflight sends anything (best-effort check: it looks for a process named 'claude')."
  fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  parse_args "$@"
  init_log
  log "START install-preflight.sh version=$REQUESTED_VERSION account=$ACCOUNT_ID check=$CHECK_ONLY"

  check_os
  check_user
  check_privilege
  check_tools
  check_claude
  check_registry_version
  check_payload_files
  check_key_file
  check_existing_config

  if [ "$PROBLEMS" -gt 0 ]; then
    log "RESULT $PROBLEMS problem(s) found. Nothing was changed."
    exit 1
  fi
  print_plan
  if [ "$CHECK_ONLY" -eq 1 ]; then
    log "RESULT all checks passed. --check made no changes."
    exit 0
  fi

  if [ "$NODE_PENDING" -eq 1 ]; then
    install_node
    # The registry checks were skipped while npm was missing. Run them before installing anything else.
    check_registry_version
    [ "$PROBLEMS" -eq 0 ] || die "$PROBLEMS problem(s) found after installing Node.js. Node.js is installed. Nothing else was changed."
  fi

  install_package
  deploy_helper_and_key
  backup_config
  run_preflight_install
  verify_wiring
  register_user_mcp
  verify
  warn_if_claude_running

  if [ "$INCOMPLETE" -eq 1 ]; then
    log "RESULT incomplete. Preflight is installed for $TARGET_USER, but the WARN lines above mean the machine will not send data yet. Fix the cause and re-run (it is safe to re-run). Exiting 3."
    exit 3
  fi
  log "RESULT done. $TARGET_USER must quit Claude Code fully and start it again to load the new configuration. Until then nothing reaches New Relic."
}

main "$@"

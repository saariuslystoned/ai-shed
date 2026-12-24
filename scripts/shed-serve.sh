#!/bin/bash
# Serves the remote shed on the always-on box (the worker) under launchd
# (co.saarius.ai-shed). It loads the settings from the owner config directory (shed.env), puts the
# pinned Node 24 first on PATH and runs `npm run serve` in antigravity-acp.
# Settings never live in the plist or in this repo (host-002); the Node pin
# keeps a brew upgrade of `node` from changing the shed's runtime (host-001).
#
#   shed-serve.sh           start the shed
#   shed-serve.sh --check   check the settings file and the pinned Node only
#
# shed.env holds KEY=VALUE lines read literally: no quotes, no expansion, no
# commands. Keys are upper case (this script's own variables are lower case,
# so a setting cannot change them). Blank lines and lines starting with # are
# skipped. It must be a regular file owned by this user with mode 600.
# Setting values are never printed. A PATH line sets the service's base PATH;
# the pinned Node still goes first.
#
# SHED_ENV_FILE and SHED_NODE_BIN override the two paths (used by the tests).
set -euo pipefail

node_major=24
mode="serve"
case "${1:-}" in
  "") ;;
  --check) mode="check" ;;
  *) printf '{"status":"error","service":"shed-serve","code":"INVALID_ARGUMENT","message":"usage: shed-serve.sh [--check]"}\n' >&2; exit 64 ;;
esac

# Escapes a value for a JSON string (paths may hold quotes or backslashes).
json() {
  local value="${1//\\/\\\\}"
  printf '%s' "${value//\"/\\\"}"
}

fail() {
  printf '{"status":"error","service":"shed-serve","code":"%s","message":"%s"}\n' "$1" "$(json "$2")" >&2
  # EX_CONFIG: launchd keeps retrying on its throttle until the setup is fixed.
  exit 78
}

[ -n "${HOME:-}" ] || fail HOME_REQUIRED "HOME must be set"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# Read before the settings can change PATH, so a PATH without git still logs
# the real commit (launchd's default PATH has /usr/bin).
commit="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || printf unknown)"
config_dir="${AI_SHED_CONFIG_DIR:-${SAARIUS_ACP_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/ai-shed}}"
env_file="${SHED_ENV_FILE:-$config_dir/shed.env}"
# Existing installations without a config directory keep their settings file.
if [ -z "${SHED_ENV_FILE:-}${AI_SHED_CONFIG_DIR:-}${SAARIUS_ACP_CONFIG_DIR:-}" ] && [ ! -e "$env_file" ] && [ -e "$HOME/Shed/shed.env" ]; then
  env_file="$HOME/Shed/shed.env"
fi
node_bin="${SHED_NODE_BIN:-/opt/homebrew/opt/node@${node_major}/bin}"

[ -e "$env_file" ] || [ -L "$env_file" ] || fail SHED_ENV_MISSING "settings file $env_file does not exist"
[ ! -L "$env_file" ] || fail SHED_ENV_SYMLINK "settings file $env_file must be a regular file, not a symlink"
[ -f "$env_file" ] || fail SHED_ENV_MISSING "settings file $env_file is not a regular file"
if stat --version >/dev/null 2>&1; then
  file_mode="$(stat -c '%a' "$env_file")"
  file_owner="$(stat -c '%u' "$env_file")"
else
  file_mode="$(stat -f '%Lp' "$env_file")"
  file_owner="$(stat -f '%u' "$env_file")"
fi
[ "$file_mode" = "600" ] || fail SHED_ENV_MODE "settings file $env_file has mode $file_mode; run chmod 600 on it"
[ "$file_owner" = "$(id -u)" ] || fail SHED_ENV_OWNER "settings file $env_file must be owned by $(id -un)"

settings=0
line_no=0
while IFS= read -r line || [ -n "$line" ]; do
  line_no=$((line_no + 1))
  line="${line%$'\r'}"
  case "$line" in
    "" | "#"*) continue ;;
  esac
  key="${line%%=*}"
  if [ "$key" = "$line" ] || ! [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
    fail SHED_ENV_INVALID "settings file line $line_no is not KEY=VALUE with an upper-case KEY"
  fi
  # Setting a read-only shell variable (UID, BASHOPTS, ...) ends bash outright,
  # so try it in a subshell first.
  (export "$key=") 2>/dev/null || fail SHED_ENV_INVALID "settings file line $line_no sets a read-only shell variable"
  export "$key=${line#*=}"
  settings=$((settings + 1))
done < "$env_file"

[ -x "$node_bin/node" ] || fail NODE_MISSING "pinned Node not found at $node_bin; install it with: brew install node@${node_major}"
[ -x "$node_bin/npm" ] || fail NODE_MISSING "npm not found next to the pinned Node at $node_bin"
node_version="$("$node_bin/node" --version)"
case "$node_version" in
  "v${node_major}."*) ;;
  *) fail NODE_VERSION "pinned Node at $node_bin is $node_version; expected v${node_major}.x" ;;
esac
export PATH="$node_bin${PATH:+:$PATH}"

if [ "$mode" = "check" ]; then
  "$node_bin/node" --input-type=module -e '
      import {pathToFileURL} from "node:url";
      try {
        const url = pathToFileURL(process.argv[1]);
        const { configuredEnv } = await import(new URL("./owner-config.mjs", url));
        (await import(url)).registerCallers(configuredEnv());
      } catch (error) {
        const reasons = ["file","existing","label","digest","scope","publish"];
        const index = reasons.findIndex(key => error.message === "SHED_CALLER_REGISTRATION_INVALID:" + key);
        process.exit(index === -1 ? 1 : 40 + index);
      }' "$repo_root/acp-runtime/caller-registration.mjs" >/dev/null 2>&1 || {
        case "$?" in
          40) reason=file ;;
          41) reason=existing ;;
          42) reason=label ;;
          43) reason=digest ;;
          44) reason=scope ;;
          45) reason=publish ;;
          *) reason=runtime ;;
        esac
        fail SHED_CALLER_REGISTRATION_INVALID "check worker configuration and caller registration ($reason)"
      }
  printf '{"status":"ok","service":"shed-serve","node":"%s","nodeBin":"%s","commit":"%s","envFile":"%s","settings":%d}\n' \
    "$(json "$node_version")" "$(json "$node_bin")" "$commit" "$(json "$env_file")" "$settings"
  exit 0
fi

printf '{"status":"starting","service":"shed-serve","node":"%s","commit":"%s","settings":%d}\n' \
  "$(json "$node_version")" "$commit" "$settings" >&2
cd "$repo_root/antigravity-acp"
exec "$node_bin/npm" run serve

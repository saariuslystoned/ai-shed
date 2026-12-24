#!/bin/bash
# Sets up or checks the separate non-admin macOS agent user on the worker (golive-011).
#
#   scripts/setup-agent-user.sh [--check] [--user shed-agent] [--owner <user>]
#       read-only verification of the agent user, home modes, sudo rule, and
#       absence of GitHub/SSH credentials; prints one value-free JSON line.
#   sudo scripts/setup-agent-user.sh --apply [--user shed-agent] [--owner <user>]
#       idempotently creates the non-admin user, locks down home directory
#       permissions (mode 700), installs /etc/sudoers.d/ai-shed-agent validated
#       with visudo -cf (the owner may run only /usr/bin/env and /usr/bin/id as
#       the agent, with no change to the owner's other sudo rights), and writes
#       ~/.config/ai-shed/permission-mode and a login keychain (password in
#       ~/.config/ai-shed/keychain-pass) as the agent user. Root never writes
#       through a path the agent controls.
#
# Never reads, prints, or copies secret values.
set -euo pipefail

mode="check"
agent_user="shed-agent"
owner_user="${SUDO_USER:-$(id -un)}"

while [ $# -gt 0 ]; do
  case "$1" in
    --check) mode="check"; shift ;;
    --apply) mode="apply"; shift ;;
    --user)
      [ $# -ge 2 ] || { printf '{"ok":false,"code":"INVALID_ARGUMENT","message":"--user requires a value"}\n' >&2; exit 64; }
      agent_user="$2"; shift 2 ;;
    --owner)
      [ $# -ge 2 ] || { printf '{"ok":false,"code":"INVALID_ARGUMENT","message":"--owner requires a value"}\n' >&2; exit 64; }
      owner_user="$2"; shift 2 ;;
    *)
      printf '{"ok":false,"code":"INVALID_ARGUMENT","message":"usage: setup-agent-user.sh [--check|--apply] [--user <agent>] [--owner <owner>]"}\n' >&2
      exit 64 ;;
  esac
done

json() {
  local value="${1//\\/\\\\}"
  printf '%s' "${value//\"/\\\"}"
}

fail() {
  printf '{"ok":false,"code":"%s","message":"%s"}\n' "$1" "$(json "$2")" >&2
  exit 1
}

if ! [[ "$agent_user" =~ ^[a-z_][a-z0-9._-]{0,30}$ ]] || [ "$agent_user" = "root" ]; then
  fail AGENT_USER_INVALID "agent user must be a valid non-root macOS username"
fi
if ! [[ "$owner_user" =~ ^[a-z_][a-z0-9._-]{0,30}$ ]] || [ "$owner_user" = "root" ]; then
  fail OWNER_USER_INVALID "owner user must be a valid non-root macOS username"
fi
if [ "$agent_user" = "$owner_user" ]; then
  fail AGENT_USER_INVALID "agent user ($agent_user) must be distinct from owner user ($owner_user)"
fi

owner_home="/Users/$owner_user"
agent_home="/Users/$agent_user"
sudoers_file="/etc/sudoers.d/ai-shed-agent"
# Owner directories that hold credentials (shed.env, App key, gh/SSH logins).
owner_secret_dirs=("$owner_home/Shed" "$owner_home/.ssh" "$owner_home/.config/gh")

file_mode() {
  if stat --version >/dev/null 2>&1; then
    stat -c '%a' "$1"
  else
    stat -f '%Lp' "$1"
  fi
}

file_owner() {
  if stat --version >/dev/null 2>&1; then
    stat -c '%U' "$1"
  else
    stat -f '%Su' "$1"
  fi
}

# Paths root touches directly (the two homes, owner secret dirs) must be real
# directories, not symlinks, owned as expected. Anything inside the agent's
# home is written by a command running as the agent user, so a planted
# symlink there can only redirect the agent's own write.
require_real_dir() {
  local dir="$1" owner="$2" actual
  [ ! -L "$dir" ] || fail PATH_IS_SYMLINK "$dir must not be a symlink"
  [ -d "$dir" ] || fail PATH_NOT_DIRECTORY "$dir must be a directory"
  actual="$(file_owner "$dir")"
  [ "$actual" = "$owner" ] || fail PATH_OWNER "$dir must be owned by $owner (found $actual)"
}

# Runs a command as the agent user with a minimal environment. From root
# (--apply) sudo needs no rule; from the owner (--check) it uses the
# NOPASSWD /usr/bin/env rule this script installs.
as_agent() {
  if [ "$(id -u)" -eq 0 ] || [ "$(id -un)" = "$owner_user" ]; then
    /usr/bin/sudo -n -u "$agent_user" -H -- /usr/bin/env -i HOME="$agent_home" USER="$agent_user" LOGNAME="$agent_user" PATH=/usr/bin:/bin "$@"
  else
    /usr/bin/sudo -n -u "$owner_user" -- /usr/bin/sudo -n -u "$agent_user" -H -- /usr/bin/env -i HOME="$agent_home" USER="$agent_user" LOGNAME="$agent_user" PATH=/usr/bin:/bin "$@"
  fi
}

if [ "$mode" = "apply" ]; then
  [ "$(id -u)" -eq 0 ] || fail ROOT_REQUIRED "--apply must be run with sudo as root"
  id -un "$owner_user" >/dev/null 2>&1 || fail OWNER_MISSING "owner user $owner_user does not exist"

  if ! id -un "$agent_user" >/dev/null 2>&1; then
    # Random, never-recorded password: no blank-password login. The agent is
    # only ever entered with sudo -u from the owner (and root).
    agent_password="$(/usr/bin/openssl rand -base64 32)"
    sysadminctl -addUser "$agent_user" -fullName "AI Shed Agent" -shell /bin/zsh -home "$agent_home" -password "$agent_password" >/dev/null 2>&1 \
      || fail AGENT_USER_CREATE_FAILED "could not create user $agent_user"
    unset agent_password
  fi

  # Ensure agent_user is never in admin or wheel
  dseditgroup -o edit -d "$agent_user" -t user admin >/dev/null 2>&1 || true
  dseditgroup -o edit -d "$agent_user" -t user wheel >/dev/null 2>&1 || true

  # /Users is root-owned, so the agent cannot swap its home for a symlink
  # between this check and the chown/chmod; -h never follows one anyway.
  [ ! -L "$agent_home" ] || fail PATH_IS_SYMLINK "$agent_home must not be a symlink"
  if [ ! -e "$agent_home" ]; then
    /bin/mkdir -m 700 "$agent_home"
  fi
  { [ -d "$agent_home" ] && [ ! -L "$agent_home" ]; } || fail PATH_NOT_DIRECTORY "$agent_home must be a directory"
  chown -h "$agent_user:staff" "$agent_home"
  chmod -h 700 "$agent_home"
  require_real_dir "$agent_home" "$agent_user"

  if [ -e "$owner_home" ] || [ -L "$owner_home" ]; then
    require_real_dir "$owner_home" "$owner_user"
    chmod -h 700 "$owner_home"
    for owner_dir in "${owner_secret_dirs[@]}"; do
      if [ -e "$owner_dir" ] || [ -L "$owner_dir" ]; then
        require_real_dir "$owner_dir" "$owner_user"
        chmod -h 700 "$owner_dir"
      fi
    done
  fi

  # ~/.config/ai-shed/permission-mode for the agent user, written as the agent
  # (temp file + atomic rename; mv replaces a symlink rather than following it).
  # shellcheck disable=SC2016
  as_agent /bin/sh -c '
    set -eu
    umask 077
    for d in "$HOME/.config" "$HOME/.config/ai-shed"; do
      if [ -L "$d" ]; then rm -f "$d"; fi
      [ -d "$d" ] || mkdir -m 700 "$d"
    done
    t="$(mktemp "$HOME/.config/ai-shed/.permission-mode.XXXXXX")"
    printf "approve-all\n" > "$t"
    chmod 600 "$t"
    mv -f "$t" "$HOME/.config/ai-shed/permission-mode"
  ' || fail AGENT_CONFIG_FAILED "could not write the agent permission-mode file as $agent_user"

  # Login keychain for keychain-backed vendor logins (muse, agy), created as
  # the agent. Its password is random hex in ~/.config/ai-shed/keychain-pass
  # (mode 600, temp + atomic rename); the shed's agent-user worker unlocks it
  # after a reboot. An existing keychain is reused, never recreated.
  # shellcheck disable=SC2016
  as_agent /bin/sh -c '
    set -eu
    umask 077
    kc="$HOME/Library/Keychains/login.keychain-db"
    pf="$HOME/.config/ai-shed/keychain-pass"
    for d in "$HOME/Library" "$HOME/Library/Keychains"; do
      if [ -L "$d" ]; then rm -f "$d"; fi
      [ -d "$d" ] || mkdir -m 700 "$d"
    done
    if [ -L "$pf" ]; then rm -f "$pf"; fi
    if [ -L "$kc" ]; then rm -f "$kc"; fi
    if [ ! -f "$pf" ]; then
      if [ -f "$kc" ]; then
        echo "login keychain exists without $pf" >&2
        exit 4
      fi
      t="$(mktemp "$HOME/.config/ai-shed/.keychain-pass.XXXXXX")"
      /usr/bin/openssl rand -hex 32 > "$t"
      chmod 600 "$t"
      mv -f "$t" "$pf"
    fi
    pass="$(cat "$pf")"
    if [ ! -f "$kc" ]; then
      /usr/bin/security create-keychain -p "$pass" "$kc"
    fi
    /usr/bin/security unlock-keychain -p "$pass" "$kc"
    /usr/bin/security set-keychain-settings "$kc"
    /usr/bin/security default-keychain -d user -s "$kc"
    /usr/bin/security list-keychains -d user -s "$kc"
  ' >/dev/null || fail AGENT_KEYCHAIN_FAILED "could not create or unlock the agent login keychain as $agent_user (an existing keychain needs its password in ~/.config/ai-shed/keychain-pass)"

  # Validated sudoers drop-in: owner_user may run only env and id as
  # agent_user without a password. No Defaults entry: the owner's other sudo
  # rights are unchanged. The temp file sits in root-owned /etc/sudoers.d with
  # a leading dot (ignored by includedir) and is renamed into place.
  { [ -d /etc/sudoers.d ] && [ ! -L /etc/sudoers.d ]; } || fail SUDOERS_DIR "/etc/sudoers.d must be a real directory"
  tmp_sudoers="$(mktemp /etc/sudoers.d/.ai-shed-agent.XXXXXX)"
  trap 'rm -f "$tmp_sudoers"' EXIT
  printf '%s\n' \
    "# Managed by ai-shed scripts/setup-agent-user.sh (golive-011)" \
    "${owner_user} ALL=(${agent_user}) NOPASSWD: /usr/bin/env, /usr/bin/id" > "$tmp_sudoers"
  chmod 440 "$tmp_sudoers"
  chown root:wheel "$tmp_sudoers"
  /usr/sbin/visudo -cf "$tmp_sudoers" >/dev/null
  mv -f "$tmp_sudoers" "$sudoers_file"
  trap - EXIT
fi

# Verification checks (run in both --check and --apply)
id -un "$agent_user" >/dev/null 2>&1 || fail AGENT_USER_MISSING "user $agent_user does not exist"
groups_list=" $(id -Gn "$agent_user") "
case "$groups_list" in
  *" admin "* | *" wheel "*)
    fail AGENT_USER_PRIVILEGED "user $agent_user must not be in admin or wheel groups" ;;
esac

[ ! -L "$agent_home" ] || fail PATH_IS_SYMLINK "$agent_home must not be a symlink"
[ -d "$agent_home" ] || fail AGENT_HOME_MISSING "agent home $agent_home does not exist"
agent_home_mode="$(file_mode "$agent_home")"
[ "$agent_home_mode" = "700" ] || fail AGENT_HOME_MODE "agent home $agent_home has mode $agent_home_mode; expected 700"

if [ -d "$owner_home" ]; then
  owner_home_mode="$(file_mode "$owner_home")"
  [ "$owner_home_mode" = "700" ] || fail OWNER_HOME_MODE "owner home $owner_home has mode $owner_home_mode; expected 700"
fi

if [ "$(id -un)" = "$owner_user" ]; then
  sudo_id="$(/usr/bin/sudo -n -u "$agent_user" -H -- /usr/bin/id -un 2>/dev/null || true)"
else
  sudo_id="$(/usr/bin/sudo -n -u "$owner_user" -- /usr/bin/sudo -n -u "$agent_user" -H -- /usr/bin/id -un 2>/dev/null || true)"
fi
[ "$sudo_id" = "$agent_user" ] || fail SUDO_CHECK_FAILED "non-interactive sudo from $owner_user to $agent_user failed"

# Checked as the agent (the owner cannot see inside the agent's 700 home): the
# agent holds no GitHub/SSH credentials.
# shellcheck disable=SC2016
as_agent /bin/sh -c '
  for p in "$HOME/.ssh" "$HOME/.config/gh" "$HOME/.git-credentials"; do
    if [ -e "$p" ] || [ -L "$p" ]; then exit 3; fi
  done
' || fail FORBIDDEN_CREDENTIAL_PRESENT "agent user must not have ~/.ssh, ~/.config/gh or ~/.git-credentials"

# Negative probes as the agent: it can neither list the owner's home nor read
# into the owner's credential directories. Only exit codes are used.
if as_agent /bin/ls "$owner_home" >/dev/null 2>&1; then
  fail OWNER_HOME_READABLE "agent user can list $owner_home"
fi
for owner_dir in "${owner_secret_dirs[@]}"; do
  if as_agent /bin/ls "$owner_dir" >/dev/null 2>&1; then
    fail OWNER_SECRET_READABLE "agent user can list $owner_dir"
  fi
done

# The agent has a default login keychain (keychain-backed vendor logins).
agent_default_keychain="$(as_agent /usr/bin/security default-keychain -d user 2>/dev/null || true)"
case "$agent_default_keychain" in
  *"$agent_home/Library/Keychains/login.keychain"*) ;;
  *) fail AGENT_KEYCHAIN_MISSING "agent user $agent_user has no default login keychain" ;;
esac

printf '{"ok":true,"mode":"%s","ownerUser":"%s","agentUser":"%s","agentHome":"%s","agentHomeMode":"%s","sudoVerified":true,"noGitOrSshCredentials":true,"ownerHomeUnlistableByAgent":true,"agentDefaultKeychain":true}\n' \
  "$mode" "$(json "$owner_user")" "$(json "$agent_user")" "$(json "$agent_home")" "$agent_home_mode"

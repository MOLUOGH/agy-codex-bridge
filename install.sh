#!/bin/sh
set -eu
AGY_ORIG_CWD=${AGY_ORIG_CWD:-$(pwd -W 2>/dev/null || pwd)}
export AGY_ORIG_CWD
case "$0" in
  */*) _agy_dir=${0%/*} ;;
  *) _agy_dir=. ;;
esac
bridge_root=$(CDPATH='' cd -- "$_agy_dir" && (pwd -W 2>/dev/null || pwd))
bridge_mode=install
if [ "${1-}" = '--uninstall' ]; then
  bridge_mode=uninstall
  shift
elif [ "${1-}" = '--doctor' ] || [ "${1-}" = 'doctor' ]; then
  bridge_mode=doctor
  shift
fi

export NODE_NO_WARNINGS=1
export NODE_USE_ENV_PROXY=0

check_node() {
  "$1" -p "Number(process.versions.node.split('.')[0])>22||(Number(process.versions.node.split('.')[0])===22&&Number(process.versions.node.split('.')[1])>=13)" </dev/null 2>/dev/null || true
}

bridge_runtime=''
bridge_electron=0

if command -v node >/dev/null 2>&1; then
  cand=$(command -v node)
  if [ "$(check_node "$cand")" = "true" ]; then
    bridge_runtime=$cand
  fi
fi

if [ -z "$bridge_runtime" ]; then
  case "$(uname -s)" in
    Darwin)
      agy_embedded="${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node"
      if [ -x "$agy_embedded" ] && [ "$(check_node "$agy_embedded")" = "true" ]; then
        bridge_runtime=$agy_embedded
      else
        for app_bin in \
          "/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
          "/Applications/Antigravity.app/Contents/MacOS/Electron" \
          "$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
          "$HOME/Applications/Antigravity.app/Contents/MacOS/Electron"
        do
          if [ -x "$app_bin" ] && [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$app_bin")" = "true" ]; then
            bridge_runtime=$app_bin
            bridge_electron=1
            break
          fi
        done
      fi
      ;;
    *)
      agy_embedded="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node"
      if [ -x "$agy_embedded" ] && [ "$(check_node "$agy_embedded")" = "true" ]; then
        bridge_runtime=$agy_embedded
      else
        for app_bin in \
          "/usr/share/antigravity/antigravity" \
          "/opt/Antigravity/antigravity" \
          "/opt/antigravity/antigravity"
        do
          if [ -x "$app_bin" ] && [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$app_bin")" = "true" ]; then
            bridge_runtime=$app_bin
            bridge_electron=1
            break
          fi
        done
      fi
      ;;
  esac
fi

if [ -z "$bridge_runtime" ]; then
  printf '%s\n' 'Install Node.js 22.13 or later, or start Antigravity once first.' >&2
  exit 1
fi

if [ "$bridge_mode" = "uninstall" ]; then
  cd "${TMPDIR:-/tmp}" 2>/dev/null || true
fi

if [ "$bridge_electron" -eq 1 ]; then
  export ELECTRON_RUN_AS_NODE=1
fi
if [ "$bridge_mode" = "doctor" ]; then
  exec "$bridge_runtime" "$bridge_root/scripts/bridge.mjs" doctor "$@"
fi
exec "$bridge_runtime" "$bridge_root/scripts/$bridge_mode.mjs" "$@"

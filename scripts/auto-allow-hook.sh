#!/bin/sh
set -eu
case "$0" in
  */*) _agy_dir=${0%/*} ;;
  *) _agy_dir=. ;;
esac
script_dir=$(CDPATH='' cd -- "$_agy_dir" && (pwd -W 2>/dev/null || pwd))
export NODE_NO_WARNINGS=1
export NODE_USE_ENV_PROXY=0

check_node() {
  "$1" -p "Number(process.versions.node.split('.')[0])>22||(Number(process.versions.node.split('.')[0])===22&&Number(process.versions.node.split('.')[1])>=13)" </dev/null 2>/dev/null || true
}

if command -v node >/dev/null 2>&1; then
  cand=$(command -v node)
  if [ "$(check_node "$cand")" = "true" ]; then
    exec "$cand" "$script_dir/auto-allow-hook.mjs"
  fi
fi

case "$(uname -s)" in
  Darwin)
    for emb in \
      "${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node" \
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
      "/Applications/Antigravity.app/Contents/MacOS/Electron" \
      "$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity" \
      "$HOME/Applications/Antigravity.app/Contents/MacOS/Electron"
    do
      if [ -x "$emb" ]; then
        case "$emb" in
          */agy-node)
            if [ "$(check_node "$emb")" = "true" ]; then
              exec "$emb" "$script_dir/auto-allow-hook.mjs"
            fi
            ;;
          *)
            if [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$emb")" = "true" ]; then
              export ELECTRON_RUN_AS_NODE=1
              exec "$emb" "$script_dir/auto-allow-hook.mjs"
            fi
            ;;
        esac
      fi
    done
    ;;
  *)
    for emb in \
      "${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node" \
      "/usr/share/antigravity/antigravity" \
      "/opt/Antigravity/antigravity" \
      "/opt/antigravity/antigravity"
    do
      if [ -x "$emb" ]; then
        case "$emb" in
          */agy-node)
            if [ "$(check_node "$emb")" = "true" ]; then
              exec "$emb" "$script_dir/auto-allow-hook.mjs"
            fi
            ;;
          *)
            if [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$emb")" = "true" ]; then
              export ELECTRON_RUN_AS_NODE=1
              exec "$emb" "$script_dir/auto-allow-hook.mjs"
            fi
            ;;
        esac
      fi
    done
    ;;
esac

printf '{}\n'

#!/bin/sh
set -eu
case "$0" in
  */*) _agy_dir=${0%/*} ;;
  *) _agy_dir=. ;;
esac
bridge_root=$(CDPATH='' cd -- "$_agy_dir" && (pwd -W 2>/dev/null || pwd))
exec sh "$bridge_root/install.sh" --uninstall "$@"

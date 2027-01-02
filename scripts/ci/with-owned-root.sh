#!/usr/bin/env bash
# Run a command where every folder above the workspace belongs to root or to us.
#
#   bash scripts/ci/with-owned-root.sh <command> [args...]
#
# The self-hosted runner works in a user namespace that knows only its own user,
# so "/" and "/srv" show up as owned by "nobody". The Runner refuses to use agent
# files below a folder that someone else owns, and it is right to, so its tests
# can't pass there. It also lets the group write to all it checks out, which
# the Runner refuses too. This gives the command a root folder of its own instead, with
# the real folders mounted in it. Nothing is loosened: the checks run unchanged.
# Where the folders are fine already, the command simply runs.
set -euo pipefail

[ $# -gt 0 ] || { echo "Usage: with-owned-root.sh <command> [args...]" >&2; exit 2; }

mine() { local owner; owner="$(stat -c %u "$1")"; [ "$owner" = 0 ] || [ "$owner" = "$(id -u)" ]; }
closed() { [ -z "$(find "$1" -maxdepth 0 -perm /022)" ]; }

if [ "${1:-}" = --inside ]; then
  new="$2"; shift 2
  here="$PWD"
  before="$(umask)"
  umask 022
  # The workspace is a checkout of our own: there the mode itself is corrected.
  find "$here" -xdev \( -name node_modules -o -name .git \) -prune -o \( -type d -o -type f \) -perm /022 -exec chmod go-w {} +
  # The folders on the way that the Runner would refuse.
  refused=()
  for path in "$here" "${TMPDIR:-/tmp}"; do
    while [ "$path" != / ]; do
      if [ "$path" != "$here" ] && { ! mine "$path" || ! closed "$path"; }; then refused+=("$path"); fi
      path="$(dirname "$path")"
    done
  done
  # Those are made anew, with every folder above them, and what is in them is
  # mounted one by one. All other folders are mounted whole.
  fill() {
    local entry target path deeper
    for entry in "${1%/}"/* "${1%/}"/.[!.]*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      target="$new$entry"
      if [ -L "$entry" ]; then cp -P "$entry" "$target"; continue; fi
      if [ ! -d "$entry" ]; then : > "$target"; mount --bind "$entry" "$target"; continue; fi
      mkdir "$target"
      deeper=
      for path in "${refused[@]}"; do case "$path/" in "$entry"/*) deeper=1 ;; esac; done
      if [ -n "$deeper" ]; then fill "$entry"; else mount --rbind "$entry" "$target"; fi
    done
  }
  mount -t tmpfs -o mode=0755 owned-root "$new"
  fill /
  # ssh refuses to start when someone else owns the files that its settings include.
  if [ -d /etc/ssh/ssh_config.d ] && ! mine /etc/ssh/ssh_config.d; then
    mount -t tmpfs -o mode=0755 owned-ssh "$new/etc/ssh/ssh_config.d"
    cp -L /etc/ssh/ssh_config.d/* "$new/etc/ssh/ssh_config.d/" 2>/dev/null || true
  fi
  mkdir "$new/.old-root"
  # pivot_root, not chroot: a process in a chroot can't make a namespace itself.
  pivot_root "$new" "$new/.old-root"
  cd "$here"
  umount -l /.old-root
  rmdir /.old-root
  umask "$before"
  # Without this the command could read and write files it has no permission for.
  exec setpriv --ambient-caps=-all --inh-caps=-all -- "$@"
fi

if mine / && mine "$(dirname "$PWD")" && mine "${TMPDIR:-/tmp}"; then exec "$@"; fi

new="$(mktemp -d)"
if ! unshare --user --map-current-user --keep-caps --mount true 2>/dev/null; then
  echo "[owned-root] This machine allows no namespace here, so the command runs as it is." >&2
  rmdir "$new"
  exec "$@"
fi
echo "[owned-root] / belongs to user $(stat -c %u /) here. Running with a root folder of our own." >&2
status=0
unshare --user --map-current-user --keep-caps --mount bash "$0" --inside "$new" "$@" || status=$?
rmdir "$new"
exit "$status"

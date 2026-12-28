#!/bin/bash
# Can an ordinary user mount a LayerFS workspace here? Prints each step, its exit code and whether it used root.
L="$1"; export LAYERFS_ROOT="$2" LAYERFS_CALLER=user_bench; mkdir -p -m 700 "$LAYERFS_ROOT"
src=$(mktemp -d); echo "# hello" > "$src/README.md"
step() { echo "\$ $*"; "$@"; local rc=$?; echo "-> exit $rc (uid $(id -u))"; return $rc; }
step "$L" --version
step "$L" home init --json
step "$L" home get --with platforms --detail --json
step "$L" store create probe --json
step "$L" project init probe/p "$src" --json
step "$L" branch fork probe/p a main --json
out=$("$L" workspace mount probe/p a --host --json); rc=$?; echo "workspace mount --host -> exit $rc (uid $(id -u)) $out"
[ $rc = 0 ] || { echo "NON-ROOT MOUNT: FAILED"; exit 1; }
p=$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["path"])' "$out")
grep -F "$p" /proc/mounts
step cat "$p/README.md" && echo "written through the mount" > "$p/new.txt" && step "$L" workspace status host:a --json
step "$L" workspace commit host:a -m probe --json
step "$L" workspace unmount host:a --json
step "$L" file read probe/p a /new.txt --json || exit 1
step ps -o user,pid,args -C layerfs-daemon
echo "NON-ROOT MOUNT: WORKS"
echo "--- For comparison: a Sandbox as an ordinary user (documented as needing root)"
step "$L" sandbox create sb --json
exit 0

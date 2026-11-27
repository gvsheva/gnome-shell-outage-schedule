#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Headless test of the extension in a real GNOME Shell (tests/test-shell.js)
# against a local stand-in for the partner API, with a throwaway HOME so that
# neither dconf nor ~/.cache of the user is touched. Results (log,
# screenshots) go to $OUT (default /tmp/outage-schedule-tests).
# Exits non-zero when a check fails, the shell crashes or the run times out.
set -u
here=$(dirname "$(readlink -f "$0")"); ext=$(dirname "$here")
uuid=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['uuid'])" "$ext/metadata.json")
OUT=${OUT:-/tmp/outage-schedule-tests}; mkdir -p "$OUT"
bg=$(ls /usr/share/backgrounds/*.png /usr/share/backgrounds/*.jpg 2>/dev/null | head -1)
make -s -C "$ext" pack OUTDIR="$OUT" || exit 1
zip="$OUT/$uuid.shell-extension.zip"
home="$OUT/home"; rm -rf "$home"; mkdir -p "$home/.config/glib-2.0/settings"
# A short path: the Wayland socket path must fit in 108 bytes.
run=$(mktemp -d /tmp/osXXXXXX); trap 'rm -rf "$run"' EXIT
# Never the real API: until the test starts its stand-in, the extension
# talks to a closed port. The keyfile backend and the private runtime dir
# keep the session away from the user's dconf and keyring daemon.
cat > "$home/.config/glib-2.0/settings/keyfile" <<KEYS
[org/gnome/shell/extensions/outage-schedule]
api-base-url='http://127.0.0.1:9'
KEYS
LC_ALL=C.UTF-8 LANGUAGE= SHELL_BACKGROUND_IMAGE="$bg" HOME="$home" GSETTINGS_BACKEND=keyfile XDG_RUNTIME_DIR="$run" \
    XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" XDG_DATA_HOME="$home/.local/share" \
    OUTAGE_TEST_OUT="$OUT" \
    timeout 180 dbus-run-session -- gnome-shell-test-tool --headless --disable-animations \
        --extra-filter org.gnome.Shell.Extensions --extension "$zip" "$here/test-shell.js" > "$OUT/shell.log" 2>&1
rc=$?
grep -E 'FAIL|RESULT|CRASH|JS ERROR|outage-schedule' "$OUT/shell.log" | sed 's/^GNOME Shell-Message: [0-9:.]* //'
echo "PASS: $(grep -c 'PASS:' "$OUT/shell.log")"
# The verdict is in the log: the shell's own exit status is not reliable
# after Meta.exit(), only a timeout (124) is.
if [ $rc -eq 124 ] || ! grep -q 'RESULT: ALL PASSED' "$OUT/shell.log"; then
    echo "headless test failed (exit status $rc); see $OUT/shell.log" >&2
    exit 1
fi
exit 0

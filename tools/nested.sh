#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Runs GNOME Shell in a window (the devkit, package mutter-dev-bin) with only
# this extension enabled, to look at it without logging out. The nested shell
# gets its own GSettings keyfile (your dconf is not touched; the region and
# queue are copied from it) and its own D-Bus, from which the keyring is not
# reachable: the credentials are read here and passed in the environment.
set -eu
here=$(dirname "$(readlink -f "$0")"); ext=$(dirname "$here")
uuid=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['uuid'])" "$ext/metadata.json")
schema=org.gnome.shell.extensions.outage-schedule
[ -x /usr/libexec/mutter-devkit ] || { echo "install mutter-dev-bin first: sudo apt install mutter-dev-bin" >&2; exit 1; }
make -s -C "$ext"
link="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"
[ -e "$link" ] || ln -s "$ext" "$link"

{ read -r id; read -r secret; } < <(gjs -m "$here/print-credentials.js")
get() { gsettings --schemadir "$ext/schemas" get $schema "$1"; }
conf=$(mktemp -d /tmp/osnXXXXXX); trap 'rm -rf "$conf"' EXIT
mkdir -p "$conf/glib-2.0/settings"
cat > "$conf/glib-2.0/settings/keyfile" <<KEYS
[org/gnome/shell]
enabled-extensions=['$uuid']
welcome-dialog-last-shown-version='999'

[org/gnome/shell/extensions/outage-schedule]
region=$(get region)
queue=$(get queue)
KEYS
OUTAGE_SCHEDULE_CLIENT_ID="$id" OUTAGE_SCHEDULE_CLIENT_SECRET="$secret" \
    GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME="$conf" \
    MUTTER_DEBUG_DUMMY_MODE_SPECS=${MUTTER_DEBUG_DUMMY_MODE_SPECS:-1280x800} \
    dbus-run-session -- gnome-shell --devkit --wayland --no-x11 2>&1 | grep --line-buffered -E 'outage-schedule|JS ERROR|Extension'

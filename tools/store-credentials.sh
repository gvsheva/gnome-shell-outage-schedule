#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Puts the partner API client_id and client_secret into the login keyring,
# where the extension looks for them — the same thing the preferences do, for
# when the extension is not loaded yet. The secret is read without echo and
# passed on stdin, so it ends up neither in the shell history nor in argv.
set -eu
here=$(dirname "$(readlink -f "$0")")
read -rp 'client_id: ' id
read -rsp 'client_secret: ' secret; echo
printf '%s\n%s\n' "$id" "$secret" | gjs -m "$here/store-credentials.js"

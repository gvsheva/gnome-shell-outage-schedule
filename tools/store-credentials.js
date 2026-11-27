// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Reads client_id and client_secret (one per line) from stdin and stores
// them in the keyring. Use tools/store-credentials.sh rather than this.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {storeCredential} from '../lib/secrets.js';

const input = new Gio.DataInputStream({base_stream: new Gio.UnixInputStream({fd: 0, close_fd: false})});
const [id] = input.read_line_utf8(null);
const [secret] = input.read_line_utf8(null);
if (!id?.trim() || !secret?.trim()) {
    printerr('both client_id and client_secret are needed');
    System.exit(1);
}

const loop = new GLib.MainLoop(null, false);
let status = 0;
Promise.all([storeCredential('clientId', id.trim()), storeCredential('clientSecret', secret.trim())])
    .then(() => print('stored in the keyring'))
    .catch(e => {
        printerr(`could not store: ${e.message}`);
        status = 1;
    })
    .finally(() => loop.quit());
loop.run();
System.exit(status);

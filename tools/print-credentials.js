// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Prints client_id and client_secret from the keyring, one per line, for
// tools/nested.sh to pass on. Do not run it where the output is logged.
import GLib from 'gi://GLib';
import System from 'system';

import {loadCredentials} from '../lib/secrets.js';

const loop = new GLib.MainLoop(null, false);
let status = 0;
loadCredentials().then(({clientId, clientSecret}) => {
    if (!clientId || !clientSecret)
        throw new Error('no credentials in the keyring');
    print(clientId);
    print(clientSecret);
}).catch(e => {
    printerr(e.message);
    status = 1;
}).finally(() => loop.quit());
loop.run();
System.exit(status);

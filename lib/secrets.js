// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// client_id and client_secret live in the login keyring (libsecret), not in
// GSettings, which anyone with the session can read in plain text. The
// schema name is not matched, so items stored with
//   secret-tool store --label='Outage schedule' service outage-schedule key client-secret
// are found as well. `hooks` let the tests bypass the keyring.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Secret from 'gi://Secret';

Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');
Gio._promisify(Secret, 'password_store', 'password_store_finish');
Gio._promisify(Secret, 'password_clear', 'password_clear_finish');

const SCHEMA = new Secret.Schema('org.gnome.shell.extensions.outage-schedule', Secret.SchemaFlags.DONT_MATCH_NAME, {
    service: Secret.SchemaAttributeType.STRING,
    key: Secret.SchemaAttributeType.STRING,
});
const SERVICE = 'outage-schedule';
const KEYS = {clientId: 'client-id', clientSecret: 'client-secret'};
const LABELS = {clientId: 'Outage schedule: client ID', clientSecret: 'Outage schedule: client secret'};

async function lookup(name) {
    return await Secret.password_lookup(SCHEMA, {service: SERVICE, key: KEYS[name]}, null) ?? '';
}

export const hooks = {
    async lookup() {
        // A nested development shell (tools/nested.sh) runs on its own D-Bus
        // and cannot reach the keyring, so it gets the credentials this way.
        const env = {clientId: GLib.getenv('OUTAGE_SCHEDULE_CLIENT_ID'), clientSecret: GLib.getenv('OUTAGE_SCHEDULE_CLIENT_SECRET')};
        if (env.clientId && env.clientSecret)
            return env;
        const [clientId, clientSecret] = await Promise.all([lookup('clientId'), lookup('clientSecret')]);
        return {clientId, clientSecret};
    },
    async store(name, value) {
        const attributes = {service: SERVICE, key: KEYS[name]};
        if (!value)
            await Secret.password_clear(SCHEMA, attributes, null);
        else
            await Secret.password_store(SCHEMA, attributes, Secret.COLLECTION_DEFAULT, LABELS[name], value, null);
    },
};

// A locked keyring may show an unlock prompt and keep the lookup waiting,
// a broken one may never answer: callers get an error after a while, but the
// lookup itself is not repeated while it is still pending (that would stack
// up prompts).
const LOOKUP_TIMEOUT_SEC = 20;
let pending = null;
let pendingLookup = null;

export function loadCredentials() {
    if (!pending || pendingLookup !== hooks.lookup) {
        pendingLookup = hooks.lookup;
        const p = pending = hooks.lookup().finally(() => {
            if (pending === p)
                pending = null;
        });
    }
    let timeoutId = 0;
    const timeout = new Promise((_resolve, reject) => {
        timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, LOOKUP_TIMEOUT_SEC, () => {
            timeoutId = 0;
            reject(new Error('the keyring did not answer'));
            return GLib.SOURCE_REMOVE;
        });
    });
    return Promise.race([pending, timeout]).finally(() => {
        if (timeoutId)
            GLib.source_remove(timeoutId);
    });
}

// Stores one value ('clientId' or 'clientSecret'); an empty value removes it.
export function storeCredential(name, value) {
    return hooks.store(name, value);
}

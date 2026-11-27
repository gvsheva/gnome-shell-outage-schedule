// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Offscreen test of prefs.js: loads it through the real ExtensionPrefsDialog
// of the org.gnome.Shell.Extensions service (like the Extensions app does)
// and exercises every row. Run it with tests/run-prefs.sh, which provides a
// Broadway display and an isolated GSettings keyfile; the API is a local
// stand-in and the keyring is replaced through lib/secrets.js hooks.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';

Gio.resources_register(Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource'));
// What the service's main() does with pkg.initFormat().
String.prototype.format = imports.format.format;
Gtk.init();
Adw.init();

const {extensionManager} = await import('resource:///org/gnome/Shell/Extensions/js/extensionsService.js');
const {ExtensionPrefsDialog} = await import('resource:///org/gnome/Shell/Extensions/js/extensionPrefsDialog.js');

// Must be .../gnome-shell/extensions/<uuid>: that is how gettext finds the extension.
const extPath = GLib.getenv('OUTAGE_EXT_PATH');
const meta = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(`${extPath}/metadata.json`)[1]));
const v = (type, value) => new GLib.Variant(type, value);
const extension = extensionManager.createExtensionObject({
    uuid: v('s', meta.uuid),
    name: v('s', meta.name),
    description: v('s', meta.description),
    'settings-schema': v('s', meta['settings-schema']),
    'gettext-domain': v('s', meta['gettext-domain']),
    'shell-version': v('av', meta['shell-version'].map(s => v('s', s))),
    type: v('d', 2),
    state: v('d', 1),
    enabled: v('b', true),
    path: v('s', extPath),
    hasPrefs: v('b', true),
    hasUpdate: v('b', false),
    canChange: v('b', true),
    error: v('s', ''),
});

let failures = 0;
function check(cond, msg) {
    print(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
    if (!cond)
        failures++;
}

function* walk(widget) {
    yield widget;
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
        yield* walk(child);
}


const settle = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

async function waitFor(cond, timeoutMs = 5000) {
    for (let t = 0; t < timeoutMs && !cond(); t += 50)
        // eslint-disable-next-line no-await-in-loop -- polling
        await settle(50);
    return cond();
}

// The API stand-in: khmelnytskyi has three queues, other regions are 404.
const server = new Soup.Server();
server.add_handler('/oauth2/token', (_server, msg) => {
    msg.set_status(200, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY,
        new TextEncoder().encode(JSON.stringify({access_token: 't', expires_in: 600})));
});
server.add_handler('/v1/schedules', (_server, msg, path) => {
    const ok = path === '/v1/schedules/khmelnytskyi';
    if (path === '/v1/schedules/vinnytsia') {
        msg.set_status(403, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode('{"error":"insufficient_scope"}'));
        return;
    }
    msg.set_status(ok ? 200 : 404, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify(ok ? {
        todayDate: '2026-11-27', tomorrowDate: '2026-11-28', published: {today: true, tomorrow: false},
        schedules: {'3.2': {today: []}, '1.1': {today: []}, '3.1': {today: []}},
    } : {error: 'unknown region'})));
});
server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const port = server.get_uris()[0].get_port();

const schemaSource = Gio.SettingsSchemaSource.new_from_directory(`${extPath}/schemas`, Gio.SettingsSchemaSource.get_default(), false);
const settings = new Gio.Settings({settings_schema: schemaSource.lookup(meta['settings-schema'], true)});
settings.set_string('api-base-url', `http://127.0.0.1:${port}`);

// No keyring here: the module instance prefs.js imports is patched.
const secrets = await import(`file://${extPath}/lib/secrets.js`);
const stored = [];
secrets.hooks.lookup = () => Promise.resolve({clientId: 'id-from-keyring', clientSecret: 'secret-from-keyring'});
secrets.hooks.store = (name, value) => {
    stored.push([name, value]);
    return Promise.resolve();
};

const dialog = new ExtensionPrefsDialog(extension);
dialog.present();
const loaded = await new Promise(resolve => {
    dialog.connect('loaded', () => resolve(true));
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10000, () => {
        resolve(false);
        return GLib.SOURCE_REMOVE;
    });
});
check(loaded, 'dialog reported loaded');
check(dialog.title === meta.name, `dialog title (no error page): ${dialog.title}`);

const rows = () => [...walk(dialog)].filter(w => w instanceof Adw.PreferencesRow);
const row = title => rows().find(r => r.title === title);
const status = row('Connection');
await waitFor(() => status.subtitle.startsWith('OK'));
for (const r of rows())
    print(`  ${r.constructor.name}: ${r.title} | ${r.subtitle ?? ''}`);

check(status.subtitle === 'OK: 3 queues, schedule published for: today', `status: ${status.subtitle}`);
check(row('Client ID').text === 'id-from-keyring', 'client ID read from the keyring');
check(row('Client secret').text === 'secret-from-keyring', 'client secret read from the keyring');

const region = row('Region');
check(region.model.get_string(region.selected) === 'Хмельницький', 'default region selected');
const queue = row('Queue');
const queueItems = () => [...Array(queue.model.get_n_items()).keys()].map(i => queue.model.get_string(i));
check(JSON.stringify(queueItems()) === '["—","1.1","3.1","3.2"]', `queues from the API, sorted, "—" first: ${queueItems()}`);
queue.selected = 2;
check(settings.get_string('queue') === '3.1', 'choosing a queue writes it');
check(JSON.stringify(queueItems()) === '["—","1.1","3.1","3.2"]', 'list unchanged by the choice');

function khmelnytskyiIndex() {
    for (let i = 0; i < region.model.get_n_items(); i++) {
        if (region.model.get_string(i) === 'Хмельницький')
            return i;
    }
    return -1;
}

// another region: 404 from the stand-in, the stored queue stays selectable
region.selected = 0;   // Київ
check(settings.get_string('region') === 'kyiv', `region written: ${settings.get_string('region')}`);
await waitFor(() => status.subtitle.startsWith('HTTP'));
check(status.subtitle.startsWith('HTTP 404'), `error shown: ${status.subtitle}`);
check(queueItems().includes('3.1') && queue.model.get_string(queue.selected) === '3.1', 'stored queue still selected');
region.selected = 3;   // Вінниця: the key has no access
await waitFor(() => status.subtitle.includes('no access'));
check(status.subtitle === 'this API key has no access to this region', `403 insufficient_scope explained: ${status.subtitle}`);
region.selected = khmelnytskyiIndex();
await waitFor(() => status.subtitle.startsWith('OK'));
check(status.subtitle.startsWith('OK'), 'back to khmelnytskyi → OK');

// credentials: apply stores and bumps the revision
const rev = settings.get_int('credentials-revision');
const secretRow = row('Client secret');
secretRow.text = ' new-secret ';
secretRow.emit('apply');
await waitFor(() => settings.get_int('credentials-revision') === rev + 1);
check(JSON.stringify(stored) === '[["clientSecret","new-secret"]]', `stored trimmed: ${JSON.stringify(stored)}`);
check(settings.get_int('credentials-revision') === rev + 1, 'revision bumped');

// bound rows
const interval = row('Update every, minutes');
interval.value = 30;
check(settings.get_int('refresh-interval-minutes') === 30, 'interval written');
const label = row('Text next to the icon');
label.selected = 1;
check(settings.get_string('panel-label') === 'remaining', 'panel label written');
settings.set_string('panel-label', 'none');
check(label.selected === 2, 'panel label row follows an external change');
row('When an outage is over').active = true;
check(settings.get_boolean('notify-power-back'), 'power-back switch bound');

dialog.close();
server.disconnect();
print(failures ? `RESULT: ${failures} FAILED` : 'RESULT: ALL PASSED');
System.exit(failures ? 1 : 0);

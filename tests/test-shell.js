// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Automation script for gnome-shell-test-tool --headless: runs the extension
// against a local stand-in for the partner API (OAuth token + schedules)
// whose schedule is built around the current time. Run it with tests/run.sh.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Soup from 'gi://Soup';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

const UUID = 'outage-schedule@gvsheva';
const OUT = GLib.getenv('OUTAGE_TEST_OUT');
const EXT_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID]);
const CACHE_FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'outage-schedule', 'schedule.json']);
const KYIV = GLib.TimeZone.new_identifier('Europe/Kyiv');
const failures = [];

function check(cond, msg) {
    console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
    if (!cond)
        failures.push(msg);
}

function openSettings() {
    const source = Gio.SettingsSchemaSource.new_from_directory(
        GLib.build_filenamev([EXT_DIR, 'schemas']), Gio.SettingsSchemaSource.get_default(), false);
    return new Gio.Settings({settings_schema: source.lookup('org.gnome.shell.extensions.outage-schedule', true)});
}

async function shot(name) {
    const file = Gio.File.new_for_path(GLib.build_filenamev([OUT, name]));
    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
}

async function waitFor(cond, timeoutMs = 10000, stepMs = 100) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > deadline)
            return false;
        // eslint-disable-next-line no-await-in-loop -- polling
        await Scripting.sleep(stepMs);
    }
    return true;
}

const indicator = () => Main.panel.statusArea[UUID];
const notifications = ind => ind._source?.notifications ?? [];
const daysTexts = ind => ind._daysSection._getMenuItems().map(i => i.label.text);
const daysStyles = ind => ind._daysSection._getMenuItems().map(i => i.label.get_style_class_name());
const idle = ind => waitFor(() => !ind._fetching, 10000);

// --- the API stand-in ---------------------------------------------------------

const api = {
    port: 0,
    server: null,
    tokenCalls: 0,
    scheduleCalls: 0,
    validToken: 'tok-1',
    nextToken: 'tok-1',
    failWith: 0,
    schedule: null,
};

const kyivNow = () => GLib.DateTime.new_now(KYIV);
const minuteFloor = dt => GLib.DateTime.new(KYIV, dt.get_year(), dt.get_month(), dt.get_day_of_month(),
    dt.get_hour(), dt.get_minute(), 0);
const hhmm = dt => dt.format('%H:%M');

// Puts [start, end) (Kyiv DateTimes) into the today/tomorrow lists of a
// queue, split at midnight; 24:00 for an end at midnight.
function addOutage(queue, today, start, end) {
    let s = start;
    while (s.compare(end) < 0) {
        const day = GLib.DateTime.new(KYIV, s.get_year(), s.get_month(), s.get_day_of_month(), 0, 0, 0);
        const next = day.add_days(1);
        const e = end.compare(next) < 0 ? end : next;
        const key = day.format('%Y-%m-%d') === today ? 'today' : 'tomorrow';
        queue[key].push([hhmm(s), e.compare(next) === 0 ? '24:00' : hhmm(e)]);
        s = e;
    }
}

// 3.1: off from a minute ago for 90 minutes; 3.2: off in 10 minutes for an
// hour; tomorrow not published.
function buildSchedule({tomorrowPublished = false} = {}) {
    const now = minuteFloor(kyivNow());
    const today = now.format('%Y-%m-%d');
    const q31 = {today: [], tomorrow: []};
    const q32 = {today: [], tomorrow: []};
    addOutage(q31, today, now.add_minutes(-1), now.add_minutes(89));
    addOutage(q32, today, now.add_minutes(10), now.add_minutes(70));
    if (tomorrowPublished)
        q32.tomorrow.push(['20:00', '22:00']);
    return {
        region: 'khmelnytskyi',
        todayDate: today,
        tomorrowDate: now.add_days(1).format('%Y-%m-%d'),
        fetchedAt: GLib.DateTime.new_now_utc().format_iso8601(),
        published: {today: true, tomorrow: tomorrowPublished || q31.tomorrow.length > 0 || q32.tomorrow.length > 0},
        schedules: {'3.1': q31, '3.2': q32, '1.1': {today: [], tomorrow: []}},
    };
}

function reply(msg, status, json) {
    msg.set_status(status, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY, new TextEncoder().encode(JSON.stringify(json)));
}

function startApi() {
    const server = new Soup.Server();
    server.add_handler('/oauth2/token', (_server, msg) => {
        api.tokenCalls++;
        const auth = msg.get_request_headers().get_one('Authorization');
        const body = new TextDecoder().decode(msg.get_request_body().flatten().get_data());
        const want = `Basic ${GLib.base64_encode(new TextEncoder().encode('test-id:test-secret'))}`;
        if (msg.get_method() !== 'POST' || auth !== want || Soup.form_decode(body).grant_type !== 'client_credentials') {
            reply(msg, 401, {error: 'invalid_client'});
            return;
        }
        api.validToken = api.nextToken;
        reply(msg, 200, {access_token: api.validToken, token_type: 'Bearer', expires_in: 600});
    });
    server.add_handler('/v1/schedules', (_server, msg, path) => {
        api.scheduleCalls++;
        if (msg.get_request_headers().get_one('Authorization') !== `Bearer ${api.validToken}`) {
            reply(msg, 401, {error: 'invalid_token'});
            return;
        }
        if (api.failWith) {
            reply(msg, api.failWith, {error: 'server_error', message: 'boom'});
            return;
        }
        if (path !== '/v1/schedules/khmelnytskyi') {
            reply(msg, 404, {error: 'unknown region'});
            return;
        }
        reply(msg, 200, api.schedule);
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    api.port = server.get_uris()[0].get_port();
    api.server = server;
}

// --- the tests ------------------------------------------------------------------

let testsDone = null;

export function init() {
    testsDone = new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (Main.layoutManager._startingUp)
                return GLib.SOURCE_CONTINUE;
            runTests().catch(e => {
                logError(e, 'TEST CRASHED');
                failures.push('crash');
            }).finally(() => {
                console.log(failures.length ? `RESULT: ${failures.length} FAILED` : 'RESULT: ALL PASSED');
                resolve();
                Meta.exit(failures.length ? Meta.ExitCode.ERROR : Meta.ExitCode.SUCCESS);
            });
            return GLib.SOURCE_REMOVE;
        });
    });
}

export async function run() {
    await testsDone;
}

async function runTests() {
    const settings = openSettings();
    await waitFor(() => indicator(), 10000);
    let ind = indicator();
    check(!!ind, 'indicator is in the panel');
    // The throwaway session's keyring is empty or does not answer (then the
    // lookup times out after 20 s); either way nothing is fetched.
    await waitFor(() => !ind._fetching && ind._error, 30000);
    const first = ind._statusItem.label.text;
    check(first.includes('client ID') || first.includes('keyring'), `no credentials → says so: "${first}"`);
    check(!ind._label.visible, 'no label without data');

    startApi();
    api.schedule = buildSchedule();
    const secrets = await import(`file://${EXT_DIR}/lib/secrets.js`);
    secrets.hooks.lookup = () => Promise.resolve({clientId: 'test-id', clientSecret: 'test-secret'});
    settings.set_string('api-base-url', `http://127.0.0.1:${api.port}`);
    await Scripting.sleep(200);
    await idle(ind);
    check(ind._statusItem.label.text.includes('Choose your queue'), `no queue → asks for it: "${ind._statusItem.label.text}"`);
    check(api.tokenCalls === 1 && api.scheduleCalls === 1, `one token + one schedule call (${api.tokenCalls}/${api.scheduleCalls})`);

    // 3.1: in an outage now
    settings.set_string('queue', '3.1');
    await waitFor(() => ind._label.visible);
    const end31 = api.schedule.schedules['3.1'];
    const endTime = (end31.tomorrow.at(-1) ?? end31.today.at(-1))[1];
    const endShown = endTime === '24:00' ? '00:00' : endTime;
    console.log(`3.1: label "${ind._label.text}", status "${ind._statusItem.label.text}"`);
    check(ind._icon.gicon.get_file().get_basename() === 'outage-power-off-symbolic.svg', 'off icon');
    check(ind._icon.has_style_class_name('outage-off'), 'off style');
    check(ind._label.text === `On at ${endShown}` || ind._label.text === `Off till ${endShown}+`, `label: ${ind._label.text}`);
    check(ind._statusItem.label.text.startsWith('Power is off'), 'status says the power is off');
    check(daysTexts(ind)[0].startsWith('Today, '), `days section starts with today: ${daysTexts(ind).join(' | ')}`);
    check(daysStyles(ind).some(s => s.includes('outage-current')), 'the current interval is highlighted');
    check(ind._titleItem.label.text === 'Хмельницький · queue 3.1', `title: ${ind._titleItem.label.text}`);
    check(api.scheduleCalls === 1, 'changing the queue does not fetch');

    // 3.2: power on, outage in 10 minutes → warning notification
    settings.set_string('queue', '3.2');
    await waitFor(() => ind._label.text.startsWith('Off at'));
    const start32 = api.schedule.schedules['3.2'].today[0]?.[0] ?? api.schedule.schedules['3.2'].tomorrow[0][0];
    console.log(`3.2: label "${ind._label.text}", status "${ind._statusItem.label.text}"`);
    check(ind._label.text === `Off at ${start32}`, `label: ${ind._label.text}`);
    check(ind._icon.gicon.get_file().get_basename() === 'outage-power-on-symbolic.svg', 'on icon');
    check(ind._icon.has_style_class_name('outage-soon'), 'soon style within warn-before-minutes');
    check(ind._statusItem.label.text.startsWith(`Next outage ${start32}`), `status: ${ind._statusItem.label.text}`);
    check(notifications(ind).some(n => n.title === `Power outage at ${start32}`), 'warning notification');
    const warned = notifications(ind).length;
    ind._render();
    check(notifications(ind).length === warned, 'the warning is not repeated');

    settings.set_string('panel-label', 'remaining');
    await waitFor(() => ind._label.text.startsWith('Off in'));
    check(/^Off in 0:(09|10)$/.test(ind._label.text), `remaining label: ${ind._label.text}`);
    settings.set_string('panel-label', 'none');
    await waitFor(() => !ind._label.visible);
    check(!ind._label.visible, 'label hidden in "none" mode');
    settings.set_string('panel-label', 'time');

    // tomorrow gets published → notification; the token is reused
    api.schedule = buildSchedule({tomorrowPublished: true});
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    check(notifications(ind).some(n => n.title === 'Schedule for tomorrow published' && n.body.includes('20:00–22:00')),
        `publish notification: ${notifications(ind).map(n => `${n.title}: ${n.body}`).join(' / ')}`);
    check(api.tokenCalls === 1, `token reused (${api.tokenCalls} token calls)`);
    check(daysTexts(ind).some(t => t.startsWith('Tomorrow, ')) && daysTexts(ind).includes('20:00–22:00'),
        `tomorrow in the menu: ${daysTexts(ind).join(' | ')}`);

    // a rotated token: 401 → one new token → success
    api.validToken = 'revoked';
    api.nextToken = 'tok-2';
    const before = api.tokenCalls;
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    check(api.tokenCalls === before + 1 && !ind._error, `401 → new token and retry (error: ${ind._error?.message})`);

    // server error: the old data stays, the error is shown
    api.failWith = 500;
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    check(ind._error?.status === 500, `HTTP 500 kept as error: ${ind._error?.message}`);
    check(ind._label.text.startsWith('Off at'), 'data still shown after a failed update');
    check(ind._updatedItem.label.text.startsWith('Update failed: HTTP 500'), `updated line: ${ind._updatedItem.label.text}`);
    check(ind._fetchId && api.failWith, 'a retry is scheduled');
    api.failWith = 0;
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    check(!ind._error && ind._updatedItem.label.text.startsWith('Updated at'), `recovered: ${ind._updatedItem.label.text}`);

    // a queue the region does not have
    settings.set_string('queue', '9.9');
    await waitFor(() => ind._statusItem.label.text.includes('9.9'));
    check(ind._statusItem.label.text.includes('Queues: 1.1, 3.1, 3.2') || ind._statusItem.label.text.includes('Queues: 3.1, 3.2, 1.1'),
        `missing queue lists the queues: ${ind._statusItem.label.text}`);
    check(!ind._label.visible, 'no label for a missing queue');
    settings.set_string('queue', '3.2');

    // bad credentials
    secrets.hooks.lookup = () => Promise.resolve({clientId: 'test-id', clientSecret: 'wrong'});
    api.validToken = 'revoked';
    settings.set_int('credentials-revision', 1);
    await Scripting.sleep(200);
    await idle(ind);
    check(ind._error?.status === 401, `wrong secret → 401: ${ind._error?.message}`);
    secrets.hooks.lookup = () => Promise.resolve({clientId: 'test-id', clientSecret: 'test-secret'});
    settings.set_int('credentials-revision', 2);
    await Scripting.sleep(200);
    await idle(ind);
    check(!ind._error, 'right secret again → no error');

    // the cache: written, and used right away after a re-enable
    check(GLib.file_test(CACHE_FILE, GLib.FileTest.EXISTS), 'cache file written');
    const ext = Main.extensionManager.lookup(UUID);
    api.failWith = 503;
    Main.extensionManager.disableExtension(UUID);
    await waitFor(() => !indicator(), 3000);
    check(!indicator(), 'indicator gone after disable');
    Main.extensionManager.enableExtension(UUID);
    await waitFor(() => indicator(), 3000);
    ind = indicator();
    await waitFor(() => ind._label.text.startsWith('Off at'), 3000);
    check(ind._label.text.startsWith('Off at'), `cached schedule shown after re-enable while the API fails: ${ind._label.text}`);
    check(ext?.state !== undefined, 'extension object present');
    api.failWith = 0;
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    check(!ind._error, 'fresh data after the API is back');

    // A screenshot of the menu for the README.
    api.schedule = buildSchedule({tomorrowPublished: true});
    ind._refresh();
    await Scripting.sleep(100);
    await idle(ind);
    settings.set_string('queue', '3.1');
    await waitFor(() => ind._label.text.startsWith('On at') || ind._label.text.startsWith('Off till'));
    ind.menu.open(false);
    await Scripting.sleep(600);
    await shot('menu.png');
    ind.menu.close();
    api.server.disconnect();
}

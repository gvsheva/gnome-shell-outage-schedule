// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Outage Schedule — the hourly power outage schedule (графік погодинних
// відключень) of one queue in the GNOME Shell panel, from the kolybude.com
// partner API (lib/api.js).
//
// The schedule is fetched every few minutes; between fetches the panel is
// recomputed from the last response at every minute boundary (all schedule
// times are whole minutes), so the label flips exactly when an outage starts
// or ends. The last response is kept in ~/.cache/outage-schedule so that the
// panel has something to show right after login or while offline, and so
// that a change of the schedule can be noticed across restarts.
//
// Credentials are read from the keyring (lib/secrets.js); the preferences
// (prefs.js) write them there and bump `credentials-revision`.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import {ApiClient} from './lib/api.js';
import {loadCredentials} from './lib/secrets.js';
import {regionName} from './lib/regions.js';
import {
    KYIV, extractQueue, formatDuration, formatTime, kyivDate, powerState, queuesOf, scheduleChanges,
} from './lib/schedule.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

const CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'outage-schedule']);
const CACHE_FILE = GLib.build_filenamev([CACHE_DIR, 'schedule.json']);
const RETRY_SEC = 60;   // after a failed fetch, instead of the full interval

const nowUnix = () => Math.floor(GLib.get_real_time() / 1e6);
const isCancelled = e => e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);

function dayAfter(date) {
    const [y, m, d] = date.split('-').map(Number);
    return GLib.DateTime.new(KYIV, y, m, d, 12, 0, 0).add_days(1).format('%Y-%m-%d');
}

// "27 листопада" / "27 November" in the user's locale.
function formatDate(date) {
    const [y, m, d] = date.split('-').map(Number);
    return GLib.DateTime.new(KYIV, y, m, d, 12, 0, 0).format('%-d %B');
}

const OutageIndicator = GObject.registerClass(
class OutageIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, _('Outage schedule'));
        this._extension = extension;
        this._settings = extension.getSettings();
        this._icons = Object.fromEntries(['power-on', 'power-off', 'unknown'].map(name => [name,
            Gio.FileIcon.new(Gio.File.new_for_path(`${extension.path}/icons/outage-${name}-symbolic.svg`))]));

        const box = this._box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({gicon: this._icons.unknown, style_class: 'system-status-icon'});
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER, style_class: 'outage-label'});
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._titleItem = this._infoItem('outage-title');
        this._statusItem = this._infoItem('outage-status');
        this.menu.addMenuItem(this._titleItem);
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._daysSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._daysSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._updatedItem = this._infoItem('outage-updated');
        this.menu.addMenuItem(this._updatedItem);
        this._refreshItem = new PopupMenu.PopupMenuItem(_('Refresh now'));
        this._refreshItem.connect('activate', () => this._refresh());
        this.menu.addMenuItem(this._refreshItem);
        const prefsItem = new PopupMenu.PopupMenuItem(_('Settings'));
        prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefsItem);

        this._cancellable = new Gio.Cancellable();
        this._client = new ApiClient({
            baseUrl: this._settings.get_string('api-base-url'),
            getCredentials: loadCredentials,
            userAgent: `outage-schedule/${extension.metadata.version ?? 'dev'} (GNOME Shell extension)`,
        });

        this._response = null;      // last good API response
        this._responseRegion = null;
        this._fetchedAt = 0;        // unix time of that response
        this._extract = null;       // extractQueue(response, queue)
        this._error = null;         // last fetch error, cleared by a good fetch
        this._fetching = false;
        this._refreshAgain = false;
        this._warned = new Set();   // outage starts already announced
        this._lastState = null;

        this._settingsIds = [
            this._settings.connect('changed::region', () => {
                this._dropResponse();
                this._refresh();
            }),
            this._settings.connect('changed::queue', () => {
                this._warned.clear();
                this._lastState = null;
                this._reextract();
                this._render();
            }),
            this._settings.connect('changed::api-base-url', () => {
                this._client.baseUrl = this._settings.get_string('api-base-url');
                this._refresh();
            }),
            this._settings.connect('changed::credentials-revision', () => {
                this._client.forgetToken();
                this._refresh();
            }),
            this._settings.connect('changed::refresh-interval-minutes', () => this._scheduleFetch()),
            this._settings.connect('changed::panel-label', () => this._render()),
            this._settings.connect('changed::warn-before-minutes', () => this._render()),
        ];

        this._network = Gio.NetworkMonitor.get_default();
        this._networkId = this._network.connect('network-changed', (_monitor, available) => {
            if (available && (this._error || nowUnix() - this._fetchedAt > RETRY_SEC))
                this._refresh();
        });
        this._loginManager = LoginManager.getLoginManager();
        this._sleepId = this._loginManager.connect('prepare-for-sleep', (_manager, aboutToSuspend) => {
            if (!aboutToSuspend) {
                this._render();
                this._refresh();
            }
        });
        this._menuId = this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._render();
        });

        this._render();
        this._scheduleTick();
        this._start().catch(logError);
    }

    _infoItem(styleClass) {
        const item = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        item.label.add_style_class_name(styleClass);
        item.label.clutter_text.line_wrap = true;
        item.label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        return item;
    }

    async _start() {
        await this._loadCache();
        if (this._destroyed)
            return;
        this._render();
        this._refresh();
    }

    destroy() {
        this._destroyed = true;
        this._cancellable.cancel();
        this._client.abort();
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._network.disconnect(this._networkId);
        this._loginManager.disconnect(this._sleepId);
        this.menu.disconnect(this._menuId);
        for (const name of ['_tickId', '_fetchId']) {
            if (this[name])
                GLib.source_remove(this[name]);
            this[name] = 0;
        }
        this._source?.destroy();
        super.destroy();
    }

    // --- data ---------------------------------------------------------------

    _dropResponse() {
        this._response = null;
        this._responseRegion = null;
        this._extract = null;
        this._fetchedAt = 0;
        this._error = null;
        this._warned.clear();
        this._lastState = null;
        this._render();
    }

    _reextract() {
        const queue = this._settings.get_string('queue');
        this._extract = null;
        if (!this._response || !queue)
            return;
        try {
            this._extract = extractQueue(this._response, queue);
        } catch (e) {
            this._error = e;
        }
    }

    async _loadCache() {
        try {
            const [bytes] = await Gio.File.new_for_path(CACHE_FILE).load_contents_async(this._cancellable);
            const cache = JSON.parse(new TextDecoder().decode(bytes));
            if (cache.region !== this._settings.get_string('region') || !cache.response)
                return;
            this._response = cache.response;
            this._responseRegion = cache.region;
            this._fetchedAt = Number(cache.fetchedAt) || 0;
            this._reextract();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) && !isCancelled(e))
                console.warn(`outage-schedule: cache not loaded: ${e.message}`);
        }
    }

    async _saveCache() {
        try {
            GLib.mkdir_with_parents(CACHE_DIR, 0o700);
            const data = JSON.stringify({region: this._responseRegion, fetchedAt: this._fetchedAt, response: this._response});
            await Gio.File.new_for_path(CACHE_FILE).replace_contents_bytes_async(
                new GLib.Bytes(new TextEncoder().encode(data)), null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, this._cancellable);
        } catch (e) {
            if (!isCancelled(e))
                console.warn(`outage-schedule: cache not saved: ${e.message}`);
        }
    }

    async _refresh() {
        if (this._destroyed)
            return;
        if (this._fetching) {
            this._refreshAgain = true;
            return;
        }
        this._fetching = true;
        this._refreshAgain = false;
        this._render();
        const region = this._settings.get_string('region');
        try {
            const response = await this._client.schedule(region, this._cancellable);
            if (this._destroyed || region !== this._settings.get_string('region'))
                return;
            const before = this._responseRegion === region ? this._extract : null;
            this._response = response;
            this._responseRegion = region;
            this._fetchedAt = nowUnix();
            this._error = null;
            this._reextract();
            this._announceChanges(before, this._extract);
            this._saveCache().catch(logError);
        } catch (e) {
            if (isCancelled(e) || this._destroyed)
                return;
            this._error = e;
            console.warn(`outage-schedule: fetch failed: ${e.message}`);
        } finally {
            this._fetching = false;
            if (!this._destroyed) {
                this._render();
                this._scheduleFetch();
                if (this._refreshAgain)
                    this._refresh();
            }
        }
    }

    _scheduleFetch() {
        if (this._fetchId)
            GLib.source_remove(this._fetchId);
        const interval = this._error ? RETRY_SEC : this._settings.get_int('refresh-interval-minutes') * 60;
        this._fetchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._fetchId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Wakes up a second after every minute boundary.
    _scheduleTick() {
        const ms = 60000 - (GLib.get_real_time() / 1000) % 60000 + 1000;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(ms), () => {
            this._tickId = 0;
            this._render();
            this._scheduleTick();
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- presentation -------------------------------------------------------

    // What is wrong when there is nothing to show, or null.
    _problem() {
        if (this._error?.status === -1)
            return _('Enter the API client ID and secret in the settings');
        if (!this._settings.get_string('queue'))
            return _('Choose your queue in the settings');
        if (this._extract?.missingQueue) {
            return _('Queue %s is not in the schedule of this region. Queues: %s')
                .format(this._settings.get_string('queue'), queuesOf(this._response).join(', '));
        }
        if (!this._extract) {
            if (this._error?.status === 401 || this._error?.status === 400)
                return _('The API did not accept the credentials: %s').format(this._error.message);
            if (this._error)
                return _('Could not load the schedule: %s').format(this._error.message);
            return _('Loading the schedule…');
        }
        return null;
    }

    _render() {
        if (this._destroyed)
            return;
        const now = nowUnix();
        const queue = this._settings.get_string('queue');
        const problem = this._problem();
        const state = problem ? null : powerState(this._extract.days, now);

        this._titleItem.label.text = queue
            ? _('%s · queue %s').format(regionName(this._settings.get_string('region')), queue)
            : regionName(this._settings.get_string('region'));
        this._statusItem.label.text = problem ?? this._statusText(state, now);

        this._renderPanel(state, now);
        this._renderDays(now);
        this._renderUpdated();
        if (state)
            this._notifyByTime(state, now);
    }

    _renderPanel(state, now) {
        const mode = this._settings.get_string('panel-label');
        const warn = this._settings.get_int('warn-before-minutes') * 60;
        let icon = 'unknown';
        let text = '';
        let style = null;
        if (state?.state === 'off') {
            icon = 'power-off';
            style = 'outage-off';
            const t = formatTime(state.end);
            const left = formatDuration(state.end - now);
            if (mode === 'time')
                text = state.endKnown ? _('On at %s').format(t) : _('Off till %s+').format(t);
            else if (mode === 'remaining')
                text = state.endKnown ? _('On in %s').format(left) : _('Off %s+').format(left);
        } else if (state?.state === 'on') {
            icon = 'power-on';
            if (state.next) {
                if (warn > 0 && state.next.start - now <= warn)
                    style = 'outage-soon';
                if (mode === 'time')
                    text = _('Off at %s').format(formatTime(state.next.start));
                else if (mode === 'remaining')
                    text = _('Off in %s').format(formatDuration(state.next.start - now));
            }
        }
        this._icon.gicon = this._icons[icon];
        for (const s of ['outage-off', 'outage-soon'])
            this._icon.remove_style_class_name(s);
        if (style)
            this._icon.add_style_class_name(style);
        this._label.text = text;
        this._label.visible = text !== '';
        if (this._label.visible)
            this._box.add_style_class_name('outage-labelled');
        else
            this._box.remove_style_class_name('outage-labelled');
    }

    _statusText(state, now) {
        if (state.state === 'unknown')
            return _('The schedule for today is not published yet');
        if (state.state === 'off') {
            const left = formatDuration(state.end - now);
            return state.endKnown
                ? _('Power is off until %s (%s left)').format(formatTime(state.end), left)
                : _('Power is off at least until %s (%s left); the next day is not published yet')
                    .format(formatTime(state.end), left);
        }
        if (state.next) {
            return _('Next outage %s–%s, in %s').format(
                formatTime(state.next.start), formatTime(state.next.end), formatDuration(state.next.start - now));
        }
        return kyivDate(state.horizon - 1) === kyivDate(now)
            ? _('No outages until the end of today')
            : _('No outages until the end of tomorrow');
    }

    _renderDays(now) {
        this._daysSection.removeAll();
        if (!this._extract || this._extract.missingQueue)
            return;
        const today = kyivDate(now);
        const tomorrow = dayAfter(today);
        for (const day of this._extract.days) {
            let title;
            if (day.date === today)
                title = _('Today, %s').format(formatDate(day.date));
            else if (day.date === tomorrow)
                title = _('Tomorrow, %s').format(formatDate(day.date));
            else
                continue;   // a stale day of the cached response
            const header = this._infoItem('outage-day');
            header.label.text = title;
            this._daysSection.addMenuItem(header);
            if (!day.published) {
                this._daysSection.addMenuItem(this._row(_('not published yet'), 'outage-none'));
            } else if (day.intervals.length === 0) {
                this._daysSection.addMenuItem(this._row(_('no outages'), 'outage-none'));
            } else {
                for (const i of day.intervals) {
                    let style = 'outage-interval';
                    if (i.end <= now)
                        style = 'outage-past';
                    else if (i.start <= now)
                        style = 'outage-current';
                    this._daysSection.addMenuItem(this._row(`${i.from}–${i.to}`, style));
                }
            }
        }
    }

    _row(text, styleClass) {
        const item = this._infoItem(styleClass);
        item.label.text = text;
        return item;
    }

    _renderUpdated() {
        let text;
        if (this._fetching)
            text = _('Updating…');
        else if (this._error && this._fetchedAt)
            text = _('Update failed: %s. Shown: the schedule as of %s').format(this._error.message, this._fetchedTime());
        else if (this._fetchedAt)
            text = _('Updated at %s').format(this._fetchedTime());
        else
            text = '';
        this._updatedItem.label.text = text;
        this._updatedItem.visible = text !== '';
        this._refreshItem.setSensitive(!this._fetching);
    }

    _fetchedTime() {
        const dt = GLib.DateTime.new_from_unix_local(this._fetchedAt);
        return kyivDate(this._fetchedAt) === kyivDate(nowUnix()) ? dt.format('%H:%M') : dt.format('%-d %b %H:%M');
    }

    // --- notifications --------------------------------------------------------

    _notifyByTime(state, now) {
        const warn = this._settings.get_int('warn-before-minutes') * 60;
        const queue = this._settings.get_string('queue');
        if (warn > 0 && state.state === 'on' && state.next && state.next.start - now <= warn &&
            !this._warned.has(state.next.start)) {
            this._warned.add(state.next.start);
            this._notify(_('Power outage at %s').format(formatTime(state.next.start)),
                _('Queue %s: %s–%s, in %s').format(queue, formatTime(state.next.start),
                    formatTime(state.next.end), formatDuration(state.next.start - now)));
        }
        // Only an outage that ran out by time counts, not one that a new
        // schedule removed.
        const last = this._lastState;
        if (this._settings.get_boolean('notify-power-back') && last?.state === 'off' &&
            state.state === 'on' && last.end <= now) {
            this._notify(_('Power should be back'),
                _('Queue %s: the outage until %s is over').format(queue, formatTime(last.end)));
        }
        this._lastState = state;
    }

    _announceChanges(before, after) {
        if (!this._settings.get_boolean('notify-changes') || !before || !after || before.missingQueue || after.missingQueue)
            return;
        const queue = this._settings.get_string('queue');
        for (const change of scheduleChanges(before, after)) {
            const day = after.days.find(d => d.date === change.date);
            const list = day.intervals.length
                ? day.intervals.map(i => `${i.from}–${i.to}`).join(', ')
                : _('no outages');
            const when = change.key === 'today' ? _('today') : _('tomorrow');
            this._notify(change.kind === 'published'
                ? _('Schedule for %s published').format(when)
                : _('Schedule for %s changed').format(when),
            _('Queue %s, %s: %s').format(queue, formatDate(change.date), list));
        }
    }

    _notify(title, body) {
        if (!this._source) {
            this._source = new MessageTray.Source({title: _('Outage schedule'), icon: this._icons['power-off']});
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        const notification = new MessageTray.Notification({source: this._source, title, body});
        this._source.addNotification(notification);
    }
});

export default class OutageScheduleExtension extends Extension {
    enable() {
        this._indicator = new OutageIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}

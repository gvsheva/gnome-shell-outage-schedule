// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Preferences UI (GTK4/libadwaita). Runs in a separate process: the
// credentials go to the keyring (lib/secrets.js) from here, and "Check"
// calls the API itself to verify them and to load the region's queues.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _, ngettext} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {ApiClient} from './lib/api.js';
import {loadCredentials, storeCredential} from './lib/secrets.js';
import {DEFAULT_QUEUES, REGIONS, compareQueues} from './lib/regions.js';
import {queuesOf} from './lib/schedule.js';

const LABEL_MODES = ['time', 'remaining', 'none'];

export default class OutageSchedulePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;   // keep it alive with the window
        this._client = new ApiClient({
            baseUrl: settings.get_string('api-base-url'),
            getCredentials: loadCredentials,
            userAgent: 'outage-schedule-prefs',
        });

        const general = new Adw.PreferencesPage({title: _('General'), icon_name: 'emblem-system-symbolic'});
        general.add(this._buildScheduleGroup(settings));
        general.add(this._buildApiGroup(settings));
        window.add(general);

        const panel = new Adw.PreferencesPage({title: _('Panel and notifications'), icon_name: 'preferences-system-notifications-symbolic'});
        panel.add(this._buildPanelGroup(settings));
        panel.add(this._buildNotificationsGroup(settings));
        window.add(panel);

        window.connect('close-request', () => {
            this._client.abort();
            return false;
        });
        this._check(settings).catch(logError);
    }

    _buildScheduleGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Schedule')});

        const regionRow = new Adw.ComboRow({
            title: _('Region'),
            model: Gtk.StringList.new(REGIONS.map(r => r.name)),
            enable_search: true,
        });
        const regionIndex = REGIONS.findIndex(r => r.id === settings.get_string('region'));
        regionRow.selected = regionIndex >= 0 ? regionIndex : 0;
        regionRow.connect('notify::selected', () => {
            const region = REGIONS[regionRow.selected];
            if (region && region.id !== settings.get_string('region')) {
                settings.set_string('region', region.id);
                this._setQueues(settings, DEFAULT_QUEUES);
                this._check(settings).catch(logError);
            }
        });
        group.add(regionRow);

        this._queueModel = new Gtk.StringList();
        this._queueRow = new Adw.ComboRow({
            title: _('Queue'),
            subtitle: _('Your subqueue, as on the website of your distribution company'),
            model: this._queueModel,
        });
        this._queueRow.connect('notify::selected', () => {
            if (this._fillingQueues)
                return;
            const queue = this._queues?.[this._queueRow.selected];
            if (queue !== undefined && queue !== settings.get_string('queue'))
                settings.set_string('queue', queue);
        });
        this._setQueues(settings, DEFAULT_QUEUES);
        group.add(this._queueRow);

        const interval = new Adw.SpinRow({
            title: _('Update every, minutes'),
            adjustment: new Gtk.Adjustment({lower: 5, upper: 120, step_increment: 5, page_increment: 15}),
        });
        settings.bind('refresh-interval-minutes', interval, 'value', 0);
        group.add(interval);
        return group;
    }

    // Fills the queue list; the stored queue stays selectable even if the
    // list does not have it. With no queue stored yet, "—" comes first.
    _setQueues(settings, queues) {
        const current = settings.get_string('queue');
        const list = [...new Set(queues)].sort(compareQueues);
        if (current && !list.includes(current))
            list.push(current);
        if (!current)
            list.unshift('');
        this._fillingQueues = true;
        this._queues = list;
        this._queueModel.splice(0, this._queueModel.get_n_items(), list.map(q => q || '—'));
        this._queueRow.selected = Math.max(0, list.indexOf(current));
        this._fillingQueues = false;
    }

    _buildApiGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: _('API access'),
            description: _('Client credentials of the kolybude.com partner API. They are kept in the login keyring.'),
        });
        const idRow = new Adw.EntryRow({title: _('Client ID'), show_apply_button: true});
        const secretRow = new Adw.PasswordEntryRow({title: _('Client secret'), show_apply_button: true});
        for (const [row, name] of [[idRow, 'clientId'], [secretRow, 'clientSecret']]) {
            row.connect('apply', () => {
                storeCredential(name, row.text.trim()).then(() => {
                    settings.set_int('credentials-revision', settings.get_int('credentials-revision') + 1);
                    this._client.forgetToken();
                    return this._check(settings);
                }).catch(e => {
                    this._statusRow.subtitle = _('Could not save to the keyring: %s').format(e.message);
                });
            });
            group.add(row);
        }
        loadCredentials().then(({clientId, clientSecret}) => {
            idRow.text = clientId;
            secretRow.text = clientSecret;
        }).catch(e => {
            this._statusRow.subtitle = _('Could not read the keyring: %s').format(e.message);
        });

        this._statusRow = new Adw.ActionRow({title: _('Connection'), subtitle: '…', use_markup: false});
        const button = new Gtk.Button({label: _('Check'), valign: Gtk.Align.CENTER});
        button.connect('clicked', () => this._check(settings).catch(logError));
        this._statusRow.add_suffix(button);
        group.add(this._statusRow);
        return group;
    }

    // Verifies the credentials by loading the region's schedule and takes
    // the list of queues from it.
    async _check(settings) {
        const serial = this._checkSerial = (this._checkSerial ?? 0) + 1;
        this._statusRow.subtitle = _('Checking…');
        const region = settings.get_string('region');
        try {
            const response = await this._client.schedule(region);
            if (serial !== this._checkSerial)
                return;
            const queues = queuesOf(response);
            if (queues.length)
                this._setQueues(settings, queues);
            const published = [
                response.published?.today ? _('today') : null,
                response.published?.tomorrow ? _('tomorrow') : null,
            ].filter(Boolean);
            this._statusRow.subtitle = ngettext('OK: %d queue, schedule published for: %s',
                'OK: %d queues, schedule published for: %s', queues.length).format(
                queues.length, published.length ? published.join(', ') : _('nothing yet'));
        } catch (e) {
            if (serial !== this._checkSerial)
                return;
            this._statusRow.subtitle = e.status === -1
                ? _('Enter the client ID and the client secret')
                : e.message;
        }
    }

    _buildPanelGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Panel')});
        const labelRow = new Adw.ComboRow({
            title: _('Text next to the icon'),
            model: Gtk.StringList.new([_('Time of the next change'), _('Time left until it'), _('Nothing')]),
        });
        labelRow.selected = Math.max(0, LABEL_MODES.indexOf(settings.get_string('panel-label')));
        labelRow.connect('notify::selected', () => settings.set_string('panel-label', LABEL_MODES[labelRow.selected]));
        const id = settings.connect('changed::panel-label', () => {
            labelRow.selected = Math.max(0, LABEL_MODES.indexOf(settings.get_string('panel-label')));
        });
        labelRow.connect('destroy', () => settings.disconnect(id));
        group.add(labelRow);
        return group;
    }

    _buildNotificationsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Notifications')});
        const warn = new Adw.SpinRow({
            title: _('Before an outage, minutes'),
            subtitle: _('0 turns the notification off'),
            adjustment: new Gtk.Adjustment({lower: 0, upper: 240, step_increment: 5, page_increment: 15}),
        });
        settings.bind('warn-before-minutes', warn, 'value', 0);
        group.add(warn);
        const back = new Adw.SwitchRow({title: _('When an outage is over')});
        settings.bind('notify-power-back', back, 'active', 0);
        group.add(back);
        const changes = new Adw.SwitchRow({title: _('When the schedule is published or changed')});
        settings.bind('notify-changes', changes, 'active', 0);
        group.add(changes);
        return group;
    }
}

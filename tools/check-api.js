// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Calls the partner API with the credentials from the keyring and prints
// what the extension would get — no credentials are printed:
//   gjs -m tools/check-api.js [region] [queue]      (default: khmelnytskyi)
import GLib from 'gi://GLib';
import System from 'system';

import {ApiClient} from '../lib/api.js';
import {loadCredentials} from '../lib/secrets.js';
import {extractQueue, formatTime, powerState, queuesOf} from '../lib/schedule.js';

const [region = 'khmelnytskyi', queue = ''] = ARGV;
const loop = new GLib.MainLoop(null, false);
let status = 0;

async function main() {
    const client = new ApiClient({getCredentials: loadCredentials, userAgent: 'outage-schedule-check'});
    const response = await client.schedule(region);
    print(`region ${response.region} operator ${response.operator ?? '-'}`);
    print(`today ${response.todayDate} published=${response.published?.today}; ` +
        `tomorrow ${response.tomorrowDate} published=${response.published?.tomorrow}; fetchedAt ${response.fetchedAt}`);
    print(`queues: ${queuesOf(response).join(', ')}`);
    for (const q of queue ? [queue] : queuesOf(response)) {
        const x = extractQueue(response, q);
        const days = x.days.map(d => `${d.key}: ${d.published ? d.intervals.map(i => `${i.from}–${i.to}`).join(', ') || 'none' : 'n/a'}`);
        const st = powerState(x.days, Math.floor(Date.now() / 1000));
        let now = st.state;
        if (st.state === 'off')
            now = `off until ${formatTime(st.end)}`;
        else if (st.state === 'on' && st.next)
            now = `on, next ${formatTime(st.next.start)}`;
        print(`  ${q}${x.missingQueue ? ' (missing)' : ''}: ${days.join(' | ')} → ${now}`);
    }
    const extra = Object.keys(response).filter(k => !['region', 'operator', 'todayDate', 'tomorrowDate', 'fetchedAt', 'published', 'schedules'].includes(k));
    if (extra.length)
        print(`other fields: ${extra.join(', ')}`);
}

main().catch(e => {
    printerr(`error: ${e.message}`);
    status = 1;
}).finally(() => loop.quit());
loop.run();
System.exit(status);

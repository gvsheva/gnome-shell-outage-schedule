// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Unit tests of the pure logic in lib/. They need no shell:
//   gjs -m tests/test-lib.js
import System from 'system';

import {compareQueues, splitRegion} from '../lib/regions.js';
import {
    extractQueue, formatDuration, formatTime, kyivDate, mergedOutages, powerState, queuesOf,
    scheduleChanges, scheduleUnix,
} from '../lib/schedule.js';

let failures = 0;
let passes = 0;

function check(cond, msg) {
    if (cond)
        passes++;
    else
        failures++;
    print(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
}

function eq(actual, expected, msg) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    check(a === e, a === e ? msg : `${msg}: got ${a}, want ${e}`);
}

function throws(fn, msg) {
    try {
        fn();
        check(false, `${msg}: did not throw`);
    } catch {
        check(true, msg);
    }
}

const at = (date, time) => scheduleUnix(date, time);

// --- times ------------------------------------------------------------------

{
    // 2026-11-27 is winter time, UTC+2
    eq(at('2026-11-27', '06:30'), Date.UTC(2026, 10, 27, 4, 30) / 1000, '06:30 Kyiv = 04:30 UTC in winter');
    eq(at('2026-07-01', '06:30'), Date.UTC(2026, 6, 1, 3, 30) / 1000, '06:30 Kyiv = 03:30 UTC in summer');
    eq(at('2026-11-27', '24:00'), at('2026-11-28', '00:00'), '24:00 is midnight of the next day');
    // 2026-03-29: clocks go 03:00 → 04:00; the day is 23 hours long
    eq(at('2026-03-29', '24:00') - at('2026-03-29', '00:00'), 23 * 3600, 'DST start day is 23 h');
    eq(at('2026-03-29', '06:00') - at('2026-03-29', '00:00'), 5 * 3600, '06:00 on the DST day is 5 h after midnight');
    // 2026-10-25: clocks go 04:00 → 03:00; 25 hours
    eq(at('2026-10-25', '24:00') - at('2026-10-25', '00:00'), 25 * 3600, 'DST end day is 25 h');
    throws(() => at('2026-11-27', '25:00'), '25:00 is rejected');
    throws(() => at('2026-11-27', '7'), 'a time without minutes is rejected');
    throws(() => at('27.11.2026', '07:00'), 'a date in another format is rejected');
    eq(formatTime(at('2026-11-27', '16:05')), '16:05', 'formatTime gives Kyiv time');
    eq(formatTime(at('2026-11-27', '24:00')), '00:00', 'formatTime of 24:00 is 00:00');
    eq(kyivDate(at('2026-11-27', '24:00') - 1), '2026-11-27', 'one second before 24:00 is still the same day');
    eq(formatDuration(65 * 60), '1:05', '65 min → 1:05');
    eq(formatDuration(40 * 60 + 1), '0:41', 'seconds round up');
    eq(formatDuration(-5), '0:00', 'negative → 0:00');
}

// --- regions ------------------------------------------------------------------

{
    eq(splitRegion('khmelnytskyi'), {region: 'khmelnytskyi', operator: ''}, 'region without operator');
    eq(splitRegion('dnipro:cek'), {region: 'dnipro', operator: 'cek'}, 'region with operator');
    eq(['2.1', '1.10', '1.2', '1.9', '1.1'].sort(compareQueues), ['1.1', '1.2', '1.9', '1.10', '2.1'], 'queues sort numerically');
}

// --- extractQueue ---------------------------------------------------------------

const RESPONSE = {
    region: 'khmelnytskyi',
    todayDate: '2026-11-27',
    tomorrowDate: '2026-11-28',
    fetchedAt: '2026-11-27T10:00:00.000Z',
    published: {today: true, tomorrow: true},
    schedules: {
        '3.1': {today: [['16:00', '19:00'], ['03:00', '06:00'], ['22:00', '24:00']], tomorrow: [['00:00', '02:00'], ['12:00', '16:00']]},
        '3.2': {today: [], tomorrow: []},
        '1.1': {today: [['06:30', '08:00']], tomorrow: [['bad']]},
    },
};

{
    const x = extractQueue(RESPONSE, '3.1');
    eq(x.missingQueue, false, 'known queue');
    eq(x.days.map(d => d.key), ['today', 'tomorrow'], 'two days');
    eq(x.days[0].intervals.map(i => `${i.from}-${i.to}`), ['03:00-06:00', '16:00-19:00', '22:00-24:00'], 'intervals sorted');
    eq(x.days[0].intervals[2].end, at('2026-11-28', '00:00'), '24:00 end is absolute midnight');
    eq(extractQueue(RESPONSE, '1.1').days[1].intervals, [], 'malformed pairs are skipped');
    eq(extractQueue(RESPONSE, '9.9').missingQueue, true, 'unknown queue is reported, not thrown');
    throws(() => extractQueue({}, '3.1'), 'response without schedules throws');
    throws(() => extractQueue(null, '3.1'), 'null response throws');
    eq(queuesOf(RESPONSE), ['3.1', '3.2', '1.1'], 'queuesOf lists the keys');

    eq(mergedOutages(x.days).map(([s, e]) => [formatTime(s), formatTime(e)]),
        [['03:00', '06:00'], ['16:00', '19:00'], ['22:00', '02:00'], ['12:00', '16:00']],
        'outages over midnight merge');
}

// --- powerState -------------------------------------------------------------------

{
    const days = extractQueue(RESPONSE, '3.1').days;
    const s1 = powerState(days, at('2026-11-27', '10:00'));
    eq([s1.state, formatTime(s1.next.start), formatTime(s1.next.end)], ['on', '16:00', '19:00'], '10:00 → on, next 16:00–19:00');
    const s2 = powerState(days, at('2026-11-27', '17:00'));
    eq([s2.state, formatTime(s2.end), s2.endKnown], ['off', '19:00', true], '17:00 → off until 19:00');
    const s3 = powerState(days, at('2026-11-27', '23:00'));
    eq([s3.state, formatTime(s3.end), kyivDate(s3.end)], ['off', '02:00', '2026-11-28'], '23:00 → off until 02:00 tomorrow');
    const s4 = powerState(days, at('2026-11-27', '16:00'));
    eq(s4.state, 'off', 'the start minute is already off');
    const s5 = powerState(days, at('2026-11-27', '19:00'));
    eq([s5.state, formatTime(s5.next.start)], ['on', '22:00'], 'the end minute is already on');
    const s6 = powerState(days, at('2026-11-28', '17:00'));
    eq([s6.state, s6.next, s6.horizon], ['on', null, at('2026-11-29', '00:00')], 'after the last outage → on, nothing until the end of tomorrow');

    // tomorrow not published: an outage running to 24:00 may continue
    const partial = {...RESPONSE, published: {today: true, tomorrow: false}};
    const pd = extractQueue(partial, '3.1').days;
    const p1 = powerState(pd, at('2026-11-27', '23:00'));
    eq([p1.state, formatTime(p1.end), p1.endKnown], ['off', '00:00', false], 'off till 24:00 with tomorrow unknown → end not known');
    const p2 = powerState(pd, at('2026-11-27', '20:00'));
    eq([p2.state, formatTime(p2.next.start)], ['on', '22:00'], 'tomorrow unpublished, next outage today');
    const p3 = powerState(pd, at('2026-11-28', '01:00'));
    eq(p3.state, 'unknown', 'a moment in an unpublished day → unknown');
    eq(powerState(pd, at('2026-11-26', '12:00')).state, 'unknown', 'before the schedule → unknown');

    // a published day without outages
    const none = extractQueue(RESPONSE, '3.2').days;
    const n1 = powerState(none, at('2026-11-27', '12:00'));
    eq([n1.state, n1.next, n1.horizon], ['on', null, at('2026-11-29', '00:00')], 'no outages at all → on until the end of tomorrow');

    // an outage tomorrow only counts if it is inside the published horizon
    const tomorrowOnly = {
        ...RESPONSE, published: {today: true, tomorrow: true},
        schedules: {q: {today: [], tomorrow: [['08:00', '10:00']]}},
    };
    const t1 = powerState(extractQueue(tomorrowOnly, 'q').days, at('2026-11-27', '21:00'));
    eq([t1.state, formatTime(t1.next.start), kyivDate(t1.next.start)], ['on', '08:00', '2026-11-28'], 'next outage is tomorrow');
}

// --- scheduleChanges ----------------------------------------------------------------

{
    const before = extractQueue({...RESPONSE, published: {today: true, tomorrow: false}}, '3.1');
    const after = extractQueue(RESPONSE, '3.1');
    eq(scheduleChanges(before, after), [{key: 'tomorrow', date: '2026-11-28', kind: 'published'}], 'tomorrow got published');
    eq(scheduleChanges(after, after), [], 'same schedule → no changes');
    const changed = extractQueue({...RESPONSE, schedules: {'3.1': {...RESPONSE.schedules['3.1'], today: [['16:00', '20:00']]}}}, '3.1');
    eq(scheduleChanges(after, changed), [{key: 'today', date: '2026-11-27', kind: 'changed'}], 'today changed');
    eq(scheduleChanges(null, after), [], 'no previous data → no changes');
    // the next day: yesterday's "tomorrow" is today's "today"
    const nextDay = extractQueue({
        ...RESPONSE, todayDate: '2026-11-28', tomorrowDate: '2026-11-29', published: {today: true, tomorrow: false},
        schedules: {'3.1': {today: RESPONSE.schedules['3.1'].tomorrow, tomorrow: []}},
    }, '3.1');
    eq(scheduleChanges(after, nextDay), [], 'day rollover with the same schedule → no changes');
}

print(`RESULT: ${passes} passed, ${failures} failed`);
System.exit(failures ? 1 : 0);

// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Pure schedule logic: turns an API response into absolute outage intervals
// for one queue and decides the power state at a given moment. No shell
// imports, so tests/test-lib.js runs it with plain gjs.
//
// The API gives dates and times in Kyiv time: "todayDate"/"tomorrowDate" and
// per queue pairs ["HH:MM", "HH:MM"], where "24:00" is the end of the day.
// `published` says whether a day's schedule exists yet; a published day
// without intervals means no outages.

import GLib from 'gi://GLib';

export const KYIV = GLib.TimeZone.new_identifier('Europe/Kyiv') ?? GLib.TimeZone.new_local();

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{1,2}):(\d{2})$/;

// Wall-clock time of a schedule day as unix seconds. Built from the fields
// (not midnight + minutes) so that DST days come out right.
export function scheduleUnix(date, time, tz = KYIV) {
    const d = DATE_RE.exec(date);
    const t = TIME_RE.exec(time);
    if (!d || !t)
        throw new Error(`bad schedule time: ${date} ${time}`);
    const [y, m, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
    const [hh, mm] = [Number(t[1]), Number(t[2])];
    if (hh === 24 && mm === 0)
        return GLib.DateTime.new(tz, y, m, day, 0, 0, 0).add_days(1).to_unix();
    if (hh > 23 || mm > 59)
        throw new Error(`bad schedule time: ${date} ${time}`);
    return GLib.DateTime.new(tz, y, m, day, hh, mm, 0).to_unix();
}

export function dayBounds(date, tz = KYIV) {
    return [scheduleUnix(date, '00:00', tz), scheduleUnix(date, '24:00', tz)];
}

export function queuesOf(response) {
    return Object.keys(response?.schedules ?? {});
}

// One queue of a response:
//   {days: [{key: 'today'|'tomorrow', date, published, start, end,
//            intervals: [{from: 'HH:MM', to: 'HH:MM', start, end}]}]}
// Throws when the response is malformed. A queue the region does not have
// gives `missingQueue: true` (with empty days) rather than an error, so the
// caller can say which queues exist.
export function extractQueue(response, queue, tz = KYIV) {
    if (!response || typeof response !== 'object' || typeof response.schedules !== 'object' || !response.schedules)
        throw new Error('unexpected API response');
    const entry = response.schedules[queue];
    const days = [];
    for (const key of ['today', 'tomorrow']) {
        const date = response[`${key}Date`];
        if (typeof date !== 'string' || !DATE_RE.test(date))
            continue;
        const published = Boolean(response.published?.[key]);
        const pairs = Array.isArray(entry?.[key]) ? entry[key] : [];
        const intervals = pairs
            .filter(p => Array.isArray(p) && p.length === 2)
            .map(([from, to]) => ({from, to, start: scheduleUnix(date, from, tz), end: scheduleUnix(date, to, tz)}))
            .filter(i => i.end > i.start)
            .sort((a, b) => a.start - b.start);
        const [start, end] = dayBounds(date, tz);
        days.push({key, date, published, start, end, intervals});
    }
    return {days, missingQueue: !entry};
}

// Outages of all published days on one time line; touching intervals
// (22:00–24:00 today and 00:00–03:00 tomorrow) become one.
export function mergedOutages(days) {
    const all = days.filter(d => d.published).flatMap(d => d.intervals.map(i => [i.start, i.end]));
    all.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of all) {
        const last = merged[merged.length - 1];
        if (last && s <= last[1])
            last[1] = Math.max(last[1], e);
        else
            merged.push([s, e]);
    }
    return merged;
}

// The end of the published stretch that contains `now`, or null when `now`
// is not covered by any published day.
function publishedUntil(days, now) {
    const pub = days.filter(d => d.published).sort((a, b) => a.start - b.start);
    let until = null;
    for (const d of pub) {
        if (until === null) {
            if (d.start <= now && now < d.end)
                until = d.end;
        } else if (d.start <= until) {
            until = Math.max(until, d.end);
        }
    }
    return until;
}

// The power state at `now` (unix seconds):
//   {state: 'unknown'}                         — no published schedule for now
//   {state: 'off', start, end, endKnown}       — in an outage until `end`;
//       endKnown is false when the outage runs to the end of the published
//       days, so it may well go on
//   {state: 'on', next: {start, end} | null, horizon}
//       — next outage, or none until `horizon` (end of the published days)
export function powerState(days, now) {
    const horizon = publishedUntil(days, now);
    if (horizon === null)
        return {state: 'unknown'};
    const outages = mergedOutages(days);
    const current = outages.find(([s, e]) => s <= now && now < e);
    if (current)
        return {state: 'off', start: current[0], end: current[1], endKnown: current[1] < horizon};
    const next = outages.find(([s]) => s > now && s < horizon);
    return {state: 'on', next: next ? {start: next[0], end: next[1]} : null, horizon};
}

// The days whose list of intervals differs between two extracts of the same
// queue: [{key, date, kind: 'published'|'changed'}]. A day seen for the first
// time is not a change unless it is also published now and was not before.
export function scheduleChanges(before, after) {
    if (!before)
        return [];
    const sig = d => JSON.stringify(d.intervals.map(i => [i.from, i.to]));
    const changes = [];
    for (const d of after.days) {
        if (!d.published)
            continue;
        const old = before.days.find(o => o.date === d.date);
        if (!old || !old.published)
            changes.push({key: d.key, date: d.date, kind: 'published'});
        else if (sig(old) !== sig(d))
            changes.push({key: d.key, date: d.date, kind: 'changed'});
    }
    return changes;
}

// "1:05" for 65 minutes, "0:40" for 40; seconds are rounded up so that the
// label never says 0:00 while something is still ahead.
export function formatDuration(seconds) {
    const minutes = Math.max(0, Math.ceil(seconds / 60));
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

// HH:MM of a unix time in Kyiv time.
export function formatTime(unix, tz = KYIV) {
    return GLib.DateTime.new_from_unix_utc(unix).to_timezone(tz).format('%H:%M');
}

export function kyivDate(unix, tz = KYIV) {
    return GLib.DateTime.new_from_unix_utc(unix).to_timezone(tz).format('%Y-%m-%d');
}

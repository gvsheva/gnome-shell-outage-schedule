// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Regions the partner API knows: the code goes after /schedules/, the
// operator (when a region has several) into ?operator=. A region is stored in
// GSettings as "code" or "code:operator".

export const REGIONS = [
    {id: 'kyiv', name: 'Київ'},
    {id: 'kyiv_oblast', name: 'Київська область'},
    {id: 'kyiv_oblast:choe', name: 'Київська область — Чернігівобленерго'},
    {id: 'vinnytsia', name: 'Вінниця'},
    {id: 'volyn', name: 'Луцьк'},
    {id: 'dnipro', name: 'Дніпро'},
    {id: 'dnipro:cek', name: 'Дніпро — ЦЕК'},
    {id: 'zhytomyr', name: 'Житомир'},
    {id: 'zakarpattia', name: 'Ужгород'},
    {id: 'zaporizhzhia', name: 'Запоріжжя'},
    {id: 'ivano_frankivsk', name: 'Івано-Франківськ'},
    {id: 'kirovohrad', name: 'Кропивницький'},
    {id: 'lviv', name: 'Львів'},
    {id: 'mykolaiv', name: 'Миколаїв'},
    {id: 'mykolaiv:atom', name: 'Миколаїв — Атомсервіс'},
    {id: 'odesa', name: 'Одеса'},
    {id: 'poltava', name: 'Полтава'},
    {id: 'rivne', name: 'Рівне'},
    {id: 'sumy', name: 'Сумська область'},
    {id: 'ternopil', name: 'Тернопіль'},
    {id: 'kharkiv', name: 'Харківська область'},
    {id: 'khmelnytskyi', name: 'Хмельницький'},
    {id: 'cherkasy', name: 'Черкаси'},
    {id: 'chernivtsi', name: 'Чернівці'},
    {id: 'chernihiv', name: 'Чернігів'},
];

// The usual six queues with two subqueues each, offered until the real list
// of the region has been loaded from the API.
export const DEFAULT_QUEUES = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];

export function splitRegion(id) {
    const [region, operator = ''] = id.split(':');
    return {region, operator};
}

export function regionName(id) {
    return REGIONS.find(r => r.id === id)?.name ?? id;
}

// "1.10" after "1.9", not after "1.1".
export function compareQueues(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? -1) - (pb[i] ?? -1);
        if (d !== 0 && !Number.isNaN(d))
            return d;
    }
    return a.localeCompare(b);
}

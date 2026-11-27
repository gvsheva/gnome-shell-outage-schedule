// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// The kolybude.com partner API over libsoup 3: an OAuth 2.0 client
// credentials token (lives ~10 minutes, kept until shortly before it
// expires) and GET /v1/schedules/<region>[?operator=...]. Used by both the
// shell process and prefs.js.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import {splitRegion} from './regions.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

export const DEFAULT_BASE_URL = 'https://kolybude.com/api/partners';
const TOKEN_MARGIN_SEC = 30;

export class ApiError extends Error {
    constructor(message, status = 0) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
    }
}

function decode(bytes) {
    return new TextDecoder().decode(bytes?.get_data() ?? new Uint8Array());
}

// The error text an OAuth or API error body carries, if any.
function bodyError(text) {
    try {
        const json = JSON.parse(text);
        const parts = [json.error, json.error_description ?? json.message].filter(v => typeof v === 'string' && v);
        return parts.join(': ');
    } catch {
        return '';
    }
}

export class ApiClient {
    // getCredentials: async () => ({clientId, clientSecret}) or null
    constructor({baseUrl = DEFAULT_BASE_URL, getCredentials, userAgent = 'outage-schedule'}) {
        this._baseUrl = baseUrl.replace(/\/+$/, '');
        this._getCredentials = getCredentials;
        this._session = new Soup.Session({timeout: 30, user_agent: userAgent});
        this._token = null;
        this._tokenExpires = 0;
    }

    set baseUrl(url) {
        this._baseUrl = url.replace(/\/+$/, '');
        this.forgetToken();
    }

    forgetToken() {
        this._token = null;
        this._tokenExpires = 0;
    }

    abort() {
        this._session.abort();
    }

    async _send(message, cancellable) {
        let bytes;
        try {
            bytes = await this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            throw new ApiError(e.message);
        }
        return {status: message.get_status(), text: decode(bytes)};
    }

    async _fetchToken(cancellable) {
        const creds = await this._getCredentials();
        if (!creds?.clientId || !creds?.clientSecret)
            throw new ApiError('no API credentials', -1);
        const form = Soup.form_encode_hash({grant_type: 'client_credentials'});
        const message = Soup.Message.new_from_encoded_form('POST', `${this._baseUrl}/oauth2/token`, form);
        const basic = GLib.base64_encode(new TextEncoder().encode(`${creds.clientId}:${creds.clientSecret}`));
        message.get_request_headers().replace('Authorization', `Basic ${basic}`);
        message.get_request_headers().replace('Accept', 'application/json');
        const {status, text} = await this._send(message, cancellable);
        if (status !== 200)
            throw new ApiError(`token: HTTP ${status}${bodyError(text) ? ` (${bodyError(text)})` : ''}`, status);
        let json;
        try {
            json = JSON.parse(text);
        } catch {
            throw new ApiError('token: response is not JSON', status);
        }
        if (typeof json.access_token !== 'string' || !json.access_token)
            throw new ApiError('token: no access_token in the response', status);
        const lifetime = Number(json.expires_in) > 0 ? Number(json.expires_in) : 600;
        this._token = json.access_token;
        this._tokenExpires = GLib.get_monotonic_time() / 1e6 + lifetime - TOKEN_MARGIN_SEC;
        return this._token;
    }

    _tokenFor(cancellable) {
        if (this._token && GLib.get_monotonic_time() / 1e6 < this._tokenExpires)
            return Promise.resolve(this._token);
        return this._fetchToken(cancellable);
    }

    // The schedule of a region ("code" or "code:operator"), parsed JSON.
    // A 401 with a cached token gets one retry with a fresh token.
    async schedule(regionId, cancellable = null) {
        const {region, operator} = splitRegion(regionId);
        let url = `${this._baseUrl}/v1/schedules/${encodeURIComponent(region)}`;
        if (operator)
            url += `?operator=${encodeURIComponent(operator)}`;
        for (let attempt = 0; ; attempt++) {
            const cached = Boolean(this._token);
            // eslint-disable-next-line no-await-in-loop -- at most one retry
            const token = await this._tokenFor(cancellable);
            const message = Soup.Message.new('GET', url);
            message.get_request_headers().replace('Authorization', `Bearer ${token}`);
            message.get_request_headers().replace('Accept', 'application/json');
            // eslint-disable-next-line no-await-in-loop -- at most one retry
            const {status, text} = await this._send(message, cancellable);
            if (status === 401 && cached && attempt === 0) {
                this.forgetToken();
                continue;
            }
            if (status === 403 && bodyError(text).startsWith('insufficient_scope'))
                throw new ApiError('this API key has no access to this region', status);
            if (status !== 200)
                throw new ApiError(`HTTP ${status}${bodyError(text) ? ` (${bodyError(text)})` : ''}`, status);
            try {
                return JSON.parse(text);
            } catch {
                throw new ApiError('response is not JSON', status);
            }
        }
    }
}

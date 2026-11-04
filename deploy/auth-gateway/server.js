'use strict';

/**
 * Epapo auth gateway.
 *
 * Bridges Énóis identity into the conference. Énóis issues opaque session tokens
 * (`enois_session` HttpOnly cookie, mirrored as `X-Session-Token`) that only the
 * Énóis backend can validate. Jitsi/Prosody, on the other hand, only understands a
 * Jitsi-signed JWT. This service closes that gap:
 *
 *   1. receives the Énóis session token (from the `enois_session` cookie or the
 *      `enois_token` query param),
 *   2. asks the Énóis backend who the user is (`GET /auth/me`) over the private
 *      network — no API key, no shared secret, just the user's own session token,
 *   3. mints a short-lived JWT signed with the Prosody `app_secret` so the user
 *      joins the room as themselves (display name, email, avatar).
 *
 * Primary entry point (Énóis embeds Epapo via the External API / iframe):
 *   - `POST /auth/token`        → JSON `{ jwt, expiresAt, user }`. The Énóis server
 *     forwards the user's session token (`Authorization: Bearer` or
 *     `X-Session-Token`) and passes the returned `jwt` straight to the iframe.
 *
 * Optional redirect flow (opening Epapo as a top-level page):
 *   - `GET /auth?room=<room>`   → 302 redirect back with `?jwt=`, the shape
 *     `config.tokenAuthUrl` expects.
 *
 * There is deliberately no key in the request path: possession of a valid Énóis
 * session IS the credential. The gateway never trusts anything the caller says
 * about who they are; it only forwards the token to the source of truth.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const crypto = require('crypto');

function env(name, fallback) {
    const value = process.env[name];

    return value === undefined || value === '' ? fallback : value;
}

function required(name) {
    const value = env(name);

    if (!value) {
        // Fail loud at boot: a gateway without these is either a security hole
        // (no signing key) or useless (no identity provider).
        throw new Error(`Missing required environment variable: ${name}`);
    }

    return value;
}

const CONFIG = {
    port: Number(env('EPAPO_AUTH_PORT', '8090')),
    host: env('EPAPO_AUTH_HOST', '0.0.0.0'),

    // Énóis backend base URL reachable on the private subnet (e.g. http://10.0.0.5:8081/api).
    enoisBaseUrl: required('ENOIS_BACKEND_URL').replace(/\/+$/, ''),

    // Jitsi JWT signing. Must match Prosody's `app_id` / `app_secret` (mod_auth_token).
    jwtAppId: required('JITSI_APP_ID'),
    jwtAppSecret: required('JITSI_APP_SECRET'),
    jwtIssuer: env('JITSI_JWT_ISSUER', 'epapo'),
    jwtAudience: env('JITSI_JWT_AUDIENCE', 'jitsi'),
    jwtTtlSeconds: Number(env('JITSI_JWT_TTL_SECONDS', '3600')),

    // Where to send the browser after minting the token (the meeting origin).
    // Defaults to the request Host, which is the same vhost serving this gateway.
    publicBaseUrl: env('EPAPO_PUBLIC_BASE_URL', ''),

    // Shared secret the web app uses to call `POST /auth/token` server-to-server.
    // Optional: when empty the endpoint requires the session cookie instead.
    internalToken: env('EPAPO_INTERNAL_TOKEN', ''),

    // Only these origins may call the JSON endpoint from a browser.
    allowedOrigins: env('EPAPO_ALLOWED_ORIGINS', '')
        .split(',').map(origin => origin.trim()).filter(Boolean),

    // How long to cache a validated session (seconds). Short: sessions can be revoked.
    sessionCacheTtlSeconds: Number(env('ENOIS_SESSION_CACHE_TTL_SECONDS', '30')),
    enoisTimeoutMs: Number(env('ENOIS_TIMEOUT_MS', '5000'))
};

const SESSION_COOKIE = 'enois_session';
const SESSION_HEADER = 'X-Session-Token';

// ---------------------------------------------------------------------------
// Session validation (Énóis backend as the source of truth)
// ---------------------------------------------------------------------------

const sessionCache = new Map();

function cacheGet(token) {
    const hit = sessionCache.get(token);

    if (!hit) {
        return undefined;
    }

    if (hit.expiresAt <= Date.now()) {
        sessionCache.delete(token);

        return undefined;
    }

    return hit.user;
}

function cacheSet(token, user) {
    sessionCache.set(token, { user, expiresAt: Date.now() + (CONFIG.sessionCacheTtlSeconds * 1000) });

    // Bound memory under token churn. The map is small; trim opportunistically.
    if (sessionCache.size > 5000) {
        const now = Date.now();

        for (const [key, value] of sessionCache) {
            if (value.expiresAt <= now) {
                sessionCache.delete(key);
            }
        }
    }
}

/**
 * Resolves an Énóis session token to a user profile by asking the backend.
 * Returns `null` for an invalid/expired session; throws on backend errors so the
 * caller can distinguish "not logged in" from "cannot verify right now".
 */
function fetchEnoisUser(token) {
    const cached = cacheGet(token);

    if (cached) {
        return Promise.resolve(cached);
    }

    const url = new URL(`${CONFIG.enoisBaseUrl}/auth/me`);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        const request = client.request(url, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                [SESSION_HEADER]: token
            },
            timeout: CONFIG.enoisTimeoutMs
        }, response => {
            let body = '';

            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => {
                if (response.statusCode === 401 || response.statusCode === 403) {
                    resolve(null);

                    return;
                }
                if (response.statusCode !== 200) {
                    reject(new Error(`Énóis backend returned ${response.statusCode}`));

                    return;
                }
                try {
                    const user = JSON.parse(body);

                    cacheSet(token, user);
                    resolve(user);
                } catch (error) {
                    reject(new Error(`Invalid JSON from Énóis backend: ${error.message}`));
                }
            });
        });

        request.on('timeout', () => {
            request.destroy(new Error('Énóis backend timed out'));
        });
        request.on('error', reject);
        request.end();
    });
}

// ---------------------------------------------------------------------------
// JWT minting (HS256, same contract as Prosody mod_auth_token)
// ---------------------------------------------------------------------------

function base64url(input) {
    return Buffer.from(input)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function signJwt(payload) {
    const header = { alg: 'HS256', typ: 'JWT' };
    const encodedHeader = base64url(JSON.stringify(header));
    const encodedPayload = base64url(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = crypto
        .createHmac('sha256', CONFIG.jwtAppSecret)
        .update(signingInput)
        .digest('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    return `${signingInput}.${signature}`;
}

function mintJwt(user, room) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        aud: CONFIG.jwtAudience,
        iss: CONFIG.jwtIssuer,
        sub: user.id,
        room: `*`,
        nbf: now - 10,
        exp: now + CONFIG.jwtTtlSeconds,
        context: {
            user: {
                id: user.id,
                name: user.name || user.username || user.id,
                email: user.email,
                avatar: user.avatarUrl || user.avatar,
                moderator: false
            }
        }
    };

    if (room) {
        payload.room = room;
    }

    return { jwt: signJwt(payload), expiresAt: new Date((now + CONFIG.jwtTtlSeconds) * 1000).toISOString() };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function parseCookies(cookieHeader) {
    const result = {};

    if (!cookieHeader) {
        return result;
    }
    for (const part of cookieHeader.split(';')) {
        const index = part.indexOf('=');

        if (index === -1) {
            continue;
        }
        result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }

    return result;
}

function bearerToken(request) {
    const auth = request.headers.authorization;

    if (auth && auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice(7).trim();
    }

    return null;
}

function extractToken(request, url) {
    const fromQuery = url.searchParams.get('enois_token');

    if (fromQuery) {
        return fromQuery;
    }

    const header = request.headers[SESSION_HEADER.toLowerCase()];

    if (header) {
        return header;
    }

    const bearer = bearerToken(request);

    if (bearer) {
        return bearer;
    }

    const cookies = parseCookies(request.headers.cookie);

    return cookies[SESSION_COOKIE] || null;
}

function applyCors(request, response) {
    const origin = request.headers.origin;

    if (origin && CONFIG.allowedOrigins.includes(origin)) {
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Credentials', 'true');
        response.setHeader('Vary', 'Origin');
    }
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', `Content-Type, Authorization, X-Enois-Session, ${SESSION_HEADER}`);
}

function sendJson(response, status, payload) {
    const body = JSON.stringify(payload);

    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body)
    });
    response.end(body);
}

function publicBase(request) {
    if (CONFIG.publicBaseUrl) {
        return CONFIG.publicBaseUrl.replace(/\/+$/, '');
    }
    const proto = request.headers['x-forwarded-proto'] || 'https';
    const host = request.headers['x-forwarded-host'] || request.headers.host || 'localhost';

    return `${proto}://${host}`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function handleTokenAuth(request, response, url) {
    const room = url.searchParams.get('room');
    const token = extractToken(request, url);

    if (!token) {
        sendJson(response, 401, { error: 'unauthenticated', message: 'Énóis session token not provided.' });

        return;
    }

    let user;

    try {
        user = await fetchEnoisUser(token);
    } catch (error) {
        sendJson(response, 502, { error: 'identity_provider_unavailable', message: error.message });

        return;
    }

    if (!user) {
        sendJson(response, 401, { error: 'unauthenticated', message: 'Énóis session is invalid or expired.' });

        return;
    }

    const { jwt, expiresAt } = mintJwt(user, room);

    // tokenAuthUrl flow: bounce the browser back into the meeting carrying the JWT.
    if (url.pathname === '/auth' && room) {
        const target = new URL(`${publicBase(request)}/${room}`);

        target.searchParams.set('jwt', jwt);
        response.writeHead(302, { 'Location': target.toString(), 'Cache-Control': 'no-store' });
        response.end();

        return;
    }

    sendJson(response, 200, { jwt, expiresAt, user: { id: user.id, name: user.name, email: user.email } });
}

async function handleTokenApi(request, response) {
    // Optional shared secret for server-to-server callers.
    if (CONFIG.internalToken && request.headers['x-epapo-internal'] !== CONFIG.internalToken) {
        sendJson(response, 403, { error: 'forbidden' });

        return;
    }

    const token = request.headers['x-enois-session']
        || request.headers[SESSION_HEADER.toLowerCase()]
        || bearerToken(request);
    const room = request.headers['x-epapo-room'];

    if (!token) {
        sendJson(response, 401, { error: 'unauthenticated' });

        return;
    }

    let user;

    try {
        user = await fetchEnoisUser(String(token));
    } catch (error) {
        sendJson(response, 502, { error: 'identity_provider_unavailable', message: error.message });

        return;
    }
    if (!user) {
        sendJson(response, 401, { error: 'unauthenticated' });

        return;
    }
    sendJson(response, 200, mintJwt(user, room));
}

function handler(request, response) {
    const url = new URL(request.url, publicBase(request));

    applyCors(request, response);

    if (request.method === 'OPTIONS') {
        response.writeHead(204);
        response.end();

        return;
    }

    if (url.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok' });

        return;
    }

    if (request.method === 'GET' && url.pathname === '/auth') {
        handleTokenAuth(request, response, url).catch(error => sendJson(response, 500, { error: error.message }));

        return;
    }

    if (request.method === 'POST' && url.pathname === '/auth/token') {
        handleTokenApi(request, response).catch(error => sendJson(response, 500, { error: error.message }));

        return;
    }

    sendJson(response, 404, { error: 'not_found' });
}

if (require.main === module) {
    const server = http.createServer(handler);

    server.listen(CONFIG.port, CONFIG.host, () => {
        // eslint-disable-next-line no-console
        console.log(`epapo-auth-gateway listening on ${CONFIG.host}:${CONFIG.port} (idp=${CONFIG.enoisBaseUrl})`);
    });
}

module.exports = {
    handler,
    mintJwt,
    fetchEnoisUser
};

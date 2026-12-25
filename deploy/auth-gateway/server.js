'use strict';

/**
 * Epapo auth gateway.
 *
 * Closes the gap between Énóis identity and the JWT that Prosody
 * (`mod_auth_token`) understands. The gateway alone holds the Prosody signing
 * secret; the Énóis application never sees it and the browser only ever gets the
 * finished token.
 *
 * Flow for one entry:
 *
 *   1. the Énóis backend — the only caller — asks for a token with the shared
 *      `EPAPO_INTERNAL_TOKEN` and either `{ callId, userId }` (a call) or
 *      `{ sessionId, userId }` (a mentoring session);
 *   2. the gateway asks Énóis whether that person may enter, over the private
 *      network — `POST /calls/{callId}/gateway/entry/{userId}` for a call or
 *      `POST /mentoring/{sessionId}/gateway/entry/{userId}` for a mentoring
 *      session, both with `X-Enois-Authorize`, the other shared secret;
 *   3. only when Énóis answers yes does the gateway sign a JWT, and it uses the
 *      room, display name and moderator flag from that answer — never anything
 *      the caller sent.
 *
 * Consequences that are deliberate:
 *
 *   - There is no way to mint a token for "whatever room I name". A room is only
 *     reachable through a call or mentoring session Énóis says this person is part
 *     of, so knowing or guessing a room name is worth nothing.
 *   - No Énóis session token is accepted from a browser, no token is accepted in
 *     a query string (it would leak through Referer/logs), and no JWT is put in
 *     a redirect URL. The only response shape is JSON over a server-to-server
 *     call.
 *   - The two shared secrets are different: the one Énóis uses to call us cannot
 *     authorize entries, and the one that authorizes entries cannot mint tokens.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

/**
 * Reads an environment variable, treating an empty string as absent.
 *
 * @param {string} name - Variable name.
 * @param {string} [fallback] - Value used when the variable is unset or empty.
 * @returns {string|undefined} The configured value or the fallback.
 */
function env(name, fallback) {
    const value = process.env[name];

    return value === undefined || value === '' ? fallback : value;
}

/**
 * Reads an environment variable that the gateway cannot run without.
 *
 * @param {string} name - Variable name.
 * @returns {string} The configured value.
 * @throws {Error} When the variable is unset or empty.
 */
function required(name) {
    const value = env(name);

    if (!value) {
        // Fail loud at boot: a gateway without a signing key, without a source of
        // truth for authorization, or without its own caller secret is either a
        // security hole or useless.
        throw new Error(`Missing required environment variable: ${name}`);
    }

    return value;
}

/**
 * Reads a PEM certificate/key that travels base64-encoded.
 *
 * The stack compose is generated from a shell heredoc, where a raw PEM would
 * break the YAML on its line breaks. Absent stays absent: a gateway without a
 * certificate keeps serving plaintext exactly as before.
 *
 * @param {string} name - Variable name.
 * @returns {string|undefined} The decoded PEM, or undefined when unset.
 */
function pemFromBase64(name) {
    const value = env(name);

    return value ? Buffer.from(value, 'base64').toString('utf8') : undefined;
}

const CONFIG = {
    port: Number(env('EPAPO_AUTH_PORT', '8090')),
    host: env('EPAPO_AUTH_HOST', '0.0.0.0'),

    // Énóis backend base URL on the private subnet (e.g. http://10.0.0.10:8081/api).
    enoisBaseUrl: required('ENOIS_BACKEND_URL').replace(/\/+$/, ''),

    // Shared secret for the Énóis authorize route. Must equal
    // rede.calls.gateway.authorize-token on the backend.
    enoisAuthorizeSecret: required('ENOIS_AUTHORIZE_SECRET'),

    // Shared secret Énóis uses to ask us for a token. Must equal
    // rede.calls.epapo.internal-token on the backend. Required: with no caller
    // secret the endpoint would mint tokens for anyone on the private network.
    internalToken: required('EPAPO_INTERNAL_TOKEN'),

    // --- Optional second target: the Énóis QA backend ----------------------
    // There is only ever one gateway process; it can serve a second Énóis
    // environment (QA, for pre-prod validation of the call/mentoring flow)
    // without a second deploy. The caller's own `X-Epapo-Internal` value is
    // the selector: whoever presents `internalTokenQa` gets authorized
    // against `enoisBaseUrlQa` with `enoisAuthorizeSecretQa`, never against
    // prod. This piggybacks on a secret the caller must already have (no new
    // spoofable header, no trust placed in source IP alone — that's still
    // enforced separately by the host's firewall). All three or none: a
    // partially-configured QA target is treated as a boot-time mistake, same
    // posture as the required() secrets above.
    internalTokenQa: env('EPAPO_INTERNAL_TOKEN_QA'),
    enoisBaseUrlQa: env('ENOIS_BACKEND_URL_QA')
        ? env('ENOIS_BACKEND_URL_QA').replace(/\/+$/, '')
        : undefined,
    enoisAuthorizeSecretQa: env('ENOIS_AUTHORIZE_SECRET_QA'),

    // Jitsi JWT signing. Must match Prosody's JWT_APP_ID / JWT_APP_SECRET.
    jwtAppId: required('JITSI_APP_ID'),
    jwtAppSecret: required('JITSI_APP_SECRET'),
    jwtIssuer: env('JITSI_JWT_ISSUER', ''),

    // `aud` must match Prosody's asap_accepted_audiences.
    jwtAudience: env('JITSI_JWT_AUDIENCE', 'jitsi'),

    // `sub` is the XMPP domain of the deployment — Prosody reads it as the
    // session's meet domain. A person id or a room name here is not what the
    // token spec expects.
    xmppDomain: required('EPAPO_XMPP_DOMAIN'),
    jwtTtlSeconds: Number(env('JITSI_JWT_TTL_SECONDS', '3600')),

    enoisTimeoutMs: Number(env('ENOIS_TIMEOUT_MS', '5000')),

    // --- Optional TLS on the same port -------------------------------------
    // The backend that consumes this gateway lives on a different host than
    // this one, with no private network between them: the token request carries
    // a server secret, so the hop has to be encrypted. A separate TLS port
    // would need its own firewall rule and its own rollout ordering; instead
    // the same listener answers both, deciding by the first byte (a TLS
    // ClientHello starts with 0x16, an HTTP method never does). Callers that
    // already speak http to this port keep working untouched.
    //
    // Certificate absent = no TLS, and the listener is the plain server it has
    // always been — a stack that never configured this cannot regress.
    tlsCert: pemFromBase64('EPAPO_AUTH_TLS_CERT'),
    tlsKey: pemFromBase64('EPAPO_AUTH_TLS_KEY')
};

{
    const qaVars = [ CONFIG.internalTokenQa, CONFIG.enoisBaseUrlQa, CONFIG.enoisAuthorizeSecretQa ];
    const qaVarsSet = qaVars.filter(Boolean).length;

    if (qaVarsSet > 0 && qaVarsSet < qaVars.length) {
        throw new Error(
            'EPAPO_INTERNAL_TOKEN_QA, ENOIS_BACKEND_URL_QA e ENOIS_AUTHORIZE_SECRET_QA '
            + 'precisam ser definidas juntas (ambiente QA incompleto é um erro de boot, '
            + 'não um fallback silencioso para prod).'
        );
    }

    // Half a certificate is a boot-time mistake, not a listener nobody can use:
    // the port would keep answering plaintext while the operator believes it
    // is encrypted.
    if (Boolean(CONFIG.tlsCert) !== Boolean(CONFIG.tlsKey)) {
        throw new Error(
            'EPAPO_AUTH_TLS_CERT e EPAPO_AUTH_TLS_KEY precisam ser definidas juntas (ou nenhuma).'
        );
    }
}

/**
 * Picks which Énóis environment a request is for, from the already-required
 * caller secret. Returns `null` when the presented secret matches neither
 * (the caller is simply unauthorized — same as before QA existed).
 */
function selectEnoisTarget(presentedInternalToken) {
    if (constantTimeEquals(presentedInternalToken, CONFIG.internalToken)) {
        return { enoisBaseUrl: CONFIG.enoisBaseUrl,
            enoisAuthorizeSecret: CONFIG.enoisAuthorizeSecret };
    }
    if (CONFIG.internalTokenQa && constantTimeEquals(presentedInternalToken, CONFIG.internalTokenQa)) {
        return { enoisBaseUrl: CONFIG.enoisBaseUrlQa,
            enoisAuthorizeSecret: CONFIG.enoisAuthorizeSecretQa };
    }

    return null;
}

// ---------------------------------------------------------------------------
// Énóis authorization (the only source of truth for who enters what)
// ---------------------------------------------------------------------------

/**
 * Énóis could not answer the authorization question. Distinct from a denial:
 * the caller may retry, and no token is minted either way.
 */
class AuthorizationUnavailable extends Error {}

/**
 * Asks Énóis whether `userId` may enter the room of a call or a mentoring session,
 * and what room that is. Resolves with `{ room, state, displayName, moderator }`,
 * or `null` when Énóis answered "no". Rejects with `AuthorizationUnavailable` when
 * the backend could not answer, so the caller can tell "denied" apart from "cannot
 * verify right now".
 *
 * `kind` is `call` or `mentoring`; it only picks which Énóis route is asked.
 * `target` selects which Énóis environment is asked — `{ enoisBaseUrl,
 * enoisAuthorizeSecret }`, defaulting to prod so every existing caller
 * (and every existing test) keeps calling this exactly as before.
 */
function authorizeEntry(kind, id, userId, target = CONFIG) {
    const prefix = kind === 'mentoring' ? 'mentoring' : 'calls';
    const url = new URL(`${target.enoisBaseUrl}/${prefix}/${encodeURIComponent(id)}`
        + `/gateway/entry/${encodeURIComponent(userId)}`);
    const client = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        const request = client.request(url, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Length': 0,
                'X-Enois-Authorize': target.enoisAuthorizeSecret
            },
            timeout: CONFIG.enoisTimeoutMs
        }, response => {
            let body = '';

            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => {
                if (response.statusCode >= 500 || response.statusCode === 401
                    || response.statusCode === 503) {
                    // Énóis could not answer (5xx), refused this gateway's server credential
                    // (401 — the paired authorize secret is out of sync on one side) or has the
                    // server route disabled (503 GATEWAY_NOT_CONFIGURED). None of these is a
                    // denial: the bridge itself is broken, and reporting it as "no" would show
                    // the user "you cannot join" for a configuration error — and keep deploys
                    // green while every real entry fails. The caller may retry; no token is
                    // minted either way.
                    reject(new AuthorizationUnavailable(`Énóis authorize returned ${response.statusCode}`));

                    return;
                }
                if (response.statusCode !== 200) {
                    // Énóis answered, and the answer was no. The status carries the
                    // reason (not found, ended, not a participant) and nothing
                    // personal is kept here.
                    resolve(null);

                    return;
                }
                try {
                    const entry = JSON.parse(body);

                    if (!entry || typeof entry.room !== 'string' || entry.room.length === 0) {
                        reject(new AuthorizationUnavailable('Énóis answered without a room'));

                        return;
                    }
                    resolve({
                        room: entry.room,
                        state: String(entry.state || ''),
                        displayName: typeof entry.displayName === 'string' && entry.displayName.trim()
                            ? entry.displayName.trim()
                            : 'Participante',
                        moderator: entry.moderator === true
                    });
                } catch (error) {
                    reject(new AuthorizationUnavailable(`Invalid JSON from Énóis: ${error.message}`));
                }
            });
        });

        request.on('timeout', () => {
            request.destroy(new AuthorizationUnavailable('Énóis authorize timed out'));
        });
        request.on('error', error => {
            reject(error instanceof AuthorizationUnavailable
                ? error
                : new AuthorizationUnavailable(`Énóis authorize failed: ${error.code || error.message}`));
        });
        request.end();
    });
}

// ---------------------------------------------------------------------------
// JWT minting (HS256, same contract as Prosody mod_auth_token)
// ---------------------------------------------------------------------------

/**
 * Encodes a value as unpadded base64url, the encoding JWT uses.
 *
 * @param {string|Buffer} input - Value to encode.
 * @returns {string} The base64url representation.
 */
function base64url(input) {
    return Buffer.from(input)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

/**
 * Signs a JWT with HS256, the algorithm Prosody's mod_auth_token expects.
 *
 * @param {object} payload - Claims to sign.
 * @param {string} secret - Shared signing secret.
 * @returns {string} The compact serialization.
 */
function signJwt(payload, secret) {
    const header = {
        alg: 'HS256',
        typ: 'JWT'
    };
    const encodedHeader = base64url(JSON.stringify(header));
    const encodedPayload = base64url(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = crypto
        .createHmac('sha256', secret)
        .update(signingInput)
        .digest('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');

    return `${signingInput}.${signature}`;
}

/**
 * Jitsi claims for one authorized entry.
 *
 * `sub` is the XMPP domain (Prosody reads it as the session's meet domain);
 * `room` pins the token to exactly this call's room; `features` belongs inside
 * `context` as a sibling of `user` — nesting it under `user` silently degrades
 * the permission model. Recording stays off: this platform never records by
 * default.
 */
function buildClaims(entry, userId, nowSeconds = Math.floor(Date.now() / 1000)) {
    return {
        aud: CONFIG.jwtAudience,
        iss: CONFIG.jwtIssuer || CONFIG.jwtAppId,
        sub: CONFIG.xmppDomain,
        room: entry.room,
        nbf: nowSeconds - 10,
        exp: nowSeconds + CONFIG.jwtTtlSeconds,
        context: {
            user: {
                id: userId,
                name: entry.displayName,
                moderator: entry.moderator === true
            },
            features: {
                recording: false,
                livestreaming: false,
                'outbound-call': false,
                transcription: false
            },
            room: {
                regex: false
            }
        }
    };
}

/**
 * Builds the claims for one authorized entry and signs them.
 *
 * @param {object} entry - The authorization answer from Énóis.
 * @param {string} userId - Person the token is for.
 * @param {number} [nowSeconds] - Current time, for tests.
 * @returns {{ jwt: string, room: string, expiresAt: string }} The token and its room.
 */
function mintJwt(entry, userId, nowSeconds) {
    const claims = buildClaims(entry, userId, nowSeconds);

    return {
        jwt: signJwt(claims, CONFIG.jwtAppSecret),
        room: entry.room,
        expiresAt: new Date(claims.exp * 1000).toISOString()
    };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/**
 * Compares two secrets without leaking their contents through timing.
 *
 * @param {string} presented - Secret the caller sent.
 * @param {string} expected - Secret we hold.
 * @returns {boolean} Whether they are equal.
 */
function constantTimeEquals(presented, expected) {
    if (typeof presented !== 'string' || !presented) {
        return false;
    }
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(expected, 'utf8');

    if (a.length !== b.length) {
        return false;
    }

    return crypto.timingSafeEqual(a, b);
}

/**
 * Writes a JSON response that no cache may keep.
 *
 * @param {import('http').ServerResponse} response - Response to write to.
 * @param {number} status - HTTP status code.
 * @param {object} payload - Body to serialize.
 * @returns {void}
 */
function sendJson(response, status, payload) {
    const body = JSON.stringify(payload);

    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body)
    });
    response.end(body);
}

/**
 * Reads a request body, refusing anything above the limit.
 *
 * @param {import('http').IncomingMessage} request - Request to read.
 * @param {number} [limit] - Maximum accepted length in characters.
 * @returns {Promise<string>} The body.
 */
function readBody(request, limit = 4096) {
    return new Promise((resolve, reject) => {
        let body = '';

        request.setEncoding('utf8');
        request.on('data', chunk => {
            body += chunk;
            if (body.length > limit) {
                reject(new Error('body too large'));
                request.destroy();
            }
        });
        request.on('end', () => resolve(body));
        request.on('error', reject);
    });
}

/**
 * Accepts a non-empty trimmed string and rejects everything else.
 *
 * @param {unknown} value - Value from the request body.
 * @returns {string|null} The trimmed string, or null.
 */
function pickString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * Answers `POST /auth/token`: authenticate the caller, ask Énóis, mint a token.
 *
 * @param {import('http').IncomingMessage} request - Incoming request.
 * @param {import('http').ServerResponse} response - Response to write to.
 * @returns {Promise<void>} Resolves once the response is written.
 */
async function handleTokenRequest(request, response) {
    // The presented secret itself picks the environment (prod or QA, when
    // configured) — no new header, no trust in source IP. Wrong or missing
    // secret and right secret for the wrong environment look identical to
    // the caller: both are `unauthorized`.
    const target = selectEnoisTarget(request.headers['x-epapo-internal']);

    if (!target) {
        sendJson(response, 401, { error: 'unauthorized' });

        return;
    }

    let body;

    try {
        body = await readBody(request);
    } catch (error) {
        sendJson(response, 413, { error: 'payload_too_large' });

        return;
    }

    let parsed;

    try {
        parsed = body ? JSON.parse(body) : {};
    } catch (error) {
        sendJson(response, 400, { error: 'invalid_json' });

        return;
    }

    // Two kinds of room, one token route. Exactly one of the ids must be present:
    // a request carrying both is ambiguous, and ambiguous is refused.
    const callId = pickString(parsed.callId);
    const sessionId = pickString(parsed.sessionId);
    const userId = pickString(parsed.userId);

    if (!userId || (callId === null) === (sessionId === null)) {
        sendJson(response, 400, {
            error: 'invalid_request',
            message: 'userId and exactly one of callId or sessionId are required.'
        });

        return;
    }

    let entry;

    try {
        entry = callId
            ? await authorizeEntry('call', callId, userId, target)
            : await authorizeEntry('mentoring', sessionId, userId, target);
    } catch (error) {
        sendJson(response, 502, { error: 'authorization_unavailable' });

        return;
    }

    if (!entry) {
        // Énóis said no (or the room does not exist / already ended).
        sendJson(response, 403, { error: 'entry_denied' });

        return;
    }

    const { jwt, room, expiresAt } = mintJwt(entry, userId);

    sendJson(response, 200, {
        jwt,
        room,
        expiresAt
    });
}

/**
 * Routes one request. Everything that is not a known route answers 404.
 *
 * @param {import('http').IncomingMessage} request - Incoming request.
 * @param {import('http').ServerResponse} response - Response to write to.
 * @returns {void}
 */
function handler(request, response) {
    const url = new URL(request.url, 'http://localhost');

    if (request.method === 'GET' && url.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok' });

        return;
    }

    if (request.method === 'OPTIONS') {
        // No browser calls this gateway; there is no CORS surface to open.
        response.writeHead(204);
        response.end();

        return;
    }

    if (request.method === 'POST' && url.pathname === '/auth/token') {
        handleTokenRequest(request, response)
            .catch(() => sendJson(response, 500, { error: 'internal_error' }));

        return;
    }

    sendJson(response, 404, { error: 'not_found' });
}

/**
 * Creates the gateway HTTP server without starting it.
 *
 * @returns {import('http').Server} The server.
 */
function createServer() {
    return http.createServer(handler);
}

/**
 * Creates the listener that serves both plaintext and TLS on one port.
 *
 * The first byte decides: a TLS ClientHello opens with the record type `0x16`
 * and an HTTP request never does, so the socket is handed to a `TLSSocket` or
 * to the plain server as-is. Bytes read while deciding are pushed back, so
 * neither path sees a shortened request.
 *
 * Without a certificate this is exactly the plain server `createServer()`
 * returns.
 *
 * @returns {import('net').Server|import('http').Server} The listener.
 */
function createListener() {
    const httpServer = createServer();

    if (!CONFIG.tlsCert || !CONFIG.tlsKey) {
        return httpServer;
    }

    const context = tls.createSecureContext({ cert: CONFIG.tlsCert,
        key: CONFIG.tlsKey });

    const listener = net.createServer(socket => {
        // Só a fase de decisão tem prazo: um socket que conecta e não manda nada
        // não pode ficar pendurado. Depois de entregue, quem manda no timeout é o
        // servidor HTTP (que também cuida de keep-alive).
        socket.setTimeout(30000, () => socket.destroy());

        socket.once('data', chunk => {
            socket.setTimeout(0);
            socket.pause();
            socket.unshift(chunk);

            if (chunk[0] === 0x16) {
                const secureSocket = new tls.TLSSocket(socket, { isServer: true,
                    secureContext: context });

                secureSocket.on('error', () => secureSocket.destroy());
                httpServer.emit('connection', secureSocket);
            } else {
                httpServer.emit('connection', socket);
            }

            process.nextTick(() => socket.resume());
        });
    });

    listener.on('close', () => httpServer.close());

    return listener;
}

if (require.main === module) {
    const server = createListener();

    server.listen(CONFIG.port, CONFIG.host, () => {
        // eslint-disable-next-line no-console
        console.log(`epapo-auth-gateway listening on ${CONFIG.host}:${CONFIG.port} (authorize=${CONFIG.enoisBaseUrl}`
            + `${CONFIG.enoisBaseUrlQa ? `, qa=${CONFIG.enoisBaseUrlQa}` : ''}`
            + `${CONFIG.tlsCert ? ', tls=on' : ', tls=off'})`);
    });
}

module.exports = {
    handler,
    createServer,
    createListener,
    mintJwt,
    buildClaims,
    authorizeEntry,
    signJwt,
    constantTimeEquals,
    selectEnoisTarget,
    CONFIG
};

'use strict';

/**
 * Tests for the Epapo auth gateway.
 *
 * Run with: node --test deploy/auth-gateway/
 *
 * These are unit tests over the real HTTP handler with a real local Énóis stub.
 * They prove the contract between the two sides: a token only comes out after
 * Énóis authorizes the entry, the claims match what Prosody expects, and every
 * path that cannot authorize fails closed. They do NOT prove media flows — that
 * needs the live stack and a browser (see deploy/README.md).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');

const BRIDGE = `ponte-${crypto.randomBytes(8).toString('hex')}`;
const INTERNAL = `interno-${crypto.randomBytes(8).toString('hex')}`;
const APP_SECRET = crypto.randomBytes(32).toString('hex');

process.env.ENOIS_BACKEND_URL = 'http://127.0.0.1:0';
process.env.ENOIS_AUTHORIZE_SECRET = BRIDGE;
process.env.EPAPO_INTERNAL_TOKEN = INTERNAL;
process.env.JITSI_APP_ID = 'epapo';
process.env.JITSI_APP_SECRET = APP_SECRET;
process.env.JITSI_JWT_AUDIENCE = 'jitsi';
process.env.EPAPO_XMPP_DOMAIN = 'meet.example.test';
process.env.JITSI_JWT_TTL_SECONDS = '600';

const gateway = require('./server.js');

// ---------------------------------------------------------------------------
// Énóis stub
// ---------------------------------------------------------------------------

/** Requests the stub Énóis received, newest last. */
const enoisCalls = [];

/** What the stub answers, by path suffix. Overridden per test. */
let enoisResponse = { status: 200,
    body: { room: 'sala-autorizada',
        state: 'ACTIVE',
        displayName: 'Fulano',
        moderator: true } };

const enoisServer = http.createServer((request, response) => {
    let body = '';

    request.setEncoding('utf8');
    request.on('data', chunk => {
        body += chunk;
    });
    request.on('end', () => {
        enoisCalls.push({ path: request.url,
            method: request.method,
            headers: request.headers,
            body });
        const { status, body: payload } = enoisResponse;

        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
});

const gatewayServer = gateway.createServer();

let gatewayUrl;
let enoisUrl;

test.before(async () => {
    await new Promise(resolve => enoisServer.listen(0, '127.0.0.1', resolve));
    enoisUrl = `http://127.0.0.1:${enoisServer.address().port}`;

    // The module read the env at require time; point it at the real port now.
    gateway.CONFIG.enoisBaseUrl = enoisUrl;
    await new Promise(resolve => gatewayServer.listen(0, '127.0.0.1', resolve));
    gatewayUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
});

test.after(async () => {
    await new Promise(resolve => gatewayServer.close(resolve));
    await new Promise(resolve => enoisServer.close(resolve));
});

/**
 * Clears the recorded calls and sets what the stub answers next.
 *
 * @param {object} [next] - Response the stub should give.
 * @returns {void}
 */
function resetEnois(next) {
    enoisCalls.length = 0;
    enoisResponse = next || {
        status: 200,
        body: { room: 'sala-autorizada',
            state: 'ACTIVE',
            displayName: 'Fulano',
            moderator: true }
    };
}

/**
 * Sends a POST to the gateway under test.
 *
 * @param {string} path - Path to call.
 * @param {object} headers - Extra headers.
 * @param {object} [body] - JSON body, omitted when undefined.
 * @returns {Promise<Response>} The gateway's answer.
 */
function post(path, headers, body) {
    return fetch(`${gatewayUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
            ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

/**
 * Splits a JWT into its parts without verifying it.
 *
 * @param {string} jwt - Compact serialization.
 * @returns {{ header: object, claims: object, signature: string }} The parts.
 */
function decode(jwt) {
    const [ header, payload ] = jwt.split('.');

    return {
        header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
        claims: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
        signature: jwt.split('.')[2]
    };
}

/**
 * Recomputes the signature the gateway should have produced.
 *
 * @param {string} jwt - Compact serialization.
 * @returns {string} The expected base64url signature.
 */
function expectedSignature(jwt) {
    const input = jwt.split('.')
        .slice(0, 2)
        .join('.');

    return crypto.createHmac('sha256', APP_SECRET).update(input)
        .digest('base64url');
}

// ---------------------------------------------------------------------------
// Authorization gate
// ---------------------------------------------------------------------------

test('sem o segredo de chamador não emite token e nem consulta o Énóis', async () => {
    resetEnois();
    const response = await post('/auth/token', {}, { callId: 'call-1',
        userId: 'user-1' });

    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'unauthorized');
    assert.equal(enoisCalls.length, 0);
});

test('segredo de chamador errado é recusado', async () => {
    resetEnois();
    const response = await post('/auth/token', { 'X-Epapo-Internal': `${INTERNAL}x` },
        { callId: 'call-1',
            userId: 'user-1' });

    assert.equal(response.status, 401);
    assert.equal(enoisCalls.length, 0);
});

test('sala no corpo não é aceita: só callId e userId', async () => {
    resetEnois();
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL }, { room: 'sala-inventada' });

    assert.equal(response.status, 400);
    assert.equal(enoisCalls.length, 0);
});

test('Énóis recusando a entrada não vira token', async () => {
    resetEnois({ status: 403,
        body: { code: 'NOT_PARTICIPANT' } });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            userId: 'intruso' });

    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'entry_denied');
});

test('Énóis fora do ar vira 502, não token', async () => {
    resetEnois({ status: 500,
        body: { code: 'BOOM' } });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            userId: 'user-1' });

    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, 'authorization_unavailable');
});

test('Énóis respondendo sem sala é falha, não sala em branco', async () => {
    resetEnois({ status: 200,
        body: { callId: 'call-1',
            state: 'ACTIVE' } });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            userId: 'user-1' });

    assert.equal(response.status, 502);
});

test('a consulta ao Énóis leva o segredo da ponte e o caminho do usuário', async () => {
    resetEnois();
    await post('/auth/token', { 'X-Epapo-Internal': INTERNAL }, { callId: 'call-abc',
        userId: 'user-xyz' });

    assert.equal(enoisCalls.length, 1);
    const call = enoisCalls[0];

    assert.equal(call.method, 'POST');
    assert.equal(call.path, '/calls/call-abc/gateway/entry/user-xyz');
    assert.equal(call.headers['x-enois-authorize'], BRIDGE);
});

// ---------------------------------------------------------------------------
// Mentoring sessions
// ---------------------------------------------------------------------------

test('sessão de mentoria consulta a rota de mentoria do Énóis', async () => {
    resetEnois({
        status: 200,
        body: { room: 'rede-mentoria-abc',
            state: 'SCHEDULED',
            displayName: 'Mentor',
            moderator: true }
    });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { sessionId: 'mentor_session_1',
            userId: 'user-1' });
    const body = await response.json();
    const { claims } = decode(body.jwt);

    assert.equal(response.status, 200);
    assert.equal(enoisCalls.length, 1);
    assert.equal(enoisCalls[0].path, '/mentoring/mentor_session_1/gateway/entry/user-1');
    assert.equal(enoisCalls[0].headers['x-enois-authorize'], BRIDGE);
    assert.equal(claims.room, 'rede-mentoria-abc');
});

test('callId e sessionId juntos são ambíguos e recusados', async () => {
    resetEnois();
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            sessionId: 'sess-1',
            userId: 'user-1' });

    assert.equal(response.status, 400);
    assert.equal(enoisCalls.length, 0);
});

test('nem callId nem sessionId é recusado', async () => {
    resetEnois();
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL }, { userId: 'user-1' });

    assert.equal(response.status, 400);
    assert.equal(enoisCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

test('token assinado com os claims que o Prosody espera', async () => {
    resetEnois();
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            userId: 'user-1' });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.room, 'sala-autorizada');

    const { header, claims, signature } = decode(body.jwt);

    assert.equal(header.alg, 'HS256');
    assert.equal(signature, expectedSignature(body.jwt));
    assert.equal(claims.aud, 'jitsi');
    assert.equal(claims.iss, 'epapo');

    // sub é o domínio XMPP, não a pessoa nem a sala.
    assert.equal(claims.sub, 'meet.example.test');
    assert.equal(claims.room, 'sala-autorizada');
    assert.equal(claims.context.user.id, 'user-1');
    assert.equal(claims.context.user.name, 'Fulano');
    assert.equal(claims.context.user.moderator, true);

    // features é irmão de user dentro de context.
    assert.equal(claims.context.features.recording, false);
    assert.equal(claims.context.features.livestreaming, false);
    assert.equal(claims.context.room.regex, false);
    assert.ok(claims.exp > claims.nbf);
    assert.ok(claims.exp > Math.floor(Date.now() / 1000));
});

test('nome e moderação vêm do Énóis, não de quem pediu', async () => {
    resetEnois({
        status: 200,
        body: { room: 'sala-do-enois',
            state: 'ACTIVE',
            displayName: 'Nome Verdadeiro',
            moderator: false }
    });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL }, {
        callId: 'call-1',
        userId: 'user-1',
        displayName: 'Nome Inventado',
        moderator: true,
        room: 'sala-inventada'
    });
    const { claims } = decode((await response.json()).jwt);

    assert.equal(claims.room, 'sala-do-enois');
    assert.equal(claims.context.user.name, 'Nome Verdadeiro');
    assert.equal(claims.context.user.moderator, false);
});

test('nome ausente no Énóis não deixa o participante sem nome', async () => {
    resetEnois({ status: 200,
        body: { room: 'sala',
            state: 'ACTIVE' } });
    const response = await post('/auth/token', { 'X-Epapo-Internal': INTERNAL },
        { callId: 'call-1',
            userId: 'user-1' });
    const { claims } = decode((await response.json()).jwt);

    assert.equal(claims.context.user.name, 'Participante');
    assert.equal(claims.context.user.moderator, false);
});

// ---------------------------------------------------------------------------
// Superfície
// ---------------------------------------------------------------------------

test('a rota antiga de token por sessão não existe mais', async () => {
    resetEnois();
    const getResponse = await fetch(`${gatewayUrl}/auth?room=x&enois_token=abc`);

    assert.equal(getResponse.status, 404);
    assert.equal(enoisCalls.length, 0);
});

test('a saúde responde sem consultar o Énóis', async () => {
    resetEnois();
    const response = await fetch(`${gatewayUrl}/healthz`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
});

test('nada de CORS: navegador não tem permissão de ler a resposta', async () => {
    resetEnois();
    const response = await fetch(`${gatewayUrl}/auth/token`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://enois.ia.br' }
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('segredo vazio no boot derruba o processo em vez de abrir a porta', () => {
    const saved = process.env.EPAPO_INTERNAL_TOKEN;

    delete process.env.EPAPO_INTERNAL_TOKEN;
    delete require.cache[require.resolve('./server.js')];

    assert.throws(() => require('./server.js'), /EPAPO_INTERNAL_TOKEN/);

    process.env.EPAPO_INTERNAL_TOKEN = saved;
    delete require.cache[require.resolve('./server.js')];
});

// ---------------------------------------------------------------------------
// Segundo ambiente (QA) — roteamento pelo segredo apresentado
// ---------------------------------------------------------------------------

test('EPAPO_INTERNAL_TOKEN_QA sozinha (sem URL/segredo QA) é erro de boot, não fallback silencioso', () => {
    process.env.EPAPO_INTERNAL_TOKEN_QA = 'qa-so-o-token';
    delete require.cache[require.resolve('./server.js')];

    assert.throws(() => require('./server.js'), /EPAPO_INTERNAL_TOKEN_QA/);

    delete process.env.EPAPO_INTERNAL_TOKEN_QA;
    delete require.cache[require.resolve('./server.js')];
});

test('com ambiente QA configurado, cada segredo é roteado para seu próprio backend Énóis', async () => {
    const qaInternal = 'interno-qa-' + crypto.randomBytes(8).toString('hex');
    const qaBridge = 'ponte-qa-' + crypto.randomBytes(8).toString('hex');

    const qaCalls = [];
    const qaStub = http.createServer((request, response) => {
        qaCalls.push({ path: request.url, headers: request.headers });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
            room: 'sala-qa',
            state: 'ACTIVE',
            displayName: 'Fulano QA',
            moderator: false
        }));
    });

    await new Promise(resolve => qaStub.listen(0, '127.0.0.1', resolve));

    process.env.EPAPO_INTERNAL_TOKEN_QA = qaInternal;
    process.env.ENOIS_BACKEND_URL_QA = `http://127.0.0.1:${qaStub.address().port}`;
    process.env.ENOIS_AUTHORIZE_SECRET_QA = qaBridge;
    delete require.cache[require.resolve('./server.js')];

    const qaGateway = require('./server.js');

    // Mesmo ajuste do test.before(): o módulo lê ENOIS_BACKEND_URL no require,
    // que aqui ainda é o placeholder 'http://127.0.0.1:0'. Sem isto, o alvo de
    // prod desta instância nova do módulo fica inválido e o teste de prod abaixo
    // quebra com 502 — não por bug de roteamento, só porque ninguém reapontou
    // para a porta real do stub de prod.
    qaGateway.CONFIG.enoisBaseUrl = enoisUrl;

    const qaGatewayServer = qaGateway.createServer();

    await new Promise(resolve => qaGatewayServer.listen(0, '127.0.0.1', resolve));
    const qaGatewayUrl = `http://127.0.0.1:${qaGatewayServer.address().port}`;

    try {
        resetEnois();

        // Token de prod continua indo para o stub de prod, igual antes de existir QA.
        const prodResponse = await fetch(`${qaGatewayUrl}/auth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Epapo-Internal': INTERNAL },
            body: JSON.stringify({ callId: 'call-1', userId: 'user-1' })
        });

        assert.equal(prodResponse.status, 200);
        assert.equal((await prodResponse.json()).room, 'sala-autorizada');
        assert.equal(qaCalls.length, 0);

        // Token de QA vai para o stub de QA, com o segredo de ponte de QA — nunca o de prod.
        const qaResponse = await fetch(`${qaGatewayUrl}/auth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Epapo-Internal': qaInternal },
            body: JSON.stringify({ callId: 'call-1', userId: 'user-1' })
        });

        assert.equal(qaResponse.status, 200);
        assert.equal((await qaResponse.json()).room, 'sala-qa');
        assert.equal(qaCalls.length, 1);
        assert.equal(qaCalls[0].headers['x-enois-authorize'], qaBridge);

        // Segredo que não é nem prod nem QA continua simplesmente não autorizado.
        const badResponse = await fetch(`${qaGatewayUrl}/auth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Epapo-Internal': 'nem-prod-nem-qa' },
            body: JSON.stringify({ callId: 'call-1', userId: 'user-1' })
        });

        assert.equal(badResponse.status, 401);
    } finally {
        await new Promise(resolve => qaGatewayServer.close(resolve));
        await new Promise(resolve => qaStub.close(resolve));
        delete process.env.EPAPO_INTERNAL_TOKEN_QA;
        delete process.env.ENOIS_BACKEND_URL_QA;
        delete process.env.ENOIS_AUTHORIZE_SECRET_QA;
        delete require.cache[require.resolve('./server.js')];
    }
});

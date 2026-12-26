/**
 * Prova do build do Vercel: começa de uma árvore falsa minimamente igual à
 * saída do `make all` + arquivos do web root e confere que o site montado tem
 * os arquivos que o app pede no arranque, com os hosts gerados das variáveis
 * de ambiente e sem SSI sobrando.
 *
 * Uso: node --test deploy/vercel/build.test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO = path.resolve(new URL('../..', import.meta.url).pathname);
const BUILD = path.join(REPO, 'deploy/vercel/build.mjs');

/** Cria uma árvore com o que `make all` deixaria, mais os arquivos do web root. */
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'epapo-vercel-'));
    const put = (rel, content = 'x') => {
        const p = path.join(root, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    };
    for (const dir of ['libs', 'css', 'images', 'static', 'fonts', 'sounds', 'lang']) {
        put(`${dir}/.keep`, '');
    }
    for (const file of [
        'libs/app.bundle.min.js', 'libs/lib-jitsi-meet.min.js', 'libs/external_api.min.js',
        'css/all.css'
    ]) put(file);

    // Cópia do script e dos arquivos que ele lê, para rodar isolado do repo.
    fs.mkdirSync(path.join(root, 'deploy/vercel'), { recursive: true });
    fs.copyFileSync(BUILD, path.join(root, 'deploy/vercel/build.mjs'));
    for (const rel of [
        'deploy/runtime/config.js', 'deploy/runtime/interface_config.js',
        'resources/robots.txt', 'index.html', 'title.html', 'base.html', 'head.html', 'body.html',
        'plugin.head.html', 'fonts.html', 'manifest.json', 'pwa-worker.js', 'custom.js'
    ]) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.copyFileSync(path.join(REPO, rel), path.join(root, rel));
    }
    // Os includes de index.html que apontam para static/ precisam existir no fixture.
    for (const rel of [
        'static/welcomePageAdditionalContent.html', 'static/welcomePageAdditionalCard.html',
        'static/settingsToolbarAdditionalContent.html'
    ]) fs.copyFileSync(path.join(REPO, rel), path.join(root, rel));
    return root;
}

function build(root, env = {}) {
    execFileSync(process.execPath, ['deploy/vercel/build.mjs'], {
        cwd: root,
        env: { ...process.env, ...env },
        stdio: 'pipe'
    });
}

test('monta o site com os arquivos que o app pede no arranque', () => {
    const root = fixture();
    build(root, { EPAPO_PUBLIC_HOST: 'meet-epapo.vercel.app' });
    const out = path.join(root, 'public');
    for (const file of [
        'index.html', 'config.js', 'interface_config.js', 'epapo-runtime/config.js',
        'libs/app.bundle.min.js', 'libs/lib-jitsi-meet.min.js', 'libs/external_api.min.js',
        'css/all.css', 'custom.js', 'healthz', 'robots.txt', 'manifest.json', 'pwa-worker.js'
    ]) {
        assert.ok(fs.existsSync(path.join(out, file)), `falta ${file}`);
    }
    assert.equal(fs.readFileSync(path.join(out, 'healthz'), 'utf8').trim(), 'ok');
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.ok(!html.includes('<!--#include'), 'SSI sobrou no index.html');
    assert.ok(html.includes('libs/app.bundle.min.js'), 'o bundle não está no index.html');
});

test('gera os hosts de config a partir das variáveis de ambiente', () => {
    const root = fixture();
    build(root, {
        EPAPO_PUBLIC_HOST: 'meet-epapo.vercel.app',
        EPAPO_XMPP_DOMAIN: 'meet.enois.ia.br',
        ENOIS_ENABLED: 'true',
        EPAPO_CAPTURE_ORIGIN: 'https://enois.ia.br'
    });
    const runtime = fs.readFileSync(path.join(root, 'public/epapo-runtime/config.js'), 'utf8');
    assert.match(runtime, /config\.hosts\.domain = 'meet\.enois\.ia\.br';/);
    assert.match(runtime, /config\.hosts\.muc = 'muc\.meet\.enois\.ia\.br';/);
    assert.match(runtime, /config\.bosh = 'https:\/\/meet-epapo\.vercel\.app\/http-bind';/);
    assert.match(runtime, /config\.websocket = 'wss:\/\/meet-epapo\.vercel\.app\/xmpp-websocket';/);
    assert.match(runtime, /config\.enableUserRolesBasedOnToken = true;/);
    assert.match(runtime, /window\.EPAPO_CAPTURE_ORIGIN = 'https:\/\/enois\.ia\.br';/);
});

test('recusa host inválido e origem de captura não confiável', () => {
    const root = fixture();
    assert.throws(() => build(root, { EPAPO_PUBLIC_HOST: 'https://errado' }), /EPAPO_PUBLIC_HOST/);
    build(root, { EPAPO_PUBLIC_HOST: 'meet-epapo.vercel.app' });
    assert.ok(!fs.readFileSync(path.join(root, 'public/epapo-runtime/config.js'), 'utf8')
        .includes('EPAPO_CAPTURE_ORIGIN'));
});

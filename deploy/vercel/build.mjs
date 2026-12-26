#!/usr/bin/env node
/**
 * Monta um site estático do Epapo para o Vercel (fallback de meet.enois.ia.br).
 *
 * O runtime normal é nginx com `ssi on` + `deploy/entrypoint.sh`. O Vercel serve
 * arquivos estáticos e não tem SSI nem entrypoint, então a mesma montagem é feita
 * aqui: copia o conjunto de arquivos que o `Dockerfile.web` publica, resolve os
 * `<!--#include virtual="…" -->` na hora do build e gera `config.js` /
 * `epapo-runtime/config.js` / `interface_config.js` a partir das variáveis de
 * ambiente do projeto Vercel — as mesmas do entrypoint.
 *
 * Saída em `public/` (é o que o `vercel.json` publica).
 *
 * Uso: node deploy/vercel/build.mjs   (depois de `make all`)
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const OUT = path.join(ROOT, 'public');

const env = (name, fallback = '') => (process.env[name] ?? '').trim() || fallback;

const PUBLIC_HOST = env('EPAPO_PUBLIC_HOST', 'meet-epapo.vercel.app');
const XMPP_DOMAIN = env('EPAPO_XMPP_DOMAIN', PUBLIC_HOST);
const BOSH_PATH = env('EPAPO_BOSH_PATH', '/http-bind');
const WEBSOCKET_PATH = env('EPAPO_WEBSOCKET_PATH', '/xmpp-websocket');
const ENOIS_ENABLED = env('ENOIS_ENABLED', 'false') === 'true';
const APP_NAME = env('EPAPO_APP_NAME', 'Epapo');
const CAPTURE_ORIGIN = env('EPAPO_CAPTURE_ORIGIN', '');

if (!/^[A-Za-z0-9.-]+(:[0-9]+)?$/.test(PUBLIC_HOST)) {
    console.error(`[vercel] EPAPO_PUBLIC_HOST inválido: ${JSON.stringify(PUBLIC_HOST)}`);
    process.exit(1);
}

function copyTree(from, to) {
    if (!fs.existsSync(from)) {
        throw new Error(`fonte ausente: ${path.relative(ROOT, from)} (rode "make all" antes)`);
    }
    fs.cpSync(from, to, { recursive: true, dereference: true });
}

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function write(rel, content) {
    const dest = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
}

// --- 1. O mesmo conjunto que o Dockerfile.web publica ----------------------
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const dir of ['libs', 'css', 'images', 'static', 'fonts', 'sounds', 'lang']) {
    copyTree(path.join(ROOT, dir), path.join(OUT, dir));
}
fs.copyFileSync(path.join(ROOT, 'resources/robots.txt'), path.join(OUT, 'robots.txt'));

// --- 2. Config de runtime (mesma lógica de deploy/entrypoint.sh) -----------
function jsString(value) {
    return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, '\\n')}'`;
}

// config.js: o template do runtime, com os placeholders de SSI (subdir/subdomain)
// já vazios, como o nginx os entrega quando não há subdiretório.
const configJs = read('deploy/runtime/config.js')
    .replace(/<!--# echo var="[^"]*" default="" -->/g, '');

const runtimeLines = [
    '/* Gerado por deploy/vercel/build.mjs — não edite. */',
    "if (typeof config !== 'undefined') {",
    '    config.hosts = config.hosts || {};',
    `    config.hosts.domain = ${jsString(XMPP_DOMAIN)};`,
    `    config.hosts.muc = ${jsString(`muc.${XMPP_DOMAIN}`)};`,
    `    config.bosh = ${jsString(`https://${PUBLIC_HOST}${BOSH_PATH}`)};`,
    `    config.websocket = ${jsString(`wss://${PUBLIC_HOST}${WEBSOCKET_PATH}`)};`,
];
if (ENOIS_ENABLED) {
    runtimeLines.push('    config.enableUserRolesBasedOnToken = true;');
}
runtimeLines.push('}');
if (CAPTURE_ORIGIN) {
    if (/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(CAPTURE_ORIGIN)) {
        runtimeLines.push(`window.EPAPO_CAPTURE_ORIGIN = ${jsString(CAPTURE_ORIGIN)};`);
    } else {
        console.warn('[vercel] EPAPO_CAPTURE_ORIGIN ignorado: use scheme://host (ex.: https://enois.ia.br)');
    }
}

write('config.js', configJs);
write('epapo-runtime/config.js', runtimeLines.join('\n') + '\n');

write(
    'interface_config.js',
    read('deploy/runtime/interface_config.js').replace(
        "APP_NAME: 'Epapo'",
        `APP_NAME: ${jsString(APP_NAME)}`
    )
);

// --- 3. Arquivos soltos do web root ----------------------------------------
for (const file of [
    'title.html', 'base.html', 'head.html', 'body.html', 'plugin.head.html', 'fonts.html',
    'manifest.json', 'pwa-worker.js', 'custom.js'
]) {
    fs.copyFileSync(path.join(ROOT, file), path.join(OUT, file));
}

// Health: no nginx é `location = /healthz`; no Vercel é arquivo estático.
write('healthz', 'ok\n');

// --- 4. SSI: resolve `<!--#include virtual="…" -->` nas páginas do web root
// (o nginx faz isso em runtime; aqui o HTML final já sai montado). O conteúdo
// incluído não é reexpandido, como no nginx padrão.
const SSI_INCLUDE = /<!--#include\s+virtual="([^"]+)"\s*-->/g;

// Includes que apontam para os scripts de config trazem o conteúdo GERADO
// (o mesmo que o nginx incluiria do web root), não o arquivo do repositório.
function includedFile(include) {
    const rel = include.replace(/^\/+/, '');
    const abs = path.join(OUT, rel);
    if (!fs.existsSync(abs)) {
        throw new Error(`include sem arquivo: ${include}`);
    }
    return fs.readFileSync(abs, 'utf8');
}

function resolveSsi(html) {
    return html.replace(SSI_INCLUDE, (_, include) => includedFile(include));
}

// index.html não é copiado na etapa 3: é montado do original já resolvido.
write('index.html', resolveSsi(read('index.html')));

for (const name of fs.readdirSync(path.join(OUT, 'static'))) {
    if (!name.endsWith('.html')) continue;
    const rel = `static/${name}`;
    const html = fs.readFileSync(path.join(OUT, rel), 'utf8');
    if (html.includes('<!--#include')) {
        write(rel, resolveSsi(html));
    }
}

// --- 5. Prova rápida: arquivos críticos presentes e nenhum SSI sobrou ------
for (const file of [
    'index.html', 'config.js', 'epapo-runtime/config.js', 'interface_config.js',
    'libs/app.bundle.min.js', 'libs/lib-jitsi-meet.min.js', 'libs/external_api.min.js',
    'css/all.css', 'custom.js', 'healthz'
]) {
    if (!fs.existsSync(path.join(OUT, file))) {
        throw new Error(`saída sem ${file}`);
    }
}

const leftover = [];
(function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith('.html') && fs.readFileSync(p, 'utf8').includes('<!--#include')) {
            leftover.push(path.relative(OUT, p));
        }
    }
})(OUT);
if (leftover.length) {
    throw new Error(`SSI não resolvido em: ${leftover.join(', ')}`);
}

console.log(`[vercel] public/ pronto — host ${PUBLIC_HOST}, xmpp ${XMPP_DOMAIN}, enois ${ENOIS_ENABLED}`);

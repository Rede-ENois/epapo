# Epapo — deploy na nuvem (VPS) e integração de identidade com o Énóis

Este guia sobe o **Epapo** (fork do Jitsi Meet, já rebrandeado) numa VPS com o
**mínimo de configuração**: você só edita um arquivo `.env`. Também explica como o
Epapo passa a aceitar a **sessão nativa do Énóis** (usuário + token) sem chave de
API, com os dois serviços na mesma subnet privada e o Epapo **acessível apenas pela
rede do Énóis**.

> TL;DR: `cp deploy/.env.example deploy/.env`, preencha 4 valores, `docker compose
> -f deploy/docker-compose.yml up -d --build`. O resto é automático.

---

## 1. Como a identidade funciona (sem chave de API, sem o navegador escolher sala)

O Énóis é a fonte da verdade da conta **e** da chamada. O Jitsi/Prosody só entende
**JWT assinado por ele**, então o Epapo fecha a lacuna com um serviçinho, o **auth
gateway** (`deploy/auth-gateway`).

O Énóis **embute o Epapo via API** (iframe / External API). O fluxo é
servidor-a-servidor do começo ao fim: o navegador nunca pede sala ao Epapo.

```
Énóis backend  ──POST /auth/token──►  auth-gateway
   │  X-Epapo-Internal + { callId }
   │  ou { sessionId }, + userId                   │ POST /calls/{callId}/gateway/entry/{userId}
   │                                               │ POST /mentoring/{sessionId}/gateway/entry/{userId}
   │                                               │ (X-Enois-Authorize, subnet privada)
   │                                               ▼
   │                                          Énóis backend
   │                                          (decide e registra a entrada;
   │                                           devolve room, nome e papel)
   ▼                                               │
{ jwt, room, expiresAt }  ◄──── assina HS256 ──────┘
   │                            (JITSI_APP_SECRET)
   ▼
Énóis cria o iframe  new JitsiMeetExternalAPI('meet…', { roomName: room, jwt })
   │
   ▼
Prosody valida o JWT (mod_auth_token)
```

Pontos importantes:

- **A sala não vem do cliente.** O browser manda só `callId` — ou `sessionId`, numa
  sessão de mentoria — + `userId` ao próprio Énóis; a sala, o nome e o papel de
  moderador vêm da resposta do Énóis. Não existe "me dá um token para a sala X".
- **Duas credenciais, ambas só entre servidores:** `EPAPO_INTERNAL_TOKEN` (Énóis →
  gateway) e `ENOIS_AUTHORIZE_SECRET` (gateway → Énóis). Comparadas em tempo
  constante; faltando qualquer uma, a resposta é recusa.
- O **gateway não é público.** O edge responde `404` em `/auth`; só o backend do
  Énóis o alcança, pela rede privada (`ENOIS_BACKEND_URL`).
- O **JWT** é assinado com o mesmo `JITSI_APP_SECRET` que o Prosody usa
  (`JWT_APP_ID`/`JWT_APP_SECRET` nas imagens oficiais). Ele prende a sala, carrega
  nome e papel, e desliga gravação/transmissão.
- Sem `ENOIS_ENABLED=true`, o Epapo funciona sozinho (convidados criam salas).
- **Não há apps.** O Epapo é usado só por dentro do Énóis, embutido pela API; a
  promoção de apps da loja e a barra de download foram removidas da interface.

### O que o gateway expõe

O gateway escuta **apenas** na rede interna (`auth-gateway:8090`) e não tem rota
alcançável pelo navegador.

| Rota | Uso |
| --- | --- |
| `POST /auth/token` | **Única rota de negócio.** Recebe `{ callId, userId }` (chamada) ou `{ sessionId, userId }` (mentoria) com `X-Epapo-Internal` e devolve `{ jwt, room, expiresAt }`. |
| `GET /healthz` | Healthcheck. |
| qualquer outra | `404`. Não há redirect, nem leitura de cookie, nem token por URL. |

O contrato completo (status, erros, claims) está em
[`INTEGRACAO-ENOIS.md`](INTEGRACAO-ENOIS.md).

---

## 2. Pré-requisitos

- Uma VPS Linux (Ubuntu 22.04+ ou Debian 12+) com **Docker** e **Docker Compose v2**.
- A VPS na **mesma subnet privada** do backend do Énóis (VPC/VPN). Anote o **IP
  privado** dela (ex.: `10.0.0.20`).
- Um **hostname** (ex.: `meet.enois.ia.br`) apontando para o IP **privado** (ou para
  o balanceador interno). Como o Epapo é privado, o DNS deve ser interno.
- Portas liberadas **só na subnet privada**: `80/tcp`, `443/tcp`, `10000/udp`
  (mídia do JVB).
- O Énóis backend acessível a partir dessa VPS em `http://<ip-privado>:8081/api`.

---

## 3. Subir tudo (topologia mínima: Epapo + Jitsi no mesmo host)

```bash
# 1. Clone e entre no repositório
git clone https://github.com/Rede-ENois/epapo
cd epapo

# 2. Crie a rede privada compartilhada com o Énóis (uma vez, no host)
docker network create enois-private

# 3. Configure só o .env
cp deploy/.env.example deploy/.env
# edite deploy/.env:
#   EPAPO_PUBLIC_HOST=meet.enois.ia.br
#   EPAPO_XMPP_DOMAIN=meet.enois.ia.br
#   EPAPO_PRIVATE_IP=10.0.0.20            # IP privado DESTA VPS
#   ENOIS_BACKEND_URL=http://10.0.0.10:8081
#   ENOIS_AUTHORIZE_SECRET=$(openssl rand -hex 32)   # gateway → Énóis
#   EPAPO_INTERNAL_TOKEN=$(openssl rand -hex 32)     # Énóis → gateway
#   JITSI_APP_SECRET=$(openssl rand -hex 32)
#   JICOFO_AUTH_PASSWORD=$(openssl rand -hex 16)
#   JVB_AUTH_PASSWORD=$(openssl rand -hex 16)

# 4. Suba
docker compose -f deploy/docker-compose.yml up -d --build
```

Isso sobe: `web` (bundle Epapo), `auth-gateway`, `edge` (TLS + gate de rede),
`prosody`, `jicofo`, `jvb`. O `edge` só publica nas portas do **IP privado**.

Verificação:

```bash
docker compose -f deploy/docker-compose.yml ps
curl -k https://meet.enois.ia.br/                    # de dentro da subnet → html do Epapo
curl -ks -o /dev/null -w '%{http_code}\n' https://meet.enois.ia.br/auth/token   # → 404
docker compose -f deploy/docker-compose.yml exec auth-gateway wget -qO- http://127.0.0.1:8090/healthz  # {"status":"ok"}
```

O `/auth/token` dar `404` pela URL pública é o esperado: só o backend do Énóis
alcança o gateway, pela rede interna.

---

## 4. TLS (Let's Encrypt) para o hostname interno

Como o host é privado, use o desafio **DNS-01** (não precisa expor a 80 na
internet):

```bash
# no host, com certbot instalado
sudo certbot certonly --manual --preferred-challenges dns \
  -d meet.enois.ia.br
# copie os arquivos para deploy/certs (montado no edge)
sudo cp -L /etc/letsencrypt/live/meet.enois.ia.br/* deploy/certs/
```

Ou use um certificado interno da sua PKI. O importante é que
`deploy/certs/fullchain.pem` e `deploy/certs/privkey.pem` existam — o `edge.conf`
lê exatamente esse caminho (`/etc/letsencrypt/live/__EPAPO_HOST__/`). Ajuste o
`edge.conf` se preferir outro caminho.

> Se sua VPS só é acessível por IP privado e você não quer TLS, troque no
> `deploy/nginx/edge.conf` o bloco `listen 443 ssl` por `listen 80` e aponte
> `EPAPO_PUBLIC_HOST` para `http://…`. Para produção, prefira TLS.

---

## 5. Deixar o Epapo acessível APENAS pelo Énóis

Três camadas, todas já no repositório:

1. **Bind na interface privada.** No `docker-compose.yml` o `edge` publica
   `"${EPAPO_PRIVATE_IP}:443:443"` e `"${EPAPO_PRIVATE_IP}:80:80"` — nunca em
   `0.0.0.0`. A porta de mídia do JVB idem.
2. **Gate de IP no nginx.** `deploy/nginx/edge.conf` tem `allow` só para as faixas
   privadas (`10/8`, `172.16/12`, `192.168/16`) e `deny all;`. Requisição de fora
   da subnet morre na borda, antes de chegar no app ou no gateway.
3. **Sem exposição pública.** Nenhum outro serviço (`web`, `auth-gateway`,
   `prosody`, `jicofo`, `jvb`) tem `ports:` público — só falam pela rede Docker.

Ajuste as faixas `allow`/`set_real_ip_from` para o CIDR exato da sua VPC se quiser
ser ainda mais restrito (recomendado: só o CIDR da subnet do Énóis).

---

## 6. Topologia B — Epapo/Jitsi em VPS separadas

Se você já tem o Jitsi rodando em outra VPS da mesma subnet e só quer plugar a
identidade, rode **apenas o gateway**:

```bash
docker network create enois-private 2>/dev/null || true

docker run -d --name epapo-auth \
  --network enois-private \
  --restart unless-stopped \
  -e ENOIS_BACKEND_URL=http://10.0.0.10:8081 \
  -e ENOIS_AUTHORIZE_SECRET="$(openssl rand -hex 32)" \
  -e EPAPO_INTERNAL_TOKEN="$(openssl rand -hex 32)" \
  -e EPAPO_XMPP_DOMAIN=meet.enois.ia.br \
  -e JITSI_APP_ID=epapo \
  -e JITSI_APP_SECRET="$(openssl rand -hex 32)" \
  $(docker build -q -f deploy/Dockerfile.auth .)
```

Não publique portas (`-p`): o Énóis alcança o container pelo nome do serviço na
rede `enois-private` (`http://epapo-auth:8090`).

Depois, no Prosody **da outra VPS**:

- `mod_auth_token`: `app_id`/`app_secret` iguais ao `JITSI_APP_ID`/
  `JITSI_APP_SECRET` acima, `allow_empty_token = false`.
- `authentication = "token"`, `ENABLE_GUESTS=0`, `ENABLE_RECORDING=0`.
- `asap_accepted_issuers = { "epapo" }` e `asap_accepted_audiences = { "jitsi" }`.
- O domínio XMPP precisa ser o mesmo `EPAPO_XMPP_DOMAIN` (vai no `sub` do JWT).

O `config.js` **não** precisa de `tokenAuthUrl`: o JWT chega pelo iframe, via
External API.

O segredo `JITSI_APP_SECRET` precisa ser **o mesmo** nos dois lados; ele é o que
liga o JWT emitido pelo gateway à validação do Prosody.

---

## 7. Topologia C — Traefik em host separado (produção Énóis real)

Esta é a topologia que **realmente roda em produção** para `meet.enois.ia.br`.
Diferente das topologias A/B acima, aqui o TLS/reverse-proxy **não é o `edge`
nginx do repositório** — é o **Traefik** que já existe em `docker-prod3`, e o
Epapo roda num terceiro host (`enois-node3`), separado tanto do Traefik quanto
do backend do Énóis (`enois-node2`). Não há `enois-private` nem rede Docker
compartilhada entre hosts: cada serviço cross-host fala por **porta publicada
+ UFW restrito ao IP de origem exato**.

```
Browser (internet pública)
   │  HTTPS /, /http-bind, /xmpp-websocket           UDP 10000 (mídia)
   ▼                                                      │
Traefik (docker-prod3) ──HTTP──► enois-node3:8120 (web)   │
                        ──HTTP──► enois-node3:8121 (prosody) │
                                                            ▼
                                                   enois-node3:10000/udp (jvb, público)

enois-node2 (backend Énóis, prod) ┐
docker-prod4 (backend Énóis, QA)  ┴──TLS──► enois-node3:8122 (auth-gateway)
                                    (um par de segredos por ambiente; UFW restrito)
```

A porta `8122` serve **TLS e HTTP na mesma porta**: o primeiro byte decide
(`0x16` é ClientHello). Prod continua em `http` (backward-compatible) e a QA usa
`https` — o mesmo container atende os dois. O certificado é o par
`EPAPO_AUTH_TLS_CERT`/`EPAPO_AUTH_TLS_KEY`; sem ele o gateway sobe em texto claro,
como antes. O CA vai na imagem do backend (`EPAPO_GATEWAY_CA_B64`), porque o
JDK lê o próprio `cacerts` e `update-ca-certificates` não o alcança.

Por que esta topologia e não o `edge`/A:

- O `edge.conf` deste repo faz **allow só de subnet privada** — mas aqui o
  Epapo precisa ser alcançável pelo **navegador do usuário final na internet
  pública** (mídia JVB e sinalização XMPP não passam pelo backend do Énóis).
  Só `/auth/token` no `auth-gateway` continua privado.
- `docker-prod3` já tem Traefik operando outros domínios do Énóis/B7cloud; reaproveitar
  evita um segundo ponto de TLS/cert management.
- `enois-node3` e `docker-prod3` são hosts diferentes → não dá para usar uma rede
  Docker bridge comum. Cada serviço cross-host publica porta no host e o outro
  lado é restrito por IP de origem via `ufw`.

### 7.1. `docker-compose.yml` desta topologia

O `edge` **não é usado**. `web`, `prosody` e `auth-gateway` publicam porta
direto no host (ver `deploy/docker-compose.yml`):

| Serviço | Porta publicada (host) | Alcançável por | Protege com |
| --- | --- | --- | --- |
| `web` | `EPAPO_WEB_PORT` (padrão `8120`) → `80` | Traefik (docker-prod3) | `ufw` restrito ao IP do Traefik |
| `prosody` | `EPAPO_XMPP_PORT` (padrão `8121`) → `5280` | Traefik (docker-prod3), que expõe `/http-bind` e `/xmpp-websocket` | `ufw` restrito ao IP do Traefik |
| `auth-gateway` | `EPAPO_AUTH_PORT` (padrão `8122`) → `8090` | Backends Énóis: `enois-node2` (prod) e `docker-prod4` (QA) | `ufw` restrito aos IPs desses dois hosts; TLS na mesma porta |
| `jvb` | `JVB_PORT` (padrão `10000/udp`) | **Internet pública** (qualquer participante) | nenhuma — é mídia, precisa ser aberta |

`EPAPO_PUBLIC_IP` no `.env` é o IP público do `enois-node3` (vai em
`DOCKER_HOST_ADDRESS` do `jvb`, para o ICE/SRTP anunciar o IP certo).

### 7.2. `ufw` no `enois-node3`

```bash
# nunca habilite ufw sem liberar SSH primeiro — risco de lockout
ufw allow 22/tcp
ufw allow 9001/tcp                                    # Portainer agent
ufw allow from <IP_DO_TRAEFIK_DOCKER_PROD3> to any port 8120 proto tcp
ufw allow from <IP_DO_TRAEFIK_DOCKER_PROD3> to any port 8121 proto tcp
ufw allow from <IP_DO_ENOIS_NODE2> to any port 8122 proto tcp   # backend de produção
ufw allow from <IP_DOCKER_PROD4>   to any port 8122 proto tcp   # backend da QA
ufw allow 10000/udp                                   # mídia JVB, público mesmo
ufw enable
```

As duas regras de `8122` são necessárias: sem a da QA o gateway fica
inalcançável a partir dela. Medido em 2026-11-07: com as duas, a sonda da QA
recebe `403` do gateway (TLS completo, Énóis atendendo); sem a da QA, `000`.

### 7.3. Traefik (`docker-prod3`)

Como `enois-node3` não está na mesma rede Docker do Traefik, os backends do
`dynamic.yml` usam **IP:porta cru** (file provider), não nome de serviço:

```yaml
http:
  routers:
    epapo-web:
      rule: "Host(`meet.enois.ia.br`) && !PathPrefix(`/http-bind`) && !PathPrefix(`/xmpp-websocket`)"
      service: epapo-web
      tls: { certResolver: cloudflare }
    epapo-xmpp:
      rule: "Host(`meet.enois.ia.br`) && (PathPrefix(`/http-bind`) || PathPrefix(`/xmpp-websocket`))"
      service: epapo-xmpp
      tls: { certResolver: cloudflare }
  services:
    epapo-web:
      loadBalancer:
        servers: [{ url: "http://<IP_ENOIS_NODE3>:8120" }]
    epapo-xmpp:
      loadBalancer:
        servers: [{ url: "http://<IP_ENOIS_NODE3>:8121" }]
```

`/auth` **não** tem rota no Traefik: o `auth-gateway` nem está na rede do
Traefik, é inalcançável pelo navegador por construção, não só por `404`.

### 7.4. Deploy

Sem QA: só produção, deploy via GitHub Actions (hosted runner builda e dá push
no Harbor `enois/epapo-web` e `enois/epapo-auth`; self-hosted runner atualiza
a stack no Portainer, endpoint `enois-node3`) em `push`/`workflow_dispatch`
para `master`. Nada é feito direto no servidor — nem `docker compose up`, nem
edição de arquivo via SSH.

O host público **não** está no workflow: ele vem da variável de repositório
`EPAPO_PUBLIC_HOST` (ex.: `meet.enois.ia.br`), usada tanto no `docker-compose`
da stack quanto no health check do fim do deploy. Sem ela o job de deploy para
com erro explícito, em vez de subir e depois procurar um host fixo que pode não
existir mais.

O Énóis de destino também é variável: `EPAPO_BACKEND_URL` (com o sufixo `/api`,
ex.: `https://enois-api-qa.b7cloud.tech/api`). Ele vira `ENOIS_BACKEND_URL` no
`auth-gateway`, que é quem pergunta ao backend se uma pessoa pode entrar numa
sala. Trocar essa variável é o que aponta um Epapo para outro ambiente do
Énóis — não há outra ligação. O deploy prova esse endereço antes de tocar na
stack: `GET {EPAPO_BACKEND_URL}/health` precisa responder, senão o gateway
subiria e recusaria toda entrada de sala até alguém olhar.

### 7.4.1. Um Epapo, um ambiente do Énóis

A stack tem **um** `auth-gateway`, e ele fala com **um** backend. Não existe
"outro ambiente" embutido: quem entra numa sala é autorizado por aquele backend
e só por ele. Como consequência prática:

- apontado para a **QA**, o Epapo só aceita chamadas e mentorias que existem na
  QA;
- apontado para **produção**, só as de produção.

Servir os dois ao mesmo tempo exigiria uma segunda stack (outro
`EPAPO_PUBLIC_HOST`, outro gateway, outras portas). Não é o que está publicado
hoje.

A escolha do ambiente **casa com o par de segredos**, e não há como conferir
isso pelo deploy: `EPAPO_INTERNAL_TOKEN` no Epapo tem de ser igual a
`REDE_CALLS_EPAPO_INTERNAL_TOKEN` no backend daquele ambiente, e
`ENOIS_AUTHORIZE_SECRET` igual a `REDE_CALLS_GATEWAY_AUTHORIZE_TOKEN`. Sinal de
par trocado: o Énóis chama `/auth/token` e recebe `401` do gateway, ou o gateway
pergunta ao Énóis e recebe `401` de volta.

O gateway é alcançado pelo **endereço direto** (`https://<node3>:8122`), não pelo
host público: o Traefik não tem rota para `/auth` e não deve ter (§7.3). Quem
fecha essa porta é o `ufw` do `enois-node3`, liberado só para os IPs dos backends
que vão usá-la (§7.2) — prod (`enois-node2`) e QA (`docker-prod4`).

O deploy da QA **verifica** esse alcance depois do health check: sonda
`/auth/token` a partir do runner, que roda no mesmo host do container. Resposta
`401` ali é par de segredos trocado; `403` é o gateway falando com o Énóis e
recebendo "essa sala não existe" (o probe usa um id zerado), que é o esperado com
tudo certo; `000` é o firewall. A sonda usa o mesmo CA da imagem do backend, e
sem isso recusaria o certificado e daria `000` por engano — mesmo sintoma, causa
diferente.

O health check faz **três** perguntas, e a diferença entre elas é o que diz de
que lado procurar quando o deploy fica vermelho:

| Pergunta | Como é medida | Falha significa |
| --- | --- | --- |
| A stack subiu? | `State.Running` de cada container, lido pelo Portainer | container caído, imagem ruim, segredo faltando |
| A página abre? | `GET https://$EPAPO_PUBLIC_HOST/healthz` | DNS, router do Traefik ou certificado |
| Dá para entrar numa sala? | handshake BOSH em `/http-bind` com o domínio real | prosody num domínio diferente do resto da stack, ou router `/http-bind` faltando |

A terceira existe porque as duas primeiras passam com a chamada quebrada.
`/healthz` é servido pelo nginx do `web` — ele prova que o arquivo saiu, não que
alguém entra. Um prosody cujo domínio XMPP não bate com o `config.js` recusa o
handshake com `improper-addressing` e **nenhuma sala conecta**, com o site
inteiro "no ar". O handshake é a única sonda que pega isso.

A primeira **não** é sonda de rede de propósito: o runner roda em
`docker-prod4` e o `ufw` da `enois-node3` só libera `8120` para o IP do Traefik,
então um `curl` direto dali mediria o firewall, não a stack.

### 7.4.2. O domínio XMPP tem de ser o mesmo em três lugares

`EPAPO_XMPP_DOMAIN` precisa chegar a **prosody**, **jicofo** e **jvb** com o
mesmo valor, e o `config.js` do app usa esse mesmo domínio. Se o `prosody` ficar
no padrão da imagem (`meet.jitsi`) enquanto o resto usa outro domínio, o BOSH
aceita `meet.jitsi` e recusa o domínio real. O sintoma é silencioso: a página
abre, a prévia de entrada carrega e a chamada não conecta.

Para conferir à mão, trocando pelo domínio em uso:

```bash
curl -s -X POST https://meet.enois.ia.br/http-bind \
  -H 'Content-Type: text/xml; charset=utf-8' \
  --data '<body rid="1" to="meet.enois.ia.br" xmlns="http://jabber.org/protocol/httpbind" wait="60" hold="1" ver="1.6" xmlns:xmpp="urn:xmpp:xbosh" xmpp:version="1.0"/>'
```

Resposta boa contém `stream:features`. Recusa contém `type='terminate'`.

### 7.5. O que o deploy **não** faz

Três coisas ficam fora do repositório e do workflow, e nenhuma delas é criada
por um deploy:

1. **O registro DNS.** `meet.enois.ia.br` precisa apontar para o Traefik
   (`docker-prod3`), **não** para o `enois-node3`. Apontando direto para o
   node3, o navegador bate numa porta que o `ufw` fecha para a internet e a
   conexão fica pendurada até o timeout — sem erro, sem página, sem nada.
2. **O router no Traefik.** O bloco `epapo-web` / `epapo-xmpp` do §7.3 vive no
   `dynamic.yml` do Traefik em `docker-prod3`, que não é este repositório. Sem
   ele o Traefik responde `404` para o nome, mesmo com a stack inteira no ar.
3. **O certificado do Traefik.** Vem do `certResolver` do Traefik. O TLS da
   porta `8122` é outra coisa: é o par `EPAPO_AUTH_TLS_CERT`/`EPAPO_AUTH_TLS_KEY`
   dentro da stack, e esse o deploy instala (§7.1).

O health check do deploy falha enquanto qualquer um dos três faltar, e a
mensagem diz qual dos dois lados está quebrado. Isso é intencional: um deploy
verde com o host público inacessível seria pior que um vermelho.

---

## 8. Como o Énóis embute o Epapo (API)

Não há apps nem tela de login própria. O Énóis usa o Epapo **por dentro**, via
[External API do Jitsi](https://jitsi.github.io/handbook/docs/dev-guide/dev-guide-iframe).
O backend do Énóis é quem fala com o gateway; o navegador só recebe `{ jwt, room }`.

### 7.1. O backend do Énóis pede o token

```ts
// backend do Énóis: já sabe qual usuário está pedindo e qual é a chamada
// (numa sessão de mentoria, o corpo é { sessionId, userId })
const res = await fetch('http://auth-gateway:8090/auth/token', {
  method: 'POST',
  headers: {
    'X-Epapo-Internal': process.env.EPAPO_INTERNAL_TOKEN,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ callId, userId }),
});

if (res.status === 403) throw new Error('não é possível entrar nesta chamada');
if (res.status === 502) throw new Error('vídeo indisponível, tente de novo');
if (!res.ok) throw new Error('sem identidade Epapo');

const { jwt, room } = await res.json();   // devolve os dois ao front
```

O `room` que volta **é** a sala autorizada. Não invente nem sobrescreva: o JWT está
preso a ele.

### 7.2. O front monta o iframe

```ts
new JitsiMeetExternalAPI('meet.enois.ia.br', {
  roomName: room,                          // veio do backend
  jwt,                                     // veio do backend
  parentNode,
  configOverwrite: {
    prejoinPageEnabled: false,
    disableDeepLinking: true,
    p2p: { enabled: false },               // tudo pelo JVB do Epapo
  },
});
```

`p2p.enabled = false` importa: sem isso o navegador tenta conexão direta entre os
dois participantes e a chamada deixa de passar pelo servidor do Epapo.

### 7.3. A URL da sala

Não existe entrada por `https://meet.enois.ia.br/<sala>`: não há redirect que
injete token pela URL, e um socket XMPP sem token é recusado. A sala só abre pelo
iframe com o JWT.

### 7.4. Quando o JWT expira

O JWT vale `JITSI_JWT_TTL_SECONDS` (padrão 1h). Antes de expirar, o backend do
Énóis pede outro ao gateway e o front chama `api.executeCommand('jwt', novoJwt)`
(ou reabre o iframe).

---

## 9. Variáveis do auth gateway (referência rápida)

| Variável | Obrigatória | Descrição |
| --- | --- | --- |
| `ENOIS_BACKEND_URL` | sim | Origem do backend do Énóis, **sem** `/api` (ex.: `http://10.0.0.10:8081`). O gateway chama `/calls/…` e `/mentoring/…` na raiz. |
| `ENOIS_AUTHORIZE_SECRET` | sim | Segredo gateway → Énóis (`X-Enois-Authorize`). Gere com `openssl rand -hex 32`. |
| `EPAPO_INTERNAL_TOKEN` | sim | Segredo Énóis → gateway (`X-Epapo-Internal`). Gere com `openssl rand -hex 32`. |
| `EPAPO_XMPP_DOMAIN` | sim | Domínio XMPP do Prosody. Vai no `sub` do JWT. |
| `JITSI_APP_ID` | sim | Igual ao `JWT_APP_ID` do Prosody. |
| `JITSI_APP_SECRET` | sim | Igual ao `JWT_APP_SECRET` do Prosody. Gere com `openssl rand -hex 32`. |
| `JITSI_JWT_ISSUER` / `JITSI_JWT_AUDIENCE` | não | Default `epapo` / `jitsi`; precisam estar em `asap_accepted_issuers`/`_audiences` do Prosody. |
| `JITSI_JWT_TTL_SECONDS` | não | Validade do JWT (default 3600). |
| `ENOIS_TIMEOUT_MS` | não | Timeout da chamada ao backend do Énóis (default 5000ms, mínimo 500). |
| `EPAPO_AUTH_PORT` / `EPAPO_AUTH_HOST` | não | Onde o gateway escuta (default `8090` / todas as interfaces da rede Docker). |

Sem `ENOIS_AUTHORIZE_SECRET`, `EPAPO_INTERNAL_TOKEN`, `ENOIS_BACKEND_URL`,
`JITSI_APP_SECRET` ou `EPAPO_XMPP_DOMAIN` o processo **não sobe** — falha alta em
vez de recusa silenciosa.

### Captura do momento da denúncia

| Variável | Obrigatória | Descrição |
| --- | --- | --- |
| `EPAPO_CAPTURE_ORIGIN` | não | Origem do app que embute o Epapo e pode pedir **uma** captura de tela quando alguém denuncia uma chamada (ex.: `https://enois.ia.br`). Vazio = nenhum pedido é atendido. Nunca `*`. |

A captura é pedida por `postMessage` (`enois:call-capture-request`) e respondida
uma única vez, só para essa origem. Não é gravação: nada é capturado antes do
pedido e nada fica guardado no Epapo. Detalhes em
[`INTEGRACAO-ENOIS.md`](INTEGRACAO-ENOIS.md#41-captura-do-momento-da-denúncia).

---

## 10. Operação

```bash
# logs
docker compose -f deploy/docker-compose.yml logs -f auth-gateway web

# atualizar (novo build do fork)
git pull
docker compose -f deploy/docker-compose.yml up -d --build

# derrubar
docker compose -f deploy/docker-compose.yml down
```

- **Sem banco adicional:** o gateway é stateless; quem sabe quem pode entrar é o
  Énóis. Toda entrada é decidida lá, a cada pedido, sem cache.
- **Revogação:** encerrar a chamada no Énóis impede novas entradas no mesmo
  instante. Um JWT já entregue vale até expirar (≤ `JITSI_JWT_TTL_SECONDS`); para
  cortar na hora, encerre o iframe/reunião pelo Énóis.
- **Escala:** o gateway não guarda estado entre requisições, mas a superfície
  pública continua fechada — o `edge` responde `404` em `/auth` mesmo com várias
  réplicas.

---

## 10.1. Fallback no Vercel (`meet-epapo.vercel.app`)

Quando `meet.enois.ia.br` cai, a página pública do Epapo continua no ar em
`https://meet-epapo.vercel.app` (projeto `meet-epapo` na conta Vercel da Mel,
ligado a este repositório). O Vercel **não** roda nginx nem o
`deploy/entrypoint.sh`: ele serve um site estático montado no build.

- `vercel.json` (raiz do repo — justificativa: o Vercel só lê a configuração
  do projeto na raiz) manda o build rodar `make all && node deploy/vercel/build.mjs`,
  publicar `public/` e reescrever qualquer caminho que não seja arquivo para
  `index.html` (a sala vem na barra: `/<sala>`).
- `deploy/vercel/build.mjs` faz o que o `Dockerfile.web` + `entrypoint.sh` +
  `ssi on` fazem: copia o web root (`libs/ css/ images/ static/ fonts/ sounds/
  lang/` + HTML/JS soltos), resolve os `<!--#include virtual=… -->` e gera
  `config.js`, `epapo-runtime/config.js` e `interface_config.js` a partir das
  variáveis de ambiente do projeto Vercel — as mesmas do entrypoint:
  `EPAPO_PUBLIC_HOST`, `EPAPO_XMPP_DOMAIN`, `ENOIS_ENABLED`,
  `EPAPO_CAPTURE_ORIGIN`, `EPAPO_APP_NAME`. Sem elas, valem
  `EPAPO_PUBLIC_HOST=meet-epapo.vercel.app` e `ENOIS_ENABLED=false`.
- `/healthz` é um arquivo estático com `ok` (no nginx era `location = /healthz`).

**O que o Vercel não faz:** ele só entrega os arquivos. Para uma sala abrir de
verdade, o `config.js` precisa apontar para XMPP/Prosody e JVB alcançáveis — o
fallback usa o mesmo Prosody/Jicofo/JVB do Epapo. Por isso o fallback só fecha
o buraco do front estático; a queda do `meet.enois.ia.br` continua sendo
investigada no Traefik/`enois-node3` (§7.5).

Prova local:

```bash
npm run build:vercel                           # gera public/
node --test deploy/vercel/build.test.mjs       # prova do build
```

---

## 11. Checklist de segurança

- [ ] `JITSI_APP_SECRET` forte e igual nos dois lados (gateway e Prosody).
- [ ] `EPAPO_INTERNAL_TOKEN` e `ENOIS_AUTHORIZE_SECRET` diferentes entre si, fortes, e só nos containers.
- [ ] `EPAPO_PRIVATE_IP` correto; nenhum `ports:` em `0.0.0.0`.
- [ ] `allow`/`deny` do `edge.conf` restrito ao CIDR da subnet do Énóis.
- [ ] `GET /auth/…` pela URL pública responde `404` (o gateway não é superfície do navegador).
- [ ] `ENOIS_ENABLED=true` (sem salas de convidado anônimas).
- [ ] `ENABLE_GUESTS=0`, `JWT_ALLOW_EMPTY=0` e `ENABLE_RECORDING=0` no Prosody.
- [ ] `JWT_ACCEPTED_ISSUERS=epapo` e `JWT_ACCEPTED_AUDIENCES=jitsi` no Prosody.
- [ ] O Énóis chama `POST /auth/token` só de servidor para servidor e injeta o `jwt` no iframe da External API.
- [ ] O front passa `p2p: { enabled: false }` (mídia sempre pelo JVB).
- [ ] TLS válido no hostname interno.
- [ ] `ENOIS_BACKEND_URL` usando o IP privado, nunca um domínio público.

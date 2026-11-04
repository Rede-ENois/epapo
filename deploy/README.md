# Epapo — deploy na nuvem (VPS) e integração de identidade com o Énóis

Este guia sobe o **Epapo** (fork do Jitsi Meet, já rebrandeado) numa VPS com o
**mínimo de configuração**: você só edita um arquivo `.env`. Também explica como o
Epapo passa a aceitar a **sessão nativa do Énóis** (usuário + token) sem chave de
API, com os dois serviços na mesma subnet privada e o Epapo **acessível apenas pela
rede do Énóis**.

> TL;DR: `cp deploy/.env.example deploy/.env`, preencha 4 valores, `docker compose
> -f deploy/docker-compose.yml up -d --build`. O resto é automático.

---

## 1. Como a identidade funciona (sem chave de API)

O Énóis é a fonte da verdade da conta. O login dele emite um **token de sessão
opaco** no cookie `enois_session` (HttpOnly) e o espelha no header
`X-Session-Token`. Só o backend do Énóis consegue validar esse token (consulta a
tabela de sessões com hash SHA-256). O Jitsi/Prosody, por outro lado, só entende
**JWT assinado por ele**.

O Epapo fecha essa lacuna com um serviçinho, o **auth gateway**
(`deploy/auth-gateway`):

O Énóis **embute o Epapo via API** (iframe / External API). O fluxo é
servidor-a-servidor, sem cookie no navegador do Epapo:

```
Énóis frontend/SSR (já tem a sessão do usuário)
   │  Authorization: Bearer <enois_session>  +  X-Epapo-Room: <sala>
   ▼
auth-gateway  ──GET /auth/me (subnet privada)──►  Énóis backend
   │                                              (valida a sessão; devolve id/name/email)
   │  mint JWT (JITSI_APP_SECRET)
   ▼
{ jwt, expiresAt, user }
   │
   ▼
Énóis cria o iframe  new JitsiMeetExternalAPI('meet…', { roomName, jwt })
   │
   ▼
Prosody valida o JWT (mod_auth_token)
```

Pontos importantes:

- **Nenhuma chave de API trafega.** Quem tem uma sessão Énóis válida é o usuário.
  O gateway não confia no que o navegador diz: ele só repassa o token para o
  backend do Énóis e usa o que voltar (`id`, `name`, `email`, `avatar`).
- O **gateway** e o **backend do Énóis** conversam pela **subnet privada**
  (`ENOIS_BACKEND_URL`), nunca pela internet.
- O **JWT** é assinado com o mesmo `JITSI_APP_SECRET` que o Prosody usa
  (`JWT_APP_ID`/`JWT_APP_SECRET` nas imagens oficiais).
- Sem `ENOIS_ENABLED=true`, o Epapo funciona sozinho (convidados criam salas).
- **Não há apps.** O Epapo é usado só por dentro do Énóis, embutido pela API; a
  promoção de apps da loja e a barra de download foram removidas da interface.

### O que o gateway expõe

| Rota | Uso |
| --- | --- |
| `POST /auth/token` | **Principal (embedding).** O Énóis envia a sessão do usuário e recebe `{ jwt, expiresAt, user }`. Aceita `Authorization: Bearer <token>`, `X-Session-Token` ou `X-Enois-Session`. |
| `GET /auth?room=<sala>` | Opcional (só se `EPAPO_TOKEN_AUTH_REDIRECT=true`): abre o Epapo como página, lê o cookie `enois_session` e faz `302` para `/<sala>?jwt=…`. |
| `GET /healthz` | Healthcheck. |

Nenhuma rota exige chave. O `POST /auth/token` aceita um segredo interno
**opcional** (`EPAPO_INTERNAL_TOKEN`) apenas se você quiser restringir quem chama
servidor-a-servidor.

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
#   ENOIS_BACKEND_URL=http://10.0.0.10:8081/api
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
curl -k https://meet.enois.ia.br/healthz          # de dentro da subnet → ok
curl -k https://meet.enois.ia.br/auth/healthz      # → {"status":"ok"}
```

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
  -e ENOIS_BACKEND_URL=http://10.0.0.10:8081/api \
  -e JITSI_APP_ID=epapo \
  -e JITSI_APP_SECRET="$(openssl rand -hex 32)" \
  -e EPAPO_PUBLIC_BASE_URL=https://meet.enois.ia.br \
  -e EPAPO_ALLOWED_ORIGINS=https://meet.enois.ia.br \
  -p 10.0.0.20:8090:8090 \
  $(docker build -q -f deploy/Dockerfile.auth .)
```

Depois, no `config.js` do Jitsi e no Prosody **da outra VPS**:

- Prosody (`mod_auth_token`): `app_id`/`app_secret` iguais ao `JITSI_APP_ID`/
  `JITSI_APP_SECRET` acima.
- `config.js`: `tokenAuthUrl: 'https://meet.enois.ia.br/auth?room={room}'`.
- Proxy `/auth` no nginx daquela VPS apontando para `10.0.0.20:8090`.

O segredo `JITSI_APP_SECRET` precisa ser **o mesmo** nos dois lados; ele é o que
liga o JWT emitido pelo gateway à validação do Prosody.

---

## 7. Como o Énóis embute o Epapo (API)

Não há apps nem tela de login própria. O Énóis usa o Epapo **por dentro**, via
[External API do Jitsi](https://jitsi.github.io/handbook/docs/dev-guide/dev-guide-iframe).
O padrão é: o servidor do Énóis pega a sessão do usuário que ele já tem, troca por um
JWT no gateway e injeta no iframe.

### 7.1. Server-side (recomendado: a sessão nunca vai ao navegador)

```ts
// no backend/SSR do Énóis, com o token de sessão que ele já possui
const res = await fetch('https://meet.enois.ia.br/auth/token', {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${enoisSessionToken}`,
    'X-Epapo-Room': roomName,
  },
});
if (!res.ok) throw new Error('sem identidade Epapo');
const { jwt } = await res.json();

// devolve { jwt, roomName } ao cliente, que monta o iframe:
// new JitsiMeetExternalAPI('meet.enois.ia.br', { roomName, jwt, parentNode })
```

O token de sessão é a credencial; **não existe chave de API**. O gateway valida o
token em `GET /auth/me` do backend do Énóis (subnet privada) e emite o JWT.

### 7.2. Frontend (se o token já estiver no navegador)

```ts
const jwt = await fetch('https://meet.enois.ia.br/auth/token', {
  method: 'POST',
  credentials: 'include',                 // envia o cookie enois_session
  headers: { 'X-Epapo-Room': roomName },
}).then(r => r.json()).then(d => d.jwt);

new JitsiMeetExternalAPI('meet.enois.ia.br', { roomName, jwt, parentNode });
```

Se o Epapo estiver em **outro domínio** do front, o cookie HttpOnly não é enviado
cross-site. Nesse caso use **7.1** (o servidor do Énóis repassa o token no header),
ou coloque o Epapo num subdomínio do mesmo domínio registrável
(`meet.enois.ia.br` com front em `enois.ia.br`).

### 7.3. A URL da sala

Hoje o Énóis monta links `https://meet.jit.si/...`. Troque a base pela do Epapo
(`https://meet.enois.ia.br/<sala>`). No modo embutido o iframe nem precisa navegar
para essa URL: o `JitsiMeetExternalAPI` já entra direto na sala com o `jwt`.

### 7.4. Quando o JWT expira

O JWT vale `JITSI_JWT_TTL_SECONDS` (padrão 1h). Antes de expirar, o Énóis pede
outro ao gateway e chama `api.executeCommand('jwt', novoJwt)` (ou reabre o iframe).

---

## 8. Variáveis do auth gateway (referência rápida)

| Variável | Obrigatória | Descrição |
| --- | --- | --- |
| `ENOIS_BACKEND_URL` | sim | Base do backend do Énóis com `/api` (ex.: `http://10.0.0.10:8081/api`). |
| `JITSI_APP_ID` | sim | Igual ao `JWT_APP_ID` do Prosody. |
| `JITSI_APP_SECRET` | sim | Igual ao `JWT_APP_SECRET` do Prosody. Gere com `openssl rand -hex 32`. |
| `JITSI_JWT_ISSUER` / `JITSI_JWT_AUDIENCE` | não | Default `epapo` / `jitsi`. |
| `JITSI_JWT_TTL_SECONDS` | não | Validade do JWT (default 3600). |
| `EPAPO_PUBLIC_BASE_URL` | não | Usada só no redirect opcional (`GET /auth`); default: Host da requisição. |
| `EPAPO_ALLOWED_ORIGINS` | não | Origens liberadas para o CORS do `POST /auth/token`. |
| `EPAPO_INTERNAL_TOKEN` | não | Segredo opcional (`X-Epapo-Internal`) para restringir quem chama `POST /auth/token` servidor-a-servidor. |
| `ENOIS_SESSION_CACHE_TTL_SECONDS` | não | Cache curto da validação (default 30s). |
| `ENOIS_TIMEOUT_MS` | não | Timeout da chamada ao backend (default 5000ms). |

---

## 9. Operação

```bash
# logs
docker compose -f deploy/docker-compose.yml logs -f auth-gateway web

# atualizar (novo build do fork)
git pull
docker compose -f deploy/docker-compose.yml up -d --build

# derrubar
docker compose -f deploy/docker-compose.yml down
```

- **Sem banco adicional:** o gateway é stateless; a sessão vive no Énóis.
- **Revogação:** ao deslogar no Énóis o token some do backend; o gateway para de
  aceitá-lo (cache de no máximo `ENOIS_SESSION_CACHE_TTL_SECONDS`).
- **Escala:** multiplique o `auth-gateway` atrás do mesmo `edge`; ele não guarda
  estado entre requisições.

---

## 10. Checklist de segurança

- [ ] `JITSI_APP_SECRET` forte e igual nos dois lados (gateway e Prosody).
- [ ] `EPAPO_PRIVATE_IP` correto; nenhum `ports:` em `0.0.0.0`.
- [ ] `allow`/`deny` do `edge.conf` restrito ao CIDR da subnet do Énóis.
- [ ] `ENOIS_ENABLED=true` (sem salas de convidado anônimas).
- [ ] Énóis chama `POST /auth/token` servidor-a-servidor e injeta o `jwt` no iframe.
- [ ] TLS válido no hostname interno.
- [ ] `ENOIS_BACKEND_URL` usando o IP privado, nunca um domínio público.

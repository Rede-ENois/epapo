# Integração Énóis ↔ Epapo

Guia do contrato entre o **Énóis** (a rede) e o **Epapo** (a videoconferência
própria). O Énóis continua dono da conta, da sessão e da **decisão de quem entra em
qual sala** — chamada ou sessão de mentoria; o Epapo só assina o JWT do Jitsi depois
que o Énóis confirma a entrada.

**Princípio:** o navegador nunca pede uma sala ao Epapo. Ele pede ao Énóis, que
decide se aquela pessoa pode entrar naquela sala e então troca a decisão por um JWT
assinado pelo Epapo. Não existe caminho em que o cliente escolha a sala.

Duas origens de sala, o mesmo contrato: **chamada** (`callId`) e **sessão de
mentoria** (`sessionId`).

- O gateway do Epapo **não fica exposto ao navegador**: o edge responde 404 em
  `/auth` (ver `deploy/nginx/edge.conf`). Só o backend do Énóis o alcança, pela rede
  privada.
- Dois segredos, ambos só entre servidores, ambos comparados em tempo constante:
  - `EPAPO_INTERNAL_TOKEN` — Énóis → gateway.
  - `ENOIS_AUTHORIZE_SECRET` — gateway → Énóis.

---

## 1. Peças

| Peça | Onde roda | Papel |
| --- | --- | --- |
| Énóis backend | VPS do Énóis | Decide quem entra em qual sala (chamada ou mentoria); expõe as rotas internas de autorização. |
| Énóis frontend | VPS do Énóis | Recebe `{ jwt, room }` do backend e monta o iframe. |
| `auth-gateway` | Junto do Epapo | Pergunta ao Énóis e assina o JWT do Jitsi. Sem estado. |
| Epapo (Jitsi) | VPS do Epapo | Sala, áudio, vídeo, chat. Valida o JWT no Prosody. |

```
navegador ──► Énóis frontend ──► Énóis backend
                                     │  POST /calls/{callId}/gateway/entry/{userId}
                                     │  POST /mentoring/{sessionId}/gateway/entry/{userId}
                                     │  (X-Enois-Authorize)   ◄────┐
                                     ▼                             │
                               auth-gateway ─────────────────────┘
                                     │  assina HS256 (JITSI_APP_SECRET)
                                     ▼
                                 prosody / jicofo / jvb
navegador ── jwt no iframe ──────────────────────────────► Epapo
```

---

## 2. Contrato: `POST /auth/token` (servidor → gateway)

Chamado **somente pelo backend do Énóis**. `X-Epapo-Internal` precisa bater com
`EPAPO_INTERNAL_TOKEN`; sem isso a resposta é `401` e nada é assinado.

**Request:**

```http
POST /auth/token
Content-Type: application/json
X-Epapo-Internal: <EPAPO_INTERNAL_TOKEN>

{ "callId": "call_7a23…", "userId": "user_123" }
```

ou, para uma sessão de mentoria:

```json
{ "sessionId": "sess_9f01…", "userId": "user_123" }
```

Só isso. `userId` e **exatamente um** de `callId`/`sessionId` são as únicas
informações aceitas; qualquer outra chave no corpo é ignorada — em particular,
**`room` não é aceito**. A sala vem da resposta do Énóis. Mandar os dois ids (ou
nenhum) é ambíguo e responde `400`.

**Response 200:**

```json
{
  "jwt": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "room": "chamada-fffd0e5c",
  "expiresAt": "2026-11-04T23:00:30.000Z"
}
```

**Erros:**

| Status | `error` | Significado / o que fazer |
| --- | --- | --- |
| `401` | `unauthorized` | `X-Epapo-Internal` ausente ou errado. Erro de configuração, não do usuário. |
| `400` | `invalid_request` | Faltou `userId`, ou não veio exatamente um de `callId`/`sessionId`. |
| `400` | `invalid_json` | Corpo malformado. |
| `413` | `payload_too_large` | Corpo acima do teto. |
| `403` | `entry_denied` | O Énóis negou a entrada (não é participante, chamada encerrada, sessão inexistente). Não retentar. |
| `502` | `authorization_unavailable` | O Énóis não respondeu ou respondeu `5xx`. Falha de infra; retentar com backoff. |

O gateway **não** devolve token quando o Énóis nega, quando está fora do ar, ou
quando a resposta não traz sala. Negativa e indisponibilidade são situações
distintas: negativa é `403` e definitiva, indisponibilidade é `502` e transitória.

---

## 3. O lado do Énóis: a rota interna

O gateway chama uma das duas rotas, conforme o id que recebeu:

```
POST /calls/{callId}/gateway/entry/{userId}
POST /mentoring/{sessionId}/gateway/entry/{userId}
X-Enois-Authorize: <ENOIS_AUTHORIZE_SECRET>
```

Sem segredo válido, `401`. Com segredo válido e entrada liberada, `200`:

```json
{
  "callId": "call_7a23…",
  "room": "chamada-fffd0e5c",
  "state": "ACTIVE",
  "displayName": "Fulano",
  "moderator": true
}
```

Negativas: `404` (chamada/sessão não encontrada), `403` (não participa), `409`
(chamada encerrada). O gateway trata qualquer resposta diferente de `200` como
negativa, e `5xx` como indisponibilidade.

Na chamada, o Énóis registra a entrada nesse momento (o participante passa a constar
como presente e a chamada migra para `ACTIVE`). **A autorização não é uma consulta de
leitura**: ela é o registro da entrada. Na mentoria, a rota só confere o vínculo de
mentor ou mentorado com a sessão e devolve a sala — a sessão não tem estado de
presença.

### 3.1. Chaves de configuração

Énóis (`application.properties`):

```properties
rede.calls.epapo.url=https://meet.enois.ia.br
rede.calls.epapo.gateway-url=http://auth-gateway:8090
rede.calls.epapo.internal-token=${EPAPO_INTERNAL_TOKEN}
rede.calls.epapo.timeout-millis=5000
rede.calls.epapo.token-ttl-minutes=60
rede.calls.gateway.authorize-token=${ENOIS_AUTHORIZE_SECRET}
# opcional: host das salas de mentoria; vazio usa o host das chamadas
rede.mentoring.room.base-url=
```

O nome antigo `rede.calls.jitsi.url` (env `REDE_CALLS_JITSI_URL`) continua sendo
lido quando o novo não está definido. Com o host ou o token vazios, a chamada
responde "ainda estamos configurando tudo por aqui" em vez de falhar aberta; a
mentoria continua listando as sessões, mas entrar na sala responde `503`.

---

## 4. Embutindo a sala (iframe / External API)

O front do Énóis pede `{ jwt, room }` ao próprio backend e monta a External API do
Epapo. **Nada de URL com token na barra de endereço.**

```html
<div id="epapo-container" style="height: 480px"></div>
<script src="https://meet.enois.ia.br/libs/external_api.min.js"></script>
<script>
  // { jwt, room } vieram do backend do Énóis, nunca de input do usuário
  const api = new JitsiMeetExternalAPI('meet.enois.ia.br', {
    roomName: room,
    jwt,
    parentNode: document.getElementById('epapo-container'),
    configOverwrite: {
      prejoinPageEnabled: false,
      disableDeepLinking: true,
      p2p: { enabled: false },
      startWithAudioMuted: false,
      startWithVideoMuted: false,
    },
    interfaceConfigOverwrite: {
      DISABLE_JOIN_LEAVE_NOTIFICATIONS: true,
    },
  });

  api.addEventListener('videoConferenceLeft', () => api.dispose());
</script>
```

- `roomName` é o `room` que veio do backend — o JWT está preso a ele. Se os dois
  não baterem, o Prosody recusa a entrada ("não está autorizado a entrar nesta
  chamada").
- `p2p: { enabled: false }` força o tráfego pelo JVB do Epapo. Sem isso o navegador
  tenta conexão direta e a chamada não é mediação do servidor.
- `api.dispose()` ao sair. Para trocar o token sem derrubar a chamada:
  `api.executeCommand('jwt', novoJwt)`.
- Minimizar, microfone, câmera e sair são os botões nativos da barra do Epapo; a
  chamada continua viva no minimize.

### 4.1. Captura do momento da denúncia

Quando alguém denuncia uma chamada, o Énóis pede **uma** fotografia do que está na
tela naquele instante, para a moderação ver o que a pessoa viu. O painel é uma
iframe de outro domínio e não lê nada de dentro dela, então quem tira a foto é o
próprio Epapo, por `postMessage`.

- O Énóis manda `{ type: "enois:call-capture-request", requestId }` para a iframe.
- O Epapo responde uma única vez, para a origem registrada em
  `EPAPO_CAPTURE_ORIGIN`, com `{ type: "enois:call-capture-response", requestId,
  image }` (data URL JPEG) ou `{ type: "enois:call-capture-failed", requestId,
  reason }` quando não há nada legível (só áudio, câmera desligada).
- A imagem é uma folha com até quatro telas visíveis, no máximo 1280 px de lado.
  **Não é gravação**: nada é capturado antes do pedido e nada fica guardado no
  Epapo.

Configuração (só no Epapo):

```sh
# Origem do app que embute o Epapo e pode pedir a captura. Vazio = nenhum pedido
# é atendido. Nunca "*": a origem é o que decide quem recebe a imagem.
EPAPO_CAPTURE_ORIGIN=https://enois.ia.br
```

O `entrypoint.sh` grava `window.EPAPO_CAPTURE_ORIGIN` antes do bundle do app; um
valor que não seja `scheme://host[:porta]` é ignorado com aviso no log. Sem a
variável, o handshake fica desligado — a denúncia do Énóis segue só com o relato.

### 4.2. Saída reportada para o app

Quem decide entrar e sair da chamada é o Énóis. Quando a pessoa desliga por dentro
do Epapo (o botão de encerrar da sala), ou a sala é encerrada para ela, o painel
precisa saber para fechar a iframe em vez de continuar achando que ela está lá.

- O Epapo manda `{ type: "enois:call-room-exit" }` para `window.parent`, na origem
  de `EPAPO_CAPTURE_ORIGIN` (a mesma variável da captura; vazia, nada é enviado).
- A mensagem não leva dado nenhum: sem nome, sala, motivo ou token. O Énóis só
  confere `event.origin` e `event.source` e trata como "a pessoa saiu da sala".
- O gatilho é o estado da conferência no Redux do Epapo. Sair pelo botão, sair pela
  própria sala e ser retirado passam pelo mesmo ponto; a tela de entrada, que nasce
  sem conferência, não gera aviso.

---

## 5. O que vai dentro do JWT

Assinado HS256 com `JITSI_APP_SECRET` (o mesmo do Prosody):

| Claim | Valor | Por quê |
| --- | --- | --- |
| `aud` | `jitsi` | precisa estar em `asap_accepted_audiences` do Prosody |
| `iss` | `epapo` | precisa estar em `asap_accepted_issuers` |
| `sub` | domínio XMPP (`EPAPO_XMPP_DOMAIN`) | o Jitsi espera o domínio aqui, não o usuário |
| `room` | sala autorizada pelo Énóis | prende o token a uma sala só |
| `context.user.id` / `name` / `moderator` | do Énóis | identidade e papel vêm do banco do Énóis |
| `context.features.*` | gravação, transmissão, chamada externa e transcrição = `false` | não gravar nem transmitir por padrão |
| `context.room.regex` | `false` | a sala é um nome exato, não um padrão |

O token vale `JITSI_JWT_TTL_SECONDS` (padrão 1h). Ele não é guardado em lugar
nenhum: é gerado sob demanda e some quando a chamada acaba.

---

## 6. Regras de segurança

- **O navegador nunca escolhe a sala.** Sem `callId`/`sessionId` + `userId`
  autorizados pelo Énóis não sai token. Adivinhar o nome de uma sala não serve para
  nada.
- **Nenhum segredo de assinatura no frontend.** `JITSI_APP_SECRET`,
  `EPAPO_INTERNAL_TOKEN` e `ENOIS_AUTHORIZE_SECRET` existem só nos containers.
- **O gateway não é uma superfície pública.** O edge responde 404 em `/auth`; o
  gateway não escuta no IP público.
- **Não gravar nem transmitir por padrão.** O token desliga as três features; o
  Prosody roda com `ENABLE_RECORDING=0`.
- **Não logar token nem segredo.** O gateway loga só o motivo (`error`) devolvido
  pelo Énóis — nunca o corpo, o header nem o JWT.
- **Negar por padrão.** Chamada encerrada, participante de fora, gateway sem
  segredo configurado e Énóis fora do ar resultam em recusa, não em acesso.
- **A captura só responde à origem registrada.** `EPAPO_CAPTURE_ORIGIN` vazio
  desliga o handshake; a mensagem de outra janela, de outra origem ou com outro
  `requestId` é ignorada. A imagem vai para o Énóis, que a guarda como prova de
  moderação — nunca é publicada.

---

## 7. Checklist de integração

Backend do Énóis:
- [ ] Rota interna `POST /calls/{callId}/gateway/entry/{userId}` respondendo o JSON da seção 3.
- [ ] Essa rota registra a entrada (presença/estado) — não é só leitura.
- [ ] Rota interna `POST /mentoring/{sessionId}/gateway/entry/{userId}` respondendo o mesmo JSON, só para mentor e mentorado da sessão.
- [ ] `rede.calls.epapo.gateway-url` aponta para o gateway na rede privada.
- [ ] `EPAPO_INTERNAL_TOKEN` (Énóis → gateway) e `ENOIS_AUTHORIZE_SECRET` (gateway → Énóis) configurados e iguais aos do Epapo.
- [ ] `403` do gateway vira "não é possível entrar"; `502` vira "tente de novo".
- [ ] `EPAPO_CAPTURE_ORIGIN` no Epapo igual à origem do app (ex.: `https://enois.ia.br`).

Frontend do Énóis:
- [ ] Recebe `{ jwt, room }` do backend; nunca monta sala a partir de input.
- [ ] `JitsiMeetExternalAPI` com `roomName` + `jwt` + `p2p.enabled=false`.
- [ ] `dispose()` ao desmontar; renova o JWT via `executeCommand('jwt', …)` antes de expirar.
- [ ] Discagem (dial-in) desabilitada para salas do Epapo (não existe instância própria).

Infra:
- [ ] Énóis e Epapo na mesma rede privada; `auth-gateway` alcançável só pelo Énóis.
- [ ] `JITSI_APP_ID`/`JITSI_APP_SECRET` iguais no gateway e no Prosody.
- [ ] `EPAPO_XMPP_DOMAIN` igual ao `XMPP_DOMAIN` do Prosody (vai no `sub`).
- [ ] `JWT_ACCEPTED_ISSUERS=epapo` e `JWT_ACCEPTED_AUDIENCES=jitsi` no Prosody.
- [ ] DNS interno de `meet.enois.ia.br` resolve só na rede do Énóis.

---

## 8. Testando rápido

De dentro da rede privada:

```bash
# 1) saúde do gateway (o gateway não é exposto; rode este curl de dentro da rede)
curl -s http://auth-gateway:8090/healthz        # {"status":"ok"}

# 2) gateway sem segredo interno não assina nada
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://auth-gateway:8090/auth/token \
  -H 'Content-Type: application/json' -d '{"callId":"x","userId":"y"}'   # 401

# 3) com o segredo, e um callId/userId reais, sai um JWT
curl -s -X POST http://auth-gateway:8090/auth/token \
  -H "X-Epapo-Internal: $EPAPO_INTERNAL_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"callId":"call_...","userId":"user_..."}' | jq '{room, expiresAt}'

# 3b) o mesmo para uma sessão de mentoria
curl -s -X POST http://auth-gateway:8090/auth/token \
  -H "X-Epapo-Internal: $EPAPO_INTERNAL_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"sess_...","userId":"user_..."}' | jq '{room, expiresAt}'

# 4) mesma chamada com um usuário de fora deve dar 403
```

O passo 3 devolve `jwt` + `room`; o passo 4 devolve `403 entry_denied`.

---

## 9. Perguntas frequentes

**Preciso de uma chave de API?** Não. O Énóis chama o gateway com um segredo
interno de servidor para servidor, não com uma sessão de usuário.

**O Epapo guarda usuários?** Não. O gateway é stateless; o Énóis é a fonte da
verdade de quem existe e quem entra.

**E se o usuário sair da chamada no meio?** O JWT já emitido vale até expirar (≤
`JITSI_JWT_TTL_SECONDS`), mas o Énóis controla a chamada: encerrar a chamada
impede novas entradas na hora, e o front derruba o iframe.

**Dá pra entrar pela URL `https://meet.enois.ia.br/<sala>`?** Não. Não existe mais
redirect que injete token pela URL — esse caminho foi removido de propósito. A
entrada é sempre pelo iframe com o JWT do Énóis.

**Mobile?** Não há app. O Epapo é web (responsivo) e é embutido como os demais.

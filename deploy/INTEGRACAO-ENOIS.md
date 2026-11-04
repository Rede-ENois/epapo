# Integração Énóis ↔ Epapo

Guia para o time do **Énóis** (frontend e backend) conectar o **Epapo** — a
videoconferência — à plataforma, usando a identidade que o Énóis já tem.

**Resumo:** o Énóis continua dono da conta e da sessão. O Epapo só confia na sessão
do Énóis, valida no backend do Énóis pela subnet privada e devolve um JWT do Jitsi.
Nada de chave de API, nada de segundo login, nenhum app.

- O Epapo roda na rede privada e **só é acessível a partir dos serviços do Énóis**
  (ver `deploy/README.md`, seção 5).
- O único contrato entre os dois é um endpoint HTTP do **auth gateway** do Epapo:
  `POST /auth/token`.

---

## 1. Peças

| Peça | Onde roda | Papel |
| --- | --- | --- |
| Énóis backend | VPS do Énóis | Fonte da verdade da conta; expõe `GET /auth/me` (já existe). |
| Énóis frontend | VPS do Énóis | Mostra a sala; embute o Epapo num iframe. |
| Epapo (Jitsi) | VPS do Epapo | A videoconferência (sala, áudio, vídeo, chat). |
| `auth-gateway` | Junto do Epapo | Traduz sessão Énóis → JWT do Jitsi. |

Todos na **mesma subnet privada**. O cliente final (navegador) fala com o Énóis;
o Énóis fala com o Epapo. O Epapo não é exposto à internet pública.

```
                    ┌─────────────── subnet privada ───────────────┐
navegador ──► Énóis frontend ──► Énóis backend
                    │   (SSR/API)        │
                    │                    │ GET /auth/me (valida sessão)
                    ▼                    ▼
              iframe com jwt      auth-gateway (Epapo) ──► prosody/jvb (Epapo)
```

---

## 2. Contrato: `POST /auth/token`

Único endpoint que vocês precisam chamar.

**Endpoint:** `https://<host-do-epapo>/auth/token` (só alcançável de dentro da
subnet).

**Request:**

| Header | Obrigatório | Valor |
| --- | --- | --- |
| `Authorization` | sim* | `Bearer <token de sessão do Énóis>` |
| `X-Epapo-Room` | recomendado | o nome da sala (sem barra, ex.: `rede-mentoria-abc123`) |

\* Alternativas aceitas em vez do `Authorization`: `X-Session-Token: <token>` ou
`X-Enois-Session: <token>`. Use o mesmo token que o Énóis já entrega em
`enois_session` / `X-Session-Token` — **não invente um novo**.

**Response 200:**

```json
{
  "jwt": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "expiresAt": "2026-11-04T23:00:30.000Z",
  "user": { "id": "user_123", "name": "Fulano", "email": "fulano@exemplo.br" }
}
```

**Erros:**

| Status | `error` | Significado / o que fazer |
| --- | --- | --- |
| `401` | `unauthenticated` | Sessão ausente, inválida ou expirada. Mandar o usuário logar de novo no Énóis. |
| `502` | `identity_provider_unavailable` | Backend do Énóis não respondeu. Retentar com backoff; é falha de infra, não do usuário. |
| `403` | `forbidden` | Só se `EPAPO_INTERNAL_TOKEN` estiver configurado e o header `X-Epapo-Internal` faltar/errar. |

O JWT vale `JITSI_JWT_TTL_SECONDS` (padrão 1h). O `user.id` vira o sujeito
(`sub`) da sala; `name`/`email` são o que aparece e identifica o participante.

---

## 3. Onde chamar (fluxo do Énóis)

O Epapo **confia cegamente** no que o Énóis já autenticou. A regra de ouro: quem
chama o gateway é um componente do Énóis que **já tem o usuário logado**.

### 3.1. Backend/SSR (recomendado)

A sessão nunca vai ao navegador; o servidor do Énóis troca por um JWT e devolve só
o `jwt` para a tela.

```ts
// servidor do Énóis (ex.: action/handler com o token de sessão em mãos)
export async function getEpapoJwt(sessionToken: string, room: string) {
  const res = await fetch('https://meet.enois.ia.br/auth/token', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${sessionToken}`,
      'X-Epapo-Room': room,
    },
  });
  if (res.status === 401) throw new Error('Sessão inválida');
  if (!res.ok) throw new Error('Epapo indisponível');
  return (await res.json()) as { jwt: string; expiresAt: string };
}
```

### 3.2. Frontend (browser)

Se o token de sessão já estiver útil no cliente (ex.: após o login), chame direto.
Como o cookie `enois_session` é `HttpOnly`, o browser não lê o token — então use
`credentials: 'include'` **só se o Epapo estiver no mesmo domínio-pai** do front.
Caso contrário, prefira **3.1**.

```ts
const { jwt } = await fetch('https://meet.enois.ia.br/auth/token', {
  method: 'POST',
  credentials: 'include',                 // envia o cookie enois_session (same-site)
  headers: { 'X-Epapo-Room': room },
}).then(r => r.json());
```

> Em outro domínio, cookie HttpOnly não cruza site. Nesse caso o caminho é sempre
> **3.1** (o servidor do Énóis repassa o token no header `Authorization`).

---

## 4. Embutindo a sala (iframe / External API)

Depois de obter o `jwt`, monte o iframe com a **External API** do Epapo. Ela já vem
no bundle, não precisa instalar nada de terceiro.

```html
<div id="epapo-container" style="height: 480px"></div>
<script src="https://meet.enois.ia.br/libs/external_api.min.js"></script>
<script>
  const api = new JitsiMeetExternalAPI('meet.enois.ia.br', {
    roomName: room,                 // o mesmo de X-Epapo-Room
    jwt,                            // veio do POST /auth/token
    parentNode: document.getElementById('epapo-container'),
    configOverwrite: {
      startWithAudioMuted: true,
      prejoinPageEnabled: false,
    },
    interfaceConfigOverwrite: {
      DISABLE_JOIN_LEAVE_NOTIFICATIONS: true,
    },
  });

  api.addEventListener('videoConferenceLeft', () => api.dispose());
</script>
```

- `roomName` e `X-Epapo-Room` devem ser **iguais** — o JWT é emitido para aquela sala.
- `api.executeCommand('jwt', novoJwt)` troca o token sem derrubar a chamada.
- `api.dispose()` ao sair; recrie o iframe só quando o usuário reabrir a sala.

Se você não usa a External API (ex.: abre a sala numa página inteira), a URL é
`https://meet.enois.ia.br/<room>`, mas aí é preciso o redirect opcional descrito na
seção 7 do `deploy/README.md` (`EPAPO_TOKEN_AUTH_REDIRECT=true`). Para o uso
embutido, **não** ative isso.

---

## 5. Salas: o que mudar no backend do Énóis

O backend já modela salas de mentoria (`MentoringRooms`) com uma base configurável:
`rede.mentoring.jitsi.base-url`. Para apontar para o Epapo:

```properties
rede.mentoring.jitsi.base-url=https://meet.enois.ia.br
```

Com isso, `POST /mentoring/...` passa a gerar links `https://meet.enois.ia.br/<sala>`
em vez de `https://meet.jit.si/<sala>`. Os `roomMode` atuais continuam válidos:

| `roomMode` | Sala | Observação |
| --- | --- | --- |
| `JITSI_SESSION` | `rede-mentoria-<sessionId>` | Padrão; uma sala por sessão. |
| `JITSI_PERMANENT` | `rede-mentor-<mentorId>` (ou `jitsiRoom` do mentor) | Link fixo. |
| `CUSTOM` | link externo (Meet/Zoom) | Não passa pelo Epapo. |

**Recomendação:** no modo embutido, a URL da sala é só o identificador; a entrada
acontece com o `jwt`. Mantenha a mesma string de sala nos dois lados
(`roomName`/`X-Epapo-Room`/`base-url`) para não liberar o usuário na sala errada.

> Edições comuns de sala (renomear, excluir) não precisam de aviso ao Epapo: como no
> Jitsi não há "criar sala", qualquer nome vira sala quando alguém entra, e salas
> vazias se desfazem sozinhas. O Epapo não guarda estado de sala.

### 5.1. Dial-in (opcional)

`JitsiDialInGateway` usa a API pública do Jitsi (`meet.jit.si`) para números/PIN.
Numa instância própria do Epapo isso **não existe** — desligue a feature de discagem
na UI do Énóis para salas `JITSI_*`, ou trate "sem números" como o caso normal (o
componente `SessionRoom` já mostra a nota quando a lista vem vazia).

---

## 6. Regras de segurança (o time do Énóis)

- **Só chame o gateway de um contexto autenticado do Énóis.** O Epapo não reautentica
  — quem tem um token de sessão válido do Énóis entra. Não exponha `/auth/token` a
  usuários anônimos do front, nem aceite um token vindo de fora do Énóis.
- **Nunca logue o token de sessão nem o JWT.** Ambos são credenciais bearer.
- **Não persista o JWT no banco.** Ele é curto (1h) e derivado; gere sob demanda.
- **Uma sala por contexto.** Use `X-Epapo-Room` com o mesmo nome que o Énóis usa na
  URL para evitar que o JWT de uma sala sirva em outra (o JWT é emitido para a sala
  pedida).
- **Subnet fechada:** o Epapo recusa IP fora das faixas privadas no edge. Se o Énóis
  mudar de sub-rede, atualize `allow`/`set_real_ip_from` em `deploy/nginx/edge.conf`
  do lado do Epapo.

---

## 7. Checklist de integração

Backend do Énóis:
- [ ] `rede.mentoring.jitsi.base-url=https://meet.enois.ia.br`
- [ ] Endpoint interno que chama `POST /auth/token` com o token de sessão do usuário.
- [ ] Retorno `401` → fluxo de re-login; `502` → retry com backoff.
- [ ] Repassa `{ jwt, room }` ao front (ou renderiza o iframe no SSR).

Frontend do Énóis:
- [ ] Carrega `https://meet.enois.ia.br/libs/external_api.min.js`.
- [ ] Cria `JitsiMeetExternalAPI` com `roomName` + `jwt`.
- [ ] `dispose()` ao desmontar/sair; renova o JWT via `executeCommand('jwt', …)` antes de expirar.
- [ ] Discagem (dial-in) desabilitada para salas do Epapo.

Infra:
- [ ] Énóis e Epapo na mesma subnet privada.
- [ ] `ENOIS_BACKEND_URL` do gateway aponta para o backend do Énóis (IP privado, com `/api`).
- [ ] `JITSI_APP_ID`/`JITSI_APP_SECRET` iguais entre o gateway e o Prosody do Epapo.
- [ ] DNS interno de `meet.enois.ia.br` resolve só na rede do Énóis.

---

## 8. Testando rápido

De um host da subnet privada (dentro da VPS do Énóis):

```bash
# 1) saúde do gateway
curl -s https://meet.enois.ia.br/auth/healthz        # {"status":"ok"}

# 2) trocar uma sessão real por um JWT (use um token de sessão válido)
curl -s -X POST https://meet.enois.ia.br/auth/token \
  -H "Authorization: Bearer $ENOIS_SESSION" \
  -H "X-Epapo-Room: rede-mentoria-teste" | jq .

# 3) sessão inválida deve dar 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://meet.enois.ia.br/auth/token \
  -H "Authorization: Bearer invalido"
```

Se o passo 2 devolver `jwt`, o contrato está fechado. O passo 3 deve devolver `401`.

---

## 9. Perguntas frequentes

**Preciso de uma chave de API?** Não. A credencial é a sessão do próprio usuário.

**O Epapo guarda usuários?** Não. O gateway é stateless; o Énóis é a fonte da verdade.

**E se o usuário deslogar no meio da chamada?** O JWT já emitido continua válido até
expirar (≤ `JITSI_JWT_TTL_SECONDS`). Para cortar na hora, o Énóis pode encerrar o
iframe; o gateway para de emitir novos tokens assim que a sessão some do backend.

**Dá pra usar num domínio diferente do front?** Sim, mas use o fluxo server-side
(seção 3.1): cookie HttpOnly não cruza site.

**Mobile?** Não há app. O Epapo é web (responsivo) e embutido como os demais. Em
navegador mobile o Énóis usa o próprio web app.

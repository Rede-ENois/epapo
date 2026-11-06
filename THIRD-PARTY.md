# Componentes de terceiros

O Epapo é uma obra derivada do **Jitsi Meet**, distribuído sob a Apache License 2.0.
A lista completa de dependências JavaScript está em `package.json` (campo `license: Apache-2.0` no
pacote) e as licenças de cada uma vêm do próprio `node_modules` depois do `npm ci`.

## Base do produto

| Componente | Origem | Licença |
|---|---|---|
| Jitsi Meet | https://github.com/jitsi/jitsi-meet | Apache 2.0 |
| Prosody (servidor XMPP) | https://prosody.im | MIT |
| Jicofo (focus) | https://github.com/jitsi/jicofo | Apache 2.0 |
| Jitsi Videobridge (JVB) | https://github.com/jitsi/jitsi-videobridge | Apache 2.0 |

As imagens usadas no `deploy/docker-compose.yml` vêm do build oficial do Jitsi
(`ghcr.io/jitsi/*`) ou do build do Epapo (`deploy/Dockerfile.web`, `deploy/Dockerfile.auth`).

## Componentes próprios

| Componente | Onde | Licença |
|---|---|---|
| `deploy/auth-gateway` | emissão de token e ponte de autorização com o Énóis | Apache 2.0 (mesma do projeto) |
| `deploy/entrypoint.sh`, `deploy/nginx*` | configuração de deploy | Apache 2.0 (mesma do projeto) |
| `custom.js`, `config.js` | ganchos do Epapo dentro do app | Apache 2.0 (mesma do projeto) |

## Regra para novas dependências

Toda dependência nova precisa de uma licença compatível com a Apache 2.0. Dependências GPL/AGPL
não entram. Se a licença não estiver clara no pacote, a dependência não é adicionada.

Este arquivo não substitui os avisos de copyright de cada componente: eles ficam nos respectivos
`LICENSE` dentro dos pacotes e imagens.

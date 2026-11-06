# Epapo

Videoconferência do **Énóis**: a sala de chamadas e de mentorias da rede, com
identidade delegada à sessão nativa do Énóis e acesso restrito à subnet privada.

O Epapo é uma obra derivada do [Jitsi Meet](https://jitsi.org) (Apache 2.0). A base
continua sendo do Jitsi — o `LICENSE` é o deles e a atribuição está em
[`NOTICE`](NOTICE) e [`THIRD-PARTY.md`](THIRD-PARTY.md) —, mas o produto, a marca, a
identidade e o deploy são nossos. O que o Jitsi lança entra por atualização
controlada, não por espelhamento automático: ver
[`deploy/ATUALIZACAO.md`](deploy/ATUALIZACAO.md).

<p align="center">
  <img src="images/epapologo.png" width="160" alt="Epapo" />
</p>

## O que muda em relação ao Jitsi Meet

- **Marca** Epapo (logo, ícones web/iOS/Android/PWA, títulos, manifest).
- **Identidade sem chave de API:** o Epapo aceita direto a sessão do Énóis
  (`enois_session`), valida no backend do Énóis pela subnet privada e emite o JWT
  que o Jitsi já entende. Ver [`deploy/README.md`](deploy/README.md).
- **Usado só por dentro do Énóis, via API:** não há apps de loja; o Énóis embute o
  Epapo por iframe (External API) e injeta o JWT. A promoção de apps foi removida.
- **Privado por padrão:** o deploy publica apenas na interface privada e o edge
  recusa qualquer IP fora da subnet do Énóis.
- **Configuração por ambiente:** um único `.env`; nenhuma edição de arquivo na VPS.

## Subir na nuvem (VPS)

Guia completo de deploy em **[`deploy/README.md`](deploy/README.md)** e o contrato
para o time do Énóis em **[`deploy/INTEGRACAO-ENOIS.md`](deploy/INTEGRACAO-ENOIS.md)**. Resumo:

```bash
git clone https://github.com/Rede-ENois/epapo2 && cd epapo2
docker network create enois-private
cp deploy/.env.example deploy/.env      # preencha host, IP privado e segredos
docker compose -f deploy/docker-compose.yml up -d --build
```

Isso sobe o Epapo + Jitsi + o auth gateway do Énóis, tudo na subnet privada. O
guia cobre TLS interno, a topologia com Jitsi em VPS separada, e como o frontend do
Énóis consome as salas.

## Desenvolvimento

Requisitos: **Node.js 24+** e **npm 11+**.

```bash
npm ci
make dev          # servidor de desenvolvimento (https://localhost:8080)
make all          # build de produção (compile + deploy em ./libs)
npm run lint:ci   # lint
npm run tsc:ci    # checagem de tipos (web + native)
```

- `config.js` — opções do cliente (o deploy sobrescreve via `epapo-runtime/config.js`).
- `interface_config.js` — `APP_NAME: 'Epapo'` e demais opções de interface.
- `deploy/auth-gateway/server.js` — ponte de identidade Énóis → JWT do Jitsi.

## Licença

Apache-2.0, como o Jitsi Meet de origem. Veja [`LICENSE`](LICENSE).

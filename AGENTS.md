# AGENTS.md — contrato operacional para agentes de IA

**Este arquivo é lido por todo agente de IA antes de trabalhar aqui.**

Este repositório é um **fork do Jitsi Meet** publicado pela organização Énóis, com deploy próprio em
produção. Duas coisas disparam ao mesmo tempo quando um agente erra aqui: quebra a videoconferência
de todo mundo **e** entra em conflito com o upstream a cada atualização.

Se uma regra deste arquivo conflitar com a pressa, a pressa perde.

---

## Estado

state: ativo

intent: nenhum-deploy-cego-em-producao

constraint:

- qualidade-primeiro
- sem-stubs
- zero-regressão
- validar-antes-de-aplicar
- evidência-antes-de-inferência
- mistura-com-upstream-mínima
- sem-fallback-silencioso

---

## Papel e autoridade

- **IA acelera a implementação; IA não define arquitetura, produto nem política.**
- Fluxo de entrega: **feature → `master`** via PR. Push em `master` **faz deploy em produção**.
- **Toda mudança tem origem rastreável** (issue com plano, tarefa do backlog ou pedido explícito).
- **Toda entrega tem prova**: build, teste, e o health check respondendo depois do deploy.

---

## O que este repositório é

Fork do [Jitsi Meet](https://github.com/jitsi/jitsi-meet). A parte própria do Énóis vive em `deploy/`:

- `deploy/Dockerfile.web` e `deploy/Dockerfile.auth` — as duas imagens publicadas.
- `deploy/entrypoint.sh` — injeta o host público em runtime; **não exige rebuild para trocar host**.
- `deploy/nginx.conf` — `location = /healthz { return 200 "ok"; }`.
- `.github/workflows/deploy.yml` — build em PR (runner hospedado, sem segredo), push para o Harbor e
  atualização da stack do Portainer no endpoint `enois-node3`.

O resto do repositório é upstream. **Nossa responsabilidade é o mínimo possível fora de `deploy/`.**

---

## Regras do fork (não negociáveis)

- **Nenhum commit fora de `deploy/` e `.github/` sem justificativa escrita na PR.** Cada arquivo
  upstream alterado custa conflito em toda atualização futura.
- **Atualizar o upstream é PR separada**, com a mensagem contando o que o merge trouxe e quais
  arquivos nossos precisaram de ajuste.
- **O host público é configuração, não código.** Ele entra por variável de ambiente. Host hardcoded no
  workflow, no compose ou no nginx é bug: trocar de domínio viraria rebuild e redeploy manual.
- **O health check precisa bater no host que responde de verdade.** Se o DNS não resolve, o deploy
  fica vermelho mesmo com a stack atualizada — e isso é sinal, não ruído.

---

## Regras do workflow (não negociáveis)

O repositório é público e o runner self-hosted tem credenciais do Portainer.

- **Job que roda em `pull_request` nunca toca o runner self-hosted.** PR de fork executaria código
  arbitrário com acesso à nossa infraestrutura ("pwn request"). Validação de PR sempre em
  `ubuntu-latest`, sem segredo.
- **Deploy só em `push` para `master` ou `workflow_dispatch`.** Nunca amplie o gatilho.
- **Segredo nunca em `echo`, em log nem em comentário de step.** Referencie `secrets.*` e passe por
  `env`.
- **Todo deploy termina em health check.** Sem health check verde, o deploy falhou — mesmo que o
  `PUT` tenha devolvido 200.

---

## Regras de segurança (não negociáveis)

- **O repositório é público e há atacante lendo.** Commit e PR dizem *o que* mudou, **nunca detalhe
  *como* uma falha foi corrigida**.
- **Segredo nunca em código, log, commit, PR ou relatório.** JWT secret, senha do prosody/JVB/Jicofo,
  chave do Harbor e chave do Portainer não aparecem em lugar algum.
- **Nunca desative um controle para fazer teste passar.**
- **Produção é intocável por agente:** nenhuma ação destrutiva, nenhuma escrita, nenhuma conta de
  teste. Validação é sonda de leitura pública no `/healthz`.
- **Nunca dispare `workflow_dispatch` de deploy.** Deploy por push em `master` autorizado por PR
  revisada.
- **Nunca edite um segredo do repositório, do runner ou da stack** para "destravar".

---

## Estado do projeto — ler antes de trabalhar

1. `git fetch` + `git log` recente: confira que outro agente não está fazendo a mesma coisa.
2. `deploy/README.md` — topologia, portas, rede fixa e o fluxo.
3. `CONTRIBUTING.md` (upstream, mantido) e [`AGENTS.md`](AGENTS.md) (este arquivo).
4. [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) e [`SECURITY.md`](SECURITY.md).

---

## Ciclo de trabalho

1. Ler o estado (acima).
2. Escolher a tarefa de maior valor que ninguém reivindicou.
3. Implementar **um escopo completo**.
4. Provar: build local das imagens e, quando possível, subir a stack fora de produção.
5. Commit com mensagem neutra e curta.
6. Push na sua branch e PR para `master`. Nunca termine com trabalho não commitado.
7. Antes de commitar: `git fetch`, reconcilie, procure `<<<<<<<`.

- **Nunca perguntar quando as evidências do repositório podem responder.**
- **Nunca encerrar um turno com trabalho não commitado, nem apenas com um resumo.**
- Exatamente um item do todo pode estar `in_progress`.
- **Concluído significa comprovado, não pretendido.**

Pare e reporte quando a mudança exigir DNS, certificado, acesso ao Portainer ou decisão de domínio —
isso é do mantenedor.

---

## Gate de qualidade (Q0–Q7)

- **Q0 — causa-raiz.** O problema é corrigido na origem, não com um `if` no entrypoint.
- **Q1 — cobertura.** Toda mudança de `deploy/` tem prova; toda correção tem verificação que falharia
  antes.
- **Q2 — builda antes do push.** As duas imagens constroem localmente **antes** de empurrar.
- **Q3 — casos-limite.** Cobrir quando aplicável: host ausente, DNS não resolvido, container que não
  sobe, porta ocupada, rede fixa indisponível.
- **Q4 — caça.** Procurar ativamente: recurso que depende do host, caminho que só funciona com cache,
  script que assume caminho absoluto de máquina pessoal.
- **Q5 — honestidade do verde.** Sem falso verde; "o `PUT` deu 200" não é deploy funcionando.
- **Q6 — a verificação é o mínimo, não o teto.**
- **Q7 — proibido.** Step comentado "para depois", health check que aceita qualquer resposta,
  `|| true` para esconder falha, host hardcoded.

**Regra do escoteiro: toda falha é corrigida quando encontrada**, mesmo que anterior à sua mudança.

---

## Commit e entrega

- Unidade coesa: mudança + documentação de deploy juntas.
- Mensagem no imperativo com escopo: `fix(deploy): ...`.
- **Sem** `Co-Authored-By`, "Generated with" ou nome de ferramenta.
- A PR referencia a issue, descreve como você provou e diz o que precisa ser feito no DNS, no
  Portainer ou no runner.

---

## Multiagente

- **Nunca empurre trabalho alheio**, nunca force branch de outro.
- Se o push falhar porque o remoto andou, **reconcilie preservando os dois lados.**

---

## Documentação

- `deploy/README.md` descreve o que **existe**: topologia, portas, variáveis e o fluxo de deploy.
- Mudou o deploy? A doc muda no mesmo PR.
- Documento que descreve comportamento que o código não tem é bug de documentação.

---

## Contribuindo com IA

1. **Declare o uso** no checkbox do template. Sem nome de ferramenta, sem `Co-Authored-By`.
2. **Quem submete responde pelo código.**
3. **Prova, não promessa.**
4. **Zero slop.** Sem arquivo gerado em massa, sem refatoração de upstream que a tarefa não pediu.
5. **Segurança vem primeiro.**
6. **Revisão humana antes do merge continua sendo a regra.**

---

## Autoverificação final

**Se qualquer item for falso, o estado é `não-pronto`.**

- [ ] as duas imagens constroem localmente
- [ ] causa-raiz corrigida, não o sintoma
- [ ] casos-limite relevantes cobertos
- [ ] nenhum arquivo upstream alterado sem justificativa na PR
- [ ] host público continua vindo de variável de ambiente
- [ ] health check bate no host que responde de verdade
- [ ] job de PR continua em runner hospedado, sem segredo
- [ ] sem segredo, sem dado pessoal, sem detalhe de correção de segurança no texto público
- [ ] nenhuma ação de escrita em produção executada
- [ ] documentação de deploy atualizada no mesmo commit
- [ ] árvore limpa, sem marcador de conflito, sem trabalho alheio
- [ ] remoto sincronizado

`if_any_false: state: não-pronto — next: corrigir-antes-da-entrega`

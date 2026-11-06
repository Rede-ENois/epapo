## O que muda

<!-- 2 a 5 linhas: o problema e o que a mudança faz -->

Closes #<!-- issue de origem: toda PR tem uma -->

## Escopo

- [ ] Mudança só em `deploy/` e/ou `.github/` (o caso normal)
- [ ] Mudança em arquivo upstream — justificativa obrigatória abaixo

<!-- Se tocou upstream: por que não dá para resolver em deploy/, e qual o custo de conflito no próximo merge. -->

## Como foi verificado

<!-- Prova, não promessa -->

- imagens construídas localmente → <!-- web / auth -->
- stack subida fora de produção → <!-- o que respondeu -->
- health check → <!-- qual host, qual resposta -->
- conferido à mão: <!-- o quê -->

## Impacto em produção

<!-- Deploy, DNS, certificado, porta, rede fixa, segredo? O que precisa ser feito fora do código? -->

## Checklist

- [ ] Uma mudança por PR
- [ ] Issue de origem aberta com o plano de implementação, referenciada acima
- [ ] As duas imagens constroem localmente
- [ ] Host público continua vindo de variável de ambiente (nada hardcoded)
- [ ] Health check bate no host que responde de verdade
- [ ] Job de PR continua em runner hospedado, sem segredo
- [ ] Nenhum segredo, token ou dado pessoal no diff
- [ ] Sem detalhe de correção de segurança no texto público (commit e PR)
- [ ] Nenhuma ação de escrita em produção executada
- [ ] `deploy/README.md` atualizado (se mudou o deploy)
- [ ] Autorrevisão feita: li o `git diff` linha a linha e entendo cada linha
- [ ] AI tools helped write this change (check if yes; no tool name or attribution line needed)

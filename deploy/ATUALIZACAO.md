# Atualizando o Epapo a partir do Jitsi Meet

O Epapo é uma base derivada do [Jitsi Meet](https://github.com/jitsi/jitsi-meet) (Apache 2.0).
Este documento é o processo de trazer o que eles lançam — e o que **não** fazer.

## Regra de ouro

**Nada do Epapo sobe para o Jitsi.** Não abrimos PR, não mandamos patch, não comentamos issue lá.
O repositório do Jitsi é de outra organização; o nosso é o `Rede-ENois/epapo2`.

## O fork continua (decisão de 2026-11-05)

O `Rede-ENois/epapo2` **permanece um fork** do `jitsi/jitsi-meet`. Não usamos o "Sync fork", porque
ele espelha a master deles direto na nossa — sem revisão, sem rodar teste, e com os conflitos do
nosso lado aparecendo de surpresa.

Uma consequência que vale conhecer: no GitHub, o "New pull request" dentro do fork abre a
comparação **no repositório do Jitsi**, com o seletor de base apontando para eles. Não dá para
mudar isso de dentro do fork. Para abrir PR no Epapo, use o link direto:

```
https://github.com/Rede-ENois/epapo2/pull/new/<branch>
```

(é o link que o próprio `git push` imprime). Se o cabeçalho da página de comparação disser
`jitsi/jitsi-meet`, é a tela errada — feche sem criar nada. O `master` está protegido (PR com
aprovação, sem push direto), então um engano não vira commit no Jitsi; só cuide para não abrir PR
lá.

## De onde o Epapo partiu

O Epapo não partiu de uma versão estável publicada: ele começou num commit da **`master`** do
Jitsi (o commit em que o rebrand foi feito), e a `master` deles anda à frente das tags. Consequência
prática: as tags estáveis antigas (a nossa imagem roda a `stable-11248-3`) **não descendem** do
nosso histórico. O merge de uma delas seria de histórias não relacionadas, e "ficar com a versão
deles" reverteria o Epapo.

Toda atualização parte, portanto, de um ponto da `master` do Jitsi que seja **posterior** ao nosso.

## Como atualizar

```bash
# 1. atualize o remote do Jitsi e veja o que há de novo depois do nosso ponto de partida
git fetch jitsi
git log --oneline HEAD..jitsi/master -- <caminhos do Jitsi>

# 2. compacte as mudanças deles num branch descartável, a partir do master
./deploy/mesclar-do-jitsi.sh jitsi/master
```

`mesclar-do-jitsi.sh`:

1. cria `atualizacao/<data>` a partir do `master`;
2. faz squash das mudanças do Jitsi que ainda não temos nesse branch;
3. se houver conflito, para e lista os arquivos — você resolve e commita;
4. se o merge for limpo, roda os testes do `auth-gateway` e para.

Squash em vez de merge de propósito: a história deles é enorme e não precisa entrar inteira no
nosso repositório; o que precisa entrar é o conteúdo, num commit revisável.

Para atualizar a partir de uma **tag** (quando ela já estiver na master deles, o que o script
confere), use `./deploy/atualizar-do-jitsi.sh <tag>` — ele passa pelo mesmo caminho.

Nenhum dos dois faz push. O push do branch e a PR são seus.

## Onde os conflitos aparecem

O que é nosso vive, de preferência, fora dos arquivos do Jitsi:

| Caminho | Dono |
|---|---|
| `deploy/` (gateway, nginx, compose, entrypoint) | Epapo |
| `custom.js`, `config.js` | ganchos nossos dentro de arquivo do Jitsi — **conflito esperado** |
| `images/`, `lang/`, `interface_config.js` | marca Epapo — **conflito esperado** |
| `react/`, `modules/`, `conference.js` | Jitsi — não mexer |

Regra para conflito: **fique com a versão do Jitsi e reaplique o nosso gancho por cima**, em
poucas linhas. Se o gancho crescer, mova a lógica para `deploy/` e deixe no arquivo do Jitsi só a
chamada.

## Depois do merge

- Rode `node --test deploy/auth-gateway/server.test.js`.
- Suba a stack em ambiente de teste e confira: entrar numa sala com token, a captura da denúncia e
  a sala de mentoria.
- Abra a PR para `master` com a mensagem `chore(epapo): atualiza a base para <tag>`.

## Licença e atribuição

O `LICENSE` (Apache 2.0) do Jitsi **fica**. O Epapo é trabalho derivado: a atribuição e o aviso de
que o código foi alterado ficam no `NOTICE` e no `THIRD-PARTY.md`. Não remova nem reescreva esses
arquivos ao atualizar.

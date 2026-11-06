#!/usr/bin/env bash
# Traz o que o Jitsi lançou depois do nosso ponto de partida para um branch de revisão do Epapo.
#
# Uso:
#   ./deploy/mesclar-do-jitsi.sh                          # mostra o que há de novo na master deles
#   ./deploy/mesclar-do-jitsi.sh jitsi/master             # aplica num branch descartável
#   ./deploy/mesclar-do-jitsi.sh <qualquer-ref-do-jitsi>  # ex.: um commit ou uma tag já na master
#
# O resultado é UM commit de squash no branch `atualizacao/<data>`: a história do Jitsi não entra
# inteira no nosso repositório, mas o conteúdo entra inteiro e dá para revisar.
#
# Ele NUNCA empurra nada para o Jitsi (o remote é somente leitura) e nunca faz push do nosso lado.
set -euo pipefail

cd "$(dirname "$0")/.."

JITSI_REMOTE="${JITSI_REMOTE:-jitsi}"
JITSI_URL="${JITSI_URL:-https://github.com/jitsi/jitsi-meet.git}"

if ! git remote get-url "$JITSI_REMOTE" >/dev/null 2>&1; then
	echo "criando o remote '$JITSI_REMOTE' -> $JITSI_URL"
	git remote add "$JITSI_REMOTE" "$JITSI_URL"
fi

# Somente leitura: sem isso, um `git push jitsi` distraído tentaria mandar o nosso código para
# o repositório deles. O esquema inválido faz o push falhar antes de sair da máquina.
if [ "$(git remote get-url --push "$JITSI_REMOTE")" != "no-push://somente-leitura" ]; then
	git remote set-url --push "$JITSI_REMOTE" "no-push://somente-leitura"
fi

echo "buscando o Jitsi..."
git fetch "$JITSI_REMOTE"

REF="${1:-refs/remotes/$JITSI_REMOTE/master}"

if ! git rev-parse -q --verify "$REF" >/dev/null; then
	echo "'$REF' não existe localmente. Rode `git fetch $JITSI_REMOTE` e confira o nome." >&2
	exit 1
fi

if ! OURS=$(git merge-base HEAD "$REF" 2>/dev/null); then
	echo
	echo "'$REF' não tem história em comum com o Epapo." >&2
	echo "Ela é anterior ao ponto de partida do fork (ou é de outro repositório), então o merge" >&2
	echo "reverteria o que já temos. Atualize a partir de algo posterior ao nosso, por exemplo:" >&2
	echo "  git log --oneline HEAD..$JITSI_REMOTE/master -- <caminhos do Jitsi>" >&2
	exit 1
fi
NOVOS=$(git rev-list --count "$OURS..$REF")

echo
echo "nosso ponto de partida : $(git log -1 --format='%h %ci' "$OURS")"
echo "alvo                   : $(git log -1 --format='%h %ci' "$REF")"
echo "commits do Jitsi novos : $NOVOS"
echo

if [ "$NOVOS" -eq 0 ]; then
	echo "nada novo: já estamos com tudo o que essa referência tem."
	exit 0
fi

echo "arquivos que o Jitsi mudou desde a nossa base:"
git diff --stat "$OURS..$REF" | tail -20
echo

if [ $# -eq 0 ]; then
	echo "para aplicar, rode: $0 $REF"
	exit 0
fi

if [ -n "$(git status --porcelain)" ]; then
	echo "a árvore tem mudanças não commitadas; commite ou guarde antes de atualizar." >&2
	exit 1
fi

BRANCH="atualizacao/$(date +%Y-%m-%d)"
if git rev-parse -q --verify "refs/heads/$BRANCH" >/dev/null; then
	echo "o branch '$BRANCH' já existe; apague ou termine a atualização anterior." >&2
	exit 1
fi

echo "criando '$BRANCH' a partir de master..."
git checkout -q -b "$BRANCH" master

echo "aplicando as mudanças de $REF..."
if ! git merge --squash "$REF"; then
	echo
	echo "CONFLITOS. Resolva arquivo por arquivo e depois:"
	echo "  git add <arquivos> && git commit"
	echo
	echo "Arquivos em conflito:"
	git diff --name-only --diff-filter=U
	echo
	echo "Lembrete: o que é nosso fica em deploy/ e nos ganchos de custom.js/entrypoint.sh."
	echo "Em conflito, fique com a versão do Jitsi e reaplique o nosso gancho por cima."
	exit 1
fi

echo "aplicado sem conflito. Rodando os testes do que é nosso..."
if [ -f deploy/auth-gateway/server.test.js ]; then
	node --test deploy/auth-gateway/server.test.js
fi

echo
echo "Pronto. Revise o diff, commite e abra a PR:"
echo "  git diff --cached --stat"
echo "  git commit -m 'chore(epapo): atualiza a base do Jitsi (até $(git rev-parse --short "$REF"))'"
echo "  git push -u origin $BRANCH"
echo "  https://github.com/Rede-ENois/epapo/pull/new/$BRANCH"

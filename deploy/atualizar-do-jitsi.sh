#!/usr/bin/env bash
# Traz uma versão nova do Jitsi Meet para o Epapo, sem depender do "Sync fork" do GitHub.
#
# Uso:
#   ./deploy/atualizar-do-jitsi.sh                 # lista as versões estáveis disponíveis
#   ./deploy/atualizar-do-jitsi.sh stable/jitsi-meet_11248
#
# O que ele faz:
#   1. busca a tag no repositório oficial do Jitsi (remote `jitsi`, criado se faltar);
#   2. cria um branch `atualizacao/<tag>` a partir do master atual;
#   3. faz o merge da tag nesse branch — os conflitos aparecem aqui, num branch descartável,
#      nunca no master;
#   4. roda os testes do que é nosso (auth-gateway) e para.
#
# Ele NUNCA empurra nada para o Jitsi e nunca faz push: o push do branch é seu, depois de revisar.
set -euo pipefail

cd "$(dirname "$0")/.."

JITSI_REMOTE="${JITSI_REMOTE:-jitsi}"
JITSI_URL="${JITSI_URL:-https://github.com/jitsi/jitsi-meet.git}"

if ! git remote get-url "$JITSI_REMOTE" >/dev/null 2>&1; then
	echo "criando o remote '$JITSI_REMOTE' -> $JITSI_URL"
	git remote add "$JITSI_REMOTE" "$JITSI_URL"
fi

# O remote do Jitsi é só de leitura. Sem pushurl, um `git push jitsi` distraído tentaria mandar
# o nosso código para o repositório deles; com a pushurl apontando para um esquema inválido, o
# push falha antes de sair da máquina.
if [ "$(git remote get-url --push "$JITSI_REMOTE")" != "no-push://somente-leitura" ]; then
	git remote set-url --push "$JITSI_REMOTE" "no-push://somente-leitura"
fi

echo "buscando tags do Jitsi..."
git fetch --tags --prune "$JITSI_REMOTE"

if [ $# -eq 0 ]; then
	echo
	echo "versões estáveis disponíveis (mais nova primeiro):"
	git tag -l 'stable/jitsi-meet_*' --sort=-v:refname | head -10
	echo
	echo "escolha uma e rode: $0 <tag>"
	exit 0
fi

TAG="$1"

if ! git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
	echo "tag '$TAG' não existe. Rode sem argumento para ver a lista." >&2
	exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
	echo "a árvore tem mudanças não commitadas; commite ou guarde antes de atualizar." >&2
	exit 1
fi

BRANCH="atualizacao/$(echo "$TAG" | tr '/' '-')"

if git rev-parse -q --verify "refs/heads/$BRANCH" >/dev/null; then
	echo "o branch '$BRANCH' já existe; apague ou use outro nome." >&2
	exit 1
fi

echo "criando '$BRANCH' a partir de master..."
git checkout -q -b "$BRANCH" master

# O Epapo partiu da master do Jitsi, e a master anda à frente das tags estáveis. Uma tag estável
# anterior ao nosso ponto de partida não descende do nosso histórico: o merge dela seria de
# histórias não relacionadas e reverteria o que já temos. Só tags que já estão na master deles
# servem.
if ! git merge-base --is-ancestor "$TAG" "refs/remotes/$JITSI_REMOTE/master" 2>/dev/null; then
	echo "'$TAG' não está na master do Jitsi; não serve como base para este fork." >&2
	echo "Use uma tag mais nova ou atualize a partir da master (ver deploy/ATUALIZACAO.md)." >&2
	git checkout -q master
	git branch -D "$BRANCH" >/dev/null
	exit 1
fi

echo "trazendo $TAG..."
if ! git merge --no-ff --no-commit "$TAG"; then
	echo
	echo "CONFLITOS. Resolva arquivo por arquivo e depois:"
	echo "  git add <arquivos> && git commit"
	echo
	echo "Arquivos em conflito:"
	git diff --name-only --diff-filter=U
	echo
	echo "Lembrete: o que é nosso fica em deploy/ e nos ganchos de custom.js/entrypoint.sh."
	echo "Prefira manter a versão do Jitsi e reaplicar o nosso gancho por cima."
	exit 1
fi

echo "merge limpo. Rodando os testes do que é nosso..."
if [ -f deploy/auth-gateway/server.test.js ]; then
	node --test deploy/auth-gateway/server.test.js
fi

echo
echo "Pronto. Revise o diff, commite e abra a PR:"
echo "  git diff --cached --stat"
echo "  git commit -m 'chore(epapo): atualiza a base para $TAG'"
echo "  git push -u origin $BRANCH"
echo "  https://github.com/Rede-ENois/epapo/pull/new/$BRANCH"

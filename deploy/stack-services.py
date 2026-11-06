#!/usr/bin/env python3
"""Descobre o projeto Compose e os serviços de uma stack do Portainer.

Os nomes dos containers de uma stack não são fixos: o Portainer usa o nome do
projeto como prefixo e o índice do serviço como sufixo (`<projeto>-<serviço>-1`).
Um health check com nomes escritos à mão reprova deploys que estão no ar
assim que o projeto é renomeado.

O projeto e os serviços são procurados em três fontes, nesta ordem, e a
primeira que responder é usada:

1. o stack file devolvido por `GET /api/stacks/<id>` (StackFileContent);
2. o compose que o próprio deploy gravou (`--compose-file`);
3. os labels `com.docker.compose.*` dos containers que o Docker tem agora.

A fonte 3 é a única que reflete o host, por isso é a única que prova alguma
coisa — as outras duas dizem o que o deploy *pretendia* criar. Ela só é a
última porque a API da stack precisa ser consultada antes de sabermos o nome
do projeto.

Uso:
    stack-services.py --project-from stack.json
    stack-services.py --services-of PROJETO stack.json containers.json compose.yml

Saída: o nome do projeto, ou os serviços separados por espaço, em uma linha.
"""

from __future__ import annotations

import argparse
import json
import re
import sys

SERVICE_LINE = re.compile(r"^  ([A-Za-z0-9][A-Za-z0-9_.-]*):\s*$")
TOP_LEVEL = re.compile(r"^\S")


def read_json(path: str):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def stack_file_services(stack: dict | None) -> list[str]:
    """Serviços declarados no stack file, na ordem do compose."""
    if not stack:
        return []
    return compose_services(stack.get("StackFileContent") or "")


def compose_services(content: str) -> list[str]:
    """Nomes dos serviços no nível superior de um `services:` de compose."""
    names: list[str] = []
    in_services = False
    for line in content.splitlines():
        if re.match(r"^services:\s*$", line):
            in_services = True
            continue
        if not in_services:
            continue
        if TOP_LEVEL.match(line):
            break
        match = SERVICE_LINE.match(line)
        if match:
            names.append(match.group(1))
    return names


def file_services(path: str) -> list[str]:
    try:
        with open(path, encoding="utf-8") as handle:
            return compose_services(handle.read())
    except OSError:
        return []


def labels_of(container: dict) -> dict:
    return container.get("Labels") or {}


def project_from_stack(stack: dict | None) -> str:
    if not stack:
        return ""
    return stack.get("Name") or ""


def project_from_labels(containers: list | None) -> str:
    """Projeto Compose com mais containers no host.

    Usado só quando a API da stack não devolve nome; o empate é resolvido pelo
    maior número de containers, e não pela ordem da resposta, para não depender
    de como o Docker serializa a lista.
    """
    counts: dict[str, int] = {}
    for container in containers or []:
        project = labels_of(container).get("com.docker.compose.project", "")
        if project:
            counts[project] = counts.get(project, 0) + 1
    if not counts:
        return ""
    return max(counts, key=counts.get)


def services_from_labels(containers: list | None, project: str) -> list[str]:
    found = set()
    for container in containers or []:
        labels = labels_of(container)
        if labels.get("com.docker.compose.project", "") == project:
            service = labels.get("com.docker.compose.service", "")
            if service:
                found.add(service)
    return sorted(found)


def resolve_services(
    stack: dict | None,
    containers: list | None,
    project: str,
    compose_path: str | None,
) -> list[str]:
    for candidate in (
        stack_file_services(stack),
        file_services(compose_path) if compose_path else [],
        services_from_labels(containers, project),
    ):
        if candidate:
            return candidate
    return []


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-from", metavar="STACK_JSON")
    parser.add_argument("--services-of", metavar="PROJECT")
    parser.add_argument("--containers", metavar="CONTAINERS_JSON")
    parser.add_argument("--compose", metavar="COMPOSE_YML")
    parser.add_argument("stack_json", nargs="?")
    args = parser.parse_args(argv)

    stack_path = args.stack_json or args.project_from

    if args.services_of is not None:
        containers = read_json(args.containers) if args.containers else None
        if not isinstance(containers, list):
            containers = None
        services = resolve_services(
            read_json(stack_path) if stack_path else None,
            containers,
            args.services_of,
            args.compose,
        )
        if not services:
            print(
                "nenhum serviço identificado: o stack file, o compose local e os "
                "labels do Docker não responderam",
                file=sys.stderr,
            )
            return 1
        print(" ".join(services))
        return 0

    if not stack_path:
        parser.error("informe o JSON da stack (posicional ou --project-from)")

    project = project_from_stack(read_json(stack_path))
    if not project and args.containers:
        containers = read_json(args.containers)
        project = project_from_labels(containers if isinstance(containers, list) else None)
    if not project:
        print("nome do projeto não identificado", file=sys.stderr)
        return 1
    print(project)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
#!/usr/bin/env bash
# Ekspertregisteret på NAS-en (WP-EX0b, HF4 EX-0 del b) - ÉN kommando fra repoets rot. Skrivende kommandoer krever JARVIS_EXPERTISE=true i `migrate`-tjenestens miljø (ellers nektes de helt; recall virker uansett) og er, unntatt request-publish, en DRY-RUN uten typet --confirm:
#   ops/nas/expert-registry.sh status --tenant tenant-<slug>                                                                     # les: flagget, migrasjon 190 og tellere
#   ops/nas/expert-registry.sh list   --tenant tenant-<slug>                                                                     # les: eksperter og versjoner (tilstand fra den hash-kjedede overgangsloggen)
#   ops/nas/expert-registry.sh show   --tenant tenant-<slug> --version exv1_<64 hex>                                             # les: én re-verifisert versjon (aldri pakketeksten)
#   ops/nas/expert-registry.sh verify --tenant tenant-<slug> [--expert <ekspert-id>]                                             # les: kjede og innhold for hver versjon
#   ops/nas/expert-registry.sh route  --tenant tenant-<slug> --risk-class <low|medium|high> --domain <d> [--jurisdiction <j>]   # les: hva ruteren ville valgt (kun id-er og avslagskoder)
#   ops/nas/expert-registry.sh import --tenant tenant-<slug> --stdin [--confirm tenant-<slug>] < utkast.json                      # registrerer et utkast som KANDIDAT (publiseres aldri her)
#   ops/nas/expert-registry.sh export --tenant tenant-<slug> --version exv1_<64 hex> --stdout [--audience <scope>] [--confirm tenant-<slug>] > pakke.json   # rettighetsfiltrert utlevering (revisjonsføres)
#   ops/nas/expert-registry.sh eval-register  --tenant tenant-<slug> --version exv1_<64 hex> --stdin [--confirm tenant-<slug>] < dossier.json               # eval-evidens og portens utfall
#   ops/nas/expert-registry.sh request-publish --tenant tenant-<slug> --version exv1_<64 hex> --stdout > forespørsel.json                               # det enheten skal signere (skriver ingenting)
#   ops/nas/expert-registry.sh publish --tenant tenant-<slug> --version exv1_<64 hex> --approval-stdin [--confirm tenant-<slug>] < godkjenning.json        # publiserer; ALLTID en signert v2-godkjenning
#   ops/nas/expert-registry.sh record-check --tenant tenant-<slug> --version exv1_<64 hex> --outcome verified|failed|source_changed [--confirm tenant-<slug>]
#   ops/nas/expert-registry.sh recall --tenant tenant-<slug> --version exv1_<64 hex> --reason <årsak> [--confirm tenant-<slug>]                          # ENDELIG tilbakekalling
# Hvorfor via `migrate`-tjenesten: den har runtime-rollens påloggingsopplysninger og eierens id (som org-admin/device-trust/authority-policy/product-usage). CLI-en kobler til som RUNTIME-rolle (aldri admin), så RLS og triggerne i migrasjon 190 gjelder.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). `--stdin`, `--approval-stdin` og `--stdout` kobler terminalen fra containeren
# (docker compose run -T); i --stdout-modus er stdout KUN den eksporterte pakken eller forespørselen (menneskelinjene går til stderr).
# Med JARVIS_EXPERT_VERIFY=on trenger request-publish og publish råkildene: `--bundle-stdin` leser dem (og ved publish godkjenningen) i én JSON-konvolutt fra stdin, se docs/runbooks/WPEX4_EXPERT_VERIFICATION.md §6.
# --file, --out, --approval-file og --quarantine <kilde-id>=<sti> gjelder stier INNE i containeren (ingen volummontering er satt opp): på NAS brukes --stdin, --approval-stdin, --bundle-stdin og --stdout. Uten --quarantine kjører ikke den ordrette kontrollen
# mot råkilder ved import (dry-run sier det).
# Se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/expert-registry.sh <status|list|show|verify|route|import|export|eval-register|request-publish|publish|record-check|recall> --tenant <id> [--flagg verdi]... (skrivende kommandoer krever JARVIS_EXPERTISE=true, recall unntatt, og er dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|list|show|verify|route|import|export|eval-register|request-publish|publish|record-check|recall) ;;
  *) usage ;;
esac

# `-T` (ingen pseudo-terminal) kun når innholdet leses fra stdin eller skrives til stdout: ellers ville en terminal-allokering ødelegge strømmen (og blande stderr inn i stdout).
# `--stdin`/`--approval-stdin`/`--bundle-stdin` uten omdirigering ville hengt og ventet på tastaturet: avvises her, FØR docker.
TTY_FLAG=()
for arg in "$@"; do
  if [ "$arg" = "--stdin" ] || [ "$arg" = "--approval-stdin" ] || [ "$arg" = "--bundle-stdin" ]; then
    [ ! -t 0 ] || { echo "$arg leser innholdet fra stdin: bruk  ... $arg < fil.json" >&2; exit 2; }
    TTY_FLAG=(-T)
  elif [ "$arg" = "--stdout" ]; then
    TTY_FLAG=(-T)
  fi
done

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps ${TTY_FLAG[@]+"${TTY_FLAG[@]}"} \
  migrate node --experimental-transform-types apps/api/src/expert-registry-main.ts "$@"

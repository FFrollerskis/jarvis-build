#!/usr/bin/env bash
# Erfaringsregisteret på NAS-en (WP-CI1a, HF6 CI-1) - ÉN kommando fra repoets rot. Eierens innsyn og sletting virker uansett JARVIS_CI_EXPERIENCE; `forget` og `purge` er tørrkjøringer uten --confirm:
#   ops/nas/experience-ledger.sh status --tenant tenant-<slug>                                        # les: flagget og tellere
#   ops/nas/experience-ledger.sh list   --tenant tenant-<slug> [--space business] [--outcome FAILED]  # les: erfaringer (kun referanser og lukkede felt)
#   ops/nas/experience-ledger.sh show   --tenant tenant-<slug> --id exp_<32 hex>                      # les: én erfaring med unnlatelser og korreksjoner
#   ops/nas/experience-ledger.sh forget --tenant tenant-<slug> --id exp_<32 hex> [--confirm tenant-<slug>]   # glem: slett og aldri fang kilden igjen
#   ops/nas/experience-ledger.sh purge  --tenant tenant-<slug> [--confirm tenant-<slug>]              # slett utløpte rader (den automatiske jobben går ikke med flagget av)
# Via `migrate`-tjenesten: den har runtime-rollens påloggingsopplysninger og eierens id (som de andre eier-CLI-ene). CLI-en kobler til som RUNTIME-rolle (aldri admin).
# Se docs/runbooks/WPCI1A_EXPERIENCE_LEDGER.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/experience-ledger.sh <status|list|show|forget|purge> --tenant <id> [--flagg verdi]...' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|list|show|forget|purge) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps -T \
  migrate node --experimental-transform-types apps/api/src/experience-ledger-main.ts "$@"

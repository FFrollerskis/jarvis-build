#!/usr/bin/env bash
# Ekspertregisteret på NAS-en (WP-EX0b, HF4 EX-0 del b) - ÉN kommando fra repoets rot. `import` og `export` er en DRY-RUN uten typet --confirm og krever JARVIS_EXPERTISE=true i `migrate`-tjenestens miljø (ellers nektes de helt):
#   ops/nas/expert-registry.sh status --tenant tenant-<slug>                                                                     # les: flagget, migrasjon 190 og tellere
#   ops/nas/expert-registry.sh list   --tenant tenant-<slug>                                                                     # les: eksperter og versjoner (tilstand fra den hash-kjedede overgangsloggen)
#   ops/nas/expert-registry.sh show   --tenant tenant-<slug> --version exv1_<64 hex>                                             # les: én re-verifisert versjon (aldri pakketeksten)
#   ops/nas/expert-registry.sh verify --tenant tenant-<slug> [--expert <ekspert-id>]                                             # les: kjede og innhold for hver versjon
#   ops/nas/expert-registry.sh import --tenant tenant-<slug> --stdin [--confirm tenant-<slug>] < utkast.json                      # registrerer et utkast som KANDIDAT (publiseres aldri her)
#   ops/nas/expert-registry.sh export --tenant tenant-<slug> --version exv1_<64 hex> --stdout [--audience <scope>] [--confirm tenant-<slug>] > pakke.json   # rettighetsfiltrert utlevering (revisjonsføres)
# Hvorfor via `migrate`-tjenesten: den har runtime-rollens påloggingsopplysninger og eierens id (som org-admin/device-trust/authority-policy/product-usage). CLI-en kobler til som RUNTIME-rolle (aldri admin), så RLS og triggerne i migrasjon 190 gjelder.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). `--stdin` og `--stdout` kobler terminalen fra containeren (docker compose run -T);
# i --stdout-modus er stdout KUN den eksporterte pakken (menneskelinjene går til stderr).
# --file, --out og --quarantine <kilde-id>=<sti> gjelder stier INNE i containeren (ingen volummontering er satt opp): på NAS brukes --stdin og --stdout. Uten --quarantine kjører ikke den ordrette kontrollen mot råkilder (dry-run sier det).
# Se docs/runbooks/WPEX0B_EXPERT_REGISTRY.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/expert-registry.sh <status|list|show|verify|import|export> --tenant <id> [--flagg verdi]... (import og export er dry-run uten --confirm; krever JARVIS_EXPERTISE=true)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|list|show|verify|import|export) ;;
  *) usage ;;
esac

# `-T` (ingen pseudo-terminal) kun når utkastet leses fra stdin eller pakken skrives til stdout: ellers ville en terminal-allokering ødelegge strømmen (og blande stderr inn i stdout).
# `--stdin` uten omdirigering ville hengt og ventet på tastaturet: avvises her, FØR docker.
TTY_FLAG=()
for arg in "$@"; do
  if [ "$arg" = "--stdin" ]; then
    [ ! -t 0 ] || { echo "--stdin leser utkastet fra stdin: bruk  ... --stdin < utkast.json" >&2; exit 2; }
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

#!/usr/bin/env bash
# Sikkerhetsnivå per virksomhet (WP-MCE1, HF4 Empire del a; DORMANT bak JARVIS_EMPIRE) - ÉN kommando på NAS-en, fra repoets rot. Ingen kommando setter eller senker et nivå (det er klasse D via api):
#   ops/nas/empire-tier.sh status [--tenant tenant-<slug>]                                   # les: lagret nivå, levende gulv og årsaker
#   ops/nas/empire-tier.sh reconcile --tenant tenant-<slug> [--confirm tenant-<slug>]         # tildel eller hev (aldri senk); dry-run uten --confirm
#   ops/nas/empire-tier.sh reconcile --all [--confirm all]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (samme argument som ops/nas/org-admin.sh). JARVIS_EMPIRE=on i .env kreves; uten den leses og skrives ingenting.
# Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng. Se docs/runbooks/WPMCE_EMPIRE.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/empire-tier.sh <status|reconcile> [--tenant <id>|--all] [--confirm <id>|all] (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|reconcile) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps -T \
  migrate node --experimental-transform-types apps/api/src/empire-tier-main.ts "$@"

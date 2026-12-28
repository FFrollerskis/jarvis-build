#!/usr/bin/env bash
# Org-budsjetter på NAS-en (WP-MC10 del a, HF3 MC-10) - ÉN kommando fra repoets rot. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/finance-budget.sh show --tenant tenant-<slug>
#   ops/nas/finance-budget.sh publish --tenant tenant-<slug> --budget <id> --period month|quarter|year --currency NOK --hard <minste enhet> [--soft <n>] [--provider p] [--category <4 sifre>] [--confirm tenant-<slug>]
#   ops/nas/finance-budget.sh publish --tenant tenant-<slug> --budget <id> --kind payout-cap --period day|month --currency NOK --hard <minste enhet> [--confirm tenant-<slug>]
#       (samlet utbetalingsgrense, håndheves alltid; uten en aktiv dagsgrense i valutaen nektes hver utbetaling - docs/runbooks/WPSECFIX28_PAYOUT_CAP.md)
#   ops/nas/finance-budget.sh retire --tenant tenant-<slug> --budget <id> [--confirm tenant-<slug>]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, og runtime-rollen har kun SELECT på finance_budgets, migrasjon 178) - samme argument som ops/nas/authority-policy.sh.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). Se docs/runbooks/WPMC10_FINANCE_ORG.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/finance-budget.sh <show|publish|retire> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  show|publish|retire) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps \
  migrate node --experimental-transform-types apps/api/src/finance-budget-main.ts "$@"

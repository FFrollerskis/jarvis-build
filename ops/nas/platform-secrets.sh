#!/usr/bin/env bash
# Plattformens hemmelighetsregister og platform-vault (WP-MC5a, DORMANT) - ÉN kommando på NAS-en, fra repoets rot:
#   ops/nas/platform-secrets.sh status                                         # bryter, rolle, tellinger (ingenting skrives)
#   ops/nas/platform-secrets.sh seed --environment prod                        # tørrkjøring: viser hva som ville registreres
#   ops/nas/platform-secrets.sh seed --environment prod --confirm prod         # registrerer metadata (idempotent; aldri verdier)
#   ops/nas/platform-secrets.sh list | show <id> | audit <id> | stale [--json] | ev17 | reconcile | verify-vault
#   ops/nas/platform-secrets.sh mark-migrated <id> [--owner-confirmed]         # etter at DU har flyttet/rotert verdien (vault-oppføringer verifiseres i hvelvet, aldri lest)
#   ops/nas/platform-secrets.sh mark-rotated <id> [--procedure-tested] | require-rotation <id> --reason <årsak> | confirm-legacy-removed <id> | sync-rotation
#   ops/nas/platform-secrets.sh register ... | update <id> ... | retire <id> --reason <årsak> --confirm <id>   # tørrkjøring uten --confirm
# Ingen kommando leser, skriver eller viser en hemmelighetsverdi. Verdiflyttingen er DIN handling i Infisical (docs/runbooks/WPMC5A_PLATFORM_SECRETS.md, trinn S1-S10).
# Hvorfor via `migrate`-tjenesten: kun den får plattformens nøkler (JARVIS_PLATFORM_DB_*, INFISICAL_PLATFORM_*) - api/worker/voice/browser får dem ALDRI (compose + vakttest), samme argument som ops/nas/provision-business-tenant.sh.
# DORMANT: uten JARVIS_PLATFORM_VAULT=on i .env gjør kommandoen ingenting (melder det og avslutter med kode 5).
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE. Utdata kan omdirigeres (f.eks. `stale --json > stale.json`): ingen TTY allokeres.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"
COMMANDS=" status verify-vault reconcile seed list show audit stale ev17 sync-rotation register update mark-migrated confirm-legacy-removed mark-rotated require-rotation retire "

usage() {
  echo 'bruk: ops/nas/platform-secrets.sh <kommando> [argumenter]' >&2
  echo "kommandoer:${COMMANDS}" >&2
  exit 2
}

[ $# -ge 1 ] || usage
CMD="$1"
shift
case "$COMMANDS" in
  *" $CMD "*) ;;
  *) usage ;;
esac

# Kontrolltegn i et argument er alltid en feil (innlimt tekst fra en terminal/side); selve valideringen gjør CLI-en.
for arg in "$@"; do
  # grep leser linje for linje (linjeskiftet er ikke «i» noen linje), så nylinje sjekkes for seg.
  case "$arg" in
    *$'\n'*) echo "ugyldig argument (kontrolltegn)" >&2; exit 2 ;;
  esac
  if printf '%s' "$arg" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    echo "ugyldig argument (kontrolltegn)" >&2
    exit 2
  fi
done

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps -T \
  migrate node --experimental-transform-types apps/api/src/platform-secrets-main.ts "$CMD" "$@"

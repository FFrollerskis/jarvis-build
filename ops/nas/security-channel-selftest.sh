#!/usr/bin/env bash
# Selvtest av den uavhengige varslingskanalen (WP-MC13a, HF3 MC-13 del a) - ÉN kommando fra repoets rot:
#   ops/nas/security-channel-selftest.sh status                      # er kanalen konfigurert? Leser miljøet og hemmelighetsleverandøren (Infisical, hvis satt opp), sender ingenting
#   ops/nas/security-channel-selftest.sh send                        # tørrkjøring (ingenting sendt)
#   ops/nas/security-channel-selftest.sh send --confirm send-test    # sender ÉT fast testvarsel til mottakeren og skriver resultatet (ok/feil, aldri innhold)
# Kjør den FØR JARVIS_MC_SECEVENTS slås på og etter hver endring av mottaker eller nøkkel (JARVIS_SECEVENTS_* i .env). Kommandoen kjører i `api`-tjenesten (den har kanalens miljø; ingen databasetilgang trengs).
# Utdata er én JSON-linje med lukkede felt; mottaker, avsender, konto og nøkkel skrives aldri. Avslutningskode 0 = klar/vellykket, 1 = ikke klar/mislyktes, 2 = feil bruk. Se docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/security-channel-selftest.sh status | send [--confirm send-test]' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|send) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps \
  api node --experimental-transform-types apps/api/src/security-channel-selftest-main.ts "$@"

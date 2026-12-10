#!/usr/bin/env bash
# Device trust på NAS-en (WP-MC4a, HF3 MC-4 del a) - ÉN kommando fra repoets rot. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/device-trust.sh status --tenant tenant-<slug> [--person <person_id>]                                         # les: enhetene, tillit (kilde/årsak), posture - aldri nøkler
#   ops/nas/device-trust.sh set-state --tenant tenant-<slug> --device <device_id> --to limited|trusted [--confirm tenant-<slug>]
#   ops/nas/device-trust.sh revoke-all --tenant tenant-<slug> --scope person|person_all_orgs|tenant [--person <person_id>] --reason "begrunnelse" [--confirm tenant-<slug>]
#                                                                                                                      # «logg ut alle enheter»: nøkler, grants, ventende bekreftelser, ubrukte innrullingsbilletter
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, Remediering del 2) - samme argument som ops/nas/org-admin.sh.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet).
# Etter revoke-all må enhetene rulles inn på nytt med en ny billett (ops/nas/enroll-device.sh). Se docs/runbooks/WPMC4A_DEVICE_TRUST.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/device-trust.sh <status|set-state|revoke-all> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|set-state|revoke-all) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps \
  migrate node --experimental-transform-types apps/api/src/device-trust-main.ts "$@"

#!/usr/bin/env bash
# Organisasjonsmodellen på NAS-en (WP-MC2, HF3 MC-2) - ÉN kommando fra repoets rot. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/org-admin.sh status --tenant tenant-<slug>                                                     # les: profil, livssyklus, medlemmer, siste hendelser
#   ops/nas/org-admin.sh backfill                                                                           # dry-run: hvilke business-tenants mangler organisasjonsprofil
#   ops/nas/org-admin.sh backfill --confirm backfill                                                        # kjører bakfyllingen (idempotent)
#   ops/nas/org-admin.sh lifecycle --tenant tenant-<slug> --to suspended --reason "begrunnelse" [--evidence-ref <id>] [--fact owner_confirmed]... [--confirm tenant-<slug>]
#   ops/nas/org-admin.sh member-status   --tenant tenant-<slug> --person <person_id> --to suspended --reason "begrunnelse" [--confirm tenant-<slug>]
#   ops/nas/org-admin.sh member-roles    --tenant tenant-<slug> --person <person_id> --roles owner,viewer_auditor [--confirm tenant-<slug>]
#   ops/nas/org-admin.sh member-limits   --tenant tenant-<slug> --person <person_id> --limit 100000:NOK|none [--confirm tenant-<slug>]
#   ops/nas/org-admin.sh member-validity --tenant tenant-<slug> --person <person_id> --valid-from 2027-01-01|none --valid-to none [--confirm tenant-<slug>]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, Remediering del 2) - samme argument som ops/nas/provision-business-tenant.sh.
# --confirm må være NØYAKTIG tenant-id-en (backfill: ordet «backfill»). Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet).
# Uten JARVIS_MC_MEMBERSHIP_V2=true i .env lagres endringene, men håndheves ikke - kommandoen sier det. Se docs/runbooks/WPMC2_ORG_SCHEMA.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/org-admin.sh <status|backfill|lifecycle|member-status|member-roles|member-limits|member-validity> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|backfill|lifecycle|member-status|member-roles|member-limits|member-validity) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps \
  migrate node --experimental-transform-types apps/api/src/org-admin-main.ts "$@"

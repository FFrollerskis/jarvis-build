#!/usr/bin/env bash
# Company Lock på NAS-en (WP-MC4b, HF3 MC-4 del b) - ÉN kommando fra repoets rot. Skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/company-lock.sh status --tenant tenant-<slug>                                                        # les: tier (rå og effektiv), gjeldende policy (klartekst) og hver versjons kontrollsum
#   ops/nas/company-lock.sh list-invalid-tiers                                                                    # les: organisasjoner med en tier utenfor vokabularet (de blokkerer oppdateringer av organisasjonsraden til set-tier retter dem)
#   ops/nas/company-lock.sh template                                                                              # skriver standardpolicyen som JSON (utgangspunkt; en policy kan KUN stramme)
#   ops/nas/company-lock.sh set-tier --tenant tenant-<slug> --tier standard|elevated|high|none [--confirm tenant-<slug>]
#   ops/nas/company-lock.sh publish --tenant tenant-<slug> --stdin --reason "begrunnelse" [--confirm tenant-<slug>] < policy.json
#   ops/nas/company-lock.sh publish --tenant tenant-<slug> --file <sti i containeren> --reason "begrunnelse" [--confirm tenant-<slug>]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, og runtime-rollen har kun SELECT på org_lock_policies) - samme argument som ops/nas/authority-policy.sh.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). `--stdin` kobler terminalen til CLI-en.
# Tier og policy får virkning først når api og worker kjører med JARVIS_MC_COMPANY_LOCK=observe (revisjon) eller enforce. Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/company-lock.sh <status|list-invalid-tiers|template|set-tier|publish> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|list-invalid-tiers|template|set-tier|publish) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

# `-T` (ingen pseudo-terminal) kun når policyen leses fra stdin: ellers ville en terminal-allokering ødelegge innstrømmingen.
TTY_FLAG=()
for arg in "$@"; do
  if [ "$arg" = "--stdin" ]; then TTY_FLAG=(-T); fi
done

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps ${TTY_FLAG[@]+"${TTY_FLAG[@]}"} \
  migrate node --experimental-transform-types apps/api/src/company-lock-main.ts "$@"

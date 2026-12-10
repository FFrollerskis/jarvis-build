#!/usr/bin/env bash
# Authority-policyer på NAS-en (WP-MC7, HF3 MC-7) - ÉN kommando fra repoets rot. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/authority-policy.sh status --tenant tenant-<slug>                                                          # les: relasjon, gjeldende policy (innhold i klartekst, kontrollsum), historikk
#   ops/nas/authority-policy.sh verify --tenant tenant-<slug>                                                          # les: format og kontrollsum for HVER versjon
#   ops/nas/authority-policy.sh template --kind owner|external                                                         # skriver standardpolicyen som JSON (utgangspunkt for en egen policy)
#   ops/nas/authority-policy.sh seed --tenant tenant-<slug> --kind owner|external --reason "begrunnelse" [--confirm tenant-<slug>]   # versjon 1
#   ops/nas/authority-policy.sh publish --tenant tenant-<slug> --stdin --reason "begrunnelse" [--confirm tenant-<slug>] < policy.json  # neste versjon fra stdin
#   ops/nas/authority-policy.sh publish --tenant tenant-<slug> --file <sti i containeren> --reason "begrunnelse" [--confirm tenant-<slug>]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, og runtime-rollen har kun SELECT på authority_policies: både seeding og publisering er admin-/CLI-handlinger, migrasjon 165) - samme argument som ops/nas/org-admin.sh.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). `--stdin` kobler terminalen til containeren (docker compose run -T).
# En ny versjon gjør utestående godkjenninger v2 under den forrige ugyldige (policy_version_mismatch): publiser når ingen godkjenning venter. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/authority-policy.sh <status|verify|template|seed|publish> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|verify|template|seed|publish) ;;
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
  migrate node --experimental-transform-types apps/api/src/authority-policy-main.ts "$@"

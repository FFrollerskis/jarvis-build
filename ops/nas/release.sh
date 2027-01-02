#!/usr/bin/env bash
# Utgivelsesregisteret på NAS-en (WP-EV8 del a, HF2 §15) - ÉN kommando fra repoets rot. Registeret UTFØRER ingenting: det holder rede på trinnene (shadow -> staging -> canary -> full), budsjettet, manifester og last-known-good.
# Skrivende kommandoer krever JARVIS_EV_RELEASE_PLANE=on i `migrate`-tjenestens miljø (ellers nektes de helt) og er en TØRRKJØRING uten typet --confirm <tenant_id>:
#   ops/nas/release.sh status                                                                                       # les: frys, budsjett, last-known-good, kjeden og siste utgivelser
#   ops/nas/release.sh lkg [--release <id>]                                                                         # les: siste kjente gode (med --release: den som ikke er utgivelsens egen commit), JSON
#   ops/nas/release.sh preflight --release <id> --stage canary|full [--confirm tenant-<slug>]                       # les: ville utrullingsporten sagt ja? (skriver ingenting)
#   ops/nas/release.sh plan --sha <40 hex> --class E0|E1|E2 --kind <type> [--confirm tenant-<slug>]                 # ny utgivelse i shadow (E3 avvises)
#   ops/nas/release.sh advance --release <id> --to staging|canary|full [--eval evc_<32 hex>] [--review <ref>] [--confirm tenant-<slug>]
#                                                                                                                   # neste trinn (må nevnes), kun hvis porten tillater
#   ops/nas/release.sh record deploy --release <id> --stage staging|canary|full [--confirm tenant-<slug>]           # du har rullet ut selv (utføreren ops/release/release-exec.sh bruker --gated)
#   ops/nas/release.sh record rollback --release <id> --reason <årsak> [--confirm tenant-<slug>]                    # du har rullet tilbake selv (gjelder commiten)
#   ops/nas/release.sh record abandon --release <id> [--confirm tenant-<slug>]                                      # lukk en utgivelse som aldri var i canary/full
#   ops/nas/release.sh record manifest --sha <40 hex> [--release <id>] --health healthy|unhealthy|unknown [--lkg] [--manual-baseline] --manifest-stdin [--confirm tenant-<slug>] < manifest.json
# Manifestet er JSON: {"images": {"api": "sha256:<64 hex>"}, "config_hash": "<64 hex>", "migration_head": "<siste migrasjonsfil>"}. Se docs/runbooks/WPEV8_RELEASE_PLANE.md.
# Hvorfor via `migrate`-tjenesten: den har eierens id og begge rollenes påloggingsopplysninger (lesing med runtime, skriving med admin). Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/release.sh <status|lkg|preflight|plan|advance|record deploy|record rollback|record abandon|record manifest> [--flagg verdi]... (skrivende kommandoer krever JARVIS_EV_RELEASE_PLANE=on og er tørrkjøring uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|lkg|preflight|plan|advance|record) ;;
  *) usage ;;
esac

# `-T` (ingen pseudo-terminal) kun når manifestet leses fra stdin. Uten omdirigering ville lesingen hengt og ventet på tastaturet: avvises her, FØR docker.
TTY_FLAG=()
for arg in "$@"; do
  if [ "$arg" = "--manifest-stdin" ]; then
    [ ! -t 0 ] || { echo "$arg leser manifestet fra stdin: bruk  ... $arg < manifest.json" >&2; exit 2; }
    TTY_FLAG=(-T)
  fi
done

[ -n "$(type -P docker || true)" ] || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps ${TTY_FLAG[@]+"${TTY_FLAG[@]}"} \
  migrate node --experimental-transform-types apps/api/src/release-main.ts "$@"

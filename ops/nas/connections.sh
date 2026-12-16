#!/usr/bin/env bash
# Tilkoblingsregister per organisasjon (WP-MC6a, HF3 MC-6 del a; DORMANT bak JARVIS_MC_CONNECTIONS) - ÉN kommando på NAS-en, fra repoets rot. KUN metadata: ingen kommando leser, skriver eller viser en hemmelighetsverdi, og ingen kommando kaller en leverandør. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/connections.sh status [--tenant tenant-<slug>]                                                   # flaggets modus og konfigurasjonskontroll; med --tenant: tellinger per status, modus, miljø og provider-verifiseringene
#   ops/nas/connections.sh list --tenant tenant-<slug> [--environment prod] [--status active] [--connector <id>] [--mode <modus>]   # les: tilkoblingene
#   ops/nas/connections.sh show --tenant tenant-<slug> --connection conn_<26 tegn>                           # les: én tilkobling med hendelser, provider-verifisering og hva gatewayen avgjør nå
#   ops/nas/connections.sh register --tenant tenant-<slug> --environment prod --mode organization_owned|delegated_user|restricted_finance|ai_provider --connector <id> --label <etikett> --data-class <klasse> \
#       [--scopes <a,b>] [--secret-ref sref_<26 tegn>] [--person <id>] [--confirm tenant-<slug>]
#   ops/nas/connections.sh link --tenant tenant-<slug> --connection <conn_id> --secret-ref <sref_id> [--confirm <conn_id>]
#   ops/nas/connections.sh verify --tenant tenant-<slug> --connection <conn_id> --outcome verified|failed [--expires <ISO>] [--confirm <conn_id>]   # REGISTRER resultatet av en kontroll (ingen leverandørkall)
#   ops/nas/connections.sh activate --tenant tenant-<slug> --connection <conn_id> [--allow-unverified] [--confirm <conn_id>]
#   ops/nas/connections.sh suspend | resume | revoke | retire --tenant tenant-<slug> --connection <conn_id> --reason <kode> [--confirm <conn_id>]
#   ops/nas/connections.sh suspend-all | revoke-all --tenant tenant-<slug> --reason <kode> [--environment prod] [--connector <id>] [--mode <modus>] [--confirm tenant-<slug>]     # NØDBREMS for hele organisasjonen
#   ops/nas/connections.sh sweep (--tenant tenant-<slug> | --all) [--limit <n>] [--confirm tenant-<slug>|all]  # periodisk gjennomgang: strammer inn, speiler rotasjon/verifisering som degraded (en måling), utløper provider-verifiseringer
#   ops/nas/connections.sh provider-list --tenant tenant-<slug> [--provider <slug>]                          # les: provider-verifiseringene
#   ops/nas/connections.sh provider-seed --tenant tenant-<slug> --providers <a,b> [--confirm tenant-<slug>]  # start verifiseringen (idempotent)
#   ops/nas/connections.sh provider-set --tenant tenant-<slug> --verification pver_<26 tegn> --to pending|passed|failed|waived [--evidence <ref>] [--expires <ISO>] [--confirm <pver_id>]
#   ops/nas/connections.sh provider-rerun --tenant tenant-<slug> --provider <slug> --reason <kode> [--kind legal|technical] [--confirm tenant-<slug>]
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE; runtime-rollen kan kun lese registeret) - samme argument som ops/nas/vault-refs.sh og ops/nas/device-trust.sh.
# --confirm må være NØYAKTIG det dry-run-linjen oppgir (tilkoblings-/verifiserings-id for én rad, ellers tenant-id; `sweep --all`: all). Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet).
# En tilbakekalling stopper kall UMIDDELBART (gatewayen leser registeret ved hvert kall); cacher i api/worker invalideres av hendelseskøen (pollintervall). Se docs/runbooks/WPMC6A_CONNECTIONS.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE. Ingen TTY allokeres.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"
COMMANDS=" status list show register link verify activate suspend resume revoke retire suspend-all revoke-all sweep provider-list provider-seed provider-set provider-rerun "

usage() {
  echo 'bruk: ops/nas/connections.sh <kommando> [--flagg verdi]... (dry-run uten --confirm)' >&2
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
  migrate node --experimental-transform-types apps/api/src/connections-main.ts "$CMD" "$@"

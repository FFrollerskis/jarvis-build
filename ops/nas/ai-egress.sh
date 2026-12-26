#!/usr/bin/env bash
# AI-grensen (WP-MC6b, HF3 §7; DORMANT bak JARVIS_MC_AI_EGRESS) - ÉN kommando på NAS-en, fra repoets rot. KUN metadata: ingen kommando leser, skriver eller viser en hemmelighetsverdi, og ingen kommando kaller en leverandør. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/ai-egress.sh status [--tenant tenant-<slug>]          # flaggets modus, registeret og underdatabehandlerne; med --tenant: hva porten avgjør NÅ (S1/S2) per ekstern leverandør
#   ops/nas/ai-egress.sh policy-list --tenant tenant-<slug>        # les: organisasjonens modellpolicy
#   ops/nas/ai-egress.sh policy-set --tenant tenant-<slug> --provider <slug|'*'> --decision allow|deny [--max-class S0|S1|S2] --reason owner_decision|provider_changed|terms_changed|data_class_changed|incident [--confirm tenant-<slug>]
#   ops/nas/ai-egress.sh registry-set --provider <slug> --service llm|stt|tts|image|video|embedding --reason <kode> [--verification VERIFIED|NOT_VERIFIED|EXPIRED|REVOKED --evidence <ref> --owner <ref> [--expires <ISO>]]
#       [--max-class S0|S1|S2|S3] [--enabled true|false] [--endpoint-hosts <a,b>] [--dpa <v>] [--transfer <v>] [--training <v>] [--retention <v>] [--zero-retention <v>] [--regions <a,b>] [--legal-entity <tekst>] [--confirm <slug>/<tjeneste>]
#   ops/nas/ai-egress.sh subprocessor-set --subprocessor <slug> --reason <kode> [--provider <slug>] [--name <tekst>] [--role <rolle>] [--location <v>] [--transfer-review <v>] [--verification ...] [--confirm <slug>]
# Organisasjonens provider-verifisering (juridisk og teknisk, kreves for S2) registreres med ops/nas/connections.sh provider-seed|provider-set.
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen (api/worker kan kun lese registeret og kun legge til `deny` i policyen). --confirm må være NØYAKTIG det dry-run-linjen oppgir. Se docs/runbooks/WPMC6B_AI_EGRESS.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE. Ingen TTY allokeres.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"
COMMANDS=" status policy-list policy-set registry-set subprocessor-set "

usage() {
  echo 'bruk: ops/nas/ai-egress.sh <kommando> [--flagg verdi]... (dry-run uten --confirm)' >&2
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
  migrate node --experimental-transform-types apps/api/src/ai-egress-main.ts "$CMD" "$@"

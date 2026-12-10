#!/usr/bin/env bash
# Sanitert eksport-gate (WP-MC5b, HF3 MC-5 del b, K7/VT6; DORMANT: kjører kun når DU kjører det) - ÉN kommando på NAS-en, fra repoets rot. Den ENESTE veien en tenants data forlater produksjon mot staging: closed allowlist, pseudonymisering med et saltet HMAC som forkastes,
# fritekst fjernet, hele utdata skannet (hemmeligheter og PII). Eksport leser KUN fra prod (JARVIS_ENV=prod, READ ONLY) og skriver KUN en fil; innlasting skriver KUN i staging (JARVIS_ENV=staging). Begge er en DRY-RUN uten typet --confirm:
#   ops/nas/sanitized-export.sh allowlist                                                       # hva som kan eksporteres og hvordan hver kolonne behandles (ingen database)
#   ops/nas/sanitized-export.sh export --tenant tenant-<slug> --target-environment staging      # tørrkjøring: hele rørledningen i minnet, ingen fil, ingen revisjon
#   ops/nas/sanitized-export.sh export --tenant tenant-<slug> --target-environment staging --confirm tenant-<slug> --out <fil>
#                                                                                               # skriver eksportfilen til <fil> (modus 0600, overskriver ALDRI; fjernes hvis kjøringen feiler); revisjon vault.export_run skrives FØR filen frigis
#   ops/nas/sanitized-export.sh import --in <fil> [--confirm exp_<32 hex>]                      # i STAGING-miljøet: leser filen, validerer på nytt, og skriver i én transaksjon (tørrkjøring rulles tilbake)
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE) - samme argument som ops/nas/device-trust.sh og ops/nas/vault-refs.sh. Eksport KJØRES i prod-stacken, innlasting i staging-stacken (hver sin .env/compose-fil).
# Filen inneholder ingen ekte verdier, men er ikke et sikkerhetsobjekt: overfør den bevisst og slett den etter innlasting. Saltet lages per kjøring og kan ikke oppgis (ingen flagg, ingen miljøvariabel).
# Se docs/runbooks/WPMC5B_VAULT_V2.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"
COMMANDS=" allowlist export import "

usage() {
  echo 'bruk: ops/nas/sanitized-export.sh <allowlist|export|import> [--flagg verdi]... (dry-run uten --confirm; export: --out <fil> sammen med --confirm; import: --in <fil>)' >&2
  echo "kommandoer:${COMMANDS}" >&2
  exit 2
}

fail() {
  echo "$1" >&2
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
    *$'\n'*) fail "ugyldig argument (kontrolltegn)" ;;
  esac
  if printf '%s' "$arg" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    fail "ugyldig argument (kontrolltegn)"
  fi
done

# --out (kun export) og --in (kun import) er VERTENS filer: de tas ut her, resten går uendret videre til CLI-en i containeren.
OUT=""
IN=""
HAS_CONFIRM="no"
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] || fail "--out mangler verdi"
      [ -z "$OUT" ] || fail "--out er oppgitt flere ganger"
      OUT="$2"
      shift 2
      ;;
    --in)
      [ $# -ge 2 ] || fail "--in mangler verdi"
      [ -z "$IN" ] || fail "--in er oppgitt flere ganger"
      IN="$2"
      shift 2
      ;;
    --confirm)
      HAS_CONFIRM="yes"
      ARGS+=("$1")
      shift
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

case "$CMD" in
  allowlist)
    [ -z "$OUT" ] && [ -z "$IN" ] || fail "allowlist tar ingen --out/--in"
    ;;
  export)
    [ -z "$IN" ] || fail "--in hører til import"
    if [ "$HAS_CONFIRM" = "yes" ]; then
      [ -n "$OUT" ] || fail "en bekreftet eksport krever --out <fil> (filen er resultatet; den skrives aldri til terminalen)"
    else
      [ -z "$OUT" ] || fail "--out brukes kun sammen med --confirm (uten --confirm er det en tørrkjøring som ikke skriver noen fil)"
    fi
    ;;
  import)
    [ -z "$OUT" ] || fail "--out hører til export"
    [ -n "$IN" ] || fail "import krever --in <fil>"
    [ -f "$IN" ] || fail "finner ikke eksportfilen $IN"
    [ -r "$IN" ] || fail "kan ikke lese eksportfilen $IN"
    ;;
esac

command -v docker >/dev/null 2>&1 || fail "docker finnes ikke - kjør dette på NAS-en"
[ -f "$COMPOSE_FILE" ] || fail "finner ikke $COMPOSE_FILE"
[ -f "$ENV_FILE" ] || fail "finner ikke env-filen $ENV_FILE (compose trenger den)"

run_cli() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps -T \
    migrate node --experimental-transform-types apps/api/src/sanitized-export-main.ts "$CMD" "${ARGS[@]+"${ARGS[@]}"}"
}

if [ "$CMD" = "import" ]; then
  run_cli < "$IN"
elif [ -n "$OUT" ]; then
  # Eksportfilen: aldri overskriv (noclobber + eksplisitt sjekk), modus 0600 (umask), fjern en halvferdig fil hvis kjøringen feiler.
  [ ! -e "$OUT" ] || fail "$OUT finnes allerede (eksporten overskriver aldri en fil)"
  [ -d "$(dirname -- "$OUT")" ] || fail "mappen til $OUT finnes ikke"
  umask 077
  set -o noclobber
  if run_cli < /dev/null > "$OUT"; then
    echo "eksportfilen er skrevet til $OUT (modus 0600). Legg den i staging med: ops/nas/sanitized-export.sh import --in $OUT" >&2
  else
    STATUS=$?
    rm -f -- "$OUT"
    exit "$STATUS"
  fi
else
  run_cli < /dev/null
fi

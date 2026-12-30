#!/usr/bin/env bash
# Backup-livssyklus på NAS-en (OPS2b). KUN eier-startet - ingen Jarvis-komponent kaller dette skriptet.
#   ops/backup/nas-lifecycle.sh <backup-mappe> catalog rebuild|repair|verify|show [flagg ...]
#   ops/backup/nas-lifecycle.sh <backup-mappe> offsite-retention plan|apply [flagg ...]
#   ops/backup/nas-lifecycle.sh <backup-mappe> key-check [flagg ...]
# Samme innlesing av .env som nas-schedule.sh, men KUN JARVIS_BACKUP_* (ingen DB-passord eller andre hemmeligheter: disse kommandoene trenger ikke databasen).
# Den OFFENTLIGE age-nøkkelen leses fra ~/.jarvis-backup-recipient (privatnøkkelen skal IKKE finnes på NAS-en). Miljøet vinner over .env.
# Exit-koder: se ops/backup/lifecycle.mjs (0 ok · 1 konfig · 2 kontrollen feilet · 3 opptatt · 4 kan ikke avgjøres).
set -euo pipefail

usage() { echo "bruk: nas-lifecycle.sh <backup-mappe> catalog rebuild|repair|verify|show | offsite-retention plan|apply | key-check [flagg ...]" >&2; exit 1; }
[ $# -ge 2 ] || usage
OUT_DIR="$1"
CMD="$2"
shift 2
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
RECIPIENT_FILE="${JARVIS_BACKUP_RECIPIENT_FILE:-$HOME/.jarvis-backup-recipient}"

[ -f "$ROOT/.env" ] || { echo "finner ikke $ROOT/.env" >&2; exit 1; }

# Siste forekomst av NAVN i .env, uten CR (Windows-linjeskift, D-371), uten omsluttende anførselstegn og uten etterfølgende « # kommentar» (compose-stil).
env_value() {
  local line value
  line="$(grep -E "^$1=" "$ROOT/.env" | tail -n1 || true)"
  value="${line#*=}"
  value="${value%$'\r'}"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
    *) value="${value%% \#*}"; value="${value%"${value##*[![:space:]]}"}" ;;
  esac
  printf '%s' "$value"
}

# JARVIS_BACKUP_* fra .env (kun navn som matcher mønsteret). Miljøet som allerede er satt vinner; tomme verdier = usatt.
while IFS= read -r name; do
  [[ "$name" =~ ^JARVIS_BACKUP_[A-Z0-9_]+$ ]] || continue
  if [ -n "${!name+x}" ]; then continue; fi
  value="$(env_value "$name")"
  [ -n "$value" ] || continue
  export "$name=$value"
done < <(grep -oE '^JARVIS_BACKUP_[A-Z0-9_]+=' "$ROOT/.env" | sed 's/=$//' | sort -u || true)

if [ -f "$RECIPIENT_FILE" ]; then
  JARVIS_BACKUP_AGE_RECIPIENT="$(head -n1 "$RECIPIENT_FILE" | tr -d '[:space:]')"
  export JARVIS_BACKUP_AGE_RECIPIENT
fi

cd "$ROOT"
case "$CMD" in
  catalog)
    SUB="${1:?bruk: nas-lifecycle.sh <backup-mappe> catalog rebuild|repair|verify|show}"
    shift
    exec node "$HERE/lifecycle.mjs" catalog "$SUB" --out "$OUT_DIR" "$@"
    ;;
  offsite-retention)
    SUB="${1:?bruk: nas-lifecycle.sh <backup-mappe> offsite-retention plan|apply}"
    shift
    # `plan` og `apply` kontrollerer fjernsettene mot manifestet og kan måtte kryptere det: NAS-er leveres uten `age` (samme engangs-container som nas-schedule.sh, D-370).
    if { [ "$SUB" = "plan" ] || [ "$SUB" = "apply" ]; } && ! command -v age >/dev/null 2>&1; then
      export JARVIS_AGE_BIN="$HERE/age-docker.sh"
      "$JARVIS_AGE_BIN" --ensure-image
    fi
    exec node "$HERE/lifecycle.mjs" offsite-retention "$SUB" --out "$OUT_DIR" "$@"
    ;;
  key-check)
    exec node "$HERE/lifecycle.mjs" key-check --out "$OUT_DIR" "$@"
    ;;
  *)
    echo "ukjent kommando: $CMD (catalog|offsite-retention|key-check)" >&2
    exit 1
    ;;
esac

#!/usr/bin/env bash
# Recovery, gjenopprettingskontakter og succession på NAS-en (WP-MC4b, HF3 MC-4 del b) - ÉN kommando fra repoets rot. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/recovery.sh status [--tenant tenant-<slug>] [--recovery rec-<uuid>]                                   # les: forløp (tilstand, nedkjøling, steg, godkjenninger); aldri token, kontakt eller kilde
#   ops/nas/recovery.sh request --tenant T --person P --kind lost_device|new_passkey|account_recovery [--confirm T]
#   ops/nas/recovery.sh approve|deny|cancel --tenant T --recovery R [--confirm T]                                  # operatørens beslutning (approve gjelder aldri en succession)
#   ops/nas/recovery.sh approve-signed --tenant T --recovery R --stdin [--confirm T] < godkjenning.json           # en SIGNERT godkjenning (org-eier / custodian)
#   ops/nas/recovery.sh complete --tenant T --recovery R [--device-kind iphone|mac|...] [--confirm T]             # fullfører; innrullingsbilletten vises KUN nå
#   ops/nas/recovery.sh contact-add --tenant T --person P --kind sms|telegram [--secret-key RECOVERY_CONTACT_<16 hex>] [--confirm T]   # nøkkelnavnet er AVLEDET av (tenant, person, plass): uten --secret-key velges første ledige plass og navnet SKRIVES UT
#                                                                                                                          # (også i dry-run; legg verdien hos hemmelighetsleverandøren under det navnet FØR --confirm; verdien ligger aldri her)
#   ops/nas/recovery.sh contact-test|contact-confirm|contact-remove --tenant T --contact rcn-<uuid> [--code KODE] [--confirm T]
#   ops/nas/recovery.sh contact-cancel-change --tenant T --contact rcn-<uuid> --code rct_<48 hex> [--confirm T]                  # den GAMLE kontaktens avbruddskode avbryter et pågående bytte
#   ops/nas/recovery.sh succession-enable|succession-disable --tenant T [--confirm T]
#   ops/nas/recovery.sh succession-custodian-add|succession-custodian-remove --tenant T --person P [--confirm T]
#   ops/nas/recovery.sh succession-start --tenant T --subject P --trigger X --proof-kind K --proof-ref R [--cooling-off-s N] [--confirm T]
#   ops/nas/recovery.sh succession-complete --tenant T --recovery R --capabilities a,b --days N [--confirm T]
#   ops/nas/recovery.sh succession-revoke --tenant T --recovery R [--person P] [--confirm T]
#   ops/nas/recovery.sh succession-simulate --tenant T --subject P [--capabilities a,b --days N]                   # tørrkjøring: ingen recovery, ingen sending (den årlige øvelsen)
#   ops/nas/recovery.sh succession-status --tenant T
# Hvorfor via `api`-tjenesten (og ikke `migrate`): varslene sendes over SAMME kanal som api, og kontaktverdiene (telefon/chat-id) leses fra SAMME hemmelighetsleverandør; `migrate` har bevisst ikke den (remediering del 2). Admin-databasetilgangen CLI-en trenger gis KUN
# til denne ene kjøringen (`-e`): fra skallets miljø hvis satt, ellers leses de to variablene fra env-filen med en STRENG parser (kun enkle verdier; aldri `source`). De står aldri i compose-filen og aldri i api-containerens vanlige miljø.
# --confirm må være NØYAKTIG tenant-id-en. Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet). `--stdin` kobler terminalen til CLI-en.
# Krever JARVIS_MC_RECOVERY=on i api-miljøet for alle skrivende kommandoer. Se docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md.
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/recovery.sh <status|request|approve|approve-signed|deny|cancel|complete|contact-add|contact-test|contact-confirm|contact-remove|contact-cancel-change|succession-enable|succession-disable|succession-custodian-add|succession-custodian-remove|succession-start|succession-complete|succession-revoke|succession-simulate|succession-status> [--flagg verdi]... (dry-run uten --confirm)' >&2
  exit 2
}

[ $# -ge 1 ] || usage
case "$1" in
  status|request|approve|approve-signed|deny|cancel|complete|contact-add|contact-test|contact-confirm|contact-remove|contact-cancel-change|succession-enable|succession-disable|succession-custodian-add|succession-custodian-remove|succession-start|succession-complete|succession-revoke|succession-simulate|succession-status) ;;
  *) usage ;;
esac

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

# Admin-legitimasjonen: fra skallets miljø hvis satt; ellers fra env-filen (kun `NAVN=verdi` med en enkel verdi, valgfritt i anførselstegn). Alt annet avvises (aldri en tolkning av skallsyntaks).
read_env_value() {
  local name="$1" line value
  line="$(grep -E "^${name}=" "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || return 1
  value="${line#*=}"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  [[ "$value" =~ ^[A-Za-z0-9_.@:+=/-]{1,128}$ ]] || { echo "kan ikke trygt lese $name fra env-filen (kun enkle verdier støttes): eksporter den i skallet i stedet" >&2; return 2; }
  printf '%s' "$value"
}
if [ -z "${JARVIS_DB_ADMIN_USER:-}" ]; then JARVIS_DB_ADMIN_USER="$(read_env_value JARVIS_DB_ADMIN_USER)" || exit 2; fi
if [ -z "${JARVIS_DB_ADMIN_PASSWORD:-}" ]; then JARVIS_DB_ADMIN_PASSWORD="$(read_env_value JARVIS_DB_ADMIN_PASSWORD)" || exit 2; fi
export JARVIS_DB_ADMIN_USER JARVIS_DB_ADMIN_PASSWORD

TTY_FLAG=()
for arg in "$@"; do
  if [ "$arg" = "--stdin" ]; then TTY_FLAG=(-T); fi
done

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps ${TTY_FLAG[@]+"${TTY_FLAG[@]}"} -e JARVIS_DB_ADMIN_USER -e JARVIS_DB_ADMIN_PASSWORD \
  api node --experimental-transform-types apps/api/src/recovery-main.ts "$@"

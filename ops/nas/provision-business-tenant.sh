#!/usr/bin/env bash
# Opprett en bedrifts-tenant (WP-D2, JARVIS-044/Q-48) - ÉN kommando på NAS-en, fra repoets rot:
#   ops/nas/provision-business-tenant.sh "Kundeoppfølging AS" [slug]                               # dry-run: viser planen, skriver ingenting
#   ops/nas/provision-business-tenant.sh "Kundeoppfølging AS" [slug] --confirm tenant-<slug>        # oppretter (idempotent - trygt å kjøre flere ganger)
# Du velger navnet (og eventuelt slug) selv - ingenting utledes fra konfig og ingenting opprettes automatisk. Uten slug utledes den fra navnet
# («Kundeoppfølging AS» -> tenant-kundeoppfolging-as); vil du ha tenant-kundeoppfolging, oppgi slug «kundeoppfolging».
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE, Remediering del 2) - samme
# argument som ops/nas/enroll-device.sh. --confirm må være NØYAKTIG tenant-id-en dry-run viste.
# Etterpå: les utskriften «Dette må DU gjøre etterpå» (JARVIS_OWNER_EXTRA_TENANTS, enhet i tenanten, Q-48) - ingenting av det skjer automatisk.
# WP-MC2 (HF3 MC-2): med JARVIS_MC_MEMBERSHIP_V2=true i .env tas fem valgfrie organisasjonsflagg imot (uten flagget avviser CLI-en dem):
#   --tenant-owner <person_id> [--tenant-owner-name "Navn"]    tenantens eier; en ANNEN person enn deg gir en EKSTERN organisasjon (du blir IKKE medlem og er ikke suveren der)
#   --legal-name "Juridisk navn"  --registration-id <nr> --jurisdiction <XX>
# Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"

usage() {
  echo 'bruk: ops/nas/provision-business-tenant.sh "Kundeoppfølging AS" [slug] [--confirm tenant-<slug>]' >&2
  echo '      (organisasjonsmodellen på:) [--tenant-owner <person_id> [--tenant-owner-name "Navn"]] [--legal-name "Juridisk navn"] [--registration-id <nr> --jurisdiction <XX>]' >&2
  exit 2
}

[ $# -ge 1 ] || usage
NAME="$1"
shift
SLUG=""
CONFIRM=""
TENANT_OWNER=""
TENANT_OWNER_NAME=""
LEGAL_NAME=""
REGISTRATION_ID=""
JURISDICTION=""
if [ $# -ge 1 ] && [ "${1#--}" = "$1" ]; then
  SLUG="$1"
  shift
fi
# Resten er flagg med verdi i par; hvert flagg kan kun oppgis én gang, og alt ukjent avvises (exit 2) FØR docker.
while [ $# -ge 1 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --confirm) [ -z "$CONFIRM" ] || usage; CONFIRM="$2" ;;
    --tenant-owner) [ -z "$TENANT_OWNER" ] || usage; TENANT_OWNER="$2" ;;
    --tenant-owner-name) [ -z "$TENANT_OWNER_NAME" ] || usage; TENANT_OWNER_NAME="$2" ;;
    --legal-name) [ -z "$LEGAL_NAME" ] || usage; LEGAL_NAME="$2" ;;
    --registration-id) [ -z "$REGISTRATION_ID" ] || usage; REGISTRATION_ID="$2" ;;
    --jurisdiction) [ -z "$JURISDICTION" ] || usage; JURISDICTION="$2" ;;
    *) usage ;;
  esac
  shift 2
done

# Enkel kontroll her; den ENDELIGE valideringen (norske tegn, lengde, tegnsett) gjør tjenesten selv og avviser alt ugyldig FØR noe skrives.
if [ "${#NAME}" -lt 2 ] || [ "${#NAME}" -gt 80 ] || printf '%s' "$NAME" | LC_ALL=C grep -q '[[:cntrl:]<>]'; then
  echo "ugyldig navn (2-80 tegn, ingen kontrolltegn, < eller >)" >&2
  exit 2
fi
if [ -n "$SLUG" ] && ! printf '%s' "$SLUG" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])$'; then
  echo "ugyldig slug '$SLUG' (2-48 tegn: a-z, 0-9 og bindestrek, ikke bindestrek først/sist)" >&2
  exit 2
fi
if [ -n "$CONFIRM" ] && ! printf '%s' "$CONFIRM" | grep -Eq '^tenant-[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])$'; then
  echo "ugyldig --confirm '$CONFIRM' (må være tenant-id-en dry-run viste, f.eks. tenant-kundeoppfolging)" >&2
  exit 2
fi
if [ -n "$TENANT_OWNER" ] && ! printf '%s' "$TENANT_OWNER" | grep -Eq '^[a-z0-9][a-z0-9_-]{1,63}$'; then
  echo "ugyldig --tenant-owner '$TENANT_OWNER' (person-id: a-z, 0-9, bindestrek og understrek, 2-64 tegn)" >&2
  exit 2
fi
if [ -n "$TENANT_OWNER_NAME" ] && { [ -z "$TENANT_OWNER" ] || [ "${#TENANT_OWNER_NAME}" -gt 80 ] || printf '%s' "$TENANT_OWNER_NAME" | LC_ALL=C grep -q '[[:cntrl:]<>]'; }; then
  echo "ugyldig --tenant-owner-name (krever --tenant-owner; 1-80 tegn, ingen kontrolltegn, < eller >)" >&2
  exit 2
fi
if [ -n "$LEGAL_NAME" ] && { [ "${#LEGAL_NAME}" -gt 200 ] || printf '%s' "$LEGAL_NAME" | LC_ALL=C grep -q '[[:cntrl:]<>]'; }; then
  echo "ugyldig --legal-name (1-200 tegn, ingen kontrolltegn, < eller >)" >&2
  exit 2
fi
if [ -n "$REGISTRATION_ID" ] && { [ -z "$JURISDICTION" ] || ! printf '%s' "$REGISTRATION_ID" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$'; }; then
  echo "ugyldig --registration-id (krever --jurisdiction; bokstaver, tall, mellomrom og . _ / -, maks 40 tegn)" >&2
  exit 2
fi
if [ -n "$JURISDICTION" ] && ! printf '%s' "$JURISDICTION" | grep -Eq '^[A-Z]{2}$'; then
  echo "ugyldig --jurisdiction '$JURISDICTION' (to store bokstaver, f.eks. NO)" >&2
  exit 2
fi

command -v docker >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke $COMPOSE_FILE" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "finner ikke env-filen $ENV_FILE (compose trenger den)" >&2; exit 2; }

CLI_ARGS=(--name "$NAME")
[ -z "$SLUG" ] || CLI_ARGS+=(--slug "$SLUG")
[ -z "$TENANT_OWNER" ] || CLI_ARGS+=(--tenant-owner "$TENANT_OWNER")
[ -z "$TENANT_OWNER_NAME" ] || CLI_ARGS+=(--tenant-owner-name "$TENANT_OWNER_NAME")
[ -z "$LEGAL_NAME" ] || CLI_ARGS+=(--legal-name "$LEGAL_NAME")
[ -z "$REGISTRATION_ID" ] || CLI_ARGS+=(--registration-id "$REGISTRATION_ID")
[ -z "$JURISDICTION" ] || CLI_ARGS+=(--jurisdiction "$JURISDICTION")
[ -z "$CONFIRM" ] || CLI_ARGS+=(--confirm "$CONFIRM")

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm --no-deps \
  migrate node --experimental-transform-types apps/api/src/provision-business-tenant-main.ts "${CLI_ARGS[@]}"

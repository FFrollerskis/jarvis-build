#!/usr/bin/env bash
# Per-org hemmelighetsreferanser (WP-MC5b, HF3 MC-5 del b; DORMANT bak JARVIS_MC_VAULT_V2) - ÉN kommando på NAS-en, fra repoets rot. KUN metadata: ingen kommando leser, skriver eller viser en hemmelighetsverdi. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm:
#   ops/nas/vault-refs.sh status [--tenant tenant-<slug>]                                              # flaggets modus og miljøvakt; med --tenant: tellinger per status og rotasjon
#   ops/nas/vault-refs.sh list --tenant tenant-<slug> [--environment prod] [--status active]           # les: refene med rotasjonsstatus
#   ops/nas/vault-refs.sh show --tenant tenant-<slug> --ref sref_<26 tegn>                             # les: ett ref med hendelser (lokatoren vises kun her)
#   ops/nas/vault-refs.sh stale --tenant tenant-<slug> [--json]                                        # rotasjonsrapport (levende refs som ikke er ok)
#   ops/nas/vault-refs.sh register --tenant tenant-<slug> --environment prod --purpose payments --name <hvelvnavn> --risk-class A|B|C|D|special --job-classes interactive,background_job \
#       [--connector <id>] [--credential-ref <NAVN>] [--max-age-days <n>] (--last-rotated <ISO> | --rotation-unknown) [--confirm tenant-<slug>]
#   ops/nas/vault-refs.sh require-rotation --tenant tenant-<slug> --trigger leak|owner_change|offboarding|permission_change|incident_suspected|tenant_change (--ref <id> | --connector <id> | --credential-ref <NAVN> | --all) [--confirm ...]
#   ops/nas/vault-refs.sh start-rotation | complete-rotation --rotated-at <ISO> | fail-rotation | revoke --reason <årsak> | retire --reason <årsak>  --tenant tenant-<slug> --ref <id> [--confirm <ref-id>]
#   ops/nas/vault-refs.sh sweep --tenant tenant-<slug> [--confirm tenant-<slug>]                      # kalenderforfall: vault.rotation_overdue (revisjon); endrer aldri en status
# Hvorfor via `migrate`-tjenesten: kun den har admin-databasetilgangen CLI-en trenger (api/worker har den bevisst IKKE; runtime-rollen kan kun oppdatere last_used_at) - samme argument som ops/nas/device-trust.sh.
# --confirm må være NØYAKTIG det dry-run-linjen oppgir (ref-id for ett ref, ellers tenant-id). Verdiene valideres strengt av CLI-en selv; skriptet sender hvert argument videre som ÉN streng (aldri tolket av skallet).
# Verdiene legger DU inn i hvelvet (Infisical) selv; registeret peker kun dit. Se docs/runbooks/WPMC5B_VAULT_V2.md. Valgfritt miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE. Utdata kan omdirigeres (f.eks. `stale --json > stale.json`): ingen TTY allokeres.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
ENV_FILE="${JARVIS_ENV_FILE:-$ROOT/.env}"
COMMANDS=" status list show stale register require-rotation start-rotation complete-rotation fail-rotation revoke retire sweep "

usage() {
  echo 'bruk: ops/nas/vault-refs.sh <kommando> [--flagg verdi]... (dry-run uten --confirm)' >&2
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
  migrate node --experimental-transform-types apps/api/src/vault-refs-main.ts "$CMD" "$@"

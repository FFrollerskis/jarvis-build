#!/usr/bin/env bash
# JX-0 NAS-baseline (WP-JX0, HF5 JX-0, D-JX-15, G-04): ÉN kommando på NAS-en som MÅLER utgangsverdiene JX-1..JX-8 senere måles mot, i ett dokument - uten hemmeligheter og uten innhold. Kjør den ETTER
# HF1/HF2-porten (`nas-hf1-hf2-gate.sh`), via evidens-opptakeren:
#   node ops/acceptance/record-evidence.mjs jx-0-baseline -- ops/acceptance/nas-jx-baseline.sh      # anbefalt: evidensfil under docs/evidence
#   ops/acceptance/nas-jx-baseline.sh                                                                 # kjør mot kjørende compose-stack (fra repoets rot på NAS)
#   JARVIS_ACCEPTANCE_DRY_RUN=1 ops/acceptance/nas-jx-baseline.sh                                    # skriv kun sjekklisten (ingen docker); kun 1 (tørrkjøring) og 0 eller tom (ekte kjøring) godtas, alt annet gir exit 2
# Valgfritt miljø: JARVIS_COMPOSE_FILE, JARVIS_ACCEPTANCE_OUT_DIR (evidensmappe; standard ops/acceptance/out), JARVIS_EVIDENCE_RECORDER (record-evidence.mjs som J10 bruker til å skanne loggene med SAMME
# mønsterliste som opptakeren; krever node på verten), JARVIS_ACCEPTANCE_GIT_ROOT (katalogen J00 leser git-versjon fra), JARVIS_ACCEPTANCE_EVIDENCE_DIR (docs/evidence; J07 og J09 leser den), JARVIS_DOCKER_BIN (standard docker).
# MÅLER KUN: ingen omstart av tjenester (omstartserien er JX1a), ingen skriving mot stacken, kun GET fra api-containeren, kun lesing i databasen (psql kjører skrivebeskyttet: default_transaction_read_only=on). Leser aldri .env og
# skriver aldri passord/tokens/innhold: alt som vises er antall, tilstandskoder, tall og tjenestenavn fra compose-fila (hver verdi renses mot en streng mønsterliste før den vises). Fri tekst vises aldri: ingen gren, bruker, gruppe,
# absolutte stier eller filnavn utenfor repoet, og stderr fra docker og psql forkastes. Kjør aldri scriptet med `bash -x`: sporingen skriver miljøet til skjermen (scriptet avviser det).
# Utdata: stdout + ops/acceptance/out/nas-jx-baseline-<tid>[-<n>].md (git-ignorert; modus 600; en eksisterende fil eller symlink overskrives eller følges aldri). INFO er måleverdier (ingen vurdering); PASS/WARN/FAIL brukes KUN for objektive tilstandssjekker; en tom eller feilet måling er UNKNOWN, aldri PASS.
# Exit: 0 = ingen FAIL, minst én PASS og ikke flere UNKNOWN enn PASS; 1 = minst én FAIL; 2 = kan ikke kjøre (docker/compose utilgjengelig, ugyldig JARVIS_ACCEPTANCE_DRY_RUN, eller kjørt med sporing); 3 = ingen FAIL, men ingen PASS eller flere UNKNOWN enn PASS (kjøringen kan ikke brukes som baseline).
# Ærlighet: tallene er målinger akkurat nå, ikke mål. RPO/RTO vises som faktiske tall; scriptet påstår ingen målverdi (eieren velger, PC-8). NOT VERIFIED til eieren har kjørt det på NAS.
set -uo pipefail

if [[ $- == *x* ]]; then
  echo "scriptet nekter å kjøre med sporing (bash -x): sporingen ville skrevet miljøet og hemmeligheter til skjermen" >&2
  exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
GIT_ROOT="${JARVIS_ACCEPTANCE_GIT_ROOT:-$ROOT}"
DOCKER_BIN="${JARVIS_DOCKER_BIN:-docker}"
COMPOSE_FILE="${JARVIS_COMPOSE_FILE:-$ROOT/infra/local/docker-compose.yml}"
RECORDER="${JARVIS_EVIDENCE_RECORDER:-$HERE/record-evidence.mjs}"
EVID_DIR="${JARVIS_ACCEPTANCE_EVIDENCE_DIR:-$ROOT/docs/evidence}"
DRY="${JARVIS_ACCEPTANCE_DRY_RUN:-0}"
# Strengt: kun 1 (tørrkjøring) og 0 eller tom (ekte kjøring). «true» eller «yes» skal aldri kjøre live i den troen at det var en tørrkjøring; verdien vises ikke.
case "$DRY" in 0|1) ;; *) echo "JARVIS_ACCEPTANCE_DRY_RUN har en ugyldig verdi (godtatt: 1 = tørrkjøring, 0 eller tom = ekte kjøring) - ingenting ble kjørt" >&2; exit 2;; esac
OUT_DIR="${JARVIS_ACCEPTANCE_OUT_DIR:-$HERE/out}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PASS=0; FAIL=0; WARN=0; UNKNOWN=0; INFO=0
ROWS=()

dc() { "$DOCKER_BIN" compose -f "$COMPOSE_FILE" "$@"; }
# Databasen leses kun: PGOPTIONS gjør hver økt skrivebeskyttet (dybdeforsvar; alle setninger er SELECT). stderr forkastes: en psql-feil kan inneholde identifikatorer eller verdier.
psqlq() { dc exec -T postgres sh -c 'PGOPTIONS="-c default_transaction_read_only=on" psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-jarvis}" -tA -c "$1"' _ "$1" 2>/dev/null; }

record() { # id status detail
  local id="$1" status="$2" detail="$3"
  case "$status" in PASS) PASS=$((PASS+1));; FAIL) FAIL=$((FAIL+1));; WARN) WARN=$((WARN+1));; UNKNOWN) UNKNOWN=$((UNKNOWN+1));; INFO) INFO=$((INFO+1));; esac
  ROWS+=("| $id | $status | ${detail//|//} |")
  printf '%-26s %-8s %s\n' "$id" "$status" "$detail"
}

CHECKS=(J00_code_version J01_service_health J02_api_latency J03_windows_24h_7d J04_cost_7d_30d J05_reminder_like J06_crm_scope J07_voice J08_recovery_evidence J09_gate_evidence J10_secrets_in_logs)

if [ "$DRY" = "1" ]; then
  echo "TØRRKJØRING - sjekklisten (ingen docker kjøres):"
  for c in "${CHECKS[@]}"; do echo "  $c"; done
  exit 0
fi

command -v "$DOCKER_BIN" >/dev/null 2>&1 || { echo "docker finnes ikke - kjør dette på NAS-en" >&2; exit 2; }
[ -f "$COMPOSE_FILE" ] || { echo "finner ikke compose-fila (kjør fra repoets rot på NAS-en, eller sett JARVIS_COMPOSE_FILE)" >&2; exit 2; }
# Uten kontakt med docker-daemonen kan INGENTING måles: stopp heller enn å skrive en rekke UNKNOWN som ser ut som en kjøring.
if ! dc ps -q >/dev/null 2>&1; then
  echo "docker compose svarer ikke (daemonen er nede, brukeren mangler docker-rettigheter, eller compose-filen er feil) - ingenting ble målt. På Synology: kjør som en bruker med docker-tilgang, for eksempel med sudo." >&2
  exit 2
fi

# ---------------------------------------------------------------------------------------------------- hjelpere: rens ALT før det vises
num() { if [[ "${1:-}" =~ ^[0-9]{1,12}$ ]]; then printf '%s' "$1"; else printf '?'; fi; }
is_num() { [[ "${1:-}" =~ ^[0-9]{1,12}$ ]]; }
enum() { # verdi tillatte... -> verdien hvis den er tillatt, ellers «ukjent»
  local v="${1:-}"; shift
  local a; for a in "$@"; do [ "$v" = "$a" ] && { printf '%s' "$v"; return 0; }; done
  printf 'ukjent'
}
epoch_of() { # «ÅÅÅÅ-MM-DD [tt:mm:ss]» (UTC) -> epoke-sekunder, tomt hvis datoen ikke kan tolkes
  local d="$1"; [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && d="$d 00:00:00"
  date -u -d "$d" +%s 2>/dev/null
}
now_epoch() { date -u +%s 2>/dev/null; }
short_hash() { # fil -> 12 første hex-tegn av sha256, eller «ukjent»
  local h=""
  if command -v sha256sum >/dev/null 2>&1; then h="$(sha256sum "$1" 2>/dev/null | cut -c1-12)"
  elif command -v shasum >/dev/null 2>&1; then h="$(shasum -a 256 "$1" 2>/dev/null | cut -c1-12)"; fi
  if [[ "$h" =~ ^[0-9a-f]{12}$ ]]; then printf '%s' "$h"; else printf 'ukjent'; fi
}
shown_path() { # fil -> sti relativt til repoet hvis filen ligger under det (uten «..»), ellers «(utenfor repoet)»: absolutte stier og filnavn utenfor repoet vises aldri
  local p="$1" r=""
  case "$p" in
    "$ROOT"/*) r="${p#"$ROOT"/}"; case "/$r/" in */../*) r="";; esac; r="$(printf '%s' "$r" | tr -cd 'A-Za-z0-9._/-' | cut -c1-120)";;
  esac
  if [ -n "$r" ]; then printf '%s' "$r"; else printf '(utenfor repoet)'; fi
}

# Databasen måles én gang: mange sjekker nedenfor skal si UNKNOWN (ikke «finnes ikke») når den ikke svarer.
DB_OK=0; [ "$(psqlq 'SELECT 1')" = "1" ] && DB_OK=1
# Tabell-sjekken har TRE utfall: «t» (finnes), «f» (finnes ikke) og «x» (feilet: tomt, uleselig eller uventet svar, for eksempel når databasen faller etter SELECT 1). Bare «f» betyr at tabellen mangler; «x» er alltid UNKNOWN.
table_state() { local out; out="$(psqlq "SELECT to_regclass('public.$1') IS NOT NULL")"; case "$out" in t|f) printf '%s' "$out";; *) printf 'x';; esac; }
# Alle sjekker med databasen er «ok»-merket: svaret MÅ starte med «ok » (uten markøren er svaret tomt eller feilet = UNKNOWN, aldri en tom måling som ligner et tall).
dbq_ok() { local out; out="$(psqlq "$1")"; [[ "$out" == ok* ]] || return 1; printf '%s' "${out#ok}"; }

# Compose-tjenestene og deres restart-policy leses fra compose-FILA (ikke fra miljøet): bare disse navnene kan noensinne vises.
SERVICES="$(awk '/^services:/{f=1;next} f&&/^[^ #\t]/{exit} f&&/^  [A-Za-z0-9_-]+:[ \t]*(#.*)?$/{s=$1;sub(/:$/,"",s);print s}' "$COMPOSE_FILE" 2>/dev/null)"
ONESHOT="$(awk '/^services:/{f=1;next} f&&/^[^ #\t]/{exit} f&&/^  [A-Za-z0-9_-]+:[ \t]*(#.*)?$/{s=$1;sub(/:$/,"",s);svc=s;next} f&&svc!=""&&/^    restart:/{v=$2;gsub(/["\047]/,"",v);if(v=="no")print svc}' "$COMPOSE_FILE" 2>/dev/null)"
in_list() { printf '%s\n' "$2" | grep -qx -- "$1"; }

# ---------------------------------------------------------------------------------------------------- J00: kodeversjon
# Kun den korte sha-en vises (hex-tegn) og om katalogen er ren: branch-navnet er fri tekst og vises aldri (evidensfilen kan ende i et offentlig repo).
sha="$(git -C "$GIT_ROOT" rev-parse --short HEAD 2>/dev/null)"; dirty="$(git -C "$GIT_ROOT" status --porcelain -- . ':(exclude)docs/evidence' 2>/dev/null | head -n1)"
sha="$(printf '%s' "$sha" | tr -cd '0-9a-f' | cut -c1-12)"
if [ -z "$sha" ]; then record J00_code_version UNKNOWN "fikk ikke lest git-versjon (er dette et git-uttrekk?)"
elif [ -n "$dirty" ]; then record J00_code_version WARN "$sha - arbeidskatalogen har lokale endringer (baselinen gjelder ikke ren kode)"
else record J00_code_version INFO "$sha (ren arbeidskatalog)"; fi

# ---------------------------------------------------------------------------------------------------- J01: oppetid, omstarter, helse og restart-policy per compose-tjeneste
IDS="$(dc ps -a -q 2>/dev/null | tr -d '\r' | grep -E '^[0-9a-f]{6,64}$' | tr '\n' ' ')"
INSPECT=""
if [ -n "$IDS" ]; then
  # shellcheck disable=SC2086
  INSPECT="$("$DOCKER_BIN" inspect --format '{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.RestartCount}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.StartedAt}}' $IDS 2>/dev/null | tr -d '\r')"
fi
j01_pieces=""; j01_bad=""; j01_warn=""; j01_nohealth=""; j01_read=0; j01_seen=""
while IFS='|' read -r svc state health restarts policy started; do
  [ -n "${svc:-}" ] || continue
  in_list "$svc" "$SERVICES" || continue
  j01_seen="$j01_seen $svc"
  if in_list "$svc" "$ONESHOT"; then continue; fi
  j01_read=$((j01_read+1))
  state="$(enum "$state" running exited restarting paused created dead removing)"; health="$(enum "$health" healthy unhealthy starting none)"
  policy="$(enum "$policy" no always unless-stopped on-failure)"; restarts="$(num "$restarts")"
  up="?"
  ts="${started%%.*}"; ts="${ts%Z}"; ts="${ts/T/ }"
  se="$(epoch_of "$ts")"; ne="$(now_epoch)"
  if is_num "$se" && is_num "$ne" && [ "$ne" -ge "$se" ]; then up="$(( (ne - se) / 3600 ))t"; fi
  j01_pieces="$j01_pieces $svc:$state/$health/opp-$up/omstart-$restarts/$policy"
  [ "$health" = "none" ] && j01_nohealth="$j01_nohealth $svc"
  if [ "$state" != "running" ] || [ "$health" = "unhealthy" ]; then j01_bad="$j01_bad $svc"
  elif [ "$health" = "starting" ] || [ "$health" = "ukjent" ] || { [ "$policy" != "unless-stopped" ] && [ "$policy" != "always" ]; } || { is_num "$restarts" && [ "$restarts" -gt 0 ]; } || ! is_num "$restarts"; then j01_warn="$j01_warn $svc"; fi
done <<< "$INSPECT"
j01_missing=""
for s in $SERVICES; do in_list "$s" "$ONESHOT" && continue; case " $j01_seen " in *" $s "*) ;; *) j01_missing="$j01_missing $s";; esac; done
if [ "$j01_read" -eq 0 ]; then record J01_service_health UNKNOWN "fikk ikke lest tjenestene (docker inspect ga ingenting å vise)"
else
  detail="tjenester:${j01_pieces}${j01_nohealth:+ | uten helsesjekk:${j01_nohealth}}"
  if [ -n "$j01_bad" ]; then record J01_service_health FAIL "kjører ikke eller usunn:${j01_bad} | ${detail}"
  elif [ -n "$j01_warn" ] || [ -n "$j01_missing" ]; then record J01_service_health WARN "${j01_warn:+omstartet, svak policy eller starter:${j01_warn} | }${j01_missing:+ingen container:${j01_missing} | }${detail}"
  else record J01_service_health PASS "alle $j01_read langkjørende tjenester kjører, ingen omstarter, policy unless-stopped/always | ${detail}"; fi
fi

# ---------------------------------------------------------------------------------------------------- J02: /live og /ready, N=20, kun GET, fra api-containeren
LATENCY_JS='const http=require("http");const port=Number(process.env.JARVIS_API_PORT)||3010;const N=20;const one=(p)=>new Promise((r)=>{const t=process.hrtime.bigint();const q=http.get({host:"127.0.0.1",port,path:p,timeout:5000},(s)=>{s.resume();s.on("end",()=>r({ok:s.statusCode>=200&&s.statusCode<300,ms:Number((process.hrtime.bigint()-t)/1000000n)}))});q.on("timeout",()=>{q.destroy();r({ok:false,ms:0})});q.on("error",()=>r({ok:false,ms:0}))});(async()=>{const out=[];for(const p of ["/live","/ready"]){const a=[];let ok=0;for(let i=0;i<N;i++){const x=await one(p);if(x.ok){ok++;a.push(x.ms)}}a.sort((x,y)=>x-y);const q=(f)=>a.length?a[Math.min(a.length-1,Math.floor(a.length*f))]:-1;out.push(p.slice(1)+"=n"+N+",ok"+ok+",p50="+q(0.5)+",p95="+q(0.95))}console.log(out.join(" "))})()'
lat="$(dc exec -T api node -e "$LATENCY_JS" 2>/dev/null | tr -d '\r' | tail -n1)"
lat_re='^live=n([0-9]+),ok([0-9]+),p50=(-?[0-9]+),p95=(-?[0-9]+) ready=n([0-9]+),ok([0-9]+),p50=(-?[0-9]+),p95=(-?[0-9]+)$'
if ! [[ "$lat" =~ $lat_re ]]; then record J02_api_latency UNKNOWN "fikk ikke målt /live og /ready fra api-containeren (containeren kjører ikke, eller node mangler der)"
else
  ln="${BASH_REMATCH[1]}"; lok="${BASH_REMATCH[2]}"; l50="${BASH_REMATCH[3]}"; l95="${BASH_REMATCH[4]}"; rn="${BASH_REMATCH[5]}"; rok="${BASH_REMATCH[6]}"; r50="${BASH_REMATCH[7]}"; r95="${BASH_REMATCH[8]}"
  detail="/live n=$ln ok=$lok p50=${l50}ms p95=${l95}ms | /ready n=$rn ok=$rok p50=${r50}ms p95=${r95}ms (kun GET, fra api-containeren)"
  if [ "$ln" -lt 20 ] || [ "$rn" -lt 20 ]; then record J02_api_latency UNKNOWN "for få målinger (krever N>=20): $detail"
  elif [ "$lok" -eq 0 ]; then record J02_api_latency FAIL "/live svarte ikke 2xx en eneste gang: $detail"
  elif [ "$lok" -lt "$ln" ] || [ "$rok" -lt "$rn" ]; then record J02_api_latency WARN "noen kall feilet: $detail"
  else record J02_api_latency INFO "$detail"; fi
fi

# ---------------------------------------------------------------------------------------------------- J03: modell-, verktøy- og jobbvinduer siste 24 t og 7 d (som apps/api/src/slo-source.ts: antall, vellykket, p95)
win() { # etikett sql -> «n24 ok24 p24 n7 ok7 p7» eller feil
  local out; out="$(dbq_ok "$2")" || return 1
  out="${out# }"
  [[ "$out" =~ ^([0-9]+)\|([0-9]+)\|(-?[0-9]+)\|([0-9]+)\|([0-9]+)\|(-?[0-9]+)$ ]] || return 1
  printf '%s n=%s ok=%s%s | 7d n=%s ok=%s%s' "24t" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$([ "${BASH_REMATCH[3]}" -ge 0 ] && printf ' p95=%sms' "${BASH_REMATCH[3]}")" "${BASH_REMATCH[4]}" "${BASH_REMATCH[5]}" "$([ "${BASH_REMATCH[6]}" -ge 0 ] && printf ' p95=%sms' "${BASH_REMATCH[6]}")"
}
if [ "$DB_OK" != "1" ]; then record J03_windows_24h_7d UNKNOWN "fikk ikke kontakt med databasen"
else
  m="$(win modell "SELECT 'ok ' || count(*) FILTER (WHERE at >= now() - interval '24 hours')::int || '|' || count(*) FILTER (WHERE at >= now() - interval '24 hours' AND success)::int || '|' || coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE at >= now() - interval '24 hours' AND latency_ms IS NOT NULL))::int, -1) || '|' || count(*)::int || '|' || count(*) FILTER (WHERE success)::int || '|' || coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE latency_ms IS NOT NULL))::int, -1) FROM cost_events WHERE at >= now() - interval '7 days'")" || m=""
  t="$(win verktøy "SELECT 'ok ' || count(*) FILTER (WHERE executed_at >= now() - interval '24 hours')::int || '|' || count(*) FILTER (WHERE executed_at >= now() - interval '24 hours' AND status = 'succeeded')::int || '|-1|' || count(*)::int || '|' || count(*) FILTER (WHERE status = 'succeeded')::int || '|-1' FROM tool_executions WHERE executed_at >= now() - interval '7 days' AND status IN ('succeeded', 'failed')")" || t=""
  j="$(win jobber "SELECT 'ok ' || count(*) FILTER (WHERE finished_at >= now() - interval '24 hours')::int || '|' || count(*) FILTER (WHERE finished_at >= now() - interval '24 hours' AND status = 'completed')::int || '|-1|' || count(*)::int || '|' || count(*) FILTER (WHERE status = 'completed')::int || '|-1' FROM tasks WHERE finished_at >= now() - interval '7 days' AND status IN ('completed', 'failed')")" || j=""
  if [ -z "$m" ] || [ -z "$t" ] || [ -z "$j" ]; then
    record J03_windows_24h_7d UNKNOWN "målingen er ufullstendig (modell: ${m:-ikke målt} | verktøy: ${t:-ikke målt} | jobber: ${j:-ikke målt})"
  else record J03_windows_24h_7d INFO "modell: $m | verktøy: $t | jobber: $j"; fi
fi

# ---------------------------------------------------------------------------------------------------- J04: kost siste 7 og 30 døgn, øre per formål (kun formålsnavn og heltall; alt annet telles som «annet»)
cost_window() { # dager -> «CHAT=123 BACKGROUND=4 (sum 127)» eller feil
  local out tok name amt sum=0 other=0 shown=""
  out="$(dbq_ok "SELECT 'ok ' || coalesce(string_agg(p || ':' || s, ' ' ORDER BY p), '') FROM (SELECT coalesce(purpose, 'UKJENT') AS p, sum(amount_ore)::bigint AS s FROM cost_events WHERE at >= now() - make_interval(days => $1) GROUP BY 1) t")" || return 1
  for tok in $out; do
    if [[ "$tok" =~ ^([A-Z_]{1,24}):([0-9]{1,12})$ ]]; then name="${BASH_REMATCH[1]}"; amt="${BASH_REMATCH[2]}"; shown="$shown $name=$amt"; sum=$((sum + amt))
    else other=$((other+1)); fi
  done
  printf '%sd:%s%s (sum %s øre)' "$1" "${shown:- ingen kost}" "$([ "$other" -gt 0 ] && printf ' annet=%s' "$other")" "$sum"
}
if [ "$DB_OK" != "1" ]; then record J04_cost_7d_30d UNKNOWN "fikk ikke kontakt med databasen"
else
  c7="$(cost_window 7)" || c7=""; c30="$(cost_window 30)" || c30=""
  if [ -z "$c7" ] || [ -z "$c30" ]; then record J04_cost_7d_30d UNKNOWN "kostmålingen feilet (7 d: ${c7:-ikke målt} | 30 d: ${c30:-ikke målt})"
  else record J04_cost_7d_30d INFO "$c7 | $c30"; fi
fi

# ---------------------------------------------------------------------------------------------------- J05: påminnelseslignende oppgaver i dag (grunnlaget forpliktelsesmotoren måles mot)
if [ "$DB_OK" != "1" ]; then record J05_reminder_like UNKNOWN "fikk ikke kontakt med databasen"
else
  parts=""; failed=""
  ts="$(table_state business_followups)"
  if [ "$ts" = "t" ]; then
    f="$(dbq_ok "SELECT 'ok ' || count(*) FILTER (WHERE status = 'open')::int || '|' || count(*) FILTER (WHERE status = 'open' AND due_at < now())::int || '|' || count(*) FILTER (WHERE status = 'completed')::int || '|' || count(*) FILTER (WHERE status = 'cancelled')::int FROM business_followups")" || f=""
    f="${f# }"
    if [[ "$f" =~ ^([0-9]+)\|([0-9]+)\|([0-9]+)\|([0-9]+)$ ]]; then parts="$parts oppfølginger: åpne=${BASH_REMATCH[1]} forfalte=${BASH_REMATCH[2]} fullført=${BASH_REMATCH[3]} avlyst=${BASH_REMATCH[4]};"; else failed="$failed oppfølginger"; fi
  elif [ "$ts" = "f" ]; then parts="$parts oppfølginger: tabellen finnes ikke;"
  else failed="$failed oppfølginger"; fi
  ts="$(table_state business_open_loops)"
  if [ "$ts" = "t" ]; then
    l="$(dbq_ok "SELECT 'ok ' || count(*) FILTER (WHERE status = 'open')::int || '|' || count(*) FILTER (WHERE status = 'resolved')::int FROM business_open_loops")" || l=""
    l="${l# }"
    if [[ "$l" =~ ^([0-9]+)\|([0-9]+)$ ]]; then parts="$parts åpne løkker: åpne=${BASH_REMATCH[1]} løst=${BASH_REMATCH[2]};"; else failed="$failed åpne-løkker"; fi
  elif [ "$ts" = "f" ]; then parts="$parts åpne løkker: tabellen finnes ikke;"
  else failed="$failed åpne-løkker"; fi
  ts="$(table_state comms_meeting_commitments)"
  if [ "$ts" = "t" ]; then
    k="$(dbq_ok "SELECT 'ok ' || count(*) FILTER (WHERE status = 'proposed')::int || '|' || count(*) FILTER (WHERE status = 'accepted')::int || '|' || count(*) FILTER (WHERE status = 'dismissed')::int FROM comms_meeting_commitments")" || k=""
    k="${k# }"
    if [[ "$k" =~ ^([0-9]+)\|([0-9]+)\|([0-9]+)$ ]]; then parts="$parts møteforpliktelser: foreslått=${BASH_REMATCH[1]} godtatt=${BASH_REMATCH[2]} avvist=${BASH_REMATCH[3]};"; else failed="$failed møteforpliktelser"; fi
  elif [ "$ts" = "f" ]; then parts="$parts møteforpliktelser: tabellen finnes ikke;"
  else failed="$failed møteforpliktelser"; fi
  if p="$(dbq_ok "SELECT 'ok ' || coalesce(string_agg(replace(type, 'followup.push_', '') || ':' || n, ' ' ORDER BY type), '') FROM (SELECT type, count(*)::int AS n FROM audit_events WHERE type LIKE 'followup.push\_%' AND at >= now() - interval '30 days' GROUP BY type) t")"; then
    shown=""; for tok in $p; do [[ "$tok" =~ ^(reserved|sent|failed|unknown):([0-9]{1,9})$ ]] && shown="$shown ${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"; done
    parts="$parts V2-push siste 30 d:${shown:- ingen}"
  else failed="$failed V2-push"; fi
  if [ -n "$failed" ]; then record J05_reminder_like UNKNOWN "målingen er ufullstendig (feilet:${failed}) |${parts}"
  else record J05_reminder_like INFO "${parts# }"; fi
fi

# ---------------------------------------------------------------------------------------------------- J06: CRM-omfang (antall per tabell og endringer siste 30 d)
if [ "$DB_OK" != "1" ]; then record J06_crm_scope UNKNOWN "fikk ikke kontakt med databasen"
else
  shown=""; failed=""
  for tbl in business_companies business_contacts business_leads business_opportunities business_activities business_followups business_open_loops business_scores business_churn_assessments; do
    ts="$(table_state "$tbl")"
    if [ "$ts" = "t" ]; then n="$(dbq_ok "SELECT 'ok ' || count(*)::int FROM $tbl")" || n=""; n="${n# }"; if is_num "$n"; then shown="$shown ${tbl#business_}=$n"; else failed="$failed ${tbl#business_}"; fi
    elif [ "$ts" = "f" ]; then shown="$shown ${tbl#business_}=finnes-ikke"
    else failed="$failed ${tbl#business_}"; fi
  done
  ts="$(table_state business_change_log)"
  if [ "$ts" = "t" ]; then n="$(dbq_ok "SELECT 'ok ' || count(*)::int FROM business_change_log WHERE created_at >= now() - interval '30 days'")" || n=""; n="${n# }"; if is_num "$n"; then shown="$shown endringslogg-30d=$n"; else failed="$failed endringslogg"; fi
  elif [ "$ts" = "f" ]; then shown="$shown endringslogg-30d=finnes-ikke"
  else failed="$failed endringslogg"; fi
  if [ -n "$failed" ]; then record J06_crm_scope UNKNOWN "målingen er ufullstendig (feilet:${failed}) |${shown}"
  else record J06_crm_scope INFO "antall rader:${shown}"; fi
fi

# ---------------------------------------------------------------------------------------------------- J07: tale: tilstanden til voice-gateway og om en benchmark med minst 100 prøver finnes som evidens (ellers UNKNOWN, aldri PASS)
voice_row="$(printf '%s\n' "$INSPECT" | grep -E '^voice-gateway\|' | head -n1)"
vstate="ikke funnet"; vhealth="ukjent"
if [ -n "$voice_row" ]; then IFS='|' read -r _s vs vh _r _p _t <<< "$voice_row"; vstate="$(enum "$vs" running exited restarting paused created dead removing)"; vhealth="$(enum "$vh" healthy unhealthy starting none)"; fi
best=-1; bestfile=""; nbench=0
if [ -d "$EVID_DIR" ]; then
  for f in "$EVID_DIR"/*benchmark*.md; do
    [ -f "$f" ] || continue
    nbench=$((nbench+1))
    grep -q -E '^- \*\*Exit:\*\* 0$' "$f" 2>/dev/null || continue
    cnt="$(grep -o -i -E '"?samples"?[[:space:]]*[:=][[:space:]]*[0-9]{1,6}' "$f" 2>/dev/null | grep -o -E '[0-9]{1,6}$' | sort -n | tail -n1)"
    is_num "$cnt" && [ "$cnt" -gt "$best" ] && { best="$cnt"; bestfile="$f"; }
  done
fi
bshown=""; [ -n "$bestfile" ] && bshown="$(shown_path "$bestfile") ($(short_hash "$bestfile"))"
# PASS krever BÅDE en benchmark-evidens med minst 100 prøver OG en voice-gateway som kjører og er sunn (eller har ingen helsesjekk). «ikke funnet», starter eller ukjent helse gir aldri PASS.
if [ "$vstate" != "running" ] && [ "$vstate" != "ikke funnet" ]; then record J07_voice FAIL "voice-gateway: $vstate/$vhealth | benchmark-evidens: ${best/#-1/ingen gyldig}"
elif [ "$vhealth" = "unhealthy" ]; then record J07_voice FAIL "voice-gateway er usunn (running/unhealthy) | benchmark-evidens: ${best/#-1/ingen gyldig}"
elif [ "$best" -ge 100 ] && [ "$vstate" = "running" ] && { [ "$vhealth" = "healthy" ] || [ "$vhealth" = "none" ]; }; then record J07_voice PASS "voice-gateway: $vstate/$vhealth | benchmark-evidens med $best prøver: $bshown"
elif [ "$best" -ge 100 ]; then record J07_voice WARN "voice-gateway: $vstate/$vhealth er ikke bekreftet kjørende og sunn, selv om benchmark-evidens med $best prøver finnes: $bshown"
elif [ "$best" -ge 0 ]; then record J07_voice WARN "voice-gateway: $vstate/$vhealth | benchmark-evidensen har bare $best prøver (krever minst 100, D-30): $bshown"
else record J07_voice UNKNOWN "voice-gateway: $vstate/$vhealth | ingen benchmark-evidens med minst 100 prøver (D-30 er ikke kjørt; $nbench kandidatfil(er) uten gyldig exit 0 og prøvetall)"; fi

# ---------------------------------------------------------------------------------------------------- J08: pgvector, sporing, off-site og backup-RPO/RTO: FAKTISKE tall (ingen målverdi påstås)
RECOVERY_JS='const f=process.env.JARVIS_BACKUP_STATUS_FILE;if(!f){console.log("NOFILE");process.exit(0)}try{const j=JSON.parse(require("fs").readFileSync(f,"utf8"));const t=(x)=>String(x==null?"?":x).replace(/[^a-z_]/g,"").slice(0,20)||"?";const n=(x)=>Number.isFinite(Number(x))&&x!==null?Math.round(Number(x)):-1;const h=(iso)=>{const d=Date.parse(iso);return iso&&Number.isFinite(d)?Math.round((Date.now()-d)/3600000):-1};console.log("backup="+t(j.backup&&j.backup.state)+" restore="+t(j.restore_verify&&j.restore_verify.state)+" offsite="+t(j.offsite&&j.offsite.state)+" backup_age_h="+h(j.backup&&j.backup.last_set_at)+" interval_h="+n(j.backup&&j.backup.interval_hours)+" backup_s="+n(j.backup&&j.backup.duration_s)+" restore_s="+n(j.restore_verify&&j.restore_verify.duration_s)+" restore_age_h="+h(j.restore_verify&&j.restore_verify.last_success_at)+" offsite_age_h="+h(j.offsite&&j.offsite.last_success_at))}catch(e){console.log("ERR")}'
rec="$(dc exec -T api node -e "$RECOVERY_JS" 2>/dev/null | tr -d '\r' | tail -n1)"
vec="UNKNOWN"
if [ "$DB_OK" = "1" ]; then v="$(dbq_ok "SELECT 'ok ' || coalesce((SELECT extversion FROM pg_extension WHERE extname = 'vector'), 'mangler')")" || v=""; v="${v# }"; if [[ "$v" =~ ^[0-9][0-9.]{0,11}$ ]]; then vec="$v"; elif [ "$v" = "mangler" ]; then vec="mangler"; fi; fi
lf_row="$(printf '%s\n' "$INSPECT" | grep -E '^langfuse\|' | head -n1)"; lfstate="ikke funnet"
if [ -n "$lf_row" ]; then IFS='|' read -r _s lfs _h _r _p _t <<< "$lf_row"; lfstate="$(enum "$lfs" running exited restarting paused created dead removing)"; fi
rec_re='^backup=([a-z_?]+) restore=([a-z_?]+) offsite=([a-z_?]+) backup_age_h=(-?[0-9]+) interval_h=(-?[0-9]+) backup_s=(-?[0-9]+) restore_s=(-?[0-9]+) restore_age_h=(-?[0-9]+) offsite_age_h=(-?[0-9]+)$'
fmt() { if [ "$1" -lt 0 ]; then printf 'ukjent'; else printf '%s%s' "$1" "$2"; fi; }
case "$rec" in
  NOFILE) record J08_recovery_evidence INFO "backup-statusfilen er ikke konfigurert i api (JARVIS_BACKUP_STATUS_FILE er ikke satt): ingen RPO/RTO-tall finnes | pgvector: $vec | sporing (langfuse): $lfstate";;
  ERR|"") record J08_recovery_evidence UNKNOWN "statusfilen finnes ikke eller kan ikke leses fra api-containeren | pgvector: $vec | sporing (langfuse): $lfstate";;
  *)
    if ! [[ "$rec" =~ $rec_re ]]; then record J08_recovery_evidence UNKNOWN "uventet format fra statusfilen | pgvector: $vec | sporing (langfuse): $lfstate"
    else
      # Tilstandskodene renses mot en lukket liste før de vises: en fiendtlig statusfil kan aldri smugle tekst inn i raden.
      b="$(enum "${BASH_REMATCH[1]}" ok failing failed never never_run not_configured pending)"; r="$(enum "${BASH_REMATCH[2]}" ok failing failed never never_run not_configured pending)"; o="$(enum "${BASH_REMATCH[3]}" ok failing failed never never_run not_configured pending)"
      detail="backup=$b (siste sett $(fmt "${BASH_REMATCH[4]}" t) gammelt = faktisk RPO nå; intervall $(fmt "${BASH_REMATCH[5]}" t); tok $(fmt "${BASH_REMATCH[6]}" s)) | restore-verifisering=$r (varte $(fmt "${BASH_REMATCH[7]}" s) = faktisk RTO for restore; sist vellykket for $(fmt "${BASH_REMATCH[8]}" t) siden) | off-site=$o (sist vellykket for $(fmt "${BASH_REMATCH[9]}" t) siden) | pgvector: $vec | sporing (langfuse): $lfstate | ingen målverdi er påstått (eieren velger RPO/RTO)"
      st=INFO
      for tok in "$b" "$r" "$o"; do case "$tok" in ok) ;; failing|failed) st=FAIL;; never|never_run|not_configured|pending) [ "$st" = "INFO" ] && st=WARN;; *) [ "$st" != "FAIL" ] && st=UNKNOWN;; esac; done
      [ "$vec" = "mangler" ] && [ "$st" = "INFO" ] && st=WARN
      record J08_recovery_evidence "$st" "$detail"
    fi;;
esac

# ---------------------------------------------------------------------------------------------------- J09: siste HF1/HF2-gate-evidens (sti og hash; WARN hvis eldre enn 7 døgn eller manglende)
newest=""; newest_key=""
for f in "$EVID_DIR"/*hf-0-gate*.md "$EVID_DIR"/*hf1-hf2*.md "$OUT_DIR"/nas-hf1-hf2-gate-*.md; do
  [ -f "$f" ] || continue
  base="$(basename "$f")"; key=""
  if [[ "$base" =~ ^([0-9]{4})-([0-9]{2})-([0-9]{2})- ]]; then key="${BASH_REMATCH[1]}${BASH_REMATCH[2]}${BASH_REMATCH[3]}"
  elif [[ "$base" =~ ^nas-hf1-hf2-gate-([0-9]{8})T([0-9]{6})Z\.md$ ]]; then key="${BASH_REMATCH[1]}"; fi
  [ -n "$key" ] || continue
  if [ -z "$newest_key" ] || [[ "$key" > "$newest_key" ]]; then newest="$f"; newest_key="$key"; fi
done
if [ -z "$newest" ]; then record J09_gate_evidence WARN "ingen HF1/HF2-gate-evidens funnet (kjør nas-hf1-hf2-gate.sh via record-evidence.mjs først)"
else
  d="${newest_key:0:4}-${newest_key:4:2}-${newest_key:6:2}"; ee="$(epoch_of "$d")"; ne="$(now_epoch)"
  rel="$(shown_path "$newest")"; hsh="$(short_hash "$newest")"
  # En fersk dato er ikke nok: den nyeste filen må også vise en BESTÅTT kjøring. Opptakerens fil sier «- **Exit:** 0»; gatens egen fil (nas-hf1-hf2-gate-<tid>.md) har ingen exit-linje, så den siste «Sammendrag:»-linjen må ha minst én PASS og FAIL=0.
  gate_ok=0
  case "$(basename "$newest")" in
    nas-hf1-hf2-gate-*) grep -E '^Sammendrag: ' "$newest" 2>/dev/null | tail -n1 | grep -qE '^Sammendrag: PASS=[1-9][0-9]* WARN=[0-9]+ UNKNOWN=[0-9]+ FAIL=0 INFO=[0-9]+$' && gate_ok=1;;
    *) grep -qE '^- \*\*Exit:\*\* 0$' "$newest" 2>/dev/null && gate_ok=1;;
  esac
  if ! is_num "$ee" || ! is_num "$ne"; then record J09_gate_evidence UNKNOWN "fant $rel ($hsh), men alderen kunne ikke regnes"
  else
    age=$(( (ne - ee) / 86400 ))
    if [ "$age" -lt 0 ]; then record J09_gate_evidence UNKNOWN "$rel ($hsh) har en dato i fremtiden (klokken på verten?)"
    elif [ "$age" -le 7 ] && [ "$gate_ok" = "1" ]; then record J09_gate_evidence PASS "siste HF1/HF2-evidens er $age d gammel: $rel ($hsh)"
    elif [ "$age" -le 7 ]; then record J09_gate_evidence WARN "siste HF1/HF2-evidens er $age d gammel, men viser ikke en bestått kjøring (krever «Exit: 0», eller «FAIL=0» og minst én PASS i gatens egen fil): $rel ($hsh)"
    else record J09_gate_evidence WARN "siste HF1/HF2-evidens er $age d gammel (over 7 d): $rel ($hsh)"; fi
  fi
fi

# ---------------------------------------------------------------------------------------------------- J10: hemmeligheter i loggene (siste 5000 linjer, api + worker): samme skanner som evidens-opptakeren, kun antall per mønster
logs="$(dc logs --no-log-prefix --tail 5000 api worker 2>/dev/null)"
if [ -z "$logs" ]; then record J10_secrets_in_logs UNKNOWN "fikk ikke lest loggene"
elif [ -f "$RECORDER" ] && command -v node >/dev/null 2>&1; then
  scan_out="$(printf '%s\n' "$logs" | node "$RECORDER" --scan 2>/dev/null)"; scan_rc=$?
  scan_hits="$(printf '%s\n' "$scan_out" | grep -E '^[a-z0-9_]+=[0-9]+$' | grep -v '^avkortet=' | tr '\n' ' ')"
  scan_cut="$(printf '%s\n' "$scan_out" | grep -c '^avkortet=')"
  if [ "$scan_rc" -eq 1 ] && [ -n "$scan_hits" ]; then record J10_secrets_in_logs FAIL "hemmelighetsformer i loggene (treff per regel): ${scan_hits% } - roter berørt nøkkel og finn kilden"
  elif [ "$scan_rc" -ne 0 ]; then record J10_secrets_in_logs UNKNOWN "skanneren (record-evidence.mjs --scan) feilet med exit $scan_rc"
  elif [ "${scan_cut:-0}" -gt 0 ]; then record J10_secrets_in_logs WARN "ingen treff, men utdraget var større enn skannerens tak og ble avkortet - ikke hele utdraget er skannet"
  else record J10_secrets_in_logs PASS "ingen treff mot opptakerens hele mønsterliste i de siste 5000 loggradene (api+worker)"; fi
else
  hits=""
  scan() { local name="$1" re="$2" n; n="$(printf '%s\n' "$logs" | grep -cE -e "$re")"; [ "${n:-0}" -gt 0 ] && hits="$hits $name=$n"; }
  scan private_key '-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----'
  scan github_token '(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}'
  scan anthropic_key 'sk-ant-[A-Za-z0-9_-]{20,}'
  scan slack_token 'xox[abprs]-[A-Za-z0-9-]{10,}'
  scan aws_key '(AKIA|ASIA)[0-9A-Z]{16}'
  scan bearer 'Bearer [A-Za-z0-9._~+/=-]{24,}'
  scan url_credentials '[a-z][a-z0-9+.-]{1,12}://[^ /@:]{1,100}:[^ /@]{1,200}@'
  if [ -n "$hits" ]; then record J10_secrets_in_logs FAIL "hemmelighetsformer i loggene (antall rader per mønster, forenklet liste):$hits - roter berørt nøkkel og finn kilden"
  else record J10_secrets_in_logs WARN "ingen treff på den FORENKLEDE listen (7 mønstre) - opptakeren (record-evidence.mjs) eller node mangler på verten, så full skanning ble ikke gjort; kjør record-evidence.mjs --scan manuelt"; fi
fi

write_evidence() {
  echo "# JX-0 NAS-baseline - $STAMP"
  echo
  echo "Generert av \`ops/acceptance/nas-jx-baseline.sh\` (WP-JX0, HF5 JX-0). Ingen hemmeligheter og intet innhold; kun antall, tilstandskoder og tall. INFO er måleverdier (utgangsverdier JX-1..JX-8 måles mot), ikke vurderinger. PASS/WARN/FAIL er objektive tilstandssjekker; UNKNOWN er IKKE bestått. Ingen RPO/RTO-målverdi er påstått."
  echo
  echo "Sammendrag: PASS=$PASS WARN=$WARN UNKNOWN=$UNKNOWN FAIL=$FAIL INFO=$INFO"
  echo
  echo "| Sjekk | Status | Detalj |"
  echo "|---|---|---|"
  printf '%s\n' "${ROWS[@]}"
}
# Evidensfilen er best effort, men scriptet skal aldri PÅSTÅ at den ble skrevet når den ikke ble det. Mappen låses (700) KUN hvis scriptet selv opprettet den.
# Aldri en forutsigbar sti som kan følges eller overskrives: umask 077 (modus 600), noclobber (O_EXCL: en eksisterende fil, også en symlink til en vanlig fil eller en hengende symlink, avvises), symlinker
# hoppes eksplisitt over (en symlink til for eksempel /dev/null ville ellers godtatt skrivingen), og første LEDIGE navn brukes (<tid>, <tid>-1, ...): en kjøring i samme sekund overskriver aldri en annen.
evidence_ok=0
dir_new=0; [ -d "$OUT_DIR" ] || dir_new=1
if mkdir -p "$OUT_DIR" 2>/dev/null; then
  if [ "$dir_new" = "1" ]; then chmod 700 "$OUT_DIR" 2>/dev/null || true; fi
  attempt=0
  while [ "$attempt" -lt 50 ]; do
    suffix=""; [ "$attempt" -gt 0 ] && suffix="-$attempt"
    OUT_FILE="$OUT_DIR/nas-jx-baseline-$STAMP$suffix.md"
    if [ ! -L "$OUT_FILE" ] && ( umask 077; set -C; write_evidence > "$OUT_FILE" ) 2>/dev/null; then evidence_ok=1; break; fi
    attempt=$((attempt+1))
  done
fi
echo
echo "Sammendrag: PASS=$PASS WARN=$WARN UNKNOWN=$UNKNOWN FAIL=$FAIL INFO=$INFO"
if [ $((WARN + UNKNOWN)) -gt 0 ]; then
  echo "OBS: $WARN WARN og $UNKNOWN UNKNOWN er IKKE bestått - les radene over før noe kalles verifisert."
fi
# Exit 3 = ingen PASS, ELLER flere UNKNOWN enn PASS: samme vilkår for advarslene og for exit-koden, så meldingene og koden aldri er uenige (og identisk med hodekommentaren og runbook §6).
no_pass=0; if [ "$PASS" -eq 0 ]; then no_pass=1; fi
more_unknown=0; if [ "$UNKNOWN" -gt "$PASS" ]; then more_unknown=1; fi
if [ "$no_pass" = "1" ]; then
  echo "ADVARSEL: ingen sjekk ble bekreftet som bestått (PASS=0): kjøringen kan ikke brukes som baseline." >&2
fi
if [ "$more_unknown" = "1" ]; then
  echo "ADVARSEL: flere sjekker kunne ikke bekreftes (UNKNOWN=$UNKNOWN) enn som bestod (PASS=$PASS): docker-, database- eller loggtilgang? Kjør som en bruker med docker-tilgang (for eksempel med sudo), og kjør på nytt." >&2
fi
if [ "$evidence_ok" = "1" ]; then
  echo "Evidens skrevet til: $(shown_path "$OUT_FILE")"
else
  echo "ADVARSEL: evidensfilen ble IKKE skrevet (utmappen er ikke skrivbar for denne brukeren, eller alle filnavn er opptatt). Eies mappen av en annen bruker (for eksempel etter en tidligere kjøring med sudo), rett eierskapet med chown, eller sett JARVIS_ACCEPTANCE_OUT_DIR til en skrivbar mappe. Utdataene over er eneste evidens fra denne kjøringen." >&2
fi
if [ "$FAIL" -gt 0 ]; then exit 1; fi
if [ "$no_pass" = "1" ] || [ "$more_unknown" = "1" ]; then exit 3; fi
exit 0

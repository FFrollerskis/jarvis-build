# WP-CI1b: eierrettelser, eierskjerm og flytbevis for erfaringsregisteret

**Status: `DORMANT` (koblet, flagg AV) og `NOT VERIFIED` på eierens maskiner.** Alt under er bevist i byggemiljøet (embedded Postgres, fake-DOM og den ekte `main.ts` som egen prosess); ingenting er kjørt på eierens PC eller NAS.
Registeret fra WP-CI1a (`docs/runbooks/WPCI1A_EXPERIENCE_LEDGER.md`) er fortsatt passivt: det bygger ingen fullmakt og endrer ingenting utenfor egne `ci_*`-rader og denne ene hendelsen.

## 1. Koblet og ikke koblet

| Del | Status | Hvor |
|---|---|---|
| `POST /owner/experience-ledger/correct` («dette stemmer ikke») | `WIRED` bak `JARVIS_CI_EXPERIENCE` | `apps/api/src/experience-ledger-routes.ts`, `modules/learning/src/correction.ts` |
| Produsent for `CorrectionReceived` | `WIRED` bak flagget | `apps/api/src/experience-correction.ts` |
| `corrected` i listen (fra hendelsen, med en gang) og rettelsen inn i registeret (prosjektor -> `ci_session_deltas`) | `WIRED` | `owner-view.ts`, `producers/session-deltas.ts` |
| Eierskjermen «Erfaringer» (liste, detaljer, oversikt, rett, glem) | `WIRED` bak tre flagg (§4) | `apps/api/src/owner-ui/surfaces/experience.ts`, `apps/web/owner.html` |
| Eldre erfaringer: «Eldre enn» i skjermen og `--before` i CLI-en (høyst 100 om gangen) | `PARTIAL` (ingen «vis flere»-knapp; id-en limes inn. Oppfriskning og omlasting etter rett/glem beholder det eieren har valgt; forsvinner raden id-en peker på, blir visningen tom til feltet tømmes) | `surfaces/experience.ts`, `apps/web/owner.html`, `experience-ledger-cli.ts` |
| Nødbremse, rute-, hendelses-, tabell- og koblingsregistre | oppdatert | `config/security`, `config/system`, `config/owner-ui`, programindeksen |
| DoD-testreferanser (DOD-01/02/03), status fortsatt `OPEN` | satt, ingen evidensfil | `config/learning/acceptance-map.json` |
| Automatisk oppdaget samtale-rettelse og effekt på gjenbruk | `NOT_BUILT` (CI-7, eierstyrt) | |
| Verifiserte utfall fra `ev.outcome-ledger` (EV-11) | `DEFERRED` (resultatboken har ingen `action`-rader eller referanser til jobber/utførelser å koble mot) | |
| Produsenter for øvrige hendelser (`messages`/`conversation.turn`, `incidents`, `scheduler_state`, forpliktelse/CRM/samtale) | `DEFERRED` | |
| Sammenligning mot siste suksess per familie (DX3), multimodale referanser (DPIA først) | `DEFERRED` | |
| Angre en rettelse, CLI-kommandoen `correct` | `DEFERRED` (angre = glem; rute og skjerm dekker behovet) | |

## 2. Rettelsen: rekkefølge og garantier

Rekkefølge i ruten: grant -> kun den suverene eieren -> step-up (`experience_ledger_correct`, signert enhet på eier-kanal) -> form (`experience_id`, `confirm: true`; ingen andre felt) -> ÉN transaksjon:
slettevernet -> lås på registeret -> radlås på erfaringen -> `appendEventV2(CorrectionReceived)` -> revisjonsraden `ci.experience_corrected`. Etter commit sparkes prosjektoren én gang (aldri under nødbremsen).

| Svar | Når |
|---|---|
| `200 {"status":"corrected"}` | rettelsen er lagret |
| `404 not_found` | ukjent, glemt eller annen tenants erfaring (ingen rad skrives) |
| `409 already_corrected` | dette utfallet er allerede rettet (idempotensnøkkel `ci-correction:<erfarings-id>:<utfallets versjon>`), også ved samtidige kall |
| `400` | ekstra felt eller fritekst, identitetsfelt, manglende `confirm`, ugyldig id |
| `403` | ikke eier (`owner_required`) eller uten signert eier-økt (`step_up_required`) |

Hendelsen (v2) bærer: `actor_ref user:<eier>`, erfaringens minneområde, jobb- og økt-id (når de har gyldig form), tillit `trusted` og nyttelasten `experience_ref`, `correction_scope: "memory_space"` (aldri `tenant`), `confirmation: "confirmed"` og `corrected_at`. Ingen tekst, ingen modell, ingen verktøy.
**Erfaringsraden og utfallet endres aldri.** Rettelsen er en egen hendelse som vises på erfaringen (`get`) og i listen (`corrected`).

**Rettelsen gjelder ett utfall.** Versjonen er status, grunnlag og observasjonstid slik erfaringen står når knappen trykkes (ikke nødvendigvis slik den sto da listen ble hentet). Får erfaringen et nytt utfall (også det samme utfallet fra en ny utførelse), er `corrected` igjen nei og det kan rettes på nytt; to trykk på samme utfall gir én rettelse. Deltaet husker versjonen (`target_ref ci_outcome:…`), og `get` merker hver rettelse med `current_outcome`.

**Vilkår for senere konsumenter** (eieren kan rette et ANNET medlems erfaring): deltaets `person_id` er RETTEREN, ikke eieren av erfaringen (den utledes av erfaringen `prior_ref` peker på), og medlemsinnsynet avgjøres før rettelser får påvirke gjenbruk.
**Før rettelser får påvirke gjenbruk må rettelsen også gjelde utfallet eieren SÅ:** i dag treffer trykket utfallet slik det står når knappen trykkes. Løsningen er radbinding (`expect`, siden støtter det) og `409` når utfallet har endret seg.

Nødbremsen: `correct` er klasse `config` (virker, svaret merkes `kill_switch`), `forget` er klasse `stop` (virker alltid), prosjektoren står under bremsen. Listen viser likevel rettelsen med en gang (den leser hendelsen); detaljene får raden først når bremsen er av.

## 3. Utelatelser, sletting og personvern

Gjenkjente helseopplysninger, økonomiverktøy (også jobber som har fått tilgang til dem), strengt fortrolig innhold som systemet gjenkjenner, og gjesterom utelates. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst.
(Samme tekst står på skjermen; helsegjenkjenningen er nøkkelordbasert og ikke uttømmende.)

- Jobber systemet selv har merket begrenset utelates, med kallene under dem: bestilt fra en låst tur (`restricted_origin`), fra en tur med merkede eller uferdige rader (`history_origin`), med begrenset resultat (`result.restricted`) eller med merket i sjekkpunktet (`checkpoint.restricted`). Sjekkpunktmerket setter executive-handleren etter et verktøykall når jobben er begrenset etter kontrakten, når et minne-, kunnskaps- eller ekspertsøk ga den lokale modellen treff skymodellen ikke ville fått, eller når verktøyet er merket `restricted` (finans og verdi); da finnes merket også når jobben feiler, avbrytes eller forsøkes på nytt. E-post-, kalender- og GitHub-resultater klassifiseres ikke underveis: for dem vurderes bare svaret og feilteksten. Det er kun ja/nei og settes uansett om registeret er på.
- Svaret og feilteksten (for kodejobber også beskrivelsen) klassifiseres i tillegg i minnet, med samme funksjon som jobblisten og leveringen (`holdsRestrictedContent`): har de strengt fortrolig innhold som systemet gjenkjenner, utelates jobben og kallene. Teksten lagres, logges og returneres aldri; kan den ikke klassifiseres, utelates jobben. Vurderingen huskes (kun avtrykk og ja/nei, i prosessen) og gjøres på nytt når teksten endres og etter omstart.
- Svaret finnes først når jobben er ferdig, så kall under en jobb med verktøy registreres først når jobben er avsluttet (en pauset jobb venter). Ligger en erfaring allerede lagret når merket eller innholdet kommer, fjernes den i neste prosjektorrunde med unnlatelsene og rettelsesradene (revisjonen teller `withdrawn`; under nødbremsen skjer det når bremsen er av).
- Et rettelsesdelta får aldri lenger frist enn erfaringen det peker på, så oppryddingen tar begge samtidig og en senere medlemssletting finner ingen rest.
- `forget` sletter erfaringen, unnlatelsen og rettelsesradene (`ci_session_deltas`) og merker kilden. **Den sletter ikke raden i `events`** (append-only; revisjon og bevis). Raden har kun referanser (erfarings-id, minneområde, jobb-/økt-id), ingen tekst.
- Person-, område- og tenantsletting sletter heller ikke `events` (planens gruppe `append_only_evidence`). De avledede `ci_*`-radene slettes, og prosjektoren fanger aldri en rettelse av en erfaring som ikke lenger finnes (testet i `modules/erasure/test/wpci1b-correction-erasure.test.ts`).
- Pseudonymisering av `events` ved sletting er en åpen eierbeslutning (gjelder hele tabellen, ikke bare denne hendelsestypen).

## 4. Aktivering og tilbakerulling (eierbeslutning, ikke utført)

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` og kontroller `/infra/status` (`stepup_binding.enforced`).
2. Sett `JARVIS_CI_EXPERIENCE=true` (registeret, rutene og produsenten).
3. For skjermen: `JARVIS_OWNER_UI=on` og `experience` i `JARVIS_OWNER_UI_SURFACES`. Uten registeret vises flaten som `domain_disabled`.

Tilbakerulling: fjern `JARVIS_CI_EXPERIENCE` (rutene er borte, 404) eller fjern `experience` fra flatelisten, og start på nytt. Ingen migrasjon. Allerede skrevne rettelseshendelser og `ci_*`-rader blir liggende; en ulest hendelse leses når flagget er på igjen, men bare innenfor hendelsesvinduet på 180 dager.

## 5. Kjente begrensninger

- Kjent unntak: innhold systemet ikke gjenkjenner som strengt fortrolig, utelates ikke. Registeret har uansett bare referanser.
- Kjent unntak: eldre jobber, kjørt før sjekkpunktmerket fantes, som feilet eller ble avbrutt, kan mangle merket.
- `corrected` i listen gjelder med en gang; `get`, tellingen i oversikten og `ci_session_deltas` fylles av neste prosjektorrunde (sparket rett etter rettelsen; under nødbremsen først når bremsen er av).
- En rettelse som peker på en erfarings-id som ikke finnes, undertrykkes for godt. En framtidig produsent som refererer til erfaringer som ikke er fanget ennå, må håndtere det selv.
- Én rettelse per utfall, ingen angre (glem erfaringen). En ny utførelse registreres først av prosjektoren (høyst fem minutter; under nødbremsen først når bremsen er av), og en rettelse før det gjelder det forrige utfallet.
- Eieren kan rette også et annet medlems erfaring i tenanten (rettelsen er en datarettighet); den klassifiseres som eier-plattformskriving. Vilkårene for senere konsumenter står i §2.
- En rettet erfaring som glemmes, etterlater hendelsesraden i `events` (kun referanser, ingen tekst); det står også på skjermen.
- Tabell- og koblingsvaktene er filgranulære: utboksens markør- og konsumentfunksjoner har fortsatt ingen kaller i drift.

## 6. Ikke verifisert

Ekte nettleser mot eierens enheter, ekte enhets-step-up, Docker-oppsett på PC eller NAS. PC-verifisering er tilstrekkelig; NAS er ikke et krav for denne pakken.

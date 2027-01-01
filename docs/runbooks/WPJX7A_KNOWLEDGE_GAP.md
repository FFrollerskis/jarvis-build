# WP-JX7a: Kunnskapshull-detektor (SOVENDE)

Status: **bygget, av (flagg), NOT_VERIFIED.** Ikke kjøretidsverifisert på NAS. Et kunnskapshull gir aldri autoritet og utfører aldri noe.

Koden: `modules/knowledge-gap` (detektor, signaler, lager, ruterport), `apps/api/src/knowledge-gap-wiring.ts` (kobling), `apps/api/src/knowledge-gap-routes.ts` (eierruter), migrasjon `224_knowledge_gap_requests.sql`.

## Flagg

`JARVIS_KNOWLEDGE_GAP` (kun api-prosessen). **Kun den eksakte verdien `on`** slår på; alt annet (usatt, `off`, `ON`, `true`) er AV.

AV er identisk med main: ingen porter, timere, lyttere, ruter (404), logglinjer eller databasekall. Levert konfigurasjon holder flagget AV (`docker-compose.yml`, `service-env.mjs`, `.env.example`); kun testprofilen `full` har det PÅ.

## Signaler og terskler

Detektoren er en ren funksjon (fakta inn, kandidater ut). Tre signalkilder:

| Signal | Kilde | Terskel / vindu |
| --- | --- | --- |
| `KnowledgeNeeded`-hendelse | `events`, kun tillit `trusted`/`internal` | 14 dager |
| Gjentatt verktøyfeil (kun feilede skrivekall i en jobb) | `tool_executions` med status `failed` | minst 3 ulike utførelser av samme verktøy og handling, 24 timer |
| Gjentatt jobbfeil | `tasks` med status `failed` | minst 3 ulike jobber med samme profil, 7 dager |
| Ugyldiggjort eller foreldet kunnskapskilde | `knowledge_sync_state` (motbevis: `knowledge_documents.last_synced_at`) | ugyldiggjort: må ha stått i 24 timer; foreldet: 14 dager uten vellykket synk |

Deteksjonen kjører hvert 5. minutt (første runde ved oppstart). Hendelsene leses i sider på 10 000 til en side ikke er full (høyst 1 000 sider); feil og kilder leses med høyst 10 000 rader i en runde. Treffer en grense, telles det i rapporten (`truncated`).

### Verktøyfeil: hva som teller

Verktøyledgeren får rader kun for skrivekall (klasse B-D). Derfor gir **feilede lesekall (klasse A) aldri et hull**, og heller ikke feil fra chat eller tale: de har ingen jobb, så rommet er ukjent og feilen utelates (begge deler DEFERRED). I tillegg teller ikke:

- avbrutte kall som aldri ble sendt til leverandøren (`recheck_*`, `rearm_*`, `pre_invoke_error`, `class_c_preflight_missing`);
- rader eieren allerede har avgjort, og `unverified`/`unknown_outcome`.

Sensitiviteten er den strengeste av rommet, verktøyet og jobben (jobbens ukjent = utelates). Feil fra `system` tilskrives jobbens eier.

### Kunnskapskilder: forutsetninger

- Kildesignalene bygger på synktilstanden, som workeren kun skriver med `JARVIS_KNOWLEDGE_SYNC_STATE=on` (standard AV). Uten tilstand finnes ingen kildesignaler; gammel tilstand (flagget slått av igjen) motbevises bare av dokumenter synket senere. En kilde uten dokumenter (tom mappe) har ikke noe slikt motbevis og kan derfor likevel meldes som ikke oppdatert (eller fortsatt ugyldiggjort) etter at synktilstanden er slått av.
- Feilede synkforsøk lagres ikke. En tidligere listet kilde kan derfor ikke skilles fra en kilde hvor synken er slått helt av: den meldes foreldet etter 14 dager (påstanden «ikke oppdatert» stemmer da).
- Et kildehull lukkes (`expired`, revidert `knowledge_gap.recovered`) ved neste runde etter at kilden er frisk igjen (ikke når tilstandssettet er avkortet).

## Hva som utelates (fail closed)

- ubetrodde eller ukjent-betrodde hendelser;
- helse- og gjesteområdene; ukjent område gjettes aldri;
- `SECRET_RESTRICTED` (bl.a. finansverktøy) og ukjent sensitivitet (ukjent verktøy, uleselig jobbkontrakt);
- spørsmålsreferanser som ligner en hemmelighet;
- jobber hvor kontrakten er slettet, og signaler fra før en fullført sletting av tenant, person, minneområde eller samtale.

Spørsmålsteksten er en fast mal med identifikatorer fra registeret, aldri tekst fra en hendelse, jobb, verktøyutførelse eller kilde. Lagrede rader har referanser, digester og lukkede koder.

## Dedupe, levetid og opprydding

- Samme hendelse gir høyst én rad (`source_digest`). Samme hull (person, område, gjenstand) har høyst én åpen eller sendt rad (`dedupe_key`).
- En avvist rad hindrer at samme hull gjenoppstår i 30 dager.
- Et åpent hull utløper etter 30 dager. Avsluttede rader slettes 30 dager etter utløpet (lenger enn vinduene for hendelser og feil). **Kilderader slettes først når kilden er frisk**, så samme tilstand aldri gir hullet på nytt; en ny feil (nytt tidspunkt) gir et nytt hull, men ikke innenfor avvisningsperioden.
- Oppryddingen kjører hver 6. time.

## Eierruter (kun når PÅ)

| Rute | Krav | Svar |
| --- | --- | --- |
| `POST /owner/knowledge-gaps` `{grant_token, status?, limit?}` | kun eier | `{gaps: [...]}`; standard 50, høyst 200; status `open`, `routed`, `dismissed`, `expired` |
| `POST /owner/knowledge-gaps/dismiss` `{grant_token, gap_id}` | eier og step-up (enhetssignert økt fra eierkanal) | 200; 404 ukjent; 409 allerede lukket; 403 `step_up_required` |

Ugyldige felt gir 400. Svarene er `cache-control: no-store` og har aldri digestene. Deteksjon, avvisning og opprydding revideres (`knowledge_gap.detected`, `.dismissed`, `.swept`, kun tellere og id). Ingen skjermflate ennå (WP-JX7b); ingen modell eller verktøy når rutene (tillatelseslisten er uendret).

## Nødbrems

- `knowledge-gap-detect` er en **effect**-jobb: hoppes over med bremsen PÅ (`sweep_skipped_kill_switch`). Signaler som fortsatt er innenfor vinduet tas igjen når bremsen er av; eldre signaler går tapt.
- `knowledge-gap-sweep` er en **stop**-jobb: utløper og sletter kun, også med bremsen PÅ.
- Listen er `read`, avvisningen `stop`.

## Sletting

Person-, minneområde-, tenant-, samtale- og kunnskapskildesletting tar med seg hullene (`modules/erasure`, `ERASURE_DERIVED_TABLES`); samtalesletting fjerner hull med den slettede `session_id`. Sletting av et enkelt kunnskapsdokument fjerner ikke hull. Behandlingen står i `docs/security/PROCESSING_INVENTORY.md`.

## Aktivering (eierens beslutning)

Aktivering krever en **navngitt D-beslutning fra eieren** og portene i `config/continuity/activation.json` for JX7: G01, G02, G07, G12 og HF1-DOD-05. Deretter:

1. Kjør migrasjonene (224).
2. Skal kildesignalene virke: workeren må synke kildene med `JARVIS_KNOWLEDGE_SYNC_STATE=on`.
3. Sett `JARVIS_KNOWLEDGE_GAP=on` i api-tjenestens miljø og start api på nytt.
4. Loggen viser `{"msg":"knowledge_gap","enabled":true}`. Se hullene med eierruten. Logglinjene `knowledge_gap_detection_failed` og `knowledge_gap_sweep_failed` skal ikke komme.

Uten en `KnowledgeNeeded`-produsent gir aktivering kun hull fra gjentatte jobbfeil, verktøyfeil i skrivejobber og (med synktilstanden på) kunnskapskilder.

## Tilbakerulling

Fjern flagget (eller sett noe annet enn `on`) og start api på nytt: ingenting mer kjører, og rutene forsvinner. Radene blir liggende (ingen oppryddingsjobb uten flagget); de inneholder kun referanser og maltekster, og sletteplanene dekker dem uansett. Migrasjonen rulles ikke tilbake.

## FLYT OG KOBLING

1. **Inn:** `events` (KnowledgeNeeded), `tool_executions`, `tasks`, `knowledge_sync_state`, `knowledge_documents` (kun siste synk), `erasure_requests` (kun for å undertrykke gamle signaler). Kun lesing.
2. **Behandling:** `knowledge-gap-detect` (underBrake) -> signaler -> ren detektor -> nye rader i `knowledge_gap_requests` under sletteveven og RLS (tenant og minneområde).
3. **Ut:** `ExpertRouterPort`, i dag no-op (`{accepted:false, reason:"no_router"}`): ingenting sendes, ingenting merkes som sendt. Et hull blir `routed` kun hvis en ekte ruter godtar det og gir en gyldig referanse.
4. **Eier:** ser og avviser hull over de to rutene. Ingen varsler og ingen proaktive meldinger.
5. **Sletting og opprydding:** sletteplanen og `knowledge-gap-sweep`.

## Bevisst utsatt (DEFERRED)

- Signalene gjentatte spørsmål, kommende møter, mål, nye produkter og metrikkvisshet.
- Selve Expert Router-koblingen (HF4); porten er no-op, og et hull som ikke ble sendt blir ikke forsøkt sendt på nytt senere.
- Dedupe mot ekspertregisteret (lesende forhåndsvisning).
- Produsenten av `KnowledgeNeeded` (WP-CI2) finnes ikke; konsumenten er klar.
- Feil fra lesekall, chat og tale som verktøyfeil-signal (krever eget feilspor utenom ledgeren).
- Varig merke for synkforsøk (skiller en avslått synk fra en ødelagt kilde).
- Kun eierens tenant skannes: jobber, hendelser og kilder i andre tenanter gir ingen hull.
- Revisjon av `routed`-merkingen, og brems- og slettekontroll før en ekte ruter kobles til (i dag no-op).
- Adaptivt arbeidsområde (WP-JX7b).

## Programkonflikt-kandidater

Funnet under byggingen, ikke avklart her (lead/eier):

- **Gjentatt feil som signal** overlapper med hendelses-/feilhåndteringen (`ua.incidents`): samme feil kan være både en hendelse og et kunnskapshull. Valget her: hullet er kun en merknad uten handling.
- **Utelatt helse/gjesterom:** samme regel som erfaringsregisteret; en eventuell eierønsket kunnskapsoppfølging på helse krever egen beslutning.
- **To mottakere for `KnowledgeNeeded`:** katalogen peker på `jx.knowledge-gap-workspace`; ekspertregimet eies av EX/EV (NTB-04). JX bygger ingen ekspertpakker eller forskningsbudsjett.

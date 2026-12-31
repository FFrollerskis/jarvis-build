# WP-EX1: ekspertlasteren og injeksjonsgrensen (`expert.search_packs` / `expert.read_pack`, HF4 EX-1)

**Status: `DORMANT` (flagget `JARVIS_EXPERT_LOOKUP`, AV som standard) og `NOT VERIFIED` mot ekte pakker, ekte modell, NAS og ekte bruk. INGENTING er `VERIFIED`.** Koden er bygget og testet hermetisk, inkludert med ekte `main.ts` mot falske leverandører. I drift finnes det dessuten ingen publiserte pakker å slå opp i før publisering er mulig (`BLOCKED_EXTERNAL`, se `WPEX0B_EXPERT_REGISTRY.md`).
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: oppslaget leser Jarvis' eget register (`JARVIS_CANONICAL`, D-64); ingen ny leverandør, SaaS, rammeverk eller migrasjon.

## 1. Hva er bygget, og hva er ikke bygget

| Kapabilitet | Status | Bevis (test) |
|---|---|---|
| To lese-verktøy (klasse A, ubetrodd output, eier-kun, 30/min, 15 s) i chattens lese-nivå | `WIRED`, `DORMANT` | `modules/tool-gateway/test/wpex1-expert-transport.test.ts`; `apps/api/test/wpex1-expert-lookup-flow.test.ts` |
| Lasteren: kun nyeste publiserte versjon, re-verifisert; rom, kanal, rettigheter, gyldighet, jurisdiksjon, ferskhet, tilbakekalling | `WIRED`, `DORMANT` | `modules/expert-registry/test/lookup.test.ts`, `lookup-content.test.ts` |
| Bruk (`expert_usage_events`) og revisjonsrad (`expertise.lookup`) FØR levering | `WIRED`, `DORMANT` | `wpex1-expert-lookup-wiring.test.ts`, flyttesten |
| Skyskjerm (beskyttet innhold holdes unna skymodellen i verktøyturen; senere turer dekkes av begrenset-kontekst-vakten) og merknad bak svaret | `WIRED`, `DORMANT` | `wpex1-expert-cloud-screen.test.ts`, flyttesten |
| Selskapspakker fra web-chatten og mobil | `PARTIAL` | klientene sender `memory_space: personal`, og selskapspakker er synlige kun i `business`-rommet: ikke nåbart fra klientene i dag (lageret og lasteren er testet mot `business`) |
| Verifikasjon ved levering (WP-EX4) gjennom `excludeAtUse`, bak `JARVIS_EXPERT_VERIFY` | `WIRED`, `DORMANT` | `lookup.test.ts` (`verificationAtUse`), `wpex1-expert-lookup-wiring.test.ts`, flyttesten med begge flagg på; se §5 |
| Utvalg av pakker: ruteren i `@jarvis/expertise` (domene, jurisdiksjon, risiko, ferskhet) | `PARTIAL` | ingen semantisk gjenfinning og ingen automatisk domeneutledning; modellen velger `domains` |
| Verktøyene velges bare for turer med tydelige ekspertfraser («spør skatteeksperten», «har du en ekspert på …», «hvilke eksperter …», «ekspertpakke», «ekspertregisteret») | `PARTIAL` | `turn-context.ts` (`TOOL_INTENTS.expert`); et fagspørsmål uten slike ord får dem ikke |
| Automatisk innlasting av pakker i prompten («context loader» som legger inn tekst selv) | `NOT_BUILT` (bevisst) | pakkeinnhold finnes kun som verktøyresultat |
| Tale, Telegram, bakgrunnsjobber, arbeider-prosessen | `NOT_BUILT` | verktøyene står kun i web-chattens lese-nivå; koblingen er i `main.ts` |
| Andre enn eieren (delegerte, medlemmer) | `DEFERRED` | `owner_only` ved utførelse |
| Scope `business_unit`, `restricted`, `empire` | `NOT_BUILT` | aldri synlige |
| Pakkens `tool_requirements` og budsjett | leveres ikke | gir aldri en rett |

## 2. Slik virker et oppslag (rekkefølgen er fast og fail-closed)

1. **Flagg:** `JARVIS_EXPERT_LOOKUP` nøyaktig `on`. Alt annet er AV (ugyldig verdi logger `expert_lookup_flag_invalid`). AV finnes verktøyene ikke: samme verktøyliste og atferd som uten koblingen; med PÅ får systemprompten ett fast tillegg i verktøykatalogen (aldri pakkedata). **Krav:** `JARVIS_RESTRICTED_CONTEXT_GUARD=on`. Det en lokal modell har lest av en beskyttet pakke, står igjen i samtalehistorikken, og bare begrenset-kontekst-vakten holder det unna skyen i senere turer. Uten vakten registreres ingen ekspertverktøy (logglinjen `expert_lookup_requires_restricted_context_guard`).
2. **Gateway:** klasse A, Policy Gateway, eier-kun, rategrense, revisjon `tool.executed`.
3. **Hvem:** tenant, person, rom og kanal kommer fra den signerte identiteten, aldri fra argumentene (ukjente argumenter avvises av skjemaet).
4. **Synlighet:** global pakke for alle medlemmer; selskapspakke kun i `business` og privat pakke kun i `personal` for eieren, begge kun på en kanal som viser beskyttede data. Ikke-synlig og ikke-eksisterende gir samme svar.
5. **Ruteren:** publisert, ikke tilbakekalt, rettigheter, risiko (den strengeste av spørsmålets og pakkens), jurisdiksjon (påkrevd ved høy risiko, og da må pakken dekke alle de spurte), ferskhet.
6. **Lasting:** kun nyeste publiserte versjon, re-verifisert mot hash-kjeden; deretter verifikasjonen ved levering når den er på (`excludeAtUse`, §5); så rettighetsfilter for brukeren; gyldighetsvindu (utløpte claims og alt som hviler på dem faller); nøytralisert tittel (usikker tittel nekter versjonen); kanalfilter; nøytralisering per side (et usikkert steg fjerner hele prosedyren, og en for stor enhet vises aldri kuttet). En prosedyre, sjekkliste eller et tre deles ikke over to sider når den får plass på én; er den større enn en side, merkes hver del `partial`, og i tillegg `group_ok` når HELE gruppen (også enhetene på andre sider) er urørt av nøytraliseringen og hver enhet består skyskjermens regel (`LookupDeps.cloudSafeUnit`, koblet på i `expertLookupPort`). Merket settes av lasteren, aldri av pakkeinnhold, settes ikke uten predikatet (eller når det kaster eller svarer noe annet enn `true`), og endrer verken sidene eller `next_offset`. Et omstridt punkt (`disputed`) holdes samlet: faller forbeholdet (utløp, rettigheter, kanal, rensing, verifikasjon, eller det kan ikke vises) eller én av claim-ene det peker på (utløp, rettigheter, kanal eller verifikasjon), faller alle claim-ene i punktet, også med verifikasjonen av (eksporten følger samme regel). En claim som renses bort per side, tar derimot ingen med seg: resten leveres med forbeholdet. Kan forbeholdet eller én av claim-ene i punktet ikke gå til en skymodell (beskyttet eller følsomt), merkes hele punktet (forbeholdet, claim-ene og det som hviler på dem) beskyttet, så skyskjermen holder det tilbake; en claim som renses bort, går ingen steder og teller ikke.
7. **Bruk før levering:** `expert_usage_events` og revisjonsraden `expertise.lookup` (med rommet lesingen skjedde i) skrives; feiler noen av dem, leveres ingenting. Deretter leses versjonens tilstand på nytt (tilbakekalt i mellomtiden gir avslag). Søk registrerer ingen bruk (kun oversikt, ikke innhold); det sier fra med `more_results` når det finnes flere treff, og udekkede fagområder og jurisdiksjoner regnes av alle treff som kan åpnes.
8. **Ut:** resultatet er `untrusted` (turen smittes: klasse C/D og eksterne eller betalte skrivinger krever ny, bundet bekreftelse), og skyskjermen gjelder.

Avslag er lukkede koder med faste tekster: `not_available`, `version_not_current`, `recalled`, `not_fresh`, `jurisdiction_required`, `jurisdiction_mismatch`, `risk_below_task`, `rights`, `expired`, `integrity`, `unsafe_content`, `usage_not_recorded`, `invalid_query`. Porten kan aldri skrive egen tekst inn i svaret.

## 3. Personvern og skymodell

- Verktøyturer går til skymodellen (D-431) med mindre `JARVIS_TOOL_TURN_MODEL=off` eller turen er lokal. I selve verktøyturen er det skyskjermen som holder innhold tilbake: alt som ikke er bevist offentlig delbart (selskaps- og privatpakker, lisensiert og intern proveniens), all tekst som klassifiseres som helse, sterk økonomi eller hemmelighet, og alt med ukjent form. Er én enhet i en prosedyre, sjekkliste eller et tre holdt tilbake, holdes hele gruppen tilbake. En gruppe større enn en side går bare til skymodellen med `group_ok` (§2 punkt 6): har den ett steg eller punkt som er beskyttet, klassifiseres som helse, sterk økonomi eller hemmelighet, eller der nøytraliseringen har fjernet en setning, holdes alle delene tilbake på alle sider, også sider som selv bare har uskyldige enheter (en gruppe som får plass på én side vurderes på den nøytraliserte teksten). En lokal lesing av en tilbakeholdt gruppe merker fortsatt samtalen begrenset. Svaret får en merknad bak, og brukeren kan skrive «kun lokale modeller».
- En lokal modell får hele resultatet: sidene er dimensjonert under den lokale modellens grense for verktøyresultater, og forbehold, høyrisiko og ferskhet står før innholdet. Leser den noe skyen ikke ville fått, merkes turen begrenset (`memory_floor = special`), og begrenset-kontekst-vakten holder det unna skyen i senere turer; uten vakten registreres ingen ekspertverktøy (§2).
- Også offentlig, global ekspertkunnskap om helse og økonomi holdes i dag tilbake fra skymodellen av klassifiseringen (åpent spørsmål til eieren, se rapporten for pakken).

## 4. Konfigurasjon

- `JARVIS_EXPERT_LOOKUP` videresendes kun til `api` (`infra/local/service-env.mjs`, `docker-compose.yml`, `.env.example`); registeret `config/system/gates.json` merker den `on` i full-profilen (`infra/local/profiles/full.env`) og krever `JARVIS_RESTRICTED_CONTEXT_GUARD=on` (samme profil har begge på).
- `JARVIS_EXPERT_VERIFY` (WP-EX4) videresendes til `api` og `migrate`; `on` i full-profilen for begge, aldri som standard. I api virker den bare sammen med `JARVIS_EXPERT_LOOKUP=on`; en annen verdi enn `on`, `off` eller tom gir ingen ekspertverktøy (logglinje `expert_lookup_verify_flag_invalid`).
- Uavhengig av `JARVIS_EXPERTISE` (som styrer eier-CLI-ens skrivinger).
- Ingen ny hemmelighet: verktøyene bruker samme interne referanse som de andre interne verktøyene.

## 5. Verifikasjon ved levering (WP-EX4 gjennom `excludeAtUse`)

Med `JARVIS_EXPERT_VERIFY=on` kobler `expertLookupTools` (`apps/api/src/expert-lookup-wiring.ts`) `verificationAtUse` på lasteren (`modules/expert-registry/src/lookup.ts`, funksjonen `open`), med samme Q-26-regel for uavhengig støtte som eier-CLI-en. Den spørres for hver versjon som skal vises, av både søk og lesing. Rekkefølgen er:

1. **Før oppslaget (eier-CLI-en):** registrering og publisering med flagget på kontrollerer råkildene (`WPEX4_EXPERT_VERIFICATION.md` §2). Oppslaget har ikke råkildene og gjentar ikke de delene; modellkontrollen kjøres heller ikke ved oppslag.
2. **Hash-kjeden** verifiseres og versjonen må være den nyeste publiserte.
3. **Verifikasjonen ved levering:** har kompileringen ved import fjernet noe (`compile_changed`), holdes hele versjonen tilbake (samme regel som ved publisering og eksport). Ellers `checkPackForUse(...).withheld`: lisens, rettigheter, proveniens, støtte, datoer, konflikter, konklusjoner og injeksjon. Utelukkede kilder og elementer tas bort sammen med alt som hviler på dem, og ved konflikt begge sider; funn i selve pakkehodet nekter versjonen. Foreldet kilde og utløpt lagringsvindu for råtekst er advarsler: de holder ingenting tilbake og vises ikke i oppslaget.
4. Deretter gjelder lasterens egne regler (rettighetsfilter, gyldighetsvindu, kanal, nøytralisering).

Holdes alt tilbake, nektes versjonen (`unsafe_content`), den vises ikke i søk, og ingen bruk registreres. Kaster kontrollen, gjelder det samme. **Merk:** slås flagget på i api etter at det er publisert pakker uten verifikasjon, kan claims og hele pakker bli utilgjengelige (for eksempel claims som bare hviler på ett opphav). Med flagget av (standard) er oppslaget uendret; versjoner publisert uten verifikasjon vises da slik lasteren ellers viser dem.

## 6. Verifikasjon (kommandoer)

```
# som OS-bruker postgres (embedded Postgres nekter root); én arbeider
pnpm exec vitest run --maxWorkers=1 modules/expert-registry modules/expertise
pnpm exec vitest run --maxWorkers=1 modules/tool-gateway/test/wpex1-expert-transport.test.ts apps/api/test/wpex1-
```

`NOT VERIFIED` (eierens handling): 1) publiser minst én ekte pakke (krever signert konstitusjon og godkjenning, se `WPEX0B_EXPERT_REGISTRY.md`); 2) sett `JARVIS_EXPERT_LOOKUP=on` for api; 3) spør i web-chatten «spør ekspertpakken om ...»; 4) kontroller raden i `expert_usage_events` og revisjonsraden `expertise.lookup`, og at en global pakke med en lisensiert kilde gir merknaden om tilbakeholdt innhold når skymodellen svarer (selskapspakker nås ikke fra web-chatten i dag, se §1).

## 7. Rollback

Fjern flagget (eller sett `off`) og start api på nytt: verktøyene forsvinner og ingen annen atferd endres. Bruksradene og revisjonen beholdes. Ingen migrasjon å rulle tilbake.

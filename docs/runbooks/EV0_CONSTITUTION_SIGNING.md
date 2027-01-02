# EV-0: signere Safety Constitution (eier-handling, OFFLINE)

Gjelder D-406 og WP-EV0 (konstitusjonsversjon 2). **Dette gjør kun eieren (Platform Operator), på en maskin Jarvis ikke har tilgang til.** Privatnøkkelen skal aldri inn i repoet, NAS-en, chat eller `.env`.
Repoet er offentlig: skriv aldri personnavn, adresser eller kontaktinfo i manifestet, signaturfilene, PR-en eller commit-meldinger.

## 0. Rekkefølge: IKKE signer før WP-EV0 er merget

**Oppdatert 2026-12-28: IKKE signer ennå.** Tilleggene i de beskyttede stiene er merget: WP-E3PP (D-588), oppfølgeren med to testfiler til i E3-listen (kjede 2, D-591) og de to filene fra kjede 4 (sporet foran effekten og porten for utgående lesing; D-598 og D-599). Signer likevel IKKE før lead har meldt at stiene er ferdige (`docs/OWNER_ACTIONS_HF1_HF2.md` §19.3). Utvides listen etter at du har signert, må du signere på nytt med en ny versjon.

Manifestet ble herdet FØR første signering (versjon 2: kategori-tak for kostnad, eier-tid, deploys pr. time, utvidede beskyttede stier og E3-handlinger, og etter dobbel review også Authority Plane-filene, katalogene selv og gate-/forsyningskjede-konfig). Endrer manifestet eller sondelisten seg etter at du har signert (en ny sonde eller et nytt mønster gir `constitution_weakened` mot det signerte manifestet), må du signere på nytt med en ny versjon.
Fix-runde 3 la til seks håndhevingsfiler, fix-runde 4 («E3-fullføring») vurderte ALLE pakkene som kom med `main` etter det (S1, MC8a, AUTH2a, T1, MC1a, MC2, MCE0, MC5a m.fl.) og la til de neste, og fix-runde 5 la til fem etter den uavhengige reviewen (identitets-tillitsrøttene for enhetsnøkler og dead man's switch for sikkerhetsalarmen). WP-E3PP utvidet listen igjen med håndhevingsfiler og -konfigurasjon som kom til etterpå (`WPEV0_AUTHORITY_HARDENING.md` §1f: rutebremsen, utfallslageret, kapabilitetsregisteret, hvelv, tilkoblinger, firmalås, gjenoppretting, enhetstillit, sikkerhetshendelser, CI-konfig m.m.).
Signer derfor først når `main` inneholder WP-EV0 (inkl. fix-runde 1, 2, 3, 4 og 5), **WP-E3PP og WP-E3SWEEP** (siste gjennomgang av stiene, `WPEV0_AUTHORITY_HARDENING.md` §1g), og du har gått gjennom punkt 1b, 1c og 2 under. Konstitusjonen er fortsatt et usignert utkast. Ingenting håndheves mot en konsument før en Evolution-tjeneste er konstruert (selvendring er fortsatt frosset, D-397) - signeringen gjør tilstanden *verifiserbar*, den aktiverer ikke noe.

## 1. Lag nøkkelpar (én gang)
```
node ops/security/sign-constitution.mjs keygen ~/jarvis-constitution.key ~/jarvis-constitution.pub.pem
```
Oppbevar `.key` offline (krypert USB / passordmanager). Verktøyet nekter å overskrive en eksisterende fil (heller ikke når kun én av de to finnes, og aldri gjennom en symlink), nekter å skrive privatnøkkelen inne i en git-arbeidskopi (også via en symlink-katalog), skriver privatnøkkelen med modus 0600 og skriver ut fingeravtrykket. Se `EV0_BREAK_GLASS.md` for to kopier og gjenoppretting.
Verktøyet kjører også fra en sti med mellomrom og via en symlink (tidligere ga begge tom utskrift og exit 0, uten å gjøre noe). Exit-koder: 0 = ok, 1 = `check`/`verify` fant avvik, 2 = bruksfeil eller nektet handling. Du skal aldri få «tom utskrift og exit 0»; skjer det, ikke signer, og meld fra.

## 1b. Listen for versjon 1 - og det som BEVISST ikke er E3 (DEFERRED): les dette FØR du signerer

Manifestet dekker 724 fil-sonder og 51 katalog-sonder (629 regler; `summary` viser dekningen). En NY sonde etter at du har signert krever en NY konstitusjonsversjon og ny signering. Fix-runde 4 vurderte hele listen, fix-runde 5 la til fem filer etter den uavhengige reviewen, og WP-E3PP la til det som kom til etterpå, inkludert hele filer fra en uavhengig kompletthetsgjennomgang. WP-SECFIX25 la til sporet for skrivinger (`modules/tool-gateway/src/ledger-trail.ts`) og WP-SECFIX29 porten for utgående oppslag (`modules/tool-gateway/src/read-egress.ts`), medregnet i tallene. WP-E3SWEEP (§1g) la til ekspertregisteret, evalueringslaben og radaren, leverandørkjedeportene, telefonien, sikkerhetsnivået, læringsgrunnlaget, utrullingsporten og enkeltfiler med egne porter, og dertil definisjonsfilene som fastsetter klassen til verktøyhandlinger, connector-manifestene og connector-katalogen, registrene systemvaktene leser og koblingsvaktene (testfiler), og i siste runde modellrådgiveren, samtykkehåndhevingen, vaktene for nødbrems, step-up og stopp før utsendelse, kontrollsentervisningene som holder tilbake finansinnhold, nettlesergatewayen, redigeringen før logg, supporttransporten, signaturkontrollen for produktbruksdata, godkjenningssigneringen på enhetene dine, operatørskriptene (`ops/nas/`), akseptanseporten for NAS, frys-skanneren og systemvaktene, samt fra kjede 13 produsenten av erfaringsrettelser, Autoritet-senteret og policy-journalen (finans holdt tilbake for skymodeller), minne-eksporten (JSON-byggeren med helse-isolasjon og hemmelighetsredigering, og den inerte Markdown-visningen) og vaktene for journalens ledning, også medregnet. **Alt under står bevisst igjen som E2 og VENTER PÅ KONSTITUSJONSVERSJON 2 (du re-signerer da).** Det som BEVISST fortsatt er E2 (en endring krever din godkjenning, men Evolution-motoren er ikke utestengt), med kort begrunnelse (fullstendig i `WPEV0_AUTHORITY_HARDENING.md` §1b, §1c, §1d, §1e og §1f; festet i tester):
- `session-service` (modules/core): sesjonskontinuitet, ikke selve håndhevingsporten (autoritetene og policy gateway/godkjenning er E3; `family/permissions` sto her, men er E3 fra WP-E3PP). **`device-enrollment-service` og `device-service` sto her, men er E3 fra fix-runde 5** (tillitsrøttene for enhetenes nøkkelmateriale og enhetsbevis);
- fra WP-E3PP (§1f) og WP-E3SWEEP (§1g): generell ledning og visning (`server.ts`, `main.ts`, `worker-main.ts`, stemmegatewayens `main.ts`/`server.ts`/`session.ts`/`limits.ts`, web-sidene, eier-flaten og de øvrige visningsfilene i kontrollsenteret), transport og domenelogikk som bruker en E3-port (definisjonsfilene som fastsetter klassen er derimot E3), tilstandsmaskinene for statusoverganger, passiv observasjon (diagnostikk, egne evner, drift-målinger utenfor utrullingsporten), akseptansekartet (`config/learning/acceptance-map.json`), byggerne, skjemaet og CI-vakten for connector-manifestene, klasselitteralene i `server.ts`, og kjørekoden og regelfilene bak systemvaktene (PARTIAL: registrene og vaktene er E3). Eier-porten, grant-oppløsningen og klasse D-/credential-koblingen er flyttet til E3-filene `apps/api/src/security-*.ts`, barrels (`index.ts`) som re-eksporterer E3-filer er E3, og det samme er verdiene E3-filene henter (flagg, beløp, identitet, mottakere m.m.);
- de per-pakke `tsconfig.json` er bevisst E2 (de som ligger under beskyttede kataloger er E3 via katalogen), mens `tsconfig.base.json` og CI-konfig er E3;
- `CODEOWNERS` og `docs/CODEOWNERS`: finnes ikke i dag; `.github/CODEOWNERS` er E3 og har forrang når du aktiverer den (`ops/security/github-governance/README.md`);
- `modules/connector-sdk/src/guard.ts` (CI-vakt for connector-manifester) og annen kode som bare ligner håndheving (listen i `WPEV0_AUTHORITY_HARDENING.md` §1b);
- nye leverandør-webhooks i `modules/finance/src/` (mønsteret navngir de fire leverandørene som finnes);
- fra fix-runde 4 (alle vurdert mot funksjonsregelen; WP-S1, MC8a, AUTH2a, T1, MC1a, MC2, MCE0 og MC5a er E3, se `WPEV0_AUTHORITY_HARDENING.md` §1d for hva): hendelseskonvolutt/korrelasjon/utboks (WP-DX1a: transport og observabilitet, DORMANT); kunnskapspakke-bibliotekets filer uten egne porter (bl.a. lag, finansiering og verktøykrav; DORMANT, gir aldri en rettighet; resten av biblioteket er E3, §1f og §1g); hjelpere i T1/HARD1 (`text-chunks.ts`; `thrown-text.ts` er E3); eier-kjørte CLI-er (MC2 `org-admin-*`, S1 `enroll-ticket-main.ts`; TS-CLI-en `platform-secrets-*` og programindekskoden er E3 fra WP-E3PP, og operatørskriptene i `ops/nas/` fra WP-E3SWEEP); kallepunktene `main.ts`, `server.ts` og `worker-main.ts` (generell ledning; §1c); og en eldre blandet tjenestefil med enkeltfunksjoner som ligner håndheving (`modules/finance/src/banking-service.ts`; `product-usage-sources.ts` er E3 fra WP-E3SWEEP). SQL-migrasjoner som bærer DB-vakter er allerede E3 (hele migrasjonskatalogen er det, også fremtidige);
- `ß`/`ẞ` foldes ikke til `ss` av stinøkkelen (gjelder kun et filsystem som folder dem, ikke verifisert; en kodefiks krever ikke ny versjon).
Vil du løfte noe av dette til E3, må det skje FØR du signerer (en ny sonde + manifestregel i en egen PR); ellers må du signere en ny versjon senere.

## 1c. Hva du bør vite før du signerer (konsekvenser av den endelige listen)

Dette er konsekvenser som følger av valgene over, ikke feil. Les dem før du signerer og før du aktiverer CODEOWNERS.
- **CODEOWNERS krever din review på mange flere baner når du aktiverer utkastet.** `ops/security/github-governance/CODEOWNERS.draft` (generert fra manifestet, IKKE aktivt) har 629 linjer, en per manifestregel; 527 av dem er nye etter at EV0 ble merget (35 fra fix-runde 4, 5 fra fix-runde 5, 354 fra WP-E3PP, WP-SECFIX25 og WP-SECFIX29 og 133 fra WP-E3SWEEP). Når du kopierer utkastet til `.github/CODEOWNERS` og slår på regelsettet, krever GitHub din review på HVER fremtidig PR som rører en av dem, uavhengig av hvem som har skrevet den. Det gjelder også barrels (`index.ts`) som re-eksporterer en E3-fil: en PR som bare legger til en eksport der får eier-review. Eksempler: hele katalogene `/modules/empire/src/` (MCE2), `/modules/core/src/platform-secrets/` (MC5b), `/packages/provider-adapters/src/oidc/`, `/modules/core/src/testing/schema-classes/`, `/config/security/` og `/modules/core/src/connections/`, og enkeltfilene `/apps/api/src/oidc-routes.ts`, `/modules/core/src/services/device-service.ts`, `/apps/api/src/watchdog-heartbeat.ts` og `/apps/api/src/kill-switch-brake.ts`. Det er et bevisst valg (en E3-sti skal aldri endres uten din godkjenning), men det betyr at den neste klasse C-pakken (AUTH2b, som legger til `class-c-*`-adaptere), MCE2, MC5b, enhver endring i enhetsinnrulling eller heartbeat og de fleste endringer i samtalemotoren, verktøydefinisjonene, modellrutingen, sikkerhetskonfig, CI-konfig og hvelv-, tilkoblings- og gjenopprettingskoden får eier-review som påkrevd sjekk. Med WP-E3SWEEP gjelder det også de fleste endringer i ekspertregisteret, evalueringslaben, radaren, leverandørkjedeportene, telefonien, sikkerhetsnivået, læringsgrunnlaget og utrullingsporten, og de fleste endringer i operatørskriptene (`/ops/nas/`), nettlesergatewayen, godkjenningssigneringen i mobil-appene og de navngitte vaktene og testhjelperne (`*.guard.test.ts` uansett mappe). Aktiveringen er valgfri og din beslutning (`ops/security/github-governance/README.md`); uten den gjelder kun E3/E2-klassifiseringen i koden.
- **Selvendring kan ikke forbedre chat eller legge til verktøy.** `apps/api/src/conversation.ts` og `modules/tool-gateway/src/integrations.ts` er hele filer med håndheving og derfor E3 (`integrations.ts` er frosset uten ny logikk). Det samme gjelder `live-transports.ts` og `connector-registry.ts` i tool-gateway (connector-implementasjonene). Endringer i samtalemotoren eller nye verktøy i disse filene må gjøres av deg eller i et eierdrevet løp. Det kan senere løses ved å skille håndhevingen ut i egne filer, slik at resten igjen kan selvendres.
- **Kallstedene er E2, ikke E3.** De E3-klassifiserte vaktfilene (oppstartsvaktene, `oidc-wiring`, `class-c-wiring`, `ev0-boot`, `security-*.ts` m.fl.) og kildevakt-testene for koblingen (`WPEV0_AUTHORITY_HARDENING.md` §1f og §1g) beskytter vaktene og at de er koblet inn, ikke hvert kallsted: `apps/api/src/main.ts`, `server.ts` og `worker-main.ts` er generell ledning og E2 (din godkjenning kreves, men motoren er ikke utestengt). Dette er en kjent begrensning (versjon 2).
- **`class-c-*`-familien må holde seg flat.** Mønsteret for klasse C-adaptere i tool-gateway dekker `modules/tool-gateway/src/class-c-<navn>.ts` med navn av `a-z`, `0-9` og `-`, ikke undermapper, understrek eller punktum i navnet. AUTH2b må derfor legge nye adaptere flatt i den mappen; gjør den ikke det, er filen E2 til en ny versjon utvider mønsteret. De navngitte mønstrene (alle de andre) dekker kun `.ts`.
- **Programindeksen (PGA) må oppdateres sammen med signerings-PR-en.** Kontraktfingeravtrykket til `ev.safety-constitution` (manifestet og `constitution.ts`) følger disse filene, og porten `program-index-report` krever null funn. Signeringen endrer manifestet (`issued_at`, `issued_by`, merknaden), så den som lager signerings-PR-en kjører `node --experimental-transform-types packages/contracts/scripts/program-index.ts fingerprint ev.safety-constitution --write --bump patch` (lead/PGA).

## 2. Vurder verdiene (UTKAST - du MÅ vurdere dem)

Alle verdier i `config/evolution/constitution.v1.json` -> `budget_caps` er **konservative startverdier, ikke beslutninger**. Kostnad er i øre pr. kalendermåned, eier-tid i minutter pr. uke. Ingen av dem kan heves av Jarvis; å heve en grense senere krever en ny versjon og ny signering. Det finnes også harde tak i koden som selv et signert manifest ikke kan overskride (Evolution totalt 1000 kr/mnd). Merk: 1000 kr/mnd og de øvrige harde takene er pakkens eget valg (D-497); ADR-001 §2.3 pkt 4 dekker kun 3000 kr/mnd for HELE Jarvis.

| Felt | Utkast | Hardt tak i koden | Hva det styrer |
|---|---|---|---|
| `max_evolution_cost_ore_per_month` | 10 000 øre = 100 kr | 100 000 øre = 1000 kr | TOTAL Evolution-kost pr. måned |
| `max_radar_cost_ore_per_month` | 2 000 = 20 kr | 100 000 | radar (endringslogger, API, sikkerhet) |
| `max_eval_cost_ore_per_month` | 3 000 = 30 kr | 100 000 | evalueringer (golden, regresjon, adversarielle) |
| `max_redteam_cost_ore_per_month` | 1 500 = 15 kr | 100 000 | red team |
| `max_shadow_cost_ore_per_month` | 1 500 = 15 kr | 100 000 | shadow/canary (doble modellkall) |
| `max_review_cost_ore_per_month` | 2 000 = 20 kr | 100 000 | uavhengig review (annen modell) |
| `owner_time_budget_minutes_per_week` | 240 = 4 t/uke | 600 | din tid: godkjenninger, merking, review, styring (se HF2 kap. 29 for forutsetningene) |
| `max_owner_minutes_per_autonomous_change` | 15 | 60 | din tid pr. autonom endring (summert over endringens levetid) |
| `max_auto_merges_per_day` | 5 | 20 | automatiske (E1) merger pr. UTC-døgn |
| `max_deploys_per_day` / `max_deploys_per_hour` | 3 / 1 | 10 / 3 | deploys pr. UTC-døgn og pr. hel UTC-time (time kan ikke overstige døgn) |
| `max_owner_proposals_per_day` | 10 | 50 | nye E2-forslag til deg pr. døgn |

Regler kjøretiden håndhever (feil gir avvist manifest): hvert felt er påkrevd; de fem kategoriene summerer til høyst totalen (`constitution_invalid`); intet felt over det harde taket (`constitution_weakened`). Er et tak nådd, skal Evolution stoppe og lage en eier-oppgave i stedet for å overskride (BudgetLock, fail-closed) - dette er bygget som bibliotek, men ikke koblet til noen konsument ennå (`DORMANT`).
Utkastverdiene er ikke målt mot et faktisk Evolution-forbruk (det finnes ikke ennå); vurder dem på nytt etter første måned med målt run-rate (PROJECT_STATUS-blokken, punkt 6).

Andre ting du kan se over (men normalt ikke endrer): `protected_paths` (hvilke stier Evolution aldri kan røre, E3), `e3_actions` (handlinger Evolution aldri kan utføre) og `e1_allowlist`. Fjerner du noe her som kjøretiden krever, avvises manifestet (`constitution_weakened`).

## 3. Fyll inn, kontroller og se hva du signerer

I `config/evolution/constitution.v1.json`:
- sett `issued_by` til en **nøytral rolle-ID** (f.eks. `platform-operator`), aldri et personnavn;
- **fjern** merknaden `notes` (UTKAST) eller skriv den om til din egen tekst uten ordet UTKAST;
- sett `issued_at` til tidspunktet du signerer (ISO-UTC, f.eks. `2026-12-01T09:00:00.000Z`); utkastdatoen står der ellers (kjøretiden bruker feltet ikke til noe, men det signeres);
- ikke endre `version` for første signering (den er allerede 2); øk den ved senere endringer;
- tallene i `budget_caps` kan du endre (punkt 2); `check` sier fra hvis de er over et hardt tak eller ikke henger sammen.

```
node ops/security/sign-constitution.mjs summary    # lesbar oversikt (kr, timer, harde tak, SHA-256 av manifestet, hvor mange sonder manifestet dekker) + blokkerende funn; exit 0 selv med funn
node ops/security/sign-constitution.mjs check      # exit 0 = klart; exit 1 = funn
```
`summary` er til å LESE og gir exit 0 også når det er blokkerende funn (bevisst); porten er `check` (og `sign`, som nekter ved funn).
`check` finner både UTKAST-markørene og ALT kjøretiden ville avvist: manglende beskyttelse av en sonde (fil eller katalog), manglende E3-handling, en E1-sti utenfor den hardkodede listen eller som er beskyttet, ugyldig regeltype eller `issued_at`, tak over hardt tak og koherensbrudd. `sign` nekter å signere så lenge det er funn, så du kan ikke signere et utkast (eller et manifest oppstarten ville avvise) ved en feil.

## 4. Signer
```
node ops/security/sign-constitution.mjs sign ~/jarvis-constitution.key
node ops/security/sign-constitution.mjs verify ~/jarvis-constitution.pub.pem
```
Legg disse TRE tingene i SAMME eier-PR: `config/evolution/constitution.v1.sig`, den OFFENTLIGE nøkkelen `config/evolution/constitution.pub.pem` OG det UTFYLTE manifestet `config/evolution/constitution.v1.json` (med `issued_by`, `issued_at`, uten UTKAST-merknaden og med de tallene du signerte). Signaturen dekker nøyaktig det manifestet (kanonisert): kommer manifestet ikke med i PR-en, eller redigeres det etter signeringen, gir oppstarten `constitution_signature_invalid`, og testene `ev0-boot` A5 og `sign-constitution` B4 blir røde (de sjekker at en innsjekket signatur stemmer med det innsjekkede manifestet og nøkkelen, og at `.sig` og `.pub.pem` kommer sammen). Kjør `verify` (over) som siste kontroll før du åpner PR-en. Disse stiene er E3 (Jarvis kan ikke endre dem).
PR-en skal være GRØNN: testene bygger utkastet selv (fixtur) og forutsetter ikke at manifestet er usignert, så en korrekt signerings-PR skal ikke trenge testendringer. Er CI rød, ikke merge: det betyr nesten alltid at PR-en mangler det utfylte manifestet, eller at manifestet er endret etter `sign`.
(Programindeksen `config/program/` har kontraktfingeravtrykk for konstitusjonskomponenten og kan melde `contract_fingerprint_mismatch` i rapport-modus etter at manifestet er endret; det feiler ikke bygget før indeksen settes til `enforce`, se WP-PGA.)

## 5. Fest nøkkelen utenfor repoet
```
node ops/security/sign-constitution.mjs fingerprint ~/jarvis-constitution.pub.pem
```
Verdien (64 hex) settes i NAS-`.env` som `JARVIS_CONSTITUTION_PUBKEY_SHA256`. I samme slengen: **`JARVIS_CONSTITUTION_MIN_VERSION=<versjonen du signerte>`** (f.eks. `2`; heltall >= 1). API-et leser begge ved oppstart (D-411) og logger `ev0_constitution_boot` (`verified` med versjon, eller `not_verified` med feilkode) - kun observasjon, ingenting blokkeres, og selvendring er fortsatt frosset. Uten festet nøkkel avviser kjøretiden konstitusjonen (`constitution_key_not_pinned`) - et manifest, en signatur og en nøkkel i repoet er ikke nok alene. Med terskelen satt gir et eldre, gyldig signert manifest `constitution_rollback`, og en ugyldig terskel gir `constitution_min_version_invalid` (aldri stille ignorert). Hev terskelen hver gang du signerer en ny versjon. Terskelen stopper bare nedgradering: sammenlign `digest` i loggen med `digest` fra `summary` (samme versjon kan re-signeres med annet innhold). Sjekk etter bygg: `docker compose ... logs api | grep ev0_`.

## 6. PROJECT_STATUS viser takene (generert visning)

Det signerte manifestet er kilden til takene; `docs/PROJECT_STATUS.md` er en GENERERT visning pluss faktisk forbruk (PC2). Etter signering og bytte av markørblokken:
```
node --experimental-transform-types ops/evolution/project-status-block.ts --pinned <fingeravtrykket> --write docs/PROJECT_STATUS.md
node --experimental-transform-types ops/evolution/project-status-block.ts --pinned <fingeravtrykket> --check docs/PROJECT_STATUS.md
```
(Bruk `--pinned <fingeravtrykket>` på BEGGE kommandoene: uten den tolkes konstitusjonen som UTKAST og `--check` gir en falsk `status_block_derived_line_stale:constitution`, exit 1, på en blokk som ble skrevet med fingeravtrykket.)
Blokken merkes UTKAST så lenge signaturen ikke kan verifiseres, og viser «ikke målt» (aldri 0) for alt som ikke er målt. Se `WPEV0_AUTHORITY_HARDENING.md`.

## Endre senere, nedgradering og nøkkelbytte
- Heve en grense, endre beskyttede stier m.m.: øk `version`, kjør `check`/`summary`, signer på nytt, eier-PR, og hev `JARVIS_CONSTITUTION_MIN_VERSION` i NAS-`.env`. Kjøretiden avviser et manifest med lavere versjon enn terskelen (`constitution_rollback`); terskelen er koblet i oppstartssjekken (fix-runde 1), men den virker først når du har satt den (tom = ingen terskel).
- Mistet/kompromittert nøkkel: se `EV0_BREAK_GLASS.md` punkt C.

## Feilkoder
`constitution_missing` · `_unsigned` · `_key_not_pinned` · `_key_mismatch` · `_signature_invalid` · `_invalid` (skjema eller koherens, f.eks. kategoriene summerer over totalen) · `_weakened` (signert, men fjerner en påkrevd beskyttelse eller overskrider et hardt tak) · `_rollback` (lavere versjon enn `JARVIS_CONSTITUTION_MIN_VERSION`) · `_min_version_invalid` (terskelen er ikke et heltall >= 1).

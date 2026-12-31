# WP-T1: forespørselsavtrykk, nøkkelkrav og ledger-avstemming i ToolGateway (JARVIS-102, 103, 105)

**Status (2026-11-26): BYGGET OG TESTET MOT EKTE (embedded) POSTGRES, EKTE LOKALE HTTP-SERVERE OG FAKES - IKKE KJØRT MOT NAS-en, IKKE DEPLOYET, INGENTING ER `VERIFIED`. Alt som kan slås av/på er `DORMANT` (flagg AV).**
Gren `claude/wp-t1-request-digest`. Migrasjoner: **153** (`153_tool_executions_request_digest.sql`) og **154** (`154_tool_executions_reconcile.sql`). `CORE_DEPENDENCY_DECISION_REQUIRED=false` (ingen ny leverandør; D-64 uberørt).
Grunnlag: Q-65 pkt 1 og Q-63 pkt 7 er besvart «ja» (D-496/D-497). Funn: JARVIS-102, JARVIS-103, JARVIS-105 i [FINDINGS_LEDGER.md](../remediation/FINDINGS_LEDGER.md) (denne grenen rører ikke de delte dokumentene; foreslått ny status står i leveranserapporten).
**Fiks-runde 1 (2026-12-01):** alle MEDIUM og LOW fra den doble reviewen (A: digest/gateway/nøkkelkrav, B: ledger/avstemming/ruter) er lukket; hva som er endret og hvor står i §12. Migrasjonene 153 og 154 er rettet i filen (de er tildelt T1 og ikke anvendt noe sted ennå; en allerede anvendt migrasjon ville feilet med `migration_checksum_mismatch`).

## 1. Oversikt

| Krav | Funn | Hva er bygget | Statusord | Standard |
|---|---|---|---|---|
| K1 | JARVIS-102 | `request_digest`: ÉN delt, testet modul `packages/contracts/src/request-digest.ts` med 14 publiserte testvektorer (§3) | `WIRED` (brukt av gatewayen når modus er `observe`/`enforce`) | modulen har ingen bivirkning |
| K2 | JARVIS-102 | Migrasjon 153: nullbar `tool_executions.request_digest` (format: 64 små hex-tegn). Eldre rader = `NULL` (aldri bakfylt) | `WIRED` (kolonnen finnes; fylles kun når modus ≠ `off`) | `NULL` |
| K3 | JARVIS-102 | `idempotency_key_reuse_mismatch`: samme nøkkel + ulik digest avvises og utføres aldri (§4) | `DORMANT` | `off` = main |
| K4 | JARVIS-102 | `ToolDefinition.idempotency: required / optional / none` + deterministisk liste med begrunnelse + vakttest (§5) | merking `WIRED`, håndhevelse `DORMANT` | `off` = main |
| K5 | JARVIS-103 | Avstemming/utløp av `reserved`/`unverified`, eierens kø og avgjørelse, migrasjon 154 (§6) | `DORMANT` | AV |
| K6 | JARVIS-105 | Infra-journal: ukjent klasse D-utfall = `high`; akseptert-men-uverifisert Docker-utfall = UKJENT (§7) | `WIRED` (ingen flagg: rettelsen gjelder alltid) | PÅ |

Ikke bygget (avgrenset av byggeordren): `real_transport`-bro i connector-SDK, endring av klasse D-godkjenningsprotokollen (utover at digesten kan gjenbrukes), endring av org-/tenant-modellen, ny leverandør.

## 2. Flagg og miljøvariabler

| Variabel | Prosess | Standard | Gyldige verdier | Virkning |
|---|---|---|---|---|
| `JARVIS_TOOL_REQUEST_DIGEST` | api, worker | tom = `off` | `off` / `observe` / `enforce` (store/små bokstaver og mellomrom ignoreres). En ukjent verdi STOPPER oppstarten av api og worker | §4. Leses per kall (gatewayen), og valideres ved oppstart |
| `JARVIS_TOOL_LEDGER_RECONCILE` | api, worker | tom = `off` | `off` / `on`. En ukjent verdi (typo) STOPPER oppstarten av api | slår på det daglige sveipet (§6, api). WP-SECFIX32: rutene `/tool-ledger/queue` og `/tool-ledger/resolve` er alltid montert, og api og worker binder alltid ferdigstillingen av en ledger-rad til kallets egen reservasjon (§6.2) |
| `JARVIS_TOOL_LEDGER_RESERVED_TTL_MINUTES` | api | 60 | heltall 15-10080 | alder før en `reserved`-rad regnes som ukjent utfall. Leses/valideres KUN med `on`; ugyldig verdi stopper oppstarten |
| `JARVIS_TOOL_LEDGER_UNVERIFIED_TTL_HOURS` | api | 24 | heltall 2-2160 | alder før en `unverified`-rad krever eierens avgjørelse. Samme valideringsregel |
| `JARVIS_TOOL_LEDGER_RECONCILE_HOUR` | api | 5 | 0-23 | klokkeslett for det daglige sveipet (`DailyScheduler`-jobben `tool-ledger-reconcile`) |

Variablene står i `.env.example` (kommentert, AV), `infra/local/service-env.mjs` og er generert inn i `infra/local/docker-compose.yml`. `JARVIS_TOOL_REQUEST_DIGEST` og `JARVIS_TOOL_LEDGER_RECONCILE` går til api og worker (begge kjører gatewayen; worker leser avstemmingsflagget
kun for å binde ferdigstillingen til reservasjonen, siden api-prosessens sveip kan flytte rader worker har reservert); TTL-ene og klokkeslettet går KUN til api (sveipet og rutene kjører der). Ingen hemmeligheter.

## 3. Digest-spesifikasjon (versjon 1)

### 3.1 Definisjon

```
body    = { v: 1, tool_id, action, parameters, tenant_id, person_id }
digest  = hex( SHA-256( UTF-8( canonical(body) ) ) )
```

`parameters` er forespørselens parametre UTEN toppnivåfeltet `idempotency_key` og UTEN felt en definisjon har utelatt (`ToolDefinition.digest_exclude_parameters`, kun toppnivå). `idempotency_key` er forespørselens identitet
(retry-korrelasjon), aldri nyttelast. Digesten dekker IKKE `memory_space`, økt, enhet, kanal eller tidspunkt (flyktige). Den dekker tenant og person: samme nøkkel brukt av en annen person i samme tenant er en annen forespørsel.

`canonical(x)`:

- objekter: nøklene sorteres på UTF-16-kodeenheter (ikke locale, ikke kodepunkt), ingen mellomrom; lister beholder rekkefølgen;
- tekst: `JSON.stringify` (kun nødvendig escaping; øvrige tegn står som UTF-8); tall: ECMAScript Number-til-tekst (`1e+21`, `1e-7`, `5e-324`, `-0` blir `0`);
- `null`, `true`, `false`, tom tekst, tom liste og `{}` er alle forskjellige fra fravær; en egenskap som er `undefined` utelates (som `JSON.stringify`).

**ÉN kanonisering.** Serialiseringen er den eksisterende `canonicalStringify` (`packages/contracts/src/canonical.ts`) - den samme som godkjenningenes `parameters_hash` (`hashApprovalParameters`), bekreftelseskortets fingeravtrykk og forretningsloggens
`request_hash`. Den er UENDRET (en endring ville brutt signerte godkjenninger og lagrede hasher). Den nye modulen legger kun til STRENG VALIDERING før serialisering og definisjonen av hva digesten dekker; på det strenge domenet er
`canonicalizeStrict(v) === canonicalStringify(v)` (låst av test over 1000 seedede verdier). `parametersDigest(p)` er eksponert og er lik `hashApprovalParameters(p)` for parametre uten `idempotency_key`. Det er altså én kanonisering og to hash-domener
(parametre alene for godkjenningen, hele forespørselen for ledgeren); en fremtidig Approval v2 (WP-MC7) binder DENNE digesten uten ny kanonisering (ikke bygget her).

### 3.2 Avvisning (fail-closed)

`RequestDigestError` (kode + sti, aldri verdien): `non_finite_number` (NaN, ±Infinity), `cycle`, `too_deep` (dybde over 64), `too_many_nodes` (over 200 000 besøkte noder i én beregning: en delt DAG, der samme delobjekt nås fra mange steder, kunne ellers gi en eksponensiell gjennomgang og heap-OOM; WP-HARD1 A-L5-rest), `undefined_in_array` (`undefined` eller hull i lister), `lone_surrogate` (ensomt surrogat i tekst, nøkkel eller identitetsfelt: kan ikke representeres i UTF-8, og dermed ikke hos en annen implementasjon),
`unsupported_type` (bigint, symbol, funksjon, og NØSTEDE ikke-rene verdier: Date, Map, Set, klasseinstanser, accessor-egenskaper og symbolnøkler), `not_plain_object` (selve `parameters` er ikke et rent objekt: liste, null, tekst, tall, Map, Date, klasseinstans; sti `$.parameters`) og `invalid_input` (`tool_id`, `action`, `tenant_id` eller `person_id` er ikke en ikke-tom tekst).
I praksis avviser Policy Gateways skjema (`ToolCallSchema`) NaN, `undefined` i lister og lignende FØR gatewayen (`invalid_tool_call`); digest-avvisningene gjelder det som slipper forbi (Infinity, ensomme surrogater, klasseinstanser, accessorer, dybde over 64).

### 3.3 Unicode og tall (bevisst valg, A-1)

INGEN Unicode-normalisering: NFC- og NFD-formen av samme tekst er ULIKE forespørsler (ulik digest, se `unicode_nfc`/`unicode_nfd`). Begrunnelse: (a) en digest som folder normaliseringsformer avhenger av hver plattforms Unicode-tabeller (en signerende enhet på en annen
versjon kan gi en annen digest for tegn tildelt senere), (b) det som utføres er bytene gatewayen sender - å binde en foldet form ville latt to forskjellige leverandørstrenger (filnavn, adresser) gjelde som «samme godkjenning». Samme valg som RFC 8785.
Konsekvens: en gjentakelse med de SAMME bytene gir alltid samme digest; en omkodet gjentakelse (annen normaliseringsform) avvises som ulik nyttelast. En avsender som vil være normaliseringsuavhengig normaliserer selve forespørselen før den sendes.

### 3.4 Testvektorer

Vektorene er publisert i `REQUEST_DIGEST_TEST_VECTORS` (`packages/contracts/src/request-digest.ts`). `canonical` er HÅNDSKREVET og `digest` er SHA-256 av den over `node:crypto` - ingen av dem er utledet av `requestDigest`; testen
(`packages/contracts/test/request-digest.test.ts`) sammenligner alle tre veier. En annen implementasjon (for eksempel enheten som signerer en Approval v2) skal gi NØYAKTIG disse. Felles inndata for alle unntatt `other_*`, `definition_excluded_field` og `other_tool_action`:
`tool_id=calendar`, `action=create_event`, `tenant_id=tenant-a`, `person_id=person-1`.

| Navn | Hva det viser | SHA-256 (hex) |
|---|---|---|
| `simple` | Sorterte nøkler, ingen mellomrom; UTF-8-tekst står som den er. | `c1e72ee8b353e2e2b3a2cb18b4378c3aa1cd3792c033ffc62431d716102d846e` |
| `empty_parameters` | Ingen parametre: `parameters` er `{}`. | `ea760d0d9c6c716826c311c016205c3e5fd9d7420d3404eb66b4ae7233d50e02` |
| `nested_scrambled_order` | Nøkler i vilkårlig rekkefølge, nøstede objekter og lister (listerekkefølgen bevares), null og boolske verdier. | `dc93af9fb21dd44fb3dc6558f8ade915b1baf062f5901998ba2c8df6d0202833` |
| `idempotency_key_excluded` | `idempotency_key` på toppnivå inngår ikke i digesten. | `983ab0f63f843ed28907fefd9374c04f07dd4ae43901876dae2db371951f5f85` |
| `null_bool_empty` | Tom tekst, tom liste, false og null er alle forskjellige fra fravær. | `e2d475e17c0cbb0da7ee9abddc9cd92b9a71ee12ac1b5594d21e63bdf7ab654b` |
| `other_tool_action` | Annet verktøy (`email`) og annen handling (`send`) gir annen digest. | `9b6525cf8ffb771d78b73b890fd7d9f512d67682d3cf8bc854e57e6c07998220` |
| `other_tenant` | Samme parametre som `simple`, annen tenant (`tenant-b`). | `907d5e6f6e9e6da0059c88ddbe9b563f403e27230acfdb0b337b6c590261f7f4` |
| `other_person` | Samme parametre som `simple`, annen person (`person-2`). | `de84cde5e0f3c9c036d6e2975cc0c119b3a4f27f7e84e7fa69606f80fc46a95c` |
| `unicode_nfc` | Bokstaven é som ETT kodepunkt (U+00E9, NFC). | `2348686296cc3f7816d4d5754ab5dbb7b10d4945a6cfcc434ffa770f8be3cb3e` |
| `unicode_nfd` | `e` + U+0301 (NFD): samme tekst som `unicode_nfc`, men ULIK digest (ingen normalisering). | `5977119e13cc0176b4fdfc738c92928c9cf859b79706ab9a199b508e5765f610` |
| `unicode_escaping` | Emoji (astralt kodepunkt), anførsel, backslash, tab, linjeskift, U+0001 (skrives som backslash + u0001) og U+2028 (skrives som det er). | `318134c4dd83c0e777557a8b1b9d66e332d5e2e7ea0fbd668bf371ffbd8aea63` |
| `key_sort_utf16` | Nøkler sorteres på UTF-16-kodeenheter: U+1F600 (kodeenhet 0xD83D) kommer FØR U+FF5E, selv om kodepunktet er større. | `3903e66b3ea3117250014af1c3a09d9ba21d6d8b61b3d500af4da1681e8e0ad7` |
| `numbers_ecmascript` | Tall som ECMAScript Number-til-tekst: 1e+21, 1e-7, 5e-324, -0 blir 0, heltall uten desimal. | `14abc31ec2284ecd5dab6ef6cb793b9e319fe26ca18590eeb791e8e0e4d8c8d4` |
| `definition_excluded_field` | Et per-definisjon-utelatt felt (`value`) inngår ikke (og heller ikke `idempotency_key`). Verktøy `owner_controls.set_connector_credential`. | `4ae33023ab08c879a4c664582d2b4ab26c7e15461f857c0aaede26f5e7c70291` |

Kanoniske strenger (UTF-8) for vektorene som kan skrives lesbart her; SHA-256 av nøyaktig denne teksten gir digesten i tabellen:

```
simple                    {"action":"create_event","parameters":{"start":"2026-11-26T10:00:00Z","title":"Møte"},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
empty_parameters          {"action":"create_event","parameters":{},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
nested_scrambled_order    {"action":"create_event","parameters":{"alpha":"first","mid":[{"p":2,"q":1},[]],"zeta":{"a":{"x":null,"y":false},"b":[3,2,1]}},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
idempotency_key_excluded  {"action":"create_event","parameters":{"title":"Møte"},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
null_bool_empty           {"action":"create_event","parameters":{"empty":"","flag":false,"list":[],"none":null},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
other_tool_action         {"action":"send","parameters":{"body":"Tekst","subject":"Hei","to":"recipient-1"},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"email","v":1}
other_tenant              {"action":"create_event","parameters":{"start":"2026-11-26T10:00:00Z","title":"Møte"},"person_id":"person-1","tenant_id":"tenant-b","tool_id":"calendar","v":1}
other_person              {"action":"create_event","parameters":{"start":"2026-11-26T10:00:00Z","title":"Møte"},"person_id":"person-2","tenant_id":"tenant-a","tool_id":"calendar","v":1}
unicode_nfc               {"action":"create_event","parameters":{"name":"café"},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
numbers_ecmascript        {"action":"create_event","parameters":{"big":123456789012345680000,"frac":1.5,"huge":1e+21,"int":42,"max":1.7976931348623157e+308,"min":5e-324,"neg":-5,"negzero":0,"small":0.000001,"tiny":1e-7,"zero":0},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"calendar","v":1}
definition_excluded_field {"action":"set_connector_credential","parameters":{"connector_id":"example","credential_ref":"EXAMPLE_REF"},"person_id":"person-1","tenant_id":"tenant-a","tool_id":"owner_controls","v":1}
```

`unicode_nfd`, `unicode_escaping` og `key_sort_utf16` er ikke gjengitt (kombinerende tegn, kontrolltegn og astrale tegn overlever ikke alle redigeringsverktøy); de står i modulen og er låst av testen.

## 4. Moduser og utrulling (K2/K3)

### 4.1 Hva hver modus gjør

Modus leses PER KALL fra `JARVIS_TOOL_REQUEST_DIGEST` (eller `ToolGatewayOptions.requestDigestMode`). Mismatch avgjøres i selve reserve-transaksjonen mot ledger-raden (atomisk mot samtidige kall), FØR noen statusgren, uavhengig av radens status
(`reserved`, `succeeded`, `failed`, `unverified`, og de nye statusene i §6): en avvist gjenbruk utfører aldri noe, kaller aldri en leverandør og rører ikke raden.
I `enforce` gjøres det i tillegg en tidlig, ikke-bindende lesing av raden FØR preflight og FØR godkjenningens engangsnonce brennes (fiks-1, A-L2): en avvist `idempotency_key_reuse_mismatch` koster da ikke en ny godkjenning, på lik linje med `idempotency_key_required` og `request_digest_invalid`.
Den atomiske avgjørelsen i reserve-transaksjonen er fortsatt den som gjelder mot samtidige kall (et kall som taper et kappløp kan ha brent noncen), og skriver samme revisjonsrad.

| Situasjon | `off` (standard) | `observe` | `enforce` |
|---|---|---|---|
| Digest beregnes og lagres på nye rader | nei (ingen ny kolonne i spørringene, ingen ekstra spørring: SQL er byte-lik main) | ja | ja |
| Nøkkel gjenbrukt, ULIK digest | som før (lagret resultat / replay) | som før + revisjonsrad `tool.idempotency_key_reuse_observed` («ville avvist») | AVVIST `idempotency_key_reuse_mismatch` + revisjonsrad `tool.idempotency_key_reuse_mismatch`; ingenting utføres |
| Nøkkel gjenbrukt, lagret rad uten digest (legacy), SAMME verktøy og handling | som før | som før + `tool.idempotency_legacy_row` | som før + `tool.idempotency_legacy_row` |
| Nøkkel gjenbrukt, lagret rad uten digest, ANNET verktøy eller handling | som før | `tool.idempotency_key_reuse_observed` | AVVIST (verktøy/handling er sikkert en annen forespørsel) |
| Handling merket `required` kalt uten nøkkel | som før | `tool.idempotency_key_missing_observed` | AVVIST `idempotency_key_required` |
| Parametre som ikke kan digestes (§3.2) | som før | `tool.request_digest_invalid_observed`; kjøres uten digest | AVVIST `request_digest_invalid:<kode>` |
| Nøkkel gatewayen ikke kan lagre som ny rad: tom, NUL, ensomt surrogat, over `IDEMPOTENCY_KEY_MAX_BYTES` (2500 UTF-8-byte; eierens avgjørelse har ingen lengdegrense, §6.3) (fiks-1, B-F4) | som før (ingen sjekk) | `tool.idempotency_key_invalid_observed` (fast kode, avtrykk av nøkkelen) | AVVIST `idempotency_key_invalid:<empty/nul/lone_surrogate/too_long>` FØR noe leses eller noncen brennes |
| Re-arm av en `failed`-rad (retry etter at leverandøren avviste, eller etter eierens `not_executed`) (fiks-1, A-L1) | som før (digesten røres ikke) | raden får den NYE forespørselens digest | raden får den nye digesten (en mismatch er allerede avvist over); en legacy-rad uten digest blir bundet |

Revisjonsradene bærer kun korte avtrykk (16 hex av SHA-256) av nøkkelen og digesten, lagret/innkommende verktøy og handling, lagret status og modus - aldri nøkkelen, parametrene eller verdier. Klasse D: et avvist duplikat sender ingen eier-varsling.
Nødbrytere (kill switch, selvgjenopprettings-handlinger) er unntatt nøkkelkravet uansett modus og definisjon.

### 4.2 Utrulling: `off` -> `observe` -> `enforce` (eierhandling på NAS)

Rekkefølgen er bindende: `enforce` skal aldri slås på før en `observe`-periode er lest.

1. **Deploy** (som øvrige oppdateringer, se [NAS_UPDATE_HF1_HF2.md](NAS_UPDATE_HF1_HF2.md)): `migrate`-tjenesten kjører 153 og 154 (additive; ingen data røres). Kontroller at begge er anvendt:
   `sudo docker compose --env-file .env -f infra/local/docker-compose.yml exec -T postgres sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-jarvis}" -tA -c "SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 12"'`
   skal blant annet liste `153_tool_executions_request_digest.sql` og `154_tool_executions_reconcile.sql`. Flaggene er fortsatt AV: atferden er uendret.
2. **Observe**: sett `JARVIS_TOOL_REQUEST_DIGEST=observe` i `.env` og start api OG worker på nytt. Ingenting avvises; nye ledger-rader får digest.
3. **Les revisjonen** etter en representativ periode (minst en uke med vanlig bruk, helst mer):
   ```sql
   SELECT type, tool_id, action, count(*) AS antall, max(at) AS sist
     FROM audit_events
    WHERE type IN ('tool.idempotency_key_reuse_observed', 'tool.idempotency_key_missing_observed', 'tool.request_digest_invalid_observed', 'tool.idempotency_key_invalid_observed', 'tool.idempotency_legacy_row')
      AND at > now() - interval '14 days'
    GROUP BY type, tool_id, action ORDER BY antall DESC;
   ```
   - `tool.idempotency_key_reuse_observed` skal være **0** før `enforce`: en verdi over 0 betyr at en ekte kaller gjenbruker en nøkkel til en annen forespørsel (feil i kaller, eller nøkkel som ikke er unik). Undersøk hver rad (`payload->>'stored_tool_id'`, `payload->>'stored_action'`, `payload->>'stored_status'`) FØR `enforce`.
   - `tool.idempotency_key_missing_observed`: hvert verktøy/handling her vil bli AVVIST i `enforce` (kalleren sender ingen nøkkel). Rett kalleren (send en nøkkel) eller la handlingen stå som `optional` (endre regelen bevisst, §5). Skal være 0 for handlingene eieren faktisk bruker.
   - `tool.request_digest_invalid_observed` skal være 0 (ellers sender en kaller parametre som ikke er ren JSON).
   - `tool.idempotency_key_invalid_observed` skal være 0 (ellers sender en kaller en nøkkel som ikke kan lagres: NUL, ensomt surrogat eller over 2500 byte; `reason` bærer den faste koden).
   - Observe -> enforce og re-arm (fiks-1): en `failed`-rad som ble re-armet mens modusen var `observe` får den nye forespørselens digest. En rad som ble re-armet mens modusen var `off` beholder derimot en eventuell gammel digest (`off` skriver aldri digesten):
     rekkefølgen off -> observe -> enforce gir derfor et smalt overgangsvindu der en slik rad kan bære en digest fra en tidligere utførelse (fail-closed: den sist utførte nyttelasten avvises da som ulik; en rad uten digest er `legacy`, se A-5).
   - `tool.idempotency_legacy_row` er forventet i starten (rader fra før 153) og forsvinner av seg selv etter hvert som nøklene fornyes; det er ikke en feil.
4. **Enforce**: sett `JARVIS_TOOL_REQUEST_DIGEST=enforce`, start api OG worker på nytt. Følg `tool.denied`-rader med `reason` `idempotency_key_reuse_mismatch` / `idempotency_key_required` / `request_digest_invalid:%` de første dagene.
5. **Hvis noe uventet avvises**: sett tilbake til `observe` (eller `off`) og start på nytt - ingen data- eller skjemaendring er nødvendig (§4.4).

### 4.3 Hemmelighetsbærende felt (A-4) - konsekvens å kjenne til

Digesten er et usaltet avtrykk og skal ikke kunne brukes til å gjette en hemmelighet med lav entropi. To handlinger utelater derfor feltet `value` fra digesten (`DIGEST_EXCLUDED_PARAMETERS` i `modules/tool-gateway/src/idempotency-requirements.ts`):
`owner_controls.set_connector_credential` og `vercel.upsert_env`. **Konsekvens:** å sende samme nøkkel med en ENDRET `value` gir IKKE `idempotency_key_reuse_mismatch` (resten av forespørselen er lik) - ledgeren svarer da med det lagrede resultatet, og den nye verdien settes ikke.
Bruk en ny nøkkel når verdien skal endres. En vakttest (`wpt1-idempotency-decisions`) sikrer at ingen registrert handling har et hemmelighetsliknende parameternavn uten å være utelatt (eller eksplisitt begrunnet).

**Replay-risiko for de to handlingene (fiks-1, A-L4):** `vercel.upsert_env` og `owner_controls.set_connector_credential` er BEVISST `optional` (ikke `required`): eierruten `/owner-controls/connector-credentials` sender ingen nøkkel (ingen ledger-rad), og et nøkkelkrav ville stoppet den i `enforce`.
Konsekvensen er at en FORSINKET replay (samme nøkkel brukt av en ekstern kaller, eller et nytt kall uten nøkkel) kan sette en eldre miljøvariabel/credential-referanse tilbake etter at en nyere er satt; for kallere som oppgir nøkkel dedupes replayet mot ledgeren (men verdien er utelatt fra digesten, se over).
Modellveien og eierens bekreftelsesvei sender alltid nøkkel (innholdsavledet / `confirmation:<id>`). Avgjøres det senere at eierruten skal sende nøkkel, flyttes de to til `required` (endre regelen bevisst, §5).
De tre handlingene som setter en tilstand uten denne begrensningen (`vercel.promote_deployment`, `vercel.rollback_deployment`, `finance_wallester.update_spend_policy`) er `required` (regel R6c, §5): alle kallere kan oppgi nøkkel.

### 4.4 Rollback og data

Tilbakerulling er å sette flagget til `off` og starte api og worker på nytt. Migrasjon 153 er additiv og nullbar: en eldre kodeversjon ignorerer kolonnen, og radene med digest skader ingenting (`off` leser og skriver den ikke).
Det finnes ingen down-migrasjon (migrasjoner er append-only); kolonnen kan stå. Kolonnen settes ved INSERT og kan etterpå KUN endres i et re-arm (`failed` -> `reserved`) og aldri til NULL: migrasjon 154 gir `jarvis_app` en kolonnevis UPDATE-rett og triggeren `tool_executions_guard` avviser enhver annen endring
(`tool_executions_request_digest_immutable`, også for administrator); `DELETE` er fortsatt ikke gitt app-rollen. Eldre kode (uten 154-logikken) skriver aldri digesten ved re-arm: radene beholder da den gamle verdien, uten skade.

## 5. Nøkkelkrav per handling (K4)

`ToolDefinition.idempotency` har tre verdier: `required` (kallet MÅ bære `idempotency_key`; håndheves i `enforce`, loggføres i `observe`), `optional` (nøkkel brukes når den oppgis) og `none` (ren lesing; klasse A har ingen ledger). UTELATT = som før WP-T1 (kun styrt klasse D krever nøkkel,
`class_d_idempotency_key_required`). Produksjonsregisteret får verdien ved komposisjonsroten (`firstWaveTools` -> `applyIdempotencyDecisions`, som returnerer KOPIER) fra den deterministiske regelen `decideIdempotency` (`modules/tool-gateway/src/idempotency-requirements.ts`, første treff gjelder).
En definisjon som selv har tatt stilling beholder sin verdi. `buildToolManifest` er uendret (manifestets `idempotency` er fortsatt utledet som før; vakten sikrer at alt manifestet krever også er `required` her).

Skrivehandlinger i produksjonsregisteret (261 av ca. 512 definisjoner; resten er lesinger = `none`; fixturen pinner i tillegg 2 klasse B-handlinger med effekt «read», se under), fordelt etter regel (festet i `apps/api/test/fixtures/wpt1-idempotency-decisions.json`):

| Regel | Nøkkelkrav | Antall | Begrunnelse |
|---|---|---|---|
| `R0_safety_switch` | `optional` | 10 | nødbryter/selvgjenoppretting: må virke også når alt annet er nede og kan aldri blokkeres av et nøkkelkrav |
| `R2_class_d` | `required` | 21 | klasse D: kjeden krever en ekte idempotensreferanse (`class_d_idempotency_key_required`) |
| `R3_money` | `required` | 6 | penger: en dobbel betaling/refusjon/generering kan ikke trekkes tilbake |
| `R4_outbound` | `required` | 13 | utsendelse: en dobbel melding, e-post, SMS eller varsel kan ikke trekkes tilbake |
| `R5_delete` | `required` | 3 | sletting: en gjentatt sletting kan ramme noe annet enn det som var ment, og beviset må være entydig |
| `R6_external_not_idempotent` | `required` | 24 | skriving/styring mot en ekstern leverandør som ikke er idempotent av natur: en retry gir et duplikat |
| `R6b_internal_not_idempotent` | `required` | 18 | Jarvis-eid skriving som definisjonen selv erklærer ikke-idempotent (`idempotent_external: false`): en retry gir en ny rad, teller eller notat (opprett/legg til/eskaler) (fiks-1, A-L3) |
| `R6c_state_flip` | `required` | 3 | ekstern handling som setter en tilstand der en forsinket replay kan flippe den tilbake: `vercel.promote_deployment`, `vercel.rollback_deployment`, `finance_wallester.update_spend_policy` (fiks-1, A-L4) |
| `R7a_external_idempotent` | `optional` | 51 | ekstern handling der leverandøren selv er idempotent: nøkkel brukes når den oppgis, kreves ikke |
| `R7b_internal_state` | `optional` | 112 | Jarvis-eid intern tilstand som definisjonen erklærer idempotent (samme kall gir samme tilstand): nøkkel brukes når den oppgis, kreves ikke |

`R1_read` (`none`) gjelder klasse A og handlinger med effekt «les». Totalt 88 handlinger er `required` og 173 `optional` blant skrivehandlingene. Den fulle listen (verktøy.handling, klasse, effekt, regel) står i fixturen; `required` er: R2: docker (start/stop/redeploy), drive (rettigheter, permanent sletting), `email.send`,
finance (betalingsintensjon, Stripe-refusjon, Vipps-capture/refusjon), gce (start/stop/reset), github (`delete_branch`, `merge_pr`), home-assistant (`alarm_set`, `lock_set`), `mcp_zapier.call_tool`, `microsoft_outlook.send_mail`; R3: `finance_wallester.submit_card` og de fem mediagenererings-handlingene;
R4: `discord`/`slack`/`telegram`/`telnyx`/`twilio`/`whatsapp.notify`, `support.reply`, GitHub-kommentar/workflow-handlinger, `make.run_scenario`, `n8n.activate_workflow`; R5: `business.delete_lead`, `business.delete_opportunity`, `drive.trash`; R6: opprett/oppdater mot kalender, drive, dropbox, onedrive, notion, jira, linear, hubspot, pipedrive, todoist, trello, spotify, google_sheets, `github.create_issue` og `finance_neonomics.create_consent`; R6b: `operations.escalate_task`, `*.create_*` (business, contract, finance, growth, operations, product, support), `contract.add_obligation`/`add_version`, `consent.record_decision`, `support.add_internal_note`, `tasks.delegate_background_task`;
R6c: `vercel.promote_deployment`, `vercel.rollback_deployment`, `finance_wallester.update_spend_policy`.

**Klassifisering etter faktisk virkning (fiks-1, A-L3/A-L4).** Før hadde 18 Jarvis-eide skrivehandlinger som SELV erklærte `idempotent_external: false` fått `optional` (R7b: «domenetjenesten har egen idempotens»), fordi regelen bare så på eksterne handlinger; `operations.escalate_task` er en ren `+1`, og en
retry av en `create_*` gir en ny rad. Nå gjelder definisjonens egen erklæring også for Jarvis-eid tilstand (R6b). De 18 kalles kun av modellveien (som alltid sender en innholdsavledet nøkkel) og av eierens bekreftelsesvei (`confirmation:<id>`), så `required` stopper ingen kjent kaller; kaller-vakten under feller en ny.
`resolve`-handlingene (`executive.resolve_situation`, `situations.resolve`, `growth.resolve_action_recommendation`) hadde effekt `read` fordi `resolve` står i lese-verbene; de er skriving (klasse B) og idempotente, så effekten er overstyrt til `write` (som `business.resolve_open_loop`) og de er `optional` (R7b).
De to Neonomics-handlingene som henter en SCA-autorisasjons-URL (`finance_neonomics.get_consent_authorization_url`/`get_payment_authorization_url`, klasse B) beholder effekt `read` og er `none` (en retry gir kun en ny CSRF-state i Jarvis og en ny lenke, ingen ekstern effekt å duplisere); fixturen pinner NÅ alle handlinger som ikke er klasse A
(ikke bare skriveeffekt), og en test fastholder at disse to er de eneste klasse B/C/D-handlingene med effekt `read`: en ny feilklassifisert handling feller testen.

**Vakt (K4):** en NY skrivehandling, en endret regel eller en endret definisjon endrer listen og feller `apps/api/test/wpt1-idempotency-decisions.test.ts` til fixturen er regenerert BEVISST
(`UPDATE_IDEMPOTENCY_FIXTURE=1 pnpm exec vitest run apps/api/test/wpt1-idempotency-decisions.test.ts`) og diffen er forklart i PR-en: hver endring er en beslutning om at en handling skal/ikke skal kreve nøkkel. Hver regel er i tillegg testet isolert med syntetiske definisjoner (`modules/tool-gateway/test/wpt1-idempotency-rules.test.ts`).

**Utrullingsmerknad:** `required` slår først inn i `enforce`. Kallere som aldri har sendt nøkkel (for eksempel enkelte transporter og bakgrunnsjobber) vil da bli avvist. Derfor er `observe`-trinnet i §4.2 obligatorisk, og punkt 3 skal gi en tom liste for `tool.idempotency_key_missing_observed` for det eieren bruker.

**Kaller-vakt (fiks-1, A-M1):** `apps/api/test/wpt1-fix1-required-callers.test.ts` skanner ALL produksjonskode med TypeScript-parseren etter hvert `.execute({ tool_id, action, ... })`-kall (og hjelperne `requireData`/`read`/`call`): et bokstavelig kall av en `required`-handling uten `idempotency_key` feller testen, og hvert dynamisk kall uten nøkkel
må stå i en gjennomgått liste med garanti (`read_only`, `caller_checked` eller `no_required_in_namespace`, som kontrolleres mot registeret). Før fiks-1 var `sendTelegram` (Telegram-kommandosvar og bakgrunnsjobb-varsler til eieren) den eneste kalleren av en `required`-handling uten nøkkel: i `enforce` falt alle slike svar bort uten feil hos kalleren.
Manuelle vertsskript (`scripts/`) skannes ikke (ikke produksjonskjøring); de kjører med en egen gateway og følger modusen i `.env`.

## 6. Ledger-avstemming og eierens avgjørelse (K5)

### 6.1 Problemet og tilstandsmaskinen

Før: en `unverified`-rad (utført men ikke bekreftet) og en `reserved`-rad som aldri ble ferdigstilt (krasj midt i kallet) sto for alltid; samme-nøkkel-retry var blokkert (riktig, fail-closed), men ingen jobb flyttet dem og ingen sa fra til eieren.
Med `JARVIS_TOOL_LEDGER_RECONCILE=on`:

| Fra | Til | Når | Betydning |
|---|---|---|---|
| `reserved` | `unknown_outcome` | eldre enn `RESERVED_TTL_MINUTES` (standard 60) | utfallet er UKJENT; aldri automatisk retry; blokkerer fortsatt samme nøkkel |
| `unverified` | `needs_resolution` | eldre enn `UNVERIFIED_TTL_HOURS` (standard 24) | utført men ikke bekreftet; venter på eierens avgjørelse; blokkerer fortsatt samme nøkkel |
| `unverified` / `reserved` (eldre enn 10 min) / `unknown_outcome` / `needs_resolution` | `succeeded` | eieren avgjør `executed` | lagret suksess: en retry med samme nøkkel gir det lagrede resultatet (`deduplicated`), uten ny utførelse |
| samme | `failed` | eieren avgjør `not_executed` | nøkkelen er FRIGITT: en retry med samme nøkkel utføres på nytt (eierens ansvar etter sjekken) |

`needs_resolution` svarer ved replay som `unverified` (den lagrede årsaken, aldri en ny mutasjon); `unknown_outcome` svarer `execution_in_flight_or_outcome_unknown`. `ToolGateway.reconcile()` lister også de nye statusene (men har ingen produksjonsforbruker; kun tester kaller den, så eieren ser radene i køen under, ikke der: fiks-1, B-I6). En eldre kodeversjon (uten 154) behandler dem som en rad under utførelse: blokkerer retry, aldri en ny mutasjon (men radene er usynlige i den gamle `reconcile()`, B-I8).

### 6.2 Utløpssveipet (`tool-ledger-reconcile`)

Daglig `DailyScheduler`-jobb (api-prosessen; `JARVIS_TOOL_LEDGER_RECONCILE_HOUR`, standard 05), registrert KUN med flagget på. Den flytter kun status og skriver ÉN revisjonsrad per rad (`tool.ledger_reconciled`, `person_id: system`, årsak `reserved_ttl_exceeded`/`unverified_ttl_exceeded`, kort avtrykk av nøkkelen, alder i minutter, og kjøringens `task_id`/`trace_id` fra `DailyScheduler` slik at raden kan knyttes til jobben og forsøket som skrev den, JARVIS-054).
**Aldri** en automatisk retry og **aldri** et leverandørkall. Idempotent (en ny kjøring finner ingenting), tenant-skopet (RLS; `withTenantTransaction` per tenant), `FOR UPDATE SKIP LOCKED` (to prosesser tar aldri samme rad), eldst først i batcher à 500 (opptil 20 batcher per status og tenant per kjøring = 10 000 rader; resten tas neste kjøring; «eldst først» er låst av en test, fiks-1 R30).
Sveipet tar de 200 første tenantene alfabetisk (`listAllTenantIds(pool, 200)`, samme delte mønster som de øvrige sveipene; en enkelt-eier-installasjon har én eller få tenants). Over 200 tenants forblir de siste usveipet (`DEFERRED`, §9).
En tenant som feiler velter ikke de andre; feilene samles og kastes etterpå (`failOnSweepFailures`, D-442): nytt forsøk etter 1/5/15 minutter, `last_error` i `scheduler_state`, og jobben vises i scheduler-helsen/morgenbriefen om den gir opp (en kritisk jobb, D-445). Logglinjen `tool_ledger_reconcile_done` har kun tall.
DATABASEGULV (trigger `tool_executions_guard`): en `reserved`-rad kan ikke merkes ukjent før den er 10 minutter gammel, en `unverified`-rad ikke før 1 time, uansett konfigurasjon (en feilkonfigurasjon eller TTL=0 kan aldri merke et kall som kan være under utførelse).
**Sen fullføring og ABA (fiks-1, B-F2/B-F3).** Et leverandørkall som varer lenger enn TTL (minst 15 min; verktøyenes tidsavbrudd er maks 5 min, så dette krever en prosess-/DB-stall) kan avstemmes mens det går. Gatewayen leser nå ALLTID antall rader ferdigstillingen traff (`UPDATE ... WHERE status = 'reserved'`):
0 rader betyr at reservasjonen ikke lenger er kallets (flyttet av sveipet, avgjort av eieren, eller re-armert til en NY reservasjon). Kalleren får da en ærlig status (`postcondition_unverified:ledger_finalize_failed` ved en vellykket leverandørhandling, `tool_failed:...` ved en feil: samme resultat som når ferdigstillingen feiler i databasen),
revisjonsraden `tool.ledger_finalize_lost` bærer leverandørens referanse (`external_id`), hva ledgeren ville fått (`final_status`) og radens nåværende status (`stored_status`), den ordinære revisjonsraden blir `tool.postcondition_unverified` (aldri `tool.executed` for et utfall ledgeren ikke kunne bokføre), og klasse D-eieren varsles `unverified` med referansen.
Raden blir stående som eieren/sveipet har den (`unknown_outcome` til eieren avgjør); `executed` etter en sen suksess kan nå avgjøres med referansen fra revisjonen.
Med avstemmingen PÅ (`JARVIS_TOOL_LEDGER_RECONCILE=on`, api og worker) er ferdigstillingen i tillegg BUNDET til kallets egen reservasjon: INSERT og re-arm gir tilbake reservasjonens `executed_at` (tekstform, mikrosekund-presisjon: en `Date` ville blitt rundet til millisekund), og ferdigstilling, frigivelse og før-tilstand-oppdatering krever `executed_at = <det tidsstempelet>`.
Et re-arm setter alltid en ny `executed_at`, så et GAMMELT kall (sveip -> eierens `not_executed` -> retry re-armerer) kan ikke lenger skrive resultatet sitt inn i den nye reservasjonen (to leverandørmutasjoner, én ledger-rad). Det gamle kallet får `tool.ledger_finalize_lost` med `stored_status: reserved`, og det nye kallet ferdigstiller sin egen rad.
Bindingen endrer SQL-en og er derfor KUN på med avstemmingen på: uten den kan ingen annen enn kallet selv flytte en `reserved`-rad (ingen sveip, ingen avgjørelsesrute), SQL-en er byte-lik main, og antallet leses bare. Slås avstemmingen på i api men ikke i worker (feil `.env`), er worker-kall uten binding (men får fortsatt den ærlige statusen ved tapt reservasjon).
Unntak: ferdigstillingen har to forsøk, og et tvetydig `COMMIT` (første forsøk ble forpliktet, svaret nådde aldri kalleren) gir 0 rader i det andre. Uten binding finner det andre forsøket raden ferdigstilt med kallets EGET utfall (samme status og samme ekstern id) og det regnes ikke som tap: resultatet er som på main (ingen `tool.ledger_finalize_lost`),
fordi ingen annen kan flytte raden uten avstemming. Med bindingen er sjekken streng (en identisk rad kan også være en annen reservasjons utfall): kalleren får den ærlige statusen og revisjonsraden har `stored_status` lik kallets egen status (da er ledger-raden riktig, og eieren trenger ikke gjøre noe).

### 6.3 Eierens kø og avgjørelse (rutene)

Begge er `POST` med JSON-kropp og `grant_token` (som øvrige kontrollruter); identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet (identitetsfelt og ukjente felt i kroppen avvises). Begge krever den suverene eieren (samme eier-port som kontrollsentrene; en annen person får `403 owner_required` og en `tool.denied`-revisjonsrad).
Uten flagget finnes ikke rutene (404, identisk med main). Ingen av dem er et modellverktøy; avgjørelsen er en registrering i Jarvis' egen ledger og kaller aldri en leverandør, transport eller `ToolGateway.execute()`. Det finnes foreløpig ingen kontrollsenter-/dashbord-flate for køen (`DEFERRED`, §9).

**`POST /tool-ledger/queue`** - kropp `{ "grant_token": "<eierens grant>", "limit": 50 }` (`limit` valgfri, heltall 1-200, standard 100). Svar `{ ok: true, data: { total, entries } }`, eldst først, kun for grantets tenant. Hver oppføring:
`idempotency_key`, `tool_id`, `action`, `capability_class` (`null` = verktøyet er ikke registrert i prosessen), `step_up_required`, `status` (`reserved` eldre enn 10 min, `unverified`, `unknown_outcome`, `needs_resolution`), `status_before_reconcile`, `reason` (fast kode, aldri leverandørtekst), `external_id` (leverandørens referanse, hvis kjent: det eieren slår opp hos leverandøren),
`executed_at`, `reconciled_at`, `age_minutes`, `recovery` (handlingens rollback-prosedyre: hva som skal sjekkes), `state_tag` (WP-LEDGERH1: 32 hex-tegn; digest over nøkkel, `status`, `executed_at` med full mikrosekundpresisjon og `postcondition_reason`; aldri innhold). Leseruten krever IKKE step-up.

**`POST /tool-ledger/resolve`** - kropp `{ "grant_token": "...", "idempotency_key": "<fra køen>", "state_tag": "<fra samme kørad>", "resolution": "executed" | "not_executed", "provider_checked": true, "note": "<valgfri merknad>" }`.
Svar `200 { ok: true, data: { idempotency_key, tool_id, action, from_status, to_status, resolution, capability_class } }`. Regler:

- `provider_checked: true` kreves ALLTID (eieren bekrefter at hen har sjekket hos leverandøren; `false`/manglende gir `400 provider_check_not_confirmed`).
- WP-LEDGERH1: `state_tag` er PÅKREVD (mangler den: `400 malformed_request` med `state_tag`; feil form: `invalid_state_tag`). Raden sammenlignes i samme `FOR UPDATE`-transaksjon som skrivingen: har den endret seg siden køen ble lest (re-armert, ny årsak, nytt tidspunkt, sveipet har flyttet den, eller merkelappen hører til en annen rad), svarer ruten `409 ledger_state_changed` (med `ledger_status`), INGENTING endres, og avslaget revideres som `tool.ledger_resolve_rejected` (`DENY`, kun kort avtrykk, nåværende status og ønsket avgjørelse; aldri innhold).
  Les køen på nytt, se over raden, og avgjør deretter. En avsluttet rad gir fortsatt `409 ledger_not_resolvable` (et gammelt forsøk revideres likevel). Rekkefølgen i avgjørelsen er: eier, inndata, raden finnes, avsluttet, merkelapp, minstealder, step-up.
- KLASSE-BEVISST: for klasse C/D og for et verktøy som ikke er registrert (fail-closed, som D) kreves i tillegg step-up (enhetssignert økt fra en eier-kanal: `403 step_up_required` med årsakskode); klasse A/B holder med eierporten.
- En `reserved`-rad yngre enn 10 minutter kan ikke avgjøres (`409 ledger_resolve_too_early`: kallet kan fortsatt pågå). Endelige rader (`succeeded`/`failed`) og allerede avgjorte rader gir `409 ledger_not_resolvable` (med `ledger_status`); to samtidige avgjørelser: nøyaktig én lykkes, den andre får `409`. Ukjent nøkkel (eller annen tenant): `404 ledger_entry_not_found`.
- Merknaden (maks 200 tegn etter rensing) NORMALISERES først (usynlige tegn - `Cf` og `Default_Ignorable`: nullbredde mellomrom/bindere, myk bindestrek, BOM, retningstegn, tag-tegn, utfyllingstegn - fjernes uten erstatning, kontrolltegn og linjeskift blir mellomrom, ensomme surrogater blir «?»), DERETTER kjører den sentrale hemmelighetsskanneren på akkurat den teksten som lagres,
  og lengden kuttes sist; til slutt skannes den ferdige teksten en gang til (fikspunkt). (Før fiks-1 ble tegnene fjernet ETTER skanningen: en token delt av et nullbredde-tegn ble lagret sammensatt i den append-only revisjonen, 31 av 80 kombinasjoner i reviewer B sin probe.) Merknaden lagres KUN i revisjonsraden `tool.ledger_resolved` (aldri i ledger-raden og aldri i svaret).
  Revisjonsraden bærer hvem (`person_id`), avgjørelsen, `provider_checked`, `step_up`, forrige årsak og kort avtrykk av nøkkelen.
- Nøkkelen er valgt av kalleren og har SAMME tegnregler som gatewayens innlesing (`idempotencyKeyProblem`, fiks-1 B-F4): ikke tom, uten NUL og uten ensomme surrogater; alt annet er lovlig (mellomrom, ikke-ASCII, kontrolltegn og linjeskift, mer enn 300 tegn), siden nøkkelen alltid er en bundet spørringsparameter og revisjonen kun bærer et kort avtrykk.
  Før kunne gatewayen lagre en nøkkel (eier-rutene tar opptil 4000 tegn, og `off` har ingen sjekk) som `resolve` avviste (over 300 tegn, eller med kontrolltegn): raden sto i køen, men kunne aldri avgjøres.
  LENGDEN er en grense kun for NYE rader: i `enforce` avviser gatewayen en nøkkel over 2500 UTF-8-byte (`idempotency_key_invalid:too_long`, §4.1), målt mot primærnøkkelindeksen (en B-tre-oppføring tåler ca. 2700 byte, og en lengre ukomprimerbar nøkkel ga en databasefeil ved INSERT) og over alt en reell kaller sender; i `observe` loggføres den; i `off` er det ingen sjekk (som main), og en komprimerbar nøkkel over grensen kan da være lagret.
  `resolve` er et eksakt oppslag av en rad som finnes og har derfor INGEN lengdegrense (en lagret rad skal alltid kunne avgjøres); en nøkkel som ikke finnes gir `404 ledger_entry_not_found`.
- Avgjørelsen setter `executed_at = now()` (lik `resolved_at`): `executed_at` er tidspunktet for radens SISTE utfallsskriving (som ved ferdigstilling, frigivelse og re-arm) og er klokken oppbevaringen regner fra (§6.4). Før ble en 200 dager gammel rad som eieren bekreftet `executed` ryddet av første retensjonssveip, og samme nøkkel kunne utføres på nytt.

- En dobbel `resolve` (samme nøkkel to ganger) gir `409 ledger_not_resolvable`, ikke et idempotent 200: les køen på nytt og se at raden er borte (B-I6). Revisjonsraden `tool.ledger_resolved` bærer person, tenant, økt og enhet fra grantet, men ikke forespørsels-id eller `task_id` (B-I7): sporet går via nøkkelavtrykket og tidspunktet.
- Køen gir `external_id` (leverandørtekst, kuttet til 200 tegn) uten tegnrensing: trygt som JSON, men ikke en fast kode. Rens den før en flate (kontrollsenter) bygges (B-I5, `DEFERRED`).

**Slik avgjør eieren:** sjekk hos leverandøren (bruk `external_id` og `recovery` fra køen). Er handlingen utført: `executed`. Er det sikkert at ingenting skjedde: `not_executed` (da kan samme nøkkel utføres på nytt; med `JARVIS_TOOL_REQUEST_DIGEST=enforce` avvises en retry med ANNEN nyttelast fortsatt som `idempotency_key_reuse_mismatch`, fordi digesten blir stående på raden; en retry med ny nyttelast krever derfor en ny nøkkel).
Er det uklart: avgjør IKKE - raden blir stående i køen og nøkkelen forblir blokkert (fail-closed).

Eksempel (fra en maskin som når api-en; `$API` er api-ets basisadresse, `$GRANT` eierens grant; ingenting her er kjørt mot NAS-en):

```
curl -sS -X POST "$API/tool-ledger/queue" -H 'content-type: application/json' \
  -d "{\"grant_token\":\"$GRANT\",\"limit\":50}"
curl -sS -X POST "$API/tool-ledger/resolve" -H 'content-type: application/json' \
  -d "{\"grant_token\":\"$GRANT\",\"idempotency_key\":\"<fra køen>\",\"state_tag\":\"<state_tag fra samme kørad>\",\"resolution\":\"not_executed\",\"provider_checked\":true,\"note\":\"sjekket hos leverandøren\"}"
```

### 6.4 Migrasjon 154

`ALTER TABLE tool_executions`: statussjekken utvides til `reserved`, `succeeded`, `failed`, `unverified`, `unknown_outcome`, `needs_resolution`; seks nullbare kolonner (`status_before_reconcile`, `reconciled_at`, `reconcile_basis`, `resolved_at`, `resolved_by`, `resolution`) med kolonnevise UPDATE-rettigheter til `jarvis_app`; delvis indeks `tool_executions_open_idx` over åpne statuser;
CHECK-er: avstemmingsfeltene hører sammen (alle tomme eller alle satt), det samme for avgjørelsen, `unknown_outcome` kommer alltid fra `reserved` og `needs_resolution` fra `unverified` (`IS NOT DISTINCT FROM`, fordi en CHECK som evaluerer til NULL ellers slipper gjennom), `executed` hører til `succeeded` og `not_executed` til `failed`.
Triggeren `tool_executions_guard` (BEFORE UPDATE) håndhever tilstandsmaskinen uavhengig av applikasjonen: gulvene i §6.2, riktig utgangsstatus, en fullstendig avgjørelse ved utgang fra de nye statusene, og at et re-arm (`failed` -> `reserved`, retry) NULLSTILLER avstemmings- og avgjørelsesfeltene. Alle ØVRIGE overganger er uendret.
Identitetskolonnene (tenant, nøkkel, verktøy, handling) er fortsatt ikke skrivbare for runtime-rollen. `request_digest` har (fiks-1, A-L1) en kolonnevis UPDATE-rett OG en trigger-regel: den kan kun endres i et re-arm (`failed` -> `reserved`) og aldri til NULL (`tool_executions_request_digest_immutable`, også for administrator).
Retensjonen (`prune_operational_data`, med RLS-policy som bare tillater `succeeded`/`failed`) sletter aldri de nye statusene; en avgjort rad blir `succeeded`/`failed` og ryddes som andre, men klokken er `executed_at`, som avgjørelsen setter til avgjørelsestidspunktet (fiks-1, B-F6): en nylig avgjort rad ryddes ikke før 30 dager (minst; standard 180) etter avgjørelsen.
Beviset for avgjørelsen står i `audit_events` (append-only).

### 6.5 Slå på og av

1. Sett `JARVIS_TOOL_LEDGER_RECONCILE=on` (valgfritt TTL-ene) i `.env`, start api OG worker på nytt (worker leser kun flagget, for å binde ferdigstillingen til reservasjonen, §6.2). En ugyldig verdi stopper api-oppstarten med en tydelig melding i `docker compose logs api`.
2. Første kjøring tar etterslepet (alle `reserved`/`unverified` eldre enn TTL). Kontroller: logglinjen `tool_ledger_reconcile_done` (tall), `SELECT * FROM scheduler_state WHERE job_name = 'tool-ledger-reconcile' ORDER BY run_date DESC LIMIT 3;`, og køen via `/tool-ledger/queue`.
3. Rollback: `JARVIS_TOOL_LEDGER_RECONCILE=off` + omstart av api OG worker stopper jobben. WP-SECFIX32: rutene og bindingen blir stående med flagget av, så eieren kan alltid avgjøre blokkerte rader (`unknown_outcome`/`needs_resolution`/`unverified` blokkerer fortsatt nøkkelen: fail-closed).

## 7. Infra-journal (K6, JARVIS-105)

- En UKJENT utfall av en KLASSE D-infra-handling åpner nå hendelsen med alvorlighet `high` (var `normal`): en kritisk handling som kan ha endret noe uten at vi vet hva, er ikke mindre alvorlig enn en som feilet (`infraExecutionSeverity`, `modules/incidents/src/producers/infra-execution.ts`). PARTIAL og UKJENT utfall av en lavere klasse forblir `normal`.
- Docker-journalen (`modules/incidents/src/infra-execution.ts`) mapper et utfall leverandøren AKSEPTERTE men gatewayen ikke kunne bekrefte (`postcondition_mismatch`, `postcondition_unverified:*`) til UKJENT i stedet for FAILED (`isAcceptedButUnverifiedReason`), og leser da før-/etter-tilstanden fra ledgeren slik at gjenoppretting får før-tilstanden.
  `isUnknownOutcomeReason` og alle `postcondition_reason`-strenger er uendret (andre forbrukere er festet til dem).
- Ingen flagg: rettelsen gjelder alltid. Tester: `modules/incidents/test/wpt1-infra-unknown-outcome.test.ts` (bruker de ekte Docker-definisjonene).

## 8. Designvalg og antakelser (forslag til beslutningslogg)

- **A-1** Ingen Unicode-normalisering i digesten (§3.3).
- **A-2** ÉN kanonisering (`canonicalStringify`, uendret), to hash-domener; digesten er versjonsmerket (`v: 1`), en senere endring er en NY versjon (aldri en stille endring av digestene som ligger i ledgeren).
- **A-3** Digesten dekker verktøy, handling, parametre (uten nøkkel og utelatte felt), tenant og person; ikke økt/enhet/kanal/space.
- **A-4** Hemmelighetsbærende felt utelates fra digesten for to handlinger (§4.3); konsekvensen er dokumentert og testet.
- **A-5** Mismatch avgjøres atomisk i reserve-transaksjonen og er uavhengig av radens status; en rad uten digest (legacy) kjører som før (loggført), men et annet verktøy/handling er alltid et sikkert avvik. Fiks-1: i `enforce` avgjøres den i tillegg TIDLIG (før preflight og før godkjenningens nonce brennes, A-L2), og et re-arm binder den nye digesten, så en legacy-rad er legacy kun til første re-arm (A-L1).
- **A-6** Standard `off` er byte-/atferdslikt main (differensialtest: SQL-spion viser ingen ny kolonne og ingen ekstra spørring).
- **A-7** Nøkkelkravet er en egenskap på definisjonen, satt sentralt ved komposisjonsroten fra en deterministisk liste (§5); manifestet er uendret.
- **A-8** `reserved` blir `unknown_outcome` og `unverified` blir `needs_resolution` etter TTL (standard 60 min / 24 t); DB-gulv 10 min / 1 t; aldri automatisk retry eller leverandørkall.
- **A-9** Eierens avgjørelse er en registrering i Jarvis' ledger etter en manuell sjekk; `not_executed` frigir nøkkelen og er eierens ansvar. Klasse C/D og ukjent verktøy krever step-up.
- **A-10** Triggeren legger bevisst IKKE til uforanderlighet for identitetskolonnene (eksisterende administratortester og reparasjoner endrer dem; runtime-rollen er allerede stengt ute av kolonnevise rettigheter). `request_digest` er unntaket (fiks-1): den kan kun endres ved re-arm og aldri til NULL, også for administrator (A-13).
- **A-11** K6 er alltid på (ingen flagg): det er en rettelse av feil klassifisering, ikke en ny funksjon.
- **A-12** (fiks-1, B-F2/B-F3) Ferdigstillingen leser ALLTID antall rader den traff (0 = tapt reservasjon: ærlig status og `tool.ledger_finalize_lost`). BINDINGEN til kallets egen reservasjon (`executed_at`-vakt i ferdigstilling, frigivelse og før-tilstand) er en SQL-endring og er derfor flaggstyrt med `JARVIS_TOOL_LEDGER_RECONCILE=on` (api og worker), slik at flagg AV forblir byte-lik main. Konsekvens: worker må ha flagget i miljøet (derfor er det i `service-env.mjs` for begge).
- **A-13** (fiks-1, A-L1) `request_digest` skrives ved INSERT og ved re-arm (`failed` -> `reserved`), aldri ellers og aldri til NULL (kolonnevis UPDATE-rett + trigger). Valgt fremfor «legacy-rad = mismatch» fordi sistnevnte ville avvist legitime replays av rader fra før 153.
- **A-14** (fiks-1, B-F6) `executed_at` er tidspunktet for radens SISTE utfallsskriving; eierens avgjørelse setter den til avgjørelsestidspunktet (= `resolved_at`), så retensjonsklokken (som alle andre lesere av `executed_at`) er konsistent uten å endre `prune_operational_data`.
- **A-15** (fiks-1, B-F4) ÉN nøkkelregel (`idempotencyKeyProblem`) for gateway og eierrute: samme tegnregler overalt (ikke tom, uten NUL og ensomme surrogater); lengden (høyst 2500 UTF-8-byte, målt mot B-tre-grensen ca. 2700 byte for primærnøkkelen) gjelder kun gatewayens innlesing av NYE rader i `enforce` (loggføres i `observe`, ingen sjekk i `off` = main).
  Eierens avgjørelse er et oppslag uten lengdegrense, så alt som ligger i ledgeren kan avgjøres (også en komprimerbar nøkkel over grensen lagret i `off`). Det er ingen tegngrense (300) eller kontrolltegnforbud lenger.
- **A-16** (fiks-1, A-L3/A-L4) Klassifisering etter virkning: en Jarvis-eid skriving som SELV erklærer `idempotent_external: false` er `required` (R6b), tre tilstandsflippende handlinger er `required` (R6c), og `resolve`-handlingene har effekt `write`. `upsert_env` og `set_connector_credential` forblir `optional` med dokumentert replay-risiko (§4.3).
- **A-17** (fiks-1, B-F5) Merknaden normaliseres (usynlige tegn, kontrolltegn, surrogater) FØR den sentrale hemmelighetsskanneren og kuttes sist; ingen egen skanner (gjenbruker `scanForSecrets`).

## 9. Kjente begrensninger, `PARTIAL` og `DEFERRED`

- Policy Gateway validerer først: NaN, `undefined` i lister og lignende gir `invalid_tool_call` før digest-koden; en SYKLISK parameterstruktur gir en `RangeError` i Policy Gateways skjemarekursjon før digest-koden (ikke endret her).
- `required` krever `observe`-trinn før `enforce` (§5); kallere uten nøkkel avvises i `enforce`.
- Hemmelighetsbærende felt er utelatt fra digesten for to handlinger (§4.3): endret verdi under samme nøkkel oppdages ikke.
- UKJENT utfall av en klasse C-handling får fortsatt alvorlighet `normal` (kun klasse D løftes). `PARTIAL` er uendret. Skyjournalen (`executeCloudMutation`) mapper fortsatt `postcondition_*` til PARTIAL (egen flyt, ikke endret).
- EV-19-vedlikeholdskatalogen er IKKE utvidet med ledger-jobben: katalogen er statisk og ville markert jobben som forfalt også med flagget AV (en endring av flagg-AV-atferden). Jobben har egen helse i `scheduler_state` og gir opp-varsel via scheduler-helsen. `DEFERRED`: betinget dekning.
- Ingen kontrollsenter-/dashbord-flate for køen (kun rutene). `DEFERRED`.
- Sveipet tar inntil 10 000 rader per status og tenant per kjøring; et større etterslep tas over flere døgn.
- Approval v2 (WP-MC7) som bruker `request_digest` er ikke bygget; `real_transport`-broen i connector-SDK er ikke bygget (WP-I2).
- Digesten er versjon 1 uten domenetagg: `request_digest` og `parameters_hash` (godkjenning) hasher kanonisk JSON med ulik innramming og kan ikke forveksles i dag (godkjenningen verifiserer verktøy og handling separat), men Approval v2 bør få en domenetagg. Raden har ingen digest-versjon: en v2 krever at gatewayen beregner begge versjonene ved sammenligning (A-I2).
- `policyFlags()` (helse-/statusvisningen) viser ikke digest-modusen, så eieren kan ikke MÅLE at `enforce` er aktiv annet enn via revisjonsradene i §4.2 (A-I3). Å legge til feltet endrer flagg-AV-utdata, så det er ikke gjort her. `DEFERRED`.
- Programindeksens (PGA) kontraktfil `core.tool-gateway.json` lister ikke 153/154 og kontraktfingeravtrykket er ikke oppdatert (PGA er ikke håndhevet ennå; A-I4). Vaktene `program-index-*` er grønne.
- Sveipet tar de 200 første tenantene alfabetisk (§6.2, B-I4). Køen gir `external_id` uten tegnrensing (§6.3, B-I5). En dobbel `resolve` gir 409 (B-I6). Ingen forespørsels-id eller `task_id` i `tool.ledger_resolved` (B-I7). Alle `DEFERRED` til en kontrollsenter-flate bygges.
- Digest-modulen har ingen node-teller (kun dybde 64): en DAG der samme barn deles mange ganger (ikke syklisk) gir tid eksponentielt i delingsdybden (reviewer A målte 2^18 noder = 730 ms). Det krever en kaller i samme prosess (JSON fra nettverket kan ikke dele noder), og et delt, ikke-syklisk barn er lovlig og låst av en test. `DEFERRED` (A-L5, utover kravet om accessor-elementer i lister, som er lukket).
- Observe -> enforce: se §4.2 om en `failed`-rad som ble re-armet mens modusen var `off` (A-I1).
- `reconcile()`-spørringen er endret uavhengig av flagg (den lister også de nye statusene); resultatet er identisk når ingen rad har dem (A-I5).
- Manuelle vertsskript (`scripts/`) kaller `telegram.notify`, `support.reply`, `business.create_contact` og `contract.set_status` uten nøkkel; i `enforce` avvises de (`DEFERRED`: rettes når skriptene brukes igjen; ikke skannet av kaller-vakten, §5).
- Step-up i eierens avgjørelse er så sterk som på main (B-I2): `channel` er klient-påstått ved `/session/authorize`, og hardheten ligger i `auth_strength=signed` (enhetsbevis); kanalbinding (WP-S1) endrer ikke T1. En delegat er en annen `person_id` og får `403` (eierporten).
- Triggeren og CHECK-ene i 154 er en tilstandsmaskin-vakt, ikke et bevis (B-I3): INSERT omgår triggeren (kun CHECK-ene gjelder, så app-rollen kan sette inn en ung `unknown_outcome`), `reconcile_basis`/`reconciled_at` kan skrives om etter innsetting, og `session_replication_role=replica` omgår triggeren (ikke CHECK-ene). Varig bevis er `audit_events` (append-only).

## 10. Tester og kommandoer

DB-tester kan ikke kjøre som root. Maks to arbeidere, alltid `timeout`:

```
su postgres -s /bin/bash -c 'export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH NODE_OPTIONS=--max-old-space-size=2048; cd <worktree> && timeout -k 5 900 pnpm exec vitest run --maxWorkers=2 \
  packages/contracts/test/request-digest.test.ts modules/core/test/wpt1-ledger-migrations.test.ts modules/core/test/wpt1-ledger-reconcile-migration.test.ts \
  modules/tool-gateway/test/wpt1-request-digest-db.test.ts modules/tool-gateway/test/wpt1-idempotency-rules.test.ts modules/tool-gateway/test/wpt1-ledger-reconcile-db.test.ts modules/tool-gateway/test/wpt1-runbook.test.ts \
  modules/incidents/test/wpt1-infra-unknown-outcome.test.ts apps/api/test/wpt1-idempotency-decisions.test.ts apps/api/test/wpt1-tool-ledger-routes.test.ts apps/api/test/wpt1-ledger-wiring.test.ts \
  modules/tool-gateway/test/wpt1-fix1-gateway-db.test.ts modules/tool-gateway/test/wpt1-fix1-resolve-db.test.ts modules/tool-gateway/test/wpt1-fix1-note.test.ts modules/tool-gateway/test/wpt1-fix1-text-chunks.test.ts \
  apps/api/test/wpt1-fix1-required-callers.test.ts'
```

Fiks-runde 1 la til de fem `wpt1-fix1-*`-filene i kommandoen over. `apps/api/test` OG `modules/tool-gateway/test` skal kjøres HELE etter en endring i `main.ts` eller `gateway.ts` (kildevakter leser disse filene).

| Test | Bevis |
|---|---|
| `packages/contracts/test/request-digest.test.ts` | vektorene (håndskrevet kanonisk + uavhengig SHA-256), stabilitet over nøkkelrekkefølge, Unicode, tall, avvisningstabellen, ekvivalens med `canonicalStringify`/`hashApprovalParameters` |
| `modules/core/test/wpt1-ledger-migrations.test.ts` | 153 på en eksisterende database: eldre rader `NULL`, formatkrav, kolonnerettigheter, RLS |
| `modules/core/test/wpt1-ledger-reconcile-migration.test.ts` | 154 på en eksisterende database, CHECK-ene, trigger-matrisen (gulv, utgangsstatus, avgjørelse, re-arm), rettigheter, RLS, retensjon |
| `modules/tool-gateway/test/wpt1-request-digest-db.test.ts` | moduser `off`/`observe`/`enforce` mot ekte `ToolGateway`, SQL-spion for `off` = main, samtidighet, legacy-rader, hemmelighetsutelatelse, nødbrytere |
| `modules/tool-gateway/test/wpt1-idempotency-rules.test.ts`, `apps/api/test/wpt1-idempotency-decisions.test.ts` | hver regel isolert; produksjonsregisteret festet i fixturen |
| `modules/tool-gateway/test/wpt1-ledger-reconcile-db.test.ts` | konfigurasjon, sveip (TTL-grense, idempotens, tenant-skille, batcher, samtidighet), replay av de nye statusene, kø, avgjørelse (eier, step-up per klasse, samtidighet, merknad) |
| `apps/api/test/wpt1-tool-ledger-routes.test.ts`, `wpt1-ledger-wiring.test.ts` | rutene over HTTP (dormant, grant/eier/step-up, validering, statuskoder) og kildevakt for innkoblingen |
| `modules/incidents/test/wpt1-infra-unknown-outcome.test.ts` | K6 |
| `modules/tool-gateway/test/wpt1-runbook.test.ts` | dette dokumentet: vektorer, regeltall, flagg, migrasjoner og revisjonstyper er i samsvar med koden |
| `modules/tool-gateway/test/wpt1-fix1-gateway-db.test.ts` | fiks-1 mot ekte `ToolGateway`: SQL-spion (bindingen er flaggstyrt, flagg AV = main-SQL), re-arm binder digesten (A-L1), mismatch avgjøres før noncen brennes (A-L2), sen ferdigstilling (B-F2), ABA mellom to kall (B-F3) |
| `modules/tool-gateway/test/wpt1-fix1-resolve-db.test.ts` | `resolve`: nøkkelregelen (B-F4) og retensjonsklokken som starter ved avgjørelsen (B-F6) |
| `modules/tool-gateway/test/wpt1-fix1-note.test.ts` | merknaden normaliseres FØR hemmelighetsskanneren (B-F5) |
| `modules/tool-gateway/test/wpt1-fix1-text-chunks.test.ts` | meldingsdeling uten kuttet surrogatpar (A-L6) |
| `apps/api/test/wpt1-fix1-required-callers.test.ts` | kaller-vakten (A-M1): skann av produksjonskoden etter kall av en `required`-handling uten nøkkel |

Rød-først: testene for K1, K2, K3, K5 og K6 er kjørt mot dagens (gamle) kode eller uten migrasjonen og feilet (tall i leveranserapporten). Mutanter: se leveranserapporten.

## 11. `NOT VERIFIED`, eierhandlinger og blokkeringer

**NOT VERIFIED (ingenting av dette er observert på NAS-en):** migrasjon 153/154 mot produksjonsdatabasen; `observe`-periodens utfall; `enforce` mot ekte kallere; sveipet mot ekte etterslep i `tool_executions`; rutene mot en ekte eier-økt (grant/step-up fra eierens enhet); `scheduler_state`-raden for `tool-ledger-reconcile`;
K6 mot ekte Docker-mutasjoner; (fiks-1) bindingen av ferdigstillingen mot samtidige kall i en ekte api- og worker-prosess med flagget på, og at worker faktisk får `JARVIS_TOOL_LEDGER_RECONCILE` fra `.env` (kun kontrollert i manifestet og compose-filen, ikke i et kjørende kontainer-miljø). Alle flagg er AV til eieren har kjørt trinnene i §4.2 og §6.5.

**Eierhandlinger (NAS), kort:** (1) deploy og kontroller at 153 og 154 er anvendt; (2) `JARVIS_TOOL_REQUEST_DIGEST=observe`, restart api og worker; (3) les revisjonen (§4.2 punkt 3) etter en uke; (4) `enforce` først når `tool.idempotency_key_reuse_observed` og `tool.idempotency_key_missing_observed` er forklart; (5) `JARVIS_TOOL_LEDGER_RECONCILE=on`, restart api OG worker (worker binder ferdigstillingen til reservasjonen, §6.2);
(6) les køen og avgjør radene etter en manuell sjekk hos leverandøren (klasse C/D krever signert enhetsøkt).

**`BLOCKED_EXTERNAL`:** ingen (ingen credential, konto, maskinvare eller juss trengs for å bygge dette). `HARD_EXTERNAL_BLOCKER`: ingen.

## 12. Fiks-runde 1 (2026-12-01): funn fra den doble reviewen

Review A (digest, gateway, nøkkelkrav) og review B (ledger, avstemming, ruter) fant 0 HIGH, 2 MEDIUM, 12 LOW og 14 INFO. Alle MEDIUM og LOW er lukket (eller eksplisitt `DEFERRED`, se under); `INFO` er dokumentert der det er billig. Hver rettelse har en test som feiler uten den (rød-først) og mutanter som er drept (tall i leveranserapporten).

| Funn | Alvor | Status | Rettelse (kode) | Låst av |
|---|---|---|---|---|
| A-M1 `sendTelegram` kalte en `required`-handling uten nøkkel (alle svar til eieren falt bort i `enforce`) | MEDIUM | lukket | `apps/api/src/main.ts`: nøkkel `tg-send-<uuid>` per del og logg av `!result.ok` (kun fast kode); meldingsdeling i `text-chunks.ts` | `wpt1-fix1-required-callers.test.ts` (AST-vakt over ALL produksjonskode, bokstavelige og dynamiske kall) |
| B-F1 klasse D-step-up i `resolve` var ikke testet | MEDIUM | lukket | ingen kodeendring (koden var riktig) | `wpt1-ledger-reconcile-db.test.ts` og `wpt1-tool-ledger-routes.test.ts`: klasse D gir 403 uten signert økt, 200 med |
| A-L1 en legacy-rad uten digest fikk aldri digest ved re-arm | LOW | lukket | 154: kolonnevis UPDATE-rett og trigger-regel (kun ved re-arm, aldri til NULL); `gateway.ts`: re-arm skriver digesten (§4.4) | `wpt1-fix1-gateway-db.test.ts`, `wpt1-ledger-reconcile-migration.test.ts` |
| A-L2 en avvist mismatch brente godkjenningens engangsnonce | LOW | lukket | `gateway.ts`: tidlig avgjørelse i `enforce` før preflight og nonce (§4.1) | `wpt1-fix1-gateway-db.test.ts` (nonce-teller) |
| A-L3 18 Jarvis-eide ikke-idempotente skrivinger var `optional`; 5 klasse B-handlinger falt utenfor fixturen | LOW | lukket | R6b, effekt `write` for `resolve`-handlingene, fixturen pinner alle ikke-A (§5) | `wpt1-idempotency-rules.test.ts`, `wpt1-idempotency-decisions.test.ts` |
| A-L4 tilstandsflippende handlinger var `optional` | LOW | lukket (3 av 5 `required`; `upsert_env` og `set_connector_credential` er bevisst `optional`, §4.3) | R6c | samme |
| A-L5 accessor-elementer i lister ble lest | LOW | lukket (node-teller `DEFERRED`, §9) | `packages/contracts/src/request-digest.ts` | `request-digest.test.ts` |
| A-L6 kuttet surrogatpar i meldingsdelingen | LOW | lukket | `text-chunks.ts` (brukt av `sendTelegram` og `daily-brief.ts`) | `wpt1-fix1-text-chunks.test.ts` |
| A-L7 testhull (K11, K13, W10, W14, I02) | LOW | lukket | kun tester | `request-digest.test.ts`, `wpt1-request-digest-db.test.ts`, `wpt1-ledger-wiring.test.ts` |
| B-F2 sen suksess ga `ok:true` mens ledgeren sto ukjent | LOW | lukket | `gateway.ts`: les antall rader, `tool.ledger_finalize_lost` og ærlig status (§6.2) | `wpt1-fix1-gateway-db.test.ts` |
| B-F3 ABA: et gammelt kalls ferdigstilling i en ny reservasjon | LOW | lukket (bindingen krever avstemmingsflagget i api og worker, §6.2) | `ledger-reservation.ts`, `gateway.ts` | `wpt1-fix1-gateway-db.test.ts` |
| B-F4 `resolve` avviste nøkler gatewayen kunne lagre | LOW | lukket | `idempotencyKeyProblem` (felles regel, §4.1/§6.3) | `wpt1-fix1-resolve-db.test.ts`, `wpt1-ledger-reconcile-db.test.ts`, rutetesten |
| B-F5 merknaden skannet før usynlige tegn ble fjernet | LOW | lukket | `sanitizeLedgerNote`: normaliser, skann, kutt (§6.3) | `wpt1-fix1-note.test.ts` |
| B-F6 en avgjort gammel rad ble ryddet av første retensjonssveip | LOW | lukket | `resolve` setter `executed_at = now()` (§6.3/§6.4) | `wpt1-fix1-resolve-db.test.ts` |
| Flagg AV = main | krav | bevist | (ingen kodeendring ved AV) | `wpt1-fix1-flag-off-differential.test.ts`: 23 scenarier mot et opptak av main |

Migrasjonene 153 og 154 er rettet i filen (de er tildelt T1 og ikke anvendt noe sted ennå). `DEFERRED` fra denne runden: node-teller i digest-modulen (A-L5, §9), `external_id`-rensing i køen og kontrollsenter-flate (B-I5/B-I6), `policyFlags()`-felt for digest-modus (A-I3), og manuelle vertsskript uten nøkkel (§9). Forslag til beslutningslogg står i §8 (A-12 til A-17); forslag til åpne spørsmål: skal `not_executed` kreve NY nøkkel i stedet for å frigi samme (i dag frigis den, §6.3), og skal eieren varsles når en rad går til `needs_resolution`.

## 13. T1b / WP-HARD1 (2026-12-01): lukket før `JARVIS_TOOL_REQUEST_DIGEST=enforce`, og det som er dokumentert i stedet for bygget
**Lukket (kode + test):** **DA-1** UTF-16-kutt: `clipUtf16Safe` (`modules/core/src/services/display-text.ts`) kutter aldri midt i et surrogatpar og brukes på alle steder der tekst blir en verktøyparameter som når digesten (`situations/service.ts` `sanitizeAndCap`, `follow-up-push.ts`, `main.ts` (finans-avstemming og `delegate_background_task`), `chat-jobs.ts`, `class-d-pipeline.ts`); tester `wphard1-clip-utf16`, `wphard1-utf16-cut`, `wphard1-utf16-sites` (inkl. kildevakt mot `parameters: { …slice(` på én linje). **DA-8/N3** `idempotencyKeyProblem` er total (`not_string` i stedet for `TypeError`). **N2** ledger-bindingens token er ISO-8601 UTC med mikrosekunder fra `to_char` (uavhengig av `DateStyle`/`TimeZone`; `wphard1-datestyle` mot ekte Postgres med `Postgres, MDY` + `Asia/Kolkata`; red-først mot `executed_at::text`). **A-L5-rest** node-teller: `REQUEST_DIGEST_MAX_NODES` (200 000 besøk pr beregning) og feilkoden `too_many_nodes` stopper en delt DAG (2^24 besøk ga heap-OOM før); kun in-process. **N4** kommentarer og testnavn sier nå 180 dager (standard) med 30 dager som DB-gulv. **GWERR** (AUTH2a DEFERRED punkt 2, INFO-2 i `WPAUTH2A_CLASS_C.md`): `ToolGateway.execute()` avvises ikke lenger når transporten kaster en ikke-Error (`modules/tool-gateway/src/thrown-text.ts`: `thrownMessage`/`errorText`/`settle`, alle catch-grener inkl. ledger-, revisjons-, OAuth- og avslagsgrenene; den faste koden `non_error_thrown`; tester `wphard1-gwerr`). **Sikkerhetsretningen (review A M1 / review B M3):** en kastet verdi UTEN lesbar melding på en IKKE-idempotent klasse C/D-mutasjon (`mayDuplicateOnRetry`) er et UKJENT utfall (`tool_failed:outcome_unknown:non_error_thrown`, ledger-raden `unverified`, retry med samme nøkkel BLOKKERT, mutasjonen sendt nøyaktig én gang; som på main, der catch-grenen selv kastet og raden sto `reserved`), og det samme gjelder en Error med lesbar melding der klassifisereren `isIndeterminateTransportError` selv kaster (fail-closed fallback `true`); en vanlig `Error` er uendret (`failed`, retry-bar). **NUL** (review B L4): NUL i `Error.message` fjernes i `thrownMessage` (Postgres avviser det; før ble revisjonsraden aldri skrevet og ledger-raden sto `reserved`). **SEC2b/N12** se `WPSEC2_SECRET_SCAN.md` §9.
**Kun dokumentert (ingen kode, bevisst):** **DA-6** fixturen og kaller-vakten pinner ikke definisjoner som først registreres via flagg i `additionalTools` (skykontroll, comms med alle flagg, growth-eksperimenter og -claim-skriving, personal, situasjonssignaler); de probede er `optional`, eller `required` med en kaller som allerede bærer nøkkel. Utvides når et slikt verktøy får `required`. **DA-7** 2 500-bytegrensen for nøkkelen er ikke tenant-bevisst (en inkompresserbar nøkkel kan passere 2 500 byte med en kort tenant-id og feile i databasen etter nonce med en lang); avledede nøkler med prefiks (`class-d-notify:` +15) kan også passere grensen. Praktisk irrelevant; ikke rettet. **DA-9** triggeren tillater overskriving av en ikke-NULL digest ved re-arm (`observe` re-binder; `enforce` stoppes av gatewayens dom). **DA-10** `sendTelegram` har alltid nøkkel (`tg-send-<uuid>` pr del), så hver Telegram-del gir en ledger-rad også med flagget AV (standard 180 dagers oppbevaring): en bevisst atferdsendring på kallestedet utenfor «flagg AV = main». **N6** mellomrom/tab/linjeskift i en avgjørelsesmerknad splitter tokens i fragmenter som lagres (kontrolltegn -> mellomrom): SEC2-skanneren fanger 8 av 13 tokenformer, 5 gjenstår (github, github_pat, bearer, named, password); all informasjon er gjenopprettelig av et menneske. **N8** lesere av `executed_at` (SLO `tools`, V1 `value-source`, selvmodellens feilrate siste time) ser en avgjort rad i AVGJØRELSENS vindu; en `not_executed`-avgjørelse teller som `failed`. **N9** `/tool-ledger/resolve` har kroppsgrense 64 KB (en nøkkel over ca. 60 KB gir 413); `resolve` er ikke bundet til inkarnasjonen (`executed_at`) eieren så (et forsinket duplikat kan snu en re-armert reservasjon eldre enn 10 min: praktisk umulig); `tool.ledger_*` er ikke i kontrollsenterets `outcome_unknown_7d` (K5-flate DEFERRED).
**Lukket i andre omgang av WP-HARD1 (kode + test):** **DA-2** kaller-vakten (`apps/api/test/wpt1-fix1-required-callers.test.ts`) skanner nå også `scripts/` (manuelle vertsskript), regner KUN en alltid-streng (tekstliteral, mal-streng, konkatenering med tekst, `??`/`||`/betinget med slike grener) som en nøkkel, og krever gjennomgang (`REVIEWED_KEY_EXPRESSIONS`, `REVIEWED_OPTIONAL_KEY_SPREADS` med garantiene `mutate_gated`/`result_surfaced`, `REVIEWED_NONLITERAL`) for identifikator-/egenskaps-/kall-nøkler, valgfri nøkkel-spread (`...(k ? { idempotency_key: k } : {})`) og `.execute(<variabel/kall/spread>)`; alias av `execute` (`const f = gw.execute`, `.bind/.call/.apply`, destrukturering, `gw["execute"]`, `Reflect.apply(gw.execute, …)`) er forbudt uten unntak. `ToolGateway.execute` har ÉN parameter (festet i testen): kall med to argumenter er `ToolExecutor.execute(call, ctx)`/`CommsFunnel.execute(ctx, …)`. 30+ positive kontroller (A sine E0-E5 m.fl.) og kontroller av selve gjennomgangslistene; 34 mutanter mot vakten, alle drept. Vertsskript: nøkler til de fem kallene A fant (`ua3-business-live` create_contact, `ua3-native-support-live` support.reply, `live-verify` ×2, `w1-…` telegram.notify) og unike per-kall-nøkler i åtte wrappere (finans ×6 og drive; `googleads` er gjennomgått: ingen `required`-handling). **DA-3 + B-N1** testhullene er lukket i `modules/tool-gateway/test/wphard1-ledger-holes.test.ts` (ekte Postgres + ekte gateway; 15 tester): reviewer Bs ABA-prober (G17: to og tre generasjoner, `observe`/`enforce` × binding PÅ), helse `degraded`/`healthy` (G23/G25), `policy_decision_id` i den tidlige mismatch-revisjonen (G07), frigivelse og før-tilstand etter re-armens revalidering bundet til tokenet og `executed_at = now()` (G26/G27/X01; SQL-spion), kolonne-UPDATE på `request_digest` kun til `jarvis_app` (J06) og `not_string` i `enforce`/`observe`/`off`; S04 (kun fast kode i `sendTelegram`-loggen) er festet i kaller-vakten. 13 av reviewernes mutanter + 4 egne: alle drept. **Funn under arbeidet (rettet):** `shortFingerprint` kastet for en ikke-streng nøkkel, så observasjonsraden `tool.idempotency_key_invalid_observed` (nettopp for `not_string`) ble aldri skrevet i `observe`; den er nå total (en ikke-streng hashes aldri, kun typen). **Flerlinjede kutt:** `apps/api/test/wphard1-utf16-sites.test.ts` (3) skanner med AST alle `.execute({ parameters })`-kall (src + scripts) etter `.slice`/`.substring`/`.substr` i parameter-uttrykket, over linjeskift og via en lokal variabel (ett hopp); hele treet har kun ett gjennomgått treff (ASCII-prefiks-kutt i sentry-produsenten); 13 mutanter drept.

**Lukket i fiks-runde etter reviewene (A+B, lead, 2026-12-02; kode + test):** **Klasse C ABA** (review A L2 / review B M1; pre-eksisterende på main): `releaseLedgerReservation`/`updateLedgerBeforeState` i klasse C-banen (`rearm_…`, før-tilstand, `recheck_…`, `class_c_preflight_missing`) sender nå `reservation.at` slik klasse D alltid gjorde, så en tapt generasjon ikke kan frigi/overskrive en nyere reservasjon med binding PÅ; permanent atferdstest `wphard1-class-c-aba` (ekte Postgres + klasse C-pipeline `enforce`: A stanset, B re-armert og i flukt, A våkner, et tredje kall C: 1 mutasjon, ikke 2; reviewer Bs probe P-ABA-C) og kildevakt `wphard1-class-c-token-binding`. **DA-1 restesteder** (review A L1): `finance/src/reconciliation.ts` (`renderAlert`) og `self-modification/src/service.ts` (`last_error`) bruker `clipUtf16Safe` i stedet for rå `.slice`; pinnet i `wphard1-utf16-sites`. **SEC2b** (review B M2/L1/L2/L8): testsuiten låser nå hver delregel (anførselstegn, `=`/`==`-utfylling, STOR-/blandet-case hex, sifre i navn, forbindelsene `is`/`er`/`=>`, alle 16 nøkkelord, alle fem suffikser, `/` og `+` i navn, tre `=` og avsluttende lookahead); langnavn-klassen tar med `+/`; skip-regelen for sjekksum-navn er forankret på navnets slutt (`cache-key-encryption-signing-key: <hex>` redigeres); 54 mutanter mot regelen og skip-hjelperen (pluss 13 mot tilleggene fra delta-reviewen): alle drept unntatt to ekvivalente (hex-alternativet er en delmengde av base64-alternativet; `startsWithMarker` er død kode fordi verdiklassen ikke har `[`). **Sinker** (review B L5/L6): K7f-vakten ser nå `thrownMessage(…).slice(`; `tool_ledger_reconcile_failed` og `SweepFailure.error` fra ledger-sveipet får den skannede, kuttede teksten (test `wphard1-ledger-reconcile-sink`: token som krysser 120-tegnsgrensen). **Kaller-vakten** (review A L3): en mal-streng uten litteral tekst (`${x}`), `'' + x`/`x + ''` og `x ?? `${y}`` regnes ikke lenger som garantert nøkkel; `.execute(req, undefined|null|void 0)` flagges som ugjennomgått kall; `execute` er festet til NØYAKTIG én vanlig parameter via AST (ikke bare `Function.length`); positive kontroller og 4 mutanter drept. **Testhull i GWERR** (review A L4): én test per gjenværende catch-gren og fallback (`releaseLedgerReservation`, `auditObservation`, `deny`, OAuth-persist, `isPolicyDenied` → `false`, `isIndeterminateTransportError` → `true`, den bokstavelige koden), alle mutantene drept. Fixtur-id-ene er generiske (`person-owner`).

**Fortsatt PARTIAL / DEFERRED (ærlig rest):** (a) en `expr`-nøkkel er gjennomgått for hånd mot deklarasjonen (skanneren kjører ikke typesjekkeren): en nøkkel som kan bli `undefined` i en gjennomgått identifikator fanges ikke av vakten; et type-basert bevis er en mulig oppfølging. (b) AST-vakten mot rå kutt ser ikke en tekst som kuttes i en ANNEN funksjon og sendes inn som argument (`notify(text.slice(0, 900))`) eller et `parameters`-uttrykk som er et funksjonskall; de kjente stedene er pinnet av linjevaktene. (c) Programindeksens fingeravtrykk er foreldet for ti komponenter allerede på main (`core.contracts`, `core.db-foundation`, `core.identity`, `core.ledgers`, `core.tool-gateway`, `ev.*` ×3, `ua.business`, `ua.growth`; report-modus, feller ikke bygget) og migrasjonene 149/153/154 er ikke kvittert i `state_store.migrations`: dette er ikke en HARD1-endring og rettes samlet i en egen vedlikeholds-PR etter bølgen (`fingerprint --write --bump minor`), ikke per pakke (flettekonflikter). `enforce` kan nå slås på uten at vertsskript eller kjente kallere feiler på manglende nøkkel; valget er fortsatt eierens (OWNER_ACTIONS). (d) **GWERR-rest:** (i) `describeSweepError` (`packages/contracts/src/sweep-failures.ts`) kutter fortsatt RÅTT (`slice(0, 120)`) FØR skann for de øvrige `failures.record(…)`-stedene (25 kall i 12 filer under `modules/*/src`; kun ledger-sveipet er rettet): et token som krysser 120 tegn kan etterlate et fragment (ca. 15 tegn) i `SweepFailure.error` og videre i `scheduler_state.last_error` (pre-eksisterende, LOW; egen oppfølging krever at `packages/contracts` får en skanner uten å importere `@jarvis/core`, eller at hvert kallested sender `errorText`); (ii) transportnivå-kuttene i `modules/tool-gateway/src/*-transport.ts` er fortsatt DEFERRED (K7f `ALLOWED`); (iii) K7f ser `thrownMessage(…).slice(` direkte, men ikke en lokal variabel tilordnet fra den (`const m = thrownMessage(err); m.slice(…)`): kun atferdstestene fanger den formen; (iv) gjenværende `err instanceof Error ? err.message : String(err)` utenfor gatewayen (`scheduler.ts`, `live-transports.ts`, `follow-up-push.ts` `safeDetail`, `finance/src/reconciliation.ts` `errorCode`): `String(Object.create(null))` kaster inne i catch; utilgjengelig via gatewayen etter GWERR, men ikke gjort totalt her; (v) en kastet ikke-Error på en ikke-idempotent klasse C/D-mutasjon gir nå `unverified`: eieren løser raden via `/tool-ledger/resolve` (trygg retning; tidligere sto raden `reserved` med samme løsningsvei); (vi) `modules/tool-gateway/scripts/live-verify.ts` ligger utenfor `tsconfig` (`include: src, test`) og typesjekkes aldri. (e) **Klasse C-tokenet er et tidsstempel, ikke en generasjonsteller** (review A I2): ABA-vernet forutsetter at to generasjoner aldri får samme mikrosekund (sveip → avgjørelse → re-arm er minutter fra hverandre, DB-gulv 10 min); praktisk umulig, men ikke bevist uten klokkestyring. (f) **Node-telleren begrenser BESØK, ikke bytes** (review A I1): 150 000 referanser til én 10 KB-streng gir 7,8 s CPU og +1,5 GB RSS og `RangeError` (kode `internal`); kun in-process, uendret fra main; `canonicalStringify` (godkjenningenes `parameters_hash`) har fortsatt ingen DAG-/dybdevern. (h) **Rester fra delta-reviewen (alle LOW, MERGE-verdikt):** K7f-mønsteret for `thrownMessage(…)` fanger direkte kutt og ett parentesnivå, men ikke `.trim().slice(`, `String(…).slice(`, `?.slice(`, to parentesnivåer eller en lokal variabel (ingen produksjonsforekomst i dag; atferdstestene fanger de kjente stedene); kaller-vakten flagger kun `undefined`/`null`/`void 0` som tomt andreargument (`Reflect.get(gw, "execute")`, `gw["exec" + "ute"]` og ikke-tomme dummy-argumenter ses ikke; krever en `any`-mottaker eller bevisst omgåelse); klasse C-atferdstesten dekker `recheck_…` (1 av 4 klasse C-frigivelser/oppdateringer), mens `rearm_…`, før-tilstand og `class_c_preflight_missing` bare er dekket av kildevakten `wphard1-class-c-token-binding` (rearm-grenene krever et løp mellom replay-peek og flipp til `failed`); de timingbaserte skaleringstestene er lastfølsomme (`wphard1-sec2b-long-names` (3) bruker nå re-måling, `wpsec2-fix2-scaling` flagger også uendret main under last); `LONG_NAME_TAIL` er venstre-uforankret (`…_cache_keyer <hex>` hoppes over; kontrivert); emoji som krysser 120 tegn i `SweepFailure.error` kan gi ensomt surrogat (rå kutt i `clipRedacted`, ikke et verktøyparametersted). (g) **SEC2b-rest og kjente lekkformer:** se `WPSEC2_SECRET_SCAN.md` §9 (nøkkelord bak 128 eller flere tegn, JSON-nøkler lengre enn 80 tegn og korte JSON-nøkler `hmac|salt|pepper|signature|seed|keys|secrets` lekker; arvede former fra main).

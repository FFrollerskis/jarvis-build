# WP-JX4a: inventar, importgate og rapportmal for CRM-mappen (HF5 JX-4 del a)

**Status: `BUILT_UNWIRED`, `PARTIAL`, `NOT VERIFIED`.** Tre verktøy som kjøres for hånd, og ingenting mer: ingen kjøretidskode, ingen rute, ingen verktøydefinisjon i ToolGateway, ingen miljøvariabel, ingen flagg, ingen migrasjon, ingen ny avhengighet og ingen leverandør (`CORE_DEPENDENCY_DECISION_REQUIRED=false`). Den virkelige CRM-mappen er ikke levert, så inventaret og rapporten over den finnes ikke (`BLOCKED_EXTERNAL`). Ingenting er `VERIFIED`: alt under er kun testet hermetisk, på syntetiske mapper.
Statusord: `WIRED` / `DORMANT` / `BUILT_UNWIRED` / `PARTIAL` / `DEFERRED` / `BLOCKED_EXTERNAL` / `NOT_BUILT`. Alt som kan avgjøres av et menneske (hva som er gjenbrukbart, omskrives eller avvises, lisens og eiergodkjenning) står som `undecided` til eieren har fylt det ut: verktøyene avgjør ingenting.

## 1. Hva som er bygget

| Krav | Status | Kode | Test |
|---|---|---|---|
| JX4-02 inventar (moduler, språk- og rammeverkstegn, manifester, lisenser, tabell- og API-kandidater, migrasjoner, hemmelighetsfunn) | `BUILT_UNWIRED`, `PARTIAL` (arbeidsflyter og objektbetydning er ikke tolket) | `ops/crm/crm-inventory.mjs`, `ops/crm/crm-common.mjs` | `ops/crm/test/crm-classify.test.mjs`, `crm-inventory.test.mjs`, `crm-validate.test.mjs` |
| JX4-08 importgate (PASS, WARN, FAIL med lukkede årsakskoder) | `BUILT_UNWIRED`, `PARTIAL` (ikke koblet inn som forutsetning for en import: importen finnes ikke ennå) | `ops/crm/crm-import-gate.mjs` | `ops/crm/test/crm-import-gate.test.mjs` |
| JX4-04 rapportmal (norsk Markdown fra inventaret og en håndutfylt `mapping.json`) | `BUILT_UNWIRED`, `PARTIAL` (selve rapporten over mappen venter på mappen) | `ops/crm/crm-report.mjs` | `ops/crm/test/crm-report.test.mjs` |
| Hele kjeden og motstanderprøver | | | `ops/crm/test/crm-e2e.test.mjs`, `ops/crm/test/crm-adversarial.test.mjs` |
| JX4-01 kun lesetilgang for CRM-mappen | `EXTERNAL` (eieren leverer mappen; verktøyene leser kun) | | |
| Typefiler (kontraktfilene i programindeksen) | `BUILT_UNWIRED` | `ops/crm/*.d.mts` | `crm-e2e.test.mjs` (eksporter = typedeklarasjoner), `tsc` på filene |

Komponenten er `jx.crm-calls` (`kind: tool`, `runtime_state: built_unwired`). Hendelsene `CRMOutcome` og `CallCompleted` og arbeidspakkene JX-4b og JX-5 står fortsatt som planlagt.

## 2. Overlevering av CRM-mappen (eierens steg, FØR verktøyene kjøres)

1. Mappen ligger UTENFOR repoet (aldri under en git-arbeidskopi) og er kun lesbar for den som kjører verktøyene. Verktøyene nekter en kilde inne i, over eller lik repoet.
2. Lisens ryddes først: eieren vet hva som er egenutviklet og hva som er tredjeparts. Verktøyene tolker ikke lisenser: alt som ikke er en kjent lisens-id (liste i `crm-inventory.mjs`) er ukjent og gir `WARN`.
3. Hemmeligheter ryddes først: `.env`, nøkkelfiler, tokens og passord skal være fjernet eller roterte. Verktøyene finner kandidater (felles skanner, kun mønstre) og stopper importen (`FAIL`), men en skanner finner aldri alt.
4. Byggutdata (`dist`, `build`, `target`, `*.pyc` ...) og avhengighetsbuffer (`node_modules`, `vendor`, `venv` ...) fjernes eller utelates, ellers `FAIL`.
5. Utdata skrives til en mappe utenfor kilden og utenfor repoet. Utdata inneholder eierens forretningsinformasjon (stier, tabellnavn, modulnavn) og skal ALDRI committes, limes inn i en issue eller deles. Verktøyene nekter utdata i kilden, i repoet og i et git-arbeidstre.

## 3. Kommandoer (nøyaktig rekkefølge)

Node 22.18 eller nyere (på eldre 22.x: legg `--experimental-strip-types` foran skriptet). Verktøyene leser ingen miljøvariabler og har ingen standardkatalog: `--source` og `--out` oppgis alltid.

```
node ops/crm/crm-inventory.mjs --source <CRM-MAPPE> --out <UTMAPPE> [--max-depth N] [--max-files N] [--max-file-bytes N] [--max-total-bytes N]
node ops/crm/crm-import-gate.mjs --inventory <UTMAPPE>/inventory.json --out <UTMAPPE> [--source <CRM-MAPPE>] [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]
node ops/crm/crm-report.mjs --inventory <UTMAPPE>/inventory.json --out <UTMAPPE> [--source <CRM-MAPPE>] --init-mapping
# rediger <UTMAPPE>/mapping.json for hånd (se §6), og kjør så rapporten:
node ops/crm/crm-report.mjs --inventory <UTMAPPE>/inventory.json --out <UTMAPPE-2> [--source <CRM-MAPPE>] --mapping <UTMAPPE>/mapping.json [--intended <sti>]... [--licence-decided <modul>]... [--history-accepted] [--data-dumps-accepted]
```

Én utdatamappe kan holde alle filene (`inventory.json`, `gate.json`, `mapping.json`, `report.md`). Verktøyene overskriver ALDRI en eksisterende fil (exit 2): velg en ny mappe eller fjern filen selv. Mapper opprettes med modus 0700 og filer med 0600.

Utdatamappen sjekkes mot kilden, repoet og git-arbeidstrær både FØR arbeidet starter og på nytt rett før den opprettes og filen skrives: en mappe som i mellomtiden er byttet mot en symlenke (til kilden, repoet eller en annen mappe) nektes med exit 2. Et vindu på mikrosekunder mellom den siste sjekken og selve skrivingen gjenstår, og det krever lokal skriverett i utdatamappens forelder (`PARTIAL`; se §10). Inventaret valideres av verktøyets egen validator før det skrives: en visningssti som blir over 4096 tegn etter escaping (et kontrolltegn blir 5 eller 6 tegn) gir exit 2 og ingenting skrevet, ikke et inventar som gaten senere avviser.

Gaten og rapporten finner kilden i inventarets `source_id`. Er inventaret ugyldig eller endret finnes ingen pålitelig `source_id`: gaten nekter da `--out` (exit 2, ingenting skrevet) med mindre kilden oppgis med `--source`, så en dom aldri havner i kilden. Den valgfrie `--source <CRM-MAPPE>` på gate og rapport kontrollerer i tillegg `--out` mot akkurat den mappen (utenfor repoet, som for inventaret), også når et gyldig inventar kommer fra en annen mappe. Feiler selve utskriften (stdout er full eller lukket: ENOSPC, EPIPE), skriver verktøyet `kan ikke skrive til utskriften (<kode>)` til stderr og avslutter med exit 1 i stedet for et rått stakkspor; filene er da allerede skrevet hele, og meldingen skiller dette fra gatens dom FAIL (også exit 1).

| Verktøy | Exit |
|---|---|
| `crm-inventory.mjs` | 0 skrevet og komplett; 3 skrevet, men AVKORTET av et tak (se `truncated` i filen); 2 nektet eller kan ikke kjøre (ingenting skrevet) |
| `crm-import-gate.mjs` | 0 PASS; 1 FAIL; 3 WARN (eierbeslutning mangler); 2 kan ikke kjøre |
| `crm-report.mjs` | 0 skrevet (også når gaten sier FAIL: dommen står i rapporten); 2 nektet eller kan ikke kjøre |

Standardtak for inventaret: dybde 40, 50 000 oppføringer (filer, kataloger, symlenker og spesialfiler telles alle), 8 MiB per fil, 256 MiB lest i alt. De kan senkes og heves (harde grenser: dybde 200, 1 000 000 oppføringer, 512 MiB per fil, 16 GiB i alt). Et nådd tak gir ALLTID `truncated: true` med årsak og antall (`file_count_cap`, `depth_cap`, `file_size_cap`, `total_bytes_cap`, `findings_cap`, `candidates_cap`), exit 3 og `FAIL inventory_truncated` i gaten: aldri stille avkorting.

## 4. Hva verktøyene gjør, og IKKE gjør

Gjør: leser kilden (kun `lstat`, `readdir`, `open` med `O_NOFOLLOW`/`O_NONBLOCK`, `fstat`, `read`, `realpath` for symlenker), vandrer i sortert rekkefølge, klassifiserer hver fil i en lukket kategoriliste (`source`, `migration`, `api_definition`, `ui`, `test`, `config`, `doc`, `licence`, `build_output`, `dependency_cache`, `binary`, `data_dump`, `secret_candidate`, `unknown`), samler moduler (nærmeste katalog med avhengighetsmanifest, ellers toppkatalogen), og skriver én deterministisk `inventory.json` (to kjøringer over samme kilde gir byte-lik fil: sortert, ingen tidsstempler, ingen absolutte stier). Hemmelighetsskanningen bruker den FELLES skanneren (`modules/core/src/services/secret-scan.ts`, dynamisk import); kan den ikke lastes, feiler verktøyet lukket (exit 2). Kun sti, linjenummer og funntype lagres, aldri verdi. All tekst fra kilden (stier, tabellnavn, lisensfelt) skannes og redigeres før den skrives, kontroll- og bidi-tegn skrives som `\u{hex}`-escape, og hele utdateksten skannes en gang til før skriving.

Gjør IKKE: skriver, flytter, endrer eller sletter noe i kilden; kjører, installerer eller importerer noe fra kilden; følger symlenker (de registreres, og en lenke ut av roten er `FAIL`); åpner FIFO, socket eller enhet; går inn i `.git`, `node_modules`, byggkataloger og lignende (én rad hver); åpner arkiver; skanner git-historikk; leser databasedumper som data; tolker kode, tabeller eller lisenser; avgjør noe (gjenbruk, uttrekk, omskriving eller avvisning er eierens); kartlegger mot Business Graph (JX-4b); importerer, kopierer eller fletter noe (JX-4b); bruker nettverk, modell eller leverandør. Filer med funn og filer med hemmelighetslignende navn får `sha256` holdt tilbake (`null` med flagget `sha256_withheld`): en hash av en hemmelighet er selv sensitiv. Det samme gjelder alle filer under 4096 byte og alle datadumper (kategorien `data_dump`, uansett størrelse): en sha256 av en liten fil med lav entropi (et nummer, en e-postadresse, et navn) kan gjettes ut ved gjennomsøking og er da klartekst-ekvivalent, og skanneren kjenner ikke personopplysninger. Kun filer på minst 4096 byte som verken er datadumper, hemmelighetskandidater eller har funn, har `sha256`; gaten og rapporten bruker ikke per-fil-hashen, og rapporten viser antallet tilbakeholdte filer.

## 5. Importgaten: årsakskoder (lukket liste)

`PASS` betyr kun «ingen kjent sperre i inventaret»: ingenting er importert, og import krever eierens eksplisitte godkjenning. Et tomt omfang, et avkortet inventar og et ugyldig inventar er aldri en stille `PASS`.

| Kode | Alvor | Betyr | Eierens neste steg |
|---|---|---|---|
| `secret_finding` | FAIL | hemmelighetsfunn i innhold eller navn, eller et nøkkel-/credential-lignende filnavn | fjern eller roter hemmeligheten i kilden; lever en ny mappe |
| `build_output` | FAIL | byggutdata (ferdig bygde filer eller byggkataloger) | fjern fra kilden, eller velg stier uten dem (`--intended`) |
| `dependency_cache` | FAIL | avhengighetsbuffer (`node_modules` og tilsvarende) | som over |
| `unknown_binary` | FAIL | binærfil utenfor tillatt liste (png, jpg, gif, webp, ico, pdf, woff, woff2, ttf, otf), eller endelsen stemmer ikke med innholdet | fjern, eller avklar hva filen er |
| `symlink_out_of_root` | FAIL | symlenke som peker ut av roten eller ikke kan løses opp | fjern lenken eller lever innholdet som ekte filer |
| `unreadable_file` | FAIL | fil eller katalog som ikke kunne leses, spesialfil, eller fil som ikke ble lest (for stor, tak nådd) | rett tilgang, eller heve takene bevisst |
| `inventory_truncated` | FAIL | inventaret er avkortet av et tak (gjelder uansett `--intended`: det som ligger utenfor takene er ukjent) | kjør på nytt med høyere tak |
| `empty_inventory` | FAIL | ingen filer i omfanget | sjekk `--source` og `--intended` |
| `inventory_invalid` | FAIL | inventaret er ugyldig eller endret etter at det ble laget (innholdshash stemmer ikke) | lag det på nytt; rediger aldri `inventory.json` |
| `intended_path_unmatched` | FAIL | en valgt `--intended`-sti finnes ikke i inventaret | rett stien (slik inventaret viser den) |
| `unknown_licence` | WARN | modul med filer i omfanget uten kjent lisens (`declared_unknown`, `file_only`, `missing`) | eieren avgjør lisensen og gjentar kjøringen med `--licence-decided <modul>` |
| `vcs_history_unscanned` | WARN | versjonshistorikk finnes i kilden og er ikke skannet | eieren aksepterer med `--history-accepted`, eller lever kilden uten historikk |
| `copyleft_declared` | WARN | modul med filer i omfanget der minst ett deklarert lisensfelt er en GPL-, LGPL- eller AGPL-id (blant de kjente id-ene): en heuristikk på selve id-en, ikke en juridisk vurdering | eieren avgjør og gjentar kjøringen med `--licence-decided <modul>` (samme valg som for ukjent lisens) |
| `data_dump_present` | WARN | fil i kategorien `data_dump` i omfanget (data- og eksportfiler som kan bære personopplysninger): en heuristikk på navn og endelse, ikke en vurdering av innholdet | eieren har sett filene og aksepterer med `--data-dumps-accepted`, eller velger stier uten dem (`--intended`) |

Tabellen har 10 FAIL- og 4 WARN-koder; en WARN gir exit 3 og aldri PASS. De to siste WARN-kodene er heuristikker: verktøyet vurderer verken lisensvilkår, filinnhold eller personopplysninger, og eieren avgjør. `copyleft_declared` ser kun nøyaktige id-er fra GPL-/LGPL-/AGPL-familien på listen over kjente id-er; andre skrivemåter og uttrykk er ukjent lisens (`unknown_licence`), mens en kjent id utenfor familien (for eksempel MPL-2.0 med filbasert kopivenstre) gir ingen advarsel.

Hver forbudt kategori (hemmelighet, byggutdata, avhengighetsbuffer, ukjent binærfil) snur `PASS` til `FAIL` ALENE (en test hver). `--intended` avgrenser omfanget til de stiene som er tenkt importert (katalogsgrense: `src` treffer ikke `src2`); en avgrenset katalog under en valgt sti teller.

## 6. mapping.json og rapporten

`mapping.json` har `schema_version`, `inventory_content_hash` (bundet til akkurat dette inventaret) og én oppføring per modul med seks felt, ingen flere: `decision` (`reuse`, `extract`, `rewrite`, `reject`, `undecided`), `target_component`, `reason_code`, `risk` (`low`, `medium`, `high`), `note` (høyst 500 tegn) og `owner_approval` (høyst 200 tegn; tom til eieren har godkjent). Reglene: `reuse`, `extract` og `rewrite` krever en målkomponent som FINNES i `config/program/components` (verktøyet leser registeret fra repoet det kjører fra), en årsakskode og en risiko; `reject` krever årsakskode og ingen målkomponent; `undecided` har ingen målkomponent. Årsakskoder: `domain_logic_reusable`, `data_model_reusable`, `api_contract_reusable`, `duplicates_jarvis_component`, `ui_only`, `licence_unclear`, `security_concern`, `unmaintained`, `framework_mismatch`, `out_of_scope`, `needs_owner_input`. Ukjent modul, ukjent komponent, verdi utenfor listene, ekstra eller manglende felt og feil inventarhash gir exit 2 med kun en feltsti (aldri verdien). Det samme gjelder: en avgjørelse som ikke er `undecided` uten eiergodkjenning (`owner_approval: påkrevd for <avgjørelse>`; «tom» betyr uten synlig tegn, så bare mellomrom eller usynlige tegn er ingen godkjenning; `undecided` trenger ingen); en hemmelighet i `note` eller `owner_approval` (feltsti og funntype; den redigeres aldri bort i det stille mens filen beholder den i klartekst, så eieren må fjerne den selv); og en nøkkel som står to ganger i samme objekt, i `mapping.json` og i `inventory.json` (linjenummer, aldri nøkkelen: `JSON.parse` lar ellers den siste verdien vinne i det stille). En innledende byte-order-mark tåles (håndredigering i en Windows-editor).

Rapporten (`report.md`, norsk Markdown, uten tidsstempler) har syv seksjoner: tellinger, moduler og avgjørelser, tabell- og API-kandidater, lisenser, hemmelighetsfunn (antall og sted, aldri verdi), importgate og ikke analysert. Kolonnen «Business Graph-felt» står bevisst TOM: kartlegging mot Business Graph er JX-4b. Moduler som ikke står i mappingen står som `undecided`. All tekst fra kilden og fra mappingen er skannet og redigert (notat og eiergodkjenning avvises før det, se over; redigeringen er et siste nett) FØR den escapes for Markdown og HTML, og flatet til én linje. Før skriving skannes hele rapporten to ganger: slik den står (escapet) og slik en leser ser den (escapingen lest tilbake), fordi skanneren ikke kjenner igjen en hemmelighet som escapingen har brutt opp (`ghp\_...`) eller en sammensetning som først ser ut som `navn: verdi` etter tilbakelesing. Et funn i en av dem stanser rapporten (exit 2, ingenting skrevet; meldingen har kun funntypen).

## 7. FLYT OG KOBLING

Verktøyene kjøres for hånd av en person med repoet utsjekket. Ingen kjøretidskode (`modules/*/src`, `packages/*/src`, `apps/*/src`) nevner eller importerer `ops/crm/` (testet), og verktøyene importerer kun node-innebygde moduler, hverandre og den felles skanneren. Beviset for kjeden er `ops/crm/test/crm-e2e.test.mjs`: de tre verktøyene kjøres som egne prosesser, slik eieren kjører dem, over en syntetisk CRM-mappe med hemmeligheter plantet i innhold, filnavn, katalognavn, lisensfelt, tabellnavn og notat: inventar (byte-lik ved gjentakelse, kilden uendret, unntatt atime: innhold, mtime, ctime, rettigheter og inode kontrolleres, men en lesing oppdaterer kildens atime) → gate (FAIL) → tomt mapping → utfylt mapping → rapport, og ingen plantet verdi finnes i noen utdatafil, stdout eller stderr. Samme test viser at en ren kilde gir PASS hele veien, og at verktøyene nekter å kjøre uten den felles skanneren.

## 8. Testing

```
pnpm exec vitest run --maxWorkers=2 ops/crm/test
pnpm exec eslint ops/crm
pnpm exec tsc --noEmit --skipLibCheck false --strict --module nodenext --moduleResolution nodenext --target es2023 --types node ops/crm/*.d.mts
```

Testene bruker kun syntetiske mapper i en midlertidig katalog utenfor repoet; hemmelighetslignende verdier bygges sammensatt ved kjøring (aldri som bokstav i en fil). Dekning: klassifisering og kategorirekkefølge, vandring (sortering, tak, symlenker, FIFO og socket, ikke-UTF-8 og bidi-navn), validering av inventaret (mutasjoner og fuzz), gaten (hver kategori alene, omfang, valg, exit-koder), rapport og mapping (escaping, lukket skjema), hele kjeden og motstanderprøver (symlenkeløkker, 1 GiB sparse-fil, patologiske filer, ugyldig JSON, duplikate JSON-nøkler, hemmelighetslignende argumenter, utdatamappe byttet mot en symlenke mellom sjekk og skriving (in-process), full stdout mot `/dev/full` på Linux). Mutasjonsprøving står i byggerens sluttrapport.

## 9. NOT VERIFIED (ingenting er verifisert i drift)

- Ikke kjørt mot den virkelige CRM-mappen (finnes ikke ennå): `BLOCKED_EXTERNAL`. Rammeverkstegn, kategorier og kandidater er mønstre og navn, ikke en forståelse av koden.
- Kun kjørt hermetisk i en Linux-sandkasse (Node 22), ikke på NAS eller eierens maskin. macOS og Windows er ikke testet (Windows mangler `O_NOFOLLOW`; feil på stdout er kun prøvd mot `/dev/full`).
- Den felles skannerens dekning er mønsterbasert: en hemmelighet uten kjent mønster, i et arkiv, i git-historikk eller i en binærfil finnes ikke. Gaten er en sperre, ikke et bevis på at mappen er ren.
- Ytelse over veldig store mapper (millioner av filer) er ikke målt; takene finnes for å gjøre dette trygt, ikke raskt.
- Ingen juridisk vurdering av lisenser; ingen vurdering av personopplysninger i CRM-dataene (kun navn, størrelse, hash for større filer utenfor datadumper, og mønstre leses ut).

## 10. DEFERRED og eksterne steg

| Hva | Status |
|---|---|
| Inventar, gate og rapport over den virkelige mappen | `BLOCKED_EXTERNAL`: eieren leverer mappen (§2) |
| Kartlegging mot Business Graph, sammenslåing og deduplisering med reversibel splitt, importkjøringer, import- og kopieringsflyt, og kobling av gaten som forutsetning for en import | `DEFERRED` til WP-JX4b |
| Telefoni, leverandørvalg (D-64-porten), `CRMOutcome` og `CallCompleted` | `DEFERRED` til JX-5 |
| Modellbasert analyse av kode og tabeller; deteksjon av arbeidsflyter; åpning av arkiver; skanning av git-historikk; lesing av databasedumper | `DEFERRED` (ikke bygget; står som «ikke analysert» i hver rapport) |
| Å åpne utdatamappen med `O_DIRECTORY\|O_NOFOLLOW` og kontrollere den med `fstat` (lukker det siste mikrosekundvinduet mellom den siste sjekken og skrivingen, se §3) | `DEFERRED` (til da: `PARTIAL`) |
| En toppnivåfil i kilden med navn som begynner med `--` kan ikke velges med `--intended` (flaggparseren avviser verdier som begynner med `--`); uten `--intended` er hele inventaret i omfang | `DEFERRED` (sjelden) |
| Eierbeslutning per modul og godkjenning (`owner_approval`) | eierens: verktøyene fyller aldri ut noe |

## 11. Tilbakeføring

Det finnes intet å tilbakeføre i kjøretiden: ingen migrasjon, ingen flagg, ingen tjeneste. Utdata er filer i utdatamappen; fjern mappen når den ikke trengs (kun eieren sletter). Verktøyene har aldri endret kilden (en lesing kan oppdatere filenes atime).

## 12. Designantakelser (til eierens bekreftelse)

- Importgaten har seks flere FAIL-koder enn de fire forbudte kategoriene (`symlink_out_of_root`, `unreadable_file`, `inventory_truncated`, `empty_inventory`, `inventory_invalid`, `intended_path_unmatched`) og fire WARN-koder (`unknown_licence`, `vcs_history_unscanned`, `copyleft_declared`, `data_dump_present`), fordi «ingen stille PASS» krever at det ukjente aldri teller som rent.
- Valgene `--intended`, `--licence-decided` og `--history-accepted` finnes fordi en WARN ikke kan fjernes uten en eierbeslutning, og fordi eieren kan ville importere en del av mappen.
- `source_id` er sha256 av kildens virkelige sti: gate og rapport kan da nekte utdata inne i kilden uten at stien lagres. `content_hash` er en integritetskontroll (ikke en signatur): en som kan endre filen kan også regne den ut på nytt.
- Navn som skannerne redigerer kan kollidere (to kataloger med ulike hemmeligheter får samme visningsnavn); funnene telles likevel per oppføring, og gaten sier FAIL.
- `file_count_cap` oppgir antall uprosesserte navn i den katalogen vandringen stoppet i: et nedre estimat, ikke det totale antallet.
- Terskelen på 4096 byte for `sha256` er en heuristikk: den fjerner hashen av korte, gjettbare innhold (et nummer, en adresse, et navn), men en lengre fil med gjettbart innhold har fortsatt hash. Gaten og rapporten bruker ikke per-fil-hashen.
- En eiergodkjenning er «ikke tom» når den har minst ett synlig tegn. Disse teller ikke som synlige: kontroll-, format- og skilletegn, mellomrom, kombinasjonstegn, tegn Unicode selv kaller ignorerbare (hangulfyllere, variasjonsvelgere, kombinerende grafemforbinder) og de to symbolene som tegnes tomme (blankt braille-mønster og objekt-erstatningstegn). Klassene er avgrenset, ikke bevist uttømmende: et tegn som tegnes tomt uten å tilhøre noen av dem kan fortsatt passere, og feltet er uansett selvattestert. Verktøyet vurderer aldri HVA som står der: «ok» er en godkjenning, og at den er ekte er eierens ansvar.

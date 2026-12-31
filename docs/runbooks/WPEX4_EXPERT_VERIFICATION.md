# WP-EX4: verifikasjon, kilderettigheter og injeksjonsskann for ekspertpakker (HF4 EX-4)

**Status: `DORMANT` (bak flagget `JARVIS_EXPERT_VERIFY`, AV som standard) og `NOT VERIFIED` mot ekte pakker, NAS, ekte modell og signert konstitusjon.** Den modellbaserte injeksjonskontrollen er `BUILT_UNWIRED` i produksjon (§5). NAS-skriptet har ingen vei for karantenefiler (§6), så publisering med flagget PÅ er `PARTIAL` i drift.
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, SaaS, rammeverk eller migrasjon. Regel for uavhengig støtte gjenbrukes fra `@jarvis/knowledge` (Q-26); modellkontrollen går gjennom `ModelGateway`.

## 1. Flagget

| Verdi av `JARVIS_EXPERT_VERIFY` | Virkning |
|---|---|
| usatt, tom eller `off` | AV: registeret oppfører seg som før WP-EX4 (ingen nye krav, ingen nye revisjonsfelt, `--quarantine` avvises ved `request-publish`/`publish`) |
| `on` (nøyaktig) | PÅ: reglene under håndheves |
| alt annet | UGYLDIG: `import`, `export`, `request-publish` og `publish` nektes (exit 2, ingenting leses eller skrives) |

Flagget leses kun av eier-CLI-en i `migrate`-tjenesten (`infra/local/service-env.mjs`, `SERVICE_ENV.migrate`). Profilen `full` setter `on` (`infra/local/profiles/full.env`); standard er av. `status` skriver en egen linje når flagget ikke er av. `JARVIS_EXPERTISE` må fortsatt være på for alt som skriver.

## 2. Hva som kontrolleres når flagget er PÅ

| Kommando | Kontroll | Ved funn |
|---|---|---|
| `import` | Lagringstrinnet: kompileringens sikkerhetshendelser, lagringsrett per kilde, lisensreglene, oppgitte råkilder og injeksjon i hvert tekstfelt. Støtte, datoer og konklusjoner kontrolleres IKKE (en registrert versjon er bare en kandidat). | `verification_rejected:<regel>`, alle brudd listes, ingenting registreres |
| `request-publish`, `publish` | ALLE reglene i §3, med krav om råkilde for HVER kilde. Deretter modellkontrollen hvis en kontrollør er koblet (§5). Kjøres FØR autoritetsporten: godkjenningen forbrukes ikke ved avslag. | `verification_rejected:<regel>` / `injection_review_rejected` / `injection_review_unavailable` |
| `export` | Kilder uten gyldig lisensregistrering og elementer med injeksjonsfunn holdes tilbake sammen med alt som hviler på dem (i tillegg til rettighetsfilteret fra EX0b). Funn i selve pakkehodet holder hele pakken tilbake. | filtrert utlevering, eller `verification_rejected:pack_injected` |
| `status`, `list`, `show`, `verify`, `route`, `eval-register`, `record-check`, `recall` | uendret | - |

CLI-en viser kun den første regelen for `request-publish`/`publish`; alle regelnavn og antall funn står i revisjonsloggen (`rules`, `finding_count`). Funnene er lukkede regelnavn og id-er, aldri pakke- eller kildetekst. En versjon som er publisert, får i revisjonen `verification: {captures, model_review}`.

## 3. Reglene (`VERIFICATION_RULES`)

- **Kilder (publisering):** `source_date_missing`, `source_date_in_future`, `source_retrieved_in_future`, `source_published_after_retrieved`, `source_stale` (eldre enn domenets freshness-vindu), `source_primacy_inconsistent`, `source_locator_unverifiable` (kun `https` mot offentlig vertsnavn, `urn:`, `doi:`, eller `internal:` for interne dokumenter og egne opplastinger), `source_checksum_empty`, `source_not_captured` (mangler `quarantine_ref`).
- **Rettigheter (ukjent = nektet):** `source_retention_not_permitted` (råtekst-retensjon), `source_rights_unusable` (deling i pakkens scope; ved import: varig lagring), `license_missing`, `license_class_mismatch`, `license_review_missing`.
- **Råkilder:** `capture_missing`, `capture_checksum_mismatch`, `capture_unknown_source`, `capture_duplicate`, `capture_unknown_handle`, `capture_injection`.
- **Claims:** `unsupported_claim` (§4; arves av avledninger), `derived_kind_too_strong`, `unsupported_figure`, `claim_disputed`, `claim_conflict`, `claim_expired`, `claim_not_yet_valid`, `claim_as_of_in_future`, `claim_newer_than_evidence`.
- **Elementer (prosedyrer, trær, eksempler, sjekklister):** `element_without_claim`, `unsupported_figure`, `conclusion_outside_jurisdiction`, `conclusion_newer_than_evidence`.
- **Injeksjon:** `injection_detected` i HVERT tekstfelt (skanner v2: radarreglene pluss instruksjonsoverstyring, rolle- og verktøymarkup, ekstern datalekkasje, skjult markup, og kodede/obfuskerte varianter i inntil to lag). Skanneren er deterministisk og har en kjent grense: den finner kjente mønstre, ikke enhver formulering.

Verifikasjonen påstår IKKE at en claim er sann; den sier at proveniens, rettigheter, datoer og spor i pakken holder mål. En bygger som forfalsker både kilde og råtekst fanges ikke deterministisk.

## 4. Slik brukes den

1. **Råkilder:** lagre innholdet hver kilde er hentet fra som UTF-8 tekstfil. Sjekksummen i pakken (`checksum_sha256`) må være SHA-256 av nøyaktig disse bytene (`sha256sum fil`).
2. **Registrering:** `ops/nas/expert-registry.sh import --tenant tenant-<slug> --stdin --confirm tenant-<slug> < utkast.json` (kontrollerer lagringstrinnet; `--quarantine <kilde-id>=<sti>` er valgfri, høyst 10).
3. **Eval-dossier:** uendret (`eval-register`).
4. **Forespørsel og publisering:** `request-publish` og `publish` krever `--quarantine <kilde-id>=<sti>` for HVER kilde (gjentas), høyst 100 filer, 4 MiB per fil og 32 MiB til sammen. Stiene gjelder INNE i containeren (§6). Teksten lagres aldri (kun sjekksummen kontrolleres og radarreglene kjøres); den må oppgis på nytt hver gang.

**Uavhengig støtte (Q-26):** hver claim med direkte kilder trenger minst to uavhengige opphav hvorav ett primært, eller minst tre uavhengige. Samme utgiver, samme registrerbare domene eller identisk innhold teller én gang; interne dokumenter og egne opplastinger har til sammen ÉN opprinnelse. Kilder som selv har funn (rettigheter, dato, råkilde) teller ikke. Konsekvensen er streng: en claim som bare hviler på interne dokumenter, kan ikke publiseres med flagget PÅ.

## 5. Modellkontrollen (valgfri, `BUILT_UNWIRED` i produksjon)

Adapteren (`apps/api/src/expert-verification.ts`, `gatewayInjectionReviewer`) sender fritekstsegmentene som DATA gjennom `ModelGateway` (formål `CRITIQUE`, strukturert svar), med fast instruks og en kanarifugl per bolk. Modellsvaret er bare et sett segmentindekser; feil skjema, manglende kanarifugl eller feil gir `injection_review_unavailable`, et svar fra byggerens leverandør (Google-gruppen regnes som én) gir utfallet `not_independent`, og et flagg gir `injection_review_rejected`. Pakker med annet enn globalt scope eller annet enn offentlig delbart materiale sendes kun som `SECRET_RESTRICTED` (lokal modell).

`expert-registry-main.ts` gir IKKE adapteren noen gateway (`migrate` har ingen modellnøkler): i produksjon kjører kun den deterministiske skanneren, og revisjonen viser `model_review: null`. Å koble den på krever egen beslutning om hvilke nøkler og hvilken rute `migrate` får.

## 6. NAS: karantenefiler

`ops/nas/expert-registry.sh` monterer ingen volumer (bevisst og testet), og `--quarantine` leser stier inne i containeren. Publisering med flagget PÅ krever derfor at filene gjøres synlige for containeren. Inntil skriptet får en egen vei (forslag i pakkens rapport), kan eieren kjøre samme compose-kommando direkte med en skrivebeskyttet montering (**`NOT VERIFIED`** på NAS; filene må være lesbare for uid 1000):

```bash
docker compose --env-file .env -f infra/local/docker-compose.yml run --rm --no-deps -T -v "<mappe>:/captures:ro" \
  migrate node --experimental-transform-types apps/api/src/expert-registry-main.ts \
  request-publish --tenant tenant-<slug> --version exv1_<64 hex> --quarantine <kilde-id>=/captures/<fil> --stdout > forespørsel.json
```

`publish` kjøres på samme måte, med `--approval-stdin --confirm tenant-<slug> < godkjenning.json` i stedet for `--stdout`.

## 7. Rulle tilbake

Sett `JARVIS_EXPERT_VERIFY=off` (eller fjern den) og start `migrate`-kommandoen på nytt. Ingen data eller migrasjoner må reverseres. Allerede publiserte versjoner forblir publisert.

## 8. Begrensninger (åpne punkter)

- Råkilder lagres ikke (ingen karantenelager) og ingen jobb sletter etter retensjonsfristen.
- Versjoner publisert med flagget AV kontrolleres ikke på nytt ved bruk; laster/ruter (EX1) må kjøre `verifyExpertPack`/`verificationExclusions` på brukstidspunktet. Eksport/deling utover CLI-en er ikke koblet til filteret.
- Pakker med flere enn 100 kilder kan ikke publiseres gjennom CLI-en med flagget PÅ.
- Fritekstsitater uten etterprøvbar lokator og claims som ikke er gyldige ennå, avvises.
- Kilder der råtekst-retensjon er nektet eller ukjent, kan ikke publiseres med flagget PÅ.

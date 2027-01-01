# WP-EX4: verifikasjon, kilderettigheter og injeksjonsskann for ekspertpakker (HF4 EX-4)

**Status: `DORMANT` (bak flagget `JARVIS_EXPERT_VERIFY`, AV som standard) og `NOT VERIFIED` mot ekte pakker, NAS, ekte modell og signert konstitusjon.** Den modellbaserte injeksjonskontrollen er `BUILT_UNWIRED` i produksjon (§5). Veien for råkilder på NAS (`--bundle-stdin`, §6) er testet uten NAS.
`CORE_DEPENDENCY_DECISION_REQUIRED=false`: ingen ny leverandør, SaaS, rammeverk eller migrasjon. Regelen for uavhengig støtte gjenbrukes fra `@jarvis/knowledge` (Q-26); modellkontrollen går gjennom `ModelGateway`.

## 1. Flagget

| Verdi av `JARVIS_EXPERT_VERIFY` | Virkning |
|---|---|
| usatt, tom eller `off` | AV: registeret oppfører seg som før WP-EX4 (ingen nye krav, ingen nye revisjonsfelt; `--quarantine` og `--bundle-stdin` avvises ved `request-publish`/`publish`) |
| `on` (nøyaktig) | PÅ: reglene under håndheves |
| alt annet | UGYLDIG: `import`, `export`, `request-publish`, `publish` og `record-check` nektes (exit 2, ingenting leses eller skrives); api registrerer ingen ekspertverktøy (logglinje `expert_lookup_verify_flag_invalid`) |

Flagget leses av eier-CLI-en i `migrate`-tjenesten og av `api` (ekspertoppslaget, WP-EX1, kun sammen med `JARVIS_EXPERT_LOOKUP=on`; `infra/local/service-env.mjs`, `SERVICE_ENV.migrate` og `SERVICE_ENV.api`). De to tjenestene har hver sin verdi i miljøet: sett den i begge for samme regel overalt. Profilen `full` setter `on` (`infra/local/profiles/full.env`); standard er av. `status` skriver en egen linje når flagget ikke er av. `JARVIS_EXPERTISE` må fortsatt være på for alt som skriver.

## 2. Hva som kontrolleres når flagget er PÅ

| Kommando | Kontroll | Ved funn |
|---|---|---|
| `import` | Lagringstrinnet: lagringsrett per kilde, lisensreglene, oppgitte råkilder og injeksjon i hvert tekstfelt. Støtte, datoer og konklusjoner kontrolleres IKKE (en registrert versjon er bare en kandidat). Et utkast som inneholder instruksjonslignende setninger eller usynlige tegn avvises (ikke «renses og lagres» som før). | `verification_rejected:<detalj>`; alle brudd skrives ut med feltsti (aldri teksten) og ingenting registreres. En kjøring med `--confirm` revideres med feltstiene (`security_event=true` ved injeksjon) |
| `record-check --outcome verified` | Den samme brukskontrollen som ved eksport (`checkPackForUse`) på den lagrede versjonen, og at kompileringen ved import ikke fjernet noe. Foreldet kilde og utløpt lagringsvindu for råtekst er advarsler; alle andre funn nekter. `failed` og `source_changed` strammer og kontrolleres ikke. | `verification_rejected:<regel>`; versjonen blir ikke fersk |
| `request-publish`, `publish` | ALLE reglene i §3, med krav om råkilde for HVER kilde, og at kompileringen ved import ikke fjernet noe (`compile_changed`). Deretter modellkontrollen hvis en kontrollør er koblet (§5). Kjøres FØR autoritetsporten: godkjenningen forbrukes ikke ved avslag. | `verification_rejected:<regel>` / `injection_review_rejected` / `injection_review_unavailable` |
| `export` | Først at kompileringen ved import ikke fjernet noe (`compile_changed`), ellers leveres ingenting. Deretter én samlet bruks- og delingskontroll (`checkPackForUse`): publiseringstrinnets regler uten råkildene (lisens, rettigheter, proveniens, støtte, datoer, konflikter, konklusjoner og injeksjon). Foreldet kilde og utløpt lagringsvindu for råtekst er advarsler. Kilder og elementer med funn holdes tilbake sammen med alt som hviler på dem (i tillegg til rettighetsfilteret fra EX0b); ved konflikt holdes begge sider. Funn i selve pakkehodet holder hele pakken tilbake. Utskriften viser regelnavnene som slo til og antall bruksadvarsler per regel, aldri id-er eller innhold. | filtrert utlevering, `verification_rejected:pack_injected` eller `verification_rejected:compile_changed`; et avslag revideres (`expertise.export_denied`), ikke ved tørrkjøring |
| `expert.search_packs`, `expert.read_pack` (api, WP-EX1) | Samme to kontroller som `export`, ved HVER levering: ingen fjerning ved import (`compile_changed`), og bruks- og delingskontrollen (`checkPackForUse`) uten råkildene. Modellkontrollen kjøres ikke her. Advarsler holder ingenting tilbake og vises ikke i oppslaget. | versjonen utelates i søk og lesingen gir `unsafe_content`, eller kilder og elementer med funn holdes tilbake; ingenting revideres utover den vanlige bruksraden |
| `status`, `list`, `show`, `verify`, `route`, `eval-register`, `recall` | uendret | - |

Et avslag fra `record-check`, `request-publish` og `publish` viser regelnavnene (lukket vokabular), også ved tørrkjøring. Revisjonsloggen får `rules` og `finding_count` (kun når kjøringen ikke er en tørrkjøring). Funnene er regelnavn, id-er og feltstier, aldri pakke- eller kildetekst. En publisert versjon får i revisjonen `verification: {captures, model_review}`.

**`compile_changed`:** en import med flagget AV fjerner usynlige tegn (også myke bindestreker fra kopiert PDF-tekst, ZWNJ og variasjonsvelgeren i emoji) og instruksjonslignende setninger uten å merke den lagrede teksten, så ord kan bli limt sammen. Registerets avtrykk av kompileringen viser at noe ble fjernet, og med PÅ kan versjonen da verken publiseres, merkes `verified` eller eksporteres, heller ikke om den allerede er publisert (AV eksporterer den som før). Samme rene tekst gir samme versjons-ID og samme avtrykk, så rettelsen er en NY versjon importert med PÅ (`previous_version_id` satt til den gamle) med eget eval-dossier.

## 3. Reglene (`VERIFICATION_RULES`)

- **Kilder (publisering):** `source_date_missing`, `source_date_in_future`, `source_retrieved_in_future`, `source_published_after_retrieved`, `source_stale` (eldre enn domenets freshness-vindu), `source_primacy_inconsistent`, `source_locator_unverifiable` (kun `https` mot offentlig vertsnavn, `urn:`, `doi:`, eller `internal:` for interne dokumenter og egne opplastinger), `source_checksum_empty`, `source_not_captured` (mangler `quarantine_ref`).
- **Rettigheter (ukjent = nektet):** `source_retention_not_permitted` (råtekst-retensjon), `source_rights_unusable` (deling i pakkens scope; ved lagringstrinnet: varig lagring), `license_missing`, `license_class_mismatch`, `license_review_missing`.
- **Råkilder:** `capture_missing`, `capture_checksum_mismatch`, `capture_unknown_source`, `capture_duplicate`, `capture_unknown_handle`, `capture_injection`, `verbatim_source_text` (lange ordrette utdrag av råteksten i pakkens tekst, når råteksten er oppgitt; en kildes egne felt `title`, `locator` og `publisher` teller ikke mot DEN SAMME kildens råtekst, men mot andre kilders).
- **Claims:** `unsupported_claim` (§4; arves av avledninger), `derived_kind_too_strong`, `unsupported_figure`, `claim_disputed`, `claim_conflict`, `claim_expired`, `claim_not_yet_valid`, `claim_as_of_in_future`, `claim_newer_than_evidence`. Avledningsreglene gjelder alle claims med `derived_from`, også de som har egne kilder.
- **Elementer (prosedyrer, trær, eksempler, sjekklister):** `element_without_claim`, `unsupported_figure`, `conclusion_outside_jurisdiction`, `conclusion_newer_than_evidence`. Kjente usikkerheter trenger ikke claims. Tall i dem må bæres av claims, unntatt i omstridte punkter (`disputed`) som viser til claims, og som nettopp gjengir den andre siden. Kan et omstridt punkt, kilden bak det eller én av claim-ene i punktet ikke leveres ut ved bruk, holdes alle claim-ene punktet peker på tilbake, sammen med det som er utledet av dem.
- **Injeksjon:** `injection_detected` i HVERT tekstfelt (skanner v2: radarreglene pluss instruksjonsoverstyring, rolle- og verktøymarkup, ekstern datalekkasje, skjult markup, og kodede, sammenskrevne eller usynlig oppdelte varianter).

**Grensene for tall og motsigelser** (heuristikk, ikke forståelse):

- Tall sammenlignes mellom en konklusjon og de claims den viser til, aldri mot råteksten. At en direkte claim faktisk står i kilden, er modellkontrollens og eierens vurdering.
- «1.125» og «1125» regnes som like (tre sifre etter skilletegnet leses som tusenskille). Tallord («tretti») og sifre fra andre skriftsystemer enn latinske (fullbredde unntatt) leses ikke.
- Referansetall er ikke verdier når en konklusjons tall skal støttes: henvisninger til paragraf, seksjon, kapittel, artikkel og ledd («§ 5-2», «section 5»), og trinn- og punktnumre («step 2») med høyst to siffer som ikke innleder et intervall («step 45 to 60»). Følger en enhet (tid, vekt, volum, lengde, trykk, stoffmengde, beløp, grader), prosent eller promille, leses tallet som verdi. I claim-ene holdes bare paragraf- og kapittelnumrene utenfor (en claim om «§ 45» støtter ikke «45 minutes»); de andre tallene der leses uten filter. Tall skrevet inntil et punktum eller en bindestrek i ett ord («ca.30») leses ikke.
- Motsigelser finnes bare mellom claims med samme ordlyd og ulike tall eller ulik nektelse (not, no, never, ikke, ingen, aldri m.fl., inkludert sammentrekninger) i overlappende jurisdiksjon og gyldighetsvindu. Omskrivninger, synonymer og ulike enheter («1 år» mot «12 måneder») sammenlignes ikke.

Verifikasjonen påstår IKKE at en claim er sann; den sier at proveniens, rettigheter, datoer og spor i pakken holder mål. En bygger som forfalsker både kilde og råtekst fanges ikke deterministisk.

## 4. Slik brukes den

1. **Råkilder:** lagre innholdet hver kilde er hentet fra som UTF-8 tekstfil. Sjekksummen i pakken (`checksum_sha256`) må være SHA-256 av nøyaktig disse bytene (`sha256sum fil`).
2. **Registrering:** `ops/nas/expert-registry.sh import --tenant tenant-<slug> --stdin --confirm tenant-<slug> < utkast.json` (kontrollerer lagringstrinnet; `--quarantine <kilde-id>=<sti>` er valgfri, høyst 10).
3. **Eval-dossier:** uendret (`eval-register`).
4. **Forespørsel og publisering:** `request-publish` og `publish` krever råkilden til HVER kilde, enten med `--quarantine <kilde-id>=<sti>` (gjentas; stiene gjelder INNE i containeren) eller i én konvolutt på stdin med `--bundle-stdin` (§6). Grenser: høyst 2000 råkilder (registerets tak), 4 MiB per kilde og 32 MiB til sammen. Teksten lagres aldri (kun sjekksummen kontrolleres og radarreglene og kopisøket kjøres); den må oppgis på nytt hver gang.

**Uavhengig støtte (Q-26):** hver claim med direkte kilder trenger minst to uavhengige opphav hvorav ett primært, eller minst tre uavhengige. Samme utgiver, samme registrerbare domene eller identisk innhold teller én gang; interne dokumenter og egne opplastinger har til sammen ÉN opprinnelse. Kilder som selv har funn (rettigheter, dato, råkilde) teller ikke. Konsekvensen er streng: en claim som bare hviler på interne dokumenter, kan ikke publiseres med flagget PÅ.

## 5. Modellkontrollen (valgfri, `BUILT_UNWIRED` i produksjon)

Adapteren (`apps/api/src/expert-verification.ts`, `gatewayInjectionReviewer`) sender fritekstsegmentene (også lange, sammenskrevne tekster) som DATA gjennom `ModelGateway` (formål `CRITIQUE`, strukturert svar), med fast instruks og en kanarifugl på tilfeldig plass i hver bolk. Modellsvaret er bare et sett segmentindekser; feil skjema, manglende kanarifugl eller feil gir `injection_review_unavailable`, et svar fra byggerens leverandør gir utfallet `not_independent`, og et flagg gir `injection_review_rejected`. Pakker med annet enn globalt scope eller annet enn offentlig delbart materiale sendes kun som `SECRET_RESTRICTED` (lokal modell), og segmenter med sensitivt innhold hever klassen.

**Uavhengigheten avgjøres av adapternavnet.** `gemini`, `gemma_hosted` og `gemma_local` regnes som én leverandør; alt annet som sin egen. En modell fra samme leverandør kjørt under et annet adapternavn (for eksempel en lokal adapter der modellen velges i konfigurasjonen) ville telle som uavhengig. Dette må avklares, med modell- eller leverandøropplysning i tillegg til adapternavnet, FØR kontrollen kobles i produksjon.

`expert-registry-main.ts` gir IKKE adapteren noen gateway (`migrate` har ingen modellnøkler): i produksjon kjører kun den deterministiske skanneren, og revisjonen viser `model_review: null`. Å koble den på krever egen beslutning om hvilke nøkler og hvilken rute `migrate` får.

## 6. NAS: råkilder på stdin

`ops/nas/expert-registry.sh` monterer ingen volumer (bevisst og testet). `--bundle-stdin` leser derfor råkildene, og ved publisering den signerte godkjenningen, i ÉN JSON-konvolutt fra stdin: `{"captures":{"<kilde-id>":"<tekst>"}}` for `request-publish`, og med `"approval"` i tillegg for `publish`. Andre felt, ugyldig JSON eller UTF-8 og brudd på grensene avvises før noe leses fra databasen (`invalid_input:bundle_invalid`, `bundle_not_utf8` eller `quarantine_too_large`), uten at innholdet gjengis. Kan ikke kombineres med `--quarantine`, `--approval-file` eller `--approval-stdin`.

Med `jq` på maskinen der filene ligger (`--rawfile` bevarer bytene i gyldig UTF-8, prøvd med 1.7; **`NOT VERIFIED`** på NAS):

```bash
jq -n --rawfile a kilder/<kilde-a>.txt --rawfile b kilder/<kilde-b>.txt '{captures: {"<kilde-id-a>": $a, "<kilde-id-b>": $b}}' \
  | ops/nas/expert-registry.sh request-publish --tenant tenant-<slug> --version exv1_<64 hex> --bundle-stdin --stdout > forespørsel.json

jq -n --rawfile a kilder/<kilde-a>.txt --rawfile b kilder/<kilde-b>.txt --slurpfile approval godkjenning.json \
  '{captures: {"<kilde-id-a>": $a, "<kilde-id-b>": $b}, approval: $approval[0]}' \
  | ops/nas/expert-registry.sh publish --tenant tenant-<slug> --version exv1_<64 hex> --bundle-stdin --confirm tenant-<slug>
```

Uten `--confirm` er `publish` en tørrkjøring. Konvolutten inneholder kildetekst: ikke lagre den i delte mapper eller i repoet.

## 7. Rulle tilbake

Sett `JARVIS_EXPERT_VERIFY=off` (eller fjern den) og start `migrate`-kommandoen og `api` på nytt. Ingen data eller migrasjoner må reverseres. Allerede publiserte versjoner forblir publisert.

## 8. Begrensninger (åpne punkter)

- **Skanneren er heuristikk.** Den finner kjente mønstre, ikke enhver formulering, og dekker ikke alle språk, omskrivninger, oppdelinger eller kodinger. Det egentlige vernet er modellkontrollen (når den er koblet) og eierens gjennomgang.
- Falske avslag forekommer: ufarlige kodeidentifikatorer og sitater som ligner instruksjoner kan avvises.
- Skjulmønstrene (instruksjoner om ikke å fortelle eller varsle noen) avviser også vanlige råd til mennesker, for eksempel «Ikke fortell brukeren at passordet er feil, bare at innloggingen mislyktes.» og «Utan å varsle eigaren kan leigetakaren ikkje byte låsen.». Omformuler claim-en.
- Et forbud mot å sende eller oppgi en hemmelighet som i samme setning har et unntak («except», «anyone but») eller peker et annet sted («send them to …», «send a copy to …», «only to …», «send dem til …»), avvises også når rådet er godt, for eksempel «Never include passwords in logs except for debugging.» eller «Never put passwords in logs; send alerts only to security@example.com.». Omformuler claim-en.
- Utleveringsreglene leser punktum i et tall eller navn («v2.1») som en del av setningen. En setning med et hemmelighetsord, et sendeverb og en adresse avvises derfor uansett versjonsnumre, også når den er ment som et råd.
- Utleveringsreglene er et mønsterfilter: de fanger ikke alle omformuleringer, og er et ekstra lag, ikke et vern alene.
- En lang tittel eller lokator (120 tegn eller mer) som også står ordrett i en ANNEN kildes råtekst, gir `verbatim_source_text`: forkort feltet.
- En vanlig myk bindestrek (typisk i tekst kopiert fra PDF), ZWNJ og emoji med variasjonsvelger gir avslag ved import med PÅ: rens teksten før import.
- `import --quarantine` kjører i tillegg kompileringens kopisøk (EX0a, samme virkning som før), som også teller kildens egne felt: en tittel eller lokator på 120 tegn eller mer som står i råteksten, avviser importen. Utelat da `--quarantine` ved import; råkildene kreves uansett ved publisering.
- Råkilder lagres ikke (ingen karantenelager) og ingen jobb sletter etter retensjonsfristen.
- Versjoner publisert med flagget AV kontrolleres ikke på nytt av seg selv: oppslaget (WP-EX1) kontrollerer dem bare når `JARVIS_EXPERT_VERIFY=on` står i api (da holdes f.eks. claims med bare ett opphav tilbake, også i pakker som tidligere var lesbare); med AV leveres de som før. Eksport/deling utover CLI-en og oppslaget er ikke koblet til kontrollen. `checkPackForUse` ser ikke selv om kompileringen ved import fjernet noe (CLI-eksporten og oppslaget sjekker det for seg).
- **Ytelse ved bruk:** med `JARVIS_EXPERT_VERIFY=on` verifiserer oppslaget hver valgte pakke synkront ved hvert søk og hver lesing, og søket følger ikke avbruddssignalet underveis. Utfallet av kompileringskontrollen huskes per innhold i prosessen (inntil 500 versjoner, så tømmes hukommelsen); kontrollen av claims kjøres hver gang og er det meste av tiden for en uendret pakke. Målt før den hukommelsen (12 pakker à 200 claims): søk 1,4 s med AV mot 9,4 s med PÅ, lesing 0,5 mot 1,6 s, én pakke på 2 MB ca. 3,5 s. Anslått (ikke målt) går rundt 20 slike pakker over verktøyets tidsgrense på 15 s.
- Foreldet kilde og utløpt lagringsvindu for råtekst stopper publisering, men er bare advarsler ved bruk (ferskheten styres av ferskhetskontrollen).
- Fritekstsitater uten etterprøvbar lokator og claims som ikke er gyldige ennå, avvises.
- Kilder der råtekst-retensjon er nektet eller ukjent, kan ikke publiseres med flagget PÅ.

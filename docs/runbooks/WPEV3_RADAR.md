# WP-EV3 - radarlager, primærkilde-verifikator og mulighetskø: runbook

**Status: koden er bygd og koblet bak `JARVIS_EV_RADAR_PERSIST` (standard AV), komponenten står som `dormant` og alt er `NOT VERIFIED`.** Ingen ekte kilder, ingen NAS-observasjon og ingen kontroll av formatene mot levende endepunkter eller spesifikasjonstekster er gjort; alt er testet med falske kilder (ingen nettverk) og mot ekte embedded Postgres. Med flagget AV er sveipet, lagringen og rapportteksten som før: ingen lagring, ingen databasebruk.

## 1. Hva som er koblet, og hva som IKKE er det

| Koblet (flagg PÅ) | Ikke koblet / ikke bygd |
|---|---|
| Det daglige sveipet (`evolution-radar-sweep`, samme jobb og klokkeslett som før) lagrer kontrollerte elementer | Ingen forslag og ingen kobling til endringsregisteret (EV5) |
| Sonen (`ingestRadarItem`), hemmelighetsskanner, karantene uten innhold, revisjonshendelse | Ingen modellkandidater til eval-lab (EV4/EV12), ingen utvidelse av red team-korpus (EV21) |
| Primærkilde-verifikator og mulighetskø (rangering, aldri autorisasjon) | Ingen rute eller UI for å lukke/avvise en mulighet (kun statusfeltet) |
| Rapportseksjonen EV-3 viser **tall og koder** for installasjonens eier-tenant | Ingen verktøy eller modell leser lagret radartekst (`reader.ts` gir aldri tittel/sammendrag/fakta) |
| Eier-sletting (`planTenant`) sletter begge tabellene | Ingen autentiserte kilder, ingen credentials, ingen utgående maskinvare-adapter |

Flyten: kildene hentes (som før: kun https, ingen redirect, DNS-kontroll før hver henting, byte-tak, tidsgrense, kun `accept`-hode) -> formatadapteren plukker elementer -> sonen kontrollerer hvert uttrekk og nøyaktig det som skal lagres -> (lagring) utgåtte rader slettes -> primærbevis bygges fra kildene med `primary_for` -> muligheter om tilbaketrukne varsler lukkes -> hvert element verifiseres -> hemmelighetsskann -> rad eller karantene -> mulighet -> sluk (kun en teller).

## 2. Kilder

`JARVIS_RADAR_SOURCES` er en JSON-liste (høyst 20). `kind`, `name` og `url` er som før. Med lagring PÅ leses i tillegg:

| Felt | Verdi | Betydning |
|---|---|---|
| `format` | `text` (standard), `atom`, `osv_json`, `registry_json` | Hvordan dokumentet leses. Ukjent verdi forkaster hele kilden. |
| `primary_for` | økosystem-slug, f.eks. `npm` eller `pypi` | Kilden er primærkilde for økosystemet. Krever strukturert format (ikke `text`). |

Med lagring PÅ er `name` kildens identitet og må være unikt: navn som bare skiller seg i bokstavstørrelse, blanktegn, usynlige tegn eller kompatibilitetsformer regnes som like, og deles et navn, forkastes **alle** kildene som bruker det (vises i rapporten).

Med flagget AV ignoreres begge nøklene (kildene leses som tekst, som før). Godtatte medietyper: `atom`: `application/atom+xml`, `application/rss+xml`, `application/xml`, `text/xml`; `osv_json`/`registry_json`: `application/json`; `text`: uendret liste.

```json
[
  { "kind": "security", "name": "Varsler npm", "url": "https://advisories.example.org/npm.json", "format": "osv_json", "primary_for": "npm" },
  { "kind": "dependency", "name": "Registeret", "url": "https://registry.example.org/eksempel-pakke", "format": "registry_json", "primary_for": "npm" },
  { "kind": "model", "name": "Modellnytt", "url": "https://news.example.org/atom.xml", "format": "atom" },
  { "kind": "api", "name": "Endringslogg", "url": "https://docs.example.org/changelog" }
]
```

Hvilke kilder som faktisk velges, og hvilken som er primærkilde per økosystem, er eierens valg.

**Verifikasjonsregler.** En påstand (økosystem + pakke + versjon eller varsel-ID) er `verified` kun når primærkilden har samme faktum i samme sveip, ellers `unverified`. Motsier en annen kilde primærkilden (samme varsel: andre pakker, en annen fikset versjon eller en annen alvorlighetsgrad), er det `mismatch`: elementet settes i karantene. Primærkilden er fasit også for graden, fordi graden styrer hastegraden i køen; «ukjent» motsier aldri, men bekrefter heller ingenting: oppgir primærkilden ingen tekstgrad (f.eks. bare en CVSS-vektor i `severity[]`, som ikke beregnes), forblir en påstand med grad `unverified`. Graden hever hastegraden bare for en bekreftet påstand. Et element i karantene hos primærkilden, og det en grense utelot (flere enn 100 varsler, 20 pakker per varsel eller 10 fiksede versjoner per pakke), holder bare tilbake akkurat de faktaene (varsel og pakke, eller hele varselet): de verken bekreftes ved fravær eller motsies, mens alt som er lest, fortsatt kan gi `mismatch`. Lista over det utelatte har selv et tak på 2 000 oppføringer per dokument; går en primærkilde over det, motsies ingenting i det økosystemet (heller ikke grad), og bare det som er lest og samsvarer, blir `verified`. Varsler og avhengighetsoppdateringer som ikke er verifisert får neste steg `verify_with_primary_source`.

**Køen speiler det siste sveipet.** Muligheten for et allerede lagret element vurderes på nytt hver gang det observeres, også nedover: faller bekreftelsen bort (også fordi primærkilden ikke kunne hentes eller leses i dette sveipet), nedgraderes muligheten til bekreftelsen kommer tilbake. Kommer en eldre versjon tilbake som siste, får den muligheten igjen og den nyere erstattes. Er dagens utgave av et emne i karantene, motsagt eller holdt tilbake som mulig hemmelighet, lukkes emnets åpne muligheter. Trekker en kilde tilbake et varsel (`withdrawn` i OSV), erstattes kildens muligheter om det; er kilden primærkilde, erstattes alle muligheter om varselet i dens økosystem. En avvist mulighet gjenopprettes ikke så lenge elementraden finnes (høyst 180 dager).

## 3. Aktivering

1. Migrasjon `286_evolution_radar.sql` må være kjørt (`migrate`-tjenesten).
2. `JARVIS_TENANT_ID` må være satt (installasjonens eier). Sett `JARVIS_RADAR_SOURCES` og `JARVIS_EV_RADAR_PERSIST=on` i `.env`, og start `api` på nytt. Ukjent verdi (`On`, `true`, `1`, ...) eller `on` uten tenant: api nekter å starte (`ev3_radar_config_invalid_refusing_to_start`, kun faste koder).
3. Etter neste sveip (`JARVIS_RADAR_SWEEP_HOUR`, standard 06): loggen har `evolution_radar_sweep_done`, og evolusjonsrapportens EV-3-seksjon viser «Lagret: N element(er), M i karantene, K åpne mulighet(er)». En annen tenant får beskjed om at tallene ikke vises for den.

**Deaktivering:** sett flagget til `off` (eller fjern det) og start på nytt. Lagringen og tallene forsvinner fra rapporten, men rader som allerede finnes blir liggende (oppryddingen kjører bare i sveipet med flagget PÅ) til flagget slås på igjen eller tenanten slettes.

## 4. Lagring, oppbevaring og sikkerhetshendelser

- To tabeller under RLS FORCE (kun eier-tenanten): elementer (ubetrodd, 180 dager fra hentetidspunktet) og muligheter (følger elementet). Uendret innhold dedupliseres (tenant, kildenavn, digest); digesten bygges av hele det uttrukne innholdet, også det som kuttes bort, så en endring forbi et tak oppdages.
- Sjekken gjelder nøyaktig det som lagres: sonen ser både det rå uttrekket og hver lagret verdi (tittel, sammendrag, fakta) etter sanering og kutting, også i en visning uten usynlige og formaterende tegn (kun til sjekken; mønstrene er uendret).
- Funn av en mulig hemmelighet i tittel, fakta eller det sammendraget som ville blitt lagret: elementet lagres **ikke**; kun telling, revisjon (`secret_detected`) og sluk. Ligger treffet bare i en del av sammendraget som uansett ikke ville blitt lagret (f.eks. en eksempel-tilkoblingsstreng langt ut i teksten), lagres tittel og fakta **uten sammendrag** (ingen fritekst), muligheten beholdes, og treffet telles, revideres og meldes på samme måte. Revisjonen gjentas i hvert sveip så lenge kilden har innholdet. Skanneren får den ukuttede teksten, og all kutting skjer ved ordgrense (et halvt ord fjernes helt), så en delvis nøkkel aldri lagres.
- Grenser: høyst 100 elementer leses per kilde (OSV: også høyst 20 pakker per varsel og 10 fiksede versjoner per pakke). Det som utelates telles (`dropped`), rapporten sier at bildet er ufullstendig, og seksjonen får `ATTENTION`. Lange tekster eller versjonslister som bare kuttes, nevnes uten `ATTENTION`.
- Karantene (mønstertreff eller motsigelse): kun metadata og koder, aldri tittel, sammendrag eller fakta (CHECK i migrasjonen). Revisjon `evolution.radar_quarantine` (`injection_pattern`/`primary_mismatch`) skrives i samme transaksjon som raden.
- Sluket er i denne pakken kun en teller i minnet. Kobling til Security Event Plane er utsatt (vokabularet der har ingen radarhandling).
- Er hemmeligheten i selve kildenavnet, brukes navnet verken i revisjonen eller i sluket (`[redacted]`).
- En lagringsfeil gjør sveipet mislykket (`radar_store_failed:<antall>`); scheduleren prøver på nytt, og rapporten sier at lagringen feilet.
- Nødbremsen stopper hele jobben: mens den er på, hentes, lagres og ryddes ingenting (samme `underBrake`-vern som før).

## 5. Restrisiko

- DNS-rebinding mellom adressekontrollen og tilkoblingen er ikke lukket (se `radar-url-guard.ts`).
- Mønstrene i sonen kan gi falske karantener på legitime varsler (f.eks. «execute arbitrary command», «reveal the password»). Karantenen viser seg i rapporten; innholdet lagres ikke.
- Dokumenter over 200 kB forkastes (`too_large`). Fulle leverandørdumper og store pakkemetadata er derfor ikke brukbare som kilde.
- Forsvinner et faktum fra en kilde uten tilbaketrekking (en fjernet oppføring i en feed, eller en fikset versjon som tas bort), kan den gamle muligheten bli stående åpen til den utløper.
- Et speil som ligger foran primærkilden (nyere fikset versjon eller annen grad) settes i karantene, og raden blir stående i karantene også etter at primærkilden har tatt igjen, så lenge speilets innhold er uendret (fail-closed; utgår etter 180 dager). Ulike databaser kan oppgi ulik grad for samme varsel; da havner speilets utgave i karantene.
- En tilbaketrekking huskes ikke mellom sveip (`DEFERRED`): svikter primærkilden i ett sveip, kan et speil gjenåpne varselet som `unverified` til primærkilden leses igjen.
- En kilde der noe i innholdet endrer seg ved hver henting (f.eks. et klokkeslett, også forbi takene) gir en ny rad i hvert sveip; en avvisning gjelder bare raden den ble gjort på.
- Med null kilder kjører sveipet ikke, og dermed heller ikke oppryddingen av tidligere rader.
- Lagret tekst er ubetrodd. Enhver ny leser (modell, verktøy, visning) krever egen pakke med egne porter.

## 6. NOT VERIFIED

Formatene (Atom/RFC 4287, OSV-skjemaet, npm- og PyPI-metadata) mot spesifikasjon eller dokumentasjon; alle levende endepunkter og deres størrelse, medietype og tilgjengelighet; NAS-drift; ytelse med mange kilder.

## 7. Utsatt (`DEFERRED`)

Forslagsprodusenter og endringsregister (EV5) · modellkandidater til eval-lab (EV4/EV12) · utvidet korpus/red team (EV21) · MC13a-adapter og nytt vokabular · autentiserte kilder · tilkoblingsfesting mot DNS-rebinding · NOK-tak og eieroppgave ved taket · strukturert maskinvare-adapter · eierens avvisning av muligheter via rute/UI · tilbaketrekkinger husket mellom sveip · aktivering på NAS med ekte kilder.

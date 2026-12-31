# WP-CRIT1: koblingsvaktene («100 % koblet»)

Vaktene gjør det maskinelt synlig hva som er bygget men **ikke koblet**, og hindrer at hullene vokser. De er statiske (ingen database, ingen nettverk), ligger i
`modules/system/test/guard/` og går i standardsuiten. De endrer ingen produksjonskode. Et grønt resultat betyr «hvert hull er registrert», **ikke** «alt er koblet».

## Kjøre

```
pnpm exec vitest run --maxWorkers=2 modules/system/test/guard
```

## Hva som sjekkes

| AC | Vakt (`*.guard.test.ts`) | Register | Regel |
|----|--------------------------|----------|-------|
| AC1 | `unwired` | `config/system/unwired-waivers.json` | Hver produksjonsfil med kjørende kode nås fra en kjørende inngang (importgraf på symbolnivå gjennom tønner); hver `built_unwired`-komponent i programindeksen og hver nettside er koblet eller waivet |
| AC5 | `route-waivers` (i tillegg til `owner-ui-route-coverage`) | `config/system/route-waivers.json` | Utsatte (`deferred`) ruter har utløp per økt; hvilken økt hver rute hører til er pinnet |
| AC6 | `events` | `config/system/event-waivers.json` | Hver deklarert hendelsestype har produsent og konsument i kjørende kode |
| AC10 | `sweeps` | `config/system/sweeps.json` | Hver planlagt jobb i nødbremsregisteret (pluss andre prosesser) har flyt, test som kaller funksjonen, eller waiver; nye tidtakere må klassifiseres |
| AC11 | `tables` | `config/system/tables.json` | Hver tabell har skriver og leser i kjørende TS-kode eller i migrasjons-SQL som faktisk kan kjøre |

Alle registre deler reglene for en waiver: begrunnelse på minst 20 tegn, `owner_wp` som er et kjent pakkenavn (programindeksen eller en UI-økt, ellers `UNASSIGNED`),
utløpsdato senest 2027-12-31. Dagen etter utløp er vakten rød.

## Reglene som er lette å bomme på

- **Hendelser:** en type «nevnes» av en tekst i filen, eller av en eksportert toppnivå-konstant filen **importerer**. Et lokalt navn som tilfeldigvis heter det samme beviser ingenting.
- **SQL:** skrevet med store nøkkelord, og en mal leses som én tekst. Utkommentert SQL teller ikke. En ren opprydding (`DELETE FROM t` uten `RETURNING`, også inne i `prune_…()`) er ikke lesing;
  `UPDATE`/`DELETE ... RETURNING kolonne` er det.
- **AC1:** en hel-import (`import * as`, `import()`, `export * as`) av en tønne meldes (`barrel_whole_import`), siden den ville koblet alt bak den. En nettside må pekes på fra kjørende api-kode eller fra
  en side som allerede er nådd. En operatør-CLI må stå i driften (infra/, ops/ eller runbook) med hele filnavnet, ikke som del av et lengre navn.
- **AC10:** et bevis er et kall utenfor `.skip`/`.todo`/`.skipIf`/`.runIf`, av en funksjon registreringsfilen nevner, i en test som **importerer** den filen (eller filen funksjonen er definert i).
  `runDailyJobs` kjører alle daglige jobber bortsett fra dem den nevner. Tidtakere er `setInterval` utenfor `modules/` og selvplanleggende `setTimeout`-løkker hvor som helst.

## Dagens tall (2026-12-31, etter kjede 8, WP-CI1a og WP-JX5a)

- AC1: 114 filer i 28 grupper (71 ukoblet, 32 kun verktøy, 11 frosset) og 14 `built_unwired`-komponenter.
- AC5: 80 utsatte ruter (79 pluss én rutefamilie) fordelt på 8 økter.
- AC6: 50 manglende sider (23 uten produsent, 27 uten konsument) av 28 deklarerte typer.
- AC10: 56 jobber: 28 daglige via flyt XX-02 (**delbevis**: raden er `planned` med `partialProof`, og tre av synkjobbene ender med `last_error` for org-tenanten, Q-48),
  26 av en test i standardsuiten (25 i nødbremsregisteret, 1 i job-runneren), 2 waivet; 3 tidtakere er klassifisert som «ikke jobb».
- AC11: 41 manglende sider (22 uten skriver, 19 uten leser) på 23 tabeller. Ny: `policy_decisions` skrives av appen, men eneste oppslag er oppryddingen.

16 waiver-rader utløper 2027-03-31; da blir AC1, AC5, AC10 og AC11 røde hvis ingenting er gjort.

## Legge til eller fjerne en waiver

1. Kjør vakten. Bruddet navngis som `kode:sti`, `kode:tabell` og tilsvarende.
2. **Koble det heller.** Er det ikke mulig nå: legg en rad i registeret (begrunnelse, eier-WP, utløpsdato).
3. Oppdater pinnen øverst i vakttesten (antall og fingeravtrykk). Den feilende testen viser ny verdi som «received». Antallet skal normalt bare gå ned; en økning er en
   synlig endring i diffen som må begrunnes i review.
4. Når noe blir koblet, melder vakten `..._stale`: fjern raden og senk pinnen. Én kobling kan gjøre rader foreldet i flere registre (kode, tabell, hendelse); fjern alle vakten navngir.
5. Utløpt waiver: koble det, eller forleng med ny begrunnelse (også dette synlig i diffen via fingeravtrykket).

To pinner gjelder mer enn waiverne: en ny eller endret **bevisrad** eller «ikke jobb»-rad i `sweeps.json` gir nytt `proofDigest`, og en ny, flyttet eller omklassifisert **utsatt rute** gir
nytt `deferredDigest` (og eventuelt `deferred`). Selvtestene bruker syntetiske filer, rader og en fast dato, så de rødner verken av tiden eller av at noe kobles.

## Når en annen gren flettes inn

En ny fil, tabell, hendelsestype, jobb eller utsatt rute uten kobling gjør vakten rød etter fletting. Det er meningen: den som fletter legger til waiver og oppdaterer pinnen.

## Hva vaktene IKKE beviser

- «Nådd» betyr importert av en inngang, ikke at funksjonen faktisk kalles (eller at flagget som slår den på er på).
- Flyt- og testbevis er statiske. Vakten viser at en test kaller funksjonen, ikke at tidtakeren fyrte; flytene (`pnpm test:system`) kjøres **ikke** av CI.
- Testbeviset er navnebasert: importen er ikke knyttet til selve kallet, og et generisk navn (`run`, `start`, `get`) definert i en fil testen også importerer, kan godtas. Kall bak `if` og løkker av
  typen `while (…) await vent()` ses ikke.
- Dagkjøreren kontrolleres mot jobbnavnene `runDailyJobs` nevner; et filter lagt oppå (f.eks. på prefiks) ses ikke.
- `UPDATE`/`DELETE ... RETURNING` teller som lesing også når raden bare telles. En hel-import av en tønne med bare navngitte re-eksporter (uten `export *`) meldes ikke.
- Komponent-waiverne speiler programindeksen og er **ikke** kontrollert mot grafen; indeksen er foreldet for minst `core.erasure`.
- Dynamisk SQL (tabellnavn satt inn i strengen), hendelsestyper bygd ved kjøring og beregnede `import()` ses ikke. Sletteplanens tellinger kan telle som «leser».
- Ingen waiver kan gjelde lenger enn 2027-12-31 (`MAX_EXPIRY`); etter den datoen må grensen flyttes bevisst i koden før noen rad kan fornyes.
- `apps/mobile` (Swift), skript på verten og tjenester utenfor repoet er ikke med. Ruter i tale- og nettlesergatewayen har ingen dekningsrader.
- NAS, ekte leverandører, nettverk, nettleser- og taleløp: **NOT VERIFIED**. De krever `test:system` og NAS-porten.
- Ikke dekket av disse vaktene: at hvert kapabilitetsflagg har en flyt (AC2 utover komplett flaggregister) og PÅ/AV-prober per flagg (AC3).

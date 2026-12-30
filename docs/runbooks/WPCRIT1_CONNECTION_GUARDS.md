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
| AC5 | `route-waivers` (i tillegg til `owner-ui-route-coverage`) | `config/system/route-waivers.json` | Utsatte (`deferred`) ruter har utløp per økt |
| AC6 | `events` | `config/system/event-waivers.json` | Hver deklarert hendelsestype har produsent og konsument i kjørende kode |
| AC10 | `sweeps` | `config/system/sweeps.json` | Hver planlagt jobb i nødbremsregisteret (pluss andre prosesser) har flyt, test som kaller funksjonen, eller waiver; nye tidtakere må klassifiseres |
| AC11 | `tables` | `config/system/tables.json` | Hver tabell har skriver og leser i kjørende TS-kode eller i migrasjons-SQL som faktisk kan kjøre |

Alle registre deler reglene for en waiver: begrunnelse på minst 20 tegn, `owner_wp` som er et kjent pakkenavn (programindeksen eller en UI-økt, ellers `UNASSIGNED`),
utløpsdato senest 2027-12-31. Dagen etter utløp er vakten rød.

## Dagens tall (2026-12-30)

- AC1: 117 filer i 28 grupper (74 ukoblet, 32 kun verktøy, 11 frosset) og 15 `built_unwired`-komponenter.
- AC5: 87 utsatte ruter (86 pluss én rutefamilie) fordelt på 9 økter.
- AC6: 51 manglende sider (23 uten produsent, 28 uten konsument) av 28 deklarerte typer.
- AC10: 52 jobber: 28 daglige via flyt XX-02 (**delbevis**: raden er `planned` med `partialProof`, og tre av synkjobbene ender med `last_error` for org-tenanten, Q-48),
  22 av en test i standardsuiten (21 i nødbremsregisteret, 1 i job-runneren), 2 waivet.
- AC11: 45 manglende sider (25 uten skriver, 20 uten leser) på 26 tabeller.

## Legge til eller fjerne en waiver

1. Kjør vakten. Bruddet navngis som `kode:sti`, `kode:tabell` og tilsvarende.
2. **Koble det heller.** Er det ikke mulig nå: legg en rad i registeret (begrunnelse, eier-WP, utløpsdato).
3. Oppdater pinnen øverst i vakttesten (antall og fingeravtrykk). Den feilende testen viser ny verdi som «received». Antallet skal normalt bare gå ned; en økning er en
   synlig endring i diffen som må begrunnes i review.
4. Når noe blir koblet, melder vakten `..._stale`: fjern raden og senk pinnen.
5. Utløpt waiver: koble det, eller forleng med ny begrunnelse (også dette synlig i diffen via fingeravtrykket).

## Når en annen gren flettes inn

En ny fil, tabell, hendelsestype, jobb eller utsatt rute uten kobling gjør vakten rød etter fletting. Det er meningen: den som fletter legger til waiver og oppdaterer pinnen.

## Hva vaktene IKKE beviser

- «Nådd» betyr importert av en inngang, ikke at funksjonen faktisk kalles (eller at flagget som slår den på er på).
- Flyt- og testbevis er statiske. Vakten viser at en test kaller funksjonen, ikke at tidtakeren fyrte; flytene (`pnpm test:system`) kjøres **ikke** av CI.
- Dynamisk SQL (tabellnavn satt inn i strengen), hendelsestyper bygd ved kjøring og beregnede `import()` ses ikke. Sletteplanens tellinger kan telle som «leser».
- `apps/mobile` (Swift), skript på verten og tjenester utenfor repoet er ikke med. Ruter i tale- og nettlesergatewayen har ingen dekningsrader.
- NAS, ekte leverandører, nettverk, nettleser- og taleløp: **NOT VERIFIED**. De krever `test:system` og NAS-porten.
- Ikke dekket av disse vaktene: at hvert kapabilitetsflagg har en flyt (AC2 utover komplett flaggregister) og PÅ/AV-prober per flagg (AC3).

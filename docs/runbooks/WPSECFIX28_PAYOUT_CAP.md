# WPSECFIX28: samlet utbetalingsgrense og ingen innebygd Google-konto

Gjelder pakken WP-SECFIX28 (D-534 b og d). Ingen nytt flagg.

## 1. Hva som gjelder

- Hver **utgående** betaling veies mot en samlet grense i reservasjonstransaksjonen, før noe leverandørkall: betalingsintensjoner hos Fiken og Neonomics, og Stripe- og Vipps-refusjoner.
- **Fail closed:** uten en aktiv DAGSGRENSE for valutaen nektes utbetalingen (`payout_cap_missing`). Gjelder uavhengig av `JARVIS_MC_FINANCE_ORG`. Uten leverandørnøkler er atferden uendret (nøkkelsjekken kommer først).
- Grensen er en ramme eieren setter, ikke en ny godkjenningssperre. Den endres uten ny utrulling: en ny versjon leses ved neste reservasjon.
- En månedsgrense er valgfri. Alle aktive grenser må holde; flere for samme periode og valuta gir den strengeste. Lik grense er lov, over nektes.
- Samtidige utbetalinger serialiseres pr tenant og valuta, så to samtidige aldri begge slipper gjennom samme rest.

## 2. Hva teller, og hva teller ikke

Teller (i vinduet): sendt, bekreftet, oppgjort og **ukjent utfall** (utkast med innsendingsforsøk, avbrutt eller feilet der pengene kan ha gått). Ukjent utfall teller i vinduet for det seneste innsendingsforsøket. Det følger ikke med inn i neste vindu: når døgnet (eller måneden) er over, teller det ikke lenger, selv om utfallet fortsatt er uavklart.

Teller ikke: Stripe/Vipps-innkreving og Vipps-capture (penger inn), lokalt avbrutt utkast, registrerte eksterne utgifter (`finance_spend_records`) og modellforbruk (egen port).

**Kort og annonsebudsjetter** (økt eksponering) teller mot samme grense fra WP-SECFIX34, se [WPSECFIX34_SPEND_CAPS.md](WPSECFIX34_SPEND_CAPS.md).

**Utenfor grensen (intet beløpstak herfra):** automasjonsverktøyene `mcp_zapier.call_tool`, `make.run_scenario` og `n8n.activate_workflow` og andre kall uten beløp. Grensen dekker ellers betalingene og refusjonene i punkt 1; ta hensyn til det når du setter den.

**Sletting:** slettes et minnerom, fjernes også pengeradene i rommet, og summen for inneværende døgn og måned blir tilsvarende lavere.

Fiken-posteringer teller selv om de er bokføring (samme regel som org-budsjettet). En bankbetaling og bokføringen av samme utgift kan derfor telle to ganger; sett grensen deretter.

**Vindu:** UTC-døgn og UTC-måned etter seneste innsendingsforsøk, også et forsøk som ender med ukjent utfall. Et nytt forsøk etter døgnskiftet teller i dagen det sendes, og rundt midnatt UTC kan inntil to dagsgrenser sendes på kort tid.

## 3. Sett grensen (eierhandling, på NAS-en)

Beløp er i minste enhet (øre for NOK). Uten `--confirm` er det en dry-run.

```bash
ops/nas/finance-budget.sh publish --tenant tenant-<slug> --budget utbetaling-dag \
  --kind payout-cap --period day --currency NOK --hard <minste enhet> [--confirm tenant-<slug>]
ops/nas/finance-budget.sh publish --tenant tenant-<slug> --budget utbetaling-maned \
  --kind payout-cap --period month --currency NOK --hard <minste enhet> [--confirm tenant-<slug>]   # valgfri
ops/nas/finance-budget.sh show --tenant tenant-<slug>
ops/nas/finance-budget.sh retire --tenant tenant-<slug> --budget utbetaling-maned [--confirm tenant-<slug>]
```

`--hard 0` stopper alle utbetalinger i valutaen. `--provider`, `--category` og `--soft` avvises (grensen er org-bred). Et budsjett-id bytter aldri type. Byttes valutaen på et budsjett-id, mister den gamle valutaen dagsgrensen (CLI-en varsler hvis ingen annen dagsgrense gjenstår). Hver publisering revideres (`finance_org.budget_published`/`budget_retired`). Det finnes ingen API- eller UI-vei (DEFERRED): endring krever admin-tilgang på verten.

## 4. Feilmeldinger

| Melding | Betydning |
| --- | --- |
| `payout_cap_missing: ingen dagsgrense for <valuta> - utbetalingen er ikke sendt` | publiser en dagsgrense |
| `payout_cap_exceeded: utbetalingsgrensen for <valuta> er nådd - ikke sendt` | vent til neste vindu eller hev grensen |
| `payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt` | databasefeil; `finance_payout_cap_unreadable` i loggen har kun SQLSTATE |

Ved avslag er ingenting reservert og ingen leverandør kalt; connector-helsen røres ikke. Hvert avslag revideres som `finance.payout_cap_denied` (kode, valuta og hvilken rad; aldri beløp). Forhåndslesingen (`finance.check_submit_payment_intent`) viser ikke grensen (DEFERRED), så avslaget kommer først ved innsending.

## 5. Utrulling

1. Sett `JARVIS_GOOGLE_ACCOUNT` i miljøfilen FØR oppgraderingen (punkt 6).
2. Kjør migreringen (302, kun utvidende).
3. Publiser dagsgrensen før api/worker startes på ny kode (eller straks etter). Imellom nektes alle utbetalinger.

Manuelle live-skript under `modules/finance/scripts/` setter en midlertidig grense for sin egen testtenant og fjerner den igjen.

## 6. Ingen innebygd Google-konto

`JARVIS_GOOGLE_ACCOUNT` har ingen standardverdi. Uten verdi (tom eller blanke tegn teller som ingen) er Gmail- og Kalender-verktøyene, e-post-/kalendersynken, supportinnboksen og e-postinntaket av og feiler med `google_account_not_configured` før token-utveksling; api og worker skriver en WARN-linje med samme kode ved oppstart. Drive bruker ikke kontoen. Sett den i miljøfilen før oppgraderingen, ellers slutter e-post og kalender å virke.

## 7. Rulle tilbake

Pensjoner ALLE utbetalingsgrenser med den **nye** CLI-en før eldre kode tas i bruk: eldre kode leser radene som vanlige org-budsjetter (i `enforce` kan en dagsgrense nekte alt som `budget_unreadable`, en månedsgrense virke som et budsjett). Migreringen kan stå.

## 8. NOT VERIFIED

- Ingen kjøring mot ekte leverandører eller på NAS; `ops/nas/finance-budget.sh` er ikke kjørt der.
- Live-skriptene er ikke kjørt mot leverandører. `neonomics-live.ts` er kjørt mot en lokal embedded Postgres med skriptets egen falske leverandør; de øvrige er kun typesjekket.

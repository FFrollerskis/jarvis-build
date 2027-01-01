# WP-LEDGERH1 - eierens avgjørelser gjelder tilstanden eieren faktisk så

**Status:** WIRED (herding av eksisterende ruter; ingen flagg). Testet lokalt mot embedded Postgres og i systemflytene `PO-04` (ren API-flyt mot den ekte api-prosessen) og `UI-05` (ekte Chromium). **NOT VERIFIED** på NAS.

## 1. Hva som er endret

| Sted | Før | Etter |
|---|---|---|
| `POST /tool-ledger/queue` | ingen tilstandsmerkelapp | hver rad har `state_tag` (32 hex-tegn: digest over nøkkel, `status`, `executed_at` med full mikrosekundpresisjon og `postcondition_reason`; aldri innhold) |
| `POST /tool-ledger/resolve` | avgjorde raden slik den var ved skrivingen | **krever** `state_tag`; sammenlignes i samme `FOR UPDATE`-transaksjon; avvik gir `409 ledger_state_changed`, ingenting endres, revisjon `tool.ledger_resolve_rejected` (`DENY`, kun avtrykk og faste koder) |
| Dashbordet, «utført» | ett klikk | egen bekreftelsesdialog (som «ikke utført»); avbryt sender ingenting |
| `POST /vision/retention/set` | siste skriving vant | **krever** `expected_retention_days` og `expected_snapshot_retention_days` (vinduene eieren så); avvik gir `409 retention_changed`, ingenting skrives (sammenlignet i samme låste transaksjon) |
| Eierflaten (`/owner`) | sendte bare de nye verdiene | katalogen deklarerer `row_binding.expect` (kroppsnøkkel -> radkolonne); siden sender verdiene ordrett, lukker skjemaet og henter lesingen på nytt ved 409 |

Rekkefølgen i ledger-avgjørelsen: eier, inndata, raden finnes, avsluttet (`ledger_not_resolvable`), merkelapp (`ledger_state_changed`), minstealder (`ledger_resolve_too_early`), step-up. Step-up-kravet er uendret.

Retention: en gjenspilling av en allerede gjeldende verdi er fortsatt en no-op (`changed: false`), også med gamle forventede verdier. Forventningen sjekkes før forkortingsbekreftelsen, så eieren aldri bekrefter en tilstand vedkommende ikke så.

## 2. Klienter

Alle kallere av rutene (`git grep`): `apps/web/dashboard.html` (kø og avgjørelse) og `apps/web/owner.html` (ledger og kameraoppbevaring). Ingen CLI, mobil-, tale-, nettleser-gateway- eller ops-klient kaller dem.
En side som ble åpnet før oppdateringen sender ikke de nye feltene og får `400` (ingenting endres): last siden på nytt.

## 3. Flagg og eierhandlinger

Ingen flagg, ingen migrasjon, ingen ny rute og intet nytt modellverktøy. Etter utrulling av api (sidene serveres av api): last dashbordet og `/owner` på nytt.

**NAS-verifisering (`NOT VERIFIED`, kjøres av eieren):**

1. Åpne `/owner` -> «Uavklarte utførelser» (krever en uavklart rad). Åpne «Avgjør», endre raden fra en annen enhet (avgjør den), og send skjemaet på den første: ventet `409 ledger_not_resolvable` eller `ledger_state_changed`, og køen hentes på nytt.
2. Åpne `/dashboard`, velg «utført» på en uavklart rad og trykk «Avbryt»: ingenting skal sendes.
3. Åpne «Oppbevaring» i `/owner` på to enheter. Endre på den ene, send så på den andre: ventet «Verdiene er endret», og vinduene vises på nytt.

## 4. Kjente grenser

- Retention sammenligner verdier, ikke en versjon: endres vinduene og settes tilbake til det eieren så (ABA), godtas skrivingen (eieren så de gjeldende verdiene).
- `VisionService.applyRetentionPolicy` har `expected_current` som valgfri parameter for tester og engangskjøringer; eierruten krever alltid forventede verdier.
- Ledger-merkelappen er en samtidighetsvakt, ikke en tilgangsnøkkel: eierport og step-up er uendret.
- «utført» sperrer ikke en ny forespørsel om det samme når raden mangler idempotensnøkkel (`keyless:…`): sperren uten nøkkel oppheves av begge utfall. Med nøkkel svarer samme nøkkel som allerede utført. Dialogen i dashbordet sier dette.
- Et 409-avslag for foreldet ledger-merkelapp revideres; et avslag for foreldede retention-verdier skriver ingen revisjonsrad (ingenting ble endret).

## 5. Rollback

Reverter merge-committen. Ingen data- eller skjemaendring; gamle sider og gamle kallere virker igjen.

## 6. Tester

```
su postgres -s /bin/bash -c 'export HOME=/tmp/pg-home npm_config_manage_package_manager_versions=false PATH=/opt/node22/bin:$PATH; cd <worktree> && timeout -k 5 900 pnpm exec vitest run --maxWorkers=1 \
  modules/tool-gateway/test/wpledgerh1-state-tag-db.test.ts apps/api/test/wpt1-tool-ledger-routes.test.ts apps/api/test/wpg3b-vision-retention-routes.test.ts \
  apps/api/test/secfix32-unresolved-panel-web.test.ts apps/api/test/ui1b-owner-ui-page.test.ts apps/api/test/ui1b-owner-ui-adversarial.test.ts'
```

Systemflytene `PO-04` og `UI-05` (`pnpm test:system`) dekker det samme ende til ende.

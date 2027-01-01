# WP-SECFIX35 - frys dekker alle handlinger for tilkoblingen: runbook

**Status: `WIRED` i api (frys, finans-sveip, Telegram-polling, kameravakt) og worker (frys, nødvarsel); `NOT VERIFIED`.** Kjørt som tester mot embedded Postgres med ekte målvurdering og gateway, og i systemflyten FI-01 (ekte api-prosess), med fakes i leverandørenden. Ingen NAS-kjøring og ingen ekte leverandør. Ingen flagg og ingen migrasjon: en stoppkontroll kan ikke slås av.

**Regelen:** fryser eieren en tilkobling, stopper HVER handling som bruker tilkoblingens credential, uansett hvilket verktøy handlingen ligger under. Dekningen utledes av connector-registeret for hver registrerte verktøydefinisjon (`modules/tool-gateway/src/freeze-coverage.ts`); en ny handling med en tilkoblings referanse er dekket uten å bli nevnt noe sted, og tester feiler når en ny referanse, resolver eller lokal handling i en tilkoblings verktøy ikke er vurdert.

## 1. Hva en frys stopper

| Vei | Hva skjer |
|---|---|
| Verktøykall (`ToolGateway`) | `connector_frozen` før credential leses; samme regel i kontrollen rett før leverandørkallet (kjøres for klasse D og klasse C med pipeline). Gjelder også støtte-svar som sendes med e-posttilkoblingen, den direkte lesingen av et meldingsmål i `comms`, og nøstede kall |
| Finans-sveipene (Stripe, Vipps, bank, kort) | leverandørstegene hoppes over; lokale avviks- og avstemmingssteg kjører. Én logglinje `finance_sweep_vendor_calls_skipped_connector_frozen`. En frys er ikke en feil i kjøringen (dagen bokføres som fullført) |
| Avstemmingen mot regnskapet (Fiken) | `checks.fiken = skipped_connector_frozen`; ingen Fiken-funn lukkes. Kan frysen ikke leses, står det `skipped_freeze_check_failed` (heller ingen funn lukkes) |
| Kamerapollingen mot Home Assistant | stopper når Home Assistant er frosset (begge navnene, `home_assistant` og `home-assistant`) |
| Innkommende Telegram-kommandoer | frys av `telegram` stopper henting; meldingene blir liggende hos Telegram og offset flyttes ikke. Overgangene logges (`telegram_poll_paused_connector_frozen`, `telegram_poll_resumed`) |
| Nødvarselet fra watchdogen og budsjettvarselet for kodejobber | frys av `telegram` stopper begge (`watchdog_alert_delivery_failed` med `watchdog_alert_connector_frozen`, og `claude_budget_alert_delivery_failed`); nytt forsøk i neste runde |

**Når sveipene sjekker:** før hver betaling og refusjon i betalingssynkene, før hvert kall per samtykke, konto og kort, og én gang før regnskapslesingen. Slår frysen til, gjelder den resten av sveipet for den tenanten. En operasjon som allerede er i gang fullføres, også når den selv gjør flere leverandørkall.

Lesingen av frys-tilstanden på disse veiene har en frist på 3 sekunder, og databasen avbryter selv spørringen etter 2 sekunder. Hver sjekk har høyst én utestående lesing per tilkobling, så en hengende lesing samler ikke opp forbindelser. Kan tilstanden ikke leses: sveipene og polleren hopper over leverandørkallet (fail closed; `finance_sweep_freeze_check_failed`, `telegram_poll_failed kind=freeze_check`, og sveipet registrerer feilen så jobben kjøres på nytt). Nødvarselet og budsjettvarselet sendes likevel (nødvarselet finnes for når databasen er nede) og logger `watchdog_alert_freeze_check_failed`.

**Konsekvenser av en Telegram-frys:**

- Nødvarselet fra watchdogen og budsjettvarselet sendes ikke så lenge frysen står.
- Kommandoer sendt til boten under frysen (også `/godkjenn` og `/avvis`) blir liggende hos Telegram og utføres når frysen oppheves. Send ikke noe som ikke skal utføres senere.
- Telegram holder uhentede meldinger bare i en begrenset tid (ikke verifisert her), så kommandoer kan også gå tapt ved en lang frys.

**Finans-verktøyene:** en frys av `finance_stripe`, `finance_vipps` eller `finance_neonomics` stopper også betalingsinnsendingen (`finance.submit_payment_intent`) til den leverandøren. En frys av verktøyet `finance` stopper også regnskapslesingen i avstemmingen (Fiken hører til det verktøyet).

**Delt Google-token:** kalender og Drive bruker samme credential. En frys av `google_calendar` stopper kalenderverktøyet, `google_drive` stopper Drive-verktøyet; et annet verktøy med samme token stoppes av begge.

## 2. Hva en frys IKKE stopper

- **Lokale handlinger** uten leverandørens credential (opprette og lese betalingsintensjoner, avstemme lokale data og lignende). Vil du stoppe et helt verktøy: frys verktøy-id-en (f.eks. `finance`).
- **Det ene unntaket:** `finance_neonomics.revoke_consent` går gjennom under en frys av `neonomics`. Den markerer bare samtykket som tilbakekalt i Jarvis (ingen leverandørkall) og reduserer tilgang. En frys av verktøyet `finance_neonomics` stopper den.
- **Den uavhengige sikkerhetsvarselkanalen:** egen konfigurasjon, ment å virke uten register, gateway og database.
- **Meta Messenger og Instagram** (sending via `comms`): tokenene hører ikke til noen tilkobling i registeret, så det finnes ingen frys-id for dem. Frys verktøyet `comms` for å stoppe dem.
- **Andre leverandører uten egen tilkobling i registeret** (f.eks. Google Kontakter under `comms`, analyse- og plattformhandlingene under `growth`, `gce`, infrastruktur og bil): kan bare fryses med verktøy-id-en (annonsekontoene også med `googleads` og `metaads`).
- **Innkommende webhooks:** signerte hendelser tas imot og registreres lokalt; ingen leverandørkall.
- **Apple Kalender, Påminnelser og Kontakter (DAV-rutene):** har ingen tilkoblings-id og ingen verktøy-id, så de kan ikke fryses. Kill switch og tilbakekall av Apple-referansene stopper dem.
- Modellleverandører (fryses med `model:<leverandør>`), stemmegatewayen (STT/TTS, uendret, se WPSECFIX3), sporing og hemmelighetslager (infrastruktur).
- Kall og sveip-steg som allerede pågår når frysen settes.

Tilbakekall (`revoke_credential`) er uendret av denne pakken.

## 3. Lagrede frys-rader

En frys lagres som verktøy-id eller register-id (`gmail` lagres som `email`, `stripe` som `stripe`), og en lagret rad håndheves under begge former. `owner_controls` viser id-ene, og Integrasjonssenteret viser en tilkobling som frosset uansett hvilken av dem raden står under.

Se etter frys-rader med en register-id (f.eks. `gmail`); de virker på tilkoblingens handlinger.

```sql
SELECT control_target, reason, changed_at FROM owner_control_state WHERE control_kind = 'connector_freeze' ORDER BY 1;
```

Rader du ikke vil ha fjernes i Autoritet-senteret (knapp per rad) eller med `unfreeze_connector`, som fjerner den oppgitte id-en og id-ene en frys av den lagres som. «Gjenoppta» på tilkoblingens kort gjør det samme for id-en raden står under (register-id-en, ellers tilkoblingens eget verktøy-mål). For `stripe`, `vipps`, `neonomics` og `fiken` fjernes da bare register-id-raden: en rad under `finance_stripe`, `finance_vipps`, `finance_neonomics` eller `finance` blir stående, og kortet har ingen knapp for en slik rad alene. Blir det stående rader som kan stoppe tilkoblingen (også delte rader som `finance` og `comms`), lover knappen ikke at handlingene virker igjen; den navngir radene og viser til Autoritet-senteret.

**Kjent grense:** kortets status («PAUSET») og «Pause»-knapp leser bare tilkoblingens egne rader. Står det bare en delt rad (f.eks. `comms` eller `finance`), kan kortet vise tilkoblingen som ikke pauset (og der knappen finnes, tilby «Pause»), selv om noen av handlingene er stoppet. Unntak: `fiken` har ingen egen verktøyrad og viser «PAUSET» (uten knapp) når `finance` er frosset. Autoritet-senteret viser alle lagrede rader.

## 4. Slik tester du på NAS (NOT VERIFIED - ikke kjørt ennå)

Bruk et testmiljø; frys er ekte.

1. Frys `vipps` og be om `finance_vipps.check_credentials` (en ren lesing): forvent `connector_frozen`. Opphev og kjør den igjen.
2. Frys `gmail` og be om et støtte-svar i en testsak: forvent `connector_frozen`. Opphev.
3. Frys `stripe` og se loggen etter neste betalingssynk (kl. 3): linjen `finance_sweep_vendor_calls_skipped_connector_frozen`. Opphev.
4. Frys `telegram`, send `/status` til boten (ingen svar), opphev, og se at svaret kommer.

Merk: den daglige tilkoblingssjekken melder en frosset tilkobling som mislykket test (`connector_frozen`). Det er forventet.

## 5. Tester og vakter

`apps/api/test/wpsecfix35-freeze-coverage.test.ts`: hele verktøyregisteret mot hele connector-registeret (ekte målvurdering, gateway og database), at lagrede mål er uendret, klassifiseringsvakter for referanser, resolvere og lokale handlinger, det ene unntaket og veiene utenom gatewayen. Lærer du en ny tilkobling eller en ny referanse som ikke hører til en tilkobling: testen sier hvilken liste den skal vurderes i. `apps/api/test/wph0-integration-center.test.ts` dekker kortet. Systemflyten FI-01 (`pnpm test:system`) viser i en ekte api-prosess at Telegram-polleren og Stripe-synken stopper ved frys og går igjen etter opphevelse.

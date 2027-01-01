# WP-SECFIX35 - frys dekker alle handlinger for tilkoblingen: runbook

**Status: `WIRED` i api (frys, finans-sveip, Telegram-polling, kameravakt) og worker (frys, nødvarsel); `NOT VERIFIED`.** Kjørt som tester mot embedded Postgres med ekte målvurdering og gateway, og fakes i leverandørenden. Ingen NAS-kjøring og ingen ekte leverandør. Ingen flagg og ingen migrasjon: en stoppkontroll kan ikke slås av.

**Regelen:** fryser eieren en tilkobling, stopper HVER handling som bruker tilkoblingens credential, uansett hvilket verktøy handlingen ligger under. Dekningen utledes av connector-registeret for hver registrerte verktøydefinisjon (`modules/tool-gateway/src/freeze-coverage.ts`); en ny handling med en tilkoblings referanse er dekket uten å bli nevnt noe sted, og tester feiler når en ny referanse, resolver eller lokal handling i en tilkoblings verktøy ikke er vurdert.

## 1. Hva en frys stopper

| Vei | Hva skjer |
|---|---|
| Verktøykall (`ToolGateway`) | `connector_frozen` før credential leses; samme regel i kontrollen rett før leverandørkallet (kjøres for klasse D og klasse C med pipeline). Gjelder også støtte-svar som sendes med e-posttilkoblingen, og nøstede kall |
| Finans-sveipene (Stripe, Vipps, bank, kort) | leverandørstegene hoppes over (sjekkes før hvert steg); lokale avviks- og avstemmingssteg kjører. Én logglinje `finance_sweep_vendor_calls_skipped_connector_frozen`. En frys er ikke en feil i kjøringen |
| Avstemmingen mot regnskapet (Fiken) | `checks.fiken = skipped_connector_frozen`; ingen Fiken-funn lukkes |
| Kamerapollingen mot Home Assistant | stopper når Home Assistant er frosset (begge navnene, `home_assistant` og `home-assistant`) |
| Innkommende Telegram-kommandoer | frys av `telegram` stopper henting; meldingene blir liggende hos Telegram og offset flyttes ikke |
| Nødvarselet fra watchdogen (også budsjettvarselet for kodejobber) | frys av `telegram` stopper det (`watchdog_alert_delivery_failed` med `watchdog_alert_connector_frozen`, nytt forsøk ved neste tikk) |

Kan frys-tilstanden ikke leses: sveipene og polleren hopper over leverandørkallet (fail closed; `finance_sweep_freeze_check_failed`, `telegram_poll_failed kind=freeze_check`, og sveipet registrerer feilen så jobben kjøres på nytt). Nødvarselet sendes likevel (det finnes for når databasen er nede) og logger `watchdog_alert_freeze_check_failed`.

**Delt Google-token:** kalender og Drive bruker samme credential. En frys av `google_calendar` stopper kalenderverktøyet, `google_drive` stopper Drive-verktøyet; et annet verktøy med samme token stoppes av begge.

## 2. Hva en frys IKKE stopper

- **Lokale handlinger** uten leverandørens credential (opprette og lese betalingsintensjoner, avstemme lokale data og lignende). Vil du stoppe et helt verktøy: frys verktøy-id-en (f.eks. `finance`).
- **Det ene unntaket:** `finance_neonomics.revoke_consent` går gjennom under en frys av `neonomics`. Den markerer bare samtykket som tilbakekalt i Jarvis (ingen leverandørkall) og reduserer tilgang. En frys av verktøyet `finance_neonomics` stopper den.
- **Den uavhengige sikkerhetsvarselkanalen:** egen konfigurasjon, ment å virke uten register, gateway og database.
- **Meta Messenger og Instagram** (sending via `comms`): tokenene hører ikke til noen tilkobling i registeret, så det finnes ingen frys-id for dem. Frys verktøyet `comms` for å stoppe dem.
- **Innkommende webhooks:** signerte hendelser tas imot og registreres lokalt; ingen leverandørkall.
- **Apple Kalender, Påminnelser og Kontakter (DAV-rutene):** har ingen tilkoblings-id og ingen verktøy-id, så de kan ikke fryses. Kill switch og tilbakekall av Apple-referansene stopper dem.
- Modellleverandører (fryses med `model:<leverandør>`), stemmegatewayen (STT/TTS, uendret, se WPSECFIX3), sporing og hemmelighetslager (infrastruktur).
- Kall og sveip-steg som allerede pågår når frysen settes.

Tilbakekall (`revoke_credential`) er uendret av denne pakken.

## 3. Hva som lagres (uendret)

Målvurderingen skriver nøyaktig de samme id-ene som før (`gmail` lagres som `email`, finans-tilkoblingene som register-id-en). Det nye er håndhevelsen: en lagret frys treffer flere handlinger. Id-en kan vises som før i `owner_controls`.

**Før utrulling:** se etter eldre frys-rader. En rad med en register-id som ingen tidligere leste (f.eks. en rå `gmail`-rad fra før målvurderingene) får nå virkning.

```sql
SELECT control_target, reason, changed_at FROM owner_control_state WHERE control_kind = 'connector_freeze' ORDER BY 1;
```

Rader du ikke vil ha fjernes med `unfreeze_connector` (fjerner både den rå id-en og de oversatte).

## 4. Slik tester du på NAS (NOT VERIFIED - ikke kjørt ennå)

Bruk et testmiljø; frys er ekte.

1. Frys `vipps` og be om `finance_vipps.check_credentials` (en ren lesing): forvent `connector_frozen`. Opphev og kjør den igjen.
2. Frys `gmail` og be om et støtte-svar i en testsak: forvent `connector_frozen`. Opphev.
3. Frys `stripe` og se loggen etter neste betalingssynk (kl. 3): linjen `finance_sweep_vendor_calls_skipped_connector_frozen`. Opphev.
4. Frys `telegram`, send `/status` til boten (ingen svar), opphev, og se at svaret kommer.

Merk: den daglige tilkoblingssjekken melder en frosset tilkobling som mislykket test (`connector_frozen`). Det er forventet.

## 5. Tester og vakter

`apps/api/test/wpsecfix35-freeze-coverage.test.ts`: hele verktøyregisteret mot hele connector-registeret (ekte målvurdering, gateway og database), at lagrede mål er uendret, klassifiseringsvakter for referanser, resolvere og lokale handlinger, det ene unntaket og veiene utenom gatewayen. Lærer du en ny tilkobling eller en ny referanse som ikke hører til en tilkobling: testen sier hvilken liste den skal vurderes i.

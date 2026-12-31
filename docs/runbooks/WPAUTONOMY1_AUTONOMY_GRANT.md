# WP-AUTONOMY1: opprette, erstatte og gjenopprette autonomi-bindinger

Status: `DORMANT` (AV som standard). Bevist i test (`apps/api/test/wpautonomy1-grant-db.test.ts` og `wpautonomy1-wiring.test.ts`, `modules/situations/test/wpautonomy1-grant-guard.test.ts` og `wpautonomy1-rules.test.ts`, `modules/executive/test/wpautonomy1-readback.test.ts`, systemflyten `modules/system/test/flows/policy/po-07.flow.test.ts`); `NOT VERIFIED` på NAS.

## 1. Hva er bygget

To eier-handlinger på `POST /executive/mutate` bak flagget `JARVIS_CONTROL_AUTONOMY_GRANT`, symmetriske med tilbakekallet (`revoke_autonomy_binding`):

| Handling | Parametre | Virkning |
|---|---|---|
| `set_autonomy_binding` | `domain`, `tool_id`, `action`; valgfritt `parameters`, `enabled`, `max_acts_per_day` (1-500), `expires_at` (tidspunkt eller `null`), `rule`, `category`. Tidspunkt, `rule` og `category` kun når `JARVIS_SITUATION_SIGNALS=on` (ellers avslås kallet uten å skrive); `expires_at: null` (uten utløp) virker alltid | Oppretter eller erstatter bindingen for (rom, domene, skop) |
| `restore_autonomy_binding` | `domain` | Gjenoppretter det SISTE tilbakekallet for domenet i eget minnerom, slik bindingene sto (handling, parametre, av/på, skop, utløp, døgntak og dagens forbruk) |

Begge er klasse C (step-up, 10 kall/min) og gis kun til eieren fra en skriftlig eierflate (`web`, `desktop`, `api`, `mobile`). Delegater, tale, Telegram og klokke nektes. Modellbetjente turer nektes i koden, både i `executive`- og i `situations`-verktøyene (`autonomy_grant_model_origin_denied`). Motoren krever i tillegg selv en betrodd eier-identitet, så også `situations.set_autonomy_policy` er under de samme reglene når flagget er på.

### 1.1 Regler for en binding

* Målet må være erklært `autonomy_bindable` og ha risikoklasse A eller B. Parametrene (med plassholderne fylt ut) må passere målets eget skjema, og `tenant_id`/`person_id` må være eierens egne. Ukjent verktøy, ukjent felt eller feil type avslås uten skriving.
* `owner_person_id` i parametrene (den oppfølgingen tildeles) må være et brukbart medlem (aktivt, innenfor gyldighetstiden) av bindingens tenant, ved opprettelse, erstatning og gjenoppretting (`owner_not_in_tenant`). Medlemskapet kontrolleres ikke på nytt ved utførelsen.
* **Domenenavn** har 1-100 tegn og verken blanktegn, kontrolltegn eller formateringstegn. Regelen gjelder skriving av ny tilstand (`set_autonomy_binding`, `restore_autonomy_binding`, `pause_domain` og de tilsvarende `situations`-verktøyene og motoren). Fjerning (tilbakekall, `clear_autonomy_policy`, gjenopptak) avvises aldri på navnet. Vokabularet er ellers ÅPENT (domener kommer fra signaler og situasjoner): et ukjent, men gyldig navn godtas; bindingen gjør ingenting før det finnes situasjoner i domenet, og den vises i senteret som alle andre.
* **Erstatning** (samme rom, domene og skop): utelatt `enabled` og `expires_at` ARVES fra bindingen som erstattes; en eksplisitt verdi vinner, og `expires_at: null` fjerner utløpet. Er det arvede utløpet passert, avslås kallet (`expiry_passed_give_new_or_null`): gi en ny utløpstid eller `null`. Utelatt `max_acts_per_day` beholdes (ny binding: standard 10). `parameters` tas alltid fra kallet (utelatt = ingen parametre).
* Revisjonsraden `autonomy_binding.granted` (før-bilde eller `null`, og etter-bilde) skrives i SAMME transaksjon som bindingen. Svikter revisjonen, skrives ingenting. Svaret gjentar aldri parametrene.
* **Tilbakelesing:** raden leses tilbake før svaret gis, rett fra motoren (den deler ikke rate-grense med eierens egne list-kall). Et lykket svar har `verified: true`. Er skrivingen utført, men tilbakelesingen ikke lot seg gjøre, er svaret fortsatt `ok` med `verified: false`, `unverified_reason` og teksten «Skrevet, men ikke verifisert»: kontroller bindingen i Autoritet-senteret. `autonomy_readback_mismatch` betyr at tilbakelesingen viste noe annet enn det som ble skrevet (for eksempel en samtidig endring): kontroller i senteret.
* **Gjenoppretting** er alt eller ingenting. Den krever at domenet ikke har bindinger (identiske bindinger betyr «allerede gjenopprettet», ingen endring), prøver hver binding mot de samme vaktene som en ny, og skriver `autonomy_binding.restored` med kilderadens `audit_id`. Et før-bilde med hemmelighetslignende verdier, avkortet innhold eller feil fingeravtrykk kan ikke gjenopprettes (`image_incomplete`); gi bindingen på nytt med `set_autonomy_binding`.
* Tilbakekallets revisjonsrad kan gjenopprettes i 365 dager. Kontrollsenteret «Autoritet» viser tilbakekallede domener (uten bindinger) i 90 dager med knappen «Gjenopprett autonomi» (aldri fra eller for `health`-rommet). Teksten på knappen sier fra når gjenopprettingen ikke gir utførelse med en gang (avslått, utløpt, pauset, oppbrukt døgnkvote eller aktiv kill switch; kill switch avviser selve gjenopprettingen). Kan en binding i bildet ikke lenger bindes til autonom utførelse, tilbys ingen knapp.

### 1.2 Fjerning som utvider autonomien (gjelder uavhengig av flaggene)

`situations.clear_autonomy_policy` med `rule` eller `category` kan gjøre autonomien VIDERE: fjernes et unntak, tar en bredere binding over. Står det en bredere binding over den fjernede (den domenebrede, eller for en regelbinding regelens kategoribinding), regnes fjerningen ALLTID som utvidelse, også når den brede er avslått eller utløpt (den kan slås på igjen). Uten bredere binding utføres ingenting etter fjerningen. En utvidende fjerning krever samme myndighet som å gi: eieren selv, ikke delegat, ikke et modellbetjent kall, og step-up (enhetssignert økt fra en skriftlig eierflate) når `JARVIS_STEPUP_CHANNEL_BINDING=enforce`. Avslaget er `widening_refused:<årsak>` og ingenting slettes. Domenebredt tilbakekall og innsnevrende fjerninger nektes aldri.

### 1.3 Hva `memory_space` i parametrene får lov til

Parametrene bestemmer hvor handlingen skriver: `business.create_followup` og `business.assign_open_loop` bruker `parameters.memory_space` (standard `business`) innenfor bindingens tenant, og alle minnerom kan navngis, også `health`. Bindingens eget rom velger bare hvilke situasjoner som utløser handlingen. Kun identifikatorer kan settes inn fra situasjonen (`situation_id`, `source_open_loop_id`, `domain`, `detection_key`). Eieren velger rommet uttrykkelig når bindingen gis.

### 1.4 Når domenet er opptatt

Eierens kommandoer deler domenelåsen med auto-ACT. Verktøyfristen på 10 sekunder avbryter ikke arbeidet bak kallet, så de to retningene behandles ulikt:

* **Det som utvider** (binding, gjenoppretting, gjenopptak, frigjøring av en fastlåst claim og fjerning av et unntak) venter høyst 5 sekunder og committer ikke senere enn 8 sekunder etter at kallet startet. Går det ikke, svarer det «ikke utført, prøv igjen» og ingenting skrives. Venter skrivingen på noe annet enn domenelåsen, kan verktøyfristen gå først («uavklart»); den rulles da likevel tilbake.
* **Bremser** (pause, domenebredt tilbakekall, innsnevrende fjerning og en `set` som bare strammer inn: `enabled: false`, eller samme handling og parametre med lavere eller likt tak og tidligere eller likt utløp) venter til de får låsen og lander også etter verktøyfristen. Svaret er da «uavklart utfall» (`409 outcome_unconfirmed`), aldri «ikke utført»: se i kontrollsenteret når domenet er ledig. En brems som venter, går tapt om api-prosessen stopper.

Motorens egne veier venter som før. Må autonomien stanses med en gang mens et domene er opptatt, bruk kill switch (den tar ingen domenelås).

## 2. Forutsetning (bindende)

`JARVIS_CONTROL_AUTONOMY_GRANT` krever `JARVIS_CONTROL_AUTONOMY_REVOKE=on` og kanalbindingen: sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce`. Uten `enforce` har flagget INGEN effekt (handlingene og knappen finnes ikke), og årsaken `stepup_binding_not_enforced` vises i `/infra/status`, Telegram-`/status` og oppstartsloggen. Det gamle forbeholdet om at kanalen er en påstand fra klienten er lukket av WP-S1 (`docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md`); hele rekken er `NOT VERIFIED` på NAS.

I `enforce` uten `REVOKE=on` nekter api å starte (`JARVIS_CONTROL_AUTONOMY_GRANT=on krever JARVIS_CONTROL_AUTONOMY_REVOKE=on`): det som kan gis, skal kunne trekkes tilbake i samme flate. Med GRANT av (REVOKE på) er tilbakekallets revisjonsrad, tekster og knapp uendret fra før flagget fantes (kun regelen i §1.2 gjelder i tillegg).

## 3. Aktivering

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST (se WPS1-runbooken §7), deretter `JARVIS_CONTROL_AUTONOMY_REVOKE=on` og `JARVIS_CONTROL_AUTONOMY_GRANT=on`, og start api på nytt. Kun den eksakte verdien `on` slår på.
2. Kontroller at `stepup_binding.blocked` i `/infra/status` er tom for gruppen `autonomy_grant`.
3. Gi en binding i sandbox/test-domene: `set_autonomy_binding` med `tool_id`, `action` og parametre, se den i Autoritet-senteret, tilbakekall den og trykk «Gjenopprett autonomi».

### 3.1 Eksisterende bindinger med ugyldig domenenavn

Autoritet-senteret viser slike rader som varselet «Ugyldig domenenavn» (tegn som ikke synes skrives ut som `<U+XXXX>`) med en knapp som tilbakekaller dem (kun for rader i øktas rom med navn på høyst 100 tegn; ellers `situations.clear_autonomy_policy` i rommet de ligger i). En pause med ugyldig navn vises tilsvarende med en gjenoppta-knapp. Tilbakekall med ugyldig navn kan ikke gjenopprettes; gi bindingen på nytt med et gyldig navn.

## 4. Rollback

Slå av `JARVIS_CONTROL_AUTONOMY_GRANT`. Handlingene og knappen forsvinner, og `situations.set_autonomy_policy` virker som før (reglene i §1.2 og domenenavn-regelen gjelder fortsatt). Eksisterende bindinger og revisjonsrader beholdes; en uønsket binding fjernes med tilbakekallet (`revoke_autonomy_binding`).

## 5. Kjente begrensninger (`PARTIAL`, `DEFERRED`, `NOT VERIFIED`)

* `NOT VERIFIED`: ikke kjørt på NAS eller mot en ekte klient.
* Fire ventende bremser på ett opptatt domene kan fylle alle låseplassene: andre bremser (også `pause_all`) venter da til låsen slippes, og utvidelser får «ikke utført». Ingen brems forkastes.
* En NY, strengere regelbinding under en bred regnes forsiktig som utvidelse: den har eierfristen (§1.4), ikke bremsens venting.
* 8-sekundersfristen for utvidelser regnes fra situasjonstjenesten kalles. Går kallet via executive og verktøyporten venter lenge på en mettet databasepool før det, kan en utvidelse fortsatt bli skrevet etter at eieren har fått «uavklart utfall» (`PARTIAL`, ikke prøvd). Kontroller da bindingen i kontrollsenteret.
* Autoritet-senterets tilbakekallingsknapp fjerner ALLE bindinger i domenet. Én enkelt skopet binding kan slås av med `set_autonomy_binding` og `enabled: false` for samme skop, eller fjernes alene med `situations.clear_autonomy_policy` (se §1.2; krever `JARVIS_SITUATION_SIGNALS=on`).
* `memory_space` i parametrene er ikke begrenset til bindingens eget rom (§1.3).
* Et tilbakekall gjort av en eldre versjon (før fingeravtrykket i før-bildet) kan ikke gjenopprettes; gi bindingen på nytt.
* Gjenopprettingen er per (rom, domene) og tar det SISTE tilbakekallet; eldre tilbakekall gjenopprettes ikke.
* Grunnlaget er revisjonsraden fra tilbakekallet, som skrives når `JARVIS_CONTROL_AUTONOMY_REVOKE=on`. Slettinger gjort mens flagget var av er ikke registrert; da gjelder det siste REGISTRERTE tilbakekallet.

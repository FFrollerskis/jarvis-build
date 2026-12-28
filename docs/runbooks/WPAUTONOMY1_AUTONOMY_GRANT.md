# WP-AUTONOMY1: opprette, erstatte og gjenopprette autonomi-bindinger

Status: `DORMANT` (AV som standard). Bevist i test (`apps/api/test/wpautonomy1-grant-db.test.ts` og `wpautonomy1-wiring.test.ts`, `modules/situations/test/wpautonomy1-grant-guard.test.ts`, `modules/executive/test/wpautonomy1-readback.test.ts`, systemflyten `modules/system/test/flows/policy/po-07.flow.test.ts`); `NOT VERIFIED` på NAS.

## 1. Hva er bygget

To eier-handlinger på `POST /executive/mutate` bak flagget `JARVIS_CONTROL_AUTONOMY_GRANT`, symmetriske med tilbakekallet (`revoke_autonomy_binding`):

| Handling | Parametre | Virkning |
|---|---|---|
| `set_autonomy_binding` | `domain`, `tool_id`, `action`; valgfritt `parameters`, `enabled`, `max_acts_per_day` (1-500); `expires_at`, `rule`, `category` kun når `JARVIS_SITUATION_SIGNALS=on` (ellers avslås kallet uten å skrive) | Oppretter eller erstatter bindingen for (rom, domene, skop) |
| `restore_autonomy_binding` | `domain` | Gjenoppretter det SISTE tilbakekallet for domenet i eget minnerom, slik bindingene sto (handling, parametre, av/på, skop, utløp, døgntak og dagens forbruk) |

Begge er klasse C (step-up, 10 kall/min) og gis kun til eieren fra en skriftlig eierflate (`web`, `desktop`, `api`, `mobile`). Delegater, tale, Telegram, klokke og modellbetjente turer nektes. Motoren krever i tillegg selv en betrodd eier-identitet, så også `situations.set_autonomy_policy` er under de samme reglene når flagget er på.

Regler for en binding:

* Målet må være erklært `autonomy_bindable` og ha risikoklasse A eller B. Parametrene (med plassholderne fylt ut) må passere målets eget skjema, og `tenant_id`/`person_id` må være eierens egne. Ukjent verktøy, ukjent felt eller feil type avslås uten skriving.
* Revisjonsraden `autonomy_binding.granted` (før-bilde eller `null`, og etter-bilde) skrives i SAMME transaksjon som bindingen. Svikter revisjonen, skrives ingenting. Raden leses tilbake før svaret gis, og svaret gjentar aldri parametrene.
* Gjenoppretting er alt eller ingenting. Den krever at domenet ikke har bindinger (identiske bindinger betyr «allerede gjenopprettet», ingen endring) og skriver `autonomy_binding.restored` med kilderadens `audit_id`. Et før-bilde med hemmelighetslignende verdier, avkortet innhold eller feil fingeravtrykk kan ikke gjenopprettes (`image_incomplete`); gi bindingen på nytt med `set_autonomy_binding`.
* Tilbakekallets revisjonsrad kan gjenopprettes i 365 dager. Kontrollsenteret «Autoritet» viser tilbakekallede domener (uten bindinger) i 90 dager med knappen «Gjenopprett autonomi».

## 2. Forutsetning (bindende)

`JARVIS_CONTROL_AUTONOMY_GRANT` krever `JARVIS_CONTROL_AUTONOMY_REVOKE=on` og kanalbindingen: sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce`. Uten `enforce` har flagget INGEN effekt (handlingene og knappen finnes ikke), og årsaken `stepup_binding_not_enforced` vises i `/infra/status`, Telegram-`/status` og oppstartsloggen. Det gamle forbeholdet om at kanalen er en påstand fra klienten er lukket av WP-S1 (`docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md`); hele rekken er `NOT VERIFIED` på NAS.

## 3. Aktivering

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST (se WPS1-runbooken §7), deretter `JARVIS_CONTROL_AUTONOMY_REVOKE=on` og `JARVIS_CONTROL_AUTONOMY_GRANT=on`, og start api på nytt. Kun den eksakte verdien `on` slår på.
2. Kontroller at `stepup_binding.blocked` i `/infra/status` er tom for gruppen `autonomy_grant`.
3. Gi en binding i sandbox/test-domene: `set_autonomy_binding` med `tool_id`, `action` og parametre, se den i Autoritet-senteret, tilbakekall den og trykk «Gjenopprett autonomi».

## 4. Rollback

Slå av `JARVIS_CONTROL_AUTONOMY_GRANT`. Handlingene og knappen forsvinner, og `situations.set_autonomy_policy` virker som før. Eksisterende bindinger og revisjonsrader beholdes; en uønsket binding fjernes med tilbakekallet (`revoke_autonomy_binding`).

## 5. Kjente begrensninger (`PARTIAL`, `DEFERRED`, `NOT VERIFIED`)

* `NOT VERIFIED`: ikke kjørt på NAS eller mot en ekte klient.
* Autoritet-senterets tilbakekallingsknapp fjerner ALLE bindinger i domenet. Én enkelt skopet binding kan slås av med `set_autonomy_binding` og `enabled: false` for samme skop (krever `JARVIS_SITUATION_SIGNALS=on`), men ikke slettes alene gjennom produktet.
* Et tilbakekall gjort av en eldre versjon (før fingeravtrykket i før-bildet) kan ikke gjenopprettes; gi bindingen på nytt.
* Gjenopprettingen er per (rom, domene) og tar det SISTE tilbakekallet; eldre tilbakekall gjenopprettes ikke.
* Grunnlaget er revisjonsraden fra tilbakekallet, som skrives når `JARVIS_CONTROL_AUTONOMY_REVOKE=on`. Slettinger gjort mens flagget var av er ikke registrert; da gjelder det siste REGISTRERTE tilbakekallet.

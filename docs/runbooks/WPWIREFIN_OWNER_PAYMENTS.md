# WP-WIRE-FIN: eierens betalingsflyt ende til ende

Status: `DORMANT` (AV som standard) og `NOT VERIFIED` på NAS. Bevist i test: `modules/system/test/flows/finance/fi-01.flow.test.ts` (ekte api-prosess, Stripe-fake) og `fi-03.flow.test.ts` (delbevis).

## 1. Hva er bygget

Tre hull mellom eierens betaling og de eksisterende finansdelene, alle bak `JARVIS_FINANCE_OWNER_PAYMENTS`:

1. **Opprette betalingsintensjon:** `POST /finance/actions` med `action: "create_payment_intent"` (kun eier, kun web-kanalen, step-up). Bruker den eksisterende `finance.create_payment_intent` i ToolGateway og lager kun et utkast. Ingenting sendes til leverandøren.
2. **Daglige finansjobber:** synk (Stripe, Vipps, Neonomics, Wallester), utgiftssveip og avstemming tar også eierens tenant (`kind = 'person'`), ikke bare bedriftstenanter. Avstemmingen av eierens tenant hopper over Fiken-delen (`checks.fiken = skipped_no_tenant_binding`).
3. **Chat og bekreftelse finner intensjonen:** refusjon, trekk, kansellering og bankoppfriskning bedt om i chatten slår opp intensjonen i eierens egne rom (øktens rom, `business`, `personal`) FØR bekreftelseskortet lages. En økt i `guest`-, `shared`- eller `health`-rommet slår aldri opp i `business` eller `personal`.

Uten flagget er alt som før: handlingen `create_payment_intent` finnes ikke (`action_not_allowed`), jobbene tar kun bedriftstenanter, og chatten binder øktens rom. To regler gjelder likevel alltid, også uten flagget: leverandørbindingen ved opprettelse (§2) og kravet om todesimalvaluta (§3).

## 2. Forutsetning (bindende)

Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØR `JARVIS_FINANCE_OWNER_PAYMENTS=on`: flagget er bundet til step-up-kanalbindingen (gruppen `finance_owner_payments`, `docs/runbooks/WPS1_STEPUP_CHANNEL_BINDING.md` §3). Uten `enforce` har det INGEN effekt, og årsaken `stepup_binding_not_enforced` vises i `/infra/status`, Telegram-`/status` og oppstartsloggen. Forbeholdet om at kanalen var påstått av klienten er lukket av WP-S1, men `enforce` er `DORMANT` og `NOT VERIFIED` på NAS-en (rekkefølge og aksepttest i WPS1-runbooken §7).

**Leverandørbinding:** leverandøren må være knyttet til eierens tenant (`JARVIS_STRIPE_TENANT_ID`, `JARVIS_VIPPS_TENANT_ID`, `JARVIS_NEONOMICS_TENANT_ID`). Peker variabelen på en annen tenant (for eksempel virksomheten), er eierbetalinger ikke tilgjengelige for den leverandøren: opprettelsen svarer 409 `provider_unavailable` / `provider_not_bound_to_tenant`, og ingen rad lages. Regelen gjelder alle som oppretter (eierruten og verktøyveien), også uten flagget. Er variabelen usatt, nektes ikke opprettelsen, men leverandørens webhooks avvises. Innsendingen kontrollerer ikke bindingen på nytt (uendret): endrer du en tenant-variabel, gå gjennom utkastene for den leverandøren før du sender inn (oppfølger: WIRE-FIN2).

## 3. Autoritet og grenser

* **Opprettelse:** kun den autentiserte eieren (person og tenant, aldri delegat), kun kanalen `web` (desktop, mobil, API, tale og Telegram får 403), kun signert enhetsøkt. Modellen har ingen vei: `finance` er forbudt på modellflaten, og ruten tar aldri `tenant_id`, rom eller eier fra klienten.
* **Validering:** beløp i øre (1 til 1 000 000 000), valuta (kun `NOK`, `SEK`, `DKK`, `EUR`, `USD`, `GBP`, `CHF`, ellers `currency_invalid`), mottaker og formål uten usynlige tegn, leverandør (`stripe`, `vipps`, `neonomics`; `fiken` avvises med `provider_fiken_not_available`), konto og idempotensnøkkel (8 til 100 tegn). Alle er påkrevd; ingen stille standardverdier.
* **Idempotens:** samme nøkkel og samme parametre gir samme intensjon; samme nøkkel med andre parametre gir 409 `idempotency_conflict` og ingen ny rad.
* **Nødbrems og frys:** global nødbrems og fryst `finance` stopper opprettelsen FØR noe skrives. Finansens egen nødbryter stopper innsendingen (forhåndsvisning og forespørsel nekter), ikke utkastet, for et utkast sender ingenting.
* **Valutaer:** kun valutaer med to desimaler. Domenet (`createPaymentIntent`) avviser andre for alle kallere, og klasse D-preflight nekter en eksisterende intensjon eller refusjon/capture med annen valuta (`currency_not_supported`), så intet kort eller varsel viser et beløp i feil skala. Null- og tredesimalvalutaer (JPY, ISK, KWD, BHD m.fl.) er `DEFERRED`; andre todesimalvalutaer legges til i `SUPPORTED_PAYMENT_CURRENCIES` ved behov.
* **Idempotensnøkkel fra et annet rom:** nøkkelen er unik per tenant; finnes den bare i et rom kallet ikke ser, gir det `idempotency_conflict`.
* **Innsending er uendret:** klasse D med bundet, engangs bekreftelse og step-up (`docs/runbooks/FINANCE_D_CHAIN.md`). Ingen ny vei forbi Policy Gateway eller Finance Gateway.
* **Chat-oppslaget:** kun for eieren med signert økt fra en eier-kanal, aldri i delegerte jobber, aldri utover eierens egen tenant og de tre rommene, og aldri fra `guest`, `shared` eller `health`. Ukjent eller fremmed id gir ingen bekreftelse og en tydelig melding.

## 4. Aktivering (NAS, `NOT VERIFIED`)

1. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST (WPS1-runbooken §7) og deretter `JARVIS_FINANCE_OWNER_PAYMENTS=on`, og start api-containeren på nytt.
2. Sjekk `/infra/status`: `stepup_binding.blocked` skal ikke liste `JARVIS_FINANCE_OWNER_PAYMENTS`.
3. Lag et lite utkast fra en web-økt, forhåndsvis innsendingen, og avslå bekreftelsen.
4. Test innsending mot leverandørens sandkasse før ekte penger (leverandør-credentials: `docs/runbooks/FINANCE_D_CHAIN.md` §5).

Opprettelsen (web-kanalen, signert enhetsøkt):

```
POST /finance/actions
{ "grant_token": "<grant>", "action": "create_payment_intent",
  "parameters": { "idempotency_key": "<unik, minst 8 tegn>", "purpose": "<formål>", "amount_ore": 12500, "currency": "NOK",
                  "vendor_name": "<mottaker>", "provider": "stripe", "account_code": "<konto>" } }
-> 200 { ok: true, data: { payment_intent_id: "fin-pi-...", state: "draft", ... } }
```

Valgfritt: `counter_account_code`, `vendor_provider_ref`, `vendor_id`.

## 5. Rollback

Sett `JARVIS_FINANCE_OWNER_PAYMENTS=off` (eller fjern linjen) og start api-containeren på nytt. Allerede opprettede utkast blir liggende og kan fortsatt sendes via klasse D (det gjaldt også før). Ingen migrasjon å angre.

## 6. Kjente hull (`PARTIAL` / `NOT VERIFIED`)

* Vipps-, Neonomics- og Wallester-innsending og -synk er ikke bevist mot noen fake eller ekte leverandør.
* Fiken for eierens tenant: `DEFERRED`. Fiken-legitimasjonen er global og ikke bundet til en tenant, så eierens bilag kan ikke avstemmes adskilt fra bedriftens. Krever en egen tenant-binding før eierruten kan godta `fiken` og avstemmingen av eierens tenant kan ta Fiken-delen. Bedriftstenantene er uendret.
* Rådets forslagsvei (`JARVIS_COUNCIL_PROPOSALS`) og lese-verktøyene slår ikke opp intensjonen på tvers av rom.
* Ingen knapp i dashbordet for opprettelse; eieren kaller ruten fra egen klient.
* Chatten kan ikke liste intensjoner (`finance` er forbudt på modellflaten); eieren må oppgi id-en.
* Utgiftssveipet for eierens tenant teller tenantens modellkostnad på samme måte som for en bedrift.
* Null- og tredesimalvalutaer: `DEFERRED` (avvises). Avstemmingsrapportens tekster deler fortsatt på 100 (kun rapport, ikke et godkjenningskort) og kan vise feil skala for et leverandørsvar i en slik valuta.

# WPMC10: org-bundet finansgateway (del a: org-budsjett)

Gjelder pakken WP-MC10 del a. Budsjettet er **DORMANT**: uten `JARVIS_MC_FINANCE_ORG` er oppførselen som før (unntaket er den strengere lokale avbrytelsen i punkt 2). Budsjettet er en grense eieren selv publiserer; det tar ikke fra eieren noen kapabilitet.

## 1. Status og omfang

| Del | Innhold | Status |
| --- | --- | --- |
| a | Kontrakt, tabell `finance_budgets` (migrasjon 178), evaluator og håndheving i finanskjeden, eier-CLI, flagg og kobling i api og worker | WIRED bak flagget (DORMANT) |
| b | Org-bundne finans-credentials og domenevakt | NOT_BUILT i del a |
| c | Andre enhet ved ny mottaker, finanspolicy og finanssignaler til hendelsesplanet | NOT_BUILT i del a (signalporten finnes, kun loggline) |

Budsjettet er **ikke en ny pengeport**: det ligger inne i den eksisterende kjeden (forhåndslesingen `finance.check_submit_payment_intent` og reservasjonen i `submitPaymentIntent`). `modules/tool-gateway/src/gateway.ts` og klasse D-pipelinen er urørt.

## 2. Hva som er koblet, og hva som ikke er det

Koblet:

- `apps/api/src/finance-org-wiring.ts` leser flagget én gang pr prosess; `apps/api/src/main.ts` og `apps/api/src/worker-main.ts` sprer `serviceOptions` inn som siste argument til `FinanceService`.
- `modules/finance/src/service.ts`: preflighten får blokken `checks.org_finance` (kun når flagget er på og intensjonen kan sendes); reservasjonen kjører den autoritative sjekken.
- `modules/tool-gateway/src/finance-class-d.ts`: valideringen avviser kun `deny`.
- Eier-CLI: `apps/api/src/finance-budget-cli.ts`, `apps/api/src/finance-budget-main.ts`, `ops/nas/finance-budget.sh`.

**Uavhengig av flagget:** den generiske `finance.cancel_payment_intent` er KUN lokal (ingenting gjøres hos leverandøren) og tillates for:

- et utkast som aldri er forsøkt sendt;
- en bekreftet betaling leverandøren selv har meldt avsluttet (`canceled`, `CANC`, `RJCT`, `CANCELLED`, `TERMINATED`, `EXPIRED`, `ABORTED`; Vipps-captures stopper likevel);
- en bekreftet Fiken-postering: Fiken melder ingen sluttstatus, bilaget består og håndteres i Fiken, og raden teller fortsatt i budsjettet;
- en Stripe/Vipps-betaling med ukjent utfall og uten leverandørreferanse (utkast, eller reservert uten svar, WPFINFIX1), ETTER nytt-forsøk-vinduet (23 t fra første forsøk): hendelsen sier at utfallet er ukjent og må kontrolleres hos leverandøren, og flagget beholdes.

Alt annet avvises (`kan_ikke_avbryte: ...`), blant annet sendt/reservert innenfor vinduet, ukjent utfall ellers og motstridende leverandørmelding. Gjentatt avbrytelse av en kansellert intensjon gjør ingenting. `finance_vipps.cancel_payment` følger de samme reglene når intensjonen ikke har leverandørreferanse; med referanse avbrytes den hos leverandøren.

Skript som bygger `FinanceService` uten porten (`modules/finance/scripts/*-live.ts`, `modules/finance/scripts/stripe-real-payment-acceptance.ts`, `modules/executive/scripts/d174-executive-control-surface-live.ts`) håndhever ikke budsjettet: de er manuelle verifiseringsskript, ikke produksjonsveier.

Ikke koblet (se punkt 11): refusjoner og capture (et budsjett stanser dem aldri), Wallester-kort, annonsebudsjett, AI-/modellforbruk, eksterne utgiftsregistreringer, BU-budsjett, ruter og UI.

## 3. Flagg og oppstart

`JARVIS_MC_FINANCE_ORG`: `off` (standard; tom eller usatt = off), `observe` eller `enforce`. Eksakt streng. En ukjent verdi stopper api OG worker (kode 1); loggen har kun koden, aldri verdien. PÅ krever migrasjon 178 (oppstarten sjekker).

| Modus | api | worker |
| --- | --- | --- |
| `off` | ingen probe, ingen ny spørring, blokk, lås, revisjon eller signal (identisk med forrige versjon, bortsett fra avbrytelsen i punkt 2) | som api |
| `observe` | probe av migrasjon 178; preflighten viser `would_deny`; reservasjonen vurderer, tar org-låsen og skriver `finance_org.would_deny`; utfallet endres aldri | som api |
| `enforce` | probe; preflighten og reservasjonen nekter | som api |

Oppstartslinjer:

- `mc_finance_org_enabled` (modus og rolle)
- `mc_finance_org_config_invalid_refusing_to_start` (ukjent verdi; problemkoden `finance_org_mode_invalid`)
- `mc_finance_org_startup_failed_refusing_to_start` (migrasjon 178 mangler eller leserettigheten er borte; kun SQLSTATE-koden)

Effektiv modus vises sammen med de andre vernebryterne (`apps/api/src/guard-modes.ts`): `invalid` ved en ukjent verdi.

## 4. Budsjettmodellen

Tabellen `finance_budgets` (migrasjon 178, `modules/core/src/db/migrations/178_finance_budgets.sql`) er versjonert og append-only: en endring er en ny versjon, aldri en UPDATE. Runtime-rollen har kun SELECT; kun admin (CLI-en) kan skrive. RLS med FORCE og WITH CHECK pr tenant.

| Felt | Betydning |
| --- | --- |
| `tenant_id`, `budget_id`, `version` | org, navn (`a-z0-9_-`), versjon (hullfri) |
| `business_unit_id` | alltid NULL fra CLI-en (se punkt 11); en aktiv BU-rad nekter alt i enforce |
| `provider` | NULL = alle utbetalingsleverandører; ellers `fiken` eller `neonomics`. CLI-en avviser `stripe` og `vipps` (innkreving, se punkt 6); tabellen tillater alle fire |
| `category` | NULL = alle; ellers firesifret hovedkonto |
| `period` | `month`, `quarter` eller `year` (UTC-kalender, databaseklokken) |
| `currency` | tre store bokstaver |
| `hard_limit_minor` | hardt tak i minste enhet (0 stopper alt i omfanget) |
| `soft_limit_minor` | valgfritt mykt tak (signal, aldri nekt) |
| `status` | `active` eller `retired` |

Regler:

- Gjeldende budsjett = høyeste versjon pr `budget_id` med status `active`. ALLE treffende budsjetter må holde. Ingen budsjettrad = ingen grense, også i `enforce`.
- Treff: leverandør og kategori må passe (NULL treffer alt). Kategorien er de fire første sifrene i kontokoden på formen `6000` eller `6000:10001`.
- **Forbruk** = sum `amount_ore` for tenantens utbetalingsintensjoner (alle memory spaces; innkreving hos `stripe`/`vipps` telles aldri) i periodens valuta og omfang, i tilstandene `submitted`, `provider_acknowledged` og `settled`, pluss utfall der penger fortsatt kan flyttes: utkast eller kansellert med `SUBMIT_OUTCOME_UNKNOWN`, utkast med et første forsøk, `failed` eller kansellert med `WEBHOOK_STATE_CONFLICT`, og kansellert med referanse hos leverandøren uten sluttstatusen i punkt 2 (også en lokalt avbrutt Fiken-postering). Intensjonen som sendes telles ikke to ganger (et nytt forsøk nektes aldri av eget beløp).
- **Periode**: nøkkelen er `COALESCE(first_submit_attempt_at, submitted_at, settled_at, cancelled_at, failed_at)`; en forpliktet intensjon uten noe av dem telles i inneværende periode. En intensjon som alt har et tidsstempel veies mot DEN perioden.
- **Gjeldende budsjett gjelder ved utførelsen**: senkes taket etter at en betaling er opprettet eller bedt om, nektes den ved utførelsen uten leverandørkall. Utveien er å heve eller pensjonere budsjettet (ny versjon).
- **Grensen**: forbruk + beløp > hardt tak nekter (likt er tillatt). Over mykt tak gir signalet `budget_soft_limit` og ingen nekt.
- **Ingen valutaomregning**: et treffende budsjett med en annen valuta enn betalingen nekter i `enforce`. To aktive budsjetter med ulik valuta over samme omfang nekter derfor ALLE betalinger i fellesomfanget; CLI-en advarer.
- **Ukjent kategori**: finnes det et kategoribudsjett som treffer leverandøren og kontokoden ikke kan leses, nektes betalingen (`budget_category_unreadable`).

## 5. Håndheving: rekkefølge og låser

1. Tool Gateway: skjema, identitet, policy (inkl. nødbryter og authority v2), frys, tilkoblinger og credential. Disse har alltid forrang; budsjettet leses ikke når de nekter.
2. Preflighten (`check_submit_payment_intent`): ikke-autoritativ kopi i `checks.org_finance`; et avslag vises som `finance_budget_exceeded` eller `finance_org_unavailable` i forhåndsvisningen og som `preflight_invalid:<kode>` ved utførelsen. Finansnødbryteren (`finance_kill_switch_active`) og en uavklart reservasjon vurderes før budsjettet: da har svaret ingen budsjettblokk og gir intet budsjettsignal.
3. Reservasjonen i `submitPaymentIntent` (autoritativ, FØR leverandørkallet, for ALLE kallere): radlåsen på intensjonen, så duplikatvaktens advisory-lås, så en egen advisory-lås pr tenant for budsjettet (`finance-budget`). Den som holder budsjettlåsen tar ingen flere låser.

Ingen prosess-lokal cache: budsjett og forbruk leses pr avgjørelse. Feiler lesingen, er avgjørelsen nekt i `enforce` (`budget_unreadable`), aldri «ingen grense».

## 6. Nektkoder

| Intern kode (revisjon og signal) | Klientkode |
| --- | --- |
| `budget_exceeded` | `finance_budget_exceeded` |
| `budget_currency_mismatch` | `finance_org_unavailable` |
| `budget_scope_unsupported` | `finance_org_unavailable` |
| `budget_category_unreadable` | `finance_org_unavailable` |
| `budget_unreadable` | `finance_org_unavailable` |

Klienten får aldri beløp, grenser eller org-detaljer. Klassifiseringen av pengehandlingene:

| Handling | Klasse | Budsjett |
| --- | --- | --- |
| `finance.submit_payment_intent` | `spend` | telles og kan nektes |
| `finance_stripe.submit_refund` | `refund_bounded` | stanses aldri (begrenset av opprinnelig beløp) |
| `finance_vipps.submit_refund` | `refund_bounded` | stanses aldri |
| `finance_vipps.submit_capture` | `inflow` | telles aldri |

Retning (presiserer lead-beslutning L4): `finance.submit_payment_intent` hos `stripe` og `vipps` er innkreving fra en kunde (Stripe PaymentIntent uten mottakerkonto; Vipps-betaling kunden selv godkjenner), altså penger INN. Den klassifiseres da som `inflow`: den telles aldri mot og nektes aldri av et budsjett (ingen budsjettblokk, lås, revisjon eller signal). Listen er lukket i kontrakten (`FINANCE_ORG_COLLECTION_PROVIDERS`); en ny leverandør regnes som utbetaling. Tabellen over gjelder for utbetalingsleverandørene (`fiken`, `neonomics`).

## 7. Revisjon og signaler

- Reservasjonen skriver `finance_org.denied` (enforce) eller `finance_org.would_deny` (observe) i `audit_events`, i en EGEN transaksjon (raden overlever at reservasjonen rulles tilbake). Aktøren er den autentiserte identiteten (person, sesjon, enhet). Nyttelasten har kode, intensjons-id og ev. budsjett-id og versjon; aldri beløp, mottaker eller referanser. En feil i revisjonsskriveren endrer aldri avgjørelsen (kun `finance_org_audit_write_failed` i loggen).
- Preflighten skriver ingen revisjon.
- Signaler: strukturert loggline `mc_finance_org_signal` med typen `budget_denied` (preflight og reservasjon) eller `budget_soft_limit` (reservasjon som faktisk ble gjennomført), stage, modus, tenant, intensjons-id, kode og ev. budsjett-id. Ingen produsent til Security Event Plane i del a.
- CLI-en reviderer `finance_org.budget_published` og `finance_org.budget_retired` i SAMME transaksjon som raden.

## 8. Eier-CLI på NAS

```
ops/nas/finance-budget.sh show --tenant <tenant_id>
ops/nas/finance-budget.sh publish --tenant <tenant_id> --budget <id> --period month|quarter|year --currency NOK --hard <minste enhet> [--soft <n>] [--provider p] [--category <4 sifre>] [--confirm <tenant_id>]
ops/nas/finance-budget.sh retire --tenant <tenant_id> --budget <id> [--confirm <tenant_id>]
```

- Uten `--confirm` er `publish` og `retire` en dry-run. `--confirm` må være NØYAKTIG tenant-id-en.
- Kjøres i `migrate`-tjenesten (kun den har admin-databasetilgang). Flagget finnes ikke der, så CLI-en sier at modusen er ukjent.
- `--business-unit` avvises. Beløp er hele tall i minste enhet (øre).
- Eksempel: hardt tak på 50 000 kr pr måned for bankbetalinger: `publish --tenant <tenant_id> --budget drift --period month --currency NOK --hard 5000000 --provider neonomics`.
- Uten `--provider` teller budsjettet alle utbetalingsleverandører; en bankbetaling OG bokføringen av samme utgift kan da telles to ganger.
- `--provider stripe` og `--provider vipps` avvises (innkreving).

## 9. Utrulling AV, observe, enforce

1. Kjør migrasjonene (`migrate`); 178 lager tabellen. Uten flagget endres ingenting.
2. Publiser budsjettene (dry-run først, så `--confirm`). Uten budsjett nektes ingenting.
3. Sett `JARVIS_MC_FINANCE_ORG=observe` og restart api og worker. Se at begge logger `mc_finance_org_enabled`.
4. Les `would_deny` før noe håndheves (som admin i databasen):
   ```sql
   SELECT at, reason, payload FROM audit_events WHERE tenant_id = '<tenant_id>' AND type = 'finance_org.would_deny' ORDER BY audit_id DESC LIMIT 50;
   ```
5. Sett `enforce`. Bruk forhåndsvisningen (`/finance/actions` `preview`) på en liten betaling og sjekk at svaret er som forventet.

## 10. Rollback

Sett `JARVIS_MC_FINANCE_ORG=off` (eller fjern variabelen) og restart api og worker: oppførselen er som før, budsjettradene beholdes (append-only). Vil du bare fjerne én grense: `retire` budsjettet (ingen restart nødvendig). Migrasjon 178 rulles ikke tilbake; tabellen er uten virkning uten flagget.

## 11. Begrensninger, NOT VERIFIED, PARTIAL og DEFERRED

NOT VERIFIED:

- NAS og compose-stacken (kun lokale tester mot embedded Postgres); ytelse for forbrukssummen ved stort volum (ingen dedikert indeks).
- Ekte leverandører og ekte credentials pr juridisk enhet.

PARTIAL:

- Historikk i en annen valuta eller med uleselig kategori telles ikke i forbruket.
- Refusjoner reduserer ikke forbruket.
- Intensjoner uten noen av tidsstemplene i punkt 4 telles i hver inneværende periode.
- En sendt/reservert intensjon og et ukjent utfall hos Fiken/Neonomics kan ikke avbrytes lokalt (avvises; ingen egen lukkekommando i del a). Den teller i perioden den ble forsøkt sendt til leverandøren har meldt utfallet. En Stripe/Vipps-intensjon som står igjen i `submitted` kan lukkes etter nytt-forsøk-vinduet (`WPFINFIX1_BETALINGSREGLER.md`).
- Signalene er kun logglinjer (ingen hendelse i Security Event Plane).

DEFERRED:

- BU-attributt på intensjoner og BU-budsjett (kolonnen finnes, CLI-en avviser den).
- Avbrytelse hos leverandøren fra den generiske avbrytelsen (Stripe-avbrytelse, Fiken-reversering, Neonomics-avbrytelse): gjøres hos leverandør eller bank.
- Eksternt synkroniserte utgifter (`finance_spend_records`) telles ikke.
- Budsjett-UI og ruter; Wallester-kortgrenser; annonsebudsjett; modell-/AI-forbruk; plattformens run-rate-budsjett.
- Org-bundne finans-credentials (del b), andre enhet ved ny mottaker og finanssignaler til hendelsesplanet (del c).
- De sju eier-porten-handlingene i klasse C for finans; org-tilordning av innkommende webhooks; krav om juridisk provider-verifisering; «godkjenner er ikke forespørrer»; rollen `finance`; kobling mot Company Lock-tier.

## 12. Tester og mutanter

- `packages/contracts/test/wpmc10-finance-org.test.ts`: flagg, klassifisering (alle SPEND-bindinger), skjema og koder.
- `modules/core/test/wpmc10-migration.test.ts`: tabellen, RLS, append-only, runtime uten skriverettighet.
- `modules/finance/test/wpmc10-org-budget.test.ts`: evaluator og håndheving mot ekte Postgres, to pooler, AV-paritet.
- `apps/api/test/wpmc10-finance-budget-cli.test.ts`: eier-CLI-en.
- `apps/api/test/wpmc10-finance-org-wiring.test.ts`: koblingen i api og worker.
- `apps/api/test/wpmc10-finance-org-flow.test.ts`: hele kjeden med ekte oppstarter, gateway og API-server.
- `modules/core/test/wpmc10-runbook.test.ts`: denne runbooken mot koden.

# WPFINFIX1: strammere regler for innsending, refusjon og avbrytelse

Gjelder uavhengig av alle flagg. Ingen nye flagg, ingen migrasjon, ingen nye avhengigheter, ingen LLM. Ingen ny godkjenningssperre for eier: reglene hindrer kun at Jarvis selv utfører noe mens et tidligere utfall er ubesvart, og at et ubesvart utfall skjules.

## 1. Regler

- **Ubesvart forsøk består.** Har en innsending, capture eller refusjon et forsøk leverandøren ikke har besvart, gjelder en senere avvisning (429/4xx) kun det nye forsøket: raden beholder første forsøkstidspunkt, flagget `SUBMIT_OUTCOME_UNKNOWN` settes, ledgeren får `unverified` og eieren varsles. Det samme gjelder Stripe- og Vipps-transportens egne nye forsøk i samme kall. Et første forsøk som avvises entydig går tilbake til utkast.
- **Flagg uten første forsøkstidspunkt:** ingen ny innsending uten avstemming (`submit_window_expired_reconcile_required`).
- **Bankens autoriseringskrav uten betalings-id (Neonomics):** utfallet er UKJENT. Intensjonen står reservert, telles i org-budsjettet og kan verken sendes på nytt eller avbrytes lokalt.
- **Lokal avbrytelse har én regel** for `finance.cancel_payment_intent` og for `finance_vipps.cancel_payment` uten leverandørreferanse (se `WPMC10_FINANCE_ORG.md` punkt 2). Skrivingen har tilstandsvakt.
- **Reservert Stripe/Vipps-intensjon uten leverandørsvar** (`submitted`, uten referanse): etter nytt-forsøk-vinduet (23 t fra første forsøk) og utløpt lease kan den lukkes lokalt. Hendelsen sier at utfallet er UKJENT, flagget settes, og ingenting gjøres hos leverandøren.
- **Lukket er ikke avklart.** Avstemmingen beholder funnet `submit_outcome_unknown` for en lukket rad med flagget. Kommer det en Vipps-hendelse om en betaling som ikke er avsluttet hos Vipps, for en rad lukket uten leverandørreferanse, flagges `PROVIDER_STATE_CONFLICT` og funnet `closed_intent_provider_activity` opprettes; tilstand, referanse og leverandørstatus endres aldri. Funnet dekker også andre avbrutte rader med flagget (fra eldre stier).
- **Duplikatvakten regner med lukkede rader:** en avbrutt bekreftet Fiken-postering (samme døgn fra innsendingen) og en rad lukket med ukjent utfall (et døgn fra lukkingen). Eieren kvitterer som ellers med `confirm_possible_duplicate_of`.
- **Åpne løkker:** en avsluttet intensjon får teksten «Kontroller avviket hos leverandøren» i stedet for «Løs avvik før innsending»; en neste handling eieren har satt selv beholdes.

## 2. Eierens handlinger

- Ved `UTFALL UKJENT` eller en lukket intensjon med ukjent utfall: kontroller i Stripe-/Vipps-/bankportalen FØR det opprettes en ny betaling.
- Neonomics-utkast fra før denne endringen: kontroller i banken før ny innsending.
- Rader uten lokal utvei (punkt 3): manuell disposisjon som beskrevet i `FINANCE_D_CHAIN.md` §4.

## 3. PARTIAL, DEFERRED og NOT VERIFIED

PARTIAL (ingen lokal utvei):

- Refusjoner og captures med ukjent utfall etter vinduet: kan verken sendes på nytt eller lukkes, og beløpet holdes av mot hovedbetalingen.
- Fiken- og Neonomics-intensjoner med ukjent utfall.
- Rader med flagg, men uten første forsøkstidspunkt: kan verken sendes eller avbrytes lokalt.
- Duplikatvakten regner ikke med intensjoner som er rullet tilbake til utkast (`FINANCE_D_CHAIN.md` §9).
- Ingen verktøy fjerner flagget eller funnet når eieren har kontrollert hos leverandøren.
- Vipps-hendelser for en rad uten referanse som ennå ikke er lukket, og Stripe-hendelser for en lukket rad uten referanse, lagres fortsatt bare som `unsupported`.

DEFERRED:

- Å hente betalings-id fra bankens autoriseringssvar.
- Avstemt lukking av refusjoner/captures og `resolve_submit_outcome`.

NOT VERIFIED:

- Om banken holder en ventende betaling når den krever autorisering uten å oppgi betalings-id (behandles derfor som ukjent).
- Vipps' idempotensvindu (behandles konservativt som 23 t) og ekte leverandøroppførsel; kun testdobler og stubbet `fetch`.
- NAS og compose-stacken.

## 4. Rollback

Revert PR-en og restart api og worker. Ingen migrasjon eller data rulles tilbake; intensjoner som er lukket i mellomtiden står som `cancelled` med flagget.

## 5. Tester

- `modules/finance/test/wpfinfix1-attempts.test.ts`
- `modules/finance/test/state-machine.test.ts` (overgangen `submitted -> cancelled`, kun brukt av den lokale lukkingen)
- `modules/business/test/open-loop-finance.test.ts` (tekst for avsluttede intensjoner)

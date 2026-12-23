# WP-SECFIX9: tak på det eksterne parter kan utløse

**Formål:** en ekstern part (en avsender av innkommende støttesaker) skal ikke kunne bestemme hvor mange «Jarvis foreslår handling»-varsler eieren får, hva de ser ut som, eller hvor mange autonome handlinger en eier-binding utfører.
Alle regler ligger i deterministisk kode (aldri i prompt). **Ingen nye miljøflagg:** takene gjelder fra utrulling. **Migrasjon 305** (kun `ALTER TABLE`, forover-only, ingen data omskrives).

## 1. Hva som er endret

| Punkt | Endring | Hvor |
|---|---|---|
| T1 avsendertak | Eksternt utløste forslag (de fire støttesak-løkketypene) får en avsender-bøtte (`situations.origin_key`: `contact:<id>`, ellers `company:<id>`, ellers `support:unmatched`). Høyst 3 enkeltvarsler per bøtte og 10 samlet per UTC-døgn; resten samles i ETT samlevarsel (antall + domene, ingen avsendertekst) og bokføres som `inform_mode = 'summary'`. Situasjonene står uendret i køen: ingenting droppes. Samlevarsler er selv begrenset til 3 per døgn; flere blir stående som `held`. Infra og alt som ikke er avsenderstyrt påvirkes ikke. | `service.ts` (`deliverPendingInformNotifications`, `deliverHeldSummary`), `open-loop-bridge.ts` (`originKeyForLoop`) |
| T1 sitat | Ekstern tekst i varsler er alltid én linje: linjeskift, kontroll-, format- og retningstegn, usynlige (standard-ignorerbare) tegn, blindeskriftmønsteret U+2800 og alle blanke blir ett mellomrom. Tegnklassen er bestemt av Unicode-egenskaper (`Cc`, `Cf`, `Zl`, `Zp`, `Default_Ignorable_Code_Point`), ikke av en håndskrevet liste, og bevist med en fuzz over alle kodepunkt. Teksten er innrammet som sitert og kuttet til 80 tegn for avsenderstyrte saker; tom eller bare usynlig tekst vises som «(tom)». Gjelder også ACT-varselet. Kjent kosmetisk virkning: ZWJ og variasjonsvelgere fjernes også, så en sammensatt emoji deles i enkeltsymboler. | `external-trigger-caps.ts` (`toSingleLine`, `clipExcerpt`), `service.ts` (`quoteUntrustedExcerpt`) |
| T2 auto-ACT-tak | Per binding og UTC-døgn: eierens `max_acts_per_day` (standard 10, 1..500), talt atomisk i claim-transaksjonen under domenelåsen. Per sveip: høyst 25 forsøk per (tenant, rom). Kandidatutvalget leser høyst 200 (SQL `LIMIT 200`) og går i rundgang mellom (domene, regel)-partisjoner, eldst først innen hver; forsøkene tas i samme rekkefølge, så ett flommet domene eller én flommet regel ikke fyller vinduet eller de 25 forsøkene alene. Domener der ingen aktiv binding har kapasitet utelates fra utvalget (filteret er på domenenivå). Et nådd tak gir INGEN claim og INGET kall, ETT eiervarsel per binding og døgn (evidens-først), og stopper bindingen resten av døgnet. Taket tas også i et senere løp: ble det nådd nøyaktig i et tidligere løp samme døgn (ingen avvisning), kommer varselet i det første løpet der et ferskt forslag venter på den fulle bindingen. En full binding uten ventende forslag, og et fullt vindu fra et tidligere døgn, gir intet varsel. | `service.ts` (`countAutoActAgainstCap`, `autoActPending`, `deliverAutoActCapNotices`) |
| T3 | `autonomy_bindable` er kun tillatt på risikoklasse A og B (manifestinvariant). Klasse C/D styres av godkjenning og kan aldri utføres autonomt. De tre pinnede handlingene er uendret. | `modules/tool-gateway/src/tool-manifest.ts` |
| T4 | `situations.set_autonomy_policy` (å opprette/endre en binding, også døgntaket) krever eier OG step-up (enhetssignert økt fra en eier-kanal), håndhevet av ToolGateway. Tilbakekall og pauser er bremser og krever aldri step-up. | `modules/situations/src/transport.ts` |
| T5 | En ACT-claim uten resultat etter 30 minutter (krasj midt i en ACT) varsles til eieren, ÉN gang per claim. Høyst 5 varsler (sendeforsøk, vellykket eller ikke) per leveringssyklus og ingen samlemelding: resten står i køen og tas i neste syklus. Ingen automatisk gjenutførelse og ingen automatisk frigjøring (kun eierens `release_stuck_act_claim`, kun uten bevis). | `service.ts` (`deliverStuckActNotices`) |

## 2. Konstanter (alle i `modules/situations/src/external-trigger-caps.ts`, låst av tester)

| Konstant | Verdi | Betydning |
|---|---|---|
| `MAX_SENDER_NOTICES_PER_DAY` | 3 | enkeltvarsler per avsender-bøtte og UTC-døgn |
| `MAX_EXTERNAL_NOTICES_PER_DAY` | 10 | enkeltvarsler totalt for avsenderstyrte forslag og UTC-døgn |
| `MAX_HELD_SUMMARIES_PER_DAY` | 3 | samlevarsler per (tenant, rom) og UTC-døgn |
| `EXTERNAL_EXCERPT_MAX_CHARS` | 80 | sitert avsendertekst i varsel (UTF-16-trygt kutt med «…») |
| `DEFAULT_MAX_ACTS_PER_DAY` / `MAX_ACTS_PER_DAY_LIMIT` | 10 / 500 | standard og øvre grense for `max_acts_per_day` (speiler kolonnen og CHECK i 305) |
| `MAX_AUTO_ACT_PER_SWEEP` / `AUTO_ACT_SCAN_LIMIT` | 25 / 200 | forsøk per sveip / kandidater lest per sveip |
| `STUCK_ACT_NOTICE_AFTER_MINUTES` | 30 | frist før en claim uten resultat varsles |
| `MAX_STUCK_ACT_NOTICES_PER_CYCLE` | 5 | høyst så mange varsler om hengende claims (sendeforsøk, vellykket eller ikke) per leveringssyklus og (tenant, rom); resten tas i neste syklus, ingen samlemelding |

## 3. Kolonner i migrasjon 305

- `situations`: `origin_key` (avsender-bøtte, NULL = ikke avsenderstyrt), `inform_sent_at` (DB-klokke da leveransen ble bokført; `inform_delivered_at` er fortsatt ANKERET), `inform_mode` (`individual` | `summary`).
- `situation_autonomy_policies`: `max_acts_per_day` (NOT NULL, standard 10), `acts_window_start`, `acts_in_window`, `cap_reached_at`, `cap_notified_window`.

## 4. Slik virker det

- **Døgn = UTC-kalenderdøgn, målt av DATABASEKLOKKEN.** Rundt UTC-midnatt kan en avsender/binding få inntil dobbelt tak over grensen (dokumentert avvik fra et rullerende døgn; den daglige sveipen kjører én gang per døgn, standard time 7 via `JARVIS_SITUATION_SWEEP_HOUR`).
- **Samlevarselet** har en nøkkel bundet til UTC-døgnet og nøyaktig mengden (situasjon, anker). Samme mengde = samme nøkkel, så en krasj mellom sending og bokføring gir aldri et ekstra varsel (bevis i `tool_executions` leses FØR noe transportkall). En rad under nøkkelen som ikke er `telegram.notify` er fail-closed (`evidence_mismatch`, sveipen er usunn).
- **Resultatfelt** (valgfrie, satt kun når > 0): `summarised`, `held`, `cap_notices`, `stuck_notices` på leveringsresultatet; `capped` på auto-ACT-resultatet. En feilet sending av et samle-, tak- eller hengevarsel telles som `pending` (usunn sveip, samme nøkkel prøves igjen). `held` og `capped` er ikke usunt.
- **Taksvarselet** sendes både fra leveringssyklusen og rett etter auto-ACT (leveringssteget kjører FØR auto-ACT i sveipen). Markøren (`cap_reached_at`) settes når et claim-forsøk avvises, ELLER i et senere løp samme døgn når en full binding (aktiv, ikke utløpt, dagens vindu, teller >= tak) har minst ett ferskt, åpent, uclaimet forslag i domenet; det siste vilkåret er på domenenivå (se kjente grenser). Pausede domener hoppes over til pausen er opphevet.
- **Eierens valg:** døgntaket settes på bindingen med `situations.set_autonomy_policy` og parameteren `max_acts_per_day` (krever step-up). Utelatt = standard 10 ved ny binding, uendret verdi ved erstatning. Tellerne nullstilles ikke av en ny binding for samme skop. Å heve taket midt i et døgn gir flere handlinger, men ikke et nytt varsel samme døgn.
- **Hengende claim:** eieren ser varselet (situasjons-id + domene) og kan frigjøre claimen med `situations.release_stuck_act_claim` når det ikke finnes bevis for at handlingen er utført. Varselnøkkelen bygges én gang i SQL (prefiks, situasjon, claim-nøkkel og claimens tidsstempel i mikrosekunder); claims med et bekreftet `telegram.notify`-varsel under nøkkelen filtreres bort FØR lesegrensen på 100. Høyst 5 sendeforsøk per syklus (claims som hoppes over på grunn av pause, fremmed bevis eller allerede levert teller ikke); det utsatte står uendret i køen og telles som `deferred` (ikke en feil).

## 5. Kjente grenser (ærlig status)

- **PARTIAL: avsender-bøtten gjelder kun støttesaker.** Bank-/kortløkker (`bank_*`, `card_anomaly_attention`) bærer også tekst fra utsiden (motpartsnavn), men volumet styres av reelle pengestrømmer og er IKKE avsenderstyrt her (`originKeyForLoop` gir `null`; en ny løkketype MÅ få en eksplisitt avgjørelse der, `never`-sjekk). Utvidelsespunkt, ikke bygget.
- **From-adressen er ikke autentisert.** En forfalsket kjent kontakt havner i den kontaktens bøtte. Alle ukjente avsendere deler én bøtte (`support:unmatched`), så en ukjent avsender kan ikke kjøpe flere varsler ved å variere adressen. Samlet tak (10) stopper spredning over mange kontakter.
- **Infra-hendelser har ikke avsendertak** (kilden er overvåkingen, ikke en ekstern avsender); teksten er likevel én linje og innrammet.
- **Eldre rader** med `origin_key NULL` er uten avsendertak til de evalueres på nytt (sveipen setter bøtten ved neste evaluering; bøtten er klebrig og fjernes aldri av en evaluering uten den). **Eksisterende bindinger** får standardtaket 10 (en bevisst innstramming; eieren kan heve det med step-up).
- **Telling av enkeltvarsler** skjer per situasjon (`inform_mode = 'individual'` og `inform_sent_at` i dag): en situasjon som re-varsles samme døgn teller én gang. Samtidige leveringskjøringer kan i teorien slippe noen få varsler forbi taket (samme nøkler dedupliserer i ToolGateway).
- **Kandidatutvalget** leser høyst 200 kandidater per sveip og tar dem i rundgang mellom (domene, regel)-partisjoner, eldst først innen hver; høyst 25 forsøk tas per sveip i samme rekkefølge. Et flommet domene eller en flommet regel fyller dermed ikke skannvinduet eller budsjettet alene, og en nyere binding i et annet domene eller en annen regel nås i samme løp. Det som ikke ble forsøkt står uendret i køen til neste løp (ingenting forsvinner). Beviset gjelder én enkelt sveip (rekkefølgen og fordelingen); det lover ikke noen jevn fordeling over tid. En full skop-binding i et domene som også har en annen binding med kapasitet beholder kandidatene sine i vinduet (de hoppes over uten forsøk etter første avvisning) til telleren nullstilles neste UTC-døgn.
- **Hengende-claim-varslene** leser høyst 100 claims per syklus (eldst først). Allerede varslede er filtrert bort i SQL, men claims som IKKE kan varsles (pausede domener; fremmed bevis under nøkkelen, som er fail-closed) blir stående i vinduet: 100 slike kan fortsatt hindre en nyere claim i å bli varslet til de er løst eller frigjort. Ikke rettet (egen avgjørelse). Pauser telles som `paused`; fremmed bevis telles som `evidence_mismatch`, som gjør sveipen usunn (synlig i feilloggen).
- **Tilbakekallets før-bilde** (`autonomy_binding.revoke_requested`/`revoked`) bærer ikke `max_acts_per_day`; en gjenopprettet binding får standardtaket.
- **NAS-/produksjonskjøring er IKKE VERIFISERT** (ikke kjørt i dette arbeidet). Etter utrulling: kjør én sveip manuelt, se at samlevarsel/taksvarsel kommer ved overskridelse, og at `situations.set_autonomy_policy` med `max_acts_per_day` avvises uten step-up.

## 6. Verifisering

```
# rene tester (ingen database)
pnpm exec vitest run modules/situations/test/secfix9-external-caps-pure.test.ts modules/tool-gateway/test/secfix9-bindable-risk-class.test.ts
# mot ekte Postgres (må kjøres som en vanlig OS-bruker, ikke root)
pnpm exec vitest run modules/situations/test/secfix9-external-trigger-caps.test.ts modules/situations/test/secfix9-autonomy-step-up.test.ts
pnpm check:schema-classes
```

Flyttesten (`secfix9-external-trigger-caps.test.ts`) starter ekte Postgres, ekte bro (`OpenLoopService`), ekte sveip og ekte ToolGateway/PolicyGateway; kun Telegram og aktuator er spioner.

## 7. Tilbakerulling

Revert PR-en. Migrasjon 305 er forover-only: kolonnene blir stående ubrukt etter en revert (ingen datatap, ingen skjemaendring som eldre kode ikke tåler). `max_acts_per_day`-verdier eieren har satt går tapt i praksis (ignoreres) til koden legges tilbake.

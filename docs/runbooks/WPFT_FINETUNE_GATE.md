# WP-FT: adgangsport for finjustering (HF6 §23, CI36)

**Status: `BUILT_UNWIRED` og `DORMANT`, `NOT VERIFIED`.** En ren sjekkliste med data og tester. Ingen kjøretidskode, ingen migrasjon, ingen flagg, ingen rute, ikke noe verktøy, ingen modellflate og ingen leverandør. Ingenting kaller porten i drift (det er bevisst: den er en beslutningsport).

## 1. Hva porten svarer

- Svaret er **«ikke adgang»** med mindre alle åtte porter har dokumentert evidens.
- **Adgang betyr bare «klar for eierens beslutning», aldri «start».** Dommen har alltid `activation_decision: false` og `owner_decision_required: true`. En grønn port trener ingenting, velger ingen leverandør, laster ingen modell og endrer ikke noe.
- Ukjent er aldri PASS: ukjent oppgavefamilie, port-id eller felt, manglende felt og feil type gir nei.

## 2. Standardvalget: den billigere systemløsningen

**Standardvalget er alltid systemløsningen**: bedre retrieval, kontekst, skills, verktøy, prompt og routing, eller en nyere basemodell. Alt dette er billigere og enklere å reversere enn finjustering, og krever verken treningsdata eller egen trening. Finjustering vurderes først når systemløsningen er forsøkt og resultatet har flatet ut. En nyere basemodell har porten ikke noe eget kravpunkt for: den vurderer eieren. Ved tvil: la være.

## 3. De åtte portene

Hver port har `status` (nøyaktig `PASS`), `ref` (evidensreferanse), `observed_at` og `covered` (kravpunktene evidensen dokumenterer). Et punkt i `covered` er en påstand om at den refererte evidensen faktisk viser det.

| Port | Krav | Punkter i `covered` | Ekstra felt |
|---|---|---|---|
| `value` | høyverdi oppgavefamilie med stabil frekvens og målt effekt | `high_value_task_family`, `stable_frequency`, `measured_effect` | `effect_metric` (navn), `effect_value` (positivt tall) |
| `plateau` | systemløsningene er forsøkt og resultatet har flatet ut | `retrieval`, `context`, `skills`, `tools`, `prompt`, `routing` | `periods`: minst to med `from`, `to`, `score` (0 til 1) |
| `dataset` | dedupet og avgrenset, uten overlapp, mange nok eksempler av høy kvalitet, begrenset innhold (også `restricted`-merkede meldinger) holdt utenfor | `deduplicated`, `bounded`, `holdout_hidden`, `sufficient_quality_examples`, `restricted_data_excluded` | `splits` (`train`, `validation`, `holdout`: positive heltall), `overlap` (`train_validation`, `train_holdout`, `validation_holdout`: alle 0), `personal_or_tenant_data` |
| `rights_privacy` | bruksrett, lovlig grunnlag, retensjon, sletting (også i modellvektene), test på tvers av tenanter | `usage_rights`, `legal_basis`, `retention`, `deletion`, `cross_tenant_test` | |
| `economics` | kostnad og nytte mot systemløsningen, med finjustering som beste valg | `system_solution_cost`, `finetune_cost`, `benefit_estimate`, `favourable_over_system_solution` | |
| `security` | forgiftning, memorering, injeksjon, modellens forsyningskjede | `poisoning`, `memorization`, `injection`, `model_supply_chain` | |
| `lifecycle` | modellregister, versjonering, rollback, leverandør- og maskinvareplan, utfasing | `model_registry`, `versioning`, `rollback`, `vendor_hardware_plan`, `sunset_plan` | |
| `exit_criterion` | definert og målbart før pilot, slår system-only-baselinen på skjult holdout uten kritisk regresjon | `defined_before_pilot`, `no_critical_regression` | `metric`, `direction` (`higher_is_better` eller `lower_is_better`), `system_only_baseline`, `target` (strengt bedre), `measured_on` (nøyaktig `holdout`) |

Plateauregler: periodene er minst 7 dager, skarpt adskilte (neste starter **etter** at forrige slutter, så felles endepunkt er overlapp), slutter ikke etter `observed_at`, og den siste må ha sluttet innen 90 dager. Det kan være høyst 100 perioder. Høyeste minus laveste score kan være høyst 0,02. Trend vurderes ikke: klatring eller fall på til sammen høyst 0,02 regnes som platå.

## 4. Person- og tenantdata: egen review

`dataset.personal_or_tenant_data` må være nøyaktig `false` for at kravet skal bortfalle. **Alt annet, også et manglende svar, regnes som ja**, og da kreves i tillegg `privacy_security_review` (egen personvern- og sikkerhetsreview) med `status`, `ref` og `observed_at`. Reviewen må ha en egen referanse (ikke en ports). Ved sammenligningen teller ikke store og små bokstaver, `/./`, dobbel eller avsluttende skråstrek (heller ikke etter `#`), et tomt `#`, eller et `#…`-anker etter en sti eller et filnavn (i `PR#412` er nummeret derimot en del av referansen). Bruk `eier/repo/pull/412`, ikke `eier/repo#412`: etter en sti regnes `#…` som et anker, så to saker i samme repo ville telt som samme referanse. En oppgitt, ikke bestått review feller alltid. Sletting (`deletion`) er uansett et krav i `rights_privacy`, og den må dekke det modellen har lært, også i modellvektene (omtrening eller utfasing av modellen).

## 5. Registrere evidens

1. Lag en JSON-fil **utenfor det offentlige repoet**, etter skjelettet under. Bare referanser og tall: **aldri persondata, kundenavn, rådata, treningseksempler eller hemmeligheter**. Referansen er en repo-sti, artefakt- eller saks-id på 3 til 200 tegn av A–Z, a–z, 0–9 og `._/#:-` (ingen æ/ø/å, mellomrom, parenteser, `@`, `?` eller `=`). Plassholdere (`TBD`, `TBA`, `TODO`, `n/a`, `none`, `pending`, `xxx`) og `..`-segmenter avvises.
2. `observed_at` er et ISO 8601-tidspunkt med sekunder og tidssone (`Z` eller `+01:00`). Eldre enn 90 dager er foreldet, i framtiden er ugyldig. Umulige datoer (30. februar, klokken 24) avvises.
3. Evidensen gjelder **én** oppgavefamilie (`task_family`). Bare læringsberettigede familier kan få adgang: `scheduled.briefing`, `agent.readonly`, `tool.read`, `conversation.turn` og `situation.omission`. Endrende familier og `UNKNOWN` får aldri adgang. Familien sier ikke hva datasettet inneholder: at helse-, økonomi-, gjesteroms- og `SECRET_RESTRICTED`-data (D-378) og `restricted`-merkede meldinger er holdt utenfor, dokumenteres i `dataset`-porten.
4. Sett `status` til `PASS` først når evidensen faktisk finnes og er gjennomgått. Et skjelett med plassholdere gir nei.

Skjelett (eksempeltall; byttes ut med målte verdier):

```json
{
  "task_family": "conversation.turn",
  "ports": {
    "value": { "status": "<PASS>", "ref": "evidence/ft/value", "observed_at": "<TID-observert>", "covered": ["high_value_task_family", "stable_frequency", "measured_effect"], "effect_metric": "losningsrate", "effect_value": 0.1 },
    "plateau": {
      "status": "<PASS>", "ref": "evidence/ft/plateau", "observed_at": "<TID-observert>", "covered": ["retrieval", "context", "skills", "tools", "prompt", "routing"],
      "periods": [
        { "from": "<TID-periode1-start>", "to": "<TID-periode1-slutt>", "score": 0.81 },
        { "from": "<TID-periode2-start>", "to": "<TID-periode2-slutt>", "score": 0.82 }
      ]
    },
    "dataset": {
      "status": "<PASS>", "ref": "evidence/ft/dataset", "observed_at": "<TID-observert>", "covered": ["deduplicated", "bounded", "holdout_hidden", "sufficient_quality_examples", "restricted_data_excluded"],
      "splits": { "train": 800, "validation": 100, "holdout": 100 },
      "overlap": { "train_validation": 0, "train_holdout": 0, "validation_holdout": 0 },
      "personal_or_tenant_data": true
    },
    "rights_privacy": { "status": "<PASS>", "ref": "evidence/ft/rights", "observed_at": "<TID-observert>", "covered": ["usage_rights", "legal_basis", "retention", "deletion", "cross_tenant_test"] },
    "economics": { "status": "<PASS>", "ref": "evidence/ft/economics", "observed_at": "<TID-observert>", "covered": ["system_solution_cost", "finetune_cost", "benefit_estimate", "favourable_over_system_solution"] },
    "security": { "status": "<PASS>", "ref": "evidence/ft/security", "observed_at": "<TID-observert>", "covered": ["poisoning", "memorization", "injection", "model_supply_chain"] },
    "lifecycle": { "status": "<PASS>", "ref": "evidence/ft/lifecycle", "observed_at": "<TID-observert>", "covered": ["model_registry", "versioning", "rollback", "vendor_hardware_plan", "sunset_plan"] },
    "exit_criterion": {
      "status": "<PASS>", "ref": "evidence/ft/exit", "observed_at": "<TID-observert>", "covered": ["defined_before_pilot", "no_critical_regression"],
      "metric": "losningsrate", "direction": "higher_is_better", "system_only_baseline": 0.82, "target": 0.86, "measured_on": "holdout"
    }
  },
  "privacy_security_review": { "status": "<PASS>", "ref": "evidence/ft/review-personvern", "observed_at": "<TID-observert>" }
}
```

## 6. Kjøre porten

```
node ops/acceptance/finetune-admission-cli.mjs --family conversation.turn --evidence <fil.json> [--json]
```

Utskriften er norsk og gjengir aldri innholdet i evidensfila. Exit 0 = klar for eierens beslutning, 1 = ikke adgang, 2 = bruksfeil eller ulesbar fil. Funksjonen (`finetuneAdmissionVerdict(taskFamily, evidence, config, now)`) er ren: ingen I/O, ingen LLM, ingen klokke.

## 7. Config og gulv

`config/learning/finetune-admission.json` inneholder kravene og har **ingen evidens** (en test feller en avkryssing i repoet). Config kan stramme inn (flere kravpunkter, kortere evidensalder, mindre slingring), aldri løsne: koden har gulvet (kravpunktene, høyst 90 dager, høyst 0,02 slingring, minst to og høyst 100 perioder på minst 7 dager, de fem familiene). Å løsne en grense er en bevisst kodeendring med en D-beslutning.

## 8. Hva porten IKKE gjør, og det som må til før noe startes

- **Ikke bygget:** treningskode, datasett-eksport, modellnedlasting, leverandør-SDK, flagg, migrasjon, rute, verktøy, modellflate og trening/serving (CI37). `NOT_BUILT`, og bygges ikke av denne pakken.
- **Før noe kan starte** kreves en navngitt D-beslutning fra eieren, leverandørvalg gjennom kjerne-vs-adapter-porten (D-64: `CORE_DEPENDENCY_DECISION_REQUIRED=true`) og maskinvare (fysisk handling). Porten erstatter ingen av disse. Ingen sikkerhetsregel endres av denne pakken.
- **Ærlige grenser:** porten kontrollerer at evidensen er dokumentert i riktig form, ikke at den er sann. Den åpner ikke referansene og måler ingenting selv. Tallene (effekt, score, overlapp) er det operatøren har målt, og kravpunktene (også at begrenset innhold er holdt utenfor) er operatørens påstander. Samme referanse kan dekke flere porter (bare reviewen må skille seg fra dem), og en plassholder inne i en lengre sti (`evidence/tbd`) oppdages ikke. Eieren vurderer innholdet før en beslutning.
- Akseptanseraden `DOD-11` (WP-FT er medeier) står uendret `OPEN`.

## 9. Test og rollback

`pnpm exec vitest run modules/core/test/wpft-finetune-admission.test.ts`. Rollback: slett `config/learning/finetune-admission.json`, de tre `ops/acceptance/finetune-admission*`-filene, testen og denne runbooken; ingenting annet avhenger av dem.

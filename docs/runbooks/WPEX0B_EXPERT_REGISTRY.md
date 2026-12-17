# WP-EX0b del a: ekspertregisteret `modules/expert-registry` (HF4 EX-0, migrasjon 190)

**Status: `DORMANT` (bak flagget `JARVIS_EXPERTISE`, AV som standard) og `NOT VERIFIED` mot ekte data, NAS, ekte signeringsenhet og signert konstitusjon. INGENTING er `VERIFIED`.** Denne versjonen av runbooken dekker det som er bygget så langt: migrasjonen, modulen, sletting (erasure) og behandlingsoversikten. Eier-CLI-en, driftsskriptet og flyttesten kommer i senere milepæler i samme gren, og runbooken utvides da.
Branch `claude/wp-ex0b-expert-registry`. `CORE_DEPENDENCY_DECISION_REQUIRED=false`: registeret er `JARVIS_CANONICAL` (Jarvis eier domenemodellen), ingen ny leverandør, SaaS eller rammeverk.

## 1. Tabeller og låser (migrasjon 190)

Åtte tabeller, alle `ORG_OWNED` med FORCE RLS på `jarvis.tenant_id` og en RESTRICTIVE minnerom-policy (`private` ligger i `personal`, alt annet i `business`, andre rom avvises): `experts`, `expert_versions`, `expert_claims`, `expert_sources`, `expert_evals`, `expert_recall_events`, `expert_usage_events` og `expert_version_transitions`. `jarvis_app` har SELECT, INSERT og DELETE (aldri UPDATE; DELETE kun i en slettetransaksjon, `jarvis.erasure_in_progress = 'true'`).

- Tilstanden til en versjon er aldri en kolonne: den utledes av overgangsloggen `expert_version_transitions` (`registered`, `published`, `recalled`, `freshness_checked`), hash-kjedet per (tenant, ekspert). Denne loggen er kunnskapens endringsregister; tenantdata skrives ikke til den globale `evolution_change_ledger`.
- `version_id` regnes på nytt av databasen (innholdshash over pakkens kanoniske JSON) og er unik per tenant, ikke på tvers av tenanter. En pakke med scope `global` er en rad i tenanten som registrerte den og er kun synlig der; scope `empire` avvises lukket i koden (`scope_unresolvable`). Scope `restricted` lagres ugjennomsiktig og gir aldri tilgangsreferanser.
- Publiseringssperren (en `published`-rad krever et akseptert eval-dossier og en v2-godkjenning i `approvals`) er en KONSISTENSSPERRE, ikke signaturverifisering: signatur og konstitusjon kontrolleres av godkjenningsporten og konstitusjonsporten i koden (del b).

## 2. Sletting

Alle åtte tabeller er med i erasure-planen (`modules/erasure/src/plan.ts`, barn før foreldre, hele kjeder): memory_space-sletting, personsletting av private pakker (`experts.owner_person_id`) og tenant-scope. Se `docs/DATA_ERASURE.md`. Kjent gap: selskapets pakker en person bare har registrert slettes ikke av person-scope, og `actor_ref` (et pseudonym, aldri et navn) på dem omskrives ikke.

## 3. Kjente begrensninger

- Databasevernet er en konsistenssperre og et siste skanse, ikke en kryptografisk garanti: en skriver med fri SQL kan sette erasure-GUC-en og slette, og en administrator som deaktiverer triggerne kan skrive om en kjede. Et kuttet hale er en gyldig, kortere kjede uten eksternt sjekkpunkt (ikke oppdagbart).
- Personreferanser i andres dossierer pseudonymiseres ikke ved personsletting.
- `NOT VERIFIED`: NAS-drift, ekte signeringsenhet, signert konstitusjon.

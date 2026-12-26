# WP-MC7 (HF3 MC-7): Authority v2 - AuthorityResolver, signert godkjenning v2, PC-1 og policy_version

**Status: BYGGET OG TESTET MOT EMBEDDED POSTGRES. IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`** (se §18). **flagg AV = main** for autorisasjonsavgjørelsene (unntak rett under): med `JARVIS_MC_AUTHORITY_V2` usatt, tom eller `off` konstrueres ingen gate, det leses ingenting fra databasen for authority v2, og alle objekter som spres inn i `PolicyGateway`, `SessionGrantService` og `classDPipeline` er tomme (differensialtester låser det: `observe` gir samme avgjørelser som `off` over en stor matrise og mot en uavhengig legacy-orakel, `off` konstruerer ingen gate, og `approverFor` kjører uten opsjonen den bokstavelige main-SQL-en). Pakken er DORMANT.

**Unntak fra flagg AV = main (WP-MC7b, §7.1), uansett flagg:** bekreftelseskortene har fått ny livssyklus. Et nei mens et kort utføres lagres og gir 200 (main ga 404), stopp- og tilbakekallingssveipene utløper også kort under utførelse (ny SQL), et kort som likevel lykkes står `consumed`, og prompt-utfallet «godkjent» settes når resultatet lagres, ikke ved uttaket. `approval` på rutene og `approval_request` finnes derimot kun i `enforce`.

**D-64 (Core vs Adapter):** `authority_policies` og godkjenning v2 er `JARVIS_CANONICAL`: Jarvis eier policy, tilstand og håndheving. Ingen leverandør, ingen SDK og ingen ny avhengighet. `CORE_DEPENDENCY_DECISION_REQUIRED=false`. **D-41 er uendret for eierens egne tenants:** en suveren eier har fortsatt autonom klasse D i egne tenants (`class_d_sovereign_authority`), uten en kunstig godkjenningssperre. Det eneste unntaket er PC-1 (§6): en handling som krysser en juridisk enhet krever alltid en signert v2-godkjenning, også for en suveren eier, i `enforce`.

## 1. Status og omfang (K1-K12)

Pakken er bygget stablet på MC-4a (device trust). Den leverer en deterministisk, versjonert authority-modell som kun kan **stramme** dagens beslutning (§2), en ny kontraktsversjon for signerte klasse D-godkjenninger (§7), og kilden MC-3 binder grants til (§10). Alt er bak ÉN miljøvariabel (§13).

| Krav | Status | Hvor | Tester |
| --- | --- | --- | --- |
| K1 D-64-port (Core vs Adapter) | LUKKET HER (`CORE_DEPENDENCY_DECISION_REQUIRED=false`) | toppen av dette dokumentet, `modules/core/src/db/migrations/{165_authority_policies,166_approvals_v2}.sql` | `wpmc7-runbook` (core) |
| K2 skjema: `authority_policies` (165) og `approvals` v2-kolonner (166), expand-only | LUKKET HER | `modules/core/src/db/migrations/{165_authority_policies,166_approvals_v2}.sql` | `wpmc7-migration` (core) |
| K3 kontrakter, feilkoder og klientsikre mappinger | LUKKET HER | `packages/contracts/src/{approval-v2,authority-v2}.ts` | `wpmc7-approval-v2`, `wpmc7-authority-v2` (contracts) |
| K4 AuthorityResolver og policyformat | LUKKET HER | `modules/policy/src/authority-v2/resolver.ts`, `packages/contracts/src/authority-v2.ts` | `wpmc7-resolver` (policy), `wpmc7-authority-v2` |
| K5 verifikator v2 (fast rekkefølge, versjonsseparasjon, engangsforbruk, TOCTOU) | LUKKET HER; **andre enhet er DEFERRED** (§18) | `modules/policy/src/authority-v2/verifier.ts`, `modules/core/src/services/authority-v2-store.ts` | `wpmc7-verifier` (policy), `wpmc7-approval-consume`, `wpmc7-authority-store` (core) |
| K6 gateway-/pipeline-inngang (off/observe/enforce), finans-beløp/valuta/mål og eier-varselet | LUKKET HER; **ingen klient-UI på signeringsenheten = PARTIAL** (§18) | `modules/policy/src/policy-gateway.ts`, `modules/policy/src/authority-v2/gate.ts`, `modules/tool-gateway/src/{class-d-pipeline,gateway}.ts` | `wpmc7-gate`, `wpmc7-fix1-boundary`, `wpmc7-fix1-safety`, `wpmc7-fix1-class-rules` (policy), `wpmc7-gateway`, `wpmc7-finance-binding`, `wpmc7-fix1-boundary` (tool-gateway), `wpmc7-fix1-policy-routes` (api) |
| K7 `policy_version`-kilde for MC-3 (`issueOn`/`verify`) | LUKKET HER (kun `enforce`) | `modules/core/src/services/authority-v2-store.ts`, `apps/api/src/authority-v2-wiring.ts` | `wpmc7-authority-store`, `wpmc7-startup-wiring` (api) |
| K8 PC-1 og AU6-vakten | LUKKET HER | `packages/contracts/src/approval-v2.ts`, `apps/api/src/authority-v2-wiring.ts`, `modules/core/src/services/org-profile.ts` | `wpmc7-approval-v2`, `wpmc7-startup-wiring` |
| K9 oppstart, wiring, compose/miljø og policy-CLI | LUKKET HER | `apps/api/src/{authority-v2-wiring,authority-policy-cli,authority-policy-io,authority-policy-main}.ts`, `ops/nas/authority-policy.sh`, `infra/local/{docker-compose.yml,service-env.mjs}` | `wpmc7-startup-wiring`, `wpmc7-authority-policy-cli`, `wpmc7-fix1-registry-guard` (api), `wpmc7-authority-policy` (ops) |
| K10 revisjon og signalport (`AuthoritySignalSink`) | LUKKET HER; **ingen mottaker for signalene = DEFERRED** (§18) | `packages/contracts/src/authority-v2.ts`, `modules/policy/src/authority-v2/{gate,repeat-detector}.ts` | `wpmc7-gate`, `wpmc7-authority-v2` |
| K11 programindeksen | LUKKET HER | `config/program/components/core.policy.json` m.fl. | `program-index-*` (contracts), `wpjx0-*` (core) |
| K12 runbook og runbook-test | LUKKET HER | dette dokumentet | `wpmc7-runbook` (core) |
| MC-4a-kravet «`approverFor` er PARTIAL (MC-7)» | LUKKET HER bak flagget, for BEGGE konsumenter (klasse D v1-godkjenninger i `modules/policy/src/approval-verifier.ts` og signert bildeopplasting i `modules/vision/src/capture.ts`) | `modules/core/src/services/device-service.ts` | `wpmc7-approver-trust` (core) |

## 2. Modellen: et overlegg som kun kan stramme

v2 er et **overlegg** på dagens beslutning i `PolicyGateway` (SOVEREIGN/SCOPED, mandater, v1-godkjenning). Resolveren svarer med nøyaktig én av tre beslutninger: `allow` («v2 har ingen innvending»; dagens beslutning gjelder uendret), `deny` (en lukket kode) eller `require_approval_v2` (en signert godkjenning v2 kreves). To ting kan UTVIDE: (1) en policy kan eksplisitt gi en rolle klasse C-autoritet (`classes.C.authority = roles`; reason `class_c_policy_role`), og (2) policyen bestemmer hvilke roller som kan godkjenne klasse D. Alt annet strammer kun inn. Fail closed overalt: en ukjent klasse, en ukjent styrke, en uleselig policy eller en ekstern tenant uten policy gir `deny`.

| Modus | Hva skjer |
| --- | --- |
| `off` | Ingen gate konstrueres. `PolicyGateway` kjører nøyaktig som main (et strukturelt no-op), ingen databaselesing, ingen revisjon. |
| `observe` | Gaten kjører hele resolveren og skriver KUN revisjon (`authority.would_deny`, `authority.would_require_approval`) og signaler; utfallet endres ALDRI, og verken policy_version-kilden (§10), eier-varselets sammendrag eller en klasse C-utvidelse er på. Godkjenner-tilliten for v1-godkjennere (MC-4a-tabellen) kjører i samme modus (`observe`: kun `device.trust_would_deny`, ingen atferdsendring). |
| `enforce` | Gaten håndhever: `deny`, kravet om v2-godkjenning (PC-1, `approval_only`, kontraktsversjon 2), klasse C-utvidelsen, policy_version-kilden og sammendraget i eier-varselet. En tenant uten policyrad oppfører seg som før (eier-tenant: den implisitte versjon 0), bortsett fra PC-1 og regelen for eksterne tenants. |

Rekkefølgen i `PolicyGateway.authorize()` er uendret opp til gaten; gaten kjører etter kill switch, infra-modus og identitetsvalidering og FØR klassegrenen. `observe` og `enforce` bruker SAMME beregning (samme resolver, samme fakta): det eneste som skiller dem er om utfallet håndheves.

**v2-godkjenning som EKSTRA krav for klasse A, B og C (fiks-runde 1, B-M3).** For klasse D ER godkjenningen autorisasjonen (som før). For klasse A/B/C (kun PC-1 krever en godkjenning der) gjelder klassereglene FØRST (aktiv autentisering for B; mandat eller policyrolle for C; suveren eier som før), og først når de tillater handlingen kreves v2-godkjenningen (verifisert og forbrukt). En handling klassen likevel nekter brenner derfor aldri en engangs-ID, og en godkjenning kan aldri erstatte en klasseregel. En policys klasse C-rollegrant gjelder også for en PC-1-handling i klasse C (godkjenningen er et tillegg).

## 3. Roller (Day-1) og hvem som kan hva

Rollevokabularet er MC-2s lukkede liste (CHECK i `person_tenants.org_roles`), speilet i `authority_policies` og i policyskjemaet. En policy kan aldri gi `viewer_auditor` noe: den er kun lesing/revisjon, kan aldri utføre klasse B+ og aldri godkjenne. En delegat (identitet med `delegation_id`) arver aldri rolleautoritet. Systemrollen heter `system` (det finnes ingen rolle `service`).

| Rolle | Day-1 | I autoritetslister |
| --- | --- | --- |
| `owner` | aktiv | ja |
| `viewer_auditor` | aktiv | aldri |
| `system` | aktiv | ja |
| `admin` | modellert | ja |
| `finance` | modellert | ja |
| `marketing` | modellert | ja |
| `developer` | modellert | ja |
| `support` | modellert | ja |
| `operator` | modellert | ja |

«Modellert» betyr at rollen finnes i vokabularet og kan stå i en policy, men MC-2 lar ingen medlemskap holde den før den er aktivert (`role_not_activated`): i praksis bærer den ingen autoritet i dag.

## 4. Policyformat, versjoner og standardpolicyer

`authority_policies` er én jsonb-rad per (tenant, versjon), **append-only**: en endring er en NY rad med versjon = forrige + 1 (aldri UPDATE; trigger avslår UPDATE, DELETE og TRUNCATE). `policy_digest` er SHA-256 av den kanoniske teksten og kontrolleres ved HVER lesing: en rad hvis innhold er endret uten at kontrollsummen ble regnet om er uleselig og gir `policy_unreadable` (fail closed). **Kontrollsummen er INTEGRITET, ikke AUTENTISITET** (fiks-runde 1, A-F9): den er en ukeyed SHA-256 over policyteksten alene (ikke tenant, versjon, `created_by` eller begrunnelse), så den fanger utilsiktet endring og skrivefeil, men beviser ikke hvem som skrev raden: en som kan skrive til tabellen (admin eller superbruker) kan regne ut en gyldig sum og slå av triggerne (append-only kan omgås med `session_replication_role = replica` eller `DISABLE TRIGGER`, som for repoets øvrige append-only-tabeller; runtime-rollen får `42501` på begge). Beskyttelsen mot en forfalsket policy er rettighetene (runtime har KUN SELECT, se under), ikke summen. «Gjeldende» policy er raden med høyest versjon; versjonene er 1..2147483647 (`POLICY_VERSION_MAX`). **Versjon 0 er den implisitte kode-standarden** (`OWNER_DEFAULT_POLICY`) for en eier-tenant UTEN rad; en ekstern tenant uten rad har ingen policy (B, C og D nektes med `no_policy_external_tenant`; klasse A er uberørt). **Runtime-rollen har KUN SELECT** (fiks-runde 1, A-F2): seeding (versjon 1) og publisering (versjon 2 og senere) er en admin-handling (policy-CLI-en, §15; `migrate`-tjenestens admin-pool), så en kompromittert api/worker hverken kan opprette, endre eller slette en policy (rotten for autoritet skrives aldri av den svakeste rollen). Innsettingsvakten krever versjon = forrige + 1 (hullfri, monoton; to samtidige innsettinger av samme versjon: primærnøkkelen lar kun én vinne) og at hver rolle i en autoritetsliste er en kjent rolle uten `viewer_auditor`; `authority_policies_policy_ck` er NULL-sikker (`{}`, manglende nøkler og feil typer avvises; `classes.B/C/D` må være objekter). **DEFERRED:** en automatisk seeding ved opprettelse av en organisasjon (runtime) finnes ikke; trengs den senere, er det en egen pakke med en funksjon som kjører med eierens rettigheter og setter inn KUN de to malene som literaler (aldri en INSERT-rettighet til runtime).

Formatet er lukket og strengt (`policy_format` er literalen 1; ukjente nøkler avvises på hvert nivå): `classes.B` og `classes.C` har `authority` (`legacy`, `roles` eller `deny`), `roles` (kun når `authority` er `roles`, og da minst én) og `min_auth_strength` (`passive`, `active` eller `signed`); `classes.D` har `authority` (`legacy`, `approval_only` eller `deny`) og `min_auth_strength`. Klasse A (lesing) har ingen regel. `approval` har `contract_min` (1 eller 2), `approver_roles`, `max_ttl_ms`, `require_limit_for_amount` og `distinct_device_always`. `thresholds` er beløpsregler (`currency`, `at_least_minor`, `approver_roles`, `require_distinct_device`): ALLE treffende terskler (samme valuta, beløp >= terskel) må oppfylles av ÉN av godkjennerens roller. `cross_entity` har `extra_actions` (tenantens utvidelse av PC-1-listen) og `require_distinct_device`.

| Grense | Verdi |
| --- | --- |
| Største kanoniske policytekst | 16384 byte (CHECK i databasen har rom for jsonb-teksten: 32768) |
| Terskler | høyst 8 |
| Ekstra kryss-enhet-handlinger | høyst 16 |
| Godkjenningens levetidstak (`max_ttl_ms`) | 1000 ms til 300000 ms (5 minutter) |

Standardpolicyene (`policy-CLI template --kind owner|external`; format `authority / roller / min_auth_strength`, klasse D uten roller):

| Felt | Eier-standard (versjon 0) | Mal for ekstern organisasjon |
| --- | --- | --- |
| `classes.B` | legacy / - / passive | roles / owner,system / active |
| `classes.C` | legacy / - / passive | roles / owner / active |
| `classes.D` | legacy / passive | approval_only / active |
| `approval.contract_min` | 1 | 2 |
| `approval.approver_roles` | owner | owner |
| `approval.max_ttl_ms` | 300000 | 300000 |
| `approval.require_limit_for_amount` | false | true |
| `approval.distinct_device_always` | false | false |
| `cross_entity.require_distinct_device` | false | false |

Eier-standarden er NØYAKTIG dagens oppførsel: `legacy` overalt, v1-godkjenninger godtas, kun eieren godkjenner, ingen terskler. Seeding av versjon 1 for en eier-tenant endrer derfor ingenting utenom PC-1. Malen for en ekstern organisasjon er strengere: roller styrer B og C, klasse D krever alltid en signert v2-godkjenning, og godkjenneren MÅ ha en satt beløpsgrense. Eieren tar den i bruk eksplisitt (aktivering for en ekstern organisasjon er en eierhandling, §17).

## 5. AuthorityResolver: rekkefølge og årsakskoder

Resolveren er ren og deterministisk (ingen I/O, ingen klokke, ingen LLM, kaster aldri: ugyldig input er `deny`/`invalid_input`). Årsakene kommer i FAST rekkefølge: policy, kryss-enhet (PC-1), kun-lese, klasse, rolle, styrke, nedgradering, binding. Klasse A leser aldri policyen (lesing styres av RLS, minnerom og medlemskap), så en uleselig eller manglende policy stopper ikke lesing.

| Årsak | Beslutning | Klientkode |
| --- | --- | --- |
| `legacy_default` | allow | `action_not_permitted` |
| `policy_role_grant` | allow | `action_not_permitted` |
| `pc1_cross_entity` | require_approval_v2 | `approval_required` |
| `policy_approval_only` | require_approval_v2 | `approval_required` |
| `policy_requires_contract_v2` | require_approval_v2 | `approval_required` |
| `invalid_input` | deny | `action_not_permitted` |
| `policy_unreadable` | deny | `action_not_permitted` |
| `no_policy_external_tenant` | deny | `action_not_permitted` |
| `class_denied_by_policy` | deny | `action_not_permitted` |
| `viewer_auditor_read_only` | deny | `action_not_permitted` |
| `role_not_permitted` | deny | `action_not_permitted` |
| `auth_strength_insufficient` | deny | `reauthorization_required` |
| `cross_entity_target_missing` | deny | `action_not_permitted` |
| `cross_entity_target_invalid` | deny | `action_not_permitted` |
| `cross_entity_not_listed` | deny | `action_not_permitted` |
| `approval_downgrade` | deny | `approval_invalid` |
| `binding_unavailable` | deny | `action_not_permitted` |

`allow`-årsakene er ikke avslag; de står i tabellen fordi de er en del av kodelisten (`legacy_default` = v2 har ingen innvending, `policy_role_grant` = policyen ga rollen klasse C-autoritet). Klientkoden for en `allow` brukes aldri (strengeste utfall for en ukjent verdi er `action_not_permitted`). **Journalen** (`policy_decisions`) lagrer resolverens avslag som `authority_v2_<kode>`, godkjenningsavslag som `class_d_v2_<kode>` (v1 bruker `class_d_<kode>`), og godkjent v2 som `class_d_v2_valid_signed_approval` (eller `class_d_v2_valid_signed_approval_pending_commit` når forbruket utsettes til `commit`). Klasse C gjennom en policyrolle lagres som `class_c_policy_role`. **Grensen mot utsiden (fiks-runde 1, B-M1):** `PolicyGateway.finish` leverer for HVERT avslag som oppsto i authority v2 (`authority_v2_*`, `class_d_v2_*`) KUN én av de fem grove, klientsikre kodene (§8) i `AuthorizationResult.reason` (også i avslaget fra `commit()`); den når Tool Gateway (`ToolResult.reason`), API-svarene (`reason` i 403-svarene og i de direkte policy-rutene) og modellen (`explainToolFailure` har egne, grove forklaringer for de fem). **Journalen (`policy_decisions`) og `authority.*`-revisjonen beholder den FULLE koden** (oppslag med `decision_id`). Legacy-avslag (`class_d_*` fra v1, `class_b_requires_active_auth`, `class_c_no_mandate` m.fl.) er uendret, og et ALLOW bærer sin vanlige årsak. Verken rolle, grense, medlemskapsstatus, enhetens tillit, policyversjon, epoke eller hvilken binding som sviktet lekker. Låst på tre nivåer: `wpmc7-fix1-boundary` (policy: gaten og journalen), `wpmc7-fix1-boundary` (tool-gateway: `ToolResult.reason` og `explainToolFailure`) og `wpmc7-fix1-policy-routes` (api: den ekte `server.ts`, også de direkte policy-rutene). **Hele kodetabellen er pinnet (fiks-runde 2, dB-L4):** alle 58 interne koder (17 resolver-årsaker + 41 godkjenningskoder) med forventet klientkode står håndskrevet i `wpmc7-fix1-boundary` (`FULL_TABLE`, aldri utledet av `clientSafeAuthorityReason`), «ingen orakel» er låst for hver `approver_*`-kode (unntatt `approver_epoch_changed` og `approver_device_changed`, som betyr at tilstanden endret seg og gir `reauthorization_required`), og en prefiks-tripwire (dB-I2) feller en tredje kodefamilie: grensen grovkorner KUN strenger som starter med `authority_v2_` eller `class_d_v2_`. **Observabilitet (dB-I3):** `tool.denied`-revisjonen og eierens sikkerhetssenter (`apps/api/src/control-center/security.ts` grupperer `tool.denied`-årsakene) viser nå de fem grove kodene; den FULLE koden står kun i `authority.denied`-revisjonen og i `policy_decisions` (sistnevnte kun med `JARVIS_POLICY_AUDIT_SINK=db`, ellers ringbufferen). Det er bevisst (B-M1), men eieren bør vite det; de fem kodene står ikke i feilkoderegisteret (kun de interne).

**Sikkerhetsbrytere (fiks-runde 1, B-M2; utvidet i fiks-runde 2, dB-L1, dB-L2 og dB-L3).** `SAFETY_SWITCH_ACTIONS` (kode-eid i `packages/contracts/src/authority-v2.ts`) er UNIONEN av fire navngitte lister og har 37 eksakte nøkler `<verktøy>:<handling>`: `KILL_SWITCH_ACTIONS` (8 kill-switch-handlinger; `CLASS_D_EXEMPT_ACTIONS` i tool-gateway AVLEDES av dem), `SELF_RECOVERY_ACTIONS` (8; to er felles med den første), `DIRECT_ROUTE_BRAKES` (3: `infra:pause`, `infra:resume`, `infra:degrade`; direkte policy-ruter i `apps/api/src/server.ts`, ikke registerverktøy) og `CONTAINMENT_ACTIONS` (20: frys og opphev frys av en connector, tilbakekall av credential, enhet og alle enheter, pause og opphev pause av domener og situasjoner, kortfrysing og tilbakekall av autonomibinding, med det nøstede `situations:clear_autonomy_policy`). Paritetstestene mot `isSelfRecoveryAction` og `CLASS_D_EXEMPT_ACTIONS` gjelder KUN de to første listene; en kildevakt (`wpmc7-fix1-policy-routes`) låser at de direkte rutene kaller `authorize` med nøyaktig de tre `infra`-nøklene, og en registervakt (`wpmc7-fix1-registry-guard`) feller en NY registerhandling med bremse- eller frigjøringsnavn (fra fiks-runde 3 også fjerne-/avslutte-familien: `clear`, `close`, `remove`, `reset`, `expire`, `end`) som verken står i listen eller i en begrunnet unntaksliste. I `enforce` hopper resolveren over klassereglene (`class_denied_by_policy`, `role_not_permitted`, `policy_approval_only`, kontraktskravet og klasse C-rollegrant) OG policyfeilene (`policy_unreadable`, `no_policy_external_tenant`) for disse handlingene, og gaten nekter dem ikke når faktakilden feiler (kun en `authority.would_deny`-rad med avgjørelse ALLOW), så v2 aldri er strengere enn v1/`off` for en bryter. Det som GJELDER fortsatt: PC-1 (også når faktakilden feiler: en bryter med en mål-tenant-nøkkel nektes lukket, mens en bryter uten målnøkkel fortsatt virker uten fakta), `invalid_input` og kun-lese-rollen (`viewer_auditor_read_only`). **Stramming mot frigjøring (dB-L3 b):** `SAFETY_TIGHTENING_ACTIONS` (20, en delmengde) er handlingene som STRAMMER (kill switch på, `infra:pause`/`degrade`, frys, tilbakekall, pause, autonomitilbakekall); de øvrige 13 er frigjøring og gjenoppretting, og 4 er lesinger. Policyens styrkekrav (`min_auth_strength`) nekter aldri en stramming (samme bremseprinsipp som `STEP_UP_EXEMPT_ACTIONS` i `apps/api/src/step-up.ts`), men gjelder frigjøring og gjenoppretting (kill switch av, `resume`, opphev frys eller pause, `restore_credential`); en test i `apps/api/test` sammenligner listen med `STEP_UP_EXEMPT_ACTIONS`, med begrunnede unntak. **Step-up er presisert (fiks-runde 3, dB2-4):** legacy step-up er IKKE generelt et Tool Gateway-krav for bryterne. Det håndheves i API-rutene som sender bryterne videre (`stepUpDenial` i `apps/api/src/step-up.ts`, kalt fra `/executive/mutate` og `/owner-controls/connector-credentials` i `apps/api/src/server.ts`, etter handlingsNAVN), og Tool Gateway har `step_up_required` på selve definisjonen kun for `revoke_all_devices` (begge verktøy) og `revoke_autonomy_binding` blant bryterne. 13 av de 20 stramminger har IKKE et step-up-unntatt navn (7 har det); testen innrømmer det rad for rad, og gjennom disse rutene har unntaket i v2 ingen praktisk effekt for de 13 i dag, fordi rutene krever en signert enhetsøkt først (det virker kun for kall som når Tool Gateway uten om rutene). «Aldri nektes av en policy» betyr derfor klassereglene og policyfeil, IKKE PC-1, kun-lese-rollen eller styrkekravet for frigjøring. Policyskjemaet avviser en sikkerhetsbryter i `cross_entity.extra_actions`. **PARTIAL:** `incidents.transition` (klasse B, eierens hendelseslivssyklus) står BEVISST utenfor listene (lead-beslutning: reversibel og ingen bryter), så en policy med klasse B = roles/deny kan nekte den.

**Gjennomslag og kjedevakt (fiks-runde 3, dB2-1).** `executive:revoke_autonomy_binding` er et GJENNOMSLAG: det kaller `situations:list_autonomy_policies` (klasse A) og `situations:clear_autonomy_policy` (klasse C) gjennom Tool Gateway på nytt, og HVERT nøstet kall går gjennom `policy.authorize` igjen. Delta-review 2 fant at det nøstede klasse C-kallet ikke var en bryter: under en policy med klasse C = deny, klasse C = roles uten owner eller en uleselig policyrad slapp den ytre bryteren gjennom i `enforce`, men det nøstede kallet ble nektet, så bremsen var strengere enn i v1 (D-41: ingen kunstig sperre for eieren). Fiksen er at `situations:clear_autonomy_policy` står i både `CONTAINMENT_ACTIONS` og `SAFETY_TIGHTENING_ACTIONS` (unionen 36 -> 37, containment 19 -> 20, stramminger 19 -> 20; frigjøringene er fortsatt 13). To vakter låser det: (1) en ende-til-ende-test mot EKTE Tool Gateway, Policy Gateway med authority v2, `ExecutiveService`, situasjonsverktøyene og Postgres (`wpmc7-fix3-proxy-chain-db`: fem policytilstander x `off`/`observe`/`enforce`; tilbakekallet virker og sletter bindingen, `pause_domain` virker, ingen avslagsrad, og kontrollen at det å GI autonomi, `situations:set_autonomy_policy`, fortsatt nektes som en vanlig klasse C-handling); (2) en KJEDEVAKT (`wpmc7-fix1-registry-guard`, blokk E) som leser kilden (AST) i pakkene som eier bryterne (`modules/executive/src`, `modules/owner-controls/src`, `modules/situations/src`, `modules/finance/src`, og den direkte bremseruten `/infra/` i `server.ts`) og krever at HVERT nøstet verktøykall er en bryter, en klasse A-lesing eller et begrunnet unntak; ikke-bokstavelige kall og kall vakten ikke kan lese feller testen også. Vakten fant 16 nøstede bryterkall, alle i `modules/executive/src/service.ts` (kill switch og gjenoppretting av credential, frys, tilbakekall av credential, enhet og alle enheter, finans-kill-switch, pause av domener og tilbakekall av autonomi-binding), 3 klasse A-lesinger og 6 begrunnede unntak (`situations:resolve` bak `executive:resolve_situation`, lesehjelperens variabelkall, connectorens live-test bak `owner_controls:test_connector`, og situasjonsmotorens egne varsler og autonome ACT). Ingen av de andre bryterne (`executive:pause_domain`, `executive:activate_kill_switch`, `owner_controls:*`, `finance:*`) nøster noe som ikke er en bryter eller en klasse A-lesing. **Kjent grense:** et gjennomslag som går via en injisert funksjon i stedet for `gateway.execute` (ingen i dag) ses ikke av vakten; en ny bryter-pakke må inn i skanningen (testen feller en bryter med et verktøy-id uten eier-pakke).

**Bevisste unntak fra bryterlisten (fiks-runde 3, dB2-5).** Seks handlinger som ligner på en stramming er BEVISST IKKE brytere, og det er et valg, ikke en glipp: `comms:revoke_account`, `executive:cancel_task`, `finance_neonomics:revoke_consent`, `finance:revoke_vendor_provider_binding`, `finance:cancel_payment_intent` og `finance_vipps:cancel_payment`. En policy skal kunne begrense hvem som får stoppe en jobb, avbryte en betaling eller koble fra en konto; en bryterstatus ville gjort policyen virkningsløs for dem, og legacy-reglene (klasse, eier og suverenitet, kill switch og verktøyets egen eier-sjekk) gjelder for dem uendret. De står i unntakslisten i `wpmc7-fix1-registry-guard` med en skriftlig begrunnelse. Fjerne-/avslutte-familien (`clear`, `close`, `remove`, `reset`, `expire`, `end`) ga 13 nye treff i registervakten (dB2-2): én bryter (`situations:clear_autonomy_policy`) og tolv unntak, blant dem `finance_wallester:close_card` (en irreversibel kortlukking er ingen bremse: kortbremsen er `freeze_card` og `unfreeze_card`, begge brytere).

## 6. PC-1: juridisk-enhet-grensen

PC-1 er deterministisk (aldri LLM-avgjort) og gjelder ALLE klasser og ALLE identiteter, også en suveren eier. En handling som flytter penger eller data mellom to juridiske enheter (= to tenants) krever alltid en signert v2-godkjenning i `enforce` (i `observe`: `authority.would_require_approval`). Den lukkede, kode-eide listen (navnene er reservert fra første dag; ingen av dem finnes som verktøy i dag):

| Handling (`verktøy.handling`) |
| --- |
| `finance.transfer_between_entities` |
| `finance.submit_intercompany_payment` |
| `memory.copy_to_tenant` |
| `memory.move_to_tenant` |
| `data.export_to_tenant` |
| `data.share_with_tenant` |

En policy kan UTVIDE listen per tenant (`cross_entity.extra_actions`, høyst 16), aldri innskrenke den, og en pengehandling (spend-binding) kan ikke også være en kryss-enhet-handling. Målet utledes av parameternavnene (lukket liste, aldri en klientpåstand): `target_tenant_id`, `destination_tenant_id`, `counterparty_tenant_id`, `to_tenant_id` og `recipient_tenant_id`. Reglene (fail closed):

1. En mål-nøkkel med en verdi som ikke er en gyldig tenant-id, eller to nøkler som peker på ulike tenants, er `cross_entity_target_invalid` (for alle handlinger).
2. En listet handling MÅ bære en mål-tenant som er en ANNEN enn identitetens (`cross_entity_target_missing` ellers; eget tenant-mål er `cross_entity_target_invalid`).
3. En handling som IKKE er listet men peker på en annen tenant er `cross_entity_not_listed` (DENY): en ikke-listet handling kan aldri flytte noe mellom tenants.
4. Ellers er handlingen ikke kryss-enhet.

Bindingen for en kryss-enhet-handling er alltid mål-tenanten (valgfritt også beløp og valuta, som da kommer sammen). Aktivering for eksterne tenants er en eierhandling og anbefales ved første eksterne tenant (§17).

**Begrensninger (fiks-runde 1, B-L1 og B-L3).** PC-1 er NAVNEBASERT: den ser kun de fem mål-nøklene på toppnivå og de reserverte handlingsnavnene (pluss tenantens `extra_actions`); et fremtidig verktøy som bærer en tenant- eller organisasjonsreferanse under et annet navn ville ikke blitt sett. Derfor går `wpmc7-fix1-registry-guard` (api) gjennom ALLE skjemanøkler i de ekte verktøydefinisjonene (alle fabrikkene `main.ts` spreder inn i `additionalTools`, alle flagg på) og feiler når en nøkkel som ligner på tenant/org ikke er `tenant_id` på toppnivå, en av de fem PC-1-nøklene på toppnivå eller et begrunnet unntak i testen (i dag kun kontaktkortets firmanavn i `comms.contacts_create` og `comms.contacts_update`); en kildevakt feiler når `main.ts` får en ny fabrikk testen ikke kjenner. **PARTIAL:** en tenant-utvidet handling (`extra_actions`) som er registrert som klasse A uten mål-nøkkel slipper gjennom (lesing: fakta leses ikke), mens B/C/D uten mål nektes (`cross_entity_target_missing`); eier-varselets sammendrag har ikke mål eller beløp for utvidede handlinger (`approvalBindingRule` dekker kun den reserverte listen). CLI-en advarer om dette ved publisering. **Blindsone (fiks-runde 2, dB-I1; RG3 i mutantlisten):** 14 verktøy har fritt formede objekt-noder i skjemaet (blant andre `mcp_zapier.call_tool.arguments`, `situations.set_autonomy_policy.parameters`, `situations.subscribe.filter`, `consent.record_decision.evidence`, `growth.add_experiment_variant.creative`, `notion.create_page.{parent,properties}` og `github.dispatch_workflow.inputs`): en tenant-referanse nøstet i en slik node er usynlig for PC-1 (kun de fem toppnivånøklene) og for registervakten. Stikkprøven av de Jarvis-interne verktøyene viser at tenanten kun tas fra identiteten og at nøstede nøkler aldri tolkes som tenant, så det er ikke utnyttbart i dag, men vakten kan ikke bevise det for en fremtidig node. `owner_controls`/`executive` `revoke_all_devices` med `scope=person_all_orgs` har kryss-organisasjonseffekt uten mål-nøkkel (MC-4a-design: eierens egen person).

## 7. Godkjenning v2: kontrakten og bindingene

`SignedApprovalV2Schema` (`packages/contracts/src/approval-v2.ts`) er en NY kontraktsversjon ved siden av v1: v1 og `approvalSigningBytes` er byte-like som før. En v2-godkjenning binder alt v1 binder (verktøy, handling, `parameters_hash`, tenant, forespørrende person, godkjennende person og enhet, utstedt/utløp, engangs-ID) PLUSS `policy_version` (den eksakte policyen som ga lov; 0 for den implisitte standarden), `request_digest` (SAMME T1-digest som verktøy-ledgeren, med verktøydefinisjonens utelatte parametere: ÉN binding, ingen ny hash-definisjon), `amount`, `currency` og `target`, og `second_device_evidence`. De fire siste feltene er ALLTID med i den signerte nyttelasten (`null` når de ikke gjelder), så et felt aldri kan strippes eller legges til uten at signaturen brytes.

**Versjonsseparasjon:** v2-bytene begynner med domenet `jarvis.signed-approval.v2` + linjeskift, v1-bytene begynner med `{`; en v1-signatur kan aldri verifisere som v2 (eller omvendt), og `contract_version: 2` står i tillegg i den kanoniske nyttelasten. Den andre enhetens bytes har et eget domene (`jarvis.signed-approval.v2.second-device`). Engangs-ID-en (`nonce`, 16-128 tegn) er global primærnøkkel: én engangs-ID kan brukes ÉN gang uansett kontraktsversjon, tenant og policyversjon. Kravet om v2 i stedet for v1 er `approval_downgrade` (§5).

Beløp, valuta og mål utledes av en LUKKET, kode-eid ekstraktor pr (verktøy, handling), **aldri** fra godkjenningens eller klientens påstand. De fire pengehandlingene i klasse D leser de samme parameterne som `boundExpectationReason` i `modules/tool-gateway/src/finance-class-d.ts` (eierens bundne bekreftelse setter dem, og preflight sammenligner dem med den ferske tilstanden): `expected_amount_ore` (heltall i minste enhet, > 0, høyst 1000000000000, samme tak som `MAX_AMOUNT_MINOR_UNITS`), `expected_currency` (tre store bokstaver) og `expected_recipient` (64 hex-tegn: mottakerens digest, aldri et kontonummer).

| Handling | Type | Binding |
| --- | --- | --- |
| `finance.submit_payment_intent` | spend | beløp, valuta, mottaker-digest |
| `finance_stripe.submit_refund` | spend | beløp, valuta, mottaker-digest |
| `finance_vipps.submit_capture` | spend | beløp, valuta, mottaker-digest |
| `finance_vipps.submit_refund` | spend | beløp, valuta, mottaker-digest |
| `finance.transfer_between_entities` | cross_entity | mål-tenant (valgfritt beløp og valuta) |
| `finance.submit_intercompany_payment` | cross_entity | mål-tenant (valgfritt beløp og valuta) |
| `memory.copy_to_tenant` | cross_entity | mål-tenant (valgfritt beløp og valuta) |
| `memory.move_to_tenant` | cross_entity | mål-tenant (valgfritt beløp og valuta) |
| `data.export_to_tenant` | cross_entity | mål-tenant (valgfritt beløp og valuta) |
| `data.share_with_tenant` | cross_entity | mål-tenant (valgfritt beløp og valuta) |

Levetid: høyst 300000 ms (5 minutter; policyen kan bare stramme inn), og en godkjenning utstedt mer enn 30000 ms frem i tid avvises. Kan bindingen ikke utledes av parametrene for en handling som krever den, er svaret `binding_unavailable` (DENY).

### 7.1 Produksjonsinngangen (WP-MC7b): slik blir en godkjenning signert og sendt inn

WP-MC7 krevde v2-godkjenninger i `enforce`, men ingen produksjonsrute tok imot en (kun dev-ruten `/tools/critical-demo`), så handlingen kunne aldri godkjennes (fail closed). WP-MC7b kobler inngangen. Verifikator, engangs-ID, levetid og enhets- og medlemskapskontroll er uendret, og det finnes ingen ny godkjenningsform.

1. **Det som skal signeres (`approval_request`).** Når gatewayen i `enforce` avslår fordi en v2-godkjenning MANGLER, får den innloggede kallerens egen forespørsel tilbake `{contract_version, tool_id, action, parameters_hash, request_digest, tenant_id, person_id, policy_version, amount, currency, target, distinct_device_required, max_ttl_ms, reason}`. Serveren beregner alt med de samme funksjonene som verifikatoren (bindingen fra den lukkede ekstraktoren; kravet om distinkt enhet og lengste levetid fra samme funksjon som avgjør det i verifikatoren), aldri av en klientpåstand. Den gis ikke ved en ugyldig godkjenning, andre avslag eller i `off`/`observe`, står aldri i revisjonen, og modellen ser den ikke.
2. **Rutene.** `/executive/mutate`, `/executive/query` og `/confirmations` (kun `decide` med `approve`) tar et valgfritt `approval` (et objekt) og gir det UENDRET til `ToolGateway.execute` for nøyaktig det kallet. Noe annet enn et objekt er 400 `approval_malformed`, en godkjenning på et annet `/confirmations`-kall er 400 `approval_not_applicable`. Grant- og step-up-rekkefølgen er uendret. Feltet finnes KUN i `enforce`: i `off`/`observe` er `approval` et ukjent felt (400) som før. En v1-godkjenning gis også uendret videre, og gjelder bare der policyen godtar v1.
3. **Bekreftelsen brennes ikke** når godkjenningen mangler: den settes tilbake til `pending` (bare samme person og tenant, bare når ingenting er utført og enhetene bak den ikke er tilbakekalt; revisjon `confirmation.restored`), og svaret er 409 med `executed: false` og `approval_request` (chat og dashbord sier at godkjenningen må signeres og at ingenting er utført). Kan kortet ikke settes tilbake (avvist, sveipet eller enheten tilbakekalt mens kallet ble behandlet), skrives verken resultat eller utførelsestid, og svaret er det vanlige 404 `not_pending` (`confirmation_not_pending_or_expired`) uten `approval_request`. Et UGYLDIG signaturforsøk bruker bekreftelsen som før (be på nytt).
4. **Signeringsklienten** bygger v2-nyttelasten av feltene i `approval_request` (uten `reason`, `distinct_device_required` og `max_ttl_ms`, som er KRAV til nyttelasten) pluss `approver_person_id`, `approving_device_id`, `issued_at`, `expires_at`, `nonce` og `second_device_evidence: null`, signerer `approvalV2SigningBytes(payload)` med enhetens Ed25519-nøkkel og sender `approval` sammen med godkjenningen av SAMME bekreftelse. `expires_at` minus `issued_at` kan være høyst `max_ttl_ms`; er `distinct_device_required` sann, kan ingen godkjenning gis før en andre-enhetskilde finnes (§18).
5. **Eierens nei går aldri tapt.** Et nei mens kortet er under behandling (tatt, uten utfall) lagres (`rejected`, revisjonen merkes `in_flight`, svaret bærer `approval_in_progress: true`), og stopp- og tilbakekallingssveipene (revoke-all, recovery og tilkoblingstilbakekalling) setter også slike kort til `expired`: gjenopprettingen kan aldri gjenopplive dem. Var utførelsen allerede i gang og lykkes likevel, står kortet `consumed` med resultatet (historikken er sann).
6. **Prompt-utfallet «godkjent»** settes først når resultatet av kallet lagres (`recordResult`), aldri ved uttaket: manglet signaturen, lagres ingenting, et senere nei eller utløp registreres, og agentstien får nedkjøling.

**Bevis.** MC-04 (`modules/system/test/flows/identity/mc-04.flow.test.ts`): ekte api-prosesser i `observe` og `enforce`, harnessen som signeringsklient med en ekte enhetsnøkkel, Stripe-refusjonen som pengehandling (gyldig signatur utfører én gang; endret parameter, beløp eller mottaker, feil person, fremmed nøkkel, utløpt og gjenbrukt engangs-ID nektes; to samtidige gir én utførelse; en annen tenant kommer ingen vei). Ruter, gateway, bekreftelseslager, kortmeldinger og differensialtest med flagget AV: `wpmc7b-approval-request` (policy og tool-gateway), `wpmc7b-approval-ingress-routes`, `wpmc7b-confirmation-processing` og `wpmc7b-web-confirmation` (api) og `wpmc7b-confirmation-restore` (core); sveipene og prompt-utfallet står i `wpmc4a-revoke-all`, `wpmc4b-recovery`, `wpmc4b-prompt-ledger` og `wpmc6a-registry`. Grensene står i §18.

## 8. Verifikator v2: rekkefølge og avslagskoder

`verifyApprovalV2` har en FAST rekkefølge, og hvert avslag er en egen, lukket kode: 1 struktur og versjon, 2 enhet (registrert i FORESPØRSELENS tenant og eid av godkjenneren), 3 enhetens tillit (MC-4a-tabellen for klasse D: `limited` signerer aldri D, `revoked` aldri, posture må finnes og være fersk; manglende fakta er `revoked`), 4 godkjennerens medlemskap (status, vindu, organisasjon, epoke), 5 rolle og beløpsgrense mot policyen (beløpet kommer fra den FORVENTEDE bindingen, ikke fra godkjenningen), 6 signatur (Ed25519 over de domeneseparerte bytene), 7 binding, 8 tid, 9 distinct-device, og 10 engangsforbruket (§9). En godkjenning som feiler en port brenner ikke engangs-ID-en: forbruket er et eget steg etter at alle sjekker er bestått. De 41 kodene med klientkoden de mapper til:

| Steg | Kode | Klientkode |
| --- | --- | --- |
| 1 | `malformed_approval_v2` | `approval_invalid` |
| 2 | `unknown_device` | `approval_not_authorized` |
| 2 | `device_tenant_mismatch` | `approval_not_authorized` |
| 2 | `approver_mismatch` | `approval_not_authorized` |
| 3 | `approver_device_limited` | `approval_not_authorized` |
| 3 | `approver_device_revoked` | `approval_not_authorized` |
| 3 | `approver_device_posture_missing` | `approval_not_authorized` |
| 3 | `approver_device_posture_stale` | `approval_not_authorized` |
| 4 | `approver_membership_missing` | `approval_not_authorized` |
| 4 | `approver_membership_not_active` | `approval_not_authorized` |
| 4 | `approver_membership_not_started` | `approval_not_authorized` |
| 4 | `approver_membership_expired` | `approval_not_authorized` |
| 4 | `approver_org_not_active` | `approval_not_authorized` |
| 5 | `approver_role_not_permitted` | `approval_not_authorized` |
| 5 | `approver_limit_missing` | `approval_not_authorized` |
| 5 | `approver_limit_currency_mismatch` | `approval_not_authorized` |
| 5 | `approver_limit_exceeded` | `approval_not_authorized` |
| 6 | `invalid_signature` | `approval_invalid` |
| 7 | `tenant_mismatch` | `approval_invalid` |
| 7 | `person_mismatch` | `approval_invalid` |
| 7 | `tool_mismatch` | `approval_invalid` |
| 7 | `action_mismatch` | `approval_invalid` |
| 7 | `parameters_mismatch` | `approval_invalid` |
| 7 | `request_digest_mismatch` | `approval_invalid` |
| 7 | `policy_version_mismatch` | `reauthorization_required` |
| 7 | `amount_mismatch` | `approval_invalid` |
| 7 | `currency_mismatch` | `approval_invalid` |
| 7 | `target_mismatch` | `approval_invalid` |
| 7 | `binding_missing` | `approval_invalid` |
| 7 | `binding_not_applicable` | `approval_invalid` |
| 8 | `issued_in_future` | `approval_invalid` |
| 8 | `ttl_exceeded` | `approval_invalid` |
| 8 | `expired` | `approval_invalid` |
| 9 | `second_device_required` | `approval_required` |
| 9 | `second_device_unavailable` | `approval_not_authorized` |
| 9 | `second_device_invalid` | `approval_not_authorized` |
| 10 | `nonce_already_used` | `approval_invalid` |
| 10 | `nonce_store_error` | `approval_invalid` |
| 10 | `approver_epoch_changed` | `reauthorization_required` |
| 10 | `approver_device_changed` | `reauthorization_required` |
| 10 | `policy_version_changed` | `reauthorization_required` |

De fem klientkodene er `approval_required`, `approval_invalid`, `approval_not_authorized`, `reauthorization_required` og `action_not_permitted`. En ukjent intern kode mapper til `action_not_permitted` (den strengeste). Rolle- og grense-sjekken (steg 5): godkjennerens roller MÅ gi myndighet i policyen (`approval.approver_roles`; `viewer_auditor` og roller utenfor listen aldri), ÉN av rollene MÅ oppfylle ALLE treffende terskler, og beløpet MÅ være innenfor godkjennerens grense (`limits.approval_limit_minor` og `approval_currency` fra MC-2s medlemskap; valutaen må være lik; uten satt grense kun hvis policyen ikke krever en; en uleselig `limits` er fail closed for beløp). En policy som krever en andre enhet (`distinct_device_always`, en terskel eller PC-1) gir `second_device_required` uten bevis og **`second_device_unavailable` (DENY) fordi det ikke finnes en kilde til en andre enhet** (MC-4b er DEFERRED, §18).

## 9. Engangsforbruket og TOCTOU

Forbruket (`PgApprovalConsumerV2`) er ÉN betinget INSERT i `approvals`: i SAMME setning (alle delspørringer ser samme øyeblikksbilde) sjekkes (1) at godkjennerens medlemskap er brukbart nå og epoken er den verifikatoren leste (roller, grenser, status og vindu endrer epoken), (2) at enheten ikke er tilbakekalt, eies av godkjenneren, er `trusted` og har SAMME nøkkelavtrykk, og (3) at policyversjonen fortsatt er den godkjenningen ble bundet til (ingen rad = 0). Raden settes inn KUN når alle tre holder; `ON CONFLICT (nonce) DO NOTHING` gjør engangs-ID-en global. Sluttspørringen gir flaggene fra SAMME øyeblikksbilde, så avslagsårsaken er sammenhengende: enheten svikter gir `approver_device_changed`, medlemskapet/epoken gir `approver_epoch_changed`, policyversjonen gir `policy_version_changed`, ellers var engangs-ID-en brukt (`nonce_already_used`, også når den ble brukt i en annen tenant eller med kontraktsversjon 1). En databasefeil er `nonce_store_error` (fail closed, ingen utførelse).

**Ærlig om garantien:** runtime-rollen har bevisst kun SELECT og INSERT på `person_tenants` og `organizations` (minste privilegium, MC-2), og `FOR SHARE` krever UPDATE-rettighet, så det finnes ingen radlås. Garantien er «beslutningen tas på tilstanden i denne setningens øyeblikksbilde» (READ COMMITTED): en endring som er committet FØR setningen starter blir sett; en som committes etter er ordnet ETTER forbruket. Det er samme rekkefølge enhver godkjenning har mot selve utførelsen (forbruk først, så handling). Interleaving-testene i `wpmc7-approval-consume` beviser dette mot ekte Postgres (tilbakekalling, nøkkelrotasjon, medlemskapsendring og ny policyversjon rett før og rett etter forbruket, og samtidige forbruk av samme engangs-ID).

Tre presiseringer (fiks-runde 1): (1) forbruket sjekker IKKE `expires_at` på nytt (kun verifikatoren gjør det, som i v1; levetiden er høyst 5 minutter); (2) `devices` har UPDATE-rettighet for runtime, så en radlås på enhetsraden VAR mulig: at enhetssjekken likevel er snapshot-basert er et valg (samme modell for alle tre delspørringene), ikke en rettighetsgrense; (3) tenant-filtrene i setningen (`pt.tenant_id`, `d.tenant_id`, `ap.tenant_id`) er dybdeforsvar mot RLS, og de er låst med en admin-pool (RLS omgått) i `wpmc7-approval-consume` (seksjon E: et brukbart medlemskap, en tillitsverdig enhet eller en høyere policyversjon i en ANNEN tenant redder aldri forbruket).

## 10. policy_version-kilden for MC-3 (K7)

MC-3 (`SessionGrantService`) lagrer og sammenligner `session_grants.policy_version` kun når en kilde er koblet. `PgPolicyVersionSource.current(tenant)` gir versjonen til den gjeldende policyen, `null` når tenanten ikke har noen policyrad (ingen policybinding, som i dag), og KASTER når raden er uleselig (feil format eller kontrollsum): MC-3 nekter da utstedelse og verifisering som `policy_version_unavailable` (fail closed). Kilden bindes KUN i `enforce` (`runtime.grants`): `observe` endrer aldri atferd, og med flagget AV er grants-opsjonene et tomt objekt (verdien er alltid `NULL` som før). Et grant utstedt uten policyrad (eller før `enforce`) har `policy_version` `NULL` og påvirkes ikke av en senere publisering (MC-3-semantikken «grant uten versjon er upåvirket»); autoriteten avgjøres uansett pr handling av gaten, så dette gjelder sesjonslevetiden, ikke en autoritetsvei. En ny policyversjon gjør utstedte grants med en bundet versjon ugyldige (`grant_policy_version_changed` i MC-3); bruk policy-CLI-en når ingen kritisk sesjon pågår.

## 11. AU6-vakten og eierkonfigurasjonen

En EKSTERN organisasjon i `owner_tenants` ville gjort plattformeieren suveren (autonom klasse D uten godkjenning) i en annen juridisk enhet. Med flagget PÅ søker oppstarten etter slike tenants (`findExternalOwnerTenants`, MC-2): `enforce` **nekter å starte** (`external_tenant_in_owner_tenants_refusing_to_start`), `observe` loggfører (`authority_v2_external_tenant_in_owner_tenants_observed`) og sender signalet `external_tenant_in_owner_tenants` slik at eieren ser det FØR `enforce`. Rettelsen er å fjerne tenanten fra eierens tenantliste i miljøet. Eier-tenantene (`owner_tenants`) bestemmer også hvilke tenants gaten behandler som `owner_sovereign` (implisitt policy versjon 0); alle andre er «other» (ingen policy = B/C/D nektes).

## 12. Revisjon og signaler

Revisjon skrives best-effort gjennom den ene revisjonsskriveren (skanning og redaksjon gjelder) og kan aldri endre en avgjørelse (en feil telles og ignoreres). Nyttelasten er KUN faste koder og tall: `mode`, `stage`, `class`, `policy_version`, `contract`, `pc1` og `reasons` (høyst 8; alt ukjent blir `unknown`). Verktøy og handling står i radens egne kolonner; parametre, beløp, valuta, mål, personer, enheter og token er aldri med.

| Revisjonstype | Beslutning | Når |
| --- | --- | --- |
| `authority.would_deny` | ALLOW | `observe`: resolveren ville nektet (årsak `authority_v2_<kode>`); `enforce`: en sikkerhetsbryter (§5) som slapp gjennom fordi policyraden var uleselig eller faktakilden feilet (årsak `authority_v2_policy_unreadable`; v2 kunne ikke vurdere den, v1 avgjør) |
| `authority.would_require_approval` | ALLOW | `observe`: resolveren ville krevd en v2-godkjenning (og ingen v2 fulgte med) |
| `authority.denied` | DENY | `enforce`: resolver-avslag (trinn `resolve`), «godkjenning kreves» (trinn `resolve`, kontrakt `none`, kun revisjon), verifikator-avslag (trinn `approval`) og forbruksavslag (trinn `consume`) |
| `authority.policy_published` | ALLOW | policy-CLI-en eller seeding skrev en ny versjon (`version`, `supersedes`, `policy_digest`, `contract_min`; årsak `policy_seeded` eller `policy_published`; aldri innholdet eller begrunnelsen) |

Trinnene er `resolve`, `approval` og `consume`. Signalporten `AuthoritySignalSink` (som MC-4a sin `DeviceTrustSignalSink`) har ingen avhengighet til MC-13a. Produksjonsmottakeren er en strukturert loggline (`authority_signal`; kun id-er og faste koder), testmottakeren er `RecordingAuthoritySignalSink`; kobling mot en sikkerhetshendelsesplattform er DEFERRED (§18).

| Signal | Når |
| --- | --- |
| `approval_denied` | et godkjenningsavslag (verifikator eller forbruk) |
| `approval_replay` | `nonce_already_used` (en gjenbrukt engangs-ID) |
| `pc1_hit` | en kryss-enhet-handling ble vurdert |
| `policy_version_changed` | `policy_version_mismatch`/`policy_version_changed`, eller versjonen for en tenant er en annen enn forrige gang gaten så den |
| `class_d_denials_repeated` | 5 avslag pr 10 minutter pr (tenant, enhet, person) (telleren nullstilles ved signalet) |
| `external_tenant_in_owner_tenants` | AU6-vakten i `observe` |

«Godkjenning kreves» (klienten henter en godkjenning og prøver igjen) er det NORMALE første steget og gir derfor verken signal eller telling mot «gjentatte avslag». Gaten har tellere for feil i revisjon, signal og faktakilde (`stats()`), kun i prosessens minne (ingen rute eller metrikk viser dem i denne pakken, §18).

## 13. Flagg og oppstart

ÉN ny miljøvariabel, `JARVIS_MC_AUTHORITY_V2`, leses ÉN gang per prosess (`apps/api/src/authority-v2-wiring.ts`; api OG worker, fordi begge bygger en `PolicyGateway`). **Policy-CLI-en (`migrate`-tjenesten) leser den IKKE** (fiks-runde 1, A-F4): flagget settes kun i api og worker, og CLI-en sier derfor ærlig «modus ukjent her: se api/worker» i stedet for å gjette fra sitt eget miljø. Begge kaller `authorityV2ForProcess` med eierens person og SAMME tenantliste som Policy Gateway og credentialBinding allerede bruker (ingen tredje, uavhengig kopi av eierlisten). Verdiene er EKSAKTE strenger: `off`, `observe` eller `enforce`; usatt og tom streng (compose sender tom streng for en usatt variabel) er `off`. **En ukjent verdi (`true`, `1`, `Enforce`, med blanke) er en oppstartsfeil**: api og worker **nekter å starte** (kode 1) med en melding som kun bærer problemkoden `authority_v2_mode_invalid`, aldri verdien, så en skrivefeil kan aldri ende som en stille `off` eller en stille `enforce`.

**AV betyr:** ingen databaselesing, ingen gate, tomme objekter. **PÅ:** (1) oppstarten kontrollerer at migrasjon 160, 163, 165 og 166 er kjørt (fem `LIMIT 0`-spørringer; en feil stopper oppstarten), (2) AU6-vakten (§11), (3) gaten gis til `PolicyGateway`, (4) `applyToDevices` kobler MC-4a-tilliten for v1-godkjennere (klasse D = `signed`), (5) kun `enforce`: policy_version-kilden (§10) og sammendraget i eier-varselet.

| Melding | Når |
| --- | --- |
| `mc_authority_v2_enabled` | PÅ og oppstart OK (logger modus og antall eier-tenants) |
| `mc_authority_v2_config_invalid_refusing_to_start` | ukjent verdi |
| `mc_authority_v2_startup_failed_refusing_to_start` | manglende migrasjon eller databasefeil |
| `external_tenant_in_owner_tenants_refusing_to_start` | `enforce` med en ekstern tenant i eierlisten |
| `authority_v2_external_tenant_in_owner_tenants_observed` | `observe` med en ekstern tenant i eierlisten |
| `authority_signal` | signalmottakeren i produksjon |

**Kostnad:** med flagget PÅ leser gaten policyen og forespørrerens roller (to små spørringer i én transaksjon) for HVER klasse B-, C- og D-autorisasjon, uten cache (en endring gjelder umiddelbart i alle prosesser); klasse A leser ingenting (med mindre en kryss-enhet-handling er i spill). Et godkjenningsforbruk er én ekstra setning. Målt kostnad mot en ekte belastning finnes ikke (§18).

Flagget står i `.env.example` (kommentert; standarden er AV), i `infra/local/docker-compose.yml` for api og worker (aldri migrate, voice eller browser) og i `infra/local/service-env.mjs`. Eier-varselets sammendrag (`approval_summary`: organisasjon, handling, mål og beløp i minste enhet, utledet av samme binding som godkjenningen) er grunnlaget mot MFA-utmattelse: eieren ser hva som faktisk signeres.

## 14. Utrulling AV -> observe -> enforce

1. **Migrasjon 165 og 166** kjøres (forover-only; kun nye kolonner og en ny tabell). Flagget forblir AV: ingenting endres.
2. **Seed policyer** (policy-CLI-en, §15): `seed --kind owner` for eierens egne tenants endrer ingenting utenom PC-1; `seed --kind external` gir en ekstern organisasjon malen. Kjør alltid dry-run først.
3. **Klassifiser enheter FØR `enforce`:** en enhet uten verifisert innrullingsmetode kan ikke godkjenne klasse D (MC-4a-regelen; standardpolicyen for klasse D har `on_missing: deny`). Se hvilke enheter som er berørt: `SELECT device_kind_source, trust_state, count(*) FROM devices WHERE revoked_at IS NULL GROUP BY 1, 2;`. Eieren må klassifisere eller rulle inn enheter på nytt FØR `enforce`, ellers kan eieren selv ikke godkjenne.
4. **`observe`:** sett `JARVIS_MC_AUTHORITY_V2=observe` og start api og worker på nytt. Les «ville nektet»: `SELECT type, reason, count(*) AS n, min(at) AS first_at FROM audit_events WHERE type IN ('authority.would_deny', 'authority.would_require_approval') GROUP BY 1, 2 ORDER BY 3 DESC;` og enhetstillit for v1-godkjennere: `SELECT reason, count(*) FROM audit_events WHERE type = 'device.trust_would_deny' GROUP BY 1;`. Hver `authority_v2_<kode>` skal være forklart før du går videre.
5. **`enforce`:** sett `JARVIS_MC_AUTHORITY_V2=enforce` og start på nytt. Følg `authority.denied`: `SELECT reason, payload->>'stage' AS stage, count(*) FROM audit_events WHERE type = 'authority.denied' GROUP BY 1, 2 ORDER BY 3 DESC;`. «Låst ute?»: se rollback (§16).

Rekkefølgen er fast. Gå aldri rett til `enforce` i produksjon uten steg 3 og 4.

## 15. Policy-CLI på NAS

`ops/nas/authority-policy.sh <kommando> ...` kjører `apps/api/src/authority-policy-main.ts` i `migrate`-tjenesten (kun den har admin-databasetilgangen; api og worker har den bevisst IKKE, og runtime-rollen har kun SELECT på `authority_policies`). Authority v2 har INGEN nettverksrute som kan publisere en policy: det er en eksplisitt eierhandling på eierens egen maskin. Alle skrivende kommandoer er en **DRY-RUN uten `--confirm`**, og `--confirm` må være NØYAKTIG tenant-id-en.

| Kommando | Virkning |
| --- | --- |
| `status --tenant <id>` | les: relasjon, gjeldende policy (versjon, kontrollsum, innhold i klartekst) og historikk; skriver aldri |
| `verify --tenant <id>` | les: format og kontrollsum for HVER versjon (en uleselig versjon gir exit 3) |
| `template --kind owner\|external` | skriver standardpolicyen som JSON (ingen database) |
| `seed --tenant <id> --kind owner\|external --reason <tekst> [--confirm <id>]` | versjon 1 (kun når tenanten ingen policy har; eier-standarden aldri for en ekstern organisasjon) |
| `publish --tenant <id> (--file <sti> \| --stdin) --reason <tekst> [--confirm <id>]` | neste versjon (forrige + 1) fra JSON; valideres strengt FØR noe skrives; viser endringene mot gjeldende |

Exit-kode **0** = ok eller dry-run, **2** = feil bruk, ugyldig input eller feil bekreftelse, **3** = avvist av reglene eller databasen. Publiseringens avslagskoder er `policy_invalid`, `reason_invalid`, `actor_invalid`, `tenant_not_found`, `version_conflict`, `insufficient_privilege` (en pool uten INSERT-rettighet, f.eks. runtime-rollen), `role_invalid` og `version_limit`. Begrunnelsen skannes for hemmeligheter før lagring og skrives aldri ut igjen. **Modus og advarsler (fiks-runde 1):** CLI-en kjører i `migrate`-tjenesten, der flagget ikke er satt, og leser det derfor ikke: utskriften sier «modus ukjent her: se api/worker» og at policyen håndheves av api/worker når de kjører `enforce` (aldri «håndheves ikke»). `status` og de skrivende kommandoene (dry-run og utført) skriver `ADVARSEL:`-linjer (kun informasjon, aldri en blokkering) for en policy som (a) har klasse D = `legacy` og `contract_min` = 1 med egne godkjennerroller, terskler, krav om beløpsgrense, distinkt enhet eller en kortere maks levetid (disse gjelder KUN v2-godkjenninger; en v1-godkjenning fra en eier omgår dem, og v1 bruker alltid det globale taket `APPROVAL_MAX_TTL_MS`), (b) krever distinkt enhet (ingen kilde før MC-4b: hver slik godkjenning avslås med `second_device_unavailable`), (c) har en terskel ingen rolle kan oppfylle sammen med godkjennerlisten, (d) bruker roller som er modellert men ikke aktivert (`role_not_activated`) eller lister uten en aktiv rolle, (e) i en eier-tenant nekter den suverene eieren, eller krever en v2-godkjenning for, alminnelige handlinger (klasse B, C eller D = `deny`, B/C = `roles` uten `owner`, D = `approval_only`; D-41: ingen kunstig sperre; sikkerhetsbryterne er unntatt klassereglene, men IKKE styrkekravet for frigjøring), (f) i en eier-tenant krever en `min_auth_strength` en svakere økt ikke oppfyller (stramming er unntatt, frigjøring og gjenoppretting er det ikke), (g) har en `max_ttl_ms` kortere enn standardlevetiden til en signert v2-godkjenning (`APPROVAL_V2_DEFAULT_TTL_MS`, 60 s: standardsignerte godkjenninger avslås med `ttl_exceeded`), eller (h) har PC-1-utvidelser (§6). Eier-advarslene (e) og (f) avgjøres av SELVE resolveren (den suverene eierens utfall), så de kan ikke drive fra reglene. **Advarslene er IKKE uttømmende:** en policy uten advarsel er ikke bevist trygg (de dekker de kjente fellene, ikke alle kombinasjoner). All utskrift (også feilmeldinger som gjentar et argument) går gjennom `terminalSafe` fra MC-4a (ESC, retningsstyring og usynlige tegn vises som `\u{hex}`), unntatt `template` som er maskinlesbar JSON. Policyfilen må være en vanlig fil på høyst 16384 byte (`apps/api/src/authority-policy-io.ts`; stdin leses med et hardt tak). **En ny versjon gjør utestående v2-godkjenninger under den forrige ugyldige (`policy_version_mismatch`), og grants med en bundet versjon ugyldige (§10):** publiser når ingen godkjenning venter.

## 16. Rollback

**Umiddelbar tilbakerulling = flagget AV:** sett `JARVIS_MC_AUTHORITY_V2` tilbake til `off` (eller fjern det) og start api og worker på nytt. Ingen down-migrasjon (migratoren er forover-only): tabellen `authority_policies` og de nye kolonnene i `approvals` kan stå urørt, eldre kode ignorerer dem, og policyhistorikken beholdes. Med flagget AV håndheves ingenting fra authority v2, og MC-4a-tilliten for v1-godkjennere (§13) er også av. **ADVARSEL:** med flagget AV gjelder igjen dagens oppførsel, inkludert at PC-1 ikke krever godkjenning og at en ekstern tenant kan nå B-D uten policy der main tillater det. En ukjent verdi stopper oppstarten (`mc_authority_v2_config_invalid_refusing_to_start`), så en feilskrevet rollback aldri blir en stille halv-tilstand. Låst ute i `enforce` fordi en godkjenner ikke kan signere (typisk en enhet uten klassifisert innrullingsmetode): sett flagget til `observe` eller `off`, klassifiser enheten (MC-4a-runbooken), og gå tilbake.

## 17. Mutanter

Metoden er den samme som i MC-2 til MC-4a: én mutant om gangen med `mutpg.py` (kildeteksten endres på nøyaktig ett sted, de berørte testene kjøres som databasebrukeren med `--bail=1`, og filen gjenopprettes byte for byte etterpå; en mutant teller kun som DREPT ved en ekte assertion-feil, aldri en oppstartsfeil). Mønstrene er skrevet FØR testene ble utvidet mot dem og dekker hvert avslagsvilkår i verifikatoren, rolle-, grense-, vindu- og epokesjekkene, versjonsseparasjonen, bindingene, forbruket mot tilstanden, PC-1, observe/enforce/off, flagget, AU6, policy_version-kilden og CLI-en. I tillegg er verifikatorens rekkefølge bevist med seks mutanter som bytter to naboblokker (ordningen mellom to samtidige feil).

**560 mutanter kjørt**, **552 drept**, 8 EKVIVALENTE, 0 overlevende uforklart. Byggerunden: 255 mutanter (246 drept, 9 ekvivalente; én av de ni, S19, er senere drept, se fiks-runde 2). Første runde (252 mutanter) gav 228 drept og 24 overlevende; 15 av de overlevende var ekte testhull og ble drept av nye tester (de samme mutantene ble kjørt på nytt mot de utvidede testene), 9 var ekvivalente (under). Da prosess-inngangen ble omformet (`authorityV2ForProcess`, se §13) ble hele oppstartsserien kjørt på nytt og utvidet med tre mutanter (21 i alt), alle drept.

**Fiks-runde 1** (etter dobbel review): (1) de 23 overlevende fra de to reviewene som var ekte testhull er kjørt på nytt mot de nye testene og er alle drept (reviewernes IDer: A01, A02, S03, S05, S13, S31, S34, F05 og D06 fra review A; G17, G21, X03, X04, X21, Y01, Y02, Y07, Y10, Y13, Y14, W06, L04 og L07 fra review B; reviewernes S05 er tenant-filteret i enhetsoppslaget, ikke byggerens ekvivalente S05 under). A26 og A26b (rolleattributtene i innsettingsvakten) finnes ikke lenger fordi grenen er fjernet (runtime har ikke INSERT), og L13 (filtype og størrelse) er kjørt som N89 og N90 mot den nye filen `authority-policy-io.ts`. (2) 100 NYE mutanter (N01-N100) mot koden fiks-runden endret. Tre av dem (N11 veiledningens `fix_location`, N75 en duplisert terskel og N79 en roller-liste som ikke er i kraft) overlevde første kjøring og ble drept etter at testene ble skjerpet; resten ble drept ved første kjøring. Reviewernes egne ekvivalente mutanter (T08, T19, X18 og Y03 i review B; S07, S17, S20, S21, S22 og F08 i review A) er lest og godtatt på reviewernes begrunnelse (en endring uten observerbar forskjell: en CHECK i databasen som binder tilstandene, samme kode og klientkode, `epoke >= 1` er en CHECK, taket er uoppnåelig, et manglende nøkkelavtrykk gir uansett `device_ok = false`); de er IKKE gjort om til tester og telles ikke i tallene over. **Fiks-runde 2 korrigerer dette for S20 og S21 i review A:** de er IKKE ekvivalente (en enhet uten medlemsrad skal gi fakta med `membership.exists = false`, ikke `undefined`, som ville gitt den interne koden `unknown_device` i stedet for `approver_membership_missing`) og er nå drept av en registertest.

**Fiks-runde 2** (flettrunden og delta-reviewene, begge MERGE uten HIGH og MEDIUM): 106 mutanter, alle drept i sluttstatus, 0 overlevende uforklart. (1) De 16 overlevende fra delta-reviewene (GT2, CT5, S20, S21, C04, C07, C09, D07, D10, R03, R04, R06, R07, R11, R13 og R14; R14 som tre mutanter på den nye ordlyden som nevner begge MC-4a-tabellene) er kjørt på nytt mot de nye testene og alle drept. RG3 (fritt formet objekt-node i et verktøyskjema) er IKKE kjørt på nytt: det er en dokumentert blindsone (§6), ikke et testhull. (2) 88 NYE mutanter mot koden fiks-runde 2 la til eller endret: de fire bryterlistene og unionen, stramming mot frigjøring i resolveren, PC-1 lukket ved faktafeil i gaten, hele kodetabellen og prefiksene, CLI-advarslene og utskriftsvakten, de direkte bremserutene, step-up-pariteten, registervakten, merge-løsningene i `device-service.ts` og `backup.ts`, runbook-setningene og migrasjonsgrensene. To av dem overlevde første kjøring og er drept etter at testene ble skjerpet: F81 (begrunnelsens grense, `BETWEEN 1 AND 499`: 500 tegn var aldri prøvd) og F82 (utskriftsvakten på `out`: kildene til `out` er lukkede ordforråd, så vakten er forsvar i dybden og ble gjort direkte testbar med den eksporterte `guardedIo`). (3) Mutantene er kjørt med `mutpg.py` (som over); mønsterkatalogen ligger utenfor repoet.

**Fiks-runde 3** (delta-review 2, MERGE ETTER FIKSER: 0 HIGH, 1 MEDIUM, 2 LOW, 6 INFO): 76 mutanter, alle drept i sluttstatus, 0 overlevende uforklart. (1) De tre overlevende fra delta-review 2 (E04: `sovereign: true` til `false` i CLI-ens eier-orakel; K01 og K02: typevaktene i `isSafetyTighteningAction` og `isSafetySwitchAction`) er kjørt på nytt mot de nye testene og alle drept. (2) 73 NYE mutanter mot det fiks-runde 3 la til eller endret: bryterlistene, unionen og typevaktene (også hver typevakt for seg), kjedevaktens skanner og klassifisering, kjedevaktens testdata og kilden den leser (et nøstet kall som ikke er en bryter, et uregistrert verktøy, en direkte bremserute som nøster et `execute`-kall), tripwirens regex (hver av de seks nye stammene) og klassifiseringen av de 13 nye treffene, step-up-presiseringen og dokumentsetningene, CLI-orakelet og ende-til-ende-testen (kun DB-testen fikk drepe fjerning av `situations:clear_autonomy_policy`, `executive:revoke_autonomy_binding` og `situations:pause_domain` fra bryterlisten). Én mutant overlevde første kjøring: G42 (kategorien til et nytt unntak, `gce:reset_instance`, byttet til en annen begrunnelse; kategoriene var kun sjekket for gyldighet, ikke for riktig tilordning). Testen pinner nå kategorien til hvert av de tolv nye unntakene, G42 og tre søskenmutanter (G66 til G68) er drept, og G38, G39 og G40 er kjørt på nytt mot den endelige testen. (3) GT2 (`cls !== "A"` i `gate.ts`, fra fiks-runde 2) er etter dB-L1-fiksen kun en støyvakt i revisjonen: den hindrer en ekstra `authority.would_deny`-rad for en klasse A-lesing og endrer ikke AVGJØRELSEN (en klasse A selvgjenopprettingslesing nektes uansett bare av PC-1), så den er ekvivalent for avgjørelsen; mutanten er drept av en test som låser revisjonsradene, ikke av et utfall. (4) Mutantene er kjørt med `mutpg.py` (som over); mønsterkatalogen ligger utenfor repoet.

| Kategori | Kjørt | Drept | Ekvivalent | Overlevende |
| --- | --- | --- | --- | --- |
| approval-v2: kontrakt, signering, bindinger og PC-1 | 30 | 30 | 0 | 0 |
| authority-v2: flagg, roller, policyskjema, klientmapping og revisjon | 22 | 21 | 1 | 0 |
| resolver og godkjenner-regler | 29 | 28 | 1 | 0 |
| verifikator v2 (hvert avslagsvilkår) | 39 | 38 | 1 | 0 |
| verifikatorens rekkefølge (byttede steg) | 6 | 6 | 0 | 0 |
| gate, signaler og gjentatte avslag | 25 | 24 | 1 | 0 |
| Policy Gateway-inngang | 8 | 8 | 0 | 0 |
| Postgres-adapterne og engangsforbruket | 34 | 30 | 4 | 0 |
| migrasjon 165 og 166 | 16 | 16 | 0 | 0 |
| oppstart og wiring (flagg, AU6, probes, main/worker) | 21 | 21 | 0 | 0 |
| policy-CLI | 11 | 11 | 0 | 0 |
| v1-godkjennerens tillit | 7 | 7 | 0 | 0 |
| Tool Gateway (sammendrag, digest-utelatelser) | 7 | 7 | 0 | 0 |
| fiks-runde 1: reviewernes overlevende kjørt på nytt (A og B) | 23 | 23 | 0 | 0 |
| fiks-runde 1: grensen mot utsiden (B-M1: gate, commit, veiledning til modellen) | 13 | 13 | 0 | 0 |
| fiks-runde 1: v2-godkjenning som ekstra krav (B-M3) | 10 | 10 | 0 | 0 |
| fiks-runde 1: sikkerhetsbrytere (B-M2: liste, resolver, gate, pipeline) | 19 | 19 | 0 | 0 |
| fiks-runde 1: effektiv eier i v1-godkjenneren (B-M4) | 7 | 7 | 0 | 0 |
| fiks-runde 1: migrasjon 165/166, runtime-rettigheter og policytjenesten (A-F1, A-F2, A-F8) | 17 | 17 | 0 | 0 |
| fiks-runde 1: backup (A-F6) | 2 | 2 | 0 | 0 |
| fiks-runde 1: policy-CLI (advarsler, ærlig modus, filgrenser, flagget leses aldri) | 26 | 26 | 0 | 0 |
| fiks-runde 1: registervakten (B-L1) og test-fakene ut av produksjonsflaten (A-F5) | 6 | 6 | 0 | 0 |
| fiks-runde 2: delta-reviewenes overlevende kjørt på nytt (A og B) | 18 | 18 | 0 | 0 |
| fiks-runde 2: bryterlistene og unionen (dB-L2, dB-L3 b) | 16 | 16 | 0 | 0 |
| fiks-runde 2: stramming mot frigjøring i resolveren og PC-1 lukket i gaten (dB-L1, dB-L3 b) | 14 | 14 | 0 | 0 |
| fiks-runde 2: kodetabellen og prefiksene (dB-L4, dB-I2) | 10 | 10 | 0 | 0 |
| fiks-runde 2: policy-CLI (advarsler og terminalSafe; dB-L3 a, L-1, I-7) | 22 | 22 | 0 | 0 |
| fiks-runde 2: direkte bremseruter, step-up-paritet og registervakt | 7 | 7 | 0 | 0 |
| fiks-runde 2: merge-løsningene (`device-service.ts` og `backup.ts`) | 6 | 6 | 0 | 0 |
| fiks-runde 2: runbook-setningene | 8 | 8 | 0 | 0 |
| fiks-runde 2: migrasjonsgrenser og standardlevetid (L-5, L-1) | 5 | 5 | 0 | 0 |
| fiks-runde 3: delta-review 2 sine overlevende kjørt på nytt (E04, K01, K02) | 3 | 3 | 0 | 0 |
| fiks-runde 3: bryterlistene, unionen og typevaktene (dB2-1, dB2-3) | 10 | 10 | 0 | 0 |
| fiks-runde 3: kjedevaktens skanner og klassifisering (dB2-1) | 12 | 12 | 0 | 0 |
| fiks-runde 3: kjedevaktens testdata og kilden den leser (dB2-1) | 9 | 9 | 0 | 0 |
| fiks-runde 3: tripwirens regex og de 13 nye treffene (dB2-2) | 15 | 15 | 0 | 0 |
| fiks-runde 3: step-up-presiseringen og dokumentsetningene (dB2-4, dB2-5, dB2-6) | 21 | 21 | 0 | 0 |
| fiks-runde 3: CLI-orakelet (E04, dB2-3) | 3 | 3 | 0 | 0 |
| fiks-runde 3: ende-til-ende-testen av gjennomslaget (dB2-1) | 3 | 3 | 0 | 0 |

De 15 testhullene (nå lukket): en `deny`-regel på klasse D, ugyldig `limits` med en policy som ikke krever grense, ingen «ville krevd godkjenning» når en v2-godkjenning er framlagt, et avslag på en PC-1-handling i klasse B som avslagssignal, forbruksavslaget `policy_version_changed` som signal, standardterskelen (5 pr 10 minutter) og det glidende vinduet, telleren mot en ødelagt klokke, kryss-enhet-ekstraktoren direkte, SQL-ens egen tenant-skoping uten RLS (admin-pool), versjonstaket 2147483647, den viste versjonen i CLI-ens dry-run, en avvist skriving i CLI-en, og at `enforce` reviderer HVER nektelse av en godkjenner (ingen dedupe). De 8 EKVIVALENTE mutantene (en endring som ikke kan gi en annen oppførsel; S19, `exists = true` for en enhet uten medlemsrad, var den niende, men er IKKE ekvivalent og er drept av en ny registertest i fiks-runde 2, se under):

- **A12:** taket på policyteksten (16384 byte) er uoppnåelig via skjemaets øvrige grenser; testen beviser at den største lovlige policyen er langt under, så taket er et ekstra sikkerhetsnett.
- **R15:** vilkåret `(cls === "D" || pc1)` er alltid sant når en v1-godkjenning er forbudt (kravene om v2 kommer kun fra klasse D og PC-1).
- **V06:** reserveårsaken `approver_device_revoked` er uoppnåelig: et tillitsavslag har alltid én av de fire kjente årsakene.
- **G18:** en signalkode er alltid en kjent intern kode (`[a-z0-9_]`), så regex-vakten endrer aldri en verdi.
- **S05:** `revoked_at IS NULL` i forbruket overlapper `trust_state = 'trusted'`: en CHECK i databasen (`devices_trust_revoked_sync_ck`) binder dem.
- **S14:** et manglende nøkkelavtrykk gir `device_ok = false` i setningen uansett (samme kode `approver_device_changed`).
- **S18:** `membership_epoch >= 1` er en CHECK i databasen (`person_tenants_epoch_ck`); 0 forekommer ikke.
- **S20:** tenant-sammenligningen i `verifiedPolicy` er ekstra til `WHERE tenant_id = $1` og RLS.

Mutantene kjøres fra repoets rot (`python3 mutpg.py <worktree> <fil> <gammel> <ny> <tester>`); katalogen med mønstrene ligger utenfor repoet (som i MC-3 og MC-4a), så de kan ikke kjøres på nytt herfra. Tallene over er sluttstatusen mot det endelige treet.

## 18. Begrensninger, NOT VERIFIED, PARTIAL og DEFERRED

- **NOT VERIFIED: INGENTING er kjørt mot NAS-en**, en ekte enhet, en ekte organisasjon eller en andre signerende enhet, og kostnaden under belastning er ikke målt (§13). Alt er testet mot embedded Postgres, med fakes for porter som mangler produksjon.
- **DEFERRED: andre enhet (distinct-device) i produksjon.** Kontrakten, porten (`SecondDeviceEvidenceVerifier`) og en test-fake finnes; en policy som krever en andre enhet gir `second_device_unavailable` (DENY) til MC-4b leverer en kilde. Standardpolicyene krever den ikke. **Oppdatert 2026-12-26 (MC-4b, D-521, PR #65):** kilden finnes nå (`PgSecondDeviceEvidenceVerifier`; `DORMANT`, `NOT VERIFIED`). Den kobles inn kun i api, og kun med `JARVIS_MC_COMPANY_LOCK=enforce` (krever org-sesjoner) og authority v2 PÅ; ellers, og alltid i worker, gir en slik policy fortsatt `second_device_unavailable` (DENY). Se `docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md` §4. «Til MC-4b leverer en kilde» her, i §8 og i §15 (b) beskriver tilstanden før MC-4b.
- **DEFERRED: mottaker for sikkerhetssignalene.** `AuthoritySignalSink` har en loggmottaker i produksjon; kobling mot en sikkerhetshendelsesplattform (MC-13b) finnes ikke, og INGEN MC-13a-kode er med i denne pakken.
- **PARTIAL: klient-UI på signeringsenheten.** Sammendraget (organisasjon, handling, mål, beløp) står i eier-varselet i `enforce`; det finnes ingen skjerm på enheten som viser det før signering i denne pakken.
- **PARTIAL: tellerne i gaten** (`stats()`) og «gjentatte avslag»-telleren ligger i prosessens minne; ingen rute eller metrikk viser dem, og telleren nullstilles ved omstart (en støydemper og et signalgrunnlag, aldri en sikkerhetsgrense).
- **PARTIAL: v1-godkjenninger lever videre** der policyen har `contract_min: 1` (eier-standarden, og alt uten policyrad): nedgraderingsvernet er per policy. Malen for ekstern organisasjon har `contract_min: 2`. Med klasse D = `legacy` og `contract_min: 1` gjelder godkjennerrollene, tersklene, kravet om beløpsgrense og distinkt enhet KUN v2-godkjenninger: en v1-godkjenning fra en eier omgår dem (fiks-runde 1, B-L2: policy-CLI-en advarer, §15). Det samme gjelder at `approval_downgrade` også gis en suveren eier som legger ved en v1-godkjenning når `contract_min` er 2.
- **Residual (konsum): snapshot, ikke radlås** (§9). En endring som committes etter forbrukssetningens øyeblikksbilde er ordnet etter forbruket.
- **Residual: en ny policyversjon ugyldiggjør utestående v2-godkjenninger og versjonsbundne grants** (§10, §15). Det er bevisst.
- **Residual: eldre enheter.** En enhet uten verifisert innrullingsmetode kan ikke godkjenne klasse D (MC-4a); eieren må klassifisere dem før `enforce` (§14).
- **Residual: PC-1-listen er kode-eid og lukket;** ingen av de seks navnene finnes som verktøy i dag. En tenant kan utvide den, aldri innskrenke den.
- **Residual: forespørrer og godkjenner kan være samme person** (som i v1): verifikatoren krever at godkjenneren har rollen og grensen policyen krever, ikke at personen er en annen enn den som ba om handlingen. Funksjonsdeling (to personer) er ikke bygget; den som trenger det setter terskler og `distinct_device_always`, og en andre enhet er DEFERRED (over).
- **Residual: modellerte roller** (`admin`, `finance`, `marketing`, `developer`, `support`, `operator`) kan stå i en policy, men kan ikke holdes av noe medlemskap før MC-2 aktiverer dem.
- **Residual: JARVIS-150 gjelder også v2-godkjenninger** (fiks-runde 1, A-F7). Medlemskapsepoken nullstilles når en medlemsrad slettes og settes inn på nytt (epoke 1 igjen), og `devices` har ingen fremmednøkkel mot `person_tenants`, så enheten overlever. En v2-godkjenning utstedt for et medlemskap som en ADMIN sletter og gjeninnfører innen godkjenningens levetid (høyst 5 minutter, `max_ttl_ms`) kan derfor forbrukes når den nye raden har samme epoke. Kravet er en admin-handling (sletting og gjeninnsetting av medlemsraden) i et vindu på høyst 5 minutter; en vanlig suspendering, tilbakekalling, rolle-, grense- eller vindusendring øker epoken og er dekket. Epoken bindes IKKE til radens opprettelsestid her (en varig, aldri-nullstilt teller er en MC-2-endring; ledger-raden JARVIS-150 peker på «MC-2 eller MC-7»). Praksis: gjeninnfør aldri et medlemskap ved DELETE + INSERT mens en kritisk godkjenning kan være utestående; bruk status (suspender eller tilbakekall, og gjeninnfør via `invited`).
- **Bevisst (fiks-runde 1, B-M4):** v1-godkjennerens `is_owner` (`PgDeviceRegistry.approverFor`) er den EFFEKTIVE eieren (typede roller vinner: en revisor med den eldre etiketten `owner` er ikke eier) KUN når godkjenner-tilliten kjører i `enforce`; i `observe` og med flagget AV er SQL-en ordrett main.
- **Bevisst (fiks-runde 1, A-F5 og A-F6):** test-fakene (`InMemory*`, `Recording*`, `Fake*`) bor i `modules/policy/test/support/authority-v2-in-memory.ts` og er IKKE eksportert fra `@jarvis/policy` (ingen test-fake i produksjonsflaten). `authority_policies` følger med i Tier-1-backupen (`modules/watchdog/src/backup.ts`, rett etter `tenants`) og gjenopprettes radvis (`wpmc7-backup-restore`). **Ledger-notat:** `device_trust_events` og `device_posture_evidence` (begge MC-4a, migrasjon 163) står IKKE i backupen (`TIER1_TABLES` i `modules/watchdog/src/backup.ts`); det er et MC-4a-gap og er ikke rørt her (denne pakken fører det kun; forslag til en egen liten pakke: en dekningsvakt som sammenligner `TIER1_TABLES` med tabellene som er klassifisert som varige, så et slikt gap feiler en test).
- **Informasjon fra de to reviewene (fiks-runde 1):** (a) `166` legger til CHECK-ene uten `NOT VALID`: migrasjonen skanner `approvals` én gang under en kort, streng lås (ingen tabellomskriving; tabellen er liten, retensjon 073); akseptert. (b) Terskler er valuta-spesifikke: en terskel i én valuta treffer ikke beløp i en annen. (c) `binding_required` beregnes i resolveren men leses ikke av noen konsument; feltet beholdes i beslutningsobjektet og er ikke et sikkerhetskrav. (d) Den overflødige indeksen `authority_policies_tenant_idx` er fjernet (primærnøkkelen `(tenant_id, version)` dekker «siste versjon»). (e) Seeding og publisering er en ren admin-handling (runtime har KUN SELECT); en runtime som kunne seede versjon 1 med vilkårlig innhold ville svekket «ingen policy = DENY» til main-nivå.
- **Informasjon fra delta-reviewene (fiks-runde 2):** (a) dekningsvakten `d396` (B) ser kun `export class (Fake|InMemory|...)` i `src/`; `export const FakeX = class {}` ser den ikke (blindsone, identisk med main; I-3), og en re-eksport fra `test/support` i barrelen fanges kun av denne runbookens dokumentvakt. (b) DB-rammen er bare en ramme (I-4): `policy_ck` og innsettingsvakten kontrollerer formatets hovedtrekk, ikke alt koden (zod strict) krever, så admin-SQL kan sette inn rader koden avviser (ekstra nøkler, `approval = {}`, tomme B/C/D, en skalar `roles`); en slik rad leses som `unreadable` og gir DENY for klasse B-D også i en eier-tenant til policy-CLI-en publiserer en gyldig versjon (kun admin; CLI-en validerer først). (c) `BackupService` (alle tabeller, ikke MC-7 alene; I-5) mister µs-presisjonen i tidsstempler (JS `Date`), og `backup()` med en rolle uten BYPASSRLS gir 0 rader uten feil. (d) Repoet har nå TO append-only-konvensjoner (I-6): MC-13a bruker `ENABLE ALWAYS TRIGGER` mot `session_replication_role = replica`, mens MC-7 beholder ORIGIN-triggere (bypassbare for en superbruker; runtime-rollen får `42501`), og `BackupService.restore` bygger på `replica`; bevisst, men et D-forslag til lead: velg én konvensjon. (e) `authority-v2-wiring.ts` bygger også en `AuthorityPolicyService` på runtime-poolen (I-9): den er ubrukt der, og `publish` gir alltid `insufficient_privilege`. (f) `core.policy`-fingeravtrykket dekker nå også `modules/policy/src/policy-gateway.ts` (I-8; B-M1, B-M2 og B-M3 endret den).
- **Informasjon fra delta-review 2 (fiks-runde 3):** (a) `executive:revoke_autonomy_binding` er et gjennomslag, og det nøstede `situations:clear_autonomy_policy` er nå en bryter (§5, dB2-1); kjedevakten leser kilden i pakkene som eier bryterne og ser ikke et gjennomslag som går via en injisert funksjon i stedet for `gateway.execute`. (b) Fingeravtrykket til `core.ledgers` i programindeksen avviker allerede på main (en av de syv kjente `contract_fingerprint_mismatch`-funnene der); det er ikke denne pakkens og er ikke rørt her. (c) `finance_wallester:close_card` (irreversibel kortlukking) og de seks stopp-/avbrytelseshandlingene i §5 er begrunnede unntak, ikke brytere (dB2-2 og dB2-5).
- **PARTIAL (WP-MC7b): inngangen dekker tre ruter** (§7.1). Andre ruter som kan nå en klasse D-handling (bl.a. `/comms/action`, `/growth/mutate` og infra-rutene) tar ikke imot `approval`: der er en handling som krever v2 fortsatt fail closed. Ingen `/executive/*`-handling kan i dag kreve v2 (klasse D-handlingene der er sikkerhetsbrytere), så executive-inngangen er bare rute-testet.
- **PARTIAL (WP-MC7b): v1-avslag uten gjenstand.** En ikke-suveren forespørrer med klasse D = `legacy` får fortsatt v1-avslaget `class_d_missing_approval` uten `approval_request` (v1-stien er uendret).
- **PARTIAL (WP-MC7b): PC-1-tillatelsen er ikke nåbar.** Ingen registrert handling bærer en mål-tenant (skjemaene er `.strict()`), så en signert PC-1-godkjenning er bare enhetstestet; MC-04 viser avslaget (listet handling uten mål nektes, også med signatur).
- **DEFERRED: signeringsklient.** Det finnes ingen app eller CLI som signerer `approval_request` for eieren (MC-04 gjør det i testharnessen); det hører til klient-UI-et over.
- **Residual (WP-MC7b): kast eller krasj mellom uttak og resultat** gir intet prompt-utfall: nedkjølingen regnes da fra kortets utløp (mennesket kan alltid be på nytt).
- **Bevisst uendret:** AUTH2a (klasse C-pipelinen) og v1-verifikatoren (`approval-verifier.ts`) er ikke endret; D-41 og SOVEREIGN er uendret utenom PC-1.
- **EIERHANDLING - ikke slå `enforce` PÅ i produksjon** før §14 steg 3 og 4 er gjort, og ikke ta policyen for en ekstern organisasjon i bruk uten å lese dry-run-utskriften. Eierhandlingene er: seed og publiser policyer (policy-CLI), klassifisere enheter, velge modus i miljøet, og lese revisjonen mellom stegene. Ingen verdier, verter eller navn hører hjemme i dette dokumentet eller i repoet.

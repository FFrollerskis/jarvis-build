# WP-MC6b: AI-grensen (egress-port for modellkall)

Status: **DORMANT** bak `JARVIS_MC_AI_EGRESS` (standard av = samme oppførsel som før). Bevist hermetisk (embedded Postgres, falske leverandører, ekte api-/worker-/CLI-prosesser). **Ikke** verifisert mot ekte leverandører, NAS eller drift.

## 1. Hva er bygget

En port rett før hvert kall der data forlater maskinen til en modell- eller AI-leverandør. Porten kan bare gjøre et kall strengere: sensitivitetsrutingen i `ModelGateway` og taleporten (D-122) står uendret foran.

| Del | Innhold | Status |
|---|---|---|
| Register | `model_provider_registry` (globalt: leverandør/tjeneste, lokalitet, tak, verifisering, vilkårsfelt, tillatte verter) og `subprocessors`; kun INSERT av nye versjoner; runtime-rollen kan kun lese | WIRED (med flagget på) |
| Org-policy | `org_model_policies` (per organisasjon, RLS; tillat/nekt leverandør eller `*`, valgfritt tak, `policy_version`, append-only); runtime kan kun legge til `deny` | WIRED |
| Seed | Fra `docs/security/PROCESSOR_REGION_MATRIX.md`: alt `NOT_VERIFIED` unntatt OpenAI tale (STT/TTS), som eieren alt har kontrollert (D-226) | WIRED |
| Kallsteder | `ModelGateway` (chat, strøm, verktøyturer, råd, læring/eval, ekstraksjon, OCR), jobbreléet og kodeagentens direkte nøkkelvei, `ToolGateway` for bilde/video, tale (STT/TTS) i Voice Gateway | WIRED |
| Vakt | `apps/api/test/wpmc6b-ai-callsites.test.ts` feller nye leverandørverter, adapterkonstruksjoner, direkte adapterkall, gateway uten port og leverandør-SDK | WIRED |
| Eierflater | `ops/nas/ai-egress.sh` (CLI) og `POST /owner/ai-egress` (kun status og innstramming) | WIRED |

Embedding: kun lokale leverandører komponeres (`OpenAiEmbedding` konstrueres aldri; vakten feller det). Syn: bildeanalysen går til lokal modell. Lydtranskripsjon i kommunikasjonsmodulen er ikke koblet til noen leverandør.

## 2. Avgjørelsen

Dataklasse fra eksisterende sensitivitet (`packages/contracts/src/ai-egress.ts`): `PUBLIC_OR_LOW_SENSITIVITY` = S1, `PRIVATE` og `BUSINESS_CONFIDENTIAL` = S2, `SECRET_RESTRICTED` = S3, udeklarert = S2, ukjent verdi = S3.

For en **ekstern** leverandør (fast rekkefølge, alt ukjent nekter): S3 går aldri ut; leverandøren/tjenesten må være registrert, aktiv og ekstern; en overstyrbar adresse må stå i registerets verter; org-policyen må ikke nekte; klassen må være innenfor leverandørens og organisasjonens tak; **S1+ krever `VERIFIED`** (ikke utløpt) i registeret; **S2 krever i tillegg** godkjente underdatabehandlere og organisasjonens egen provider-verifisering (`ops/nas/connections.sh`, funksjonen `ai_data_egress`).

En **lokal** leverandør forlater ikke maskinen: den nektes bare av en deaktivert registerrad eller en `deny`-rad for akkurat den leverandøren (aldri av `*`).

**Hvilken policyrad gjelder:** den nyeste raden for leverandøren, ellers den nyeste `*`-raden. En **nyere** `*`-rad kan stramme inn en eldre tillatelse for leverandøren (nekte eller sette et lavere tak), så «nekt alle» virker også på leverandører du tidligere har tillatt. Den kan aldri løsne: et `deny` for leverandøren løftes bare av en nyere rad for akkurat den leverandøren.

**Underprodukter** (`openai_images` hos `openai`; `google_veo` og `gemma_hosted` hos `gemini`): en `deny` eller et lavere tak for hovedleverandøren gjelder også dem, med mindre underproduktet har en nyere egen rad. Kun strammere.

**Modellnavn:** et navn som slutter på `-cloud`/`:cloud` (også med et `@…`-digest etter) regnes som eksternt, også hos en «lokal» leverandør (Ollama sin navnekonvensjon for sky-modeller, **NOT VERIFIED** mot leverandørdokumentasjon). For minne-embeddingen nekter `enforce` å starte med et slikt navn (`observe` logger det).

Feil i porten (tidsavbrudd, databasefeil, uleselig rad) i `enforce` = nekt for eksterne (`egress_unavailable`). Ventetiden er avgrenset: `enforce` høyst 1,5 s på fakta og 0,5 s på revisjonen (samlet 2 s, under talegatewayens 3 s), `observe` høyst 250 ms på hver; serveren avbryter en ventende faktalesing, og en ventende revisjonsskriving (lås 1,5 s, setning 3 s). Revisjonskjedens lås (migrasjon 180) tas i samme transaksjon før COMMIT, så setningsfristen på 3 s gjelder også den; ellers ville den kunnet vente i 30 s i COMMIT.

## 3. Flagget

`JARVIS_MC_AI_EGRESS` i `.env` (compose sender den til api, worker, voice og migrate):

- usatt / tom / `off`: ingenting leses, ingen rute, oppførsel som før;
- `observe`: porten beregner og reviderer `ai_egress.would_deny` (og logger samme kode). Ingenting blokkeres. Er den lokale URL-vakten av, logges `ai_egress_observe_*` for «lokale» modell-URL-er som `enforce` ville behandlet som sky;
- `enforce`: porten nekter før nyttelasten sendes, og URL-vakten for lokale modeller håndheves uansett `JARVIS_LOCAL_MODEL_URL_GUARD` (en «lokal» etikett med offentlig adresse ville ellers gått forbi porten);
- alt annet: api, worker og voice nekter å starte (kun koden i meldingen).

Med `observe`/`enforce` må migrasjon 181-183 (og 176) være kjørt; api og worker stopper ellers med en tydelig melding.

## 4. Eierhandlinger (NAS)

Alle skrivende kommandoer er en dry-run uten `--confirm`; dry-run skriver linjen du skal bekrefte med.

```bash
ops/nas/ai-egress.sh status --tenant tenant-<slug>   # hva porten avgjør NÅ for S1 og S2 per ekstern leverandør
```

1. **Før `enforce`:** for hver ekstern leverandør du faktisk vil bruke, kontroller vilkårene selv (databehandleravtale, region, trening, oppbevaring) og registrer det. `--evidence` er en ugjennomsiktig referanse (aldri innhold eller hemmeligheter):

   ```bash
   ops/nas/ai-egress.sh registry-set --provider <slug> --service llm --reason terms_reviewed \
     --verification VERIFIED --evidence <referanse> --owner <ansvarlig> [--expires <ISO>]
   ```

   Underdatabehandlere: `subprocessor-set` (en ikke-godkjent rad for leverandøren stopper S2; `--provider` må være en leverandør i registeret, ellers `unknown_provider`). Endres juridisk enhet, DPA, overføringsgrunnlag, treningsbruk, oppbevaring, nullretensjon, region eller vert (eller heves taket) uten `--verification` i samme kommando, blir en `VERIFIED` rad `NOT_VERIFIED`; det samme for en underdatabehandler når leverandør, rolle, sted eller overføringsvurdering endres. Dry-run og `status` viser alle vilkårsfeltene.
2. **For S2** (personlig/forretning) trengs i tillegg organisasjonens provider-verifisering (gjelder også OpenAI tale). Den har to rader, **juridisk og teknisk**, og **begge** må gå `not_started` → `pending` → `passed` (eller eierens uttrykkelige `waived`):

   ```bash
   ops/nas/connections.sh provider-seed --tenant tenant-<slug> --providers <slug> --confirm tenant-<slug>
   ops/nas/connections.sh provider-list --tenant tenant-<slug>     # pver_-id-ene for de to radene
   ops/nas/connections.sh provider-set --tenant tenant-<slug> --verification <pver_id> --to pending --confirm <pver_id>
   ops/nas/connections.sh provider-set --tenant tenant-<slug> --verification <pver_id> --to passed --evidence <referanse> [--expires <ISO>] --confirm <pver_id>
   ```

3. **Organisasjonens egne regler** (kan bare stramme inn utover registeret). `--provider` må være `*` eller en leverandør i registeret; et ukjent navn (skrivefeil) avvises (`unknown_provider`, ruten: `provider_unknown`) og skriver ingenting:

   ```bash
   ops/nas/ai-egress.sh policy-set --tenant tenant-<slug> --provider <slug|'*'> --decision deny --reason owner_decision
   ```

4. **Nødstopp fra appen:** `POST /owner/ai-egress` med eierens grant og step-up (signert enhet og eierkanal; ikke tale/Telegram): `{"action":"status"}` eller `{"action":"deny","provider":"<slug|*>"}`. Ruten kan aldri åpne; å åpne igjen gjøres med CLI-en.

## 5. Utrulling

1. Kjør migrasjonene (ingen atferdsendring).
2. `JARVIS_MC_AI_EGRESS=observe`, start på nytt, bruk systemet noen dager og les `ai_egress.would_deny` (revisjon og logg). Rett registeret til det dekker den bruken du vil beholde.
3. `enforce`. Står lokale modeller på tailnet (100.64/10 eller `*.ts.net`), sett også `JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE=on`. Peker en minne-embedding til en ikke-lokal adresse, stopper oppstarten (det er meningen).

## 6. Atferd ved nekt

- Chat: et fast norsk svar (`routed: blocked`, aldri 500) når ingen annen modell kunne svare; reserverekkefølgen prøver lokale modeller først. Svarer en reserve, sier merknaden at kallet ble **nektet av AI-egress-regelen** (ikke at leverandøren var utilgjengelig).
- Kodejobber: jobbreléet svarer `ai_egress_denied`; den direkte nøkkelveien stopper før nøkkelen hentes.
- Bilde/video: verktøykallet nektes (`ai_egress_denied`) før hemmeligheten hentes.
- Tale: lokal reserve (whisper/piper) brukes når den finnes, uten at sky-leverandøren regnes som syk; ellers får klienten `speech_egress_denied_stt`/`_tts` én gang per sesjon (talesiden viser en lesbar forklaring). Core sender avgjørelsen med autorisasjonen og hver revalidering, så en nekting slår inn i en løpende sesjon.

## 7. Kjente begrensninger

- Klassifisereren kan ikke skille publisert innhold fra internt. En personlig melding uten signaler og uten minneområde kan regnes som S1 (krever fortsatt godkjent leverandør), ikke S2.
- Websøk-leverandører (Brave, Tavily, Exa) får søkestrengen; de er ikke modell-leverandører og dekkes ikke av porten.
- Operatørskript under `*/scripts/` (live-prøver) går utenom porten og skal bare brukes med syntetisk innhold.
- En ny leverandør eller tjeneste krever kode og migrasjon (D-64); CLI-en oppretter aldri nye leverandører.
- Voice Gateway-blokken er så fersk som siste revalidering (samme intervall som grantet).
- **Utgående telefonsamtaler** leses opp av Twilio sin egen talesyntese (`<Say voice="Polly.Liv">` i `modules/comms/src/adapters.ts`): manuset går dit utenom porten.
- **«Lokal» avgjøres av leverandør og URL.** En loopback-proxy (eller annen videresender på egen maskin eller eget nett) som sender innholdet videre ut, kan porten ikke oppdage; kjør ikke slike foran en «lokal» leverandør. Modellnavnregelen for `-cloud`/`:cloud` (§2) dekker kun den navnekonvensjonen.
- **Org-nekt av en lokal leverandør** håndheves bare når porten kan lese faktaene: ved lesefeil slipper lokale leverandører gjennom, også i `enforce` (nyttelasten forlater ikke maskinen). Skal en lokal modell være utilgjengelig uansett, må den fjernes fra konfigurasjonen.
- **Workerens `ToolGateway`** har porten, men ingen jobb i workeren kan i dag nå et medieverktøy (bakgrunnsflaten har dem ikke). Koblingen der er derfor bare bevist av strukturvakten (`wpmc6b-ai-callsites`), ikke av en flyttest.
- **Revisjonsraden for et nei kan gå tapt** hvis revisjonsloggen er låst lenger enn serverfristen (§2): skrivingen avbrytes og `ai_egress_audit_failed` logges. Selve nektingen står.

## 8. Tilbakerulling

Sett `JARVIS_MC_AI_EGRESS` tom (eller fjern den) og start api, worker og voice på nytt: ingen kode leser tabellene. Migrasjonene er additive og tabellene kan stå. Ingen data endres av flagget.

**Backup:** de tre tabellene er med i Tier-1-backupen (`modules/watchdog/src/backup.ts`). En restore inn i en fersk database hopper over startradene (versjon 1, `system:seed`) migrasjon 183 alt har lagt, og laster senere versjoner og organisasjonenes regler. Kolliderer noe annet (målet har egne rader), stopper restoren uten å skrive noe.

## 9. Verifisering på NAS (NOT VERIFIED)

1. `ops/nas/ai-egress.sh status --tenant tenant-<slug>` viser registeret med `NOT_VERIFIED` og hva porten avgjør (S1/S2) per leverandør.
2. Sett `observe`, start api, worker og voice på nytt, send en vanlig melding og kontroller at svaret er som før og at `ai_egress.would_deny` står i revisjonen for den eksterne modellen.
3. Sett `enforce`: en melding som bare kan gå til en ikke-godkjent ekstern modell gir det faste svaret fra §6 (eller svar fra lokal modell), og revisjonen har `ai_egress.denied`.
4. Registrer én leverandør som `VERIFIED` (og provider-verifisering for S2) og kontroller at den samme meldingen nå går gjennom.
5. Tilbake: `JARVIS_MC_AI_EGRESS` tom og ny start (§8).

## 10. NOT VERIFIED

Ekte leverandørkall gjennom porten, NAS-kjøring av `ai-egress.sh`, ekte Tailscale-adresser, ende-til-ende tale mot OpenAI, og selve vilkårsvurderingene (juridisk) - de er eierens.

# Jarvis – integrasjoner

**Status:** Utkast v1.0. Ved motstrid gjelder [CANONICAL_SPEC.md](CANONICAL_SPEC.md). Fra 2026-12-16 rangeres planene HF1-HF6 over dette dokumentet (ADR-001 addendum 1 §7.3, D-523); den strengeste sikkerhetsregelen vinner fortsatt (ADR-001 §2.1).

## 1. Prinsipper

1. **Alt går gjennom Tool Gateway.** Ingen modul kaller eksterne API-er direkte; hvert verktøy er
   registrert med skjema, capability-klasse, scopes, rate limit og audit.
2. **Offisielt API foretrekkes** fremfor nettleserautomatisering. Nettleser er siste utvei og kjører da i
   sandbox med egne begrensninger.
3. **Egne credentials per integrasjon** med minst mulig scope, lagret i vault, aldri i kode.
4. **MCP-servere er ubetrodde inntil verifisert:** låses til eksplisitte skjemaer, minst mulig tilgang,
   output behandles som Ingestion Zone-innhold.
5. **Alle integrasjoner er utbyttbare:** Gmail↔Outlook, Google↔Proton osv. bak samme interne kontrakt.

## 2. Verktøyregister (Tool Gateway)

Hvert verktøy registreres med:

```
{ tool_id, navn, beskrivelse, json-skjema (input/output), capability_klasse (A–D),
  scopes, tillatte_datasoner, nettverksmål, rate_limit, kostnadsmodell,
  rollback_prosedyre, eier, credential_referanse }
```

Policy Gateway bruker registeret ved autorisasjon; Orchestrator bruker det ved planlegging.
Prompt injection-test er obligatorisk før et verktøy med klasse C/D aktiveres.

## 3. Første bølge (fase 7, rekkefølge etter verdi/risiko)

| Integrasjon | Formål | Klasse (typisk) | Merknad |
|---|---|---|---|
| GitHub | Kode, PR-er, issues for Coding Worker | B/C | Issues/PR-tekst = ubetrodd innhold |
| Google Calendar | Lese/foreslå avtaler | A (lese), C (skrive) | Skriving krever mandat |
| Gmail | Lese, utkast, sende | A (lese), C/D (sende) | Sending alltid med godkjenning i starten |
| Google Drive/Docs | Dokumenter - full read/write/permissions (D-41, 2026-08-16) | A (les), C (opprett/oppdater/omdøp/flytt/papirkurv), D (permanent slett, deling/tilgangsstyring) | Ingestion-kilden (`GoogleDriveKnowledgeSource`) er separat og alltid READ ONLY; se DECISIONS_AND_ASSUMPTIONS.md D-41 |
| Telegram | Varsling + fjern-godkjenning + chat-kanal | B | Første varslingskanal |
| Supabase/Postgres | Egen datalagring | – | Intern, ikke via Tool Gateway |
| Vercel | Deploy av web | C | |
| Google Cloud | Ev. sky-ressurser | C | Kun ved behov |
| Claude Code / Codex | Kodeagenter i sandbox | via Worker | Se SECURITY_MODEL §5 |
| OpenAI / Anthropic API | Modeller via Model Gateway | – | Ikke et «verktøy», men provider |
| Home Assistant | Enhetsbuss (se §5) | A/B/C, sikkerhet=D | |

## 4. Andre bølge (etter fase 7) — Tobias sin kuraterte integrasjonsliste (D-231, 2026-09-22)

**Kilde:** Tobias ga 2026-09-22, direkte i chat under D-192-standingfullmakt, en eksplisitt kuratert
liste på 73 navngitte integrasjoner ordrett: «Dette er det vi skal ha legg det inn som en plan å en
del av master planen vi gjør nå.» Full kryssjekk mot faktisk bygget tilstand, konfliktflagg og
begrunnelse: **D-231 i `DECISIONS_AND_ASSUMPTIONS.md`**. Denne tabellen ERSTATTER de tidligere vage
plassholderne i denne paragrafen (kundeoppfølging/Dennis-CRM-plassholderen dekkes nå eksplisitt av
D-64-CRM/prosjektstyring-raden under; nettsideovervåking/kostnad/SLA og bil-/hvitevare-API-er er
IKKE del av Tobias sin 2026-09-22-liste og forblir uendret utenfor scope her).

**VIKTIG - dette er en BACKLOG-REGISTRERING, IKKE en start på implementering.**
`EXTERNAL_CREDENTIAL_SETUP_POLICY=DEFER_UNTIL_FINAL_INTEGRATION_PHASE` (D-108) gjelder UENDRET for
HVERT `NY_BACKLOG`-punkt under. Hver ny leverandør krever i tillegg sin EGEN D-64 Core-vs-Adapter-
beslutningsport (§11.2 i `ARCHITECTURE.md`) OG D-41-scope-verifisering (aldri gjettet, alltid mot
offisiell dokumentasjon) FØR faktisk kode skrives for den - ingenting under er en blankofullmakt.

**Statuskoder:** `ALLEREDE_BYGGET` (kode finnes, med D-ID/kilde) · `ALLEREDE_DEKKET` (dekkes av en
allerede bygget, bredere connector) · `NY_BACKLOG` (ingen kode ennå) · `NY_BACKLOG – D-64-PORT
PÅKREVD` (masterplan-kapabilitetsnavn som IKKE er blankofullmakt-godkjent til å velge en ekstern
domeneeier, jf. CLAUDE.md regel 12/D-64) · `NY_BACKLOG – Q-XX FLAGGET` (kolliderer med en eksisterende
ufravikelig regel eller beslutning; avklares FØR backlog-status kan bli endelig).

### 4.1 LLM / lokal modell

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| OpenAI | `ALLEREDE_BYGGET` | Model Gateway-provider; D-108 credential-policy; STT/TTS-databehandler-status `VERIFIED` (Q-32 pkt 1, D-226) |
| Anthropic Claude | `ALLEREDE_BYGGET` | Model Gateway-provider (`connector-registry.ts` id `anthropic`) |
| Google Gemini | `ALLEREDE_BYGGET` | Model Gateway-provider (id `gemini`); credentials fortsatt ukonfigurert i nåværende driftsmiljø (D-108-utsatt, kode ferdig) |
| Ollama (lokal modell) | `ALLEREDE_BYGGET` | `packages/provider-adapters/src/ollama.ts`+`local-llm.ts`; `gemma_local`-first routing (D-80/D-81/D-106) - Tobias sin RTX 4070-vert foretrukket backend når helsetilstand OK |

### 4.2 Data-/infrastrukturlag

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Supabase | `Q-36 LUKKET (D-233) – DRIFTSVALG, IKKE CONNECTOR` | Tobias bekreftet: kun Postgres-hosting, aldri Supabase-spesifikke API-er - ingen konflikt med regel 9, ingen ny ToolGateway-connector, ingen oppføring i `connector-registry.ts`. Se D-233 i `DECISIONS_AND_ASSUMPTIONS.md` |
| Neo4j | `DROPPET (D-234)` | Tobias bekreftet at Business Graph (UA-3), allerede `PRODUCTION_VERIFIED` på ren Postgres, dekker behovet. Se D-234 i `DECISIONS_AND_ASSUMPTIONS.md` |

### 4.3 Kunnskap / dokumenter

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Notion | `ALLEREDE_BYGGET (D-308)` | `NotionTransport` (`live-transports.ts`) - `search`/`create_page` (POST mot Notion REST-API v1, `Authorization: Bearer`-header PLUSS fast `Notion-Version: 2022-06-28`-header). D-41: `create_page` er en EKTE klasse B-skrivehandling (ikke kunstig innsnevret til read-only) - `rollback_procedure` er manuell arkivering (dedikert arkiver-endepunkt DEFERRED). D-64: ingen kanonisk dokument-/kunnskaps-domenemodell finnes i Jarvis - rent leverandør-adapter, samme status som Google Drive/Sheets/Dropbox. `live_test: search` (uten query). `NOTION_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_NOTION_API_KEY`) |
| Obsidian | `ALLEREDE_BYGGET` | `ObsidianVaultKnowledgeSource` (`modules/knowledge/src/obsidian-source.ts`), UA-2 P1A - kun `.md`, `.obsidian/`-config ekskludert som default |
| Google Drive | `ALLEREDE_BYGGET` | `connector-registry.ts` id `google_drive`; D-41 full read/opprett/oppdater/omdøp/flytt/papirkurv/deling; ingestion-kilden er separat og alltid READ ONLY |
| OneDrive | `ALLEREDE_BYGGET (D-309)` | `OneDriveTransport` (`live-transports.ts`) - `list_folder`/`create_folder` (mot Microsoft Graph v1.0, `Authorization: Bearer`-header). D-41: `create_folder` er en EKTE klasse B-skrivehandling (ikke kunstig innsnevret til read-only) - `rollback_procedure` er manuell sletting. D-64: ingen kanonisk fil-lagrings-domenemodell finnes i Jarvis - rent leverandør-adapter, samme status som Google Drive/Dropbox. `live_test: list_folder` (uten path). `ONEDRIVE_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_ONEDRIVE_TOKEN`) |
| Dropbox | `ALLEREDE_BYGGET (D-307)` | `DropboxTransport` (`live-transports.ts`) - `list_folder`/`create_folder` (POST mot Dropbox API v2, `Authorization: Bearer`-header, JSON-RPC-lignende). D-41: `create_folder` er en EKTE klasse B-skrivehandling (ikke kunstig innsnevret til read-only). D-64: ingen kanonisk fil-lagrings-domenemodell finnes i Jarvis - rent leverandør-adapter, samme status som Google Drive/Sheets. BEVISST DEFERRED: ekte fil-INNHOLD-opplasting/nedlasting (separat `content.dropboxapi.com`-vertsnavn, binær kropp) er IKKE bygget - strukturelt ulik kallform enn `ToolTransport` sitt JSON-only grensesnitt, utsatt til senere. `live_test: list_folder` (path ""). `DROPBOX_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_DROPBOX_TOKEN`) |
| Google Docs | `ALLEREDE_DEKKET` | Dekkes av Google Drive/Docs-connectoren (`read_document`-eksport i `modules/tool-gateway/src/live-transports.ts`) - ingen egen connector nødvendig |
| Google Sheets | `ALLEREDE_BYGGET (D-299)` | `GoogleSheetsTransport` (`live-transports.ts`) - Sheets API v4, gjenbruker eksisterende `googleAccessToken()`-OAuth-vei men med EGEN `JARVIS_GOOGLE_SHEETS_TOKEN` (Sheets krever `spreadsheets`-scope, Drive sin bredere scope dekker den ikke). D-41 "maksimal nyttig kapabilitet" fulgt: `list_sheets`/`read_range` (A) + `update_range`/`append_row` (B, EKTE skrivehandlinger). `GOOGLE_SHEETS_LIVE_GATE=PENDING_CREDENTIALS`. Se D-299 i DECISIONS_AND_ASSUMPTIONS.md. |

### 4.4 Produktivitet / e-post / kalender

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Gmail | `ALLEREDE_BYGGET` | `connector-registry.ts` id `gmail`; D-34 primær e-postplattform (Q-07 lukket) |
| Google Kalender | `ALLEREDE_BYGGET` | `connector-registry.ts` id `google_calendar`; D-34 primær kalender |
| Microsoft Outlook | `ALLEREDE_BYGGET (D-310)` | `MicrosoftOutlookTransport` (`live-transports.ts`) - `list_messages`/`send_mail` (mot Microsoft Graph v1.0, `Authorization: Bearer`-header). D-41/D-64: `send_mail` er BEVISST klasse D (ikke reverserbar) - IDENTISK klassifisering med Gmail sin `email.send`, dekket av den generiske klasse D-godkjenningsmekanismen i PolicyGateway/ToolGateway. Genuint separat leverandør-konto fra Gmail, ikke en konkurrerende domenemodell. `live_test: list_messages` (max=5). `MICROSOFT_OUTLOOK_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_OUTLOOK_TOKEN`) |
| Microsoft 365 | `ALLEREDE_DEKKET (D-318)` | Microsoft sin ekvivalent til Gmail+Drive er nå bygget som to presise Microsoft Graph v1.0-connectorer: Microsoft Outlook (D-310, e-post) + OneDrive (D-309, fillagring) - ingen egen "Microsoft 365"-connector, SAMME mønster som Google Docs (dekkes av Google Drive) over. Bredere M365-flater (Teams/SharePoint/Excel Online/delt kalender) forblir UBYGD/UBEDT - krever en fersk, presist scopet instruks fra Tobias om ønsket |

### 4.5 Kode / dev / infra

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| GitHub | `ALLEREDE_BYGGET` | `connector-registry.ts` id `github`; D-94, 23-handlings D-41-matrise (10×A/9×B/2×C/2×D) |
| GitHub Actions | `ALLEREDE_DEKKET` | Del av D-94-matrisen: `list_workflow_runs`/`get_workflow_run`/`list_workflow_jobs` (A), `rerun_workflow_run`/`cancel_workflow_run` (B), `dispatch_workflow` (C) - ingen egen connector nødvendig |
| Vercel | `ALLEREDE_BYGGET` (delvis) | `connector-registry.ts` id `vercel`, `live_test: read_deployments` (D-213), NÅ med en ekte `VercelTransport` faktisk koblet inn i `main.ts`/`worker-main.ts` (D-242 - `live_test` eksisterte siden D-213 men falt ALLTID gjennom til en uconfigured stub før dette, samme "kode eksisterer != koblet inn"-funn som D-211/D-212). **Merk (D-41-gap, eksplisitt markert, ikke stille utelatt):** kun `read_deployments` er registrert i `integrations.ts` i dag - full D-41-kapabilitet (deploy/redeploy/miljøvariabel-styring) er fortsatt `NY_BACKLOG` |
| Google Cloud (servere) | `ALLEREDE_BYGGET (D-337)` | Bygget som `gce` (Google Compute Engine) - Tobias sin eksplisitte "servere"-presisering av Q-41. `modules/tool-gateway/src/gce-transport.ts`/`gce-target-policy.ts` - `list_instances`/`get_instance` (klasse A), `start_instance`/`stop_instance` (klasse D, produksjons-autorisert), `reset_instance` (klasse D, DEFERRED for produksjon). SAMME utsporede infra-status som `docker` (IKKE i `connector-registry.ts`). "All markedsføring osv osv" utover Google Ads (D-83) er IKKE bygget - hver annen GCP-del-tjeneste krever sin egen, ferske D-41-verifisering under et nytt D-nummer |
| Docker | `ALLEREDE_BYGGET` | D-105 `docker`-transport (`modules/tool-gateway/src/docker-transport.ts`): `list_containers`/`inspect_container`/`get_logs` (A), `stop_container`/`start_container` (produksjonsmutasjon reachable), `redeploy_container` (D, eksplisitt `DEFERRED` for produksjon, sentinel-only i akseptanse jf. D-41-korreksjon). Lokal infra, ikke i `connector-registry.ts` sine 14 (ingen ekstern credential-helsesjekk) |

### 4.6 Søk / browser

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Brave Search | `ALLEREDE_BYGGET (D-296)` | `BraveSearchTransport` (`live-transports.ts`) - `web_search`/`news_search` (GET mot Brave Search API, `X-Subscription-Token`-header). STRUKTURELT ULIK Telegram/Slack/Discord/Twilio: INGEN skrivehandling finnes - leverandøren tilbyr genuint bare lesing. `live_test: web_search` (brukt direkte, ingen egen tilkoblingstest-handling nødvendig). `BRAVE_SEARCH_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_BRAVE_SEARCH_API_KEY`) |
| Tavily | `ALLEREDE_BYGGET (D-301)` | `TavilyTransport` (`live-transports.ts`) - `web_search`/`news_search` (POST `https://api.tavily.com/search`, `api_key` som felt i JSON-body, IKKE en header). Kun ÉTT reelt dokumentert endepunkt - handlingene skiller seg kun på `topic`-body-feltet (general/news). STRUKTURELT LIK Brave Search: INGEN skrivehandling finnes - leverandøren tilbyr genuint bare lesing. `live_test: web_search` (query "ping"). `TAVILY_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_TAVILY_API_KEY`) |
| Exa | `ALLEREDE_BYGGET (D-302)` | `ExaTransport` (`live-transports.ts`) - `web_search`/`find_similar`. TO separate endepunkter (`POST /search`/`POST /findSimilar`, `x-api-key`-header), ULIK Tavily sitt delte endepunkt. STRUKTURELT LIK Brave Search/Tavily: INGEN skrivehandling finnes - leverandøren tilbyr genuint bare lesing. `live_test: web_search` (query "ping"). `EXA_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_EXA_API_KEY`) |
| Playwright | `ALLEREDE_BYGGET, PARTIAL (D-339)` | `apps/browser-gateway` - EGEN prosess (CLAUDE.md regel 5, SAMME "egen prosess"-mønster som `apps/voice-gateway`), `BrowserGatewayTransport` (`browser-transport.ts`) broer inn via HTTP. KUN read-only-handlingene - `browser.navigate`/`extract_text`/`screenshot` (alle klasse A, `output_trust: "untrusted"`). `click`/`fill_form`/`submit` (mutasjon av tredjeparts nettsider) DEFERRED - egen, fersk domene-allowlist/denylist-vokterdesign kreves, se D-339/Q-41. `credential_ref` (`JARVIS_BROWSER_GATEWAY_BASE_URL`) er selve base-URL-en til prosessen, INGEN ekte hemmelighet. `live_test: browser.navigate`. `BROWSER_GATEWAY_LIVE_GATE=PENDING_HOST_ACCEPTANCE` (fake-motor FIXED_SUITE_VERIFIED, ingen ekte Chromium startet i CI ennå) |

### 4.7 Tale / video / media-AI

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| OpenAI Realtime | `ALDRI_EN_TOOLGATEWAY_CONNECTOR (D-328)` | FJERNET HELT fra `connector-registry.ts` - en VEDVARENDE full-dupleks WebSocket-økt, strukturelt ulik BÅDE ToolTransport OG de eksisterende SttAdapter/TtsAdapter-grensesnittene (i motsetning til ElevenLabs/Deepgram, D-319/D-320, som BARE trengte flyttes til SpeechAdapter). Krever en EGEN, ny økt-/tilkoblingshåndteringsarkitektur FØR noe kan kodes - se D-328, Q-42. Lokal whisper.cpp/piper er bygget og verifisert separat (D-217/D-223), men det er en HELT annen kapabilitet |
| ElevenLabs | `ALLEREDE_BYGGET (D-319)` | `ElevenLabsTts` (`apps/voice-gateway/src/tts.ts`) - NY `TtsAdapter`-implementasjon, IKKE en `ToolGateway`-connector (D-64-stil arkitekturgrense: tale-leverandører hører hjemme bak `SpeechAdapter`, CLAUDE.md regel 3). `POST /v1/text-to-speech/{voice_id}?output_format=pcm_16000`, `xi-api-key`-header, rå PCM S16LE 16kHz (SAMME samplerate som resten av tale-pipelinen, unngår OpenAI sitt kjente 24kHz-resamplings-gap). `processor_terms_status: "NOT_VERIFIED"` (`PROCESSOR_REGION_MATRIX.md`) - `evaluateSpeechRouting()` avviser behandleren for ALLE memory spaces inntil Tobias selv gjennomgår ElevenLabs sine data-vilkår (Q-32-mønster). BEVISST IKKE wiret inn i `main.ts` sin aktive adapter-utvelgelse (unngår å fortrenge den allerede host-verifiserte lokale piper-installasjonen, D-223). `JARVIS_ELEVENLABS_API_KEY` + `JARVIS_ELEVENLABS_VOICE_ID` (begge påkrevd - voice_id er del av selve URL-stien) |
| Deepgram | `ALLEREDE_BYGGET (D-320)` | `DeepgramStt` (`apps/voice-gateway/src/stt.ts`) - NY `SttAdapter`-implementasjon, IKKE en `ToolGateway`-connector (SAMME D-64-stil arkitekturgrense som ElevenLabs D-319). `POST /v1/listen` (forhåndsinnspilt/batch, SAMME "ingen ekte partials"-disiplin som OpenAI/whisper.cpp), `Authorization: Token`-header, WAV-kropp. `processor_terms_status: "NOT_VERIFIED"` (`PROCESSOR_REGION_MATRIX.md`) - `evaluateSpeechRouting()` avviser behandleren for ALLE memory spaces inntil Tobias selv gjennomgår Deepgram sine data-vilkår (Q-32-mønster). BEVISST IKKE wiret inn i `main.ts` sin aktive adapter-utvelgelse (samme regresjonsbegrunnelse som D-319). `JARVIS_DEEPGRAM_API_KEY` (+ valgfri `JARVIS_DEEPGRAM_LANG`) |
| LiveKit | `ALDRI_EN_TOOLGATEWAY_CONNECTOR (D-328)` | FJERNET HELT fra `connector-registry.ts` - en WebRTC/SFU-media-infrastrukturplattform, et ALTERNATIVT sanntids-transportlag til `apps/voice-gateway` sin eksisterende WebSocket-arkitektur, IKKE en connector ved siden av den. Se D-328, Q-42 (Q-03 fortsatt ikke avgjort ved benchmark) |
| Telnyx | `ALLEREDE_BYGGET (D-321)` | `TelnyxTransport` (`live-transports.ts`) - `notify`/`get_account_info` (POST /v2/messages, GET /v2/balance, `Authorization: Bearer` - ETT enkelt API-nøkkel, IKKE Twilio sin to-delte AccountSid/AuthToken-modell). SAMME "meldingsleverandør, ordinær ToolGateway-connector"-kategori som Twilio (D-64-vurdert eksplisitt: Telnyx er telefoni/SMS, IKKE en STT/TTS-leverandør, hører derfor IKKE hjemme bak SpeechAdapter slik elevenlabs/deepgram D-319/D-320 gjør). `from`-nummer injisert som resolver-closure (SAMME mønster som Twilio). D-41: `notify` er en EKTE klasse B-skrivehandling. BEVISST DEFERRED: `read_messages` (meldingshistorikk) er IKKE bygget - lavere sikker kjennskap til Telnyx sitt historikk-endepunktform enn `/v2/messages`/`/v2/balance`. `live_test: get_account_info`. `TELNYX_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_TELNYX_API_KEY` + `JARVIS_TELNYX_FROM_NUMBER`) |
| Twilio | `ALLEREDE_BYGGET (D-295)` | `TwilioTransport` (`live-transports.ts`) - `notify`/`get_account_info`/`read_messages` (POST/GET mot Twilio REST API, `Basic`-autentisering AccountSid:AuthToken), `channel: "twilio"` lagt til `ChannelSchema`. `live_test: get_account_info` (`GET /Accounts/{sid}.json`, ingen sideeffekt). `TWILIO_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_TWILIO_ACCOUNT_SID`/`JARVIS_TWILIO_AUTH_TOKEN`/`JARVIS_TWILIO_FROM_NUMBER`) |
| Telegram | `ALLEREDE_BYGGET` | `connector-registry.ts` id `telegram`; D-119/D-125, LIVE+VERIFIED (eier-kanal, daglig brief, `/brief`/`/status`) |
| WhatsApp | `ALLEREDE_BYGGET (D-314)` | `WhatsAppTransport` (`live-transports.ts`) - `get_phone_number_info`/`notify` (mot WhatsApp Business Cloud API, Meta Graph API). `phone_number_id` er Jarvis sin egen avsenderidentitet (SAMME rolle som Telegram sin `chat_id`), injisert som en resolver-closure. D-41: `notify` er en EKTE klasse B-skrivehandling (navngitt IDENTISK med Slack/Discord/Telegram sin send-melding-handling for konsistens). D-64: ingen kanonisk meldings-domenemodell finnes i Jarvis (SAMME status som Slack/Discord/Twilio) - rent leverandør-adapter, ikke en konkurrerende samtalemotor (den EKSISTERENDE kanal-enum i `046_conversation_graph.sql`/§UA-7 er uendret av dette). `live_test: get_phone_number_info`. `WHATSAPP_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_WHATSAPP_TOKEN` + `JARVIS_WHATSAPP_PHONE_NUMBER_ID`) |
| Slack | `ALLEREDE_BYGGET (D-292)` | `SlackTransport` (`live-transports.ts`) - `notify`/`get_bot_info`/`list_channels`/`read_channel_history` (chat.postMessage/auth.test/conversations.list/conversations.history), `channel: "slack"` lagt til `ChannelSchema`. `live_test: get_bot_info` (auth.test, ingen sideeffekt). `SLACK_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_SLACK_BOT_TOKEN`) |
| Discord | `ALLEREDE_BYGGET (D-294)` | `DiscordTransport` (`live-transports.ts`) - `notify`/`get_bot_info`/`list_channels`/`read_channel_history` (POST/GET mot Discord REST API v10 `/channels/{id}/messages`, `/users/@me`, `/guilds/{id}/channels`, `/channels/{id}/messages`), `channel: "discord"` lagt til `ChannelSchema`. `live_test: get_bot_info` (`GET /users/@me`, ingen sideeffekt). `DISCORD_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_DISCORD_BOT_TOKEN`) |
| Higgsfield | `ALLEREDE_BYGGET (D-327)` | `HiggsfieldTransport` (`live-transports.ts`) - `generate_video`/`get_task_status` (mot `api.higgsfield.ai`). Higgsfield er en MULTI-MODELL-markedsplass (proxyer tredjeparts videomodeller under vertsnavnet, f.eks. `bytedance/seedance-2.0`) - `model_path` er derfor et PÅKREVD parameter fra KALLEREN, INGEN hardkodet default-modell (ville vært et ubedt, nestet leverandørvalg - se D-327 for full D-64-begrunnelse). Autentisering: `Authorization: Key <key_id>:<key_secret>` - ETT header-felt, kolon-sammensatt i klartekst (IKKE en signeringsoperasjon som Kling, D-323). API-formen er sekundærkilde-krysssjekket via `WebSearch` denne økten. D-41: `generate_video` er en EKTE klasse B-skrivehandling med REELL kostnad per kall. `get_task_status` er PÅKREVD (asynkron generering). BEVISST INGEN `live_test`/kontoendepunkt-handling - INGEN verifisert gratis/parameterløst endepunkt funnet, D-41 DEFERRED. D-64: ingen kanonisk video-domenemodell finnes i Jarvis - rent leverandør-adapter. `HIGGSFIELD_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_HIGGSFIELD_KEY_SECRET` + `JARVIS_HIGGSFIELD_KEY_ID`) |
| Runway | `ALLEREDE_BYGGET (D-322)` | `RunwayTransport` (`live-transports.ts`) - `get_account_info`/`generate_video`/`get_task_status` (mot `api.dev.runwayml.com/v1`, `Authorization: Bearer` PLUSS PÅKREVD `X-Runway-Version: 2024-11-06`-header). API-formen er sekundærkilde-krysssjekket via `WebSearch` denne økten (WebFetch mot `dev.runwayml.com` fortsatt egress-blokkert) - en ÆRLIG mellomting mellom denne-økten-verifisert og kun trent kunnskap, IKKE overdrevet til den sterkere påstanden. D-41: `generate_video` er en EKTE klasse B-skrivehandling med REELL kostnad per kall (`get_account_info`, gratis/sideeffekt-fri, brukt som `live_test` i stedet, SAMME disiplin som OpenAI Images D-316). `get_task_status` er PÅKREVD (asynkron generering - `generate_video` alene returnerer kun en task-id, aldri det ferdige resultatet). D-64: ingen kanonisk video-domenemodell finnes i Jarvis - rent leverandør-adapter. `RUNWAY_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_RUNWAY_API_KEY`) |
| Kling | `ALLEREDE_BYGGET (D-323)` | `KlingTransport` (`live-transports.ts`) - `generate_video`/`get_task_status` (mot `api.klingai.com/v1/videos/image2video`). STRUKTURELT ANNERLEDES autentisering enn ALLE andre connectorer i registeret: en selv-generert, kortlevd (~30 min) JWT (HS256) signert med et Access Key/Secret Key-par (`iss`=access_key, `exp`/`nbf`), IKKE en statisk Bearer-token videresendt uendret - implementert avhengighetsfritt via `node:crypto` (`createHmac`), SAMME disiplin som `vipps-webhook.ts` sin HMAC-verifisering (D-110). API-formen er sekundærkilde-krysssjekket via `WebSearch` denne økten (flere uavhengige kilder for base-URL/endepunkt/JWT-claims/responsform), IKKE denne-økten primærkilde-verifisert. D-41: `generate_video` er en EKTE klasse B-skrivehandling med REELL kostnad per kall. `get_task_status` er PÅKREVD (asynkron generering). BEVISST INGEN `live_test`/`get_account_info`: INGEN verifisert gratis/parameterløst konto-/saldoendepunkt funnet denne økten - D-41 eksplisitt DEFERRED i stedet for gjettet fram. D-64: ingen kanonisk video-domenemodell finnes i Jarvis - rent leverandør-adapter. `KLING_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_KLING_SECRET_KEY` + `JARVIS_KLING_ACCESS_KEY`) |
| Google Veo | `ALLEREDE_BYGGET (D-324)` | `GoogleVeoTransport` (`live-transports.ts`) - `list_models`/`generate_video`/`get_task_status` (mot `generativelanguage.googleapis.com/v1beta`, `x-goog-api-key`-header - SAMME auth-form som `gemini` sin EKSISTERENDE model_provider-oppføring, `packages/provider-adapters/src/gemini.ts`). `predictLongRunning` er en STRUKTURELT ULIK kapabilitet (videogenerering, ikke tekst-fullføring via `generateContent`) - egen `tool_id`, SAMME presedens som OpenAI Images (D-316) fikk for `openai`. API-formen er sekundærkilde-krysssjekket via `WebSearch` denne økten (flere uavhengige kilder), IKKE denne-økten primærkilde-verifisert. D-41: `generate_video` er en EKTE klasse B-skrivehandling med REELL kostnad per kall (`list_models`, gratis/sideeffekt-fri, brukt som `live_test` i stedet). `get_task_status` er PÅKREVD (asynkron long-running-operation). D-64: ingen kanonisk video-domenemodell finnes i Jarvis - rent leverandør-adapter. `GOOGLE_VEO_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_GOOGLE_VEO_API_KEY`) |
| OpenAI Images | `ALLEREDE_BYGGET (D-316)` | `OpenAIImagesTransport` (`live-transports.ts`) - `list_models`/`generate_image` (mot OpenAI Images API). Egen `tool_id` fra `openai` sin model_provider-oppføring (ModelGateway) - strukturelt ulik kapabilitet (bildegenerering, ikke tekst-fullføring). D-41: `generate_image` er en EKTE klasse B-skrivehandling med REELL kostnad per kall - `list_models` (gratis) brukt som `live_test` i stedet. D-64: ingen kanonisk bildegenererings-domenemodell finnes i Jarvis - rent leverandør-adapter. `OPENAI_IMAGES_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_OPENAI_IMAGES_API_KEY`) |

### 4.8 Musikk

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Spotify | `ALLEREDE_BYGGET (D-313)` | `SpotifyTransport` (`live-transports.ts`) - `get_currently_playing`/`add_to_queue` (mot Spotify Web API). EKTE OAuth2 `refresh_token`→`access_token`-utveksling PER kall (`spotifyAccessToken()`, SAMME mønster som `googleAccessToken()`) - `client_id`/`client_secret` delt app-konfig lest direkte fra env, `credential_ref` peker på refresh-tokenet. D-41: `add_to_queue` er en EKTE klasse B-skrivehandling - `rollback_procedure` er manuell hopp-over via `skip_to_next` (intet dedikert fjern-fra-kø-endepunkt, DEFERRED). D-64: ingen kanonisk musikk-domenemodell finnes i Jarvis - rent leverandør-adapter. `live_test: get_currently_playing`. `SPOTIFY_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_SPOTIFY_CLIENT_ID` + `JARVIS_SPOTIFY_CLIENT_SECRET` + `JARVIS_SPOTIFY_REFRESH_TOKEN`) |
| Apple Music | `NY_BACKLOG` | Ingen kode funnet |

### 4.9 Automatisering / workflow

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| n8n | `ALLEREDE_BYGGET (D-311)` | `N8nTransport` (`live-transports.ts`) - `list_workflows`/`activate_workflow` (mot n8n sitt REST-API v1, `X-N8N-API-KEY`-header - IKKE `Authorization: Bearer`). TYPISK selv-hostet - base-URL må konfigureres (`JARVIS_N8N_API_BASE_URL`), samme resolver-mønster som Grafana/Prometheus. D-41: `activate_workflow` er en EKTE klasse B-skrivehandling - `rollback_procedure` er manuell deaktivering (dedikert `deactivate_workflow` DEFERRED). D-64: ingen kanonisk workflow-/automasjons-domenemodell finnes i Jarvis - rent leverandør-adapter. `live_test: list_workflows`. `N8N_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_N8N_API_KEY` + `JARVIS_N8N_API_BASE_URL`) |
| Zapier | `ALLEREDE_BYGGET, PARTIAL (D-338)` | `McpZapierTransport` (`mcp-zapier-transport.ts`) - KUN `list_tools` (klasse A read-only discovery, `output_trust: "untrusted"`): POST-er en JSON-RPC 2.0 `tools/list`-forespørsel til Zapier sin MCP-server (Model Context Protocol - NLA REST-API-et er SUNSET, se D-325/Q-40). `credential_ref` er selve MCP-server-URL-en (`JARVIS_MCP_ZAPIER_SERVER_URL`, personlig provisjonert per bruker, hemmelighets-ekvivalent - IKKE en separat API-nøkkel). INGEN `call_tool`/invoker-handling bygget denne sliceen - DEFERRED, se Q-40 del (b) (godkjenningsmodell for live-invokering av et dynamisk oppdaget, tredjeparts-eid verktøysett, ikke avgjort). En `text/event-stream`-respons (SSE) rapporteres ærlig som `mcp_streamable_sse_not_supported` fremfor gjettet på (denne sliceen håndterer kun `application/json`-svar). `live_test: mcp_zapier.list_tools`. `MCP_ZAPIER_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_MCP_ZAPIER_SERVER_URL`) |
| Make | `ALLEREDE_BYGGET (D-315)` | `MakeTransport` (`live-transports.ts`) - `get_current_user`/`run_scenario` (mot Make sitt API v2, `Authorization: Token <token>` - IKKE `Bearer`). Zone-spesifikk base-URL (SAMME resolver-mønster som n8n/Grafana/Prometheus). D-41: `run_scenario` er en EKTE klasse B-skrivehandling. D-64: ingen kanonisk workflow-/automasjons-domenemodell finnes i Jarvis (SAMME status som n8n D-311) - rent leverandør-adapter. `live_test: get_current_user`. `MAKE_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_MAKE_API_KEY` + `JARVIS_MAKE_API_BASE_URL`) |
| Apple Shortcuts | `NY_BACKLOG` | Ingen kode funnet - henger sammen med D-36 Apple-runtime-sporet (se §4.14) |

### 4.10 Smart hjem

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Home Assistant | `ALLEREDE_BYGGET` (`ToolDefinition`-lag), transport `IKKE` bygget ennå (D-336-funn) | `modules/tool-gateway/src/home-assistant.ts` - `homeAssistantTools()` er fullt definert (read_state/light_set/climate_set/lock_set/alarm_set, korrekt A/B/D-klassifisering, Q-34 preflight/postcondition), men standard-transporten er FORTSATT `UnconfiguredHttpTransport` - INGEN ekte `HomeAssistantTransport`, IKKE wiret inn i `firstWaveTools()`/`main.ts`/`worker-main.ts`, INGEN `.env.example`-oppføring. En ekte HTTP-transport BLE IKKE bygget denne runden: `site_id`/`room_id` → HA sin egen area/entity-adressering er en UBEKREFTET mapping (HA sitt community-forum har åpne, ubesvarte tråder om nøyaktig dette - "REST API / Service Calls / Specify Target"), OG "per sted egen HA-instans" (§5) betyr base-URL må løses PER `site_id`, IKKE en enkelt global URL som Grafana/n8n. BEVISST IKKE gjettet - se D-336 i DECISIONS_AND_ASSUMPTIONS.md |
| HomeKit | `NY_BACKLOG` | Ingen kode funnet - henger sammen med D-36 Apple-runtime-sporet, STRUKTURELT ULIK Home Assistant (Apple sin egen HAP-protokoll) |
| Philips Hue | `ALLEREDE_DEKKET (D-336)` | Enhetsstyring går via Home Assistant (§5 under), IKKE en direkte Hue-connector - `connector-registry.ts` sin plassholder FJERNET HELT, samme presedens som Microsoft 365 (D-318) |

### 4.11 Finans / CRM / ads / prosjektstyring

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Fiken | `ALLEREDE_BYGGET` | `connector-registry.ts` id `fiken`; D-107, UA-6 første slice. `FIKEN_LIVE_GATE=PENDING_CREDENTIALS`. `live_test: list_companies` lagt til D-242 (gjenbruker `FikenTransport.listCompanies()`, `GET /companies` - tidligere `presence_only`) |
| Folio | `NY_BACKLOG` | Ingen kode funnet (kun tidligere vag plassholder i denne paragrafen) |
| Stripe | `ALLEREDE_BYGGET` | `connector-registry.ts` id `stripe`; D-109. `STRIPE_LIVE_GATE=PASS_PENDING_ARCHITECT_REVIEW` (D-228, faktisk host-kjørt og grønt, venter uavhengig arkitektgjennomgang). `live_test: get_balance` lagt til D-242 (`GET /v1/balance` - tidligere `presence_only`) |
| HubSpot | `ALLEREDE_BYGGET (D-333)` | `connector-registry.ts` id `hubspot`; FEMTE av de seks D-64-port-krevende faktisk bygget (etter Todoist/Trello/Jira/Linear, D-329-D-332) - kun transport-laget (`HubSpotTransport`, `/crm/v3/objects/{objectType}`, `object_type` PÅKREVD parameter for contacts/companies/deals). `live_test: list_objects` |
| Pipedrive | `ALLEREDE_BYGGET (D-334)` | `connector-registry.ts` id `pipedrive`; SJETTE og SISTE av de seks D-64-port-krevende faktisk bygget (etter Todoist/Trello/Jira/Linear/HubSpot, D-329-D-333) - kun transport-laget (`PipedriveTransport`, per-tenant base-URL + `x-api-token`-header, `/api/v2/{objectType}` for persons/organizations/deals). `live_test: list_objects` |
| Google Ads | `ALLEREDE_BYGGET` | UA-4, D-83/D-84 (merget PR #23). COMPLETE for lesing/rapportering; mutate utsatt bak UA-6. `GOOGLE_ADS_LIVE_VERIFICATION=DEFERRED_TO_FINAL_INTEGRATION_PHASE` (D-86) |
| Meta Ads | `ALLEREDE_BYGGET (D-335)` | Growth Core-ADAPTER (D-64), SAMME arkitektur som Google Ads (D-83) - `MetaAdsTransport` i `modules/growth/src/meta-ads-transport.ts`, `metaads.*`-namespace i `firstWaveTools()`. `list_campaigns`/`sync_campaigns`/`sync_spend` mot Meta Graph API v26.0 (`access_token` som query-parameter). `sync_tracking_tags` (fbclid) BEVISST DEFERRED (D-41) - ingen bekreftet spørrbar fbclid-ressurs funnet. IKKE registrert i `connector-registry.ts` (samme som `googleads`) |
| Linear | `ALLEREDE_BYGGET (D-332)` | `connector-registry.ts` id `linear`; FJERDE av de seks D-64-port-krevende faktisk bygget (etter Todoist/Trello/Jira, D-329/D-330/D-331) - kun transport-laget (`LinearTransport`, ETT GraphQL-endepunkt, INGEN REST-API, rå API-nøkkel UTEN Bearer). `live_test: list_teams` |
| Jira | `ALLEREDE_BYGGET (D-331)` | `connector-registry.ts` id `jira`; TREDJE av de seks D-64-port-krevende faktisk bygget (etter Todoist/Trello, D-329/D-330) - kun transport-laget (`JiraTransport`, per-tenant base-URL + Basic email:token-auth, `/rest/api/3/search/jql` - den gamle `/search`-veien er fjernet). `live_test: search_issues` |
| Trello | `ALLEREDE_BYGGET (D-330)` | `connector-registry.ts` id `trello`; ANDRE av de seks D-64-port-krevende faktisk bygget (etter Todoist, D-329) - kun transport-laget (`TrelloTransport`, `key`/`token` som query-parametere). `live_test: list_boards` |
| Todoist | `ALLEREDE_BYGGET (D-329)` | `connector-registry.ts` id `todoist`; FØRSTE av de seks D-64-port-krevende faktisk bygget - kun transport-laget (`TodoistTransport`, unifisert `/api/v1/`-API), IKKE den fulle `OperationsTask`-synk-mappingen D-291 beskriver (den er egen, ennå ubygget oppgave). `live_test: list_tasks` |

**D-64-notat (RETTET av D-291, 2026-09-26 - se DECISIONS_AND_ASSUMPTIONS.md):** CRM/prosjektstyring
(HubSpot/Pipedrive/Linear/Jira/Trello/Todoist) sto tidligere som `D-64-PORT PÅKREVD` her - men porten
var ALLEREDE kjørt og avgjort for begge kapabilitetskategoriene FØR D-231 listet disse seks: CRM via
Business OS (D-49, se "Flere CRM-integrasjoner Q-16"-raden i `ARCHITECTURE.md` §11), prosjektstyring/
tickets via Operations Core (D-129, `OperationsTask`). Begge er allerede EKSPLISITT `JARVIS_CANONICAL`
med en dokumentert "ekstern leverandør = valgfri synk-adapter, ALDRI domeneeier"-grense - nøyaktig
samme mønster som Support/tickets sin Zendesk-presedens. Ingen NY Core-vs-Adapter-port er nødvendig
for disse seks - de er nå ordinær `NY_BACKLOG` (adapter-bygging), ikke portblokkert. Uendret av D-291,
til referanse - full port-metodikk for FREMTIDIGE, faktisk uavgjorte kapabiliteter (`ARCHITECTURE.md`
§11.2: kapabilitet → kanonisk Jarvis-tilstand → hva krever faktisk et eksternt system → portabilitets-/
utfalls-/dataeierskapstest →
system-of-record-klassifisering) FØR noe velges eller bygges. Blir en av dem vurdert som en CORE
DEPENDENCY under den porten: `CORE_DEPENDENCY_DECISION_REQUIRED=true` rapporteres til Tobias FØR noe
velges - se D-64 i `DECISIONS_AND_ASSUMPTIONS.md`. Alle øvrige punkter i denne paragrafen (rene
utførelses-/transportadaptere som Slack/Discord/Twilio/Telnyx/WhatsApp/Spotify/Higgsfield/Runway osv.)
er derimot naturlige `EXTERNAL_CANONICAL`-adaptere UTEN denne konflikten.

### 4.12 Kart

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Google Maps | `ALLEREDE_BYGGET (D-298)` | `GoogleMapsTransport` (`live-transports.ts`) - KUN Geocoding-API (`geocode`/`reverse_geocode`), API-nøkkel som `key`-query-parameter. D-64-sjekk kjørt eksplisitt FØR bygging: `modules/location` sin kanoniske lokasjons-/geofence-modell er UBERØRT (stateless adresse-oppslag, ikke personens posisjon over tid). `google_places`/`google_routes` under forblir separate, ubygde backlog-punkter. `GOOGLE_MAPS_LIVE_GATE=PENDING_CREDENTIALS`. Se D-298 i DECISIONS_AND_ASSUMPTIONS.md. |
| Google Places | `ALLEREDE_BYGGET (D-303)` | `GooglePlacesTransport` (`live-transports.ts`) - `search_places`/`get_place_details` (GET mot det eldre, stabile Places-API-et, `key`-query-parameter, samme mønster som Google Maps). SAMME D-64-domenevurdering som Google Maps: stateless tredjeparts-stedoppslag, IKKE eierens egen posisjon/geofence. STRUKTURELT LIK Google Maps: INGEN skrivehandling finnes - leverandøren tilbyr genuint bare lesing. `live_test: search_places` (query "Eiffel Tower"). `GOOGLE_PLACES_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_GOOGLE_PLACES_API_KEY`) |
| Google Routes | `ALLEREDE_BYGGET (D-304)` | `GoogleRoutesTransport` (`live-transports.ts`) - `get_directions`/`get_distance_matrix` (GET mot det eldre, stabile Directions-/Distance Matrix-API-et, `key`-query-parameter, samme mønster som Google Maps/Places). SAMME D-64-domenevurdering som Google Maps/Places: stateless tredjeparts-rute-oppslag, IKKE eierens egen posisjon/geofence. STRUKTURELT LIK Google Maps/Places: INGEN skrivehandling finnes - leverandøren tilbyr genuint bare lesing. `live_test: get_directions` (Paris -> Versailles). `GOOGLE_ROUTES_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_GOOGLE_ROUTES_API_KEY`) |

### 4.13 Observability

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Sentry | `ALLEREDE_BYGGET (D-297)` | `SentryTransport` (`live-transports.ts`) - organisasjonsscopet REST-API v0, `Authorization: Bearer`. D-64-sjekk kjørt eksplisitt FØR bygging (denne radens tidligere advarsel): `Incident`/`IncidentEvidence` (`modules/incidents`) er FORTSATT Jarvis sin egen kanoniske tilstandsmaskin, UBERØRT av denne connectoren - `sentry.update_issue` endrer kun Sentry sitt EGET issue-status-felt, aldri `Incident.status`. Samme "tynt API-gjennomtrekk, ikke en konkurrerende domenemodell"-rolle som Docker/D-105 (som OGSÅ er både en `docker`-ToolGateway-connector OG en evidenskilde for `Deployment.source`). `SENTRY_LIVE_GATE=PENDING_CREDENTIALS`. Se D-297 i DECISIONS_AND_ASSUMPTIONS.md. |
| Grafana | `ALLEREDE_BYGGET (D-305)` | `GrafanaTransport` (`live-transports.ts`) - `search_dashboards`/`get_dashboard` (GET mot Grafana sitt HTTP-API, `Authorization: Bearer`-header). FØRSTE connector som er TYPISK selv-hostet - base-URL må konfigureres (`JARVIS_GRAFANA_API_BASE_URL`), samme resolver-mønster som Sentry sin org-slug. STRUKTURELT LIK Sentry/Brave Search: INGEN skrivehandling finnes for denne connectoren - leverandøren brukes her kun til lesing. `live_test: search_dashboards`. `GRAFANA_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_GRAFANA_API_KEY` + `JARVIS_GRAFANA_API_BASE_URL`) |
| Prometheus | `ALLEREDE_BYGGET (D-306)` | `PrometheusTransport` (`live-transports.ts`) - `query`/`query_range` (GET mot Prometheus sitt HTTP-API, PromQL via query-parameter, `Authorization: Bearer`-header). SAMME "typisk selv-hostet"-struktur som Grafana - base-URL må konfigureres (`JARVIS_PROMETHEUS_API_BASE_URL`), samme resolver-mønster. STRUKTURELT LIK Grafana: INGEN skrivehandling finnes - Prometheus sitt HTTP-API tilbyr uansett intet skrive-endepunkt for metrikkdata. `live_test: query` (PromQL "up"). `PROMETHEUS_LIVE_GATE=PENDING_CREDENTIALS` (`JARVIS_PROMETHEUS_TOKEN` + `JARVIS_PROMETHEUS_API_BASE_URL`) |

### 4.14 Sikkerhet

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| 1Password | `DROPPET (D-234)` | Tobias bekreftet at Infisical, allerede PRIMÆR `SecretProvider` (Q-05/D-211, skriving D-213), dekker behovet. Se D-234 i `DECISIONS_AND_ASSUMPTIONS.md` |

### 4.15 OS / enhet

| Integrasjon | Status | Referanse/merknad |
|---|---|---|
| Apple Push Notification service | `NY_BACKLOG` | Del av det eksisterende, `BLOCKED_EXTERNAL` D-36 Apple-runtime-sporet (krever Mac mini/Xcode/Developer-konto, se `docs/APPLE_PHASE8_CHECKLIST.md`) - ikke en isolert ny connector |
| iOS Shortcuts | `NY_BACKLOG` | Samme D-36-spor som APNs |
| Apple Watch | `NY_BACKLOG` | Samme D-36-spor - fysisk klokke-test er selv et navngitt D-36-akseptansepunkt |
| Windows | `IKKE EN CONNECTOR – ALLEREDE DEKKET (D-290)` | Operativsystemet Tobias sin PC/lokale Docker-drift kjører på (CLAUDE.md regel 9) - fullt dekket, ingen ny kapabilitet mangler. Se D-290: en EVENTUELL fremtidig ny evne (skrivebords-/prosessautomatisering PÅ Windows-PC-en) er IKKE dekket av denne raden og krever en egen, ennå ikke reist forespørsel |
| macOS | `IKKE EN CONNECTOR – ALLEREDE DEKKET (D-290)` | Henger sammen med det eksisterende, uendrede D-36 Apple-runtime-sporet - ikke en isolert ny connector. Se D-290 |

## 5. Home Assistant (spesialrolle)

- HA er **enhetsbuss og kontrollag** for fysiske enheter – aldri samtalemotor, aldri Jarvis-identitet.
- Jarvis → HA: via HA sitt API som registrert verktøy (klasse B for lys/klima; **klasse D for lås, alarm og
  sikkerhetsfunksjoner**).
- Sikkerhetsautomasjoner (frostsikring, lekkasjestopp, alarm) ligger deterministisk i HA og virker uten
  sky, uten Jarvis og uten LLM.
- HA Assist beholdes som lokal reservevei for grunnkommandoer når Voice Gateway er nede.
- Per sted (hus, hytte): egen HA-instans med rommetadata (`site_id`, `room_id`) som mappes til
  identitetsmodellen.

## 6. Modell-leverandører (via Model Gateway, ikke Tool Gateway)

- OpenAI, Anthropic, OpenRouter og lokale modeller bak felles adapter: egne TS-adaptere først,
  LiteLLM-proxy som mulig sidecar senere (se DECISIONS D-14 og OPEN_QUESTIONS Q-04).
- Per leverandør dokumenteres: region, databehandleravtale, trenings-/retensjonsvilkår, og hvilke
  memory spaces som er tillatt å sende dit (f.eks. `health` → kun lokal modell eller sterkt minimert).
- STT/TTS-leverandører følger samme regime og velges via benchmark i fase 5.

## 7. Feilhåndtering og robusthet

- Hver integrasjon har: helsesjekk, retry-policy med backoff, rate limit-håndtering, tokenutløpsvarsling
  (via watchdog) og dokumentert rollback.
- Integrasjonsfeil skal degradere funksjonalitet – aldri ta ned Core.
- All output fra integrasjoner går inn som hendelser i eventloggen med kilde og tillitsklasse.

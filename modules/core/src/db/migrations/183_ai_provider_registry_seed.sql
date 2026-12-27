-- WP-MC6b (HF3 §7.2): STARTREGISTERET fra docs/security/PROCESSOR_REGION_MATRIX.md (og de AI-leverandørene koden alt har en transport til). Kun DATA (INSERT av nye rader med versjon 1; migratoren kjører filen én gang).
--
-- INGEN juridisk status påstås: alt er `NOT_VERIFIED` unntatt det eieren alt har verifisert (D-226, 2026-09-22: OpenAI tale-til-tekst og tekst-til-tale - region, databehandleravtale, ingen trening, inntil 30 dagers oppbevaring), med referanse til beslutningen.
-- Lokale leverandører (egen maskin/eget nett) trenger ingen verifisering. `max_data_class` er et TAK for hva leverandøren kan få etter verifisering - ikke en tillatelse (S2 krever i tillegg VERIFIED registerrad og organisasjonens egen provider-verifisering; S3 går aldri ut).
-- Gratis-tier (gemma_hosted) har tak S1 (D-80/D-81: lavsensitivt kan gå til gratis-tier, PRIVATE/BUSINESS_CONFIDENTIAL = S2 aldri). Endring av en rad = ny versjon (CLI `ops/nas/ai-egress.sh`), aldri UPDATE.

INSERT INTO model_provider_registry
  (provider_id, service, registry_version, locality, display_name, max_data_class, endpoint_hosts, changed_by, change_reason)
VALUES
  ('openai',        'llm',       1, 'external', 'OpenAI chat',                 'S2', '{}',                                  'system:seed', 'seeded'),
  ('anthropic',     'llm',       1, 'external', 'Anthropic chat',              'S2', '{}',                                  'system:seed', 'seeded'),
  ('gemini',        'llm',       1, 'external', 'Google Gemini chat',          'S2', '{}',                                  'system:seed', 'seeded'),
  ('gemma_hosted',  'llm',       1, 'external', 'Gemma hosted (free tier)',    'S1', '{}',                                  'system:seed', 'seeded'),
  ('kimi',          'llm',       1, 'external', 'Kimi chat',                   'S2', '{api.moonshot.ai}',                   'system:seed', 'seeded'),
  ('hermes',        'llm',       1, 'external', 'Hermes chat',                 'S2', '{inference-api.nousresearch.com}',    'system:seed', 'seeded'),
  ('local_llm',     'llm',       1, 'local',    'Local model server',          'S3', '{}',                                  'system:seed', 'seeded'),
  ('gemma_local',   'llm',       1, 'local',    'Gemma on own machine',        'S3', '{}',                                  'system:seed', 'seeded'),
  ('ollama',        'llm',       1, 'local',    'Ollama on own machine',       'S3', '{}',                                  'system:seed', 'seeded'),
  ('local_vision',  'llm',       1, 'local',    'Local vision model',          'S3', '{}',                                  'system:seed', 'seeded'),
  ('ollama',        'embedding', 1, 'local',    'Ollama embeddings (bge-m3)',  'S3', '{}',                                  'system:seed', 'seeded'),
  ('whisper_local', 'stt',       1, 'local',    'Whisper.cpp',                 'S3', '{}',                                  'system:seed', 'seeded'),
  ('whisper_remote','stt',       1, 'local',    'Whisper on own server',       'S3', '{}',                                  'system:seed', 'seeded'),
  ('piper_local',   'tts',       1, 'local',    'Piper',                       'S3', '{}',                                  'system:seed', 'seeded'),
  ('deepgram',      'stt',       1, 'external', 'Deepgram speech to text',     'S2', '{}',                                  'system:seed', 'seeded'),
  ('elevenlabs',    'tts',       1, 'external', 'ElevenLabs text to speech',   'S2', '{}',                                  'system:seed', 'seeded'),
  ('openai_images', 'image',     1, 'external', 'OpenAI image generation',     'S2', '{}',                                  'system:seed', 'seeded'),
  ('runway',        'video',     1, 'external', 'Runway video generation',     'S2', '{}',                                  'system:seed', 'seeded'),
  ('kling',         'video',     1, 'external', 'Kling video generation',      'S2', '{}',                                  'system:seed', 'seeded'),
  ('google_veo',    'video',     1, 'external', 'Google Veo video generation', 'S2', '{}',                                  'system:seed', 'seeded'),
  ('higgsfield',    'video',     1, 'external', 'Higgsfield video generation', 'S2', '{}',                                  'system:seed', 'seeded');

-- D-226 (eierens egen kontrollesning 2026-09-22): OpenAI tale. Overføringsgrunnlaget er ikke dokumentert særskilt (NOT_DOCUMENTED) og påstås ikke.
INSERT INTO model_provider_registry
  (provider_id, service, registry_version, locality, display_name, regions, dpa_status, transfer_basis, training_use, retention_terms, zero_retention, max_data_class,
   verification_status, verified_at, verification_owner, evidence_ref, changed_by, change_reason)
VALUES
  ('openai', 'stt', 1, 'external', 'OpenAI speech to text', '{EU}', 'APPROVED', 'NOT_DOCUMENTED', 'NONE', '30_DAYS', 'AVAILABLE', 'S2', 'VERIFIED', '2026-09-22T00:00:00Z', 'platform_owner', 'D-226', 'system:seed', 'seeded'),
  ('openai', 'tts', 1, 'external', 'OpenAI text to speech', '{EU}', 'APPROVED', 'NOT_DOCUMENTED', 'NONE', '30_DAYS', 'AVAILABLE', 'S2', 'VERIFIED', '2026-09-22T00:00:00Z', 'platform_owner', 'D-226', 'system:seed', 'seeded');

-- Underdatabehandlere/plattformtjenester i matrisen uten egen modellrolle: navngitt, ikke verifisert.
INSERT INTO subprocessors (subprocessor_id, version, provider_id, display_name, role, changed_by, change_reason)
VALUES
  ('telegram',   1, NULL, 'Telegram bot channel',       'messaging',    'system:seed', 'seeded'),
  ('cloudflare', 1, NULL, 'Cloudflare DNS, WAF and CDN', 'edge_network', 'system:seed', 'seeded');

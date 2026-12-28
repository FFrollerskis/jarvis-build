/**
 * WP-EV3 (HF2 EV-3): radarmodulen. Alt radarinnhold er UNTRUSTED_RESEARCH (data, aldri instruksjoner eller autorisasjon). Modulen importerer aldri `model-gateway` eller `tool-gateway`, og de importerer aldri den:
 * lagret tekst når aldri en modell og gir ingen verktøyautoritet (vakt: `test/importgraph.test.ts`). DORMANT bak `JARVIS_EV_RADAR_PERSIST` (koblingen ligger i `apps/api`).
 */
export * from "./adapters/index.ts";
export { examineRadarDocument, zoneChunks, type ExaminedDocument, type ExaminedElement, type RadarDocument } from "./examine.ts";
export { buildOpportunity, type RadarOpportunityDraft } from "./opportunity.ts";
export { createRadarCounterSink, radarRetentionCutoff, radarTaskId, storeRadarDocuments, type RadarCounterSink, type RadarPipelineOptions, type RadarSweepStorage } from "./pipeline.ts";
export { createRadarReader, RADAR_OPPORTUNITY_LIMIT } from "./reader.ts";
export { RADAR_ACTOR_REF, RADAR_AUDIT_TYPE, RadarStoreError } from "./store.ts";
export { indexPrimaryEvidence, isFromPrimary, primaryEvidence, primarySourceVerifier, radarEvidenceReady, verifyAgainstPrimary } from "./verify.ts";

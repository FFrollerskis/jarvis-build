export * from "./identity.ts";
export * from "./identity-provider.ts";
export * from "./capability.ts";
export * from "./canonical.ts";
export * from "./request-digest.ts";
export * from "./approval.ts";
// WP-MC7 (HF3 MC-7): signert godkjenning v2, authority-policyer, Day-1-roller og PC-1. DORMANT bak JARVIS_MC_AUTHORITY_V2. v1 (`approval.ts`) er uendret.
export * from "./approval-v2.ts";
export * from "./authority-v2.ts";
export * from "./job.ts";
export * from "./event.ts";
export * from "./model.ts";
export * from "./speech.ts";
export * from "./voice-authority.ts";
export * from "./session-grant.ts";
// WP-SECFIX2 (F1-5): enhetsbeviset er en domeneskilt melding bundet til formål (og for innrullering til nøkkelen). ÉN delt, ren meldingsbygger for tjener og klienter.
export * from "./device-proof.ts";
export * from "./device-kind.ts";
export * from "./stepup-binding.ts";
export * from "./mobility.ts";
export * from "./env.ts";
// WP-SECFIX8: felles tre-tilstands parser for boolske vernebrytere (ugyldig verdi stopper oppstarten).
export * from "./guard-switch.ts";
export * from "./owner-config.ts";
export * from "./organization.ts";
// WP-MC3 (HF3 MC-3): org-sesjoner (grant + membership-epoke + policy_version), step-up for org-switch og IdP-degradert regel. DORMANT bak JARVIS_MC_ORG_SESSIONS.
export * from "./org-session.ts";
// WP-MC4a (HF3 MC-4 del a): device trust (trusted/limited/revoked), posture-evidence, nedgradering og porter. DORMANT bak JARVIS_MC_DEVICE_TRUST.
export * from "./device-trust.ts";
// WP-MC4b (HF3 MC-4 del b): Company Lock (tier-vokabular, evaluateCompanyLock, lock-terskler), prompt-vern, distinct-device (andre enhet) og recovery/succession. DORMANT bak JARVIS_MC_COMPANY_LOCK og JARVIS_MC_RECOVERY.
export * from "./company-lock.ts";
export * from "./second-device.ts";
export * from "./recovery.ts";
export * from "./recovery-approval.ts";
export * from "./succession.ts";
// WP-MC5b (HF3 MC-5 del b): vault v2 (per-org secret_ref-register og -resolver, miljøvakt, job-scopet identitet, rotasjonstabell). DORMANT bak JARVIS_MC_VAULT_V2.
export * from "./vault-v2.ts";
// WP-MC6a (HF3 MC-6 del a): Connections-register per organisasjon (modus, status, overganger, kall->tilkobling-regel, provider-verifisering). DORMANT bak JARVIS_MC_CONNECTIONS.
export * from "./connections.ts";
// WP-MC6b (HF3 §7/§13.3): AI-grensen (egress-port for modellkall), dormant bak JARVIS_MC_AI_EGRESS.
export * from "./ai-egress.ts";
// WP-MC9 del a (HF3 MC-9): agent-runtime per organisasjon og miljø (flagg, kontekst, sveipregisterets radform, lukkede koder). DORMANT bak JARVIS_MC_PER_ORG_FANOUT.
export * from "./org-runtime.ts";
export * from "./sweep-failures.ts";
export * from "./run-correlation.ts";
export * from "./git-credential.ts";
export * from "./github-repo.ts";
export * from "./error-codes.ts";
// WP-MC13a (HF3 MC-13 del a): Security Event Plane (lukkede hendelses-, varsel- og responsvokabularer; DORMANT bak JARVIS_MC_SECEVENTS).
export * from "./security-event.ts";
// WP-DX1a (HF6 §15/§25.2): sporings-ID (W3C-format uten SDK), korrelasjonskontrakt, hendelsestype-register og EventEnvelope v2. Importerer aldri `src/program/*`.
export * from "./trace-context.ts";
export * from "./correlation.ts";
export * from "./event-types.ts";
export * from "./event-v2.ts";
// WP-EV18 (HF2 EV-18 del a, HF6 D-CI-19): registeret over lærte evner (livssyklus, porter, lese-grensesnitt, `CapabilityStateChanged` og kjede-hash). Den ENESTE flaten HF6/CI-3 og gateway-hooken importerer; aldri modulen.
export * from "./capability-registry.ts";
// WP-CI0 (HF6 CI-0): konsument-minimum-kontrakter for læringslaget (hendelseskatalogen, App B). DORMANT: rene Zod-skjemaer, ingen importør. Importerer aldri `src/program/*`.
export * from "./learning-events.ts";
// WP-CI0 (HF6 CI-0, E2 #6/#7): baseline-oppgavefamilier (lukket liste, UNKNOWN er gyldig) og kilde-/oppbevaringskartet. DORMANT, rene deler.
export * from "./task-family.ts";
// WP-CI0 (HF6 CI-0, §2/§18, H6-CI41): fase- og portvakten (CI-0..CI-11). DORMANT: `ciPhaseReadiness` svarer alltid activation_decision false.
export * from "./learning-phases.ts";
// WP-EV11 (HF2 EV-11, PCF-6-10): utfalls- og evidenslageret (lukkede ordforråd, poster uten fritekst, lese- og skriveporter, tverr-rom deny-all). DORMANT bak JARVIS_EV_OUTCOME_LEDGER. Importerer aldri modulen.
export * from "./outcome-ledger.ts";
// WP-MC10 (HF3 MC-10 del a): org-bundet finansbudsjett (flagg, koder, klassifisering, budsjettform). DORMANT bak JARVIS_MC_FINANCE_ORG.
export * from "./finance-org.ts";
// WP-EV3 (HF2 EV-3): radarkontraktene (formater, typer, neste-steg-koder, fakta med lukkede nøkler, adapter-/verifikator-/sluk-/lese-porter). Eneste definisjon av radartypene og opportunity-faktorene. DORMANT bak JARVIS_EV_RADAR_PERSIST.
export * from "./evolution-radar.ts";
// WP-DX3a (HF6 DX-3): diagnoseindeksen (signaturversjon, typede trekk, hendelseskanter, id-formater). DORMANT bak JARVIS_DIAGNOSTIC_INDEX_ENABLED; ingen hashing her.
export * from "./diagnostics.ts";
// WP-EV8 del a (HF2 §15): ÉN change-freeze-regel (ukjent = frys), delt mellom utgivelsesporten (`self-modification`) og verdikretsløpets sveip (`executive`). Ren, uten avhengigheter.
export * from "./change-freeze.ts";

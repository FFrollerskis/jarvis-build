import { describe, expect, test } from "vitest";
import {
  AI_EGRESS_TOOL_ACTIONS,
  AI_PROVIDER_PARENTS,
  AI_SPEECH_PROCESSORS,
  AiEgressConfigError,
  AiVoiceEgressBlockSchema,
  DataSensitivitySchema,
  aiDataClassFor,
  aiEgressConfigProblems,
  aiEgressMode,
  aiEgressToolAction,
  aiModelLooksRemote,
  assertAiEgressConfig,
  effectiveAiOrgPolicy,
  evaluateAiEgress,
  type AiEgressCheck,
  type AiEgressDenialReason,
  type AiEgressFacts,
  type AiOrgPolicyRow,
  type AiProviderRegistryRow,
  type ProviderVerificationRow
} from "../src/index.ts";

const NOW = new Date("2026-06-01T00:00:00.000Z");
const TENANT = "tenant-a";

const registry = (over: Partial<AiProviderRegistryRow> = {}): AiProviderRegistryRow => ({
  provider_id: "acme_ai",
  service: "llm",
  registry_version: 1,
  locality: "external",
  max_data_class: "S2",
  verification_status: "VERIFIED",
  verification_expires_at: null,
  enabled: true,
  endpoint_hosts: ["api.acme.example"],
  ...over
});

const orgRow = (over: Partial<ProviderVerificationRow> = {}): ProviderVerificationRow => ({
  verification_id: "pver_" + "a".repeat(26),
  tenant_id: TENANT,
  provider: "acme_ai",
  kind: "legal",
  status: "passed",
  evidence_ref: "doc-1",
  blocks: ["ai_data_egress"],
  verified_at: "2026-01-01T00:00:00.000Z",
  expires_at: null,
  created_by: "system:seed",
  created_at: "2026-01-01T00:00:00.000Z",
  status_changed_at: "2026-01-01T00:00:00.000Z",
  ...over
});

const approved = (over: Partial<AiEgressFacts> = {}): AiEgressFacts => ({ registry: registry(), subprocessors: [], org_policy: [], verification_rows: [orgRow()], ...over });
const check = (over: Partial<AiEgressCheck> = {}): AiEgressCheck => ({ tenant_id: TENANT, provider_id: "acme_ai", service: "llm", locality: "external", sensitivity: "PRIVATE", ...over });
const reasonOf = (c: AiEgressCheck, f: AiEgressFacts, now = NOW): AiEgressDenialReason | "allowed" => {
  const d = evaluateAiEgress(c, f, now);
  return d.allowed ? "allowed" : d.reason;
};
const policy = (version: number, provider_id: string, decision: "allow" | "deny", max_data_class: "S0" | "S1" | "S2" | null = null): AiOrgPolicyRow => ({ policy_version: version, provider_id, decision, max_data_class });

describe("WP-MC6b: flagget JARVIS_MC_AI_EGRESS", () => {
  test("kun eksakt observe/enforce slår på; usatt, tom og off er av", () => {
    expect(aiEgressMode({})).toBe("off");
    expect(aiEgressMode({ JARVIS_MC_AI_EGRESS: "" })).toBe("off");
    expect(aiEgressMode({ JARVIS_MC_AI_EGRESS: "off" })).toBe("off");
    expect(aiEgressMode({ JARVIS_MC_AI_EGRESS: "observe" })).toBe("observe");
    expect(aiEgressMode({ JARVIS_MC_AI_EGRESS: "enforce" })).toBe("enforce");
    for (const ok of [{}, { JARVIS_MC_AI_EGRESS: "" }, { JARVIS_MC_AI_EGRESS: "off" }, { JARVIS_MC_AI_EGRESS: "observe" }, { JARVIS_MC_AI_EGRESS: "enforce" }]) expect(aiEgressConfigProblems(ok)).toEqual([]);
  });

  test("enhver annen verdi er en oppstartsfeil, og verdien lekker aldri", () => {
    for (const bad of ["Enforce", "ENFORCE", " enforce", "enforce ", "on", "true", "1", "deny", "secretvalue123"]) {
      expect(aiEgressConfigProblems({ JARVIS_MC_AI_EGRESS: bad })).toEqual(["ai_egress_mode_invalid"]);
      expect(aiEgressMode({ JARVIS_MC_AI_EGRESS: bad })).toBe("off");
      let message = "";
      try {
        assertAiEgressConfig({ JARVIS_MC_AI_EGRESS: bad });
      } catch (err) {
        expect(err).toBeInstanceOf(AiEgressConfigError);
        message = (err as Error).message;
      }
      // Meldingen er en fast kode (lik for alle verdier): verdien kan derfor aldri komme med.
      expect(message).toBe("ai_egress_config_invalid: ai_egress_mode_invalid");
    }
  });
});

describe("WP-MC6b: låst mapping S0-S3", () => {
  test("hver DataSensitivity har sin faste klasse; udeklarert er S2 og ukjent er S3", () => {
    expect(DataSensitivitySchema.options.map((s) => [s, aiDataClassFor(s)])).toEqual([
      ["PUBLIC_OR_LOW_SENSITIVITY", "S1"],
      ["PRIVATE", "S2"],
      ["BUSINESS_CONFIDENTIAL", "S2"],
      ["SECRET_RESTRICTED", "S3"]
    ]);
    expect(aiDataClassFor(undefined)).toBe("S2");
    expect(aiDataClassFor(null)).toBe("S2");
    expect(aiDataClassFor("public")).toBe("S3");
  });
});

describe("WP-MC6b: sky-modellnavn", () => {
  test("kun et navn som SLUTTER på -cloud/:cloud (også med @digest etter) regnes som eksternt, uansett store bokstaver; alt annet gjør det ikke", () => {
    for (const model of ["gpt-oss:120b-cloud", "glm-4.6:cloud", "X-CLOUD", "a:Cloud ", "-cloud", "gpt-oss:120b-cloud@sha256:0a1b2c", "glm-4.6:cloud@sha256:ff00 "]) expect(aiModelLooksRemote(model), model).toBe(true);
    for (const model of ["gemma3:4b", "cloud", "cloudberry", "cloud-vision", "x-cloud2", "x_cloud", "gemma3:4b@sha256:0a1b2c", "x-cloud2@sha256:0a", "cloud@sha256:0a", "", undefined, null, 42]) {
      expect(aiModelLooksRemote(model), String(model)).toBe(false);
    }
  });
});

describe("WP-MC6b: effektiv org-policy", () => {
  test("nyeste rad for leverandøren vinner over en eldre `*`, ellers nyeste `*`", () => {
    const rows = [policy(1, "*", "deny"), policy(2, "acme_ai", "deny"), policy(3, "acme_ai", "allow", "S0")];
    expect(effectiveAiOrgPolicy(rows, "acme_ai")).toEqual({ row: rows[2], specific: true });
    expect(effectiveAiOrgPolicy(rows, "other_ai")).toEqual({ row: rows[0], specific: false });
    expect(effectiveAiOrgPolicy([], "acme_ai")).toBeNull();
    // rekkefølgen i listen er likegyldig; versjonen avgjør
    expect(effectiveAiOrgPolicy([...rows].reverse(), "acme_ai")).toEqual({ row: rows[2], specific: true });
  });

  test("en NYERE `*` strammer inn en tillatelse (nekt, lavere tak), men løsner aldri", () => {
    const winner = (rows: AiOrgPolicyRow[]): AiOrgPolicyRow | undefined => effectiveAiOrgPolicy(rows, "acme_ai")?.row;
    const denyAll = [policy(1, "acme_ai", "allow", "S2"), policy(2, "*", "deny")];
    expect(winner(denyAll)).toBe(denyAll[1]);
    expect(effectiveAiOrgPolicy(denyAll, "acme_ai")?.specific).toBe(false);
    const lowerCap = [policy(1, "acme_ai", "allow", "S2"), policy(2, "*", "allow", "S1")];
    expect(winner(lowerCap)).toBe(lowerCap[1]);
    const uncapped = [policy(1, "acme_ai", "allow"), policy(2, "*", "allow", "S2")];
    expect(winner(uncapped)).toBe(uncapped[1]);
    for (const looser of [null, "S2", "S1"] as const) {
      const rows = [policy(1, "acme_ai", "allow", "S1"), policy(2, "*", "allow", looser)];
      expect(winner(rows), String(looser)).toBe(rows[0]);
    }
    for (const wildcard of [policy(2, "*", "allow"), policy(2, "*", "allow", "S0"), policy(2, "*", "deny")]) {
      const rows = [policy(1, "acme_ai", "deny"), wildcard];
      expect(winner(rows), JSON.stringify(wildcard)).toBe(rows[0]);
    }
    // en nyere tillatelse for akkurat leverandøren åpner igjen
    const reopened = [policy(1, "*", "deny"), policy(2, "acme_ai", "allow")];
    expect(winner(reopened)).toBe(reopened[1]);
  });

  test("en innstramming for hovedleverandøren gjelder også underproduktene hos samme leverandør; en nyere egen rad går foran, og en tillatelse for hovedleverandøren åpner aldri", () => {
    expect(AI_PROVIDER_PARENTS).toEqual({ openai_images: "openai", google_veo: "gemini", gemma_hosted: "gemini" });
    for (const [child, parent] of Object.entries(AI_PROVIDER_PARENTS)) expect(effectiveAiOrgPolicy([policy(1, parent, "deny")], child)?.row.decision, child).toBe("deny");
    const winner = (rows: AiOrgPolicyRow[]): AiOrgPolicyRow | undefined => effectiveAiOrgPolicy(rows, "openai_images")?.row;
    const olderAllow = [policy(1, "openai_images", "allow"), policy(2, "openai", "deny")];
    expect(winner(olderAllow)).toBe(olderAllow[1]);
    const newerOwn = [policy(1, "openai", "deny"), policy(2, "openai_images", "allow")];
    expect(winner(newerOwn)).toBe(newerOwn[1]);
    const lowerCap = [policy(1, "*", "allow", "S2"), policy(2, "openai", "allow", "S1")];
    expect(winner(lowerCap)).toBe(lowerCap[1]);
    for (const [index, rows] of [
      [policy(1, "*", "deny"), policy(2, "openai", "allow")],
      [policy(1, "openai_images", "deny"), policy(2, "openai", "allow", "S2")],
      [policy(1, "openai_images", "allow", "S0"), policy(2, "openai", "allow", "S1")]
    ].entries()) expect(winner(rows), String(index)).toBe(rows[0]);
    expect(effectiveAiOrgPolicy([policy(1, "openai", "deny")], "anthropic")).toBeNull();
    expect(effectiveAiOrgPolicy([policy(1, "openai_images", "deny")], "openai")).toBeNull();
    const facts = approved({ registry: registry({ provider_id: "openai_images", service: "image" }), verification_rows: [orgRow({ provider: "openai_images" })], org_policy: [policy(1, "openai", "deny")] });
    expect(reasonOf(check({ provider_id: "openai_images", service: "image" }), facts)).toBe("org_policy_deny");
    expect(reasonOf(check({ provider_id: "openai_images", service: "image" }), { ...facts, org_policy: [] })).toBe("allowed");
  });

  test("avgjørelsen følger regelen: «nekt alle» etter en tillatelse stenger også den leverandøren; lokale rører `*` aldri", () => {
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "acme_ai", "allow"), policy(2, "*", "deny")] }))).toBe("org_policy_deny");
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "*", "deny"), policy(2, "acme_ai", "allow")] }))).toBe("allowed");
    expect(reasonOf(check({ provider_id: "local_llm", locality: "local" }), approved({ registry: null, org_policy: [policy(1, "local_llm", "allow"), policy(2, "*", "deny")] }))).toBe("allowed");
  });
});

describe("WP-MC6b: avgjørelsen", () => {
  test("alt godkjent: S2 til ekstern leverandør er tillatt", () => {
    expect(evaluateAiEgress(check(), approved(), NOW)).toEqual({ allowed: true, data_class: "S2" });
    expect(reasonOf(check({ sensitivity: "BUSINESS_CONFIDENTIAL" }), approved())).toBe("allowed");
    expect(reasonOf(check({ sensitivity: undefined }), approved())).toBe("allowed");
  });

  test("S3 går aldri ut, uansett godkjenninger (heller ikke med et S3-tak i registeret)", () => {
    expect(reasonOf(check({ sensitivity: "SECRET_RESTRICTED" }), approved())).toBe("restricted_never_external");
    expect(reasonOf(check({ sensitivity: "SECRET_RESTRICTED" }), approved({ registry: registry({ max_data_class: "S3" }) }))).toBe("restricted_never_external");
  });

  test("uregistrert, feil tjeneste/leverandør i raden, lokalitetsavvik og deaktivert", () => {
    expect(reasonOf(check(), approved({ registry: null }))).toBe("provider_not_registered");
    expect(reasonOf(check(), approved({ registry: registry({ service: "tts" }) }))).toBe("provider_not_registered");
    expect(reasonOf(check(), approved({ registry: registry({ provider_id: "other_ai" }) }))).toBe("provider_not_registered");
    expect(reasonOf(check(), approved({ registry: registry({ locality: "local" }) }))).toBe("locality_mismatch");
    expect(reasonOf(check(), approved({ registry: registry({ enabled: false }) }))).toBe("provider_disabled");
  });

  test("en overstyrt vert må stå i registeret (store bokstaver normaliseres)", () => {
    expect(reasonOf(check({ endpoint_host: "api.acme.example" }), approved())).toBe("allowed");
    expect(reasonOf(check({ endpoint_host: "API.ACME.EXAMPLE" }), approved())).toBe("allowed");
    expect(reasonOf(check({ endpoint_host: "proxy.other.example" }), approved())).toBe("endpoint_not_registered");
    expect(reasonOf(check({ endpoint_host: "api.acme.example" }), approved({ registry: registry({ endpoint_hosts: [] }) }))).toBe("endpoint_not_registered");
  });

  test("org-nekt stopper (også S0), og en nyere tillatende rad åpner igjen", () => {
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "acme_ai", "deny")] }))).toBe("org_policy_deny");
    expect(reasonOf(check({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }), approved({ org_policy: [policy(1, "*", "deny")] }))).toBe("org_policy_deny");
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "acme_ai", "deny"), policy(2, "acme_ai", "allow")] }))).toBe("allowed");
  });

  test("dataklasse over leverandørens tak eller org-taket nekter", () => {
    expect(reasonOf(check(), approved({ registry: registry({ max_data_class: "S1" }) }))).toBe("data_class_above_provider");
    expect(reasonOf(check({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }), approved({ registry: registry({ max_data_class: "S0" }) }))).toBe("data_class_above_provider");
    expect(reasonOf(check({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }), approved({ registry: registry({ max_data_class: "S1" }) }))).toBe("allowed");
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "*", "allow", "S1")] }))).toBe("data_class_above_org_policy");
    expect(reasonOf(check(), approved({ org_policy: [policy(1, "acme_ai", "allow", "S2")] }))).toBe("allowed");
  });

  test("S2 krever VERIFIED og ikke utløpt registerrad", () => {
    for (const status of ["NOT_VERIFIED", "EXPIRED", "REVOKED"] as const) expect(reasonOf(check(), approved({ registry: registry({ verification_status: status }) }))).toBe("provider_terms_not_approved");
    expect(reasonOf(check(), approved({ registry: registry({ verification_expires_at: "2026-05-31T23:59:59.000Z" }) }))).toBe("provider_terms_not_approved");
    expect(reasonOf(check(), approved({ registry: registry({ verification_expires_at: "2026-06-01T00:00:00.000Z" }) }))).toBe("provider_terms_not_approved");
    expect(reasonOf(check(), approved({ registry: registry({ verification_expires_at: "ikke-en-dato" }) }))).toBe("provider_terms_not_approved");
    expect(reasonOf(check(), approved({ registry: registry({ verification_expires_at: "2026-07-01T00:00:00.000Z" }) }))).toBe("allowed");
  });

  test("S1 (lavsensitivt) krever godkjent leverandør i registeret, men ikke organisasjonens verifisering eller underdatabehandlere", () => {
    const low = { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" as const };
    expect(reasonOf(check(low), approved({ registry: registry({ verification_status: "NOT_VERIFIED" }) }))).toBe("provider_terms_not_approved");
    expect(reasonOf(check(low), approved({ registry: registry({ verification_expires_at: "2026-05-31T23:59:59.000Z" }) }))).toBe("provider_terms_not_approved");
    const sub = { subprocessor_id: "sub_one", provider_id: "acme_ai", verification_status: "NOT_VERIFIED" as const, verification_expires_at: null };
    expect(reasonOf(check(low), approved({ verification_rows: [], subprocessors: [sub] }))).toBe("allowed");
  });

  test("underdatabehandlere for leverandøren må være godkjent; andres teller ikke", () => {
    const sub = (provider_id: string | null, verification_status: "VERIFIED" | "NOT_VERIFIED", verification_expires_at: string | null = null) => ({ subprocessor_id: "sub_one", provider_id, verification_status, verification_expires_at });
    expect(reasonOf(check(), approved({ subprocessors: [sub("acme_ai", "NOT_VERIFIED")] }))).toBe("subprocessor_not_approved");
    expect(reasonOf(check(), approved({ subprocessors: [sub("acme_ai", "VERIFIED", "2026-01-01T00:00:00.000Z")] }))).toBe("subprocessor_not_approved");
    expect(reasonOf(check(), approved({ subprocessors: [sub("acme_ai", "VERIFIED")] }))).toBe("allowed");
    expect(reasonOf(check(), approved({ subprocessors: [sub("other_ai", "NOT_VERIFIED"), sub(null, "NOT_VERIFIED")] }))).toBe("allowed");
  });

  test("organisasjonens provider-verifisering (ai_data_egress) kreves for S2", () => {
    expect(reasonOf(check(), approved({ verification_rows: [] }))).toBe("org_verification_missing");
    expect(reasonOf(check(), approved({ verification_rows: [orgRow({ tenant_id: "tenant-b" })] }))).toBe("org_verification_missing");
    expect(reasonOf(check(), approved({ verification_rows: [orgRow({ status: "not_started", evidence_ref: null, verified_at: null })] }))).toBe("org_verification_not_started");
    expect(reasonOf(check(), approved({ verification_rows: [orgRow({ status: "pending", verified_at: null })] }))).toBe("org_verification_pending");
    expect(reasonOf(check(), approved({ verification_rows: [orgRow({ status: "failed", verified_at: null })] }))).toBe("org_verification_failed");
    expect(reasonOf(check(), approved({ verification_rows: [orgRow({ expires_at: "2026-01-02T00:00:00.000Z" })] }))).toBe("org_verification_expired");
  });

  test("lokal leverandør: tillatt uten register; kun en eksplisitt rad eller deaktivert registerrad nekter", () => {
    const local = check({ provider_id: "local_llm", locality: "local", sensitivity: "SECRET_RESTRICTED" });
    const none: AiEgressFacts = { registry: null, subprocessors: [], org_policy: [], verification_rows: [] };
    expect(reasonOf(local, none)).toBe("allowed");
    expect(reasonOf(local, { ...none, org_policy: [policy(1, "*", "deny")] })).toBe("allowed");
    expect(reasonOf(local, { ...none, org_policy: [policy(1, "local_llm", "deny")] })).toBe("org_policy_deny");
    expect(reasonOf(local, { ...none, registry: registry({ provider_id: "local_llm", locality: "local", enabled: false }) })).toBe("provider_disabled");
    // Registeret kan gjøre en leverandør ekstern (strengeste vinner), aldri lokal.
    expect(reasonOf(local, { ...none, registry: registry({ provider_id: "local_llm", locality: "external" }) })).toBe("restricted_never_external");
  });

  test("ugyldig klokke nekter", () => {
    expect(reasonOf(check(), approved(), new Date("x"))).toBe("egress_unavailable");
  });
});

describe("WP-MC6b: kallsteder utenfor gatewayen og taleblokken", () => {
  test("medieverktøyene er kartlagt; lesehandlinger er ikke", () => {
    expect(AI_EGRESS_TOOL_ACTIONS.map((a) => `${a.tool_id}.${a.action}`)).toEqual([
      "openai_images.generate_image", "runway.generate_video", "kling.generate_video", "google_veo.generate_video", "higgsfield.generate_video"
    ]);
    expect(aiEgressToolAction("runway", "generate_video")).toEqual({ provider_id: "runway", service: "video" });
    expect(aiEgressToolAction("runway", "get_task_status")).toBeNull();
    expect(aiEgressToolAction("openai_images", "list_models")).toBeNull();
  });

  test("taleblokken er streng", () => {
    expect(AiVoiceEgressBlockSchema.safeParse({ mode: "enforce", allowed: ["openai:stt", "openai:tts"] }).success).toBe(true);
    expect(AiVoiceEgressBlockSchema.safeParse({ mode: "off", allowed: [] }).success).toBe(false);
    expect(AiVoiceEgressBlockSchema.safeParse({ mode: "enforce", allowed: ["openai:llm"] }).success).toBe(false);
    expect(AiVoiceEgressBlockSchema.safeParse({ mode: "enforce", allowed: [], extra: 1 }).success).toBe(false);
    expect(Object.keys(AI_SPEECH_PROCESSORS)).toContain("openai-audio-speech");
  });
});

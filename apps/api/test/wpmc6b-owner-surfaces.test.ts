import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { listAiProviderRegistry, listOrgModelPolicies, listSubprocessors } from "@jarvis/core";
import { DEFAULT_PROFILES } from "@jarvis/model-gateway";
import { ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { AI_EGRESS_COMMANDS, AiEgressCliUsageError, parseAiEgressCliArgs, runAiEgressCli } from "../src/ai-egress-cli.ts";
import { handleAiEgressRoute, type AiEgressRouteHelpers } from "../src/ai-egress-route.ts";
import { AiEgressStartupError, startAiEgress } from "../src/ai-egress-wiring.ts";
import { parseLocalModelEndpointGuard } from "../src/local-model-endpoints.ts";
import { stepUpDenial } from "../src/step-up.ts";

/**
 * WP-MC6b: eierens to flater (CLI og rute) og oppstartskoblingen, mot ekte Postgres der det trengs. Ruten kjøres med RUNTIME-poolen (`db.app`), slik at databasens egne grenser gjelder. Flyttesten med ekte prosesser står i `wpmc6b-boot-flow.test.ts`.
 */
const OWNER = "owner-1";
const PLATFORM = "tenant-platform";
const ORG = "tenant-org";

let kit: ConnectionsKit;

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6b-surfaces", [PLATFORM, ORG]);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

async function cli(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAiEgressCli(argv, { owner: { owner_person_id: OWNER, tenant_id: PLATFORM }, pool: kit.db.admin, env, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const snapshot = async (): Promise<string> =>
  JSON.stringify([
    (await listAiProviderRegistry(kit.db.admin)).map((r) => [r.provider_id, r.service, r.registry_version]),
    (await listSubprocessors(kit.db.admin)).map((s) => [s.subprocessor_id, s.version]),
    (await listOrgModelPolicies(kit.db.admin, ORG)).length
  ]);

const auditTypes = async (tenant: string): Promise<string[]> =>
  (await kit.db.admin.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND tool_id = 'ai_egress' ORDER BY audit_id", [tenant])).rows.map((r: { type: string }) => r.type);

describe("CLI: argumenter", () => {
  it("ukjent kommando/flagg, manglende og dupliserte verdier avvises uten å gjengi det som ble skrevet inn", () => {
    const pasted = "innlimt-hemmelig-tekst";
    for (const argv of [[], ["wipe"], ["status", "--x", pasted], ["status", pasted], ["policy-list"], ["policy-list", "--tenant"], ["status", "--tenant", "a", "--tenant", "b"], ["status", "--tenant", " "]]) {
      expect(() => parseAiEgressCliArgs(argv), JSON.stringify(argv)).toThrow(AiEgressCliUsageError);
    }
    for (const argv of [["status", "--x", pasted], ["policy-list", "--nope", pasted]]) {
      try {
        parseAiEgressCliArgs(argv);
      } catch (err) {
        expect((err as Error).message).not.toContain(pasted);
      }
    }
    expect(AI_EGRESS_COMMANDS).toEqual(["status", "policy-list", "policy-set", "registry-set", "subprocessor-set"]);
  });

  it("verdiregler: tak kun på allow, VERIFIED krever evidens og ansvarlig, evidens kun med VERIFIED, lukkede lister", () => {
    const base = ["policy-set", "--tenant", ORG, "--provider", "anthropic", "--reason", "owner_decision", "--decision"];
    expect(() => parseAiEgressCliArgs([...base, "deny", "--max-class", "S1"])).toThrow("--max-class");
    expect(() => parseAiEgressCliArgs([...base, "allow", "--max-class", "S3"])).toThrow("--max-class");
    expect(() => parseAiEgressCliArgs([...base, "maybe"])).toThrow("--decision");
    expect(() => parseAiEgressCliArgs(["policy-set", "--tenant", ORG, "--provider", "anthropic", "--decision", "deny", "--reason", "because"])).toThrow("--reason");
    const reg = ["registry-set", "--provider", "anthropic", "--service", "llm", "--reason", "owner_decision"];
    expect(() => parseAiEgressCliArgs([...reg, "--verification", "VERIFIED"])).toThrow("--evidence");
    expect(() => parseAiEgressCliArgs([...reg, "--verification", "VERIFIED", "--evidence", "doc-1"])).toThrow("--owner");
    expect(() => parseAiEgressCliArgs([...reg, "--evidence", "doc-1"])).toThrow("kun --verification VERIFIED");
    expect(() => parseAiEgressCliArgs([...reg, "--expires", "snart"])).toThrow("--expires");
    expect(() => parseAiEgressCliArgs([...reg, "--enabled", "ja"])).toThrow("--enabled");
    expect(() => parseAiEgressCliArgs(["registry-set", "--provider", "*", "--service", "llm", "--reason", "x_y"])).toThrow("--provider");
    expect(parseAiEgressCliArgs(["policy-set", "--tenant", ORG, "--provider", "*", "--decision", "deny", "--reason", "incident"]).flags["provider"]).toBe("*");
  });
});

describe("CLI mot databasen", () => {
  it("status uten tenant skriver ingenting og viser modus og registeret; med tenant vises hva porten avgjør nå", async () => {
    const before = await snapshot();
    const plain = await cli(["status"], { JARVIS_MC_AI_EGRESS: "observe" });
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("JARVIS_MC_AI_EGRESS: observe");
    expect(plain.out).toContain("anthropic/llm");
    expect(plain.out).toContain("NOT_VERIFIED");
    const bad = await cli(["status"], { JARVIS_MC_AI_EGRESS: "ENFORCE" });
    expect(bad.out).toContain("UGYLDIG");
    const tenant = await cli(["status", "--tenant", ORG]);
    expect(tenant.out).toContain("anthropic/llm: S1: nektet (provider_terms_not_approved); S2: nektet (provider_terms_not_approved)");
    expect(tenant.out).toContain("openai/stt: S1: tillatt; S2: nektet (org_verification_missing)");
    expect(await snapshot()).toBe(before);
    expect(await auditTypes(ORG)).toEqual([]);
  });

  it("policy-set: dry-run skriver ingenting; feil bekreftelse gir 2; riktig bekreftelse skriver én rad og revisjon", async () => {
    const before = await snapshot();
    const args = ["policy-set", "--tenant", ORG, "--provider", "openai", "--decision", "allow", "--max-class", "S1", "--reason", "owner_decision"];
    const dry = await cli(args);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain(`--confirm ${ORG}`);
    expect((await cli([...args, "--confirm", "tenant-annen"])).code).toBe(2);
    expect(await snapshot()).toBe(before);
    expect(await auditTypes(ORG)).toEqual([]);
    const done = await cli([...args, "--confirm", ORG]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("Skrevet: policyversjon 1");
    expect(await auditTypes(ORG)).toEqual(["ai_egress.policy_changed"]);
    const list = await cli(["policy-list", "--tenant", ORG]);
    expect(list.out).toContain("v1 openai: allow tak S1 (owner_decision, owner_cli");
    expect((await cli(["status", "--tenant", ORG])).out).toContain("openai/stt: S1: tillatt; S2: nektet (data_class_above_org_policy)");
  });

  it("policy-set med en leverandør som ikke finnes i registeret (skrivefeil) avvises med tydelig kode, også som dry-run, og skriver ingenting", async () => {
    const before = await snapshot();
    const audits = await auditTypes(ORG);
    const args = ["policy-set", "--tenant", ORG, "--provider", "antropic", "--decision", "deny", "--reason", "incident"];
    for (const argv of [args, [...args, "--confirm", ORG]]) {
      const result = await cli(argv);
      expect(result.code, argv.join(" ")).toBe(3);
      expect(result.err).toContain("unknown_provider");
      expect(result.err).toContain("finnes ikke i registeret");
      expect(result.out).toBe("");
    }
    expect(await snapshot()).toBe(before);
    expect(await auditTypes(ORG)).toEqual(audits);
  });

  it("registry-set: VERIFIED skriver ny versjon og revisjon i eierens tenant; noe som ligner en hemmelighet avvises uten spor", async () => {
    const before = await snapshot();
    const secretLike = ["sk", "ant", "x".repeat(40)].join("-");
    const rejected = await cli(["registry-set", "--provider", "anthropic", "--service", "llm", "--verification", "VERIFIED", "--evidence", secretLike, "--owner", "platform_operator", "--reason", "owner_decision", "--confirm", "anthropic/llm"]);
    expect(rejected.code).toBe(3);
    expect(rejected.err).toContain("evidence_ref_invalid");
    expect(rejected.err + rejected.out).not.toContain(secretLike);
    expect(await snapshot()).toBe(before);
    const unknown = await cli(["registry-set", "--provider", "newvendor", "--service", "llm", "--reason", "owner_decision", "--confirm", "newvendor/llm"]);
    expect(unknown.code).toBe(3);
    expect(unknown.err).toContain("unknown_entry");
    const done = await cli(["registry-set", "--provider", "anthropic", "--service", "llm", "--verification", "VERIFIED", "--evidence", "doc-anthropic-1", "--owner", "platform_operator", "--max-class", "S2", "--enabled", "true",
      "--dpa", "APPROVED", "--transfer", "SCC", "--training", "NONE", "--retention", "DAYS_30", "--zero-retention", "AVAILABLE", "--regions", "us,eu", "--legal-entity", "Vendor Inc.", "--reason", "owner_decision", "--confirm", "anthropic/llm"]);
    expect(done.code).toBe(0);
    const row = (await listAiProviderRegistry(kit.db.admin)).find((r) => r.provider_id === "anthropic" && r.service === "llm")!;
    expect(row).toMatchObject({ registry_version: 2, verification_status: "VERIFIED", dpa_status: "APPROVED", transfer_basis: "SCC", training_use: "NONE", retention_terms: "DAYS_30", zero_retention: "AVAILABLE", regions: ["us", "eu"], legal_entity: "Vendor Inc.", evidence_ref: "doc-anthropic-1", changed_by: `person:${OWNER}` });
    expect(await auditTypes(PLATFORM)).toContain("ai_egress.registry_changed");
    // en databaseregel (dpa utenfor listen) gir en ryddig avvisning
    const constraint = await cli(["registry-set", "--provider", "anthropic", "--service", "llm", "--dpa", "MAYBE", "--reason", "owner_decision"]);
    expect(constraint.code).toBe(3);
    expect(constraint.err).toContain("constraint_violation");
    // tomme lister nullstiller vertene
    expect((await cli(["registry-set", "--provider", "kimi", "--service", "llm", "--endpoint-hosts", "", "--reason", "owner_decision", "--confirm", "kimi/llm"])).code).toBe(0);
    expect((await listAiProviderRegistry(kit.db.admin)).find((r) => r.provider_id === "kimi")!.endpoint_hosts).toEqual([]);
  });

  it("subprocessor-set: en ny krever navn og rolle; VERIFIED registreres", async () => {
    const missing = await cli(["subprocessor-set", "--subprocessor", "edge_x", "--reason", "owner_decision", "--confirm", "edge_x"]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("new_subprocessor_needs_name_and_role");
    const added = await cli(["subprocessor-set", "--subprocessor", "edge_x", "--name", "Edge X", "--role", "edge_network", "--provider", "anthropic", "--location", "eu", "--transfer-review", "REVIEWED",
      "--verification", "VERIFIED", "--evidence", "doc-edge-1", "--owner", "platform_operator", "--reason", "owner_decision", "--confirm", "edge_x"]);
    expect(added.code).toBe(0);
    expect((await listSubprocessors(kit.db.admin)).find((s) => s.subprocessor_id === "edge_x")).toMatchObject({ version: 1, provider_id: "anthropic", verification_status: "VERIFIED" });
  });

  it("subprocessor-set med en leverandør som ikke finnes i registeret (skrivefeil) avvises med tydelig kode, også som dry-run, og skriver ingenting", async () => {
    for (const confirm of [[], ["--confirm", "edge_typo"]]) {
      const res = await cli(["subprocessor-set", "--subprocessor", "edge_typo", "--name", "Edge", "--role", "edge_network", "--provider", "antropic", "--reason", "owner_decision", ...confirm]);
      expect(res.code).toBe(3);
      expect(res.err).toContain("unknown_provider");
      expect(res.err).toContain("finnes ikke i registeret");
    }
    expect((await listSubprocessors(kit.db.admin)).find((s) => s.subprocessor_id === "edge_typo")).toBeUndefined();
  });

  it("registry-set uten --verification nullstiller godkjenningen når et vilkår endres; dry-run og status viser alle vilkårsfeltene", async () => {
    const reg = (extra: string[], confirm = false) => cli(["registry-set", "--provider", "deepgram", "--service", "stt", "--reason", "terms_changed", ...extra, ...(confirm ? ["--confirm", "deepgram/stt"] : [])]);
    const verify = () => reg(["--verification", "VERIFIED", "--evidence", "doc-dg-1", "--owner", "platform_operator", "--endpoint-hosts", "api.vendor.example", "--regions", "eu", "--dpa", "APPROVED", "--training", "NONE"], true);
    expect((await verify()).code).toBe(0);
    const before = await snapshot();
    const dry = await reg(["--training", "ALLOWED"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain("deepgram/stt v");
    expect(dry.out).toContain("NOT_VERIFIED");
    expect(dry.out).toContain("MERK: vilkårene endres uten ny verifisering");
    for (const term of ["selskap -", "regioner eu", "DPA APPROVED", "overføring NOT_VERIFIED", "trening ALLOWED", "oppbevaring NOT_VERIFIED", "zero-retention UNKNOWN", "evidens -", "ansvarlig -", "verter api.vendor.example"]) expect(dry.out, term).toContain(term);
    expect(await snapshot()).toBe(before);
    const done = await reg(["--endpoint-hosts", "other.example"], true);
    expect(done.out).toContain("MERK");
    expect((await listAiProviderRegistry(kit.db.admin)).find((r) => r.provider_id === "deepgram")).toMatchObject({ verification_status: "NOT_VERIFIED", evidence_ref: null, endpoint_hosts: ["other.example"] });
    // uten vilkårsendring beholdes godkjenningen, og det sies ingenting om nullstilling
    expect((await verify()).code).toBe(0);
    const same = await reg(["--regions", "eu", "--enabled", "true"], true);
    expect(same.code).toBe(0);
    expect(same.out).not.toContain("MERK");
    expect((await listAiProviderRegistry(kit.db.admin)).find((r) => r.provider_id === "deepgram")).toMatchObject({ verification_status: "VERIFIED", evidence_ref: "doc-dg-1" });
    const status = await cli(["status"]);
    for (const term of ["regioner eu", "DPA APPROVED", "trening NONE", "evidens doc-dg-1", "ansvarlig platform_operator"]) expect(status.out, term).toContain(term);
    expect(status.out).toContain("sted ");
    expect(status.out).toContain("overføringsvurdering ");
  });

  it("en databasefeil gir kode 3 og ingen rå verdier (ukjent tenant)", async () => {
    const result = await cli(["policy-set", "--tenant", "tenant-finnes-ikke", "--provider", "openai", "--decision", "deny", "--reason", "incident", "--confirm", "tenant-finnes-ikke"]);
    expect(result.code).toBe(3);
    expect(result.err).toContain("ingenting er endret");
  });
});

const identity = (over: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: OWNER, tenant_id: ORG, memory_space_id: "business", session_id: "sess-route", device_id: "dev-1", channel: "web", auth_strength: "signed", ...over
});

interface RouteOutcome { status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined; owner: Array<{ tool_id: string; action: string }> }

async function route(body: Record<string, unknown> | null, who: IdentityContext = identity(), owner = true): Promise<RouteOutcome> {
  const out: RouteOutcome = { status: 0, body: {}, headers: undefined, owner: [] };
  const helpers: AiEgressRouteHelpers = {
    authed: async () => (body === null ? null : { identity: who, body }),
    requireOwner: async (_identity, subject) => {
      out.owner.push(subject);
      if (!owner) {
        out.status = 403;
        out.body = { error: "owner_required" };
      }
      return owner;
    },
    stepUp: (i, action) => stepUpDenial(i, action),
    json: (status, payload, headers) => {
      out.status = status;
      out.body = payload as Record<string, unknown>;
      out.headers = headers;
    },
    requestId: () => "req-1"
  };
  await handleAiEgressRoute({ pool: kit.db.app as pg.Pool, mode: "enforce" }, helpers);
  return out;
}

describe("eierruten (runtime-rollen)", () => {
  it("avslag fra grant/kropp gjør ingenting; ikke-eier får 403 uten noe mer; step-up kreves for BEGGE handlinger (tale og Telegram nektes)", async () => {
    expect((await route(null)).status).toBe(0);
    const stranger = await route({ action: "deny", provider: "openai" }, identity({ person_id: "person-x" }), false);
    expect(stranger.status).toBe(403);
    expect(stranger.body).toEqual({ error: "owner_required" });
    for (const who of [identity({ channel: "voice" }), identity({ auth_strength: "active" }), identity({ channel: "telegram" })]) {
      for (const action of ["status", "deny"]) {
        const refused = await route({ action, provider: "openai" }, who);
        expect(refused.status, `${who.channel}/${who.auth_strength}/${action}`).toBe(403);
        expect(refused.body["error"]).toBe("step_up_required");
        expect(refused.headers).toEqual({ "cache-control": "no-store" });
      }
    }
    expect(stranger.owner).toEqual([{ tool_id: "ai_egress", action: "deny" }]);
  });

  it("ugyldig handling og ugyldig leverandør gir 400; status tar ingen leverandør", async () => {
    expect((await route({ action: "allow", provider: "openai" })).body).toMatchObject({ reason: "action_not_allowed" });
    expect((await route({})).status).toBe(400);
    for (const provider of [undefined, "", "OpenAI", "a", "x".repeat(60), 7]) expect((await route({ action: "deny", provider })).body, String(provider)).toMatchObject({ reason: "provider" });
    expect((await route({ action: "status", provider: "openai" })).body).toMatchObject({ reason: "provider_not_allowed" });
  });

  it("deny av en leverandør som ikke finnes i registeret (skrivefeil) gir 400 og skriver ingenting", async () => {
    const before = (await listOrgModelPolicies(kit.db.admin, ORG)).length;
    const result = await route({ action: "deny", provider: "antropic" });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: "malformed_request", reason: "provider_unknown" });
    expect(result.headers).toEqual({ "cache-control": "no-store" });
    expect(await listOrgModelPolicies(kit.db.admin, ORG)).toHaveLength(before);
  });

  it("deny skriver en nekt-rad (kilde eierrute, sesjon), status viser den, og ingen rute kan åpne", async () => {
    const before = (await listOrgModelPolicies(kit.db.admin, ORG)).length;
    const denied = await route({ action: "deny", provider: "*" });
    expect(denied.status).toBe(200);
    expect(denied.body["data"]).toMatchObject({ provider_id: "*", decision: "deny" });
    const rows = await listOrgModelPolicies(kit.db.admin, ORG);
    expect(rows).toHaveLength(before + 1);
    expect(rows[0]).toMatchObject({ provider_id: "*", decision: "deny", source: "owner_route", changed_by: `person:${OWNER}`, session_id: "sess-route" });
    const status = await route({ action: "status" });
    expect(status.status).toBe(200);
    const providers = (status.body["data"] as { providers: Array<Record<string, unknown>> }).providers;
    // «nekt alle» er nyere enn eierens tidligere tillatelse for openai, og stenger derfor også den
    expect(providers.find((r) => r["provider_id"] === "openai" && r["service"] === "stt")).toMatchObject({ s1: "org_policy_deny", s2: "org_policy_deny", policy: { decision: "deny", wildcard: true } });
    expect(providers.find((r) => r["provider_id"] === "kimi")).toMatchObject({ s1: "org_policy_deny", s2: "org_policy_deny", policy: { decision: "deny", wildcard: true } });
    // organisasjonens egne rader: en annen tenant ser dem aldri
    expect((await route({ action: "status" }, identity({ tenant_id: PLATFORM }))).body).toBeDefined();
    const platform = (await route({ action: "status" }, identity({ tenant_id: PLATFORM }))).body["data"] as { providers: Array<Record<string, unknown>> };
    expect(platform.providers.find((r) => r["provider_id"] === "kimi")).toMatchObject({ policy: null });
  });
});

describe("oppstartskoblingen", () => {
  const spy = (): { pool: pg.Pool; queries: string[] } => {
    const queries: string[] = [];
    return { queries, pool: { query: async (text: string) => (queries.push(text), { rows: [] }) } as unknown as pg.Pool };
  };

  it("AV (usatt, tom, off): tomme opsjoner, ingen port og ingen databasespørring", async () => {
    for (const env of [{}, { JARVIS_MC_AI_EGRESS: "" }, { JARVIS_MC_AI_EGRESS: "off" }]) {
      const { pool, queries } = spy();
      const logs: unknown[] = [];
      const runtime = await startAiEgress({ pool, processKind: "api", env, log: (l) => logs.push(l) });
      expect(runtime.mode).toBe("off");
      expect(runtime.options).toEqual({});
      expect(runtime.port).toBeUndefined();
      expect(queries).toEqual([]);
      expect(logs).toEqual([]);
    }
  });

  it("ukjent verdi stopper (kun koden); manglende migrasjon stopper", async () => {
    await expect(startAiEgress({ pool: spy().pool, processKind: "api", env: { JARVIS_MC_AI_EGRESS: "On-4711" } })).rejects.toBeInstanceOf(AiEgressStartupError);
    await expect(startAiEgress({ pool: spy().pool, processKind: "api", env: { JARVIS_MC_AI_EGRESS: "true" } })).rejects.not.toThrow("true");
    const broken = { query: async () => { throw Object.assign(new Error("relation \"model_provider_registry\" does not exist"), { code: "42P01" }); } } as unknown as pg.Pool;
    await expect(startAiEgress({ pool: broken, processKind: "worker", env: { JARVIS_MC_AI_EGRESS: "enforce" } })).rejects.toThrow("model_provider_registry");
  });

  it("enforce/observe: porten og opsjonen er samme objekt; runtime-rollen klarer skjemakontrollen", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const logs: Array<Record<string, unknown>> = [];
      const runtime = await startAiEgress({ pool: kit.db.app as pg.Pool, processKind: "api", env: { JARVIS_MC_AI_EGRESS: mode }, log: (l) => logs.push(l) });
      expect(runtime.mode).toBe(mode);
      expect(runtime.port?.mode).toBe(mode);
      expect(runtime.options.aiEgress).toBe(runtime.port);
      expect(logs.at(-1)).toEqual({ msg: "mc_ai_egress_enabled", mode, process: "api" });
    }
  });

  it("en minne-embedding med sky-modellnavn: enforce nekter å starte, observe sier fra, AV og lokale navn er uendret", async () => {
    const env = (mode: string, model: string) => ({ JARVIS_MC_AI_EGRESS: mode, JARVIS_EMBEDDING_PROVIDER: "ollama", JARVIS_EMBEDDING_URL: "http://127.0.0.1:11434", JARVIS_EMBEDDING_MODEL: model });
    const start = (mode: string, model: string, logs: Array<Record<string, unknown>> = []) =>
      startAiEgress({ pool: kit.db.app as pg.Pool, processKind: "api", env: env(mode, model), lookup: async () => [{ address: "127.0.0.1" }], log: (l) => logs.push(l) });
    await expect(start("enforce", "bge-m3:cloud")).rejects.toThrow("ai_egress_embedding_model_remote");
    await expect(start("enforce", "bge-m3")).resolves.toMatchObject({ mode: "enforce" });
    await expect(start("off", "bge-m3:cloud")).resolves.toMatchObject({ mode: "off" });
    const logs: Array<Record<string, unknown>> = [];
    await start("observe", "nomic-embed-text-cloud", logs);
    expect(logs).toContainEqual({ msg: "ai_egress_observe_would_stop_startup", code: "embedding_model_remote" });
  });

  it("enforce slår på den lokale URL-vakten uansett flagg; observe og AV lar flagget bestemme", () => {
    expect(parseLocalModelEndpointGuard({ JARVIS_MC_AI_EGRESS: "enforce" })).toEqual({ enabled: true, allowTailscale: false });
    expect(parseLocalModelEndpointGuard({ JARVIS_MC_AI_EGRESS: "enforce", JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE: "on" })).toEqual({ enabled: true, allowTailscale: true });
    for (const env of [{}, { JARVIS_MC_AI_EGRESS: "observe" }, { JARVIS_MC_AI_EGRESS: "off" }]) expect(parseLocalModelEndpointGuard(env).enabled, JSON.stringify(env)).toBe(false);
    expect(parseLocalModelEndpointGuard({ JARVIS_MC_AI_EGRESS: "observe", JARVIS_LOCAL_MODEL_URL_GUARD: "on" }).enabled).toBe(true);
    // en ugyldig verdi på vakten stopper fortsatt, også med enforce
    expect(() => parseLocalModelEndpointGuard({ JARVIS_MC_AI_EGRESS: "enforce", JARVIS_LOCAL_MODEL_URL_GUARD: "ON" })).toThrow();
  });

  it("observe uten vakten logger hva enforce ville gjort med en offentlig «lokal» URL, uten å endre profilene eller gjengi adressen", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const host = ["public", "example", "test"].join(".");
    await startAiEgress({
      pool: kit.db.app as pg.Pool, processKind: "api", env: { JARVIS_MC_AI_EGRESS: "observe", LOCAL_LLM_BASE_URL: `http://${host}/v1` },
      lookup: async () => [{ address: "203.0.113.10" }], log: (l) => logs.push(l)
    });
    expect(logs).toContainEqual(expect.objectContaining({ msg: "ai_egress_observe_local_model_endpoint_demoted", identity: "local_llm" }));
    expect(DEFAULT_PROFILES.filter((p) => p.provider === "local_llm").every((p) => p.locality === "local")).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(host);
    const stopped: Array<Record<string, unknown>> = [];
    await startAiEgress({
      pool: kit.db.app as pg.Pool, processKind: "api", env: { JARVIS_MC_AI_EGRESS: "observe", JARVIS_EMBEDDING_PROVIDER: "ollama", JARVIS_EMBEDDING_URL: `http://${host}/v1` },
      lookup: async () => [{ address: "203.0.113.10" }], log: (l) => stopped.push(l)
    });
    expect(stopped).toContainEqual(expect.objectContaining({ msg: "ai_egress_observe_would_stop_startup" }));
    expect(JSON.stringify(stopped)).not.toContain(host);
  });
});

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_PROMPT_VIEW_KEYS, approvalPromptView, approvalPromptViewProblems, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway, type AuthorizationRequest } from "@jarvis/policy";
import {
  CHAT_ACT_TIER,
  MeshToolExecutor,
  ToolGateway,
  buildToolManifest,
  chatReadTierMeshTools,
  classDApprovalSummary,
  createTurnContext,
  firstWaveTools,
  homeAssistantTools,
  telegramClassDNotifier,
  type ClassDNotification,
  type ClassDNotifier,
  type ConfirmationGate,
  type ToolDefinition,
  type ToolTransport
} from "../src/index.ts";

/**
 * WP-MC4b K4 (c): innholdet i et godkjenningsprompt. Eier-varselet (klasse D, MC-7s `ClassDNotifier`) og kortets tillegg (`approvalPromptView`) har organisasjon, handling, mål/mottaker og beløp med valuta, og ALDRI råparametre. Visningsformen i kontrakten er
 * SAMME utledning som `classDApprovalSummary` (tool-gateway): en paritetstest hindrer at de driver fra hverandre. Meldingen til modellen når prompt-vakten nekter er ærlig (ingen «lagt til bekreftelse»).
 */
const RECIPIENT = "d".repeat(64);
// Et personlig notat som aldri skal vises: bygges ved kjøring (aldri en sammenhengende, nøkkellignende bokstavelig verdi i repoet).
const SECRET_NOTE = ["personlig", "notat", "som", "aldri", "skal", "vises", String(8800 + 41)].join("-");

describe("A: paritet mellom kontraktens visningsform og klasse D-sammendraget", () => {
  const cases: Array<[string, { tenant_id: string; tool_id: string; action: string; parameters: Record<string, JsonValue> }]> = [
    ["pengehandling", { tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: { expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT, note: SECRET_NOTE } }],
    ["refusjon", { tenant_id: "t-1", tool_id: "finance_stripe", action: "submit_refund", parameters: { expected_amount_ore: 1, expected_currency: "EUR", expected_recipient: RECIPIENT } }],
    ["kryss-enhet", { tenant_id: "t-1", tool_id: "finance", action: "transfer_between_entities", parameters: { target_tenant_id: "t-2", amount_minor: 900, currency: "NOK" } }],
    ["kryss-enhet uten beløp", { tenant_id: "t-1", tool_id: "memory", action: "copy_to_tenant", parameters: { target_tenant_id: "t-2" } }],
    ["vanlig klasse D", { tenant_id: "t-1", tool_id: "home-assistant", action: "unlock_front_door", parameters: { door: "front" } }],
    ["ugyldig beløp", { tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: { expected_amount_ore: "mye", expected_currency: "NOK", expected_recipient: RECIPIENT } }],
    ["tomme parametre", { tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: {} }]
  ];
  it.each(cases)("%s: samme organisasjon, handling, mål, beløp og valuta som klasse D-sammendraget", (_label, input) => {
    expect(approvalPromptView(input)).toEqual(classDApprovalSummary(input));
  });

  it("fiendtlige parametre kaster aldri (et sammendrag er ikke en grunn til å feile en handling)", () => {
    const hostile = Object.create(null) as Record<string, JsonValue>;
    expect(() => approvalPromptView({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: hostile })).not.toThrow();
    const throwing = { get expected_amount_ore(): never { throw new Error("boom"); } } as unknown as Record<string, JsonValue>;
    expect(approvalPromptView({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters: throwing })).toEqual({ organization: "t-1", action: "finance.submit_payment_intent", target: null, amount_minor: null, currency: null });
  });

  it("visningsformen har nøyaktig de fem nøklene, uansett handling, og ingen parameter-verdi eller -nøkkel", () => {
    for (const [, input] of cases) {
      const view = approvalPromptView(input);
      expect(Object.keys(view).sort()).toEqual([...APPROVAL_PROMPT_VIEW_KEYS].sort());
      expect(approvalPromptViewProblems(view)).toEqual([]);
      expect(JSON.stringify(view)).not.toContain(SECRET_NOTE);
      expect(JSON.stringify(view)).not.toMatch(/expected_|amount_ore|"note"/);
    }
  });
});

describe("B: eier-varselet viser organisasjon, handling, mål og beløp+valuta, og aldri råparametre", () => {
  const identity = { person_id: "p-1", tenant_id: "t-1", memory_space_id: "home", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" } as IdentityContext;
  const parameters = { expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT, note: SECRET_NOTE, payment_intent_id: "pi-9" } as Record<string, JsonValue>;

  it("den ferdige meldingen har organisasjon, handling (verktøy.handling), mål, beløp i minste enhet og valuta; ingen parameter-verdi eller -nøkkel", async () => {
    const sent: string[] = [];
    const notifier = telegramClassDNotifier({ identity, secrets: { get: async () => "x" }, execute: async (request) => { sent.push(String(request.parameters["message"])); return { ok: true } as never; } });
    const view = classDApprovalSummary({ tenant_id: "t-1", tool_id: "finance", action: "submit_payment_intent", parameters });
    const notification: ClassDNotification = { tenant_id: "t-1", person_id: "p-1", tool_id: "finance", action: "submit_payment_intent", outcome: "executed", external_id: "ext-1", idempotency_key: "k-1", recovery: "refunder", at: "2026-01-01T00:00:00Z", approval_summary: view };
    await notifier.notify(notification);
    const lines = (sent[0] ?? "").split("\n");
    expect(lines).toContain("Verktøy: finance.submit_payment_intent");
    expect(lines).toContain("Organisasjon: t-1");
    expect(lines).toContain(`Mål: ${RECIPIENT}`);
    expect(lines).toContain("Beløp: 12500 NOK (minste enhet)");
    expect(sent[0]).not.toContain(SECRET_NOTE);
    expect(sent[0]).not.toMatch(/expected_|pi-9|note/);
  });
});

describe("B2: gjennom Tool Gateway med flagget PÅ bærer varselobjektet sammendraget og aldri parametrene", () => {
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;
  let app: pg.Pool;

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4bc-"));
    const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
    admin.on("error", () => undefined);
    await runMigrations(admin);
    await admin.query("CREATE ROLE jarvis_mc4bc LOGIN PASSWORD 'pw2'");
    await admin.query("GRANT jarvis_app TO jarvis_mc4bc");
    await admin.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Eier','person');
      INSERT INTO people (person_id, display_name) VALUES ('person-owner','Eier');
      INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-a');
    `);
    app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc4bc", password: "pw2" });
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await admin?.end();
    await stop?.();
  }, 120_000);

  it("utført pengehandling: approval_summary = organisasjon, handling, mål-digest, beløp og valuta; hele varselobjektet og den ferdige meldingen har ikke notatet eller parameternavnene", async () => {
    const real = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"] } });
    const policy = { authorize: (request: AuthorizationRequest) => real.authorize(request) } as unknown as PolicyGateway;
    const sent: ClassDNotification[] = [];
    const notifier: ClassDNotifier = { ready: () => true, notify: async (n) => { sent.push(n); } };
    const gateway = new ToolGateway(app, policy, { name: "t", get: async () => "cred" }, undefined, undefined, { classDPipeline: { enforce: true, notifier, approvalSummary: true } });
    class Recorder implements ToolTransport {
      async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
        return action === "preflight" ? { data: { ok: true } } : { external_id: "ext-1" };
      }
    }
    gateway.register({
      tool_id: "finance", action: "submit_payment_intent", description: "test",
      input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) },
      capability_class: "D", scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 60,
      credential_ref: "GEN_D_TOKEN", output_trust: "internal", transport: new Recorder(), preflight_action: "preflight", preflight_requires_target: true,
      postcondition_predicate: (after: unknown) => (after as { ok?: boolean }).ok === true
    } as unknown as ToolDefinition);
    const owner: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "home", session_id: "sess-mc4b", device_id: "dev-pc", channel: "api", auth_strength: "active" };
    const parameters = { expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT, note: SECRET_NOTE, payment_intent_id: "pi-9" } as Record<string, JsonValue>;
    expect((await gateway.execute({ identity: owner, tool_id: "finance", action: "submit_payment_intent", parameters, idempotency_key: "k-c1" })).ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.approval_summary).toEqual({ organization: "tenant-a", action: "finance.submit_payment_intent", target: RECIPIENT, amount_minor: 12_500, currency: "NOK" });
    expect(JSON.stringify(sent[0])).not.toContain(SECRET_NOTE);
    expect(JSON.stringify(sent[0])).not.toMatch(/expected_|pi-9/);
    const messages: string[] = [];
    await telegramClassDNotifier({ identity: owner, secrets: { get: async () => "x" }, execute: async (request) => { messages.push(String(request.parameters["message"])); return { ok: true } as never; } }).notify(sent[0] as ClassDNotification);
    expect(messages[0]).not.toContain(SECRET_NOTE);
    expect(messages[0]).toContain("Organisasjon: tenant-a");
    expect(messages[0]).toContain("Beløp: 12500 NOK (minste enhet)");
  });
});

describe("C: modellen får en ærlig melding når prompt-vakten nekter (ingen «lagt til bekreftelse»)", () => {
  const defs = firstWaveTools({}, { additionalTools: homeAssistantTools({ invoke: async () => ({}) } as never) });
  const surface = chatReadTierMeshTools(defs, CHAT_ACT_TIER, "act");
  const manifest = buildToolManifest(defs);
  const identity = { tenant_id: "t1", person_id: "p1", memory_space_id: "personal", device_id: "d1", session_id: "s1" };
  const actMapping = surface.find((m) => m.tool_id === "todoist" && m.action === "create_task");
  const gateway = { execute: async () => { throw new Error("handlingen skal aldri kjøres"); } } as unknown as ToolGateway;

  async function run(reason: string) {
    if (actMapping === undefined) throw new Error("fant ikke todoist.create_task i handlingsnivået");
    const gate: ConfirmationGate = { checkAndConsume: async () => ({ ok: false, reason }) };
    const ex = new MeshToolExecutor(gateway, identity, 20_000, surface, createTurnContext("web_chat", "legg til en todoist-oppgave: kjøp melk"), { manifest, confirmations: gate });
    return ex.execute({ tool_call_id: "c1", tool_name: actMapping.def.name, arguments: { content: "kjøp melk" }, provider: "gemma_local", model: "m" }, { tenant_id: "t1", idempotency_key: "k" });
  }

  it.each(["approval_prompt_rate_limited", "approval_prompt_suppressed"])("%s: confirmation_required er false, status er den faste koden, og meldingen sier at INGEN ny forespørsel er sendt", async (reason) => {
    const res = await run(reason);
    expect(res.success).toBe(false);
    expect(res.error_category).toBe(reason.toUpperCase());
    expect(res.output).toMatchObject({ confirmation_required: false, confirmation_id: null, status: reason });
    const message = (res.output as { message: string }).message;
    expect(message).toMatch(/ingen ny forespørsel er sendt/);
    expect(message).not.toMatch(/lagt til bekreftelse/);
  });

  it("de øvrige avslagene er UENDRET: confirmation_required gir fortsatt «lagt til bekreftelse», og en avvist handling gir fortsatt «avviste»", async () => {
    const required = await run("confirmation_required");
    expect(required.output).toMatchObject({ confirmation_required: true, status: "confirmation_required" });
    expect((required.output as { message: string }).message).toMatch(/lagt til bekreftelse/);
    const rejected = await run("confirmation_rejected");
    expect((rejected.output as { message: string }).message).toMatch(/avviste/);
    expect(rejected.output).toMatchObject({ confirmation_required: true });
  });
});

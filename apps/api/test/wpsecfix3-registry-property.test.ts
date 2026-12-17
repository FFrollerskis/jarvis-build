import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS } from "@jarvis/comms";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { KillSwitch, OwnerControls, isSelfRecoveryAction, type PolicyGateway } from "@jarvis/policy";
import { CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, ToolGateway, revocationAwareSecrets, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { createFreezeTargetResolver, createRevokeTargetResolver, directReaderRefs } from "../src/owner-control-targets.ts";
import { createProviderPauseSource, providerCredentialRefs } from "../src/provider-pause.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX3: EGENSKAPSTEST over HELE connector-registeret og ALLE registrerte verktøy (`productionClassCUniverse()` = alle flaggstyrte sett PÅ): hvert frys-mål og hver credential-ref som eierens kontroller GODTAR har en kodevei som faktisk
 * stopper - ingen godtatt no-op. Ekte embedded Postgres (delt `owner_control_state`), ekte `OwnerControls`, ekte `ToolGateway` og den ekte revokasjonsbevisste leseren; KUN leverandørgrensen er byttet ut (en tellende transport per
 * handling) og policyen er en åpen port, slik at det som måles er gatewayens EGNE stoppkontroller (policy har sin egen frys-sjekk i tillegg). Hver handling har en positiv kontroll: uten kontroll når kallet transporten.
 */
const OWNER = "person-owner";
const TENANT = "tenant-a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "home", session_id: "sess-secfix3-prop", device_id: "dev-pc", channel: "web", auth_strength: "signed" };
const universe = productionClassCUniverse();
const allowAll = { authorize: async () => ({ decision: "ALLOW", reason: "test_allow_all", decision_id: "dec-secfix3" }) } as unknown as PolicyGateway;
const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

class Counting implements ToolTransport {
  calls = 0;
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls += 1;
    return { data: { ok: true } };
  }
}

interface Probe { def: ToolDefinition; transport: Counting }

/** En klon av en produksjonsdefinisjon som bare er byttet i det som ikke er en stoppkontroll: egen tellende transport, åpent skjema, høy rate-grense og (valgfritt) en fast credential-ref i stedet for per-kall-oppløsning. */
function probe(def: ToolDefinition, ref?: string): Probe {
  const transport = new Counting();
  const rest: Record<string, unknown> = { ...def };
  delete rest["parameterAuthorizer"]; // parameterautoriseringen er ikke en stoppkontroll (og krever ekte parametre)
  const fixedRef = ref ?? def.credential_ref;
  const clone = {
    ...rest, input_schema: passthroughSchema, transport, rate_limit_per_minute: 1_000_000, credential_ref: fixedRef,
    ...(def.credential_ref_resolver !== undefined || ref !== undefined ? { credential_ref_resolver: async () => fixedRef } : {})
  } as unknown as ToolDefinition;
  return { def: clone, transport };
}

let db: H0Db;
let controls: OwnerControls;
let counter = 0;
const baseValue = "base-value-for-test";
const reader = (): ReturnType<typeof revocationAwareSecrets> =>
  revocationAwareSecrets({ name: "test-base", get: async () => baseValue }, controls, { exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] });

function gatewayOf(probes: readonly Probe[]): ToolGateway {
  const gateway = new ToolGateway(db.appPool, allowAll, reader(), controls);
  for (const p of probes) gateway.register(p.def);
  return gateway;
}

async function run(gateway: ToolGateway, p: Probe): Promise<{ reached: boolean; reason: string | null }> {
  const before = p.transport.calls;
  const result = await gateway.execute({ identity, tool_id: p.def.tool_id, action: p.def.action, parameters: {}, idempotency_key: `k-secfix3-${(counter += 1)}` });
  return { reached: p.transport.calls > before, reason: result.ok ? null : result.reason };
}

const label = (p: Probe): string => `${p.def.tool_id}.${p.def.action}`;
const freezeResolver = createFreezeTargetResolver({ tools: () => universe, env: {} });
const revokeResolver = createRevokeTargetResolver({ tools: () => universe, env: {} });

/** Alle refs eierens tilbakekall skal kunne treffe: registeret (bygde connectorer), verktøyenes credential, finance-/comms-leverandørene, modellnøkler og de direkte leserne. */
function knownRefs(): string[] {
  const refs = new Set<string>();
  for (const def of CONNECTOR_REGISTRY) {
    if (def.category === "backlog" || def.category === "backlog_d64_gate") continue;
    for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) refs.add(ref);
  }
  for (const d of universe) refs.add(d.credential_ref);
  for (const ref of [...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS), ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS)]) refs.add(ref);
  for (const [, modelRefs] of providerCredentialRefs()) for (const ref of modelRefs) refs.add(ref);
  for (const ref of directReaderRefs({})) refs.add(ref);
  for (const ref of ["JARVIS_DEEPGRAM_API_KEY", "JARVIS_ELEVENLABS_API_KEY"]) refs.delete(ref); // avvises ærlig (stemmegatewayen leser selv fra miljøet)
  return [...refs].sort();
}

let all: Probe[];
let gateway: ToolGateway;
/** Mål som er BEVIST å stoppe minst ett kall (fylles av de første testene, leses av registertesten). */
const provenStopping = new Set<string>();

beforeAll(async () => {
  db = await startH0Db("secfix3prop");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  controls = new OwnerControls(new KillSwitch(db.appPool), db.appPool, { owner_person_id: OWNER });
  all = universe.map((d) => probe(d));
  gateway = gatewayOf(all);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("positiv kontroll: uten noen kontroll når HVER registrerte handling leverandørgrensen", () => {
  it("alle handlinger i verktøyregisteret når transporten (ellers sier ikke et avslag under noe)", async () => {
    expect(all.length).toBeGreaterThan(600);
    const unreachable: string[] = [];
    for (const p of all) {
      const outcome = await run(gateway, p);
      if (!outcome.reached) unreachable.push(`${label(p)}:${outcome.reason}`);
    }
    expect(unreachable).toEqual([]);
  }, 600_000);
});

describe("frys: hvert godtatt mål stopper noe (ingen godtatt no-op)", () => {
  it("HVERT registrert verktøy (unntatt eierverktøyet): målet godtas, frys stopper ALLE handlingene dets, rører ikke et annet verktøy, og opphevelse åpner igjen", async () => {
    const byTool = new Map<string, Probe[]>();
    for (const p of all) byTool.set(p.def.tool_id, [...(byTool.get(p.def.tool_id) ?? []), p]);
    const toolIds = [...byTool.keys()].filter((t) => t !== "owner_controls").sort();
    expect(toolIds.length).toBeGreaterThan(70);
    for (const [i, toolId] of toolIds.entries()) {
      const resolved = freezeResolver(toolId);
      expect(resolved.ok, toolId).toBe(true);
      if (!resolved.ok) continue;
      expect(resolved.targets, toolId).toContain(toolId);
      const own = byTool.get(toolId) as Probe[];
      const other = (byTool.get(toolIds[(i + 1) % toolIds.length] as string) as Probe[])[0] as Probe;
      for (const target of resolved.targets) await controls.freezeConnectorDurable(target, "secfix3-prop", OWNER);
      try {
        for (const p of own) expect(await run(gateway, p), label(p)).toEqual({ reached: false, reason: "connector_frozen" });
        expect((await run(gateway, other)).reached, `${toolId} rører ${label(other)}`).toBe(true);
      } finally {
        for (const target of resolved.targets) await controls.unfreezeConnectorDurable(target, OWNER);
      }
      expect((await run(gateway, own[0] as Probe)).reached, `${toolId} åpner igjen`).toBe(true);
      for (const target of resolved.targets) provenStopping.add(target);
    }
  }, 600_000);

  it("HVER connector-id håndhevelsen kan utlede fra en løst credential (finance, comms, growth, personal): målet godtas og frys stopper handlingen med den refen", async () => {
    const refs = knownRefs();
    const seen = new Set<string>();
    let scenarios = 0;
    for (const def of universe) {
      if (def.connector_ids_for === undefined) continue;
      for (const ref of refs) {
        const ids = def.connector_ids_for(ref);
        if (ids.length === 0) continue;
        const key = `${def.tool_id}|${ref}|${ids.join(",")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const p = probe(def, ref);
        const g = gatewayOf([p]);
        expect((await run(g, p)).reached, `${key} positiv kontroll`).toBe(true);
        for (const id of ids) {
          const resolved = freezeResolver(id);
          expect(resolved.ok, `${key} -> ${id} godtas`).toBe(true);
          await controls.freezeConnectorDurable(id, "secfix3-prop", OWNER);
          try {
            expect(await run(g, p), `${key} -> ${id}`).toEqual({ reached: false, reason: "connector_frozen" });
          } finally {
            await controls.unfreezeConnectorDurable(id, OWNER);
          }
          provenStopping.add(id);
        }
        scenarios += 1;
      }
    }
    expect(scenarios, "regelen må faktisk finne connector-id-er å prøve").toBeGreaterThan(8);
  }, 600_000);

  it("HVER connector i registeret: godtas målet, er HVERT av målene bevist stoppende (register-id -> verktøy)", () => {
    let accepted = 0;
    for (const def of CONNECTOR_REGISTRY) {
      if (def.category === "backlog" || def.category === "backlog_d64_gate" || def.category === "model_provider") continue;
      const resolved = freezeResolver(def.id);
      if (!resolved.ok) continue;
      accepted += 1;
      for (const target of resolved.targets) expect(provenStopping.has(target), `${def.id} -> ${target} er ikke bevist stoppende`).toBe(true);
    }
    expect(accepted).toBeGreaterThan(40);
  });

  it("avviste mål stopper ikke noe fordi ingenting ble frosset: eierverktøyet, ukjente navn og modellnavn uten prefiks", () => {
    for (const bad of ["owner_controls", "finnes_ikke", "anthropic", "openai", "gemini", "apple_music"]) expect(freezeResolver(bad).ok, bad).toBe(false);
  });
});

describe("tilbakekall: hver godtatt ref stopper noe (ingen godtatt no-op)", () => {
  it("HVER ref i HVER bygd connector (påkrevde og valgfrie): refen godtas, og tilbakekall stopper hver handling som bruker connectorens påkrevde credential", async () => {
    let stoppedCalls = 0;
    let connectorsWithTools = 0;
    for (const def of CONNECTOR_REGISTRY) {
      if (def.category === "backlog" || def.category === "backlog_d64_gate" || def.category === "model_provider") continue;
      const required = new Set(def.credential_refs);
      const members = all.filter((p) => required.has(p.def.credential_ref) && !isSelfRecoveryAction(p.def.tool_id, p.def.action));
      if (members.length > 0) connectorsWithTools += 1;
      for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) {
        expect(revokeResolver(ref).ok, `${def.id}/${ref} godtas`).toBe(true);
        await controls.revokeCredentialDurable(ref, "secfix3-prop", OWNER);
        try {
          for (const p of members) {
            expect(await run(gateway, p), `${def.id}/${ref}/${label(p)}`).toEqual({ reached: false, reason: "credential_revoked" });
            stoppedCalls += 1;
          }
        } finally {
          await controls.restoreCredentialDurable(ref, OWNER);
        }
      }
    }
    expect(connectorsWithTools).toBeGreaterThan(30);
    expect(stoppedCalls).toBeGreaterThan(150);
  }, 600_000);

  it("HVERT verktøys EGEN credential: tilbakekall stopper alle handlinger som bruker den (unntatt selvgjenopprettingen), og et annet verktøy røres ikke", async () => {
    const byRef = new Map<string, Probe[]>();
    for (const p of all) byRef.set(p.def.credential_ref, [...(byRef.get(p.def.credential_ref) ?? []), p]);
    const bystander = all.find((p) => p.def.tool_id === "brave_search") as Probe;
    for (const [ref, members] of byRef) {
      const guarded = members.filter((p) => !isSelfRecoveryAction(p.def.tool_id, p.def.action));
      expect(revokeResolver(ref).ok, `${ref} godtas`).toBe(true);
      await controls.revokeCredentialDurable(ref, "secfix3-prop", OWNER);
      try {
        for (const p of guarded) expect(await run(gateway, p), `${ref}/${label(p)}`).toEqual({ reached: false, reason: "credential_revoked" });
        if (bystander.def.credential_ref !== ref) expect((await run(gateway, bystander)).reached, `${ref} rører ikke ${label(bystander)}`).toBe(true);
      } finally {
        await controls.restoreCredentialDurable(ref, OWNER);
      }
    }
    expect(byRef.size).toBeGreaterThan(60);
  }, 600_000);

  it("finance- og comms-leverandørenes refs (løst per kall av verktøyet): tilbakekall stopper handlingen som bruker dem", async () => {
    const providerRefs = new Set([...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS), ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS)]);
    let scenarios = 0;
    for (const def of universe) {
      if (def.connector_ids_for === undefined || def.credential_ref_resolver === undefined) continue;
      for (const ref of providerRefs) {
        if (def.connector_ids_for(ref).length === 0) continue;
        const p = probe(def, ref);
        const g = gatewayOf([p]);
        expect((await run(g, p)).reached, `${ref}/${label(p)} positiv kontroll`).toBe(true);
        expect(revokeResolver(ref).ok, `${ref} godtas`).toBe(true);
        await controls.revokeCredentialDurable(ref, "secfix3-prop", OWNER);
        try {
          expect(await run(g, p), `${ref}/${label(p)}`).toEqual({ reached: false, reason: "credential_revoked" });
        } finally {
          await controls.restoreCredentialDurable(ref, OWNER);
        }
        scenarios += 1;
      }
    }
    expect(scenarios).toBeGreaterThan(10);
  }, 600_000);

  it("HVER godtatt ref leses som fraværende gjennom den revokasjonsbevisste leseren (webhook-hemmeligheter, varslingsnøkkel, OIDC, sekundære refs), og gjenopprettet gir verdien igjen", async () => {
    const secrets = reader();
    const refs = knownRefs();
    expect(refs.length).toBeGreaterThan(100);
    for (const ref of refs) {
      expect(revokeResolver(ref).ok, `${ref} godtas`).toBe(true);
      expect(await secrets.get(ref), `${ref} før`).toBe(baseValue);
      await controls.revokeCredentialDurable(ref, "secfix3-prop", OWNER);
      try {
        // Selvgjenopprettings-refen er bevisst unntatt i leseren (gatewayen stopper den, men eieren må kunne gjenopprette).
        expect(await secrets.get(ref), `${ref} tilbakekalt`).toBe(ref === BUSINESS_INTERNAL_CREDENTIAL_REF ? baseValue : null);
      } finally {
        await controls.restoreCredentialDurable(ref, OWNER);
      }
      expect(await secrets.get(ref), `${ref} gjenopprettet`).toBe(baseValue);
    }
  }, 600_000);

  it("HVER modellnøkkel i modellregisteret: tilbakekall pauser leverandøren i den delte pausekilden ModelGateway leser", async () => {
    const source = createProviderPauseSource(controls);
    let checked = 0;
    for (const [provider, refs] of providerCredentialRefs()) {
      for (const ref of refs) {
        expect((await source.pausedProviders()).has(provider), `${provider} før`).toBe(false);
        expect(revokeResolver(ref).ok, `${ref} godtas`).toBe(true);
        await controls.revokeCredentialDurable(ref, "secfix3-prop", OWNER);
        try {
          expect((await source.pausedProviders()).has(provider), `${provider}/${ref}`).toBe(true);
        } finally {
          await controls.restoreCredentialDurable(ref, OWNER);
        }
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(6);
  }, 120_000);

  it("en ref ingen kodevei leser avvises, og stemmegatewayens egne nøkler avvises ærlig (ingenting å stoppe)", () => {
    for (const bad of ["JARVIS_FINNES_IKKE_TEST", "JARVIS_DEEPGRAM_API_KEY", "JARVIS_ELEVENLABS_API_KEY", "x"]) expect(revokeResolver(bad).ok, bad).toBe(false);
  });
});

/**
 * fix1 F10: svarene fra tilbakekall er et LUKKET språk. Hver `enforced_by`-verdi og hver `IKKE:`-merking som noen ref i hele registeret kan få er festet her: en ny verdi, en forsvunnet verdi eller en merking som endrer navn
 * feiler testen (og må vurderes mot det koden faktisk stopper), i stedet for å glippe stille forbi en leser av svaret.
 */
describe("fix1 F10: enforced_by-vokabularet og delvis-merkingene er festet over hele registeret", () => {
  const VOCABULARY = ["coding_job_git", "coding_job_model_key", "model_gateway", "secret_reader", "tool_gateway"];
  const MARKINGS = [
    "IKKE:fiken_oauth_client_reader", "IKKE:google_oauth_client_reader", "IKKE:langfuse_trace_sink", "IKKE:running_telegram_poller", "IKKE:voice_gateway_stt_tts", "IKKE:worker_webhook_reader"
  ];
  const answerOf = (ref: string): string[] => {
    const r = revokeResolver(ref);
    if (!r.ok) throw new Error(`${ref} ble avvist: ${r.code}`);
    return [...r.enforced_by];
  };

  it("hver godtatt ref svarer kun med verdier fra vokabularet og festede merkinger, uten duplikater, og hver verdi og hver merking brukes av minst én ref", () => {
    const values = new Set<string>();
    const marks = new Set<string>();
    for (const ref of knownRefs()) {
      const answer = answerOf(ref);
      expect(new Set(answer).size, `${ref} har duplikater: ${answer.join(",")}`).toBe(answer.length);
      expect(answer.length, `${ref} svarer uten håndhever`).toBeGreaterThan(0);
      for (const v of answer) (v.startsWith("IKKE:") ? marks : values).add(v);
    }
    expect([...values].sort()).toEqual(VOCABULARY);
    expect([...marks].sort()).toEqual(MARKINGS);
  });

  it("hver verdi er festet til minst ett kjent eksempel (og modellnøklene oppgir aldri secret_reader)", () => {
    expect(answerOf("JARVIS_GITHUB_TOKEN")).toEqual(expect.arrayContaining(["tool_gateway", "secret_reader", "coding_job_git"]));
    expect(answerOf("ANTHROPIC_API_KEY")).toEqual(["model_gateway", "coding_job_model_key"]);
    expect(answerOf("GEMINI_API_KEY")).toEqual(["model_gateway"]);
    for (const [, refs] of providerCredentialRefs()) for (const ref of refs) expect(answerOf(ref), ref).not.toContain("secret_reader");
  });

  it("en merking står alltid SIST og i tillegg til minst én ekte håndhever, og en ref som bare gruppen stopper oppgir aldri secret_reader", () => {
    let marked = 0;
    let groupOnly = 0;
    for (const ref of knownRefs()) {
      const answer = answerOf(ref);
      const idx = answer.findIndex((v) => v.startsWith("IKKE:"));
      if (idx < 0) continue;
      marked += 1;
      expect(idx, `${ref}: merkingen skal stå sist`).toBe(answer.length - 1);
      expect(answer.slice(0, idx).length, `${ref}: merkingen skal komme i tillegg til en håndhever`).toBeGreaterThan(0);
      expect(answer.filter((v) => v.startsWith("IKKE:")).length, `${ref}: én merking`).toBe(1);
      if (answer[idx] === "IKKE:google_oauth_client_reader" || answer[idx] === "IKKE:fiken_oauth_client_reader") {
        expect(answer, `${ref}: leses utenfor den revokasjonsbevisste leseren, så bare gruppen i verktøygatewayen stopper den`).toEqual(["tool_gateway", answer[idx]]);
        groupOnly += 1;
      }
    }
    expect(marked, "de festede merkingene treffer nøyaktig disse refene (Langfuse, Telegram x2, webhook x3, OpenAI, Google x2, Fiken x2)").toBe(11);
    expect(groupOnly, "klient-id og klient-hemmelighet for Google og Fiken").toBe(4);
  });
});

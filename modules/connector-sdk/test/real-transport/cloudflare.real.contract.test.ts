import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContractReport } from "../../src/testing.ts";
import { createCloudflareWorld } from "../../src/testing.ts";
import { cloudflareRecipe } from "./cloudflare-recipe.ts";
import {
  GATEWAY_MODES, acceptanceOf, buildBridge, formatMatrix, identities, leakFindings, runBridgeContract, startBridgeDatabase, summaryOf,
  type BridgeDatabase, type BuiltBridge, type GatewayMode
} from "./support.ts";

/**
 * WP-I2a: kontraktskittet (27 sjekker) kjørt gjennom `real_transport`-broen mot den EKTE `CloudflareTransport`, produksjonens `cloudflare`-definisjoner (klasse D-kjeden, step-up, sandbox-sone), den EKTE `ToolGateway` (embedded Postgres)
 * og en falsk Cloudflare-leverandør modellert slik transporten forutsetter (`createCloudflareWorld`). Gatewayen kjører i to moduser (gateway-OPTIONS, aldri miljø): `default` = produksjonsstandard med alle flagg AV, `strictest` =
 * T1 `enforce` + klasse C-pipelinen `enforce` + klasse C-utvidelsene.
 *
 * RESULTATET ER FESTET (nøyaktig hvilke sjekker som feiler, med antall brudd). Feilene er FUNN i ekte kode eller i kontrakten, ikke svekkede sjekker; hver er klassifisert i runbooken (`docs/runbooks/WPI2_CONNECTOR_SDK_COMPLETION.md` §4).
 * Retter noen dem, går testen rød i riktig retning og tallet her skal ned (aldri opp uten at et funn er skrevet). `proven` betyr: «den ekte transporten og den ekte gatewayen holder kontrakten mot en falsk leverandør modellert slik KODEN
 * forutsetter, med flaggene i den oppgitte modusen». Det er ikke leverandørsannhet og aldri `VERIFIED`.
 */

/** Sjekker som feiler i begge moduser (id -> kittets tekst «N brudd»). */
const COMMON_FAILURES: Record<string, string> = {
  "health.degrades_and_recovers": "2 brudd",
  "redaction.no_secret_shapes": "14 brudd",
  "audit.no_secret_values": "1 brudd",
  "idempotency.same_key_one_effect": "2 brudd",
  "idempotency.distinct_keys_distinct_effects": "4 brudd",
  "timeout.before_effect_applies_nothing": "8 brudd",
  "errors.write_5xx_is_outcome_unknown": "32 brudd"
};

const EXPECTED_FAILURES: Record<GatewayMode, Record<string, string>> = {
  // Produksjonsstandard: T1 AV, så en gjenbrukt nøkkel med annen nyttelast gir det gamle resultatet som deduplisert for create_dns_record (klasse D-pipelinen krever nøkkelen uavhengig av T1, så `required_key_enforced` består).
  default: { ...COMMON_FAILURES, "idempotency.key_reuse_other_payload": "3 brudd" },
  // T1 `enforce` retter create_dns_record; de to sletteoperasjonene (replay av en klasse D-handling hvis mål er borte) er uavhengige av flagget.
  strictest: { ...COMMON_FAILURES, "idempotency.key_reuse_other_payload": "2 brudd" }
};

const EXPECTED_ACCEPTANCE =
  "R.docs_checked=gap R.minimal_scopes_vault_refs=declared R.data_schema_provenance_freshness_retention=declared R.fake_adapter_contract_tests=gap R.injection_classification=proven R.live_read_smoke=not_proven "
  + "R.audit_without_secret_values=gap R.health_retry_breaker_runbook=gap R.delete_revoke_reauth=proven R.cost_maintenance_measurement=declared A.all_level_r=gap A.authority_target_resolution=proven "
  + "A.risk_class_a_d=declared A.param_validation_state_readback=proven A.idempotency_replay=gap A.before_after_evidence=proven A.rollback_or_documented_recovery=proven A.classd_snapshot_notification=proven "
  + "A.finance_reconciliation=not_applicable A.pause_revoke_kill_switch=proven A.live_reversible_action_smoke=not_proven";

describe.each(GATEWAY_MODES)("cloudflare gjennom real_transport-broen (%s)", (mode: GatewayMode) => {
  let db: BridgeDatabase;
  let built: BuiltBridge;
  let report: ContractReport;

  beforeAll(async () => {
    db = await startBridgeDatabase();
    const run = await runBridgeContract(db, cloudflareRecipe(), mode);
    built = run.built;
    report = run.report;
    // Resultattabellen (27 sjekker) til loggen: den leses av runbooken og rapporten.
    console.info(formatMatrix("cloudflare", mode, report));
  }, 900_000);

  afterAll(async () => { await db?.stop(); }, 120_000);

  it("kittet kjørte mot en merket real_transport-adapter, 27 sjekker, ingen hoppet over", () => {
    expect(report.adapter_kind).toBe("real_transport");
    expect(report.checks).toHaveLength(27);
    expect(report.skipped).toBe(0);
  });

  it("modusen er den som er oppgitt (gateway-options): T1 og klasse C-pipelinen", () => {
    if (mode === "default") {
      expect(built.options.requestDigestMode).toBe("off");
      expect(built.options.classCPipeline).toBeUndefined();
    } else {
      expect(built.options.requestDigestMode).toBe("enforce");
      expect(built.options.classCPipeline).toBeDefined();
    }
    expect(built.options.classDPipeline?.enforce).toBe(true);
    expect(built.bridge.mode).toBe(mode);
  });

  it("de festede avvikene er nøyaktig de som feiler (id og antall brudd)", () => {
    expect(summaryOf(report).failed).toEqual(EXPECTED_FAILURES[mode]);
    expect(report.failed).toBe(Object.keys(EXPECTED_FAILURES[mode]).length);
    expect(report.passed).toBe(27 - Object.keys(EXPECTED_FAILURES[mode]).length);
  });

  it("akseptansen (Appendiks B) er festet: det som er bevist mot den ekte transporten og det som er gap", () => {
    expect(acceptanceOf(report)).toBe(EXPECTED_ACCEPTANCE);
  });

  it("ingenting forlot den falske leverandøren: kun registrert vert, credential kun i header, ingen uhåndterte ruter", () => {
    const requests = built.bridge.requestLog();
    expect(built.bridge.violations()).toEqual([]);
    expect(requests.length).toBeGreaterThan(100);
    expect(requests.every((r) => r.host === "api.cloudflare.com")).toBe(true);
    expect(requests.every((r) => r.credential_in_header)).toBe(true);
    expect(requests.every((r) => r.path.startsWith("/client/v4/"))).toBe(true);
  });

  it("credential-kanarifuglen er aldri i logg eller varsler, og i revisjonen kun i DNS-postenes gjennomgående kommentarfelt", () => {
    const leaks = leakFindings(built);
    expect(leaks.filter((l) => !l.startsWith("audit["))).toEqual([]);
    // Kun selve kanarifuglen (aldri en hemmelighetsform: revisjonsskriverens formbaserte redaksjon fanger dem), og kun i før-/etter-/gjenopprettingsbildene (`before_state`, `after_state`, `recovery`) til DNS-skrivingene:
    // DNS-postenes kommentarfelt går bevisst gjennom uredigert (se transportens og manifestets dokumentasjon), og kittets eget seed-tekst bærer kanarifuglen dit.
    expect(leaks.every((l) => l.includes(" canary ::") && !l.includes("shape#"))).toBe(true);
    const actions: Record<string, number> = {};
    const keys: Record<string, string[]> = {};
    for (const line of built.observations.audit.filter((l) => l.includes(built.canary))) {
      const entry = JSON.parse(line) as { action: string; payload: Record<string, unknown> };
      actions[entry.action] = (actions[entry.action] ?? 0) + 1;
      const where = Object.entries(entry.payload).filter(([, value]) => JSON.stringify(value).includes(built.canary)).map(([key]) => key);
      keys[entry.action] = [...new Set([...(keys[entry.action] ?? []), ...where])].sort();
    }
    expect(keys).toEqual({
      create_dns_record: ["after_state", "before_state", "recovery"], delete_dns_record: ["before_state", "recovery"], update_dns_record: ["after_state", "before_state", "recovery"]
    });
    expect(actions).toEqual({ create_dns_record: 9, delete_dns_record: 1, update_dns_record: 1 });
    expect(leaks).toHaveLength(11);
    expect(built.observations.audit.length).toBeGreaterThan(100);
    expect(built.observations.notifications.length).toBeGreaterThan(0);
  });

  it("avvikene fra produksjonsdefinisjonene er kun skalert frist og hevet rate limit", () => {
    expect(built.bridge.deviations).toHaveLength(2);
    expect(built.bridge.deviations[0]).toContain("timeout_ms skalert");
    expect(built.bridge.deviations[1]).toContain("rate_limit_per_minute hevet");
  });
});

describe("cloudflare: ruter kittet ikke kjører går likevel gjennom den ekte transporten og den ekte gatewayen", () => {
  let db: BridgeDatabase;
  beforeAll(async () => { db = await startBridgeDatabase(); }, 300_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  const RATE = { characteristics: ["ip.src"], period: 60, requests_per_period: 100 };

  it("create_waf_rule i en fase uten entrypoint oppretter rulesettet (POST /rulesets), neste regel legges til i det (POST …/rules), og sletting fjerner den igjen", async () => {
    const world = createCloudflareWorld();
    const f = world.fixtures;
    const { bridge } = await buildBridge(db, cloudflareRecipe(world), "default");
    const create = (key: string, description: string) => bridge.adapter.invoke({
      action: "cloudflare.create_waf_rule", identity: identities.owner, idempotency_key: key,
      parameters: { zone_id: f.zone_id, phase: "http_ratelimit", action: "block", expression: "http.request.uri.path eq \"/limited\"", description, ratelimit: RATE }
    });
    const phasesOf = (): string[] => ((world.snapshot() as { rulesets: Array<{ phase: string }> }).rulesets).map((r) => r.phase);
    expect(phasesOf()).toEqual(["http_request_firewall_custom"]);

    const first = await create("cf-rl-1", "limit a");
    expect(first.ok).toBe(true);
    expect(phasesOf()).toEqual(["http_ratelimit", "http_request_firewall_custom"]);
    const afterFirst = bridge.requestLog().map((r) => `${r.method} ${r.path.replace(/[0-9a-f]{32}/g, "<id>")}`);
    expect(afterFirst).toContain("POST /client/v4/zones/<id>/rulesets");
    expect(afterFirst.filter((r) => r.endsWith("/rules"))).toEqual([]);

    const second = await create("cf-rl-2", "limit b");
    expect(second.ok).toBe(true);
    expect(second.ok && typeof second.external_id === "string" && second.external_id.length === 32).toBe(true);
    const afterSecond = bridge.requestLog().map((r) => `${r.method} ${r.path.replace(/[0-9a-f]{32}/g, "<id>")}`);
    expect(afterSecond.filter((r) => r === "POST /client/v4/zones/<id>/rulesets/<id>/rules")).toHaveLength(1);
    const snapshot = JSON.stringify(world.snapshot());
    expect(snapshot).toContain("\"requests_per_period\":100");
    expect(snapshot).toContain("limit a");
    expect(snapshot).toContain("limit b");

    const removed = await bridge.adapter.invoke({
      action: "cloudflare.delete_waf_rule", identity: identities.owner, idempotency_key: "cf-rl-3",
      parameters: { zone_id: f.zone_id, phase: "http_ratelimit", rule_id: second.ok ? (second.external_id ?? "") : "" }
    });
    expect(removed.ok).toBe(true);
    const finalSnapshot = JSON.stringify(world.snapshot());
    expect(finalSnapshot).toContain("limit a");
    expect(finalSnapshot).not.toContain("limit b");
    expect(bridge.violations()).toEqual([]);
    expect(bridge.adapter.effects("cloudflare.create_waf_rule")).toBe(2);
    expect(bridge.adapter.effects("cloudflare.delete_waf_rule")).toBe(1);
  });

  it("http_ratelimit uten ratelimit-objekt avvises av transporten før noe når leverandøren", async () => {
    const world = createCloudflareWorld();
    const f = world.fixtures;
    const { bridge } = await buildBridge(db, cloudflareRecipe(world), "default");
    const before = JSON.stringify(world.snapshot());
    const result = await bridge.adapter.invoke({
      action: "cloudflare.create_waf_rule", identity: identities.owner, idempotency_key: "cf-rl-invalid",
      parameters: { zone_id: f.zone_id, phase: "http_ratelimit", action: "block", expression: "http.request.uri.path eq \"/limited\"", description: "no limit object" }
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(world.snapshot())).toBe(before);
    expect(bridge.adapter.effects("cloudflare.create_waf_rule")).toBe(0);
  });
});

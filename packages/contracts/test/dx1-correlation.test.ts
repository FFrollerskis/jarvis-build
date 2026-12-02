import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CORRELATION_COMPONENT_ID_FORMAT,
  CORRELATION_OUTCOMES,
  CorrelationContextSchema,
  CorrelationError,
  CorrelationInputSchema,
  buildCorrelationContext,
  correlationToTraceparent,
  type CorrelationContext
} from "../src/correlation.ts";
import { ERROR_CODE_DEFS } from "../src/error-codes.ts";
import { COMPONENT_ID } from "../src/program/ids.ts";
import type { IdentityContext } from "../src/identity.ts";
import { parseTraceparent } from "../src/trace-context.ts";

/**
 * WP-DX1a K1: korrelasjonskontrakten (HF6 §25.2). Alle felt er ID-trygge, typede felt (alfabet `[A-Za-z0-9._:-]`, maks 128): aldri innhold, aldri hemmeligheter. Scope (tenant/person/rom/miljø)
 * kommer ALLTID fra serveren (IdentityContext), aldri fra klientens input. Hemmelighetsformede verdier bygges sammensatt ved kjøring (aldri som literal).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const SPAN = "b7ad6b7169203331";
const MIN = { trace_id: TRACE, span_id: SPAN, component_id: "core.api", operation: "tool.execute" } as const;
const UUID = "3f2b8c1e-5d4a-4e7b-9a10-0c2d3e4f5a6b";

const FULL: CorrelationContext = {
  trace_id: TRACE,
  span_id: SPAN,
  parent_span_id: "00f067aa0ba902b7",
  trace_flags: "01",
  task_id: "task-1",
  job_id: "job-1",
  session_id: "sess-1",
  run_id: "run-1",
  tenant_id: "tenant-a",
  person_id: "person-1",
  memory_space_id: "personal",
  environment: "local",
  component_id: "core.tool-gateway",
  operation: "tool.execute",
  error_code: "TOOL_CONNECTOR.RATE_LIMITED",
  build_commit: "66bdc08af56ea4363697f82f56662ab887f89d6e",
  deploy_id: "deploy-2026-12-01.1",
  config_version: "cfg-7",
  model_provider: "local",
  model_version: "gemma3:4b",
  routing_policy: "local-first",
  tool: "calendar.read",
  connector: "google-calendar",
  connection_ref: "conn-1",
  provider_request_id: "req_abc.123",
  policy_version: "policy-3",
  authority_decision_ref: "dec-9",
  ev_capability_id: null,
  learned_method_version: null,
  expert_version: null,
  expected_outcome: "SUCCESS",
  observed_outcome: "PARTIAL",
  causal_parent_event_id: UUID,
  retry_of: "attempt-1",
  idempotency_key: "idem:1",
  wall_clock_utc: "2026-12-01T10:00:00.000Z",
  monotonic_ms: 12.5
};

const identity: IdentityContext = { person_id: "person-1", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-1", device_id: "dev-1", channel: "web", auth_strength: "signed" };

const ok = (v: unknown): boolean => CorrelationContextSchema.safeParse(v).success;
const omit = (o: object, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe("CorrelationContextSchema: minimum og komplett", () => {
  it("minimum er trace_id + span_id + component_id + operation (og ingenting annet kreves)", () => {
    expect(ok(MIN)).toBe(true);
    for (const key of Object.keys(MIN)) expect(ok(omit(MIN, key)), `uten ${key}`).toBe(false);
  });

  it("alle §25.2-feltene godtas samtidig", () => {
    expect(CorrelationContextSchema.safeParse(FULL).success).toBe(true);
    expect(Object.keys(FULL)).toHaveLength(37);
    expect(Object.keys(CorrelationContextSchema.innerType().shape)).toHaveLength(37);
  });

  it(".strict(): et ukjent felt (innhold, prompt, nyttelast, hemmelighet) er en feil, ikke en stille utvidelse", () => {
    for (const extra of ["message", "content", "prompt", "payload", "text", "email", "token", "secret", "input", "output"]) expect(ok({ ...MIN, [extra]: "x" }), extra).toBe(false);
  });

  it("de reserverte feltene (ev_capability_id, learned_method_version, expert_version) er nullable og kan utelates", () => {
    for (const key of ["ev_capability_id", "learned_method_version", "expert_version"]) {
      expect(ok({ ...MIN, [key]: null }), `${key}=null`).toBe(true);
      expect(ok({ ...MIN, [key]: "cap-1.2" }), `${key}=id`).toBe(true);
      expect(ok({ ...MIN, [key]: "has space" }), `${key}=ugyldig`).toBe(false);
      expect(ok({ ...MIN, [key]: 5 }), `${key}=tall`).toBe(false);
    }
  });
});

describe("ID-trygge felt: aldri innhold", () => {
  const ID_FIELDS = [
    "task_id", "job_id", "session_id", "run_id", "tenant_id", "person_id", "deploy_id", "config_version", "model_provider", "model_version", "routing_policy", "tool", "connector",
    "connection_ref", "provider_request_id", "policy_version", "authority_decision_ref", "ev_capability_id", "learned_method_version", "expert_version", "retry_of", "idempotency_key"
  ] as const;

  it.each(ID_FIELDS.map((f) => [f] as const))("%s: alfabetet er [A-Za-z0-9._:-] og lengden 1-128", (field) => {
    for (const good of ["a", "A1._:-x", "x".repeat(128)]) expect(ok({ ...MIN, [field]: good }), `${field}=${good.slice(0, 12)}`).toBe(true);
    const mail = ["person", "example.invalid"].join("@");
    for (const bad of ["", "has space", "a/b", mail, "https://example.invalid/x", "line\nbreak", "tab\there", "quote\"d", "semi;colon", "comma,sep", "eq=ual", "x".repeat(129), "ø", "<tag>"]) {
      expect(ok({ ...MIN, [field]: bad }), `${field}=${JSON.stringify(bad).slice(0, 30)}`).toBe(false);
    }
  });

  it("en hemmelighetsformet verdi i et ID-felt avvises ikke av alfabetet alene, men aldri som fritekst: lange verdier, mellomrom og = er avvist", () => {
    const named = ["PASSWORD", "hunter2hunter2"].join("=");
    expect(ok({ ...MIN, tool: named })).toBe(false);
    expect(ok({ ...MIN, tool: `Bearer ${"a".repeat(30)}` })).toBe(false);
  });

  it("memory_space_id er en av de sju kjente (enum), environment er en kort liten-bokstav-etikett", () => {
    for (const space of ["personal", "business", "project", "health", "home", "guest", "shared"]) expect(ok({ ...MIN, memory_space_id: space }), space).toBe(true);
    for (const bad of ["Personal", "work", "", "personal ", "all"]) expect(ok({ ...MIN, memory_space_id: bad }), bad).toBe(false);
    for (const good of ["local", "production", "staging-2", "dev_1"]) expect(ok({ ...MIN, environment: good }), good).toBe(true);
    for (const bad of ["Local", "1local", "", "a".repeat(33), "has space"]) expect(ok({ ...MIN, environment: bad }), bad).toBe(false);
  });
});

describe("spor-felt", () => {
  it("trace_id: 32 små heksadesimale tegn, ikke alle-null; span_id/parent_span_id: 16", () => {
    for (const bad of ["0".repeat(32), TRACE.toUpperCase(), TRACE.slice(1), `${TRACE}0`, "z".repeat(32), ""]) expect(ok({ ...MIN, trace_id: bad }), `trace ${bad.slice(0, 8)}`).toBe(false);
    for (const bad of ["0".repeat(16), SPAN.toUpperCase(), SPAN.slice(1), `${SPAN}0`, "z".repeat(16), ""]) {
      expect(ok({ ...MIN, span_id: bad }), `span ${bad.slice(0, 8)}`).toBe(false);
      expect(ok({ ...MIN, parent_span_id: bad }), `parent ${bad.slice(0, 8)}`).toBe(false);
    }
    expect(ok({ ...MIN, parent_span_id: "00f067aa0ba902b7" })).toBe(true);
  });

  it("parent_span_id kan ikke være lik span_id (et spenn er ikke sin egen forelder)", () => {
    expect(ok({ ...MIN, parent_span_id: SPAN })).toBe(false);
  });

  it("trace_flags: to små heksadesimale tegn", () => {
    for (const good of ["00", "01", "ff"]) expect(ok({ ...MIN, trace_flags: good })).toBe(true);
    for (const bad of ["1", "001", "0F", "gg", ""]) expect(ok({ ...MIN, trace_flags: bad })).toBe(false);
  });
});

describe("component_id, operation, error_code", () => {
  it("component_id følger programindeksens format (bevisst kopi: identisk mønster som i programindeksen)", () => {
    expect(CORRELATION_COMPONENT_ID_FORMAT.source).toBe(COMPONENT_ID.source);
    expect(CORRELATION_COMPONENT_ID_FORMAT.flags).toBe(COMPONENT_ID.flags);
  });

  it("hver komponent-id i programindeksen er en gyldig component_id her, og formatet avviser det indeksen avviser", () => {
    const dir = join(ROOT, "config/program/components");
    const ids = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { component_id: string }).component_id);
    expect(ids.length).toBeGreaterThanOrEqual(76);
    for (const id of ids) expect(ok({ ...MIN, component_id: id }), id).toBe(true);
    for (const bad of ["core", "Core.policy", "core.Policy", "core.policy.", ".core.policy", "core..policy", "core.-policy", "core.policy-", "core.poli cy", "1core.policy", "core/policy", "core.policy\n", "", `core.${"a".repeat(64)}`]) {
      expect(ok({ ...MIN, component_id: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it("operation: små bokstaver, tall og understrek i punktum-adskilte ledd (stabil identitet, aldri fritekst)", () => {
    for (const good of ["execute", "tool.execute", "db.insert_event", "model.generate.stream", "a1.b2_c3"]) expect(ok({ ...MIN, operation: good }), good).toBe(true);
    for (const bad of ["", "Tool.execute", "tool execute", "tool.", ".tool", "tool..x", "tool-execute", "1tool", "tool.execute\n", `a${".b".repeat(40)}`, "x".repeat(65)]) expect(ok({ ...MIN, operation: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("error_code må finnes i feilkode-registeret (alle 85+ koder godtas, ukjente og formfeil avvises)", () => {
    expect(ERROR_CODE_DEFS.length).toBeGreaterThanOrEqual(85);
    for (const def of ERROR_CODE_DEFS) expect(ok({ ...MIN, error_code: def.code }), def.code).toBe(true);
    for (const bad of ["SECURITY.NOT_A_CODE", "security.prompt_injection", "SECURITY", "constructor", "__proto__", "toString", "", "AUTH_TENANT.POLICY_DENY ", "AUTH_TENANT.policy_deny", 42]) {
      expect(ok({ ...MIN, error_code: bad }), String(bad)).toBe(false);
    }
  });
});

describe("utfall, tid og kjeding", () => {
  it("expected_outcome/observed_outcome: nøyaktig SUCCESS | FAILED | PARTIAL | UNKNOWN", () => {
    expect([...CORRELATION_OUTCOMES]).toEqual(["SUCCESS", "FAILED", "PARTIAL", "UNKNOWN"]);
    for (const v of CORRELATION_OUTCOMES) {
      expect(ok({ ...MIN, expected_outcome: v, observed_outcome: v })).toBe(true);
    }
    for (const bad of ["success", "SUCCEEDED", "ABORTED", "OK", "", "UNKNOWN "]) {
      expect(ok({ ...MIN, expected_outcome: bad }), bad).toBe(false);
      expect(ok({ ...MIN, observed_outcome: bad }), bad).toBe(false);
    }
  });

  it("wall_clock_utc er ISO-8601 i UTC (Z); monotonic_ms er et endelig tall >= 0", () => {
    expect(ok({ ...MIN, wall_clock_utc: "2026-12-01T10:00:00Z" })).toBe(true);
    expect(ok({ ...MIN, wall_clock_utc: "2026-12-01T10:00:00.123Z" })).toBe(true);
    for (const bad of ["2026-12-01T10:00:00+01:00", "2026-12-01", "2026-12-01 10:00:00", "yesterday", "2026-13-01T10:00:00Z", ""]) expect(ok({ ...MIN, wall_clock_utc: bad }), bad).toBe(false);
    for (const good of [0, 1, 12.5, 86_400_000]) expect(ok({ ...MIN, monotonic_ms: good }), String(good)).toBe(true);
    for (const bad of [-1, -0.001, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) expect(ok({ ...MIN, monotonic_ms: bad }), String(bad)).toBe(false);
  });

  it("build_commit er en git-SHA (7-40 små heksadesimale tegn); causal_parent_event_id er en uuid", () => {
    for (const good of ["abcdef0", "a".repeat(40)]) expect(ok({ ...MIN, build_commit: good })).toBe(true);
    for (const bad of ["abcdef", "a".repeat(41), "ABCDEF0", "ghijklm", ""]) expect(ok({ ...MIN, build_commit: bad }), bad).toBe(false);
    expect(ok({ ...MIN, causal_parent_event_id: UUID })).toBe(true);
    for (const bad of ["not-a-uuid", "", "3f2b8c1e5d4a4e7b9a100c2d3e4f5a6b", `${UUID}0`]) expect(ok({ ...MIN, causal_parent_event_id: bad }), bad).toBe(false);
  });
});

describe("buildCorrelationContext: scope fra serveren, aldri fra klienten", () => {
  it("tenant/person/rom/økt kommer fra IdentityContext og miljøet fra serverens egne fakta", () => {
    const ctx = buildCorrelationContext(identity, { ...MIN }, { environment: "production" });
    expect(ctx).toMatchObject({ tenant_id: "tenant-a", person_id: "person-1", memory_space_id: "personal", session_id: "sess-1", environment: "production", ...MIN });
    expect(CorrelationContextSchema.safeParse(ctx).success).toBe(true);
  });

  it("miljø utelates når serveren ikke oppgir noe", () => {
    expect(buildCorrelationContext(identity, { ...MIN })).not.toHaveProperty("environment");
  });

  it.each(["tenant_id", "person_id", "memory_space_id", "environment", "session_id"] as const)("klienten kan ikke oppgi %s (heller ikke samme verdi som serverens): hele kallet avvises", (field) => {
    const same: Record<string, string> = { tenant_id: "tenant-a", person_id: "person-1", memory_space_id: "personal", environment: "production", session_id: "sess-1" };
    for (const value of [same[field] as string, "tenant-b"]) {
      expect(() => buildCorrelationContext(identity, { ...MIN, [field]: value }, { environment: "production" }), `${field}=${value}`).toThrow(CorrelationError);
    }
  });

  it("CorrelationInputSchema har ingen scope-felt (kun det klienten/kallsted-koden kan oppgi)", () => {
    for (const scope of ["tenant_id", "person_id", "memory_space_id", "environment", "session_id"]) {
      expect(Object.keys(CorrelationInputSchema.shape)).not.toContain(scope);
    }
    expect(Object.keys(CorrelationInputSchema.shape)).toEqual(expect.arrayContaining(["trace_id", "span_id", "component_id", "operation", "task_id", "error_code"]));
  });

  it("en ugyldig identitet eller et ugyldig serverfakta avvises (ingen kontekst uten gyldig scope)", () => {
    const bad = (patch: Record<string, unknown>) => () => buildCorrelationContext({ ...identity, ...patch } as IdentityContext, { ...MIN });
    expect(bad({ tenant_id: "" })).toThrow(CorrelationError);
    expect(bad({ tenant_id: "has space" })).toThrow(CorrelationError);
    expect(bad({ person_id: "a/b" })).toThrow(CorrelationError);
    expect(bad({ memory_space_id: "work" })).toThrow(CorrelationError);
    expect(bad({ session_id: "" })).toThrow(CorrelationError);
    expect(() => buildCorrelationContext(identity, { ...MIN }, { environment: "Prod Env" })).toThrow(CorrelationError);
    expect(() => buildCorrelationContext(null as unknown as IdentityContext, { ...MIN })).toThrow(CorrelationError);
  });

  it("feilen bærer kun stier og koder, aldri verdien som ble avvist", () => {
    const secretish = ["tok", "en=", "ABCD".repeat(10)].join("");
    try {
      buildCorrelationContext(identity, { ...MIN, operation: secretish, tenant_id: "tenant-b" });
      expect.fail("skulle kastet");
    } catch (e) {
      expect(e).toBeInstanceOf(CorrelationError);
      const err = e as CorrelationError;
      expect(err.reason).toBe("invalid_input");
      expect(err.issues.some((i) => i.path === "operation")).toBe(true);
      expect(err.issues.some((i) => i.path === "tenant_id" || i.path === "")).toBe(true);
      expect(JSON.stringify({ message: err.message, issues: err.issues })).not.toContain(secretish);
      expect(JSON.stringify({ message: err.message, issues: err.issues })).not.toContain("tenant-b");
    }
  });

  it("FIKS-RUNDE 1 (L4/C05): et FIENDTLIG nøkkelnavn ekkoes aldri i feilstien; kun navn som ser ut som et feltnavn (små bokstaver, tall, understrek, maks 40 tegn) vises, alt annet blir `(ukjent felt)`", () => {
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const hostile = [token, "a".repeat(41), "Has-Upper", "with space", "dot.ted", "ølbjørn", "1starts_with_digit", "line\nbreak", "kebab-case", "UPPER", "_lead", ""];
    const unknownKey = (build: () => unknown): CorrelationError => {
      try {
        build();
      } catch (e) {
        if (e instanceof CorrelationError) return e;
        throw e;
      }
      throw new Error("forventet CorrelationError");
    };
    for (const key of hostile) {
      // alle tre veiene feilen kan komme fra: klientens input (strict), serverfakta (strict) og den sammensatte konteksten
      const fromInput = unknownKey(() => buildCorrelationContext(identity, { ...MIN, [key]: 1 }));
      const fromServer = unknownKey(() => buildCorrelationContext(identity, { ...MIN }, { environment: "local", [key]: 1 } as never));
      for (const err of [fromInput, fromServer]) {
        expect(err.issues, JSON.stringify(key)).toContainEqual({ path: "(ukjent felt)", code: "unrecognized_key" });
        if (key !== "") expect(JSON.stringify({ message: err.message, issues: err.issues }), JSON.stringify(key)).not.toContain(JSON.stringify(key).slice(1, -1));
      }
    }
    // et vanlig feltnavn vises (feilen er til å forstå), og grensen er nøyaktig 40 tegn
    expect(unknownKey(() => buildCorrelationContext(identity, { ...MIN, extra_field: 1 })).issues).toContainEqual({ path: "extra_field", code: "unrecognized_key" });
    expect(unknownKey(() => buildCorrelationContext(identity, { ...MIN, ["a".repeat(40)]: 1 })).issues).toContainEqual({ path: "a".repeat(40), code: "unrecognized_key" });
    expect(unknownKey(() => buildCorrelationContext(identity, { ...MIN, a: 1 })).issues).toContainEqual({ path: "a", code: "unrecognized_key" });
    expect(unknownKey(() => buildCorrelationContext(identity, { ...MIN }, { environment: "local", extra_field: 1 } as never)).issues).toContainEqual({ path: "extra_field", code: "unrecognized_key" });
  });

  it("manglende minimum i input gir en feil (trace_id, span_id, component_id, operation er påkrevd)", () => {
    for (const key of Object.keys(MIN)) expect(() => buildCorrelationContext(identity, omit(MIN, key)), key).toThrow(CorrelationError);
  });

  it("endrer ikke input eller identitet", () => {
    const input = Object.freeze({ ...MIN });
    const id = Object.freeze({ ...identity });
    expect(() => buildCorrelationContext(id, input, { environment: "local" })).not.toThrow();
    expect(input).toEqual(MIN);
  });
});

describe("correlationToTraceparent", () => {
  it("setter sammen en traceparent av konteksten (flagg bevares, standard 01) som kan leses tilbake", () => {
    const header = correlationToTraceparent({ ...MIN, trace_flags: "03" });
    expect(parseTraceparent(header)).toEqual({ ok: true, value: { version: "00", trace_id: TRACE, span_id: SPAN, flags: "03" } });
    expect(correlationToTraceparent(MIN)).toBe(`00-${TRACE}-${SPAN}-01`);
  });
});

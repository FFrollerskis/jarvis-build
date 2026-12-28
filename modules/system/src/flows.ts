import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { FLOWS_JSON_PATH, PROFILES_DIR } from "./paths.ts";

/**
 * Flytregisteret (`config/system/flows.json`): ÉN rad per systemflyt, validert her. En rad med `status: "tested"` har en testfil under
 * `modules/system/test/flows/**` som kaller `defineFlow("<id>")`; `planned` kan bare gå ned (se test/guard/flows.guard.test.ts).
 * Unntak: en `planned`-rad med `partialProof: true` har en testfil som beviser den delen som ER koblet; raden teller fortsatt som ikke testet.
 */

/** Forkortelsene fra flytmatrisen: hvilke ytre grenser flyten trenger en fake for (en fake finnes først når vendor-filen finnes). `WS` = websøk (WP-SYS9: Brave). */
export const FLOW_FAKE_IDS = [
  "M", "TG", "GM", "GH", "HA", "ST", "VP", "NE", "WA", "SL", "TW", "TL", "INF", "IDP", "DK", "STT", "TTS", "ADS", "CAM", "DAV", "BR", "HB", "CLK", "BIN", "HMAC", "RADAR", "WS"
] as const;

export const FLOW_PROFILES = ["baseline", "voice", "full"] as const;
export const FLOW_STATUSES = ["tested", "planned", "blocked_external"] as const;

/** `NAVN` eller `NAVN=verdi`: navnet må stå i `SERVICE_ENV` for api eller worker (vakten sjekker det). */
const FLAG_ENTRY = /^[A-Z][A-Z0-9_]*(=[A-Za-z0-9_.:,-]+)?$/;

export const FlowRowSchema = z
  .object({
    id: z.string().regex(/^[A-Z]{2}-\d{2}$/),
    title: z.string().min(12).max(240),
    priority: z.enum(["P1", "P2", "P3"]),
    profile: z.enum(FLOW_PROFILES),
    flagsOn: z.array(z.string().regex(FLAG_ENTRY)),
    fakes: z.array(z.enum(FLOW_FAKE_IDS)),
    /** Klasse D-handling i flyten (kun deterministisk håndhevelse): flyten MÅ ha en negativ test. */
    classD: z.boolean(),
    /** Flyten har en negativ test (avvist/nektet vei), registrert med `flow.negative(...)`. */
    negative: z.boolean(),
    /** Flyten har en kryss-tenant-probe (A ser aldri B), registrert med `flow.tenantProbe(...)`; false krever en forklaring i `note`. */
    tenantProbe: z.boolean(),
    status: z.enum(FLOW_STATUSES),
    /** Delbevis: raden er `planned` (radtittelen dekker mer enn det som er koblet), men flytfilen for den koblede delen finnes og kjører. `note` MÅ si hva som mangler. */
    partialProof: z.literal(true).optional(),
    note: z.string().min(8).max(240).optional()
  })
  .strict();

export type FlowRow = z.infer<typeof FlowRowSchema>;

export const FlowsFileSchema = z
  .object({
    schema_version: z.literal("1.0.0"),
    flows: z.array(FlowRowSchema).min(1)
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const row of file.flows) {
      if (seen.has(row.id)) ctx.addIssue({ code: "custom", message: `duplicate_flow_id:${row.id}` });
      seen.add(row.id);
      if (row.classD && !row.negative) ctx.addIssue({ code: "custom", message: `class_d_without_negative:${row.id}` });
      if (!row.tenantProbe && (row.note === undefined || row.note.length === 0)) ctx.addIssue({ code: "custom", message: `no_tenant_probe_without_note:${row.id}` });
      if (row.status === "blocked_external" && (row.note === undefined || row.note.length === 0)) ctx.addIssue({ code: "custom", message: `blocked_without_reason:${row.id}` });
      if (row.partialProof && row.status !== "planned") ctx.addIssue({ code: "custom", message: `partial_proof_only_planned:${row.id}` });
      if (row.partialProof && (row.note === undefined || row.note.length === 0)) ctx.addIssue({ code: "custom", message: `partial_proof_without_note:${row.id}` });
      if ((row.status === "tested" || row.partialProof) && !existsSync(join(PROFILES_DIR, `${row.profile}.env`))) ctx.addIssue({ code: "custom", message: `tested_flow_profile_missing:${row.id}:${row.profile}` });
    }
  });

export type FlowsFile = z.infer<typeof FlowsFileSchema>;

export function parseFlows(text: string): FlowsFile {
  return FlowsFileSchema.parse(JSON.parse(text));
}

export function loadFlows(file = FLOWS_JSON_PATH): FlowsFile {
  return parseFlows(readFileSync(file, "utf8"));
}

/** Flaggnavnet i en `flagsOn`-oppføring (uten `=verdi`). */
export function flagName(entry: string): string {
  const eq = entry.indexOf("=");
  return eq === -1 ? entry : entry.slice(0, eq);
}

// ---- kjøretid: flytens tester registrerer seg selv, og forpliktelsene teller kun BESTÅTTE tester ----------------------------------------

export type FlowTestFn = () => unknown | Promise<unknown>;
export type FlowKind = "step" | "negative" | "tenantProbe";

/**
 * Det flytkjøretiden trenger av testløperen. Standard er vitest (`vitestRunner`); vaktene prøver kjøretiden mot en falsk løper, så ingen test
 * registreres inne i en annen test.
 */
export interface FlowRunner {
  /** Registrerer en test i gjeldende suite. */
  test(name: string, fn: () => Promise<void>, timeoutMs?: number): void;
  /** Kalles ETTER hver test i filen med testens navn og endelige tilstand (`pass`/`fail`/`skip`...). */
  onTestResult(listener: (name: string, state: string | undefined) => void): void;
  /** `expect.hasAssertions()` for testen som kjører nå: en test uten en eneste påstand feiler. */
  hasAssertions(): void;
}

export const vitestRunner: FlowRunner = {
  test: (name, fn, timeoutMs) => {
    if (timeoutMs === undefined) it(name, fn);
    else it(name, fn, timeoutMs);
  },
  onTestResult: (listener) => {
    afterEach(({ task }) => {
      listener(task.name, task.result?.state);
    });
  },
  hasAssertions: () => {
    expect.hasAssertions();
  }
};

export interface FlowTestResult {
  readonly name: string;
  readonly kind: FlowKind;
  readonly passed: boolean;
}

export interface FlowDefinition {
  readonly id: string;
  readonly row: FlowRow;
  /** Registrerer et vanlig steg (testnavn `<id> <navn>`). Testen MÅ inneholde minst én påstand (`expect.hasAssertions()`). */
  step(name: string, fn: FlowTestFn, timeoutMs?: number): void;
  /** Registrerer en negativ test (avvist/nektet vei; testnavn `<id> [negativ] <navn>`). Dekker forpliktelsen først når testen BESTÅR. */
  negative(name: string, fn: FlowTestFn, timeoutMs?: number): void;
  /** Registrerer kryss-tenant-proben (A ser aldri B; testnavn `<id> [tenant-probe] <navn>`). Dekker forpliktelsen først når testen BESTÅR. */
  tenantProbe(name: string, fn: FlowTestFn, timeoutMs?: number): void;
  /** Kalles fra `afterAll`: kaster hvis raden krever en negativ test/tenant-probe som ikke BESTO, eller noen registrert test ikke bestod. */
  assertObligations(): void;
  /** Alle registrerte tester med utfall (for vakter og selvkontrollen). */
  results(): readonly FlowTestResult[];
}

const PREFIX: Readonly<Record<FlowKind, string>> = { step: "", negative: "[negativ] ", tenantProbe: "[tenant-probe] " };

/**
 * Selve flytkjøretiden for én rad: testene registreres HER (ikke i flytfilen), hver kjører `expect.hasAssertions()` først, og forpliktelsene
 * (negativ test, tenant-probe) regnes som dekket kun når en slik test faktisk BESTO (talt i `afterEach`, ikke ved at funksjonen ble kalt).
 */
export function createFlow(row: FlowRow, runner: FlowRunner = vitestRunner): FlowDefinition {
  const id = row.id;
  const tests = new Map<string, { kind: FlowKind; passed: boolean }>();
  runner.onTestResult((name, state) => {
    const test = tests.get(name);
    if (test !== undefined && state === "pass") test.passed = true;
  });
  const register = (kind: FlowKind, name: string, fn: FlowTestFn, timeoutMs?: number): void => {
    if (typeof fn !== "function") throw new Error(`flow_test_needs_function:${id}:${name}`);
    const fullName = `${id} ${PREFIX[kind]}${name}`;
    if (tests.has(fullName)) throw new Error(`flow_test_name_duplicate:${fullName}`);
    tests.set(fullName, { kind, passed: false });
    runner.test(
      fullName,
      async () => {
        runner.hasAssertions();
        await fn();
      },
      timeoutMs
    );
  };
  return {
    id,
    row,
    step: (name, fn, timeoutMs) => register("step", name, fn, timeoutMs),
    negative: (name, fn, timeoutMs) => register("negative", name, fn, timeoutMs),
    tenantProbe: (name, fn, timeoutMs) => register("tenantProbe", name, fn, timeoutMs),
    results: () => [...tests].map(([name, test]) => ({ name, kind: test.kind, passed: test.passed })),
    assertObligations() {
      const all = [...tests.values()];
      const passedOf = (kind: FlowKind): boolean => all.some((test) => test.kind === kind && test.passed);
      const missing: string[] = [];
      if (all.length === 0) missing.push("ingen steg");
      if (all.length > 0 && !all.some((test) => test.passed)) missing.push("ingen bestått test");
      if (row.negative && !passedOf("negative")) missing.push("negativ test mangler");
      if (row.tenantProbe && !passedOf("tenantProbe")) missing.push("tenant-probe mangler");
      const notPassed = [...tests].filter(([, test]) => !test.passed).map(([name]) => name);
      if (notPassed.length > 0) missing.push(`ikke bestått: ${notPassed.join(" | ")}`);
      if (missing.length > 0) throw new Error(`flow_obligations_missing:${id}:${missing.join(",")}`);
    }
  };
}

const definedIds = new Set<string>();

/**
 * Hver flytfil starter med `const flow = defineFlow("<id>")`. Raden MÅ finnes i registeret med `status: "tested"` (eller `planned` med
 * `partialProof`); en fil kan ikke definere andre `planned`/`blocked_external`-flyter, og samme id kan ikke defineres to ganger.
 * Forpliktelsene (`negative`, `tenantProbe`) følger raden.
 */
export function defineFlow(id: string, rows: FlowsFile = loadFlows(), runner: FlowRunner = vitestRunner): FlowDefinition {
  const row = rows.flows.find((r) => r.id === id);
  if (row === undefined) throw new Error(`flow_not_registered:${id}`);
  if (row.status !== "tested" && !(row.status === "planned" && row.partialProof)) throw new Error(`flow_not_marked_tested:${id}:${row.status}`);
  if (definedIds.has(id)) throw new Error(`flow_defined_twice:${id}`);
  definedIds.add(id);
  return createFlow(row, runner);
}

/**
 * Raden til harnessens selvkontroll (`test/flows/core/sys-selfcheck.flow.test.ts`): ikke en rad i flytmatrisen (matrisen er planens flyter og er
 * lukket), men en egen, navngitt gruppe som vakten fester seg til. Den har alltid negative tester og en tenant-probe (positive kontroller).
 */
export const SELF_CHECK_ROW: FlowRow = {
  id: "SELF-CHECK",
  title: "Harnessens selvkontroll: sluttkontrollen finner ekte feil, egress, hemmeligheter og brutt isolasjon",
  priority: "P1",
  profile: "baseline",
  flagsOn: [],
  fakes: [],
  classD: false,
  negative: true,
  tenantProbe: true,
  status: "tested"
};

export function defineSelfCheck(runner: FlowRunner = vitestRunner): FlowDefinition {
  if (definedIds.has(SELF_CHECK_ROW.id)) throw new Error(`flow_defined_twice:${SELF_CHECK_ROW.id}`);
  definedIds.add(SELF_CHECK_ROW.id);
  return createFlow(SELF_CHECK_ROW, runner);
}

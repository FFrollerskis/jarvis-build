import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FLOWS_JSON_PATH, PROFILES_DIR } from "./paths.ts";

/**
 * Flytregisteret (`config/system/flows.json`): ÉN rad per systemflyt, validert her. En rad med `status: "tested"` har en testfil under
 * `modules/system/test/flows/**` som kaller `defineFlow("<id>")`; `planned` kan bare gå ned (se test/guard/flows.guard.test.ts).
 */

/** Forkortelsene fra flytmatrisen: hvilke ytre grenser flyten trenger en fake for (en fake finnes først når vendor-filen finnes). */
export const FLOW_FAKE_IDS = [
  "M", "TG", "GM", "GH", "HA", "ST", "VP", "NE", "WA", "SL", "TW", "TL", "INF", "IDP", "DK", "STT", "TTS", "ADS", "CAM", "DAV", "BR", "HB", "CLK", "BIN", "HMAC", "RADAR"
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
      if (row.status === "tested" && !existsSync(join(PROFILES_DIR, `${row.profile}.env`))) ctx.addIssue({ code: "custom", message: `tested_flow_profile_missing:${row.id}:${row.profile}` });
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

interface Declared {
  negative: number;
  tenantProbe: number;
  steps: number;
}

export interface FlowDefinition {
  readonly id: string;
  readonly row: FlowRow;
  /** Testnavn for et vanlig steg: `<id> <navn>`. */
  step(name: string): string;
  /** Testnavn for en negativ test (avvist/nektet vei). Registrerer at forpliktelsen er dekket. */
  negative(name: string): string;
  /** Testnavn for kryss-tenant-proben (A ser aldri B). Registrerer at forpliktelsen er dekket. */
  tenantProbe(name: string): string;
  /** Kalles fra `afterAll`: kaster hvis raden krever en negativ test/tenant-probe som aldri ble deklarert, eller flyten ikke har noe steg. */
  assertObligations(): void;
}

const definedIds = new Set<string>();

/**
 * Hver flytfil starter med `const flow = defineFlow("<id>")`. Raden MÅ finnes i registeret med `status: "tested"`; en fil kan ikke definere
 * en flyt som er `planned`/`blocked_external`, og samme id kan ikke defineres to ganger. Forpliktelsene (`negative`, `tenantProbe`) følger raden.
 */
export function defineFlow(id: string, rows: FlowsFile = loadFlows()): FlowDefinition {
  const row = rows.flows.find((r) => r.id === id);
  if (row === undefined) throw new Error(`flow_not_registered:${id}`);
  if (row.status !== "tested") throw new Error(`flow_not_marked_tested:${id}:${row.status}`);
  if (definedIds.has(id)) throw new Error(`flow_defined_twice:${id}`);
  definedIds.add(id);
  const declared: Declared = { negative: 0, tenantProbe: 0, steps: 0 };
  return {
    id,
    row,
    step(name) {
      declared.steps += 1;
      return `${id} ${name}`;
    },
    negative(name) {
      declared.negative += 1;
      return `${id} [negativ] ${name}`;
    },
    tenantProbe(name) {
      declared.tenantProbe += 1;
      return `${id} [tenant-probe] ${name}`;
    },
    assertObligations() {
      const missing: string[] = [];
      if (declared.steps === 0) missing.push("ingen steg");
      if (row.negative && declared.negative === 0) missing.push("negativ test mangler");
      if (row.tenantProbe && declared.tenantProbe === 0) missing.push("tenant-probe mangler");
      if (missing.length > 0) throw new Error(`flow_obligations_missing:${id}:${missing.join(",")}`);
    }
  };
}

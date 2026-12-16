// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import type pg from "pg";
import { MemorySpaceSchema, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import { findErasureRequest, withTenantTransaction, writeAudit } from "@jarvis/core";
import { buildErasurePlanView, erasureScopeView, scopeSummary, type ErasurePlanView, type ErasureScope, type ErasureService } from "@jarvis/erasure";
import type { MemoryExport, MemoryExportScope, MemoryJsonExporter } from "@jarvis/memory";

/**
 * WP-H3 (JARVIS-060): eierens EKSPORT og SLETTING av minne - tjenesten bak `POST /owner/memory-data` (`memory-data-routes.ts`). DORMANT: `main.ts` bygger den KUN med `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on`; uten flagget finnes
 * verken tjenesten eller ruten (404, identisk med main). Ruten er ALDRI et modellverktøy og går ikke gjennom `ToolGateway` (slettingen må ikke lagre en kopi av innholdet i `tool_executions.before_state`, DATA_ERASURE §7).
 *
 * Tre handlinger, alle mot identitetens EGEN tenant (omfanget kommer fra grantet, aldri fra kroppen):
 *  - `export`: strukturert JSON i svaret (`MemoryJsonExporter`, ingen fil på disk). Revisjonsraden `memory_data.exported` (kun tellere) skrives FØR dataene returneres; kan den ikke skrives, returneres ingenting (fail-closed).
 *  - `erasure_plan`: tørrkjøring (`ErasureService.previewErasure`, kun tellinger) + fast katalog over det som beholdes og hvorfor + `plan_digest`. Skriver ingenting.
 *  - `erase`: utfører slettingen KUN når `confirm === true` OG `confirm_plan_digest` er NØYAKTIG digesten til en FERSK plan (en blind `confirm: true` er ikke nok, og endret data mellom plan og bekreftelse gir `plan_changed`).
 *    Klasse D håndheves av `ErasureService` selv (`PolicyGateway.authorize`: kill switch, frys, suveren eier eller signert godkjenning) - ruten legger til eier + signert enhet (step-up) FØR dette. `idempotency_key` fra klienten
 *    gir en stabil, tenant-skopet kvitterings-id (`erasure_requests`): samme nøkkel igjen gir den LAGREDE kvitteringen uten ny sletting; en samtidig lik forespørsel avvises (`request_in_progress`) av en Postgres-advisory-lås, slik at to
 *    kall aldri kolliderer i kvitteringsradens primærnøkkel (`failErasureRequest` ville ellers kunne snu en fullført kvittering til «feilet»). Revisjon: `memory_data.erase_requested` (før), `memory_data.erase_completed|erase_failed` (etter) - kun tellere og koder.
 */

export const MEMORY_DATA_SCOPE_KINDS = ["person", "tenant", "memory_space"] as const;
export type MemoryDataScopeKind = (typeof MEMORY_DATA_SCOPE_KINDS)[number];

export interface MemoryDataScopeInput {
  kind: MemoryDataScopeKind;
  /** Kun for `memory_space`. */
  space?: string;
}

export type MemoryDataResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; reason?: string; plan?: ErasurePlanView };

export interface MemoryDataServiceDeps {
  pool: pg.Pool;
  exporter: Pick<MemoryJsonExporter, "export">;
  erasure: Pick<ErasureService, "previewErasure" | "executeErasure">;
}

export interface MemoryDataErased {
  status: "completed";
  idempotency_key: string;
  /** `true` når en tidligere fullført kvittering ble returnert uten ny sletting. */
  idempotent_replay: boolean;
  scope: ErasurePlanView["scope"];
  record_counts: Record<string, number>;
  rows_deleted: number;
  /** Digesten til planen eieren bekreftet (kun ved en ny sletting). */
  plan_digest: string | null;
  note_no: string;
}

/** Revisjonstypene (kun tellere og koder): lest av Minne-senteret. Navnene er kontrakt mellom skriveren (her) og leseren (`control-center/memory.ts`). */
export const MEMORY_DATA_AUDIT_TYPES = {
  exported: "memory_data.exported",
  eraseRequested: "memory_data.erase_requested",
  eraseCompleted: "memory_data.erase_completed",
  eraseFailed: "memory_data.erase_failed"
} as const;

export const MEMORY_DATA_TOOL_ID = "memory_data";
/** Rutens sti (én kilde: serveren, rutefilen og kontrollsentrene viser alle denne). */
export const MEMORY_DATA_PATH = "/owner/memory-data";

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,79}$/;
export const isValidIdempotencyKey = (value: unknown): value is string => typeof value === "string" && KEY_RE.test(value);
const DIGEST_RE = /^[0-9a-f]{64}$/;
export const isValidPlanDigest = (value: unknown): value is string => typeof value === "string" && DIGEST_RE.test(value);

/** Kvitterings-id i `erasure_requests` (PRIMARY KEY på tvers av tenants): avledet av tenant + klientnøkkel, så to tenants aldri kolliderer og nøkkelen aldri avslører en annen tenants rader. */
export function memoryDataLedgerId(tenantId: string, idempotencyKey: string): string {
  return `memdata-${createHash("sha256").update(`${tenantId}|${idempotencyKey}`).digest("hex").slice(0, 40)}`;
}

function toErasureScope(identity: IdentityContext, input: MemoryDataScopeInput): ErasureScope | null {
  switch (input.kind) {
    case "person": return { type: "person", tenant_id: identity.tenant_id, person_id: identity.person_id };
    case "tenant": return { type: "tenant", tenant_id: identity.tenant_id };
    case "memory_space": {
      const space = MemorySpaceSchema.safeParse(input.space);
      return space.success ? { type: "memory_space", tenant_id: identity.tenant_id, memory_space_id: space.data } : null;
    }
    default: return null;
  }
}

function toExportScope(input: MemoryDataScopeInput): MemoryExportScope | null {
  switch (input.kind) {
    case "person": return { type: "person" };
    case "tenant": return { type: "tenant" };
    case "memory_space": {
      const space = MemorySpaceSchema.safeParse(input.space);
      return space.success ? { type: "memory_space", space: space.data as MemorySpace } : null;
    }
    default: return null;
  }
}

const sumCounts = (counts: Readonly<Record<string, unknown>>): number => Object.values(counts).reduce<number>((a, n) => a + (typeof n === "number" && Number.isFinite(n) ? n : 0), 0);

/** Innhold i kvitteringens `scope_summary` er det samme som scope-objektet: sammenlignes kanonisk (nøkler sortert) for å fange en gjenbrukt nøkkel med et annet omfang. */
function sameScopeSummary(stored: unknown, scope: ErasureScope): boolean {
  const canon = (v: unknown): string => {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
    return `{${Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`).join(",")}}`;
  };
  return canon(stored) === canon(scopeSummary(scope));
}

/** Kjører `fn` mens en Postgres-advisory-lås (sesjonsnivå, ikke-blokkerende) holdes for `key`. `null` = noen andre holder den (kalleren svarer `request_in_progress`). Låsen frigjøres alltid; kan den ikke frigjøres, kastes tilkoblingen. */
async function withRequestLock<T>(pool: pg.Pool, key: string, fn: () => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  let broken = false;
  try {
    const got = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [key]);
    if ((got.rows[0] as { ok: boolean }).ok !== true) return null;
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]).catch(() => { broken = true; });
    }
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    client.release(broken);
  }
}

export class MemoryDataService {
  /** Én eksport om gangen per prosess: en eksport leser mange rader og bygger hele svaret i minnet, så en samtidig andre (dobbeltklikk, skript i løkke) avvises i stedet for å multiplisere belastningen. */
  private exportInFlight = false;

  constructor(private readonly deps: MemoryDataServiceDeps) {}

  /** Eksporten (strukturert JSON). Revisjonsraden (kun tellere) skrives FØR dataene returneres. */
  async export(identity: IdentityContext, input: MemoryDataScopeInput, options: { includeHealth: boolean }): Promise<MemoryDataResult<MemoryExport>> {
    const scope = toExportScope(input);
    if (scope === null) return { ok: false, status: 400, error: "malformed_request", reason: "space" };
    if (scope.type === "memory_space" && scope.space === "health" && !options.includeHealth) return { ok: false, status: 400, error: "malformed_request", reason: "include_health_required" };
    if (this.exportInFlight) return { ok: false, status: 429, error: "export_in_progress" };
    this.exportInFlight = true;
    try {
      const data = await this.deps.exporter.export(identity, scope, { includeHealth: options.includeHealth });
      try {
        await this.audit(identity, MEMORY_DATA_AUDIT_TYPES.exported, "export", "A", {
          scope_type: data.scope.type, memory_space: data.scope.memory_space, include_health: options.includeHealth, contract_version: data.contract_version,
          rows_total: data.totals.rows, section_counts: Object.fromEntries(Object.entries(data.sections).map(([name, s]) => [name, s.count])), truncated_sections: data.totals.truncated_sections,
          redacted_values: data.totals.redacted_values, field_truncations: data.totals.field_truncations
        });
      } catch {
        console.error(JSON.stringify({ msg: "memory_data_export_audit_failed", tenant_id: identity.tenant_id }));
        return { ok: false, status: 503, error: "audit_unavailable" };
      }
      return { ok: true, data };
    } finally {
      this.exportInFlight = false;
    }
  }

  /** Slettplanen (tørrkjøring). Skriver ingenting. */
  async plan(identity: IdentityContext, input: MemoryDataScopeInput): Promise<MemoryDataResult<ErasurePlanView>> {
    const scope = toErasureScope(identity, input);
    if (scope === null) return { ok: false, status: 400, error: "malformed_request", reason: "space" };
    return { ok: true, data: await this.currentPlan(scope) };
  }

  async erase(identity: IdentityContext, input: MemoryDataScopeInput, params: { idempotencyKey: string; confirm: boolean; confirmPlanDigest: string | undefined }): Promise<MemoryDataResult<MemoryDataErased>> {
    const scope = toErasureScope(identity, input);
    if (scope === null) return { ok: false, status: 400, error: "malformed_request", reason: "space" };
    const ledgerId = memoryDataLedgerId(identity.tenant_id, params.idempotencyKey);
    const locked = await withRequestLock(this.deps.pool, ledgerId, async (): Promise<MemoryDataResult<MemoryDataErased>> => {
      // 1) Samme nøkkel igjen: er kvitteringen allerede fullført, returneres den (ingen ny sletting, ingen bekreftelse nødvendig - ingenting utføres).
      const existing = await withTenantTransaction(this.deps.pool, identity.tenant_id, (client) => findErasureRequest(client, identity.tenant_id, ledgerId));
      if (existing?.status === "completed") {
        if (!sameScopeSummary(existing.scope_summary, scope)) return { ok: false, status: 409, error: "idempotency_key_scope_mismatch" };
        return { ok: true, data: { status: "completed", idempotency_key: params.idempotencyKey, idempotent_replay: true, scope: erasureScopeView(scope), record_counts: existing.record_counts, rows_deleted: sumCounts(existing.record_counts), plan_digest: null, note_no: "Slettingen var allerede utført med denne nøkkelen; kvitteringen er returnert uten ny sletting." } };
      }
      // 2) FERSK plan + typet bekreftelse: det eieren bekrefter er det som slettes.
      const plan = await this.currentPlan(scope);
      if (params.confirm !== true || params.confirmPlanDigest === undefined) return { ok: false, status: 409, error: "confirmation_required", plan };
      if (params.confirmPlanDigest !== plan.plan_digest) return { ok: false, status: 409, error: "plan_changed", plan };
      // 3) Intensjonen revideres FØR noe slettes (kan raden ikke skrives, slettes ingenting).
      const base = { scope_type: scope.type, memory_space: plan.scope.memory_space, plan_digest: plan.plan_digest, ledger_id: ledgerId };
      try {
        await this.audit(identity, MEMORY_DATA_AUDIT_TYPES.eraseRequested, "erase", "D", { ...base, tables_with_rows: plan.totals.tables_with_rows, content_rows: plan.totals.content_rows, derived_rows: plan.totals.derived_rows });
      } catch {
        console.error(JSON.stringify({ msg: "memory_data_erase_audit_failed", tenant_id: identity.tenant_id }));
        return { ok: false, status: 503, error: "audit_unavailable" };
      }
      // 4) Selve slettingen: klasse D håndheves av ErasureService (PolicyGateway) - ingen godkjenning sendes (suveren eier); en annen avgjørelse enn ALLOW gir `policy_denied`.
      const result = await this.deps.erasure.executeErasure({ scope, requestId: ledgerId, identity });
      if (result.status !== "completed") {
        const denied = typeof result.error === "string" && result.error.startsWith("policy_denied:");
        await this.auditBestEffort(identity, MEMORY_DATA_AUDIT_TYPES.eraseFailed, "erase", { ...base, error_code: denied ? "policy_denied" : result.error === "cross_tenant_purge_denied" ? "cross_tenant_purge_denied" : "execution_failed" });
        return denied
          ? { ok: false, status: 403, error: "policy_denied", reason: (result.error as string).slice("policy_denied:".length).slice(0, 80) }
          : { ok: false, status: 500, error: "erasure_failed" };
      }
      await this.auditBestEffort(identity, MEMORY_DATA_AUDIT_TYPES.eraseCompleted, "erase", { ...base, idempotent_replay: result.idempotent_replay, tables: Object.keys(result.record_counts).length, rows_deleted: sumCounts(result.record_counts) });
      return {
        ok: true,
        data: {
          status: "completed", idempotency_key: params.idempotencyKey, idempotent_replay: result.idempotent_replay, scope: plan.scope, record_counts: result.record_counts, rows_deleted: sumCounts(result.record_counts), plan_digest: plan.plan_digest,
          note_no: scope.type === "memory_space" ? "Slettingen er utført. Økter og enhets-grants i området kan være slettet: logg inn på nytt hvis neste kall avvises." : "Slettingen er utført. Økter og enhets-grants kan være slettet: logg inn på nytt hvis neste kall avvises."
        }
      };
    });
    if (locked === null) return { ok: false, status: 409, error: "request_in_progress" };
    return locked;
  }

  private async currentPlan(scope: ErasureScope): Promise<ErasurePlanView> {
    return buildErasurePlanView(scope, await this.deps.erasure.previewErasure(scope));
  }

  private async audit(identity: IdentityContext, type: string, action: string, capabilityClass: "A" | "D", payload: Record<string, unknown>): Promise<void> {
    await withTenantTransaction(this.deps.pool, identity.tenant_id, (client) =>
      writeAudit(client, identity, { type, decision: "ALLOW", tool_id: MEMORY_DATA_TOOL_ID, action, capability_class: capabilityClass, payload })
    );
  }

  /** Revisjon ETTER at noe er gjort: en feil her kan ikke angre slettingen, så den logges (kun kategori) og svaret er uendret - kvitteringen i `erasure_requests` er beviset. */
  private async auditBestEffort(identity: IdentityContext, type: string, action: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.audit(identity, type, action, "D", payload);
    } catch {
      console.error(JSON.stringify({ msg: "memory_data_audit_after_failed", type, tenant_id: identity.tenant_id }));
    }
  }
}

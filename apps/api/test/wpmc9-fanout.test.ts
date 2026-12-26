import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SweepFailureCollector, type IdentityContext, type OrgRuntimeContext } from "@jarvis/contracts";
import {
  PgOrgFactsReader, SWEEP_NAMES, SWEEP_REGISTRY, createOrgRuntime, currentOrgRuntime, installOrgRuntime, isOrgRuntimeInstalled,
  type ConnectionFactsQuery, type OrgBaseFacts, type OrgFactsReader, type OrgRuntime, type OrgRuntimeSignal, type SweepConnectionFacts, type SweepName
} from "@jarvis/core";
import {
  runFinanceReconciliationForAllTenants, runFinanceSpendIntegritySweepForAllTenants, runNeonomicsSweepForAllTenants, runStripePaymentSyncForAllTenants, runVippsPaymentSyncForAllTenants,
  runWallesterSweepForAllTenants
} from "@jarvis/finance";
import { runBusinessEventSyncForAllTenants, runBusinessWeeklyBriefForAllTenants, runOpenLoopSweepForAllTenants, runScoringSweepForAllTenants } from "@jarvis/business";
import { assertSituationSweepHealthy, runSituationSweepForAllTenants } from "@jarvis/situations";
import { runConversationGraphSyncForAllTenants } from "@jarvis/conversation-graph";
import { runActionRecommendationSweepForAllTenants } from "@jarvis/growth";
import { runSupportInboxSyncForAllTenants } from "@jarvis/support";
import { runLocationRetentionSweepForAllTenants } from "@jarvis/location";
import { runHealthRetentionSweepForAllTenants } from "@jarvis/health";
import { VisionService, runVisionMaintenanceSweepForAllTenants, runVisionRetentionSweepForAllTenants, type VisionMaintenanceSummary } from "@jarvis/vision";
import {
  LocalHashEmbedding, runMemoryProfileSweepForAllTenants, runMemoryReembedSweepForAllTenants, runMemoryResensitizeSweepForAllTenants, runMemoryRetentionSweepForAllTenants, type EmbeddingProvider
} from "@jarvis/memory";
import { runLedgerReconcileForAllTenants } from "@jarvis/tool-gateway";
import { PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";
import { OutcomeRecorder } from "@jarvis/outcome-ledger/writer";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { decisionsPresent, removeDecisions, seedExpiredDecision } from "../../../modules/outcome-ledger/test/support/raw.ts";
import { PROJECTOR_SOURCE } from "../src/outcome-ledger-projector.ts";
import { runOutcomeLedgerSweepForAllTenants, type OutcomeLedgerSweepDeps } from "../src/outcome-ledger-wiring.ts";
import { buildVisionRuntime } from "../src/vision-runtime.ts";
import { productionSourceFiles, readRepoFile } from "./support/org-runtime-ast.ts";

/**
 * WP-MC9 del a (A5, A7): ADOPSJONEN i alle 24 fan-out-funksjonene, kjørt for ekte (`run*ForAllTenants` mot embedded Postgres som runtime-rollen, NOSUPERUSER/NOBYPASSRLS) med en ekte `OrgRuntime` (`createOrgRuntime` + `installOrgRuntime`).
 * Kun de ytre tjenestene (leverandørkall, modell, Telegram) er fakes; hvert fake-kall noterer tenanten og orgens kjøretidskontekst (`currentOrgRuntime()`) i det øyeblikket kroppen kjører, og sveipene som bare bruker poolen
 * observeres på pool-nivå (en pool-proxy som ser `set_config('jarvis.tenant_id', ...)`, altså at en tenant faktisk ble LEST). Runtimen selv bruker den ekte poolen og er aldri observert.
 * WP-MC9a: den 24. fan-out-funksjonen er EV11-utfallslagersveipet (`runOutcomeLedgerSweepForAllTenants`, `apps/api`). Den er et av de rene DB-sveipene og kjøres uten en eneste fake: ekte `projectTenant` (leser det ekte vekstregisteret; det er tomt her, så føringen av et avgjort eksperiment er ikke
 * med: den er bevist i `wpev11-projector-db` og `wpev11-flow-db`), ekte `runOutcomeRetention` (ekte DELETE som runtime-rollen), ekte `OutcomeRecorder` og `PgOutcomeLedgerReader`. Det eneste som er seedet er en utløpt beslutning per business-tenant (en egen superbruker-tilkobling i `replica`-modus, per kjøring,
 * fjernet etterpå): at den er slettet er beviset for at oppbevaringen kjørte for orgen, og at den står igjen er beviset for at en ekskludert org beholder sine utløpte beslutningstrær (`retention: true`).
 *
 * Fire tenanter (fast sett): A = eierkontrollert business, B = ekstern business, N = business uten profil (eierskap ukjent), P = personlig tenant (kun alle-katalogen). Hvert sveip kjøres i åtte scenarioer:
 *  - uten runtime (flagget AV): alle listede tenanter kjører, ingen kontekst, ingen revisjon;
 *  - observe: SAMME resultat som uten runtime (byte for byte), kontekst på hver kropp, `would_exclude` for de som ville blitt ekskludert;
 *  - enforce: kroppen kjører kun for de som tas med; ekskluderte får ingen resultatrad, ingen feil og en `fanout_excluded`-rad i EGEN tenant; de tretten rene org-interne sveipene gir et resultat identisk med uten runtime;
 *  - enforce/observe der B sine fakta ikke lar seg lese (fail closed: kroppen kjører aldri i enforce, feilen bokføres i sveipets EGEN feilkanal; observe endrer ikke utfallet);
 *  - enforce der B blir ekstern ETTER listingen (utdatert liste: det ANDRE håndhevingspunktet stopper kroppen, uten feil og uten resultatrad);
 *  - A6: B er ekstern og står i prosessens owner_tenants (ekskludert fra ALLE sveip, signalet sendes én gang; A, som også står der og er eierkontrollert, røres ikke).
 * Forventningene (hvilke sveip en ekstern org får, med hvilken kode) er fastlåst i TESTEN, uavhengig av avgjørelsesfunksjonen; at de også stemmer med registeret er en egen test.
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;

const A = "t-fan-a";
const B = "t-fan-b";
const N = "t-fan-n";
const P = "t-fan-p";
const BUSINESS_LIST: readonly string[] = [A, B, N];
const ALL_LIST: readonly string[] = [A, B, N, P];

/**
 * De tretten rene org-interne sveipene: en ekstern org (og en org uten profil) får dem (D-41/D-64: ingen regresjon i org-interne sveip). Fiksrunde 1 (F3): `vision-maintenance-sweep` og `memory-reembed-sweep` er med fordi en
 * LOKAL-KUN embedding ikke er modellegress (`assertLocalEmbedding`); de var `uses_model: true` i første utkast. `memory-retention-sweep` (LLM-konsolidering) er fortsatt modellegress og IKKE med.
 * WP-MC9a: `evolution-outcome-ledger-sweep` (EV11) er det trettende: kun database og lokale tjenester, ingen verktøykall, credential eller modell.
 */
const INTERNAL: ReadonlySet<string> = new Set([
  "finance-spend-integrity-sweep", "business-open-loop-sweep", "business-scoring-recalc", "growth-action-recommendation-sweep", "location-retention-sweep", "health-retention-sweep", "vision-retention-sweep",
  "vision-maintenance-sweep", "memory-resensitize-sweep", "memory-profile-sweep", "memory-reembed-sweep", "tool-ledger-reconcile", "evolution-outcome-ledger-sweep"
]);

/** Hvorfor en ekstern org IKKE får de 11 øvrige sveipene (regelrekkefølge: identitet = eier, mottaker = eier, modell, delt credential). */
const CODE_FOR_EXTERNAL: Readonly<Record<string, string>> = {
  "finance-reconcile-sweep": "external_org_owner_identity", "business-weekly-brief": "external_org_owner_identity", "situation-sweep": "external_org_owner_identity",
  "stripe-payment-sync": "external_org_shared_credential", "vipps-payment-sync": "external_org_shared_credential", "neonomics-sweep": "external_org_shared_credential", "wallester-sweep": "external_org_shared_credential",
  "business-events-sync": "external_org_shared_credential", "conversation-graph-sync": "external_org_shared_credential", "support-inbox-sync": "external_org_shared_credential",
  "memory-retention-sweep": "external_org_model_egress_unsettled"
};

const RETENTION: ReadonlySet<string> = new Set(["business-open-loop-sweep", "health-retention-sweep", "location-retention-sweep", "vision-retention-sweep", "vision-maintenance-sweep", "memory-retention-sweep", "evolution-outcome-ledger-sweep"]);

const CONNECTORS: Readonly<Record<string, readonly string[]>> = {
  "stripe-payment-sync": ["stripe"], "vipps-payment-sync": ["vipps"], "neonomics-sweep": ["neonomics"], "wallester-sweep": ["wallester"], "finance-reconcile-sweep": ["fiken"], "business-weekly-brief": ["telegram"],
  "situation-sweep": ["telegram"], "business-events-sync": ["gmail", "google_calendar"], "conversation-graph-sync": ["gmail"], "support-inbox-sync": ["gmail"]
};

const fake = <T>(partial: object): T => partial as unknown as T;

const identity = (tenantId: string): IdentityContext => ({
  person_id: "owner-fixture", tenant_id: tenantId, memory_space_id: "business", session_id: "sess-fan", device_id: "dev-fan", channel: "api", auth_strength: "active"
});

interface Hit {
  readonly tenant: string;
  readonly ctx: Readonly<OrgRuntimeContext> | undefined;
}

interface Outcome {
  /** Det sveipet returnerte (byte-sammenlignes mellom scenarioene). */
  out: unknown;
  /** Tenantene sveipet selv bokførte som feilet, i sveipets EGEN feilkanal. */
  failed: string[];
  /** Tenantene som fikk en resultatrad (der sveipet har en per-tenant-struktur). */
  rows?: string[];
  attempted?: number;
  tenants?: number;
  healthy?: boolean;
}

interface Harness {
  readonly pool: pg.Pool;
  readonly failures: SweepFailureCollector;
  hit(tenant: string): void;
  collected(): string[];
}

interface Case {
  readonly name: SweepName;
  readonly catalog: "business" | "all";
  run(h: Harness): Promise<Outcome>;
}

const uniqueSorted = (values: readonly string[]): string[] => [...new Set(values)].sort();
const tenantOfKey = (key: string): string => key.split(":")[0] ?? key;

/** En pool-proxy som melder fra hver gang en tenant faktisk blir LEST (`set_config('jarvis.tenant_id', ...)` er første steg i hver tenant-transaksjon). Alt annet går rett til den ekte poolen. */
function spyPool(real: pg.Pool, onTenant: (tenantId: string) => void): pg.Pool {
  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop === "query" && typeof value === "function") {
          return (...args: unknown[]): unknown => {
            const [text, params] = args;
            if (typeof text === "string" && text.includes("set_config('jarvis.tenant_id'") && Array.isArray(params) && typeof params[0] === "string") onTenant(params[0]);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  return new Proxy(real, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (prop === "connect" && typeof value === "function") return async (...args: unknown[]): Promise<pg.PoolClient> => wrapClient(await (value as (...a: unknown[]) => Promise<pg.PoolClient>).apply(target, args));
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

/**
 * Faktaporten med skriptede avvik: fakta som ikke lar seg lese, en tenant som er eierkontrollert FØRSTE gang den leses og ekstern senere (listen er da utdatert når iterasjonen kommer), og (`staleExternalReads`) at de første lesingene av «ekstern org i owner_tenants» ikke ser noe funn:
 * A6 er da ikke gjort når listen bygges, men gjort når hver tenant avgjøres på nytt per iterasjon (en org som ble ekstern i owner_tenants mellom listingen og iterasjonen).
 */
class ScriptedFacts implements OrgFactsReader {
  readonly calls = new Map<string, number>();
  private externalReads = 0;

  constructor(private readonly inner: OrgFactsReader, private readonly unavailable: ReadonlySet<string>, private readonly flip: string | undefined, private readonly staleExternalReads = 0) {}

  async readOrg(tenantId: string): Promise<OrgBaseFacts> {
    const n = (this.calls.get(tenantId) ?? 0) + 1;
    this.calls.set(tenantId, n);
    if (this.unavailable.has(tenantId)) throw new Error("facts_read_failed");
    if (this.flip === tenantId && n === 1) return { tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } };
    return this.inner.readOrg(tenantId);
  }

  readExternalOwnerTenants(ownerTenants: readonly string[]): Promise<readonly string[]> {
    this.externalReads += 1;
    if (this.externalReads <= this.staleExternalReads) return Promise.resolve([]);
    return this.inner.readExternalOwnerTenants(ownerTenants);
  }

  readConnections(query: ConnectionFactsQuery): Promise<SweepConnectionFacts> {
    return this.inner.readConnections(query);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// EV11-utfallslagersveipet (WP-MC9a): det eneste som er seedet er en utløpt beslutning per business-tenant
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Oppbevaringsgrensen sveipet kjøres med (gyldig område 30-3650 dager) og alderen på de seedede beslutningene (langt over grensen). */
const EV11_RETENTION_DAYS = 90;
const EV11_SEED_AGE_MS = 400 * 24 * 3600 * 1000;

interface ExpiredSeed {
  readonly id: string;
  readonly tenant: string;
}

/** En egen superbruker-tilkobling i `replica`-modus (som retensjonstesten i modulen): triggeren som stempler `recorded_at` fra DB-klokka gjelder da ikke, så en gammel rad kan settes inn og slettes uten å gå gjennom skriveporten. */
let seeder: pg.PoolClient;

/** Én utløpt beslutning (uten handlinger og observasjoner) i hver business-tenant, per kjøring: oppbevaringen sletter den kun for en org der kroppen faktisk kjørte. Selve SQL-en står i pakken (`modules/outcome-ledger/test/support/raw.ts`: importgraf-vakten tillater ikke tabellnavnet her). */
async function seedExpiredDecisions(): Promise<ExpiredSeed[]> {
  const seeds: ExpiredSeed[] = [];
  for (const tenant of BUSINESS_LIST) seeds.push({ tenant, id: await seedExpiredDecision(seeder, tenant, "business", EV11_SEED_AGE_MS) });
  return seeds;
}

async function survivingSeeds(seeds: readonly ExpiredSeed[]): Promise<ReadonlySet<string>> {
  return new Set(await decisionsPresent(seeder, seeds.map((s) => s.id)));
}

async function removeSeeds(seeds: readonly ExpiredSeed[]): Promise<void> {
  await removeDecisions(seeder, seeds.map((s) => s.id));
}

/**
 * Kjører den EKTE fan-out-funksjonen mot de seedede beslutningene. `rows` er tenantene der den utløpte beslutningen ble slettet (oppbevaringen kjørte for orgen); en policy-ekskludert org står igjen med sin.
 * Verktøy- og modellfritt: `deps` er nøyaktig de fire portene `startOutcomeLedger` bygger, bare over pool-proxyen (så hver lesing av en tenant er observert), og loggen er en no-op.
 */
async function runOutcomeLedgerSweep(h: Harness): Promise<Outcome> {
  const seeds = await seedExpiredDecisions();
  try {
    const deps: OutcomeLedgerSweepDeps = { pool: h.pool, recorder: new OutcomeRecorder(h.pool, { source: PROJECTOR_SOURCE }), reader: new PgOutcomeLedgerReader(h.pool), retentionDays: EV11_RETENTION_DAYS, log: () => undefined };
    const out = await runOutcomeLedgerSweepForAllTenants(deps, h.failures);
    const left = await survivingSeeds(seeds);
    return { out, failed: h.collected(), rows: seeds.filter((s) => !left.has(s.id)).map((s) => s.tenant).sort(), tenants: out.tenants };
  } finally {
    await removeSeeds(seeds);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// De 24 sveipene
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const noExtra = { reconciliation: {}, anomalies: {} };

const CASES: readonly Case[] = [
  {
    name: "finance-spend-integrity-sweep", catalog: "business", run: async (h) => {
      const out = await runFinanceSpendIntegritySweepForAllTenants(h.pool, fake({ runFullSweep: async (t: string) => { h.hit(t); return { marker: "spend" }; } }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "stripe-payment-sync", catalog: "business", run: async (h) => {
      const out = await runStripePaymentSyncForAllTenants(h.pool, fake({
        syncPendingStripePayments: async (t: string) => { h.hit(t); return { synced: 0, failed: 0 }; },
        runProviderAnomalyDetection: async () => ({ payment_intent_flags_added: 0, refund_flags_added: 0, flags_cleared: 0 })
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "vipps-payment-sync", catalog: "business", run: async (h) => {
      const out = await runVippsPaymentSyncForAllTenants(h.pool, fake({
        syncPendingVippsPayments: async (t: string) => { h.hit(t); return { synced: 0, failed: 0 }; },
        runVippsProviderAnomalyDetection: async () => ({ payment_intent_flags_added: 0, capture_flags_added: 0, refund_flags_added: 0, flags_cleared: 0 })
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "neonomics-sweep", catalog: "business", run: async (h) => {
      const banking = fake<Parameters<typeof runNeonomicsSweepForAllTenants>[1]>({
        listConsents: async (t: string) => { h.hit(t); return []; },
        listBankAccounts: async () => [],
        reconcileBankTransactions: async () => ({ matched_by_reference: 0, matched_by_amount_date: 0, mismatch_flagged: 0, ambiguous: 0 }),
        runBankAnomalyDetection: async () => ({ transaction_flags_added: 0, flags_cleared: 0 })
      });
      const finance = fake<Parameters<typeof runNeonomicsSweepForAllTenants>[2]>({
        syncPendingNeonomicsPayments: async () => ({ synced: 0, failed: 0 }),
        runNeonomicsProviderAnomalyDetection: async () => ({ payment_intent_flags_added: 0, flags_cleared: 0 })
      });
      const out = await runNeonomicsSweepForAllTenants(h.pool, banking, finance, h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "wallester-sweep", catalog: "business", run: async (h) => {
      const out = await runWallesterSweepForAllTenants(h.pool, fake({
        listCards: async (t: string) => { h.hit(t); return []; },
        reconcileCardTransactions: async () => noExtra.reconciliation,
        runCardAnomalyDetection: async () => noExtra.anomalies
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "finance-reconcile-sweep", catalog: "business", run: async (h) => {
      const out = await runFinanceReconciliationForAllTenants(h.pool, fake({
        reconcileFinance: async (t: string) => { h.hit(t); return { run_id: "run-fixture", checks: {}, findings_open: 0, findings_new: 0, findings_reopened: 0, findings_resolved: 0, notified: null }; },
        deliverPendingAlert: async () => ({ notified: null })
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "business-open-loop-sweep", catalog: "business", run: async (h) => {
      const out = await runOpenLoopSweepForAllTenants(h.pool, fake({ runSweep: async (t: string) => { h.hit(t); return { detected: 0, updated: 0, auto_resolved: 0 }; } }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "business-weekly-brief", catalog: "business", run: async (h) => {
      const out = await runBusinessWeeklyBriefForAllTenants(h.pool, fake({ execute: async (request: { identity: IdentityContext }) => { h.hit(request.identity.tenant_id); return { ok: true }; } }), identity);
      return { out, failed: uniqueSorted(out.errors.map(tenantOfKey)), attempted: out.attempted };
    }
  },
  {
    name: "situation-sweep", catalog: "business", run: async (h) => {
      const deps = fake<Parameters<typeof runSituationSweepForAllTenants>[1]>({
        openLoops: { listOpenLoops: async (t: string) => { h.hit(t); return []; } },
        engine: {
          evaluateCandidate: async () => undefined,
          resolveForResolvedSources: async () => 0,
          deliverPendingInformNotifications: async () => ({ delivered: 0, reconciled_from_evidence: 0, pending: 0, evidence_mismatch: 0, deferred: 0, paused: 0 }),
          autoActPending: async () => ({ attempted: 0, succeeded: 0, denied: 0, skipped: 0 })
        },
        gateway: {},
        identityFor: (t: string) => identity(t)
      });
      const out = await runSituationSweepForAllTenants(h.pool, deps);
      let healthy = true;
      try {
        assertSituationSweepHealthy(out);
      } catch {
        healthy = false;
      }
      return { out, failed: Object.entries(out).filter(([, row]) => row.errors.length > 0).map(([t]) => t).sort(), rows: Object.keys(out), healthy };
    }
  },
  {
    name: "business-events-sync", catalog: "business", run: async (h) => {
      const out = await runBusinessEventSyncForAllTenants(h.pool, fake({
        syncTenant: async (t: string) => { h.hit(t); return { gmail: { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 }, calendar: { scanned: 0, recorded: 0, unmatched: 0, ambiguous: 0 }, open_loops_reevaluated: false }; }
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "conversation-graph-sync", catalog: "business", run: async (h) => {
      const out = await runConversationGraphSyncForAllTenants(h.pool, fake({ syncGmailIdentities: async (t: string) => { h.hit(t); return { scanned: 0, linked: 0 }; } }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "business-scoring-recalc", catalog: "business", run: async (h) => {
      const out = await runScoringSweepForAllTenants(h.pool, fake({ recalculateTenant: async (t: string) => { h.hit(t); return { leads: 0, opportunities: 0 }; } }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "support-inbox-sync", catalog: "business", run: async (h) => {
      const out = await runSupportInboxSyncForAllTenants(h.pool, fake({
        ingestFromGmail: async (t: string) => { h.hit(t); return { scanned: 0, ingested: 0, ignored_not_support: 0, unmatched: 0, ambiguous: 0 }; }
      }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "growth-action-recommendation-sweep", catalog: "business", run: async (h) => {
      const out = await runActionRecommendationSweepForAllTenants(h.pool, fake({ detectAndRecommendSpendAnomalies: async (t: string) => { h.hit(t); return { detected: 0, updated: 0, superseded: 0 }; } }), h.failures);
      return { out, failed: h.collected(), rows: Object.keys(out) };
    }
  },
  {
    name: "location-retention-sweep", catalog: "all", run: async (h) => {
      const out = await runLocationRetentionSweepForAllTenants(h.pool, fake({ purgeExpiredObservations: async (t: string) => { h.hit(t); return 0; } }));
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "health-retention-sweep", catalog: "all", run: async (h) => {
      const out = await runHealthRetentionSweepForAllTenants(h.pool, fake({ purgeExpiredObservations: async (t: string) => { h.hit(t); return 0; } }));
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)), rows: Object.keys(out.purgedByTenant) };
    }
  },
  {
    name: "vision-retention-sweep", catalog: "all", run: async (h) => {
      const out = await runVisionRetentionSweepForAllTenants(h.pool, fake({ purgeExpiredObservations: async (t: string) => { h.hit(t); return 0; } }));
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "vision-maintenance-sweep", catalog: "all", run: async (h) => {
      const out = await runVisionMaintenanceSweepForAllTenants(h.pool, {
        snapshots: fake({
          purgeExpiredSnapshots: async (t: string) => { h.hit(t); return 0; },
          reapPending: async () => 0,
          reapTombstones: async () => ({ deleted: 0, failed: 0, stuck: 0 }),
          purgeStaleTempFiles: async () => ({ removed: 0, failed: 0 })
        })
      });
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "memory-retention-sweep", catalog: "all", run: async (h) => {
      const out = await runMemoryRetentionSweepForAllTenants(h.pool, fake({}), fake({ generateDaily: async () => { throw new Error("generateDaily skal ikke kalles uten kandidater"); } }));
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)), rows: uniqueSorted(Object.keys(out.consolidatedByTenant).map(tenantOfKey)) };
    }
  },
  {
    name: "memory-reembed-sweep", catalog: "all", run: async (h) => {
      const provider = fake<Parameters<typeof runMemoryReembedSweepForAllTenants>[1]>({
        model: "fixture-model", dim: 3, locality: "local", minSimilarity: 0.5,
        embed: async () => [0, 0, 0],
        embedBatch: async (texts: string[]) => texts.map(() => [0, 0, 0])
      });
      const out = await runMemoryReembedSweepForAllTenants(h.pool, provider, { maxRows: 500 });
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "memory-resensitize-sweep", catalog: "all", run: async (h) => {
      const out = await runMemoryResensitizeSweepForAllTenants(h.pool, { mode: "report" });
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "memory-profile-sweep", catalog: "all", run: async (h) => {
      const out = await runMemoryProfileSweepForAllTenants(h.pool);
      return { out, failed: uniqueSorted(out.failed.map((f) => f.tenant_id)) };
    }
  },
  {
    name: "tool-ledger-reconcile", catalog: "all", run: async (h) => {
      const out = await runLedgerReconcileForAllTenants(h.pool, { reservedTtlMinutes: 15, unverifiedTtlHours: 24 }, h.failures);
      return { out, failed: h.collected(), tenants: out.tenants };
    }
  },
  {
    // WP-MC9a: sveipregisterets rad 24 (flettet inn etter B1), uten fakes: se `runOutcomeLedgerSweep` for hva som er ekte og hva som er seedet.
    name: "evolution-outcome-ledger-sweep", catalog: "business", run: runOutcomeLedgerSweep
  }
];

/**
 * Fiksrunde 1 (F3): den LETTE vision-kjøringen går gjennom en annen vei enn den fulle (`apps/api/src/vision-runtime.ts`, `lightMaintenance()`, hvert 15. minutt fra en `setInterval`), men er SAMME fan-out-funksjon (`vision-maintenance-sweep`).
 * Her kjøres den EKTE kjøretiden (`buildVisionRuntime` med `limitedPool` og `runWithDbLimits`) mot den ekte funksjonen, med pool-proxyen som ser hvilke tenanter som LESES; sveipet er kun pakket for å fange sammendraget og valgene det ble
 * kalt med. En embedding-leverandør som teller kall viser at den lette kjøringen ikke rører embedding for NOEN org. Står utenfor `CASES` (ett tilfelle per registerrad), men kjøres gjennom de SAMME åtte scenarioene og den SAMME `verify`.
 */
const VISION_LIGHT: Case = {
  name: "vision-maintenance-sweep", catalog: "all", run: async (h) => {
    let embedCalls = 0;
    const local = new LocalHashEmbedding();
    const counting: EmbeddingProvider = {
      model: local.model, dim: local.dim, locality: "local", minSimilarity: local.minSimilarity,
      embed: async (text: string) => {
        embedCalls += 1;
        return local.embed(text);
      },
      embedBatch: async (texts: string[]) => {
        embedCalls += texts.length;
        return local.embedBatch(texts);
      }
    };
    const seen: Array<{ light?: boolean } | undefined> = [];
    const captured: { summary?: VisionMaintenanceSummary } = {};
    const runtime = buildVisionRuntime({
      pool: h.pool,
      env: { JARVIS_VISION_ENABLED: "on" } as NodeJS.ProcessEnv,
      vision: new VisionService(h.pool),
      gateway: fake({ complete: async () => { throw new Error("gateway_skal_ikke_brukes"); } }),
      memoryEmbedding: counting,
      devices: { approverFor: async () => undefined },
      ownerTenantId: A,
      secrets: { get: async () => null },
      ownerControls: { killSwitch: { isActiveDurable: async () => false }, controls: { isFrozenDurable: async () => false, isRevokedDurable: async () => false } },
      maintenance: {
        sweep: async (pool, deps, options) => {
          seen.push(options);
          captured.summary = await runVisionMaintenanceSweepForAllTenants(pool, deps, options);
          return captured.summary;
        }
      }
    });
    if (runtime === null) throw new Error("runtime_null");
    let thrown: string | undefined;
    try {
      await runtime.lightMaintenance();
    } catch (err) {
      thrown = (err as Error).message;
    } finally {
      runtime.stop();
    }
    const summary = captured.summary;
    if (summary === undefined) throw new Error("sweep_summary_missing");
    expect(seen).toEqual([{ light: true }]);
    expect(embedCalls).toBe(0);
    // `lightMaintenance()` kaster nøyaktig når sveipet bokførte feil (review B-L8): en runtime-feil (`org_facts_unavailable`) er en feil i sammendraget og dermed synlig for timeren i main.ts, aldri en stille hopp-over.
    expect(thrown).toBe(summary.failed.length > 0 ? `vision_maintenance_failed:${summary.failed.length}` : undefined);
    return { out: summary, failed: uniqueSorted(summary.failed.map((f) => f.tenant_id)) };
  }
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Scenarioer, forventninger og kjøring
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

type Mode = "legacy" | "observe" | "enforce";

interface Scenario {
  readonly id: string;
  readonly mode: Mode;
  readonly unavailable?: readonly string[];
  readonly flip?: string;
  readonly ownerTenants?: readonly string[];
  /** Antall første lesinger av «ekstern org i owner_tenants» som ikke ser noe funn (se `ScriptedFacts`). Bruk kun i de eksplisitte testene: `verify` kjenner ikke dette oppsettet. */
  readonly staleExternal?: number;
}

const SCENARIOS: readonly Scenario[] = [
  { id: "uten runtime (flagget AV): som før MC9", mode: "legacy" },
  { id: "observe: samme resultat som uten runtime, kontekst på hver kropp", mode: "observe" },
  { id: "enforce: kun de som tas med kjører, ekskluderte er hverken feil eller resultatrad", mode: "enforce" },
  { id: "enforce, B sine fakta kan ikke leses: fail closed, feilen bokføres i sveipets egen kanal", mode: "enforce", unavailable: [B] },
  { id: "observe, B sine fakta kan ikke leses: utfallet endres ikke", mode: "observe", unavailable: [B] },
  { id: "enforce, utdatert liste (B ble ekstern etter listingen): andre håndhevingspunkt", mode: "enforce", flip: B },
  { id: "enforce, A6 (B er ekstern og står i owner_tenants): ekskludert fra alle sveip", mode: "enforce", ownerTenants: [A, B] },
  { id: "observe, A6: ville blitt ekskludert, kjører likevel", mode: "observe", ownerTenants: [A, B] }
];

type Expectation = { readonly kind: "include" } | { readonly kind: "exclude"; readonly code: string } | { readonly kind: "unavailable" };

/** SLUTTAVGJØRELSEN for (sveip, tenant) i et scenario, uavhengig av avgjørelsesfunksjonen (fastlåst i testen). */
function expected(name: string, tenant: string, sc: Scenario): Expectation {
  if ((sc.unavailable ?? []).includes(tenant)) return { kind: "unavailable" };
  if (tenant === A || tenant === P) return { kind: "include" };
  if (tenant === B && (sc.ownerTenants ?? []).includes(B)) return { kind: "exclude", code: "external_tenant_in_owner_tenants" };
  if (INTERNAL.has(name)) return { kind: "include" };
  if (tenant === B) return { kind: "exclude", code: CODE_FOR_EXTERNAL[name] ?? "MANGLER_KODE" };
  return { kind: "exclude", code: "org_profile_missing" };
}

/** Avgjørelsen NÅR LISTEN bygges: den utdaterte listen har B som eierkontrollert (første lesing). */
const expectedAtListTime = (name: string, tenant: string, sc: Scenario): Expectation => (sc.flip === tenant ? { kind: "include" } : expected(name, tenant, sc));

interface AuditRow {
  tenant_id: string;
  type: string;
  decision: string;
  reason: string;
  payload: Record<string, unknown>;
  person_id: string;
}

interface Run {
  readonly outcome: Outcome;
  readonly hits: Hit[];
  readonly audit: AuditRow[];
  readonly signals: OrgRuntimeSignal[];
  readonly facts: ScriptedFacts | undefined;
}

async function maxAuditId(): Promise<string> {
  return String((await admin.query("SELECT COALESCE(max(audit_id), 0)::text AS m FROM audit_events")).rows[0].m);
}

async function auditSince(maxId: string): Promise<AuditRow[]> {
  return (await admin.query("SELECT tenant_id, type, decision, reason, payload, person_id FROM audit_events WHERE audit_id > $1::bigint AND type LIKE 'org_runtime.%' ORDER BY audit_id", [maxId])).rows;
}

function newRuntime(sc: Scenario, signals: OrgRuntimeSignal[]): { rt: ReturnType<typeof createOrgRuntime>; facts: ScriptedFacts } {
  const facts = new ScriptedFacts(new PgOrgFactsReader(app), new Set(sc.unavailable ?? []), sc.flip, sc.staleExternal);
  const rt = createOrgRuntime({
    pool: app, mode: sc.mode === "enforce" ? "enforce" : "observe", environment: "prod", ownerTenants: sc.ownerTenants ?? [], connectionsMode: "off", facts, signals: { emit: (s) => signals.push(s) },
    cacheTtlMs: sc.flip === undefined && sc.staleExternal === undefined ? 30_000 : 0, log: () => undefined
  });
  return { rt, facts };
}

async function execute(c: Case, sc: Scenario): Promise<Run> {
  const hits: Hit[] = [];
  const signals: OrgRuntimeSignal[] = [];
  const failures = new SweepFailureCollector();
  const record = (tenant: string): void => void hits.push({ tenant, ctx: currentOrgRuntime() });
  const harness: Harness = { pool: spyPool(app, record), failures, hit: record, collected: () => uniqueSorted(failures.failures.map((f) => f.tenant_id)) };
  const before = await maxAuditId();
  let release: () => void = () => undefined;
  let facts: ScriptedFacts | undefined;
  if (sc.mode !== "legacy") {
    const built = newRuntime(sc, signals);
    facts = built.facts;
    release = installOrgRuntime(built.rt);
  }
  let outcome: Outcome;
  try {
    outcome = await c.run(harness);
  } finally {
    release();
  }
  expect(isOrgRuntimeInstalled()).toBe(false);
  expect(currentOrgRuntime()).toBeUndefined();
  return { outcome, hits, audit: await auditSince(before), signals, facts };
}

/** Uten runtime er svaret FASTE sveipets gamle: kjøres kun én gang per tilfelle (de andre scenarioene sammenlignes mot det). Nøkkelen er tilfellet selv, ikke navnet: den lette vision-kjøringen har samme sveipnavn som den fulle. */
const legacyRuns = new Map<Case, Promise<Run>>();
const legacyOf = (c: Case): Promise<Run> => {
  let run = legacyRuns.get(c);
  if (run === undefined) {
    run = execute(c, { id: "legacy", mode: "legacy" });
    legacyRuns.set(c, run);
  }
  return run;
};

function verify(c: Case, sc: Scenario, run: Run, legacy: Run): void {
  const list = c.catalog === "business" ? BUSINESS_LIST : ALL_LIST;
  const final = new Map(list.map((t) => [t, expected(c.name, t, sc)]));
  const kind = (t: string): string => final.get(t)?.kind ?? "ukjent";
  const ran = (t: string): boolean => sc.mode !== "enforce" || kind(t) === "include";
  const hitTenants = uniqueSorted(run.hits.map((h) => h.tenant));

  // 1. Hvilke kropper som kjørte.
  expect(hitTenants).toEqual(list.filter(ran).sort());

  // 2. Kontekst: ingen uten runtime; ellers orgens egen, med riktig sveip, miljø, jobbklasse og kapabilitet.
  for (const hit of run.hits) {
    if (sc.mode === "legacy") {
      expect(hit.ctx).toBeUndefined();
    } else {
      expect(hit.ctx).toMatchObject({ tenant_id: hit.tenant, environment: "prod", job_class: "scheduled", job_id: c.name, capability: { sweep: c.name, connector_ids: [...(CONNECTORS[c.name] ?? [])] } });
    }
  }

  // 3. Feil i sveipets EGEN kanal: kun i enforce, kun for tenanter hvis fakta ikke kunne leses.
  const unavailable = list.filter((t) => kind(t) === "unavailable").sort();
  expect(run.outcome.failed).toEqual(sc.mode === "enforce" ? unavailable : []);
  if (run.outcome.healthy !== undefined) expect(run.outcome.healthy).toBe(sc.mode !== "enforce" || unavailable.length === 0);

  // 4. Resultatrader: alle som kjørte har en; en policy-ekskludert org har ALDRI en.
  if (run.outcome.rows !== undefined) {
    const rows = new Set(run.outcome.rows);
    for (const t of list) {
      if (ran(t)) expect(rows.has(t), `resultatrad for ${t}`).toBe(true);
      if (sc.mode === "enforce" && kind(t) === "exclude") expect(rows.has(t), `ingen resultatrad for ekskludert ${t}`).toBe(false);
    }
  }
  if (run.outcome.attempted !== undefined) expect(run.outcome.attempted).toBe(hitTenants.length);
  if (run.outcome.tenants !== undefined) {
    const excludedAtList = list.filter((t) => expectedAtListTime(c.name, t, sc).kind === "exclude").length;
    expect(run.outcome.tenants).toBe(sc.mode === "enforce" ? list.length - excludedAtList : list.length);
  }

  // 5. Revisjon: ingen uten runtime; ellers nøyaktig én rad per ekskludert org, i orgens EGEN tenant, med riktig type, avgjørelse, kode og kun de lukkede feltene.
  if (sc.mode === "legacy") {
    expect(run.audit).toEqual([]);
  } else {
    const type = sc.mode === "enforce" ? "org_runtime.fanout_excluded" : "org_runtime.would_exclude";
    const want = list.flatMap((t) => {
      const e = final.get(t);
      return e?.kind === "exclude" ? [{ tenant_id: t, code: e.code }] : [];
    });
    expect(run.audit.map((r) => ({ tenant_id: r.tenant_id, code: r.reason })).sort((x, y) => x.tenant_id.localeCompare(y.tenant_id))).toEqual(want.sort((x, y) => x.tenant_id.localeCompare(y.tenant_id)));
    for (const row of run.audit) {
      expect(row.type).toBe(type);
      expect(row.decision).toBe(sc.mode === "enforce" ? "DENY" : "ALLOW");
      expect(row.person_id).toBe("system");
      const retention = RETENTION.has(c.name);
      expect(row.payload).toMatchObject({ mode: sc.mode, sweep: c.name, code: row.reason, environment: "prod", retention });
      expect(Object.keys(row.payload).sort()).toEqual(retention ? ["code", "environment", "mode", "note", "retention", "retention_effect", "sweep"] : ["code", "environment", "mode", "retention", "sweep"]);
      if (retention) expect(row.payload["retention_effect"]).toBe(sc.mode === "enforce" ? "not_run" : "would_not_run");
    }
  }

  // 6. A6: signalet sendes ÉN gang per runtime og kun når en ekstern org står i owner_tenants.
  expect(run.signals).toEqual(sc.mode !== "legacy" && (sc.ownerTenants ?? []).includes(B) ? [{ kind: "external_tenant_in_owner_tenants", count: 1 }] : []);

  // 6b. TO håndhevingspunkter per sveip (uten cache telles hver faktalesing): en tenant som tas med leses to ganger (én gang når LISTEN bygges i `sweepTargets`, én gang per iterasjon i `inOrgRuntime`);
  // en som ekskluderes når listen bygges leses kun én gang (den står aldri i listen, så iterasjonen ser den ikke). Mangler ett av punktene i et sveip, stemmer ikke tallene.
  if (sc.flip !== undefined && run.facts !== undefined) {
    for (const t of list) {
      const wantReads = t === sc.flip || expectedAtListTime(c.name, t, sc).kind !== "exclude" ? 2 : 1;
      expect(run.facts.calls.get(t), `faktalesinger for ${t}`).toBe(wantReads);
    }
  }

  // 7. Byte-identitet: observe endrer aldri utfallet; og i enforce gir de tretten rene org-interne sveipene (uten ekskludering og uten utilgjengelige fakta) nøyaktig samme resultat som uten runtime.
  const unchanged = sc.mode === "observe" || (sc.mode === "enforce" && INTERNAL.has(c.name) && unavailable.length === 0 && sc.ownerTenants === undefined);
  if (unchanged) expect(JSON.stringify(run.outcome.out)).toBe(JSON.stringify(legacy.outcome.out));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

beforeAll(async () => {
  db = await startMc3Db("mc9fan");
  admin = db.admin;
  app = db.app;
  for (const [tenant, kind] of [[A, "business"], [B, "business"], [N, "business"], [P, "person"]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, kind]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}`, tenant, kind === "person" ? "personal" : "business"]);
  }
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('org-fan-a', $1, 'a', 'owner_controlled'), ('org-fan-b', $2, 'b', 'external')", [A, B]);
  seeder = await admin.connect();
  await seeder.query("SET session_replication_role = replica");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
}, 240_000);

afterAll(async () => {
  vi.restoreAllMocks();
  // `true`: tilkoblingen forkastes (aldri tilbake i poolen med `replica`-modus på).
  seeder?.release(true);
  await db?.stop();
});

afterEach(() => {
  expect(isOrgRuntimeInstalled()).toBe(false);
});

describe("WP-MC9 fan-out: oppsettet er det forventningene antar", () => {
  it("testen kjører som runtime-rollen (verken superbruker eller BYPASSRLS), og katalogene lister nøyaktig de fire fixturene", async () => {
    expect((await app.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    expect((await app.query("SELECT tenant_id FROM jarvis_list_business_tenant_ids(200)")).rows.map((r: { tenant_id: string }) => r.tenant_id).sort()).toEqual([...BUSINESS_LIST]);
    expect((await app.query("SELECT tenant_id FROM jarvis_list_all_tenant_ids(200)")).rows.map((r: { tenant_id: string }) => r.tenant_id).sort()).toEqual([...ALL_LIST]);
  });

  it("det finnes ett testtilfelle per registerrad og ikke flere (24), med samme katalog som registeret", () => {
    expect(CASES.map((c) => c.name).sort()).toEqual([...SWEEP_NAMES].sort());
    expect(CASES).toHaveLength(24);
    for (const c of CASES) expect(c.catalog, c.name).toBe(SWEEP_REGISTRY.get(c.name)?.catalog);
  });

  it("de fastlåste forventningene (tretten interne sveip, 11 med kode, retensjon, connectorer) stemmer med registeret og dekker alle 24 uten overlapp", () => {
    expect(INTERNAL.size).toBe(13);
    expect(Object.keys(CODE_FOR_EXTERNAL)).toHaveLength(11);
    for (const name of SWEEP_NAMES) expect(INTERNAL.has(name) !== (name in CODE_FOR_EXTERNAL), name).toBe(true);
    expect([...RETENTION].sort()).toEqual(SWEEP_NAMES.filter((n) => SWEEP_REGISTRY.get(n)?.retention === true).sort());
    for (const name of SWEEP_NAMES) expect([...(SWEEP_REGISTRY.get(name)?.connector_ids ?? [])], name).toEqual([...(CONNECTORS[name] ?? [])]);
  });
});

for (const c of CASES) {
  describe(`WP-MC9 fan-out: ${c.name} (${c.catalog}-katalogen)`, () => {
    for (const sc of SCENARIOS) {
      it(sc.id, async () => {
        const run = await execute(c, sc);
        verify(c, sc, run, await legacyOf(c));
      });
    }
  });
}

describe("WP-MC9 fan-out: vision-maintenance-sweep, LETT kjøring via kjøretiden (F3, hvert 15. minutt)", () => {
  for (const sc of SCENARIOS) {
    it(sc.id, async () => {
      const run = await execute(VISION_LIGHT, sc);
      verify(VISION_LIGHT, sc, run, await legacyOf(VISION_LIGHT));
    });
  }
});

describe("WP-MC9 fan-out: fiksrunde 1 (F3), en ekstern org får de to omklassifiserte sveipene (lokal-kun embedding er ikke modellegress) men fortsatt ikke memory-retention (LLM)", () => {
  const enforce: Scenario = { id: "f3-enforce", mode: "enforce" };
  const caseOf = (name: string): Case => CASES.find((c) => c.name === name) as Case;
  const hitTenants = (run: Run): string[] => uniqueSorted(run.hits.map((h) => h.tenant));

  it("enforce: kroppen kjører for A, B (ekstern), N (uten profil) og P i memory-reembed-sweep, vision-maintenance-sweep (full) og vision-maintenance-sweep (lett via kjøretiden), uten én revisjonsrad", async () => {
    for (const c of [caseOf("memory-reembed-sweep"), caseOf("vision-maintenance-sweep"), VISION_LIGHT]) {
      const run = await execute(c, enforce);
      expect(hitTenants(run), c.name).toEqual([A, B, N, P]);
      expect(run.audit, c.name).toEqual([]);
      expect(run.outcome.failed, c.name).toEqual([]);
      for (const hit of run.hits) expect(hit.ctx, `${c.name}: kontekst for ${hit.tenant}`).toMatchObject({ tenant_id: hit.tenant, job_id: c.name });
    }
  });

  it("enforce: memory-retention-sweep (LLM-konsolidering) kjører kun for A og P; B ekskluderes med modellkoden og N uten profil, og begge revideres i egen tenant med retensjonsteksten", async () => {
    const run = await execute(caseOf("memory-retention-sweep"), enforce);
    expect(hitTenants(run)).toEqual([A, P]);
    expect(run.audit.map((r) => `${r.tenant_id}|${r.reason}`).sort()).toEqual([`${B}|external_org_model_egress_unsettled`, `${N}|org_profile_missing`].sort());
    for (const row of run.audit) expect(row.payload).toMatchObject({ retention: true, retention_effect: "not_run", sweep: "memory-retention-sweep" });
  });

  it("observe: ingenting endres for de to omklassifiserte sveipene (ingen would_exclude-rad, hele listen kjører); memory-retention skriver would_exclude for B og N", async () => {
    const observe: Scenario = { id: "f3-observe", mode: "observe" };
    for (const c of [caseOf("memory-reembed-sweep"), caseOf("vision-maintenance-sweep"), VISION_LIGHT]) {
      const run = await execute(c, observe);
      expect(hitTenants(run), c.name).toEqual([A, B, N, P]);
      expect(run.audit, c.name).toEqual([]);
    }
    const retention = await execute(caseOf("memory-retention-sweep"), observe);
    expect(hitTenants(retention)).toEqual([A, B, N, P]);
    expect(retention.audit.map((r) => `${r.tenant_id}|${r.type}|${r.reason}`).sort()).toEqual([`${B}|org_runtime.would_exclude|external_org_model_egress_unsettled`, `${N}|org_runtime.would_exclude|org_profile_missing`].sort());
  });
});

describe("WP-MC9a fan-out: EV11-utfallslagersveipet (rad 24): oppbevaringen følger org-beslutningen, mot ekte tabeller", () => {
  const sweep = CASES.find((c) => c.name === "evolution-outcome-ledger-sweep") as Case;
  const summaryOf = (run: Run): { tenants: number; failed_tenants: number; deleted: { decisions: number } } => run.outcome.out as { tenants: number; failed_tenants: number; deleted: { decisions: number } };

  it("uten runtime og i enforce uten ekskludering: oppbevaringen kjører for alle tre, og hver sin utløpte beslutning er slettet (tre slettede, ingen feil)", async () => {
    for (const sc of [{ id: "ev11-legacy", mode: "legacy" }, { id: "ev11-enforce", mode: "enforce" }] as const) {
      const run = await execute(sweep, sc);
      expect(run.outcome.rows, sc.id).toEqual([A, B, N]);
      expect(summaryOf(run), sc.id).toMatchObject({ tenants: 3, failed_tenants: 0, deleted: { decisions: 3 } });
      expect(run.outcome.failed, sc.id).toEqual([]);
      expect(run.audit, sc.id).toEqual([]);
    }
  });

  it("enforce, A6 (B er ekstern og står i owner_tenants): B står utenfor listen og beholder sin utløpte beslutning (`retention: true`), A og N får sin slettet; revisjonsraden i B sin tenant sier at oppbevaringen ikke kjørte; B er ikke en feil", async () => {
    const run = await execute(sweep, { id: "ev11-a6-enforce", mode: "enforce", ownerTenants: [A, B] });
    expect(run.outcome.rows).toEqual([A, N]);
    expect(summaryOf(run)).toMatchObject({ tenants: 2, failed_tenants: 0, deleted: { decisions: 2 } });
    expect(run.outcome.failed).toEqual([]);
    expect(run.audit.map((r) => `${r.tenant_id}|${r.type}|${r.reason}`)).toEqual([`${B}|org_runtime.fanout_excluded|external_tenant_in_owner_tenants`]);
    expect(run.audit[0]?.payload).toMatchObject({ sweep: "evolution-outcome-ledger-sweep", retention: true, retention_effect: "not_run" });
  });

  it("observe, A6: ville blitt ekskludert, men kjører likevel (oppbevaringen sletter også B sin beslutning), og raden sier `would_not_run`", async () => {
    const run = await execute(sweep, { id: "ev11-a6-observe", mode: "observe", ownerTenants: [A, B] });
    expect(run.outcome.rows).toEqual([A, B, N]);
    expect(summaryOf(run)).toMatchObject({ tenants: 3, failed_tenants: 0, deleted: { decisions: 3 } });
    expect(run.audit.map((r) => `${r.tenant_id}|${r.type}`)).toEqual([`${B}|org_runtime.would_exclude`]);
    expect(run.audit[0]?.payload).toMatchObject({ retention: true, retention_effect: "would_not_run" });
  });

  it("enforce, B sine fakta kan ikke leses: kroppen kjører aldri for B (beslutningen står igjen), B telles som feilet (`failed_tenants` 1) og står i sveipets egen feilkanal; A og N er upåvirket", async () => {
    const run = await execute(sweep, { id: "ev11-unavailable", mode: "enforce", unavailable: [B] });
    expect(run.outcome.rows).toEqual([A, N]);
    expect(summaryOf(run)).toMatchObject({ tenants: 3, failed_tenants: 1, deleted: { decisions: 2 } });
    expect(run.outcome.failed).toEqual([B]);
    expect(run.audit).toEqual([]);
  });

  it("enforce, A6 ETTER at listen er bygd (B ble ekstern i owner_tenants mellom listingen og iterasjonen): B står i listen, men kroppen kjører aldri for B (`ran: false`); B beholder sin utløpte beslutning, er ikke en feil og telles ikke som feilet; A og N får sin slettet", async () => {
    // De to første lesingene av «ekstern org i owner_tenants» er listebyggingen (A og B står i owner_tenants): uten funn. Fra iterasjonen av gjelder det sanne: B er ekstern.
    const run = await execute(sweep, { id: "ev11-a6-stale", mode: "enforce", ownerTenants: [A, B], staleExternal: 2 });
    expect(uniqueSorted(run.hits.map((h) => h.tenant))).toEqual([A, N]);
    expect(run.outcome.rows).toEqual([A, N]);
    expect(summaryOf(run)).toMatchObject({ tenants: 3, failed_tenants: 0, deleted: { decisions: 2 } });
    expect(run.outcome.failed).toEqual([]);
    expect(run.audit.map((r) => `${r.tenant_id}|${r.type}|${r.reason}`)).toEqual([`${B}|org_runtime.fanout_excluded|external_tenant_in_owner_tenants`]);
    expect(run.audit[0]?.payload).toMatchObject({ retention: true, retention_effect: "not_run" });
    expect(run.facts?.calls.get(B)).toBe(2); // avgjort to ganger: inkludert da listen ble bygd, ekskludert i iterasjonen
  });
});

describe("WP-MC9 fan-out: RT5 (ukebriefen leser aldri en ekskludert orgs data)", () => {
  const brief = fake<Parameters<typeof runBusinessWeeklyBriefForAllTenants>[1]>({ execute: async () => ({ ok: true }) });

  it("uten runtime ser pool-proxyen lesingen av B og N (kontrollen); i enforce skjer ingen lesing av dem, og `attempted` teller kun den forsøkte orgen", async () => {
    const read: string[] = [];
    const pool = spyPool(app, (t) => read.push(t));
    const legacy = await runBusinessWeeklyBriefForAllTenants(pool, brief, identity);
    expect(uniqueSorted(read)).toEqual([A, B, N]);
    expect(legacy).toMatchObject({ attempted: 3, delivered: 3, errors: [] });
    read.length = 0;
    const { rt } = newRuntime({ id: "rt5", mode: "enforce" }, []);
    const release = installOrgRuntime(rt);
    try {
      const enforced = await runBusinessWeeklyBriefForAllTenants(pool, brief, identity);
      expect(uniqueSorted(read)).toEqual([A]);
      expect(enforced).toMatchObject({ attempted: 1, delivered: 1, errors: [] });
    } finally {
      release();
    }
  });

  it("i observe leses ALLE tre som før (observe endrer ikke utfallet), og resultatet er identisk", async () => {
    const read: string[] = [];
    const pool = spyPool(app, (t) => read.push(t));
    const legacy = await runBusinessWeeklyBriefForAllTenants(pool, brief, identity);
    read.length = 0;
    const { rt } = newRuntime({ id: "rt5-observe", mode: "observe" }, []);
    const release = installOrgRuntime(rt);
    try {
      const observed = await runBusinessWeeklyBriefForAllTenants(pool, brief, identity);
      expect(uniqueSorted(read)).toEqual([A, B, N]);
      expect(JSON.stringify(observed)).toBe(JSON.stringify(legacy));
    } finally {
      release();
    }
  });
});

describe("WP-MC9 fan-out: sammensetning (én runtime for hele prosessen)", () => {
  it("faktaene leses én gang per org på tvers av sveip (delt cache), og samme ekskludering revideres kun én gang per sveip og dag selv om sveipet kjøres to ganger", async () => {
    const signals: OrgRuntimeSignal[] = [];
    const { rt, facts } = newRuntime({ id: "sammensetning", mode: "enforce" }, signals);
    const before = await maxAuditId();
    const release = installOrgRuntime(rt);
    try {
      const by = (name: string): Case => CASES.find((c) => c.name === name) as Case;
      for (const name of ["business-weekly-brief", "business-scoring-recalc", "health-retention-sweep", "memory-profile-sweep", "business-weekly-brief", "memory-retention-sweep"]) {
        const failures = new SweepFailureCollector();
        const outcome = await by(name).run({ pool: app, failures, hit: () => undefined, collected: () => uniqueSorted(failures.failures.map((f) => f.tenant_id)) });
        expect(outcome.failed, name).toEqual([]);
      }
    } finally {
      release();
    }
    expect([...(facts?.calls ?? new Map<string, number>()).entries()].sort()).toEqual([[A, 1], [B, 1], [N, 1], [P, 1]]);
    const rows = (await auditSince(before)).map((r) => `${r.tenant_id}|${r.payload["sweep"]}|${r.reason}`).sort();
    expect(rows).toEqual([
      `${B}|business-weekly-brief|external_org_owner_identity`, `${B}|memory-retention-sweep|external_org_model_egress_unsettled`,
      `${N}|business-weekly-brief|org_profile_missing`, `${N}|memory-retention-sweep|org_profile_missing`
    ].sort());
    expect(signals).toEqual([]);
  });

  it("en kjørende kropp ser kun SIN egen org: to sveip etter hverandre under samme runtime lekker ingen kontekst mellom iterasjonene eller ut av sveipet", async () => {
    const seen: Array<{ tenant: string; ctxTenant: string | undefined; job: string | undefined }> = [];
    const { rt } = newRuntime({ id: "isolasjon", mode: "enforce" }, []);
    const release = installOrgRuntime(rt);
    try {
      await runScoringSweepForAllTenants(app, fake({ recalculateTenant: async (t: string) => { await Promise.resolve(); seen.push({ tenant: t, ctxTenant: currentOrgRuntime()?.tenant_id, job: currentOrgRuntime()?.job_id }); return { leads: 0, opportunities: 0 }; } }));
      await runActionRecommendationSweepForAllTenants(app, fake({ detectAndRecommendSpendAnomalies: async (t: string) => { await Promise.resolve(); seen.push({ tenant: t, ctxTenant: currentOrgRuntime()?.tenant_id, job: currentOrgRuntime()?.job_id }); return { detected: 0, updated: 0, superseded: 0 }; } }));
      expect(currentOrgRuntime()).toBeUndefined();
    } finally {
      release();
    }
    expect(seen).toHaveLength(6);
    for (const s of seen) expect(s.ctxTenant).toBe(s.tenant);
    expect(seen.map((s) => s.job)).toEqual(["business-scoring-recalc", "business-scoring-recalc", "business-scoring-recalc", "growth-action-recommendation-sweep", "growth-action-recommendation-sweep", "growth-action-recommendation-sweep"]);
  });
});

describe("WP-MC9 fan-out: en feil som IKKE er en runtime-feil forplanter seg som før MC9 (orgRuntimeFailure kaster videre)", () => {
  // De ti sveipene uten egen ytre try rundt kroppen. Gikk en feil ut av dem før MC9, går den ut nå også: kroken gjør aldri en gammel feil om til en bokført org-feil eller en stille hopp-over.
  const REPROPAGATING = [
    "business-open-loop-sweep", "neonomics-sweep", "wallester-sweep", "location-retention-sweep", "memory-profile-sweep", "memory-reembed-sweep", "memory-resensitize-sweep", "memory-retention-sweep",
    "vision-retention-sweep", "vision-maintenance-sweep"
  ] as const;

  it("listen er nøyaktig sveipene som kaller orgRuntimeFailure (ett kallested per sveip; et nytt kallested må føres opp her)", () => {
    let calls = 0;
    for (const file of productionSourceFiles()) {
      if (!file.startsWith("modules/") || file.startsWith("modules/core/")) continue;
      calls += (readRepoFile(file).match(/\borgRuntimeFailure\(/g) ?? []).length;
    }
    expect(calls).toBe(REPROPAGATING.length);
  });

  async function expectHookErrorEscapes(name: string): Promise<void> {
    const c = CASES.find((x) => x.name === name) as Case;
    const failures = new SweepFailureCollector();
    const broken = fake<OrgRuntime>({
      mode: "enforce",
      environment: "prod",
      plan: async (sweep: string, legacy: readonly string[]) => ({ sweep, mode: "enforce", targets: [...legacy], excluded: [], unavailable: [] }),
      admit: async () => {
        throw new Error("hook_boom");
      },
      contextFor: () => {
        throw new Error("contextFor skal ikke nås");
      }
    });
    const release = installOrgRuntime(broken);
    try {
      await expect(c.run({ pool: app, failures, hit: () => undefined, collected: () => [] })).rejects.toThrow("hook_boom");
    } finally {
      release();
    }
    expect(failures.failures).toEqual([]);
  }

  it.each(REPROPAGATING)("%s: en vanlig feil fra kroken (admit) går ut av sveipet og bokføres ikke som en runtime-feil", async (name) => {
    await expectHookErrorEscapes(name);
  });

  // WP-MC9a: EV11-sveipet har en egen ytre try (kroppen fanger sine egne feil, så hit kommer bare kroken), men fanger kun den TYPEDE runtime-feilen; `orgRuntimeFailure` kaster alt annet videre. Kallestedet står i `apps/api`, ikke i `modules/`, så det er ikke med i tellingen over.
  it("evolution-outcome-ledger-sweep: en vanlig feil fra kroken (admit) går ut av sveipet og bokføres ikke som en runtime-feil (som for de ti over)", async () => {
    await expectHookErrorEscapes("evolution-outcome-ledger-sweep");
  });
});

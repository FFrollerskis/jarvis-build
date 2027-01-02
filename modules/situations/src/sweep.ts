import type pg from "pg";
import { inOrgRuntime, listBusinessTenantIds, sweepTargets } from "@jarvis/core";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import type { BusinessOpenLoop } from "@jarvis/business";
import type { Incident } from "@jarvis/incidents";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { ANOMALY_KEY_PREFIXES } from "./anomaly-detectors.ts";
import { INFRA_DOMAIN, isActiveIncidentStatus, mapIncidentToCandidate } from "./infra-incident-bridge.ts";
import { mapOpenLoopToCandidate } from "./open-loop-bridge.ts";
import { MAX_INFORM_DELIVERIES_PER_SWEEP, SituationDetectionKeyConflictError, type SituationEngine } from "./service.ts";
import type { AutoActResult, InformDeliveryResult, SituationCandidateInput } from "./types.ts";

/**
 * UA-10 P1 AKTIVERING (D-160): den periodiske sveipen som gjør motoren
 * LEVENDE. Én syklus per (tenant, space) i FAST rekkefølge:
 *
 *   1. INGEST   - hver åpen `business_open_loop` -> `evaluateCandidate()`
 *                 via den rene broen (open-loop-bridge.ts). Idempotent:
 *                 samme loop => samme situasjon.
 *   2. RESOLVE  - situasjoner hvis kilde-loop er løst, løses.
 *   3. DELIVER  - ventende INFORM/SUGGEST-varsler leveres (evidens-først,
 *                 én per syklus-nøkkel).
 *   4. AUTO-ACT - situasjoner i `suggest` med en AKTIVERT eier-policy for
 *                 domenet -> `actOn()`. Uten policy skjer INGENTING her.
 *
 * Feilisolasjon på TRE nivåer (samme disiplin som `runOpenLoopSweepForAllTenants`):
 * én loop som kaster velter ikke resten av ingest-en, ett steg som kaster
 * velter ikke de neste stegene (tellinger + `errors[]`), og én tenant
 * velter aldri de andre.
 *
 * Tenant-katalogen leses via den DELTE, RLS-trygge `listBusinessTenantIds()`
 * (Q-27/D-65) - aldri en rå spørring mot `tenants`.
 */

/** Det minimale `OpenLoopService`-utsnittet sveipen trenger - et interface, så testene kan gi en ren fake uten embedded Postgres for orkestreringsbeviset. */
export interface OpenLoopReader {
  listOpenLoops(tenantId: string, memorySpace: MemorySpace, status: "open" | "resolved" | "all"): Promise<BusinessOpenLoop[]>;
}

/**
 * D-195 (infra-slice): det minimale `IncidentService`-utsnittet sveipen
 * trenger - SAMME "ett interface, ett fake"-mønster som `OpenLoopReader`.
 * Frivillig avhengighet på `SituationSweepDeps` (se under): en eksisterende
 * sveipe-kaller UTEN denne feltet oppfører seg BYTE-FOR-BYTE som før -
 * ingen bakoverkompatibilitetsbrist for de ~200 eksisterende testene som
 * bygger `SituationSweepDeps` uten kjennskap til infra.
 */
export interface IncidentReader {
  listIncidents(tenantId: string, memorySpace: MemorySpace, status: "all"): Promise<Incident[]>;
}

/** WP-WIRE1b: avvikskilden (kostnadshopp og stilnede jobber) for ÉN tenant, eierens. `createAnomalySource()` er den ekte; kun informasjon. */
export interface AnomalyReader {
  readonly tenantId: string;
  candidates(memorySpace: MemorySpace, nowMs: number): Promise<SituationCandidateInput[]>;
}

export interface SituationSweepDeps {
  openLoops: OpenLoopReader;
  /** D-195: FRAVÆR = infra-steget hoppes helt over (ingest OG resolve) - identisk oppførsel med sveipet FØR denne slicen. */
  incidents?: IncidentReader;
  /** WP-WIRE1b: avvikssteget kjører kun for `anomalies.tenantId`. UTELATT = uendret. */
  anomalies?: AnomalyReader;
  engine: SituationEngine;
  gateway: ToolGateway;
  /** Identiteten leveranse og auto-ACT kjører under - MÅ ha `tenant_id`/`memory_space_id` lik sveipens (motoren avviser ellers, fail-closed). */
  identity: IdentityContext;
  /**
   * WP-WIRE1b: `false` hopper over auto-ACT (steg 4) og vurderer løkker og hendelser UTEN konfidens, så de aldri går lenger enn `inform`: en forslagsstatus herfra ville andre auto-ACT-runder (signalsløperen) kunne
   * handle på. UTELATT = som før.
   */
  autoAct?: boolean;
  /**
   * WP-WIRE1b: høyst så mange løkker får sitt FØRSTE varsel i én kjøring (en løkke uten situasjon, eller med en situasjon som aldri er varslet); resten tas en senere kjøring. Lav prioritet varsles aldri og teller ikke.
   * Gjelder ikke hendelser og avvik. UTELATT = uten tak (uendret).
   */
  maxFirstNotices?: number;
  now?: () => number;
}

export interface SituationSweepResult {
  ingested: number;
  /** Kandidater som ble avvist av `evaluateCandidate()` fordi den lagrede situasjonens identitet er en annen (aldri stille overskrevet). */
  identity_conflicts: number;
  resolved_from_source: number;
  delivery: InformDeliveryResult;
  auto_act: AutoActResult;
  /** Korte, sanerte feilbeskrivelser per steg - aldri hemmeligheter/rådata. */
  errors: string[];
}

const emptyDelivery = (): InformDeliveryResult => ({ delivered: 0, reconciled_from_evidence: 0, pending: 0, evidence_mismatch: 0, deferred: 0, paused: 0 });
const emptyAutoAct = (): AutoActResult => ({ attempted: 0, succeeded: 0, denied: 0, skipped: 0 });
const describe = (err: unknown): string => (err instanceof Error ? `${err.name}:${err.message.slice(0, 120)}` : "unknown_error");
const emptyResult = (): SituationSweepResult => ({ ingested: 0, identity_conflicts: 0, resolved_from_source: 0, delivery: emptyDelivery(), auto_act: emptyAutoAct(), errors: [] });

/** WP-WIRE1b: uten auto-ACT fra sveipet vurderes kandidaten uten konfidens (motoren stopper da på `inform`). */
function informOnly(candidate: SituationCandidateInput, deps: SituationSweepDeps): SituationCandidateInput {
  if (deps.autoAct !== false) return candidate;
  const copy = { ...candidate };
  delete copy.confidence;
  return copy;
}

/** WP-WIRE1b: ville denne løkken gi eierens FØRSTE varsel om saken (teller mot `maxFirstNotices`)? */
async function isFirstNotice(tenantId: string, memorySpace: MemorySpace, deps: SituationSweepDeps, candidate: SituationCandidateInput): Promise<boolean> {
  if (candidate.priority === "low") return false;
  const existing = await deps.engine.findByDetectionKey(tenantId, memorySpace, candidate.detection_key);
  return existing === null || existing.last_notified_at === null;
}

/** WP-WIRE1b: avvikskandidatene for eierens tenant, vurdert av motoren som alle andre (INFORM, domenepause og stille-regler gjelder). Aldri resolve: en avvikssituasjon lukkes av eieren. */
async function ingestAnomalies(tenantId: string, memorySpace: MemorySpace, deps: SituationSweepDeps, result: SituationSweepResult, nowMs: number): Promise<void> {
  if (!deps.anomalies || deps.anomalies.tenantId !== tenantId) return;
  try {
    for (const candidate of await deps.anomalies.candidates(memorySpace, nowMs)) {
      try {
        await deps.engine.evaluateCandidate(tenantId, memorySpace, candidate, nowMs);
        result.ingested += 1;
      } catch (err) {
        if (err instanceof SituationDetectionKeyConflictError) {
          result.identity_conflicts += 1;
        } else {
          result.errors.push(`anomaly_ingest:${candidate.detection_key}:${describe(err)}`);
        }
      }
    }
  } catch (err) {
    result.errors.push(`anomaly:${describe(err)}`);
  }
}

/**
 * WP-WIRE1b: eierens tenant når den KUN er med for avvik (`JARVIS_SITUATION_ANOMALY` uten `JARVIS_SITUATION_OWNER_TENANT`): vurder avvikene og lever kun varslene for dem. Ingen åpne løkker, ingen hendelser,
 * ingen resolve, ingen auto-ACT.
 */
async function runAnomalyOnly(tenantId: string, memorySpace: MemorySpace, deps: SituationSweepDeps): Promise<SituationSweepResult> {
  const result = emptyResult();
  await ingestAnomalies(tenantId, memorySpace, deps, result, (deps.now ?? Date.now)());
  try {
    result.delivery = await deps.engine.deliverPendingInformNotifications(tenantId, memorySpace, deps.gateway, deps.identity, { detectionKeyPrefixes: ANOMALY_KEY_PREFIXES });
  } catch (err) {
    result.errors.push(`deliver:${describe(err)}`);
  }
  return result;
}

export async function runSituationSweep(tenantId: string, memorySpace: MemorySpace, deps: SituationSweepDeps): Promise<SituationSweepResult> {
  const result = emptyResult();
  const now = deps.now ?? Date.now;

  // 1. INGEST
  try {
    const openLoops = await deps.openLoops.listOpenLoops(tenantId, memorySpace, "open");
    let firstNotices = 0;
    for (const loop of openLoops) {
      try {
        const candidate = informOnly(mapOpenLoopToCandidate(loop), deps);
        const first = deps.maxFirstNotices !== undefined && (await isFirstNotice(tenantId, memorySpace, deps, candidate));
        if (first && firstNotices >= (deps.maxFirstNotices as number)) continue;
        await deps.engine.evaluateCandidate(tenantId, memorySpace, candidate, now());
        result.ingested += 1;
        if (first) firstNotices += 1;
      } catch (err) {
        if (err instanceof SituationDetectionKeyConflictError) {
          result.identity_conflicts += 1;
        } else {
          result.errors.push(`ingest:${loop.open_loop_id}:${describe(err)}`);
        }
      }
    }
  } catch (err) {
    result.errors.push(`ingest:${describe(err)}`);
  }

  // 2. RESOLVE
  try {
    const resolvedLoops = await deps.openLoops.listOpenLoops(tenantId, memorySpace, "resolved");
    result.resolved_from_source = await deps.engine.resolveForResolvedSources(
      tenantId,
      memorySpace,
      resolvedLoops.map((loop) => loop.open_loop_id)
    );
  } catch (err) {
    result.errors.push(`resolve:${describe(err)}`);
  }

  // 1b/2b. INFRA INGEST + RESOLVE (D-195) - kun når en `IncidentReader` er
  // gitt (se `IncidentReader` sin doc-kommentar for hvorfor dette er
  // frivillig). ÉN kildelesning dekker BEGGE steg: en feilet/kastende
  // lesning hopper eksplisitt over BÅDE ingest og resolve for denne
  // syklusen (aldri resolve mot en tom liste PGA en feilet lesning -
  // `resolveStaleForDomain()` sin doc-kommentar er eksplisitt på at DEN
  // risikoen ligger hos kalleren).
  if (deps.incidents) {
    try {
      const incidents = await deps.incidents.listIncidents(tenantId, memorySpace, "all");
      const active = incidents.filter((incident) => isActiveIncidentStatus(incident.status));
      for (const incident of active) {
        try {
          await deps.engine.evaluateCandidate(tenantId, memorySpace, informOnly(mapIncidentToCandidate(incident), deps), now());
          result.ingested += 1;
        } catch (err) {
          if (err instanceof SituationDetectionKeyConflictError) {
            result.identity_conflicts += 1;
          } else {
            result.errors.push(`infra_ingest:${incident.incident_id}:${describe(err)}`);
          }
        }
      }
      result.resolved_from_source += await deps.engine.resolveStaleForDomain(
        tenantId,
        memorySpace,
        INFRA_DOMAIN,
        active.map((incident) => mapIncidentToCandidate(incident).detection_key)
      );
    } catch (err) {
      result.errors.push(`infra:${describe(err)}`);
    }
  }

  // 1c. AVVIK (WP-WIRE1b) - kun eierens tenant, kun informasjon.
  await ingestAnomalies(tenantId, memorySpace, deps, result, now());

  // 3. DELIVER
  try {
    result.delivery = await deps.engine.deliverPendingInformNotifications(tenantId, memorySpace, deps.gateway, deps.identity);
  } catch (err) {
    result.errors.push(`deliver:${describe(err)}`);
  }

  // 4. AUTO-ACT
  if (deps.autoAct !== false) {
    try {
      result.auto_act = await deps.engine.autoActPending(tenantId, memorySpace, deps.gateway, deps.identity);
    } catch (err) {
      result.errors.push(`auto_act:${describe(err)}`);
    }
  }

  return result;
}

/**
 * Arkitekt-review runde 1 på PR #86 (5229219808, funn 3): `runSituationSweep()`
 * fanger leveranse-/auto-ACT-feil i `errors[]` og resolver normalt, og den
 * første scheduler-wiringen kastet resultatet med `.then(() => undefined)` -
 * evidensmismatch, leveransefeil eller auto-ACT-feil ble dermed bokført som
 * en vellykket daglig jobb (`scheduler_state.completed_at` satt), uten
 * varsel og uten fail-closed-signal.
 *
 * Nå: scheduler-grensen KASTER på ethvert usunt resultat. `DailyScheduler.
 * start()` kaller `markCompleted()` KUN etter at `deliver()` resolvet, så en
 * kastet feil lar dagens `scheduler_state`-rad stå med `completed_at IS NULL`
 * - en VARIG, observerbar "ikke fullført"-tilstand - og en strukturert
 * `situation_sweep_failed`-logglinje skrives for alarmering. Bevist i
 * `activation.test.ts` med en EKTE `DailyScheduler` mot embedded Postgres.
 *
 * Usunt = for minst én tenant: ikke-tom `errors[]`, `identity_conflicts > 0`
 * (en situasjon kunne ikke oppdateres - stille drift), `delivery.
 * evidence_mismatch > 0` (sikkerhetsrelevant: fremmed bevis under en
 * varsel-nøkkel), eller `delivery.pending > 0` (et varsel ble IKKE levert
 * denne syklusen). `auto_act.denied`/`skipped` er ÆRLIGE, forventede utfall
 * (eskalert situasjon / pauset domene) og teller ikke som sveipefeil.
 */
export interface SituationSweepUnhealthyTenant {
  tenant_id: string;
  errors: string[];
  identity_conflicts: number;
  evidence_mismatch: number;
  pending_deliveries: number;
}

export class SituationSweepFailedError extends Error {
  constructor(public readonly unhealthy: readonly SituationSweepUnhealthyTenant[]) {
    super(`situation_sweep_failed:${unhealthy.map((u) => u.tenant_id).join(",")}`);
    this.name = "SituationSweepFailedError";
  }
}

/** Ren funksjon: det usunne utsnittet av ett sveip-resultat, eller `null` når alt er sunt. */
export function unhealthySituationSweep(tenantId: string, result: SituationSweepResult): SituationSweepUnhealthyTenant | null {
  // WP-SYSFIX1: et nektet varsel er ulevert (`blocked`), med mindre sveipen har bokført det som bevisst (`withheld`).
  const undelivered = result.delivery.pending + (result.delivery.blocked ?? 0);
  const unhealthy =
    result.errors.length > 0 ||
    result.identity_conflicts > 0 ||
    result.delivery.evidence_mismatch > 0 ||
    undelivered > 0;
  if (!unhealthy) return null;
  return {
    tenant_id: tenantId,
    errors: [...result.errors],
    identity_conflicts: result.identity_conflicts,
    evidence_mismatch: result.delivery.evidence_mismatch,
    pending_deliveries: undelivered
  };
}

/**
 * Scheduler-grensen: kast `SituationSweepFailedError` (etter én strukturert
 * logglinje) hvis noen tenant er usunn - ellers returner stille. Brukes som
 * `.then(assertSituationSweepHealthy)` på `runSituationSweepForAllTenants()`.
 */
export function assertSituationSweepHealthy(results: Record<string, SituationSweepResult>): void {
  // WP-SYSFIX1: en bevisst sperre er en ærlig linje, ikke en feil som gjentas.
  const skipped = Object.entries(results)
    .filter(([, result]) => (result.delivery.withheld ?? 0) > 0)
    .map(([tenant_id, result]) => ({ tenant_id, notices: result.delivery.withheld }));
  if (skipped.length > 0) console.log(JSON.stringify({ msg: "situation_sweep_skipped", tenants: skipped, hint: "JARVIS_OWNER_EXTRA_TENANTS" }));
  const unhealthy: SituationSweepUnhealthyTenant[] = [];
  for (const [tenantId, result] of Object.entries(results)) {
    const item = unhealthySituationSweep(tenantId, result);
    if (item) unhealthy.push(item);
  }
  if (unhealthy.length === 0) return;
  console.error(JSON.stringify({ msg: "situation_sweep_failed", tenants: unhealthy }));
  throw new SituationSweepFailedError(unhealthy);
}

export interface SituationSweepAllDeps {
  openLoops: OpenLoopReader;
  /** D-195: samme frivillighet som `SituationSweepDeps.incidents` - se der. */
  incidents?: IncidentReader;
  engine: SituationEngine;
  gateway: ToolGateway;
  /** Bygger sveipe-identiteten for ÉN tenant - eierens identitet i sveipens space. En tenant eieren ikke er autorisert for avvises av PolicyGateway inne i `execute()` (fail-closed), aldri av en stille utelatelse her. */
  identityFor: (tenantId: string, memorySpace: MemorySpace) => IdentityContext;
  /**
   * WP-SYSFIX1: eierens suverene tenants (samme liste som gatewayens credential-binding). Et nektet eiervarsel for en tenant UTENFOR listen er bevisst (D-377, Q-54) og gjør ikke sveipen usunn. Uten listen, eller for en tenant i
   * listen, er nektelsen en feil.
   */
  ownerTenants?: readonly string[];
  /**
   * WP-WIRE1b: eierens egen person-tenant. Sveipet går over business-tenants (`jarvis_list_business_tenant_ids`), så uten denne får eieren aldri et varsel fra sveipet. UTELATT = uendret. Gis av main.ts KUN med
   * `JARVIS_SITUATION_OWNER_TENANT=on`. Legges tenanten til her (den er ikke alt en business-tenant), får den samme INFORM-vei, domenepause og stille-regler, men kandidatene vurderes uten konfidens (aldri forslag eller
   * handling), sveipet kjører aldri auto-ACT for den, og høyst `MAX_INFORM_DELIVERIES_PER_SWEEP` løkker får sitt første varsel per kjøring.
   */
  ownerTenant?: string;
  /**
   * WP-WIRE1b: deterministisk løkkedeteksjon for eierens tenant FØR ingest - samme `runSweep` som `business-open-loop-sweep` kjører for business-tenants (den går ikke over eierens tenant) - så gjorte saker lukkes og
   * ikke varsles. Kalles kun når `ownerTenant` legges til her. Feiler den, tas ingen åpne løkker inn i denne kjøringen.
   */
  detectOwnerLoops?: (tenantId: string, memorySpace: MemorySpace) => Promise<unknown>;
  /**
   * WP-WIRE1b: avvikskilden (`JARVIS_SITUATION_ANOMALY=on`). Uten `ownerTenant` går sveipet kun over business-tenants: da får kildens tenant et eget, snevert avvikssteg i SAMME daglige jobb (kun avvik og varslene for dem).
   */
  anomalies?: AnomalyReader;
  memorySpace?: MemorySpace;
  now?: () => number;
}

/** WP-WIRE1b: leseren uten åpne løkker (løste leses som før, så situasjoner fortsatt kan løses). */
const withoutOpenLoops = (reader: OpenLoopReader): OpenLoopReader => ({
  listOpenLoops: async (tenantId, memorySpace, status) => (status === "open" ? [] : reader.listOpenLoops(tenantId, memorySpace, status))
});

export async function runSituationSweepForAllTenants(pool: pg.Pool, deps: SituationSweepAllDeps): Promise<Record<string, SituationSweepResult>> {
  const memorySpace = deps.memorySpace ?? "business";
  // WP-MC9: fan-out per org. Situasjonene leveres til EIEREN med eierens identitet og kan bruke modellhjelp, så en ekstern org tas ikke med i `enforce`: den får ingen resultatrad, og
  // `assertSituationSweepHealthy` ser et friskt sveip (en policy-ekskludert org er IKKE en feil). En org uten lesbare fakta (`org_facts_unavailable`) blir stående i listen og får en feilrad under (D-442).
  // Tenanter UTENOM business-katalogen (eierens egen): tatt med for hele sveipet (`ownerTenant`) eller kun for avvik (`anomalies`). Legges inn i listen, så org-runtime-avgjørelsen gjelder dem som de andre.
  let added: string[] = [];
  const tenantIds = await sweepTargets("situation-sweep", async () => {
    const business = await listBusinessTenantIds(pool, 200);
    const extra = [deps.ownerTenant, deps.anomalies?.tenantId].filter((tenantId): tenantId is string => tenantId !== undefined && !business.includes(tenantId));
    added = [...new Set(extra)];
    return [...business, ...added];
  });
  const results: Record<string, SituationSweepResult> = {};
  for (const tenantId of tenantIds) {
    try {
      await inOrgRuntime("situation-sweep", tenantId, async () => {
        const extra = added.includes(tenantId);
        const ownerStep = extra && tenantId === deps.ownerTenant;
        let detectionError: string | undefined;
        if (ownerStep && deps.detectOwnerLoops) {
          try {
            await deps.detectOwnerLoops(tenantId, memorySpace);
          } catch (err) {
            detectionError = describe(err);
          }
        }
        const sweepDeps: SituationSweepDeps = {
          openLoops: detectionError === undefined ? deps.openLoops : withoutOpenLoops(deps.openLoops),
          ...(deps.incidents ? { incidents: deps.incidents } : {}),
          ...(deps.anomalies ? { anomalies: deps.anomalies } : {}),
          engine: deps.engine,
          gateway: deps.gateway,
          identity: deps.identityFor(tenantId, memorySpace),
          ...(extra ? { autoAct: false } : {}),
          ...(ownerStep ? { maxFirstNotices: MAX_INFORM_DELIVERIES_PER_SWEEP } : {}),
          ...(deps.now ? { now: deps.now } : {})
        };
        const swept = extra && !ownerStep ? await runAnomalyOnly(tenantId, memorySpace, sweepDeps) : await runSituationSweep(tenantId, memorySpace, sweepDeps);
        if (detectionError !== undefined) swept.errors.unshift(`detect:${detectionError}`);
        const blocked = swept.delivery.blocked ?? 0;
        if (blocked > 0 && deps.ownerTenants !== undefined && !deps.ownerTenants.includes(tenantId)) {
          delete swept.delivery.blocked;
          swept.delivery.withheld = blocked;
        }
        results[tenantId] = swept;
      });
    } catch (err) {
      // Én tenant sin sveip-feil skal aldri velte hele sveipet for andre tenants.
      results[tenantId] = {
        ingested: 0,
        identity_conflicts: 0,
        resolved_from_source: 0,
        delivery: emptyDelivery(),
        auto_act: emptyAutoAct(),
        errors: [`tenant:${describe(err)}`]
      };
    }
  }
  return results;
}

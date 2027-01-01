import type { FrozenConnectorEntry, KillSwitchState, OwnerControlState, RevokedCredentialEntry } from "@jarvis/owner-controls";
import type { SituationAutonomyPolicy } from "@jarvis/situations";
import {
  financeWithheldMarker, isFinanceConnectorId, isFinanceDerivedSituationDomain, isFinanceToolId, isKnownNonFinanceConnectorId, isKnownNonFinanceCredentialRef,
  type ConnectorStatus, type FinanceWithheldMarker
} from "@jarvis/tool-gateway";
import { OUTCOME_COST_NOTE_PREFIX } from "./slo/extended.ts";
import { composeSloReport } from "./slo/report.ts";
import type { DriftFinding, SloReport } from "./slo/types.ts";
import type { CapabilityStatus } from "./types.ts";

/**
 * WP-N1b (JARVIS-116 a, K2): RENE formingsfunksjoner som holder FINANSAVLEDET innhold tilbake fra statusverktøyene til en sky-/ukjent modell (kalt av `ExecutiveTransport`/`ExecutiveService` når den sentrale lesningen
 * `withholdFinanceFromCurrentModel()` sier ja). Ingen I/O, ingen lesing av modell eller flagg her: kallerne avgjør OM, disse avgjør HVA. Alle fail-closed: noe som ikke kan avgjøres (ikke-streng, ukjent id) regnes som finansavledet.
 * Hvert resultat får det nøytrale merket (`finance_withheld: true` + fast merknad), også når ingenting ble fjernet, så merket aldri røper om noe fantes.
 */

/**
 * `owner_control` slik en SKYmodell ser det: KUN kjente ikke-finanskoblinger og -referanser er med, og ALLE fritekst-begrunnelser (eierens egne ord, kan nevne finans) er holdt tilbake (`reason: null`). `connector_id` og `credential_ref` er FRI TEKST
 * (`owner_controls.freeze_connector`/`revoke_credential`: `z.string()`), så filteret er en TILLATELSESLISTE (fiks-runde 2, FIX-A: `isKnownNonFinanceConnectorId`/`isKnownNonFinanceCredentialRef`): en id registeret ikke kjenner som ikke-finans
 * (også `bankid`, `sparebank1`, `paypal` eller et navn uten finanspreg) er finansavledet, strengeste regel, og utelates.
 */
export interface OwnerControlStateForCloud {
  kill_switch: Omit<KillSwitchState, "reason"> & { reason: null };
  frozen_connectors: Array<Omit<FrozenConnectorEntry, "reason"> & { reason: null }>;
  revoked_credentials: Array<Omit<RevokedCredentialEntry, "reason"> & { reason: null }>;
  /** `true`: fritekst-begrunnelsene (global stopp, frysing, tilbakekall) er holdt tilbake - ukjent hva eieren har skrevet der (strengeste regel). */
  reasons_withheld: true;
}

export function shapeOwnerControlForCloud(state: OwnerControlState): OwnerControlStateForCloud {
  return {
    kill_switch: { ...state.kill_switch, reason: null },
    frozen_connectors: state.frozen_connectors.filter((f) => isKnownNonFinanceConnectorId(f.connector_id)).map((f) => ({ ...f, reason: null })),
    revoked_credentials: state.revoked_credentials.filter((r) => isKnownNonFinanceCredentialRef(r.credential_ref)).map((r) => ({ ...r, reason: null })),
    reasons_withheld: true
  };
}

/** Domenene en eier har pauset, uten finansavledede (`spend`: eieren har skrudd av økonomivarsler). */
export function shapePausedDomainsForCloud(paused: readonly string[]): string[] {
  return paused.filter((d) => !isFinanceDerivedSituationDomain(d));
}

/** Autonomi-bindinger uten de som gjelder finansdomenet (`spend`) eller et finansverktøy (verktøy-id/handling/parametre kan bære beløp og id-er). */
export function shapeAutonomyPoliciesForCloud(policies: readonly SituationAutonomyPolicy[]): SituationAutonomyPolicy[] {
  return policies.filter((p) => !isFinanceDerivedSituationDomain(p.domain) && !isFinanceToolId(p.tool_id));
}

/** `get_capability_status` uten finansverktøyene (id, handlinger, `configured`) og uten finanstilkoblingenes helse (tilstand og feildetaljer). Finansverktøy er uansett ikke brukbare for en skymodell (utførelseslåsen). */
export function shapeCapabilityStatusForCloud(status: CapabilityStatus): CapabilityStatus & FinanceWithheldMarker {
  return {
    ...status,
    chat_accessible_tools: status.chat_accessible_tools.filter((t) => !isFinanceToolId(t.tool_id) && !isFinanceConnectorId(t.tool_id)),
    connector_health: status.connector_health.filter((h) => !isFinanceToolId(h.tool_id) && !isFinanceConnectorId(h.tool_id)),
    ...(status.stopped_by_owner ? { stopped_by_owner: status.stopped_by_owner.filter((t) => !isFinanceToolId(t.tool_id) && !isFinanceConnectorId(t.tool_id)) } : {}),
    ...financeWithheldMarker()
  };
}

/** `get_connector_status` uten finanskoblingene (id, navn, credential-refs, konfigurasjon, helse). */
export function shapeConnectorsForCloud<T extends ConnectorStatus>(connectors: readonly T[]): T[] {
  return connectors.filter((c) => c.category !== "finance" && !isFinanceConnectorId(c.id));
}

/** Driftfunn med kostnad (AI-kost i øre): aldri til en sky-/ukjent modell. */
const CLOUD_DROPPED_METRICS: ReadonlySet<DriftFinding["metric"]> = new Set(["cost_per_call_ore", "cost_per_outcome_ore"]);

/**
 * SLO-rapporten uten kostnadsdriften («Kostnad per kall økte fra 3 til 6.7 øre», kost per vellykket utfall): kostfunnene utelates og rapporten KOMPONERES PÅ NYTT fra resten (sammendraget bygges av de gjenværende funnene), så teksten
 * aldri bærer en rest av kostnaden. Selve tjenestemålene (suksess, latens) har ingen kostnad og er uendret.
 */
export function shapeSloReportForCloud(report: SloReport): SloReport & FinanceWithheldMarker {
  // WP-EV2: de nye kostfunnene ut på samme måte, navn (suite) byttes mot en navnløs tekst, finansverktøy erstattes med visningen uten dem, og de kostnadsavledede «ikke målt»-linjene fjernes. Uten de nye feltene er alt uendret.
  const drift = report.drift === null ? null : {
    ...report.drift,
    findings: report.drift.findings
      .filter((f) => !CLOUD_DROPPED_METRICS.has(f.metric))
      .map((f) => {
        if (f.cloud_detail === undefined) return f;
        const { cloud_detail, ...rest } = f;
        delete rest.subject;
        return { ...rest, detail: cloud_detail };
      })
  };
  const slos = report.slos.map((s) => {
    if (s.cloud_view === undefined) return s;
    const { cloud_view, ...rest } = s;
    delete rest.subject;
    delete rest.evidence_detail;
    return { ...rest, ...cloud_view };
  });
  const not_measured = report.not_measured.filter((line) => !line.startsWith(OUTCOME_COST_NOTE_PREFIX));
  return { ...composeSloReport({ as_of: report.as_of, slos, drift, data_quality: report.data_quality, not_measured }), ...financeWithheldMarker() };
}

import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  evaluateOrgLifecycleTransition,
  orgCoolingOffElapsed,
  orgLifecycleCapabilities,
  ORG_EVIDENCE_REF_MAX,
  ORG_REASON_MAX,
  type OrgLifecycleCapabilities,
  type OrgLifecycleDenialCode,
  type OrgLifecycleFact,
  type OrgLifecycleState
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { clipRedacted } from "./secret-scan.ts";
import { writeAudit } from "./audit-writer.ts";

/**
 * WP-MC2 (HF3 §13.4, D-497): org-LIVSSYKLUSEN som tjeneste. Tilstandsmaskinen (lovlige overganger, krav, kapabiliteter) er REN logikk i `@jarvis/contracts` (`evaluateOrgLifecycleTransition`); databasen speiler den (trigger + CHECK +
 * utsatt krav om en hendelsesrad per endring, migrasjon 160). Denne filen er limet: lås raden, vurder, skriv tilstand + hendelse + audit i ÉN transaksjon.
 *
 * INGEN sletteutførelse: `deleted` er kun en REGISTRERT tilstand (med en evidensreferanse til kvitteringen fra sletting). Å koble overgangen til ErasureService (og kontrollere at kvitteringen finnes) er en senere pakke; her er
 * `evidence_ref` en attestasjon fra den som kjører overgangen, og det samme gjelder faktaene (eierbekreftelse, retensjon vurdert, ingen legal hold, connections tilbakekalt, eksport håndtert). KARENSEN er det eneste faktumet som ikke kan
 * attesteres: den BEREGNES fra databasens tidspunkt for innmeldingen i `delete_pending` (en oppgitt `cooling_off_elapsed` overstyres alltid).
 *
 * Hvem som får kjøre den: MC-2 har ingen rute. Tjenesten kjøres med en ADMIN-tilkobling av eieren selv (CLI, samme autoritet som `provision-business-tenant`); runtime-rollen har ingen UPDATE-grant på `organizations` og feiler
 * derfor med `permission denied` (minste privilegium: en grant gis av pakken som bygger en rute). Tjenesten krever IKKE at aktøren er medlem av organisasjonen: plattformeieren kan stoppe en ekstern organisasjon uten å være medlem.
 */

export type OrgLifecycleServiceDenial = OrgLifecycleDenialCode | "org_not_found" | "actor_invalid";

export interface OrgLifecycleTransitionInput {
  tenant_id: string;
  to: string;
  reason: unknown;
  facts?: unknown;
  evidence_ref?: unknown;
  /** Den som utfører overgangen (eieren). Skrives i hendelsen og audit; må finnes i `people`. */
  actor_person_id: string;
  session_id?: string;
  device_id?: string;
}

export type OrgLifecycleTransitionOutcome =
  | { ok: true; from: OrgLifecycleState; to: OrgLifecycleState; event_id: string; capabilities_after: OrgLifecycleCapabilities }
  | { ok: false; code: OrgLifecycleServiceDenial; missing_facts?: readonly OrgLifecycleFact[] };

/** Organisasjonens livssyklus-tilstand (null = ingen profil = ikke org-styrt, f.eks. en personlig tenant). Kjøres på en eksisterende transaksjonsklient under tenantens RLS-kontekst. */
export async function readOrgLifecycleState(client: pg.PoolClient, tenantId: string): Promise<string | null> {
  const result = await client.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenantId]);
  const row = result.rows[0] as { lifecycle_state: string } | undefined;
  return row === undefined ? null : row.lifecycle_state;
}

/** Skrive-porten `ToolGateway` kaller (valgfri; kun satt når `JARVIS_MC_MEMBERSHIP_V2` er på): `denied: true` stopper skrivende verktøy (klasse B-D) i en organisasjon som ikke tillater skriving. */
export type OrgWriteGateResult = { denied: false } | { denied: true; reason: string };
export type OrgWriteGate = (tenantId: string) => Promise<OrgWriteGateResult>;

/**
 * HF3 §13.4: `suspended` har «write default deny», `offboarding` er begrenset (ingen skriving), og `archived`/`delete_pending`/`deleted` har ingen runtime. En tenant UTEN profil nektes aldri (ikke org-styrt). Tilstanden leses ferskt ved HVERT
 * kall (ingen cache: en bufret «active» etter en suspendering ville vært en åpen dør). FEIL LUKKET: kan tilstanden ikke leses, nektes skriving med en egen årsak - aldri «tillat alt».
 */
export function createOrgWriteGate(pool: pg.Pool): OrgWriteGate {
  return async (tenantId: string): Promise<OrgWriteGateResult> => {
    try {
      const state = await withTenantTransaction(pool, tenantId, (client) => readOrgLifecycleState(client, tenantId));
      if (state === null) return { denied: false };
      return orgLifecycleCapabilities(state).writes_allowed ? { denied: false } : { denied: true, reason: `org_write_denied:${state.slice(0, 40)}` };
    } catch {
      return { denied: true, reason: "org_write_gate_unavailable" };
    }
  };
}

export class OrgLifecycleService {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Utfører én overgang. Raden låses (`FOR UPDATE`), så to samtidige overganger vurderes etter hverandre mot den ferske tilstanden (aldri to hendelser fra samme fra-tilstand). Et avslag endrer ingenting, men revideres (`org.lifecycle_denied`,
   * uten årsakstekst). Et vellykket skritt skriver tilstanden, ÉN hendelsesrad (aktør, årsak, evidensreferanse, de bekreftede faktaene) og én audit-rad i samme transaksjon.
   */
  async transition(input: OrgLifecycleTransitionInput): Promise<OrgLifecycleTransitionOutcome> {
    const subject = {
      tenant_id: input.tenant_id,
      person_id: input.actor_person_id,
      ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
      ...(input.device_id !== undefined ? { device_id: input.device_id } : {})
    };
    try {
      return await withTenantTransaction(this.pool, input.tenant_id, async (client): Promise<OrgLifecycleTransitionOutcome> => {
        const found = await client.query("SELECT lifecycle_state, lifecycle_changed_at, now() AS db_now FROM organizations WHERE tenant_id = $1 FOR UPDATE", [input.tenant_id]);
        const row = found.rows[0] as { lifecycle_state: string; lifecycle_changed_at: Date; db_now: Date } | undefined;
        if (row === undefined) return { ok: false, code: "org_not_found" };
        const from = row.lifecycle_state;
        const callerFacts = typeof input.facts === "object" && input.facts !== null && !Array.isArray(input.facts) ? (input.facts as Record<string, unknown>) : {};
        // Karensen kan aldri attesteres: den beregnes fra databasens egen tid (innmeldingen i delete_pending), og en oppgitt verdi overstyres.
        const facts = from === "delete_pending" && input.to === "deleted" ? { ...callerFacts, cooling_off_elapsed: orgCoolingOffElapsed(row.lifecycle_changed_at, row.db_now) } : callerFacts;
        const decision = evaluateOrgLifecycleTransition({ from, to: input.to, reason: input.reason, facts, evidence_ref: input.evidence_ref });
        if (!decision.ok) {
          await writeAudit(client, subject, {
            type: "org.lifecycle_denied",
            decision: "DENY",
            reason: decision.code,
            payload: { from: from.slice(0, 40), to: String(input.to).slice(0, 40), ...(decision.missing_facts !== undefined ? { missing_facts: [...decision.missing_facts] } : {}) }
          });
          return { ok: false, code: decision.code, ...(decision.missing_facts !== undefined ? { missing_facts: decision.missing_facts } : {}) };
        }
        const eventId = `orgev-${randomUUID()}`;
        await client.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [input.tenant_id, decision.to]);
        const attested = Object.fromEntries(decision.required_facts.map((fact) => [fact, true]));
        // WP-SEC2 K7e: `reason` er eierens FRITEKST (og `evidence_ref` en fri referanse): skann FØRST og kutt etterpå; de bekreftede faktaene er en lukket liste av `fakta: true`.
        const storedReason = clipRedacted(decision.reason, ORG_REASON_MAX);
        const storedEvidenceRef = decision.evidence_ref === undefined ? null : clipRedacted(decision.evidence_ref, ORG_EVIDENCE_REF_MAX);
        await client.query(
          `INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, evidence_ref, facts)
           VALUES ($1, $2, $3, $4, 'owner', $5, $6, $7, $8::jsonb)`,
          [eventId, input.tenant_id, decision.from, decision.to, input.actor_person_id, storedReason, storedEvidenceRef, JSON.stringify(attested)]
        );
        await writeAudit(client, subject, { type: "org.lifecycle_changed", decision: "ALLOW", reason: `${decision.from}>${decision.to}`, payload: { from: decision.from, to: decision.to, event_id: eventId } });
        return { ok: true, from: decision.from, to: decision.to, event_id: eventId, capabilities_after: decision.capabilities_after };
      });
    } catch (err) {
      // Aktøren finnes ikke i `people` (FK på hendelsesraden): hele transaksjonen er rullet tilbake (ingen tilstandsendring), og feilen er en brukerfeil, ikke en systemfeil.
      if ((err as { code?: string }).code === "23503" && /actor_person_id/.test(String((err as { constraint?: string }).constraint ?? ""))) return { ok: false, code: "actor_invalid" };
      throw err;
    }
  }
}

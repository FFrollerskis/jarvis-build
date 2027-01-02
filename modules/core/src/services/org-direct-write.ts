import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import type { OrgWriteGate, OrgWriteGateResult } from "./org-lifecycle.ts";

/**
 * WP-MC9 del d (MC2-rest, Q-112 pkt 1): skriveporten for DIREKTE skrivere, dvs. de som lagrer uten å gå gjennom ToolGateway (webhooks, chat- og minnepersistens). SAMME avgjørelse som verktøyporten (`createOrgWriteGate`):
 * en organisasjon uten skrivetilgang (suspended, offboarding, archived, delete_pending, deleted), eller en tilstand som ikke kan leses (fail closed), tar ikke imot skrivingen; en tenant uten profil er upåvirket. Lesing og
 * økter berøres ikke.
 *
 * Porten er PROSESSGLOBAL og installeres KUN av `apps/api/src/mc-membership.ts` når `JARVIS_MC_MEMBERSHIP_V2=true` (samme mønster som `setBusinessTenantCatalogFilter`): uten den er hvert kall en ren gjennomgang - ingen
 * spørring, ingen revisjonsrad, uendret oppførsel. Et avslag revideres i organisasjonens egen tenant med kun kilden (aldri nyttelast, avsender eller innhold); lykkes ikke raden, gjelder avslaget likevel.
 *
 * Inventaret over direkte skrivere (med og uten port) og ratchet-vakten: `apps/api/test/wpmc9d-direct-writers.test.ts`.
 */
export const ORG_DIRECT_WRITE_SOURCES = [
  "stripe_webhook", "vipps_webhook", "neonomics_webhook", "wallester_webhook", "product_usage_webhook", "comms_webhook", "telephony_webhook", "chat_message", "memory", "identity_profile"
] as const;
export type OrgDirectWriteSource = (typeof ORG_DIRECT_WRITE_SOURCES)[number];

export const ORG_DIRECT_WRITE_AUDIT_TYPE = "org.direct_write_denied";

/** Lukket kode (`org_write_denied`); `reason` er porten sin (`org_write_denied:<tilstand>` eller `org_write_gate_unavailable`). Webhooks svarer 503 (leverandøren prøver igjen), øvrige ruter 403 (`server.ts` avgjør på kildens `_webhook`-suffiks). */
export class OrgDirectWriteDeniedError extends Error {
  readonly code = "org_write_denied";
  constructor(readonly reason: string, readonly source: OrgDirectWriteSource) {
    super("org_write_denied");
    this.name = "OrgDirectWriteDeniedError";
  }
}

export interface OrgDirectWritePort {
  /** Brukes kun til revisjonsraden for et avslag. */
  readonly pool: pg.Pool;
  readonly gate: OrgWriteGate;
}

let installed: OrgDirectWritePort | undefined;

/** Installerer (eller fjerner, med `undefined`) porten for denne prosessen. Kalles kun av oppstarten med flagget PÅ (og av tester). */
export function setOrgDirectWritePort(port: OrgDirectWritePort | undefined): void {
  installed = port;
}

/** Uten installert port: ingenting. Ellers: kaster `OrgDirectWriteDeniedError` (med en revisjonsrad) når organisasjonen ikke har skrivetilgang. Kalles FØR første skriving. */
export async function assertOrgDirectWrite(tenantId: string, source: OrgDirectWriteSource): Promise<void> {
  const port = installed;
  if (port === undefined) return;
  let verdict: OrgWriteGateResult;
  try {
    verdict = await port.gate(tenantId);
  } catch {
    verdict = { denied: true, reason: "org_write_gate_unavailable" };
  }
  if (!verdict.denied) return;
  const reason = verdict.reason;
  try {
    await withTenantTransaction(port.pool, tenantId, (client) =>
      writeAudit(client, { tenant_id: tenantId, person_id: "system" }, { type: ORG_DIRECT_WRITE_AUDIT_TYPE, decision: "DENY", reason, payload: { source } }));
  } catch {
    console.error(JSON.stringify({ msg: "org_direct_write_audit_failed", source }));
  }
  throw new OrgDirectWriteDeniedError(reason, source);
}

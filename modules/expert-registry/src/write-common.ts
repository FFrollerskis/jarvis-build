import type pg from "pg";
import { writeAudit } from "@jarvis/core";
import { RegistryError, isDriverError, isRegistryError, mapDatabaseError, type RegistryErrorCode } from "./errors.ts";
import { inRegistryTx } from "./store.ts";
import { actorMetaOf, assertTenantId, type ActorInput } from "./validate.ts";

/**
 * WP-EX0b del b: felles ramme for skrivestiene. En avvisning er alltid et lukket objekt (kode + lukket detail-token), og hver avvisning gir en revisjonsrad (best effort) med KUN koder og tellere. Programmeringsfeil (ikke `RegistryError` og ikke en
 * databasefeil) kastes videre. Revisjonsraden har aldri innsendt tekst, pakketekst, godkjenning eller databasens melding.
 */
export class Denial extends RegistryError {
  constructor(code: RegistryErrorCode, detail?: string, readonly extra: Readonly<Record<string, unknown>> = {}) {
    super(code, detail);
  }
}

export interface Denied {
  readonly ok: false;
  readonly code: RegistryErrorCode;
  readonly detail: string | null;
}

export interface DenialAudit {
  readonly type: string;
  readonly action: string;
  readonly capability_class: "A" | "B" | "D";
  /** Lukkede tellere og id-er som hører til forespørselen (aldri innsendt tekst). */
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface WriteRequestBase extends ActorInput {
  readonly tenant_id: string;
  readonly dry_run?: boolean;
}

const VERSION_ID = /^exv1_[a-f0-9]{64}$/;

/** Versjonen en nektrad gjelder: KUN når id-en har det faste mønsteret (ellers utelates den; innsendt tekst havner aldri i revisjonen). */
export const versionPayload = (versionId: unknown): Record<string, unknown> => (typeof versionId === "string" && VERSION_ID.test(versionId) ? { version_id: versionId } : {});

export async function runWrite<T>(pool: pg.Pool, request: WriteRequestBase, audit: DenialAudit, fn: () => Promise<T>): Promise<T | Denied> {
  let denied: RegistryError;
  try {
    return await fn();
  } catch (error) {
    const mapped = isDriverError(error) ? mapDatabaseError(error) : error;
    if (!isRegistryError(mapped)) throw error;
    denied = mapped;
  }
  if (request.dry_run !== true) await auditDenial(pool, request, audit, denied);
  return { ok: false, code: denied.code, detail: denied.detail };
}

async function auditDenial(pool: pg.Pool, request: WriteRequestBase, audit: DenialAudit, denied: RegistryError): Promise<void> {
  try {
    assertTenantId(request.tenant_id);
    actorMetaOf(request);
    const extra = denied instanceof Denial ? denied.extra : {};
    await inRegistryTx(pool, request.tenant_id, ["personal", "business"], async (client) => {
      await writeAudit(
        client,
        { tenant_id: request.tenant_id, person_id: request.person_id },
        {
          type: audit.type,
          decision: "deny",
          reason: denied.code,
          tool_id: "expertise",
          action: audit.action,
          capability_class: audit.capability_class,
          payload: { code: denied.code, detail: denied.detail, ...(audit.payload ?? {}), ...extra }
        }
      );
    });
  } catch {
    /* revisjonen av en avvisning er best effort og skjuler aldri avvisningen */
  }
}

import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  COMPANY_LOCK_AUDIT_TYPES,
  approvalPromptView,
  evaluateApprovalPromptGuard,
  normalizeSecurityTier,
  promptParametersHash,
  thresholdsFor,
  type ApprovalPromptDenialCode,
  type ApprovalPromptPath,
  type ApprovalPromptView,
  type JsonValue
} from "@jarvis/contracts";
import { writeAudit } from "./audit-writer.ts";
import type { CompanyLockService } from "./company-lock-service.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV5, §3.4, K4): ANTI-MFA-FATIGUE. `ApprovalPromptLedger` registrerer hvert godkjenningsprompt til en godkjenner (`approval_prompt_events`, append-only) og er en vakt FØR prompten: en ny agent-/modellinitiert bekreftelse nektes når godkjenneren alt har fått
 * for mange prompts i vinduet (`approval_prompt_rate_limited`), eller når et AVVIST eller ubesvart utløpt prompt for SAMME (tenant, godkjenner, verktøy, handling) ikke er kjølt ned (`approval_prompt_suppressed`). Nedkjølingen er BEVISST uavhengig av `parameters_hash` (fiks-runde 1, B-M3): en agent som endrer en irrelevant nøkkel i
 * parametrene for å få en ny hash omgår aldri nedkjølingen; det er (godkjenner, verktøy, handling) som hviler, ikke den ene parameterkombinasjonen. Kun en menneskeinitiert sti (eierens egen autentiserte
 * forespørsel, `requestPending`) kan sende et avvist prompt på nytt og er aldri nektet (D-41: et menneske kan alltid spørre seg selv). Dette er IKKE en ny godkjenningsregel (MC-7s avgjørelseslogikk er uendret): vakten kjører før en bekreftelse opprettes, og den påvirker aldri en eksisterende.
 *
 * Alt skjer på kallerens transaksjon (`...On(client, ...)`): vaktens lesing, kortet og ledger-raden committer eller ruller tilbake sammen. Per godkjenner serialiseres vakten med en rådgivende transaksjonslås, så parallelle prompts ikke kan snike seg forbi taket.
 * Tiden for vinduene er DATABASENS klokke (`clock_timestamp()`), med en valgfri injisert klokke (`clock`) for test; radene stemples alltid av databasen (en klient kan aldri bakdatere et prompt). Aldri parametre, beløp, mottakere eller hemmeligheter i ledgeren: kun id-er, faste koder
 * og SHA-256 av parametrene (SAMME hash godkjenningene binder). `enforce` nekter; `observe` skriver bevisene (rate_limited/suppressed-rader og revisjon med `decision = ALLOW`) men slipper prompten gjennom og kan aldri endre en avgjørelse (best effort i et savepoint).
 */

export interface PromptCall {
  readonly tool_id: string;
  readonly action: string;
  readonly parameters: Record<string, JsonValue>;
}

export interface PromptWho {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id?: string | null | undefined;
  readonly session_id?: string | null | undefined;
}

export type PromptAdmission = { readonly ok: true } | { readonly ok: false; readonly code: ApprovalPromptDenialCode };
export type PromptOutcomeKind = "approved" | "rejected" | "expired";

/** Porten `ConfirmationStore` kaller (valgfri; uten den er butikken NØYAKTIG som før). Implementert av `PgApprovalPromptLedger`. */
export interface PromptGuardPort {
  /** Vakten FØR et nytt prompt opprettes. `human` nektes aldri. `ok: false` betyr at kalleren IKKE skal opprette noe. */
  admitOn(client: pg.PoolClient, call: PromptCall, who: PromptWho, path: ApprovalPromptPath): Promise<PromptAdmission>;
  /** Registrerer at kortet er utstedt (samme transaksjon som INSERT-en av kortet). */
  issuedOn(client: pg.PoolClient, call: PromptCall, who: PromptWho, path: ApprovalPromptPath, issued: { readonly confirmation_id: string; readonly expires_at: Date }): Promise<void>;
  /** Registrerer utfallet av et utstedt prompt (høyst ett utfall per prompt; et kort utstedt før ledgeren ble slått på har ingen rad og ignoreres). */
  outcomeOn(client: pg.PoolClient, tenantId: string, confirmationId: string, kind: PromptOutcomeKind): Promise<void>;
  /** Visningsformen (organisasjon, handling, mål, beløp og valuta; aldri råparametre) kortet får additivt i `summary.approval`. */
  viewOf(call: PromptCall, who: PromptWho): ApprovalPromptView;
}

export interface ApprovalPromptLedgerOptions {
  /** Lock-tjenesten gir modus (observe/enforce), tier/policy-lesingen og signalmottakeren: ÉN flagg, ÉN policy, ÉN mottaker. */
  readonly lock: CompanyLockService;
  /** Injisert klokke (ms) for test. Standard: databasens `clock_timestamp()`. */
  readonly clock?: (() => number) | undefined;
}

const FACTS_SQL = `WITH win AS (SELECT COALESCE(to_timestamp($6::double precision / 1000.0), clock_timestamp()) AS now_at),
issued AS (
  SELECT count(*)::int AS n
    FROM approval_prompt_events e, win
   WHERE e.tenant_id = $1 AND e.approver_person_id = $2 AND e.kind = 'issued' AND e.at > win.now_at - make_interval(secs => $5::int)
),
latest AS (
  SELECT i.tenant_id, i.prompt_id, i.expires_at
    FROM approval_prompt_events i
   WHERE i.tenant_id = $1 AND i.approver_person_id = $2 AND i.kind = 'issued' AND i.tool_id = $3 AND i.action = $4
   ORDER BY i.at DESC, i.event_id DESC LIMIT 1
),
ended AS (
  SELECT l.prompt_id,
         CASE
           WHEN EXISTS (SELECT 1 FROM approval_prompt_events o WHERE o.tenant_id = l.tenant_id AND o.prompt_id = l.prompt_id AND o.kind IN ('approved', 'superseded')) THEN NULL
           WHEN EXISTS (SELECT 1 FROM approval_prompt_events o WHERE o.tenant_id = l.tenant_id AND o.prompt_id = l.prompt_id AND o.kind = 'rejected')
             THEN (SELECT min(o.at) FROM approval_prompt_events o WHERE o.tenant_id = l.tenant_id AND o.prompt_id = l.prompt_id AND o.kind = 'rejected')
           WHEN l.expires_at <= win.now_at THEN l.expires_at
           ELSE NULL
         END AS end_at
    FROM latest l, win
)
SELECT (SELECT n FROM issued) AS issued_in_window,
       (SELECT e.prompt_id FROM ended e WHERE e.end_at IS NOT NULL) AS ended_prompt_id,
       (SELECT EXTRACT(EPOCH FROM (win.now_at - e.end_at))::double precision FROM ended e, win WHERE e.end_at IS NOT NULL) AS seconds_since_end`;

const INSERT_ISSUED_SQL = `INSERT INTO approval_prompt_events
  (tenant_id, event_id, prompt_id, kind, path, approver_person_id, requester_person_id, tool_id, action, parameters_hash, confirmation_id, expires_at)
  VALUES ($1, $2, $3, 'issued', $4, $5, $6, $7, $8, $9, $10, $11)`;

const INSERT_BLOCKED_SQL = `INSERT INTO approval_prompt_events
  (tenant_id, event_id, prompt_id, kind, path, approver_person_id, requester_person_id, tool_id, action, parameters_hash, reason_code)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

/** Utfall på et utstedt prompt (høyst ett per prompt): kopierer prompt-identiteten fra den utstedte raden. */
const INSERT_OUTCOME_SQL = `INSERT INTO approval_prompt_events
  (tenant_id, event_id, prompt_id, kind, path, approver_person_id, requester_person_id, tool_id, action, parameters_hash, confirmation_id, reason_code)
  SELECT i.tenant_id, $3, i.prompt_id, $4, i.path, i.approver_person_id, i.requester_person_id, i.tool_id, i.action, i.parameters_hash, i.confirmation_id, $5
    FROM approval_prompt_events i
   WHERE i.tenant_id = $1 AND i.confirmation_id = $2 AND i.kind = 'issued'
     AND NOT EXISTS (SELECT 1 FROM approval_prompt_events o WHERE o.tenant_id = i.tenant_id AND o.prompt_id = i.prompt_id AND o.kind IN ('approved', 'rejected', 'expired', 'superseded'))`;

/** En avløst (superseded) rad for et prompt som ENDTE avvist/ubesvart og nå er byttet ut av en menneskeinitiert reprompt. */
const INSERT_SUPERSEDED_SQL = `INSERT INTO approval_prompt_events
  (tenant_id, event_id, prompt_id, kind, path, approver_person_id, requester_person_id, tool_id, action, parameters_hash, confirmation_id, reason_code)
  SELECT i.tenant_id, $3, i.prompt_id, 'superseded', i.path, i.approver_person_id, i.requester_person_id, i.tool_id, i.action, i.parameters_hash, i.confirmation_id, 'human_reprompt'
    FROM approval_prompt_events i
   WHERE i.tenant_id = $1 AND i.prompt_id = $2 AND i.kind = 'issued'
     AND NOT EXISTS (SELECT 1 FROM approval_prompt_events o WHERE o.tenant_id = i.tenant_id AND o.prompt_id = i.prompt_id AND o.kind IN ('approved', 'superseded'))`;

const newEventId = (): string => `ape-${randomUUID()}`;
const newPromptId = (): string => `prm-${randomUUID()}`;

export class PgApprovalPromptLedger implements PromptGuardPort {
  constructor(private readonly options: ApprovalPromptLedgerOptions) {}

  private get enforcing(): boolean {
    return this.options.lock.mode === "enforce";
  }

  viewOf(call: PromptCall, who: PromptWho): ApprovalPromptView {
    return approvalPromptView({ tenant_id: who.tenant_id, tool_id: call.tool_id, action: call.action, parameters: call.parameters });
  }

  /** I `observe` kan ingen feil her endre oppførselen (savepoint + svelg); i `enforce` feiler alt LUKKET (unntaket ruller kortet tilbake). */
  private async guarded<T>(client: pg.PoolClient, fallback: T, work: () => Promise<T>): Promise<T> {
    if (this.enforcing) return work();
    try {
      await client.query("SAVEPOINT jarvis_prompt_ledger");
      const out = await work();
      await client.query("RELEASE SAVEPOINT jarvis_prompt_ledger");
      return out;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT jarvis_prompt_ledger").catch(() => undefined);
      await client.query("RELEASE SAVEPOINT jarvis_prompt_ledger").catch(() => undefined);
      return fallback;
    }
  }

  async admitOn(client: pg.PoolClient, call: PromptCall, who: PromptWho, path: ApprovalPromptPath): Promise<PromptAdmission> {
    return this.guarded<PromptAdmission>(client, { ok: true }, async () => {
      const lock = this.options.lock;
      // Serialiserer vakten per godkjenner: telling og senere INSERT skal ikke kunne gå forbi hverandre i parallelle transaksjoner.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`approval_prompt:${who.tenant_id}:${who.person_id}`]);
      const context = await lock.readContextOn(client, who.tenant_id);
      const thresholds = thresholdsFor(normalizeSecurityTier(context.tier_raw).tier, context.policy);
      const hash = promptParametersHash(call.parameters);
      const nowMs = this.options.clock?.() ?? null;
      const facts = await client.query(FACTS_SQL, [who.tenant_id, who.person_id, call.tool_id, call.action, thresholds.prompt_rate_window_s, nowMs]);
      const row = facts.rows[0] as { issued_in_window: number | null; ended_prompt_id: string | null; seconds_since_end: number | null } | undefined;
      const since = row?.seconds_since_end === null || row?.seconds_since_end === undefined ? null : Number(row.seconds_since_end);
      const verdict = evaluateApprovalPromptGuard({ path, thresholds, issued_in_window: Number(row?.issued_in_window ?? 0), seconds_since_unanswered_end: since });
      if (path === "human" && row?.ended_prompt_id !== null && row?.ended_prompt_id !== undefined) {
        // Et menneske ber på nytt om noe som ble avvist/ikke besvart: det gamle prompten er avløst (kun sporbarhet; vakten er aldri en sperre for et menneske).
        await client.query(INSERT_SUPERSEDED_SQL, [who.tenant_id, row.ended_prompt_id, newEventId()]);
      }
      if (verdict.ok) return { ok: true };
      await client.query(INSERT_BLOCKED_SQL, [who.tenant_id, newEventId(), newPromptId(), verdict.code === "approval_prompt_suppressed" ? "suppressed" : "rate_limited", path, who.person_id, who.person_id, call.tool_id, call.action, hash, verdict.code]);
      const type = verdict.code === "approval_prompt_suppressed" ? COMPANY_LOCK_AUDIT_TYPES.prompt_suppressed : COMPANY_LOCK_AUDIT_TYPES.prompt_rate_limited;
      await writeAudit(client, this.subject(who), { type, decision: this.enforcing ? "DENY" : "ALLOW", reason: verdict.code, tool_id: call.tool_id, action: call.action, payload: { mode: lock.mode, path } });
      await lock.emit(verdict.code === "approval_prompt_suppressed" ? "prompt_suppressed" : "prompt_rate_limited", who.tenant_id, verdict.code, who.person_id, who.device_id ?? undefined);
      return this.enforcing ? { ok: false, code: verdict.code } : { ok: true };
    });
  }

  async issuedOn(client: pg.PoolClient, call: PromptCall, who: PromptWho, path: ApprovalPromptPath, issued: { readonly confirmation_id: string; readonly expires_at: Date }): Promise<void> {
    await this.guarded<void>(client, undefined, async () => {
      await client.query(INSERT_ISSUED_SQL, [who.tenant_id, newEventId(), newPromptId(), path, who.person_id, who.person_id, call.tool_id, call.action, promptParametersHash(call.parameters), issued.confirmation_id, issued.expires_at]);
      await writeAudit(client, this.subject(who), { type: COMPANY_LOCK_AUDIT_TYPES.prompt_issued, decision: "ALLOW", reason: "prompt_issued", tool_id: call.tool_id, action: call.action, payload: { mode: this.options.lock.mode, path, confirmation_id: issued.confirmation_id } });
    });
  }

  async outcomeOn(client: pg.PoolClient, tenantId: string, confirmationId: string, kind: PromptOutcomeKind): Promise<void> {
    await this.guarded<void>(client, undefined, async () => {
      await client.query(INSERT_OUTCOME_SQL, [tenantId, confirmationId, newEventId(), kind, kind === "approved" ? "approved_by_owner" : kind === "rejected" ? "rejected_by_owner" : "expired_unanswered"]);
    });
  }

  private subject(who: PromptWho): { tenant_id: string; person_id: string; session_id?: string; device_id?: string } {
    return { tenant_id: who.tenant_id, person_id: who.person_id, ...(who.session_id ? { session_id: who.session_id } : {}), ...(who.device_id ? { device_id: who.device_id } : {}) };
  }
}

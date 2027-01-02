import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { canonicalStringify, type ApprovalPromptDenialCode, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { scanForSecrets } from "./secret-scan.ts";
import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { CARD_HIDDEN_MARKER, CARD_SPACE_MARKS } from "./display-text.ts";
import { describeBoundCall, isCardSecretKey, orderedParameterKeys, turnIsClean, withoutSecretValues } from "./bound-call-detail.ts";
import { writeAudit } from "./audit-writer.ts";
import type { PromptGuardPort } from "./approval-prompt-ledger.ts";

/**
 * Del 3 (JARVIS-002/014): bundne bekreftelsesobjekter (se migrasjon 066). All logikk for hashing, binding, utløp og engangsforbruk bor HER,
 * i deterministisk kode - aldri i en prompt. Modellen får bare vite «bekreftelse kreves» (og id-en), aldri hvordan den gis.
 */
export const CONFIRMATION_TTL_MS = 5 * 60_000;

/** Parametre som uttrykker MOTTAKER/MÅL/BELØP trekkes ut deterministisk (kun for visning + eksplisitt binding; hele parameter-settet hashes uansett). */
/** Eksportert (M4) slik at avsendere som viser handlingen for eieren bruker NØYAKTIG de samme nøklene som kortet og bindingen. Listene bor i `card-keys.ts` (WP-SECFIX1: delt med `bound-call-detail.ts` uten importsyklus). */
export { CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS, CARD_AMOUNT_KEYS };

function pick(parameters: Record<string, JsonValue>, keys: readonly string[]): JsonValue | null {
  for (const key of keys) if (key in parameters) return parameters[key] as JsonValue;
  return null;
}

export interface CanonicalCall {
  tool_id: string;
  action: string;
  parameters: Record<string, JsonValue>;
}

export interface ConfirmationSubject {
  tenant_id: string;
  person_id: string;
  device_id?: string | null;
  session_id?: string | null;
}

/** SHA-256 over den kanoniske handlingen + bruker/enhet (uten nonce/utløp): finner raden igjen ved retry av SAMME kall. */
export function callFingerprint(call: CanonicalCall, who: ConfirmationSubject): string {
  const body: JsonValue = {
    v: 1,
    tool_id: call.tool_id,
    action: call.action,
    parameters: call.parameters,
    target: pick(call.parameters, CARD_TARGET_KEYS),
    recipient: pick(call.parameters, CARD_RECIPIENT_KEYS),
    amount: pick(call.parameters, CARD_AMOUNT_KEYS),
    tenant_id: who.tenant_id,
    person_id: who.person_id,
    device_id: who.device_id ?? null
  };
  return createHash("sha256").update(canonicalStringify(body)).digest("hex");
}

/** Full binding: fingeravtrykket + utløp + nonce. Dette er hva eieren faktisk godkjenner. */
export function bindingHash(fingerprint: string, expiresAtIso: string, nonce: string): string {
  return createHash("sha256").update(canonicalStringify({ v: 1, call: fingerprint, expires_at: expiresAtIso, nonce })).digest("hex");
}

/**
 * Lengden på parameterforhåndsvisningen i kortet. Lengre parametere KUTTES (kortet viser da bare begynnelsen), så avsendere som må vise hele handlingen til eieren (AI-rådets forslagsvei, M4) avviser parametere som er
 * lengre enn dette i stedet for å legge frem en avkortet versjon.
 */
export const CARD_PREVIEW_MAX_CHARS = 1000;

export interface SummarizeOptions {
  /** F9: tillat sammendragslinje for registrerte masseinnholdsfelt. Gjelder bare når grunnene ikke inneholder ubetrodd innhold (dobbeltsjekket her, ikke bare hos kalleren). Standard AV. */
  allowBulkDigest?: boolean;
  /** WP-JX4b: tilleggsopplysninger trusted kode viser på kortet (samme visningsfelt som `requestPending`), aldri en del av bindingen. Kun `checkAndConsume`. */
  display?: string;
}

export function summarizeCall(call: CanonicalCall, taintReasons: string[], display?: string, options: SummarizeOptions = {}): JsonValue {
  // Forhåndsvisning for eieren: hemmeligheter fjernet. Selve godkjenningen er hashen, ikke denne teksten.
  // WP-SECFIX1 (F1-1, L2): nøklene står i den FASTE rekkefølgen kortet ellers bruker (mottaker, mål, beløp, så resten alfabetisk), aldri modellens innsettingsrekkefølge, så et langt felt aldri skjuler et effektbærende felt bak seg.
  // Blir forhåndsvisningen kuttet, SIER sammendraget det (`parameters_preview_truncated`, `omitted_keys`, `parameters_chars`), og `detail` bærer hele den bundne teksten (fra `describeBoundCall`) når den kan vises i sin helhet.
  const entries = orderedParameterKeys(call.parameters).map((key) => ({ key, text: scanForSecrets(`${JSON.stringify(key)}:${JSON.stringify(withoutSecretValues(call.parameters[key]!, isCardSecretKey(key)))}`).text }));
  const fullPreview = `{${entries.map((e) => e.text).join(",")}}`;
  const previewTruncated = fullPreview.length > CARD_PREVIEW_MAX_CHARS;
  const omittedKeys: string[] = [];
  if (previewTruncated) {
    let used = 1; // «{»
    for (const entry of entries) {
      used += entry.text.length + 1; // entry + «,» eller «}»
      if (used > CARD_PREVIEW_MAX_CHARS) omittedKeys.push(entry.key);
    }
  }
  const bound = describeBoundCall(call.parameters, { allowBulkDigest: options.allowBulkDigest === true && turnIsClean(taintReasons), tool_id: call.tool_id, action: call.action });
  return {
    tool: `${call.tool_id}.${call.action}`,
    recipient: pick(call.parameters, CARD_RECIPIENT_KEYS),
    target: pick(call.parameters, CARD_TARGET_KEYS),
    amount: pick(call.parameters, CARD_AMOUNT_KEYS),
    parameter_keys: Object.keys(call.parameters).sort(),
    parameters_preview: fullPreview.slice(0, CARD_PREVIEW_MAX_CHARS),
    parameters_preview_truncated: previewTruncated,
    parameters_chars: fullPreview.length,
    ...(previewTruncated ? { omitted_keys: omittedKeys } : {}),
    detail: bound.ok ? bound.detail : null,
    ...(bound.ok ? {} : { detail_denial: bound.reason }),
    taint_reasons: taintReasons,
    // WP-F1: eierens lesbare, REDIGERTE sammendrag av hva handlingen gjelder (beløp/leverandørtype) - aldri en del av bindingen, kun visning.
    ...(display !== undefined ? { display: scanForSecrets(display).text.slice(0, 400) } : {})
  };
}

/** WP-D4 (JARVIS-078): grenser for forslagsveien (`propose`). Utløpet inngår i bindingen, så en lengre levetid er like bundet som standard; klemmen hindrer at en kaller velger en urimelig verdi. */
export const PROPOSE_MIN_TTL_MS = 60_000;
export const PROPOSE_MAX_TTL_MS = 30 * 60_000;
export const PROPOSE_CONTEXT_MAX_CHARS = 4000;

export interface ProposeOptions {
  /** Levetid i ms (standard `CONFIRMATION_TTL_MS`), klemt til [1 min, 30 min]. */
  ttlMs?: number;
  /** Visningskontekst som legges i `summary.context` (f.eks. AI-rådets forslag). Må være redigert tekst: avvises hvis den er for stor eller inneholder noe `scanForSecrets` gjenkjenner. */
  context?: Record<string, JsonValue>;
}

export type ProposeResult =
  | { ok: true; confirmation_id: string; reused: boolean; expires_at: string }
  | { ok: false; reason: "confirmation_rejected"; confirmation_id: string }
  /** WP-MC4b (kun med `promptGuard`, flagget `JARVIS_MC_COMPANY_LOCK=enforce`): prompt-vakten nektet et NYTT prompt; INGEN bekreftelse er opprettet (ingen `confirmation_id`). */
  | { ok: false; reason: ApprovalPromptDenialCode };

export type ConfirmationCheck =
  | { ok: true; confirmation_id: string }
  | { ok: false; reason: "confirmation_required" | "confirmation_pending" | "confirmation_rejected" | "confirmation_expired" | "confirmation_binding_mismatch" | ApprovalPromptDenialCode; confirmation_id?: string };

/**
 * Det trusted lag utfører etter eierens godkjenning (`approveAndTake`). `taint_reasons` (WP-N1 F2-A1) er grunnene kortet ble opprettet med (ubetrodd output, handlingsnivå, `restricted_turn` fra en LÅST tur); godkjenningsruten leser dem til å
 * avgjøre om en delegert jobb skal utføres med `restrictedOrigin`. Grunnene er data fra trusted lag (aldri fra modellen) og endrer ikke bindingen.
 */
export interface TakenConfirmation {
  confirmation_id: string;
  tool_id: string;
  action: string;
  parameters: Record<string, JsonValue>;
  taint_reasons: string[];
}

export interface PendingConfirmation {
  confirmation_id: string;
  tool_id: string;
  action: string;
  summary: JsonValue;
  taint_reasons: string[];
  expires_at: string;
  created_at: string;
}

/**
 * WP-MC7b: et kort «under behandling»: `approveAndTake` har tatt det (den ene setningen setter `decided_at` og `consumed_at`, så de er like), og det har ennå ikke et utfall (kallet kjøres nå, eller kortet settes tilbake).
 * Eierens nei og alle stopp- og tilbakekallingssveip MÅ nå også disse: status bort fra `consumed` betyr at `restoreUnexecuted` aldri kan gjenopplive kortet. Kort forbrukt av utføreren (`checkAndConsume`) og utførte kort er historikk.
 */
export const CONFIRMATION_IN_FLIGHT_SQL = "status = 'consumed' AND executed_at IS NULL AND decided_at = consumed_at AND expires_at > now()";

/**
 * WP-SECFIX31: kortet kunne ikke vise handlingen i sin helhet (`summarizeCall` lagrer da `detail: null`). Et slikt kort kan bare avvises: eieren skal aldri godkjenne mer enn kortet viser. Et sammendrag uten nøkkelen `detail` (eldre eller tømte
 * rader) har ingen slik avgjørelse og behandles som før.
 */
async function cardNotShown(client: pg.PoolClient, decider: Pick<IdentityContext, "tenant_id" | "person_id">, confirmationId: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM action_confirmations
      WHERE confirmation_id = $1 AND tenant_id = $2 AND person_id = $3 AND status = 'pending' AND expires_at > now() AND jsonb_typeof(summary->'detail') = 'null'`,
    [confirmationId, decider.tenant_id, decider.person_id]
  );
  return (res.rowCount ?? 0) > 0;
}

interface Row {
  confirmation_id: string;
  binding_hash: string;
  nonce: string;
  status: string;
  expires_at: Date;
}

export class ConfirmationStore {
  /**
   * `promptGuard` (WP-MC4b K4, flagget `JARVIS_MC_COMPANY_LOCK`): anti-MFA-fatigue-vakten og prompt-ledgeren. UTEN den (flagget AV) kjører butikken NØYAKTIG de gamle setningene og lagrer NØYAKTIG det gamle kortet (ingen ekstra lesing, skriving eller sammendragsfelt).
   * `checkAndConsume`/`propose` er AGENT-stien (en modell, en agent eller et system utløser kortet) og kan nektes; `requestPending` er MENNESKE-stien (eierens egen autentiserte forespørsel) og nektes aldri.
   */
  constructor(private readonly pool: pg.Pool, private readonly now: () => Date = () => new Date(), private readonly promptGuard?: PromptGuardPort) {}

  /**
   * Kalles av executoren FØR en tainted handling. Ingen godkjent bekreftelse -> opprett/gjenbruk en PENDING og avvis. En godkjent og
   * IKKE utløpt bekreftelse som matcher full binding forbrukes atomisk (engangs) og slipper handlingen gjennom.
   */
  async checkAndConsume(call: CanonicalCall, who: ConfirmationSubject, taintReasons: string[], options: SummarizeOptions = {}): Promise<ConfirmationCheck> {
    const fingerprint = callFingerprint(call, who);
    const now = this.now();
    return withTenantTransaction(this.pool, who.tenant_id, async (client) => {
      const found = await client.query(
        `SELECT confirmation_id, binding_hash, nonce, status, expires_at
           FROM action_confirmations
          WHERE tenant_id = $1 AND person_id = $2 AND call_fingerprint = $3 AND status IN ('pending', 'approved', 'rejected')
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [who.tenant_id, who.person_id, fingerprint]
      );
      const row = found.rows[0] as Row | undefined;
      if (row) {
        if (row.expires_at.getTime() <= now.getTime()) {
          await client.query("UPDATE action_confirmations SET status = 'expired' WHERE confirmation_id = $1 AND status <> 'consumed'", [row.confirmation_id]);
          await this.promptGuard?.outcomeOn(client, who.tenant_id, row.confirmation_id, "expired");
        } else if (row.status === "rejected") {
          return { ok: false, reason: "confirmation_rejected", confirmation_id: row.confirmation_id } as const;
        } else if (row.status === "pending") {
          return { ok: false, reason: "confirmation_pending", confirmation_id: row.confirmation_id } as const;
        } else if (row.status === "approved") {
          // Full binding verifiseres på nytt fra det som FAKTISK kalles nå (ikke fra det som ble lagret som tekst).
          const recomputed = bindingHash(fingerprint, row.expires_at.toISOString(), row.nonce);
          if (recomputed !== row.binding_hash) return { ok: false, reason: "confirmation_binding_mismatch", confirmation_id: row.confirmation_id } as const;
          const consumed = await client.query(
            `UPDATE action_confirmations SET status = 'consumed', consumed_at = now()
              WHERE confirmation_id = $1 AND status = 'approved' AND binding_hash = $2 AND expires_at > now()`,
            [row.confirmation_id, recomputed]
          );
          if ((consumed.rowCount ?? 0) === 1) {
            await writeAudit(client, { tenant_id: who.tenant_id, person_id: who.person_id, ...(who.session_id ? { session_id: who.session_id } : {}), ...(who.device_id ? { device_id: who.device_id } : {}) }, {
              type: "confirmation.consumed",
              tool_id: call.tool_id,
              action: call.action,
              payload: { confirmation_id: row.confirmation_id, binding_hash: recomputed }
            });
            return { ok: true, confirmation_id: row.confirmation_id } as const;
          }
          return { ok: false, reason: "confirmation_expired", confirmation_id: row.confirmation_id } as const;
        }
      }
      // Ingen gyldig bekreftelse: opprett en ny PENDING bundet til dette kallet.
      // WP-MC4b (kun med `promptGuard`): AGENT-stien kan nektes av anti-MFA-fatigue-vakten FØR noe opprettes (rate per godkjenner, nedkjøling etter avvist/ubesvart); ingen bekreftelse finnes da.
      const guard = this.promptGuard;
      if (guard !== undefined) {
        const admitted = await guard.admitOn(client, call, who, "agent");
        if (!admitted.ok) return { ok: false, reason: admitted.code } as const;
      }
      const id = `conf-${randomUUID()}`;
      const nonce = randomBytes(16).toString("hex");
      const expires = new Date(now.getTime() + CONFIRMATION_TTL_MS);
      // D-382: selve kallet (scope-bundne parametre fra trusted lag) lagres slik at eierens godkjenning kan UTFØRE det i
      // deterministisk kode (`approveAndTake`). Bindingen over kanonisk kall + utløp + nonce verifiseres på nytt før utførelse.
      const summary = guard === undefined ? summarizeCall(call, taintReasons, options.display, options) : { ...(summarizeCall(call, taintReasons, options.display, options) as Record<string, JsonValue>), approval: { ...guard.viewOf(call, who) } };
      await client.query(
        `INSERT INTO action_confirmations
           (confirmation_id, tenant_id, person_id, device_id, session_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, taint_reasons, expires_at, parameters)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, who.tenant_id, who.person_id, who.device_id ?? null, who.session_id ?? null, call.tool_id, call.action, fingerprint,
          bindingHash(fingerprint, expires.toISOString(), nonce), nonce, JSON.stringify(summary), taintReasons, expires,
          JSON.stringify(call.parameters)]
      );
      await writeAudit(client, { tenant_id: who.tenant_id, person_id: who.person_id, ...(who.session_id ? { session_id: who.session_id } : {}), ...(who.device_id ? { device_id: who.device_id } : {}) }, {
        type: "confirmation.requested",
        tool_id: call.tool_id,
        action: call.action,
        payload: { confirmation_id: id, taint_reasons: taintReasons }
      });
      await guard?.issuedOn(client, call, who, "agent", { confirmation_id: id, expires_at: expires });
      return { ok: false, reason: "confirmation_required", confirmation_id: id } as const;
    });
  }

  /**
   * WP-D4 (JARVIS-078): FORSLAGSVEI for en avsender som aldri selv skal utføre noe (AI-rådet, §30). Oppretter - eller gjenbruker, idempotent - en PENDING bekreftelse bundet til det kanoniske kallet, og gjør ingenting annet:
   *  - den FORBRUKER aldri en godkjent bekreftelse (`checkAndConsume` gjør det på en eksekutors retry; her finnes ingen retry og ingenting å utføre),
   *  - en nylig AVVIST identisk handling gir `confirmation_rejected` (rådet maser ikke på samme forslag), en utløpt rad merkes utløpt og erstattes,
   *  - utførelsen skjer kun når eieren godkjenner kortet via grant-ruten (`approveAndTake`), gjennom samme ToolGateway som enhver bekreftet handling - bindingen (kanonisk kall + utløp + nonce) er identisk.
   * `context` (redigert visningstekst) lagres i `summary.context`; `taintReasons` merker opprinnelsen (f.eks. `council_proposal`) i kortet og i revisjonssporet.
   */
  async propose(call: CanonicalCall, who: ConfirmationSubject, taintReasons: string[], options: ProposeOptions = {}): Promise<ProposeResult> {
    const ttl = Math.max(PROPOSE_MIN_TTL_MS, Math.min(options.ttlMs ?? CONFIRMATION_TTL_MS, PROPOSE_MAX_TTL_MS));
    let contextJson: string | undefined;
    if (options.context !== undefined) {
      contextJson = JSON.stringify(options.context);
      if (contextJson.length > PROPOSE_CONTEXT_MAX_CHARS) throw new Error("confirmation_context_too_large");
      // WP-SECFIX31: rådets kontekst bærer kortteksten, der linjeskift og tabulator har egne tegn (leses som mellomrom, som i originalen) og skjulte deler er merket med bare lengden (merket er ikke en verdi).
      const card = options.context["bound_parameters_no"];
      const scanned = typeof card === "string" ? JSON.stringify({ ...options.context, bound_parameters_no: card.replace(CARD_HIDDEN_MARKER, "⟦ ⟧") }) : contextJson;
      if (scanForSecrets(scanned.replace(CARD_SPACE_MARKS, " ")).findings.length > 0) throw new Error("confirmation_context_contains_secret");
    }
    const fingerprint = callFingerprint(call, who);
    const now = this.now();
    return withTenantTransaction(this.pool, who.tenant_id, async (client) => {
      const found = await client.query(
        `SELECT confirmation_id, status, expires_at
           FROM action_confirmations
          WHERE tenant_id = $1 AND person_id = $2 AND call_fingerprint = $3 AND status IN ('pending', 'rejected')
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [who.tenant_id, who.person_id, fingerprint]
      );
      const row = found.rows[0] as { confirmation_id: string; status: string; expires_at: Date } | undefined;
      if (row) {
        if (row.expires_at.getTime() <= now.getTime()) {
          await client.query("UPDATE action_confirmations SET status = 'expired' WHERE confirmation_id = $1 AND status IN ('pending', 'rejected')", [row.confirmation_id]);
          await this.promptGuard?.outcomeOn(client, who.tenant_id, row.confirmation_id, "expired");
        } else if (row.status === "rejected") {
          return { ok: false, reason: "confirmation_rejected", confirmation_id: row.confirmation_id } as const;
        } else {
          return { ok: true, confirmation_id: row.confirmation_id, reused: true, expires_at: row.expires_at.toISOString() } as const;
        }
      }
      // WP-MC4b (kun med `promptGuard`): forslagsveien er AGENT-stien (AI-rådet er en modell) og kan nektes av prompt-vakten FØR noe opprettes.
      const guard = this.promptGuard;
      if (guard !== undefined) {
        const admitted = await guard.admitOn(client, call, who, "agent");
        if (!admitted.ok) return { ok: false, reason: admitted.code } as const;
      }
      const id = `conf-${randomUUID()}`;
      const nonce = randomBytes(16).toString("hex");
      const expires = new Date(now.getTime() + ttl);
      const summary = {
        ...(summarizeCall(call, taintReasons) as Record<string, JsonValue>), ...(options.context !== undefined ? { context: options.context } : {}),
        ...(guard !== undefined ? { approval: { ...guard.viewOf(call, who) } } : {})
      };
      await client.query(
        `INSERT INTO action_confirmations
           (confirmation_id, tenant_id, person_id, device_id, session_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, taint_reasons, expires_at, parameters)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, who.tenant_id, who.person_id, who.device_id ?? null, who.session_id ?? null, call.tool_id, call.action, fingerprint,
          bindingHash(fingerprint, expires.toISOString(), nonce), nonce, JSON.stringify(summary), taintReasons, expires, JSON.stringify(call.parameters)]
      );
      const origin = options.context?.["source"];
      const councilId = options.context?.["council_id"];
      await writeAudit(client, { tenant_id: who.tenant_id, person_id: who.person_id, ...(who.session_id ? { session_id: who.session_id } : {}), ...(who.device_id ? { device_id: who.device_id } : {}) }, {
        type: "confirmation.requested",
        tool_id: call.tool_id,
        action: call.action,
        payload: { confirmation_id: id, taint_reasons: taintReasons, proposed: true, ...(typeof origin === "string" ? { source: origin } : {}), ...(typeof councilId === "string" ? { council_id: councilId } : {}) }
      });
      await guard?.issuedOn(client, call, who, "agent", { confirmation_id: id, expires_at: expires });
      return { ok: true, confirmation_id: id, reused: false, expires_at: expires.toISOString() } as const;
    });
  }

  /**
   * WP-F1 (D-462): eierens EGEN forespørsel om en konsekvensiell handling (pengehandling). I motsetning til `checkAndConsume` (som utføreren kaller FØR en tainted
   * handling og som kan FORBRUKE en godkjent bekreftelse og slippe handlingen gjennom) oppretter denne KUN en PENDING bekreftelse bundet til det kanoniske kallet
   * (eller returnerer den allerede ventende for samme kall) - den forbruker aldri noe og gir aldri tillatelse til å utføre. Utføringen skjer først når eieren
   * godkjenner via grant-ruten (`approveAndTake`). Kalles utelukkende fra en step-up-beskyttet, grant-autentisert rute - aldri fra modell/verktøy.
   */
  async requestPending(
    call: CanonicalCall, who: ConfirmationSubject, reasons: string[], display?: string
  ): Promise<{ confirmation_id: string; expires_at: string; created: boolean }> {
    const fingerprint = callFingerprint(call, who);
    const now = this.now();
    return withTenantTransaction(this.pool, who.tenant_id, async (client) => {
      const found = await client.query(
        `SELECT confirmation_id, expires_at FROM action_confirmations
          WHERE tenant_id = $1 AND person_id = $2 AND call_fingerprint = $3 AND status = 'pending' AND expires_at > $4
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [who.tenant_id, who.person_id, fingerprint, now]
      );
      const existing = found.rows[0] as { confirmation_id: string; expires_at: Date } | undefined;
      if (existing) return { confirmation_id: existing.confirmation_id, expires_at: existing.expires_at.toISOString(), created: false };
      // WP-MC4b (kun med `promptGuard`): MENNESKE-stien (eierens egen autentiserte forespørsel) nektes ALDRI av vakten (D-41: et menneske kan alltid spørre seg selv på nytt, også etter en avvisning). Vakten registrerer kun at et
      // avvist/ubesvart prompt er avløst; resultatet leses bevisst ikke (en slik sti har ingen nektelse).
      const guard = this.promptGuard;
      if (guard !== undefined) await guard.admitOn(client, call, who, "human");
      const id = `conf-${randomUUID()}`;
      const nonce = randomBytes(16).toString("hex");
      const expires = new Date(now.getTime() + CONFIRMATION_TTL_MS);
      const baseSummary = summarizeCall(call, reasons, display);
      const summary = guard === undefined ? baseSummary : { ...(baseSummary as Record<string, JsonValue>), approval: { ...guard.viewOf(call, who) } };
      await client.query(
        `INSERT INTO action_confirmations
           (confirmation_id, tenant_id, person_id, device_id, session_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, taint_reasons, expires_at, parameters)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, who.tenant_id, who.person_id, who.device_id ?? null, who.session_id ?? null, call.tool_id, call.action, fingerprint,
          bindingHash(fingerprint, expires.toISOString(), nonce), nonce, JSON.stringify(summary), reasons, expires,
          JSON.stringify(call.parameters)]
      );
      await writeAudit(client, { tenant_id: who.tenant_id, person_id: who.person_id, ...(who.session_id ? { session_id: who.session_id } : {}), ...(who.device_id ? { device_id: who.device_id } : {}) }, {
        type: "confirmation.requested",
        tool_id: call.tool_id,
        action: call.action,
        payload: { confirmation_id: id, taint_reasons: reasons, requested_by: "owner" }
      });
      await guard?.issuedOn(client, call, who, "human", { confirmation_id: id, expires_at: expires });
      return { confirmation_id: id, expires_at: expires.toISOString(), created: true };
    });
  }

  /**
   * WP-F1: hvilken handling en VENTENDE bekreftelse gjelder (kun for samme person, ikke utløpt) - uten å røre den. Brukes av grant-ruten for å kreve step-up FØR en
   * pengehandling godkjennes (bekreftelsen forbrukes først når step-up er oppfylt). `null` = ingen slik ventende bekreftelse.
   */
  async peekPending(identity: Pick<IdentityContext, "tenant_id" | "person_id">, confirmationId: string): Promise<{ tool_id: string; action: string } | null> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const res = await client.query(
        `SELECT tool_id, action FROM action_confirmations
          WHERE confirmation_id = $1 AND tenant_id = $2 AND person_id = $3 AND status = 'pending' AND expires_at > now()`,
        [confirmationId, identity.tenant_id, identity.person_id]
      );
      return (res.rows[0] as { tool_id: string; action: string } | undefined) ?? null;
    });
  }

  async listPending(identity: Pick<IdentityContext, "tenant_id" | "person_id">): Promise<PendingConfirmation[]> {
    return withTenantTransaction(this.pool, identity.tenant_id, async (client) => {
      const res = await client.query(
        `SELECT confirmation_id, tool_id, action, summary, taint_reasons, expires_at, created_at
           FROM action_confirmations
          WHERE tenant_id = $1 AND person_id = $2 AND status = 'pending' AND expires_at > now()
          ORDER BY created_at DESC LIMIT 50`,
        [identity.tenant_id, identity.person_id]
      );
      return res.rows.map((r: { confirmation_id: string; tool_id: string; action: string; summary: JsonValue; taint_reasons: string[]; expires_at: Date; created_at: Date }) => ({
        confirmation_id: r.confirmation_id,
        tool_id: r.tool_id,
        action: r.action,
        summary: r.summary,
        taint_reasons: r.taint_reasons,
        expires_at: r.expires_at.toISOString(),
        created_at: r.created_at.toISOString()
      }));
    });
  }

  /**
   * D-382: eierens godkjenning som UTFØRER kallet. Atomisk: pending → consumed (godkjent og forbrukt i samme steg), KUN samme person,
   * kun mens den er pending og ikke utløpt, og KUN hvis bindingen (kanonisk kall + utløp + nonce) fortsatt matcher det lagrede kallet.
   * Returnerer kallet trusted lag skal kjøre (med `confirmation_id` som idempotensnøkkel), eller `null` når ingenting kan utføres.
   * Kalles utelukkende fra grant-autentisert rute - aldri fra modell/verktøy.
   */
  async approveAndTake(
    decider: Pick<IdentityContext, "tenant_id" | "person_id" | "device_id">,
    confirmationId: string
  ): Promise<TakenConfirmation | null | "card_not_shown"> {
    return withTenantTransaction(this.pool, decider.tenant_id, async (client) => {
      const found = await client.query(
        `SELECT confirmation_id, tool_id, action, parameters, call_fingerprint, binding_hash, nonce, expires_at, device_id, taint_reasons
           FROM action_confirmations
          WHERE confirmation_id = $1 AND tenant_id = $2 AND person_id = $3 AND status = 'pending' AND expires_at > now()
          FOR UPDATE`,
        [confirmationId, decider.tenant_id, decider.person_id]
      );
      const row = found.rows[0] as
        | { confirmation_id: string; tool_id: string; action: string; parameters: Record<string, JsonValue> | null; call_fingerprint: string; binding_hash: string; nonce: string; expires_at: Date; device_id: string | null; taint_reasons: string[] | null }
        | undefined;
      if (!row || row.parameters === null) return null;
      // Bindingen beregnes på nytt fra det som FAKTISK ble lagret (inkl. enheten kallet kom fra - godkjenningen kan skje fra en annen
      // enhet, og den registreres i decided_via_device_id) - et endret kall ville ikke matche.
      const recomputedFingerprint = callFingerprint(
        { tool_id: row.tool_id, action: row.action, parameters: row.parameters },
        { tenant_id: decider.tenant_id, person_id: decider.person_id, device_id: row.device_id }
      );
      if (recomputedFingerprint !== row.call_fingerprint) return null;
      if (bindingHash(row.call_fingerprint, row.expires_at.toISOString(), row.nonce) !== row.binding_hash) return null;
      // WP-SECFIX31: kortet kunne ikke vise handlingen i sin helhet, så den godkjennes aldri. Bekreftelsen står fortsatt og kan avvises.
      if (await cardNotShown(client, decider, row.confirmation_id)) return "card_not_shown";
      const updated = await client.query(
        `UPDATE action_confirmations
            SET status = 'consumed', decided_at = now(), decided_by_person_id = $2, decided_via_device_id = $3, consumed_at = now()
          WHERE confirmation_id = $1 AND status = 'pending'`,
        [row.confirmation_id, decider.person_id, decider.device_id ?? null]
      );
      if ((updated.rowCount ?? 0) !== 1) return null;
      await writeAudit(client, { tenant_id: decider.tenant_id, person_id: decider.person_id, ...(decider.device_id ? { device_id: decider.device_id } : {}) }, {
        type: "confirmation.approved",
        tool_id: row.tool_id,
        action: row.action,
        payload: { confirmation_id: row.confirmation_id, binding_hash: row.binding_hash, executes: true }
      });
      // Prompt-utfallet settes IKKE her: først når kallet faktisk er kjørt (`recordResult`). Manglet det en signatur, gjenopprettes kortet, og et senere nei eller utløp skal fortsatt kjøle ned.
      return { confirmation_id: row.confirmation_id, tool_id: row.tool_id, action: row.action, parameters: row.parameters, taint_reasons: Array.isArray(row.taint_reasons) ? row.taint_reasons : [] };
    });
  }

  /**
   * D-382: resultatet av utførelsen lagres på bekreftelsen (sporbarhet; vises i chat/dashbord). Kalles IKKE når signaturen manglet (da er ingenting kjørt, og ingenting lagres). WP-MC7b: prompt-utfallet «godkjent» settes HER.
   * Et kort som ble avvist eller sveipet mens det ble utført, men likevel lyktes, står som `consumed` (historikken skal være sann).
   */
  async recordResult(decider: Pick<IdentityContext, "tenant_id">, confirmationId: string, result: JsonValue): Promise<void> {
    await withTenantTransaction(this.pool, decider.tenant_id, async (client) => {
      // Et kort en sletting har tømt (`summary ? 'erased'`, se sletteplanen) får aldri nytt innhold tilbake: resultatet av et kall som kjørte mens slettingen ble utført lagres ikke.
      await client.query(
        `UPDATE action_confirmations
            SET result = CASE WHEN summary ? 'erased' THEN NULL ELSE $2::jsonb END, executed_at = now(), status = CASE WHEN ($2::jsonb ->> 'ok') = 'true' AND status IN ('rejected', 'expired') THEN 'consumed' ELSE status END
          WHERE confirmation_id = $1 AND tenant_id = $3`,
        [confirmationId, JSON.stringify(result), decider.tenant_id]
      );
    });
    const guard = this.promptGuard;
    if (guard === undefined) return;
    // Egen transaksjon: kallet ER kjørt og resultatet er lagret, så en ledger-feil må aldri ta det med seg. Uten «godkjent» kjøles agentstien heller ned fra utløpet (strengere, aldri løsere).
    await withTenantTransaction(this.pool, decider.tenant_id, (client) => guard.outcomeOn(client, decider.tenant_id, confirmationId, "approved")).catch((err: unknown) => {
      console.error(JSON.stringify({ msg: "confirmation_prompt_outcome_failed", error: err instanceof Error ? err.name : "non_error" }));
    });
  }

  /**
   * WP-MC7b: `approveAndTake` forbrukte bekreftelsen, men INGENTING ble utført fordi en signert godkjenning manglet. Da settes den tilbake til ventende (samme utløp og binding), så eieren kan godkjenne igjen med signatur.
   * KUN samme person og tenant, KUN `consumed` uten utførelsesresultat, og aldri når enheten som laget eller besluttet den er tilbakekalt i mellomtiden. Nye godkjenninger går gjennom de samme kontrollene (grant, step-up, policy).
   */
  async restoreUnexecuted(decider: Pick<IdentityContext, "tenant_id" | "person_id" | "device_id">, confirmationId: string): Promise<boolean> {
    return withTenantTransaction(this.pool, decider.tenant_id, async (client) => {
      const updated = await client.query(
        `UPDATE action_confirmations c
            SET status = 'pending', decided_at = NULL, decided_by_person_id = NULL, decided_via_device_id = NULL, consumed_at = NULL
          WHERE c.confirmation_id = $1 AND c.tenant_id = $2 AND c.person_id = $3 AND c.status = 'consumed' AND c.executed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.tenant_id = c.tenant_id AND d.device_id = ANY(ARRAY[c.device_id, c.decided_via_device_id]) AND d.revoked_at IS NOT NULL)`,
        [confirmationId, decider.tenant_id, decider.person_id]
      );
      const ok = (updated.rowCount ?? 0) === 1;
      if (ok) {
        await writeAudit(client, { tenant_id: decider.tenant_id, person_id: decider.person_id, ...(decider.device_id ? { device_id: decider.device_id } : {}) }, {
          type: "confirmation.restored",
          payload: { confirmation_id: confirmationId, reason: "approval_required" }
        });
      }
      return ok;
    });
  }

  /**
   * Eierens beslutning. KUN samme person som bekreftelsen gjelder (aldri en annen), kun mens den er pending og ikke utløpt.
   * WP-MC7b: et NEI når også et kort under behandling (`CONFIRMATION_IN_FLIGHT_SQL`): det blir `rejected` og kan aldri gjenopplives. Svaret er da `"in_progress"`, fordi en allerede startet utførelse ikke kan angres.
   * Kalles utelukkende fra grant-autentisert rute - aldri fra modell/verktøy.
   */
  async decide(
    decider: Pick<IdentityContext, "tenant_id" | "person_id" | "device_id">,
    confirmationId: string,
    decision: "approve" | "reject"
  ): Promise<boolean | "in_progress" | "card_not_shown"> {
    return withTenantTransaction(this.pool, decider.tenant_id, async (client) => {
      // WP-SECFIX31: samme regel som i `approveAndTake` (sammendraget endres ikke etter opprettelsen, så en egen lesing er trygg). Å avvise er alltid lov.
      if (decision === "approve" && (await cardNotShown(client, decider, confirmationId))) return "card_not_shown";
      // Ett UPDATE for begge tilfellene: et samtidig uttak eller en gjenoppretting kan aldri komme mellom to setninger. `consumed_at` er satt bare for et kort som var tatt.
      const updated = await client.query(
        `UPDATE action_confirmations
            SET status = $4, decided_at = now(), decided_by_person_id = $2, decided_via_device_id = $5
          WHERE confirmation_id = $1 AND tenant_id = $3 AND person_id = $2
            AND ((status = 'pending' AND expires_at > now()) OR ($4 = 'rejected' AND ${CONFIRMATION_IN_FLIGHT_SQL}))
        RETURNING consumed_at IS NOT NULL AS in_flight`,
        [confirmationId, decider.person_id, decider.tenant_id, decision === "approve" ? "approved" : "rejected", decider.device_id ?? null]
      );
      const ok = (updated.rowCount ?? 0) === 1;
      const inFlight = (updated.rows[0] as { in_flight: boolean } | undefined)?.in_flight === true;
      if (ok) {
        await writeAudit(client, { tenant_id: decider.tenant_id, person_id: decider.person_id, ...(decider.device_id ? { device_id: decider.device_id } : {}) }, {
          type: `confirmation.${decision === "approve" ? "approved" : "rejected"}`,
          payload: { confirmation_id: confirmationId, ...(inFlight ? { in_flight: true } : {}) }
        });
        await this.promptGuard?.outcomeOn(client, decider.tenant_id, confirmationId, decision === "approve" ? "approved" : "rejected");
      }
      return inFlight ? "in_progress" : ok;
    });
  }
}

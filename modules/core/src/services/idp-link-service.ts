import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { clipRedacted } from "./secret-scan.ts";
import { listAllTenantIds } from "./tenant-catalog.ts";

/**
 * WP-MC1a K4 (HF3 MC-1a, D-MC-26): `IdentityProviderLinkService` - den EKSPLISITTE, auditerte veien fra et IdP-bevis (issuer, subject) til en Jarvis-person.
 *
 * REGLER (alle testet; databasen håndhever de strukturelle selv, se migrasjon 170):
 *  1. Opprettelse skjer KUN her, aldri som bivirkning av innlogging (`OidcLoginService` har kun `resolve`). Aktøren må være en SIGNERT enhetsøkt (`auth_strength === "signed"`: enhetens Ed25519-bevis, aldri OIDC)
 *     OG godkjent av den injiserte `authorize` (MC1a: den suverene eieren, samme predikat som kontrollsentrene). Begge kreves; svikter én, skjer ingenting utover en revidert avvisning.
 *  2. Personen må ha medlemskap i aktørens tenant (komposit-FK i databasen; kontrollert her først for en presis avvisning). Koblingen gir aldri medlemskap eller rettigheter.
 *  3. (issuer, subject) er globalt unikt. Samme person + aktiv = uendret (idempotent); samme person + revokert = REAKTIVERT; en ANNEN person (også mot en revokert rad) eller en rad i en annen tenant = avvist - en subject
 *     kan ikke koples om til en annen person så lenge koblingsraden finnes (subject-resirkulering/kapring). Raden fjernes sammen med medlemskapet (`ON DELETE CASCADE`), og tombstonen med den: da kan subject kobles til en
 *     annen person (B-I1, runbook §5/§11).
 *  4. `approval_ref` utledes her fra den verifiserte aktøren (`session:<session_id>:<device_id>`), aldri fra kallerens input. Revisjon i SAMME transaksjon (en kobling uten revisjonsrad kan ikke committes); avvisninger revideres i en egen.
 *  5. Revisjon bærer ikke rå `subject`: `subject_ref` er en SHA-256-basert referanse (datasparsomhet).
 *  6. `resolve` (pre-auth) finner en AKTIV kobling fra (issuer, subject) uten tenant-kontekst: tenant-katalogen + én RLS-skopet spørring per tenant i ÉN transaksjon (ingen ny SECURITY DEFINER-flate; se migrasjon 170).
 * IdP-roller, grupper, organisasjons-claims og e-post leses aldri her: tjenesten tar kun (issuer, subject).
 */
export type LinkStatus = "active" | "revoked";

export interface IdpLink {
  link_id: string;
  tenant_id: string;
  person_id: string;
  issuer: string;
  subject: string;
  status: LinkStatus;
  linked_at: Date;
  linked_by: string;
  approval_ref: string;
  revoked_at: Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

export type LinkDenialReason =
  | "invalid_input"
  | "step_up_required"
  | "not_authorized"
  | "membership_missing"
  | "subject_linked_to_other_person"
  | "subject_linked_elsewhere"
  | "not_found";

/** Handlingen en revidert avvisning gjelder (`preview` finnes kun som avvisning av en forespørsel med ugyldige tegn: forhåndsvisningen skriver ellers aldri). */
export type LinkAuditAction = "create" | "revoke" | "list" | "preview";

export type CreateLinkOutcome = "created" | "reactivated" | "unchanged";
export type CreateLinkResult = { ok: true; link: IdpLink; outcome: CreateLinkOutcome } | { ok: false; reason: LinkDenialReason };
export type RevokeLinkResult = { ok: true; link: IdpLink } | { ok: false; reason: LinkDenialReason };

/** Har aktøren rett til å administrere IdP-koblinger for denne personen i denne tenanten? Kastes det, er svaret nei (fail closed). */
export type LinkAuthorizer = (actor: IdentityContext, target: { tenant_id: string; person_id: string }) => boolean | Promise<boolean>;

export interface IdpLinkServiceOptions {
  authorize: LinkAuthorizer;
  newLinkId?: () => string;
}

export interface ResolvedLink {
  link_id: string;
  tenant_id: string;
  person_id: string;
}

const SUBJECT_PATTERN = /^[\x20-\x7E]{1,255}$/;
const MAX_TENANTS_SCANNED = 1000;

/** SHA-256-basert, kort referanse til et (issuer, subject)-par: nok til å korrelere revisjonsrader, ikke til å gjenfinne subject. */
export function subjectRef(issuer: string, subject: string): string {
  return createHash("sha256").update(`${issuer}\n${subject}`, "utf8").digest("hex").slice(0, 32);
}

/** Referansen til den autoriserende signerte økten (aldri et token). */
export function approvalRefOf(actor: Pick<IdentityContext, "session_id" | "device_id">): string {
  return `session:${actor.session_id}:${actor.device_id}`.slice(0, 200);
}

/**
 * B-L1 (+ delta-review D4): sant hvis teksten har et kontrolltegn: C0 (U+0000..U+001F), DEL og C1 (U+007F..U+009F), og linje-/avsnittsskilletegnene U+2028/U+2029. Postgres kan ikke lagre NUL i tekst (22021), så en slik verdi ga tidligere 500 i stedet for en avvisning. En kodepunktsjekk i stedet for en
 * regulær verdi (lint: no-control-regex).
 */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function validInput(input: { person_id: unknown; issuer: unknown; subject: unknown }): input is { person_id: string; issuer: string; subject: string } {
  return (
    typeof input.person_id === "string" && input.person_id.length >= 1 && input.person_id.length <= 200 && !hasControlChar(input.person_id) &&
    typeof input.issuer === "string" && input.issuer.length >= 1 && input.issuer.length <= 512 && !hasControlChar(input.issuer) &&
    typeof input.subject === "string" && SUBJECT_PATTERN.test(input.subject) && input.subject === input.subject.trim()
  );
}

function rowToLink(row: Record<string, unknown>): IdpLink {
  return {
    link_id: row["link_id"] as string,
    tenant_id: row["tenant_id"] as string,
    person_id: row["person_id"] as string,
    issuer: row["issuer"] as string,
    subject: row["subject"] as string,
    status: row["status"] as LinkStatus,
    linked_at: row["linked_at"] as Date,
    linked_by: row["linked_by"] as string,
    approval_ref: row["approval_ref"] as string,
    revoked_at: (row["revoked_at"] as Date | null) ?? null,
    revoked_by: (row["revoked_by"] as string | null) ?? null,
    revoke_reason: (row["revoke_reason"] as string | null) ?? null
  };
}

const COLUMNS = "link_id, tenant_id, person_id, issuer, subject, status, linked_at, linked_by, approval_ref, revoked_at, revoked_by, revoke_reason";

export class IdentityProviderLinkService {
  constructor(private readonly pool: pg.Pool, private readonly options: IdpLinkServiceOptions) {}

  private async authorized(actor: IdentityContext, personId: string): Promise<boolean> {
    try {
      return (await this.options.authorize(actor, { tenant_id: actor.tenant_id, person_id: personId })) === true;
    } catch {
      return false;
    }
  }

  /** Revisjon av en avvisning i en EGEN transaksjon (aktørens tenant). Skriver aldri rå subject og aldri input-tekst utover en lukket årsakskode. */
  private async auditDenial(actor: IdentityContext, action: LinkAuditAction, reason: LinkDenialReason, payload: Record<string, unknown>): Promise<void> {
    await withTenantTransaction(this.pool, actor.tenant_id, (client) =>
      writeAudit(client, actor, { type: "idp_link_denied", decision: "DENY", reason, action: `${action}_idp_link`, payload: { action, ...payload } })
    );
  }

  /**
   * B-L1: ruten avviser en forespørsel med kontrolltegn i fritekstfeltene FØR noe røres (400), og kaller denne for at avvisningen skal revideres: lukket kode `invalid_input`, nyttelasten har kun handlingen - aldri feltverdien.
   * Kun for ruten etter at eier-porten er passert (en ikke-eier skriver aldri revisjonsrader her).
   */
  async auditMalformedRequest(actor: IdentityContext, action: LinkAuditAction): Promise<void> {
    await this.auditDenial(actor, action, "invalid_input", {});
  }

  async createLink(actor: IdentityContext, input: { person_id: string; issuer: string; subject: string }): Promise<CreateLinkResult> {
    if (!validInput(input)) {
      await this.auditDenial(actor, "create", "invalid_input", {});
      return { ok: false, reason: "invalid_input" };
    }
    const ref = subjectRef(input.issuer, input.subject);
    const audit = { target_person_id: input.person_id, issuer: input.issuer, subject_ref: ref };
    if (actor.auth_strength !== "signed") {
      await this.auditDenial(actor, "create", "step_up_required", audit);
      return { ok: false, reason: "step_up_required" };
    }
    if (!(await this.authorized(actor, input.person_id))) {
      await this.auditDenial(actor, "create", "not_authorized", audit);
      return { ok: false, reason: "not_authorized" };
    }
    const approvalRef = approvalRefOf(actor);
    return withTenantTransaction(this.pool, actor.tenant_id, async (client): Promise<CreateLinkResult> => {
      const deny = async (reason: LinkDenialReason): Promise<CreateLinkResult> => {
        await writeAudit(client, actor, { type: "idp_link_denied", decision: "DENY", reason, action: "create_idp_link", payload: { action: "create", ...audit } });
        return { ok: false, reason };
      };
      const membership = await client.query("SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [input.person_id, actor.tenant_id]);
      if (!membership.rowCount) return deny("membership_missing");
      const existing = await client.query(`SELECT ${COLUMNS} FROM identity_provider_links WHERE issuer = $1 AND subject = $2 FOR UPDATE`, [input.issuer, input.subject]);
      const row = existing.rows[0] as Record<string, unknown> | undefined;
      if (row !== undefined) {
        if (row["person_id"] !== input.person_id) return deny("subject_linked_to_other_person");
        if (row["status"] === "active") {
          await writeAudit(client, actor, { type: "idp_link_unchanged", decision: "ALLOW", reason: "already_linked", action: "create_idp_link", payload: { link_id: row["link_id"], ...audit, approval_ref: approvalRef } });
          return { ok: true, link: rowToLink(row), outcome: "unchanged" };
        }
        const revived = await client.query(
          `UPDATE identity_provider_links SET status = 'active', revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, linked_at = now(), linked_by = $2, approval_ref = $3
            WHERE link_id = $1 AND status = 'revoked' RETURNING ${COLUMNS}`,
          [row["link_id"], actor.person_id, approvalRef]
        );
        const link = rowToLink(revived.rows[0] as Record<string, unknown>);
        await writeAudit(client, actor, { type: "idp_link_reactivated", decision: "ALLOW", reason: "explicit_owner_action", action: "create_idp_link", payload: { link_id: link.link_id, ...audit, approval_ref: approvalRef } });
        return { ok: true, link, outcome: "reactivated" };
      }
      const linkId = this.options.newLinkId?.() ?? `idpl_${randomUUID()}`;
      // ON CONFLICT DO NOTHING (uten mål): en rad i en ANNEN tenant (usynlig for RLS) gir en stille konflikt i stedet for en feil som avbryter transaksjonen.
      const inserted = await client.query(
        `INSERT INTO identity_provider_links (link_id, tenant_id, person_id, issuer, subject, linked_by, approval_ref) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
        [linkId, actor.tenant_id, input.person_id, input.issuer, input.subject, actor.person_id, approvalRef]
      );
      if (!inserted.rowCount) return deny("subject_linked_elsewhere");
      const link = rowToLink(inserted.rows[0] as Record<string, unknown>);
      await writeAudit(client, actor, { type: "idp_link_created", decision: "ALLOW", reason: "explicit_owner_action", action: "create_idp_link", payload: { link_id: link.link_id, ...audit, approval_ref: approvalRef } });
      return { ok: true, link, outcome: "created" };
    });
  }

  /**
   * Revokerer en kobling (tombstone, ingen sletting). Risikoreduserende: krever autorisasjon og minst `active` (ikke `passive`), men ikke signert enhet - slik at en kompromittert kobling kan stoppes raskt (samme
   * prinsipp som kill switch/pause i step-up-unntakene). Idempotent: en allerede revokert eller ukjent kobling gir `not_found`.
   */
  async revokeLink(actor: IdentityContext, input: { link_id: string; reason: string }): Promise<RevokeLinkResult> {
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (typeof input.link_id !== "string" || input.link_id.length < 8 || input.link_id.length > 80 || hasControlChar(input.link_id) || reason.length < 1 || reason.length > 200 || hasControlChar(reason)) {
      await this.auditDenial(actor, "revoke", "invalid_input", {});
      return { ok: false, reason: "invalid_input" };
    }
    if (actor.auth_strength === "passive") {
      await this.auditDenial(actor, "revoke", "step_up_required", { link_id: input.link_id });
      return { ok: false, reason: "step_up_required" };
    }
    return withTenantTransaction(this.pool, actor.tenant_id, async (client): Promise<RevokeLinkResult> => {
      const found = await client.query(`SELECT ${COLUMNS} FROM identity_provider_links WHERE link_id = $1 FOR UPDATE`, [input.link_id]);
      const row = found.rows[0] as Record<string, unknown> | undefined;
      const deny = async (why: LinkDenialReason, payload: Record<string, unknown>): Promise<RevokeLinkResult> => {
        await writeAudit(client, actor, { type: "idp_link_denied", decision: "DENY", reason: why, action: "revoke_idp_link", payload: { action: "revoke", link_id: input.link_id, ...payload } });
        return { ok: false, reason: why };
      };
      if (row === undefined) return deny("not_found", {});
      const personId = row["person_id"] as string;
      if (!(await this.authorized(actor, personId))) return deny("not_authorized", { target_person_id: personId });
      if (row["status"] !== "active") return deny("not_found", { target_person_id: personId });
      // WP-SEC2 K7e: `reason` er eierens FRITEKST og lagres i `revoke_reason`: skann FØRST og kutt etterpå (aldri en rå hemmelighet i raden; revisjonen bærer ikke begrunnelsen).
      const done = await client.query(
        `UPDATE identity_provider_links SET status = 'revoked', revoked_at = now(), revoked_by = $2, revoke_reason = $3 WHERE link_id = $1 AND status = 'active' RETURNING ${COLUMNS}`,
        [input.link_id, actor.person_id, clipRedacted(reason, 200)]
      );
      const link = rowToLink(done.rows[0] as Record<string, unknown>);
      await writeAudit(client, actor, {
        type: "idp_link_revoked", decision: "ALLOW", reason: "explicit_owner_action", action: "revoke_idp_link",
        payload: { link_id: link.link_id, target_person_id: link.person_id, issuer: link.issuer, subject_ref: subjectRef(link.issuer, link.subject), approval_ref: approvalRefOf(actor) }
      });
      return { ok: true, link };
    });
  }

  /** Aktørens egen tenants koblinger for en person (kun eier-autorisert; ingen skriving). */
  async listForPerson(actor: IdentityContext, personId: string): Promise<{ ok: true; links: IdpLink[] } | { ok: false; reason: LinkDenialReason }> {
    if (typeof personId !== "string" || personId.length < 1 || personId.length > 200 || hasControlChar(personId)) {
      await this.auditDenial(actor, "list", "invalid_input", {});
      return { ok: false, reason: "invalid_input" };
    }
    if (!(await this.authorized(actor, personId))) {
      await this.auditDenial(actor, "list", "not_authorized", { target_person_id: personId });
      return { ok: false, reason: "not_authorized" };
    }
    const rows = await withTenantTransaction(this.pool, actor.tenant_id, (client) =>
      client.query(`SELECT ${COLUMNS} FROM identity_provider_links WHERE person_id = $1 ORDER BY linked_at DESC, link_id`, [personId])
    );
    return { ok: true, links: rows.rows.map((r) => rowToLink(r as Record<string, unknown>)) };
  }

  /**
   * Pre-auth oppslag: den AKTIVE koblingen for (issuer, subject), eller `null`. Skriver ingenting, gir ingen autoritet (medlemskap/enhet/space slås opp etterpå av de vanlige RLS-skopede tjenestene). Går gjennom
   * tenant-katalogen og leser per tenant med riktig RLS-kontekst i ÉN transaksjon; en feil (katalogen, databasen) kastes (fail closed - aldri tolket som «ingen kobling»).
   */
  async resolve(issuer: string, subject: string): Promise<ResolvedLink | null> {
    if (!validInput({ person_id: "x", issuer, subject })) return null;
    const tenantIds = await listAllTenantIds(this.pool, MAX_TENANTS_SCANNED, { quiet: true });
    if (tenantIds.length >= MAX_TENANTS_SCANNED) console.warn(JSON.stringify({ msg: "idp_link_resolve_tenant_cap_reached", cap: MAX_TENANTS_SCANNED }));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const tenantId of tenantIds) {
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
        const hit = await client.query("SELECT link_id, tenant_id, person_id FROM identity_provider_links WHERE issuer = $1 AND subject = $2 AND status = 'active'", [issuer, subject]);
        const row = hit.rows[0] as ResolvedLink | undefined;
        if (row !== undefined) {
          await client.query("COMMIT");
          return { link_id: row.link_id, tenant_id: row.tenant_id, person_id: row.person_id };
        }
      }
      await client.query("COMMIT");
      return null;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

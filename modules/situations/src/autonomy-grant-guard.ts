import type pg from "pg";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";
import { SituationActActionForbiddenError } from "./autonomy-guard.ts";
import type { SituationAutonomyPolicy } from "./types.ts";

/**
 * WP-AUTONOMY1 (D-41): reglene for å GI autonomi gjennom produktet (opprette, erstatte eller gjenopprette en auto-ACT-binding). Rene og fail-closed. Motoren bruker dem KUN når den har fått `autonomyGrant`
 * (`JARVIS_CONTROL_AUTONOMY_GRANT=on`); uten den er skrivingen uendret. Vaktene i `autonomy-guard.ts` (fysiske navnerom, `autonomy_bindable`) og `autonomy-scope.ts` gjelder alltid i tillegg.
 */

/** `expires_at` med denne verdien betyr eksplisitt «uten utløp» (kun med innvilgelsesflyten). Et UTELATT utløp ved erstatning arves fra raden. */
export const AUTONOMY_NEVER_EXPIRES = "never";

/** Stabil avslagskode, aldri parameterverdier. Kort prefiks: gatewayen klipper feilteksten ved 80 tegn (og et nøstet kall bærer allerede `tool_failed:`). */
export class SituationAutonomyGrantRefusedError extends Error {
  constructor(public readonly code: string) {
    super(`autonomy_grant_refused:${code}`);
    this.name = "SituationAutonomyGrantRefusedError";
  }
}

/** Kastet ved gjenoppretting: `nothing_to_restore` | `image_incomplete` | `domain_has_bindings` | `grant_not_configured`. */
export class SituationAutonomyRestoreError extends Error {
  constructor(public readonly code: "nothing_to_restore" | "image_incomplete" | "domain_has_bindings" | "grant_not_configured") {
    super(`situation_autonomy_restore_refused:${code}`);
    this.name = "SituationAutonomyRestoreError";
  }
}

/** Én binding slik den sto da den ble tilbakekalt: alt som trengs for å lage den på nytt (lest fra revisjonsraden `autonomy_binding.revoked`). */
export interface RevokedAutonomyBinding {
  scope_key: string;
  tool_id: string;
  action: string;
  enabled: boolean;
  parameters: Record<string, JsonValue>;
  expires_at: string | null;
  max_acts_per_day: number;
  acts_window_start: string | null;
  acts_in_window: number;
}

/** Siste tilbakekall for (rom, domene). `complete: false` = bildet kan ikke gjenskapes nøyaktig (eldre rad, redigert eller avkortet verdi): ingenting gjenopprettes. */
export type RevokedAutonomyImage =
  | { complete: false; source_audit_id: string; revoked_at: string }
  | { complete: true; source_audit_id: string; revoked_at: string; bindings: RevokedAutonomyBinding[] };

export type AutonomyGrantAuditEntry =
  | { kind: "granted"; identity: IdentityContext; domain: string; memory_space: MemorySpace; scope_key: string; before: SituationAutonomyPolicy | null; after: SituationAutonomyPolicy }
  | { kind: "restored"; identity: IdentityContext; domain: string; memory_space: MemorySpace; after: SituationAutonomyPolicy[]; source_audit_id: string };

/** Revisjonsraden skrives med den GITTE klienten = i SAMME transaksjon som skrivingen: kaster den, rulles skrivingen tilbake. */
export type AutonomyGrantAuditHook = (client: pg.PoolClient, entry: AutonomyGrantAuditEntry) => Promise<void>;

export interface AutonomyGrantOptions {
  audit: AutonomyGrantAuditHook;
  /** Leser siste tilbakekall for (rom, domene) med den gitte klienten (samme transaksjon og domenelås som gjenopprettingen). `null` = ingen tilbakekall å gjenopprette. */
  readRevoked: (client: pg.PoolClient, tenantId: string, memorySpace: MemorySpace, domain: string) => Promise<RevokedAutonomyImage | null>;
}

/**
 * Hvem kan GI autonomi: eieren selv (aktøren må være identiteten), aldri en delegat, og kun fra en enhetssignert økt på en skriftlig eierflate (samme regel som step-up: web/desktop/api/mobile; aldri tale, Telegram eller klokke).
 */
function grantIdentityDenial(identity: IdentityContext | undefined, actorPersonId: string | undefined, requireStepUp = true): string | undefined {
  if (identity === undefined) return "identity_missing";
  if (identity.person_id !== actorPersonId) return "identity_mismatch";
  if (identity.delegation_id !== undefined) return "delegated_identity";
  return requireStepUp ? ownerStepUpDenial(identity) : undefined;
}

/** Kast = ingenting skrives. Gatewayen håndhever det samme; dette er motorens egen port, så ingen annen vei til skrivingen kan omgå den. */
export function assertGrantIdentity(identity: IdentityContext | undefined, actorPersonId: string | undefined): asserts identity is IdentityContext {
  const denial = grantIdentityDenial(identity, actorPersonId);
  if (denial !== undefined) throw new SituationAutonomyGrantRefusedError(denial);
}

/** Kastet når en FJERNING ville gjort autonomien videre uten myndigheten som kreves for å gi (ingenting slettes). Kort prefiks (gatewayen klipper ved 80 tegn). */
export class SituationAutonomyWideningRefusedError extends Error {
  constructor(public readonly code: string) {
    super(`widening_refused:${code}`);
    this.name = "SituationAutonomyWideningRefusedError";
  }
}

/**
 * En fjerning som gjør effektiv autonomi VIDERE (`removalWidens`) krever samme myndighet som å gi: eieren selv, ikke delegert, aldri et modellbetjent kall, og step-up (enhetssignert økt fra en eierflate) der kanalbindingen håndheves
 * (uten håndheving er kanalen ikke bekreftet, så den kan ikke kreves). Innsnevrende fjerning (tilbakekall) har ingen slike krav.
 */
export function assertWideningRemoval(identity: IdentityContext | undefined, actorPersonId: string | undefined, options: { modelServed: boolean; requireStepUp: boolean }): void {
  if (options.modelServed) throw new SituationAutonomyWideningRefusedError("model_origin");
  const denial = grantIdentityDenial(identity, actorPersonId, options.requireStepUp);
  if (denial !== undefined) throw new SituationAutonomyWideningRefusedError(denial);
}

/** Identitetsfelt som ToolGateway avviser når de avviker fra den autonome identiteten: en binding med et annet felt ville aldri lykkes, og avvises derfor ved binding. */
const BOUND_IDENTITY_FIELDS = ["tenant_id", "person_id", "actor_person_id"] as const;

type TargetSchema = { safeParse(value: unknown): { success: true } | { success: false; error: { issues: Array<{ path: Array<string | number>; code: string }> } } };

/**
 * Bindingens mål og parametre slik de faktisk vil bli kalt: kun risikoklasse A og B (C/D styres av godkjenning og kan aldri utføres autonomt; dybdeforsvar bak manifest-invarianten), identitetsfelt må være bindingens egne,
 * og de RENDRETE parametrene må bestå verktøyets eget skjema. `rendered` er parametrene med eksempelverdier for plassholderne.
 */
export function assertGrantableBinding(
  toolId: string,
  action: string,
  definition: { readonly capability_class?: unknown; readonly input_schema?: unknown } | undefined,
  rendered: Record<string, JsonValue>,
  expected: { tenant_id: string; person_id: string }
): void {
  const risk = definition?.capability_class;
  if (risk !== "A" && risk !== "B") throw new SituationActActionForbiddenError(toolId, action, "action_not_bindable");
  const schema = definition?.input_schema as Partial<TargetSchema> | undefined;
  if (typeof schema?.safeParse !== "function") throw new SituationAutonomyGrantRefusedError("target_schema_unavailable");
  for (const field of BOUND_IDENTITY_FIELDS) {
    const supplied = rendered[field];
    if (supplied === undefined || supplied === null) continue;
    if (supplied !== (field === "tenant_id" ? expected.tenant_id : expected.person_id)) throw new SituationAutonomyGrantRefusedError(`parameters_scope_mismatch:${field}`);
  }
  const parsed = schema.safeParse(rendered) as ReturnType<TargetSchema["safeParse"]>;
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // Kun sti og feiltype (aldri verdien) i avslaget. Kort kode (se feilklassen).
    throw new SituationAutonomyGrantRefusedError(`bad_parameters:${issue === undefined ? "parameters" : `${issue.path.join(".") || "parameters"}:${issue.code}`}`);
  }
}

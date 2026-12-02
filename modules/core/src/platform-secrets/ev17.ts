import { PLAN_MAX_AGE_DAYS, assertValidNow, assessRotation, type RotationPolicyTable } from "./rotation.ts";
import { listStaleEntries, type RotationFacts, type StaleFinding, type StaleOptions } from "./stale.ts";
import type { PlatformSecretEntry } from "./types.ts";

/**
 * WP-MC5a (K7, VT3): KONTRAKTEN mot EV-17 (Credential & Identity Self-Maintenance, `modules/self-modification/src/evolution/credentials.ts`). Selve koblingen (EV-17-seksjonen i `apps/api/src/evolution-source.ts`) er
 * DEFERRED (WP-OPS2a roerer samme fil) - denne modulen er den rene, testede kontrakten:
 *   1. `toEv17CredentialStates`: hver LEVENDE plattform-hemmelighet (active/rotation_due) som en `CredentialState` (`ref` = platform_secret_id, `expires_at` = rotasjonsfristen). `assessCredential` gir da
 *      `expiring_soon`/`expired` uten at EV-17 trenger kjenne registeret. `special` er `root` uten utloep (ingen kalenderfrist). `retired` er ikke levende og tas ikke med; `not_migrated` tas KUN med (som utloept)
 *      naar en paakrevd rotasjonshendelse er notert og ikke besvart (fiks-runde 1, B-M2).
 *   2. `buildStaleReport`: en SANERT, versjonert rapport (kun id/klasse/kategori/miljoe/funntype/alvor/dager og tellinger). INGEN pekere (sti/noekkel/legacy), ingen navn/formaal, ingen tjenester: den kan gis til
 *      tenant-runtime-siden (eier-kontrollsenter) som en FIL (samme moenster som backup-statusfilen) uten at `jarvis_app` faar tilgang til plattformtabellene.
 * Typene er strukturelt identiske med EV-17s (core kan ikke importere self-modification; en test i apps/api bekrefter at `assessCredential` godtar dem).
 */
export interface Ev17CredentialState {
  ref: string;
  kind: "short_lived_token" | "oauth" | "api_key" | "root";
  expires_at: string | null;
  last_refresh_ok: boolean | null;
  scopes_granted: readonly string[];
  scopes_required: readonly string[];
  revoked: boolean;
}

export function toEv17CredentialStates(entries: readonly PlatformSecretEntry[], now: Date, policy: RotationPolicyTable = PLAN_MAX_AGE_DAYS, facts: RotationFacts = {}): Ev17CredentialState[] {
  assertValidNow(now);
  const out: Ev17CredentialState[] = [];
  for (const e of entries) {
    // En `not_migrated` oppføring er ikke levende, men en PAAKREVD rotasjonshendelse som ikke er besvart (fiks-runde 1, B-M2) skal ikke vaere usynlig: den eksporteres som UTLOEPT.
    if (e.status === "not_migrated" && facts.pending_event?.has(e.platform_secret_id) === true) {
      out.push({
        ref: e.platform_secret_id, kind: e.risk_class === "special" ? "root" : "api_key", expires_at: new Date(now.getTime() - 1).toISOString(), last_refresh_ok: null, scopes_granted: [], scopes_required: [], revoked: false
      });
      continue;
    }
    if (e.status !== "active" && e.status !== "rotation_due") continue;
    const a = assessRotation(e, now, policy);
    let expires: Date | null = a.due_at;
    // En rotasjon som er paakrevd NAA (hendelse, eller kalenderen er naadd) skal se ut som utloept for EV-17, selv om kalenderfristen ligger frem i tid.
    if (a.due && (expires === null || expires.getTime() >= now.getTime())) expires = new Date(now.getTime() - 1);
    out.push({
      ref: e.platform_secret_id,
      kind: e.risk_class === "special" ? "root" : "api_key",
      expires_at: expires === null ? null : expires.toISOString(),
      last_refresh_ok: null,
      scopes_granted: [],
      scopes_required: [],
      revoked: false
    });
  }
  return out;
}

/**
 * FILKONTRAKTEN mot EV-17 (versjonert): det en plattform-prosess (CLI/MC9-sveip) skriver og en FREMTIDIG EV-17-kilde i api leser (samme mønster som backup-statusfilen: skrivebeskyttet fil, aldri DB-tilgang for
 * `jarvis_app`). Kun `Ev17CredentialState`-er: referanse (= platform_secret_id, en stabil identitet uten verdi) og utløp; ingen pekere, navn, formål eller tjenester.
 */
export interface PlatformEv17Export {
  schema: "platform-ev17-states/v1";
  generated_at: string;
  states: Ev17CredentialState[];
}

export function buildEv17Export(entries: readonly PlatformSecretEntry[], now: Date, policy: RotationPolicyTable = PLAN_MAX_AGE_DAYS, facts: RotationFacts = {}): PlatformEv17Export {
  assertValidNow(now);
  return { schema: "platform-ev17-states/v1", generated_at: now.toISOString(), states: toEv17CredentialStates(entries, now, policy, facts) };
}

export interface PlatformStaleReport {
  schema: "platform-stale-report/v1";
  generated_at: string;
  counts: { total: number; active: number; not_migrated: number; rotation_due: number; retired: number; stale: number };
  findings: StaleFinding[];
}

export function buildStaleReport(entries: readonly PlatformSecretEntry[], now: Date, options: StaleOptions = {}): PlatformStaleReport {
  const findings = listStaleEntries(entries, now, options);
  const byStatus = (s: PlatformSecretEntry["status"]): number => entries.filter((e) => e.status === s).length;
  return {
    schema: "platform-stale-report/v1",
    generated_at: now.toISOString(),
    counts: {
      total: entries.length, active: byStatus("active"), not_migrated: byStatus("not_migrated"), rotation_due: byStatus("rotation_due"), retired: byStatus("retired"),
      stale: new Set(findings.map((f) => f.platform_secret_id)).size
    },
    findings
  };
}

import { createHash } from "node:crypto";

/**
 * WP-MC5b (K7, VT6, HF3 §6.2): den LUKKEDE allowlisten for sanitert eksport av en tenants data til staging. ALT som ikke står her kan ikke eksporteres: en NY tabell (eller kolonne) er ikke eksporterbar før noen bevisst har klassifisert den HER, med en behandling per kolonne.
 * Hver kolonne har nøyaktig én behandling:
 *   - `pseudonym`: direkte identifikator (id, navn, e-post, telefon, organisasjonsnummer, kontonummer) -> deterministisk, saltet HMAC per eksport (samme verdi gir samme pseudonym i HELE eksporten, så relasjoner holder; saltet forkastes etter kjøringen);
 *   - `enum` / `enum_array` / `pattern` / `timestamp`: ikke-identifiserende, LUKKET form (en verdi utenfor settet er en FEIL, aldri en stille gjennomføring);
 *   - `remove`: fritekst og pekere fjernes (en ikke-null verdi erstattes av `replacement`; null forblir null).
 * Fritekst eksporteres ALDRI (heller ikke «skannet»): navn lar seg ikke oppdage av en skanner, så eneste trygge behandling er fjerning. Skanneren (`scanForSecrets` + PII-detektorene) kjøres likevel over HELE utdata som siste sperre.
 * Rekkefølgen er innsettingsrekkefølgen i staging (fremmednøkler). Allowlisten har en versjon og et avtrykk (`allowlistDigest`); en eksportfil laget under en annen allowlist avvises ved innlasting (`allowlist_stale`).
 */
export const EXPORT_ALLOWLIST_VERSION = "v1";

export type ExportColumnType = "text" | "timestamptz" | "text[]" | "jsonb";
/** Typer pseudonymer; hver har et fast, gjenkjennelig SYNTETISK format (se `pseudonym.ts`) som aldri kan være en ekte verdi. */
export const PSEUDONYM_KINDS = ["tenant_id", "person_id", "entity_id", "org_name", "person_name", "unit_name", "org_number", "email", "phone", "account_number"] as const;
export type PseudonymKind = (typeof PSEUDONYM_KINDS)[number];

export type ExportTreatment =
  | { readonly t: "pseudonym"; readonly kind: PseudonymKind }
  | { readonly t: "enum"; readonly values: readonly string[] }
  | { readonly t: "enum_array"; readonly values: readonly string[]; readonly max: number }
  /** Kun for en LITEN, lukket form uten rom for navn (f.eks. landskode `^[A-Z]{2}$`); `max` er et hardt tak på lengden (høyst 8). */
  | { readonly t: "pattern"; readonly re: RegExp; readonly max: number }
  | { readonly t: "timestamp" }
  /** Ikke-null verdier erstattes av `replacement` (null er lovlig kun for nullbare kolonner); en null-verdi forblir null. */
  | { readonly t: "remove"; readonly replacement: string | null | Readonly<Record<string, never>> };

export interface ExportColumn {
  readonly name: string;
  readonly type: ExportColumnType;
  readonly nullable: boolean;
  readonly treatment: ExportTreatment;
}

export interface ExportTable {
  readonly table: string;
  /** Fast SQL-vilkår (kun `$1` = tenant-id) som avgrenser radene til tenanten; aldri bygget av inndata. */
  readonly scope: string;
  readonly order_by: string;
  readonly columns: readonly ExportColumn[];
}

const col = (name: string, type: ExportColumnType, nullable: boolean, treatment: ExportTreatment): ExportColumn => Object.freeze({ name, type, nullable, treatment: Object.freeze(treatment) });
const TIMESTAMP: ExportTreatment = { t: "timestamp" };
const ROLES = ["owner", "viewer_auditor", "system", "admin", "finance", "marketing", "developer", "support", "operator"] as const;
const REMOVED = "[fjernet]";

export const EXPORT_ALLOWLIST: readonly ExportTable[] = Object.freeze([
  Object.freeze({
    table: "tenants", scope: "tenant_id = $1", order_by: "tenant_id",
    columns: Object.freeze([
      col("tenant_id", "text", false, { t: "pseudonym", kind: "tenant_id" }),
      col("name", "text", false, { t: "pseudonym", kind: "org_name" }),
      col("kind", "text", false, { t: "enum", values: ["person", "business"] }),
      col("created_at", "timestamptz", false, TIMESTAMP)
    ])
  }),
  Object.freeze({
    table: "people", scope: "person_id IN (SELECT person_id FROM person_tenants WHERE tenant_id = $1)", order_by: "person_id",
    columns: Object.freeze([
      col("person_id", "text", false, { t: "pseudonym", kind: "person_id" }),
      col("display_name", "text", false, { t: "pseudonym", kind: "person_name" }),
      col("created_at", "timestamptz", false, TIMESTAMP)
    ])
  }),
  Object.freeze({
    table: "person_tenants", scope: "tenant_id = $1", order_by: "person_id",
    columns: Object.freeze([
      col("person_id", "text", false, { t: "pseudonym", kind: "person_id" }),
      col("tenant_id", "text", false, { t: "pseudonym", kind: "tenant_id" }),
      // den eldre rollen er fritekst i skjemaet, men koden skriver kun disse tre: en annen verdi er en FEIL (utvid listen bevisst, ikke stille)
      col("role", "text", false, { t: "enum", values: ["owner", "member", "delegate"] }),
      col("status", "text", false, { t: "enum", values: ["invited", "active", "suspended", "revoked"] }),
      col("status_reason", "text", true, { t: "remove", replacement: REMOVED }),
      col("status_changed_at", "timestamptz", false, TIMESTAMP),
      col("org_roles", "text[]", false, { t: "enum_array", values: ROLES, max: 9 }),
      col("limits", "jsonb", false, { t: "remove", replacement: Object.freeze({}) }),
      col("valid_from", "timestamptz", true, TIMESTAMP),
      col("valid_to", "timestamptz", true, TIMESTAMP),
      // Medlemskapets EPOKE (en server-eid teller som databasevakten øker ved hver reell endring; sesjoner binder seg til den) er IKKE en kolonne her: en import skal aldri skrive den, så staging får databasens standardverdi og en egen historikk
      // (fiksrunde 1, A-M2b). Eksportfilen har ingen epoke, og et heltall finnes ikke lenger som behandling eller kolonnetype i den lukkede ordlisten.
      col("updated_at", "timestamptz", false, TIMESTAMP)
    ])
  }),
  Object.freeze({
    table: "organizations", scope: "tenant_id = $1", order_by: "org_id",
    columns: Object.freeze([
      col("org_id", "text", false, { t: "pseudonym", kind: "entity_id" }),
      col("tenant_id", "text", false, { t: "pseudonym", kind: "tenant_id" }),
      col("name", "text", false, { t: "pseudonym", kind: "org_name" }),
      col("created_at", "timestamptz", false, TIMESTAMP),
      col("legal_name", "text", true, { t: "pseudonym", kind: "org_name" }),
      col("registration_id", "text", true, { t: "pseudonym", kind: "org_number" }),
      col("jurisdiction", "text", true, { t: "pattern", re: /^[A-Z]{2}$/, max: 2 }),
      col("ownership_relation", "text", false, { t: "enum", values: ["owner_controlled", "external"] }),
      col("lifecycle_state", "text", false, { t: "enum", values: ["active", "suspended", "offboarding", "archived", "delete_pending", "deleted"] }),
      col("lifecycle_changed_at", "timestamptz", false, TIMESTAMP),
      col("owner_person_id", "text", true, { t: "pseudonym", kind: "person_id" }),
      // sikkerhetsnivå er en åpen etikett uten kjent, lukket vokabular: fjernes
      col("security_tier", "text", true, { t: "remove", replacement: null }),
      col("updated_at", "timestamptz", false, TIMESTAMP)
    ])
  }),
  Object.freeze({
    table: "business_units", scope: "tenant_id = $1", order_by: "business_unit_id",
    columns: Object.freeze([
      col("business_unit_id", "text", false, { t: "pseudonym", kind: "entity_id" }),
      col("tenant_id", "text", false, { t: "pseudonym", kind: "tenant_id" }),
      col("name", "text", false, { t: "pseudonym", kind: "unit_name" }),
      col("status", "text", false, { t: "enum", values: ["active", "archived"] }),
      // en PEKER til en budsjettprofil (MC-10): fjernes
      col("budget_profile", "text", true, { t: "remove", replacement: null }),
      col("created_at", "timestamptz", false, TIMESTAMP),
      col("updated_at", "timestamptz", false, TIMESTAMP)
    ])
  })
]);

export function exportTable(name: string): ExportTable | undefined {
  return EXPORT_ALLOWLIST.find((t) => t.table === name);
}

function describeTreatment(t: ExportTreatment): unknown {
  switch (t.t) {
    case "pseudonym": return { t: t.t, kind: t.kind };
    case "enum": return { t: t.t, values: [...t.values] };
    case "enum_array": return { t: t.t, values: [...t.values], max: t.max };
    case "pattern": return { t: t.t, re: t.re.source, max: t.max };
    case "timestamp": return { t: t.t };
    case "remove": return { t: t.t, replacement: t.replacement };
  }
}

/** Avtrykket av HELE allowlisten (tabeller, rekkefølge, vilkår, kolonner, typer, behandlinger): endres noe, endres avtrykket, og eldre eksportfiler avvises. */
export function allowlistDigest(allowlist: readonly ExportTable[] = EXPORT_ALLOWLIST): string {
  const canonical = allowlist.map((t) => ({
    table: t.table, scope: t.scope, order_by: t.order_by, columns: t.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, treatment: describeTreatment(c.treatment) }))
  }));
  return createHash("sha256").update(JSON.stringify({ version: EXPORT_ALLOWLIST_VERSION, tables: canonical })).digest("hex");
}

/** Lesbar oversikt (til `allowlist`-kommandoen): tabell -> kolonne -> behandling. Aldri data. */
export function describeAllowlist(allowlist: readonly ExportTable[] = EXPORT_ALLOWLIST): string[] {
  const lines: string[] = [];
  for (const t of allowlist) {
    lines.push(`${t.table}  (rader: ${t.scope})`);
    for (const c of t.columns) {
      const d = describeTreatment(c.treatment) as { t: string; kind?: string; values?: string[]; replacement?: unknown };
      const how = d.t === "pseudonym" ? `pseudonym (${d.kind})` : d.t === "enum" ? `lukket sett (${(d.values ?? []).join("|")})` : d.t === "enum_array" ? `lukket sett, liste (${(d.values ?? []).join("|")})` : d.t === "remove" ? `fjernes (erstattes av ${JSON.stringify(d.replacement)})` : d.t;
      lines.push(`  ${c.name}: ${how}${c.nullable ? " [kan være null]" : ""}`);
    }
  }
  return lines;
}

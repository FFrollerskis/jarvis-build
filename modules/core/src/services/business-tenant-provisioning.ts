import { randomUUID } from "node:crypto";
import type pg from "pg";
import { assertNoExternalTenantInOwnerTenants, deriveOrgOwnershipRelation, parseOrgLegalIdentity, type OrgLegalIdentity, type OrgOwnershipRelation } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { scanForSecrets } from "./secret-scan.ts";
import { listBusinessTenantIds } from "./tenant-catalog.ts";

/**
 * WP-D2 (JARVIS-044 / Q-44 / Q-48, mandat D-450): EIER-INITIERT, IDEMPOTENT provisjonering av en bedrifts-tenant.
 *
 * PROBLEMET (D-396): seeden lager kun en `person`-tenant og ett `personal`-space, mens ALLE business-/situasjonssveip enumererer `kind='business'`
 * (`listBusinessTenantIds`) - så hvert sveip er en no-op på NAS til noen oppretter en business-tenant. D-396 la til en synlig advarsel
 * (`business_sweeps_no_business_tenants`) men BEVISST ingen automatikk: hvilken tenant som er «business» er en topologibeslutning (Q-44/Q-48) som
 * kun Tobias tar. Denne tjenesten er derfor ALDRI koblet til oppstart, seed eller migrering - den kjøres bare av to eier-veier:
 *   (a) dashbord-ruten `POST /owner/business-tenants` (eier-grant + step-up + typet bekreftelse, bak `JARVIS_BUSINESS_TENANT_PROVISIONING`), og
 *   (b) NAS-CLI-en `apps/api/src/provision-business-tenant-main.ts` (admin-DB-tilgang = eierens egen vertshandling, som `enroll-ticket`).
 * Den er ALDRI et modellverktøy (ingen `ToolDefinition`, ikke i `CHAT_ACT_TIER`).
 *
 * Hva som opprettes (alt i ÉN transaksjon, alt `ON CONFLICT DO NOTHING` -> samme slug/navn gir samme tenant, aldri duplikater):
 *   - `tenants(kind='business')`,
 *   - `memory_spaces` for `business` og `project` (TENANT_MODEL.md §1),
 *   - `person_tenants(role='owner')` for eieren,
 *   - to audit-rader (i den nye tenanten og i eierens primære tenant).
 * «Standard RLS-roller/grants» er ikke per tenant: RLS er GUC-basert (`jarvis.tenant_id`) og GRANT-ene til `jarvis_app` er globale (005_rls.sql), så en
 * ny tenant arver dem uten å opprette noe. Rapporten BEVISER i stedet isolasjonen (fremmed kontekst ser 0 rader) når rollen faktisk håndhever RLS.
 *
 * Det tenant-provisjonering IKKE gjør (eierens valg, Q-48 C): den utvider ikke `owner_tenants` i `credentialBinding`/`PolicyGateway`, den innrullerer ingen
 * enhet og den gir ingen bakgrunnsjobb tilgang til eierens Google-konto. `ownerActionsFor()` lister nøyaktig hva eieren selv må gjøre etterpå.
 *
 * WP-MC2 (HF3 MC-2, OS10/PC-2, KUN bak `JARVIS_MC_MEMBERSHIP_V2`; `options.membershipV2 === true`): PARAMETRISERT eierperson. Plattformeieren (initiatoren) trenger ikke lenger være tenantens eier: `input.tenant_owner` er en EKSPLISITT person.
 * Er den en ANNEN person enn initiatoren, er organisasjonen EKSTERN (`deriveOrgOwnershipRelation`): kun den eksterne eieren blir medlem (typet `owner`, aldri initiatoren), profilen merkes `external`, og tenanten kan ALDRI stå i
 * `owner_tenants` (vakt: `options.ownerTenants` her, og oppstartsvakten i api/worker). Med flagget PÅ skrives i tillegg organisasjonsprofilen (1:1 mot tenanten, juridisk identitet, eier, relasjon), medlemskap v2 (typet rolle) og
 * opprettelseshendelsen i livssyklushistorikken, i SAMME transaksjon. Med flagget AV kjører NØYAKTIG de samme setningene som før (en differensialtest låser sekvensen), og MC-input avvises FØR databasen røres.
 * En eksisterende tenant kan aldri gjøres ekstern ved provisjonering (eierskapsoverdragelse er en runbook-handling, HF3 §13.6).
 */

/** Space-ene en bedrifts-tenant får (TENANT_MODEL.md §1: «business, project, shared» - `shared` krever eksplisitt deling og opprettes ikke implisitt). */
export const BUSINESS_TENANT_SPACES = ["business", "project"] as const;
export const BUSINESS_TENANT_OWNER_ROLE = "owner";
export const BUSINESS_TENANT_ID_PREFIX = "tenant-";

/** Samme mønster som `OwnerConfig` (contracts/owner-config.ts): `[a-z0-9][a-z0-9_-]{1,63}`. */
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
/** 2-48 tegn, a-z0-9 og bindestrek, aldri bindestrek først/sist; `tenant-` + slug blir maks 55 tegn (< 64). */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])$/;
const MAX_NAME_LENGTH = 80;

export type BusinessTenantProvisioningErrorCode =
  | "name_invalid"
  | "slug_invalid"
  | "owner_invalid"
  | "tenant_exists_with_other_kind"
  | "tenant_name_mismatch"
  | "owner_person_not_found"
  // WP-MC2 (kun med JARVIS_MC_MEMBERSHIP_V2): ugyldig eier-/identitetsinput, MC-input uten flagg, profil som ikke stemmer med forespørselen, og en organisasjon som ikke er aktiv.
  | "tenant_owner_invalid"
  | "legal_identity_invalid"
  | "mc_input_requires_flag"
  | "org_profile_mismatch"
  | "org_not_active";

export class BusinessTenantProvisioningError extends Error {
  constructor(readonly code: BusinessTenantProvisioningErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "BusinessTenantProvisioningError";
  }
}

export interface ProvisionBusinessTenantInput {
  /** Visningsnavn, f.eks. «Kundeoppfølging AS». Eieren velger selv - ingenting utledes fra konfig. */
  name: string;
  /** Valgfri slug. Utledes ellers deterministisk fra navnet (`deriveBusinessTenantSlug`). tenant_id = `tenant-<slug>`. */
  slug?: string;
  /** WP-MC2 (kun med JARVIS_MC_MEMBERSHIP_V2): tenantens EIER, eksplisitt. Utelatt = initiatoren (dagens atferd). En annen person = EKSTERN organisasjon. `display_name` oppretter personen i `people` hvis den mangler. */
  tenant_owner?: { person_id: string; display_name?: string };
  /** WP-MC2 (kun med JARVIS_MC_MEMBERSHIP_V2): juridisk identitet (alle felt valgfrie), lagres i organisasjonsprofilen. */
  legal?: OrgLegalIdentity;
}

export interface ProvisionBusinessTenantOwner {
  owner_person_id: string;
  /** Eierens primære tenant (`JARVIS_TENANT_ID`) - får en egen audit-rad om hvem som opprettet den nye tenanten. */
  owner_tenant_id: string;
}

export interface ProvisionBusinessTenantOptions {
  /** Hvilken eier-vei som kjørte handlingen - kun for revisjonssporet. */
  via: "dashboard" | "cli";
  session_id?: string;
  device_id?: string;
  /** WP-MC2: `true` KUN når `JARVIS_MC_MEMBERSHIP_V2` er på (kallerne gir `membershipV2Enabled(env)`). AV/utelatt = nøyaktig main; MC-input avvises. */
  membershipV2?: boolean | undefined;
  /** WP-MC2: prosessens owner_tenants (`JARVIS_TENANT_ID` + `JARVIS_OWNER_EXTRA_TENANTS`). En EKSTERN tenant som står her avvises (fail closed) FØR noe skrives. Utelatt = kan ikke kontrolleres her (oppstartsvakten dekker det). */
  ownerTenants?: readonly string[] | undefined;
}

/** WP-MC2: organisasjonsdelen av planen (kun når MC-input er oppgitt). */
export interface BusinessTenantOrgPlan {
  relation: OrgOwnershipRelation;
  tenant_owner_person_id: string;
  tenant_owner_display_name?: string;
  legal: OrgLegalIdentity;
}

/** Ren forhåndsvisning (ingen DB): hva som VILLE blitt opprettet. Brukes av dry-run og av den typede bekreftelsen. */
export interface BusinessTenantPlan {
  tenant_id: string;
  name: string;
  slug: string;
  kind: "business";
  memory_spaces: readonly string[];
  owner_role: string;
  /** WP-MC2: finnes KUN når `tenant_owner`/`legal` er oppgitt (flagg PÅ); uten MC-input er planen nøyaktig main sin. */
  org?: BusinessTenantOrgPlan;
}

export interface BusinessTenantProvisioningReport extends Omit<BusinessTenantPlan, "org"> {
  /** `true` når ALT allerede fantes (en gjentatt kjøring endret ingenting). */
  idempotent_replay: boolean;
  created: { tenant: boolean; memory_spaces: string[]; membership: boolean };
  already_present: { tenant: boolean; memory_spaces: string[]; membership: boolean };
  /** Bevist ETTER commit: `jarvis_list_business_tenant_ids()` (det sveipene bruker) finner tenanten. `null` = kunne ikke kontrolleres. */
  visible_to_business_sweeps: boolean | null;
  /** Isolasjonsbevis fra en FREMMED tenant-kontekst. `enforced: false` = rollen omgår RLS (admin/CLI) og beviset sier ingenting. */
  rls_probe: { enforced: boolean | null; foreign_context_rows: { tenants: number; memory_spaces: number; person_tenants: number } | null; own_context_rows: { tenants: number; memory_spaces: number; person_tenants: number } | null };
  /** Nøyaktig hva eieren selv må gjøre/sette etterpå (Q-44/Q-48 er topologivalg, ikke noe denne tjenesten avgjør). */
  owner_actions: string[];
  /** WP-MC2: finnes KUN med flagget PÅ. */
  org?: { profile_created: boolean; relation: OrgOwnershipRelation; owner_person_id: string; lifecycle_state: string };
}

const COMBINING_MARKS = /[̀-ͯ]/g;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f<>]/;
// Fiks-runde 1 (F4): C1-kontrolltegn (U+0080-009F). `normalizeBusinessTenantName` er main sin og UROERT (flagg AV = main godtar dem); i MC-grenen (flagg PÅ) avvises de i navn og visningsnavn, i samme sett som kontraktens `FORBIDDEN_TEXT` og databasen.
// eslint-disable-next-line no-control-regex
const C1_CONTROL_CHARS = /[\u0080-\u009f]/;

/**
 * WP-SEC2 K7e: navn, visningsnavn og juridisk identitet er FRITEKST som lagres (`organizations`, `people`). En hemmelighetslignende verdi AVVISES (aldri stille redigert inn i et navn, og aldri lagret). Feilen nevner feltet, aldri teksten.
 * Kalles kun i MC-grenen (flagg PÅ): av `previewBusinessTenant` ved MC-input og av `provisionBusinessTenant` også uten MC-input (fiks-runde 1, F5); uten flagget er forhåndsvisningen og skrivingene nøyaktig main sine.
 */
function rejectSecretLikeText(code: "name_invalid" | "tenant_owner_invalid" | "legal_identity_invalid", field: string, text: string | undefined | null): void {
  if (text === undefined || text === null) return;
  if (scanForSecrets(text).findings.length > 0) throw new BusinessTenantProvisioningError(code, `${field} ser ut til å inneholde en hemmelighet`);
}

/** Kun MC-grenen (flagg PÅ): navnet (som lagres i `tenants.name` og `organizations.name`) har ingen C1-kontrolltegn og ser ikke ut som en hemmelighet. */
function validateMcName(name: string): void {
  if (C1_CONTROL_CHARS.test(name)) throw new BusinessTenantProvisioningError("name_invalid", "navn kan ikke inneholde kontrolltegn");
  rejectSecretLikeText("name_invalid", "navn", name);
}

/** Normaliserer visningsnavnet (NFC, trim, enkle mellomrom) og avviser kontrolltegn/`<>`/for kort/for langt. */
export function normalizeBusinessTenantName(raw: unknown): string {
  if (typeof raw !== "string") throw new BusinessTenantProvisioningError("name_invalid", "navn må være tekst");
  // Kontrolltegn (inkl. tab/linjeskift) avvises FØR mellomrom slås sammen - et linjeskift i et navn er aldri tilfeldig (logg-/header-injeksjon).
  if (FORBIDDEN_NAME_CHARS.test(raw)) throw new BusinessTenantProvisioningError("name_invalid", "navn kan ikke inneholde kontrolltegn, < eller >");
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > MAX_NAME_LENGTH) throw new BusinessTenantProvisioningError("name_invalid", `navn må være 2-${MAX_NAME_LENGTH} tegn`);
  return name;
}

/**
 * Deterministisk slug fra et navn: norske bokstaver translittereres (æ->ae, ø->o, å->a), diakritikk strippes, alt annet enn a-z0-9 blir bindestrek.
 * Ingen firmaendelse-magi («AS» beholdes): «Kundeoppfølging AS» -> `kundeoppfolging-as`. Vil eieren ha `kundeoppfolging`, oppgir hen slug selv.
 */
export function deriveBusinessTenantSlug(name: string): string {
  const base = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a").replace(/ß/g, "ss")
    .normalize("NFKD").replace(COMBINING_MARKS, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (!SLUG_PATTERN.test(base)) throw new BusinessTenantProvisioningError("slug_invalid", "kunne ikke utlede en gyldig slug fra navnet - oppgi slug eksplisitt (a-z, 0-9 og bindestrek, 2-48 tegn)");
  return base;
}

/** WP-MC2: validerer og normaliserer en eksplisitt tenant-eier (id-mønster som øvrige eier-id-er; visningsnavn som tenant-navn, men 1-80 tegn). */
function normalizeTenantOwner(raw: unknown): { person_id: string; display_name?: string } {
  const bad = (why: string): never => { throw new BusinessTenantProvisioningError("tenant_owner_invalid", why); };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("tenant_owner må være et objekt");
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "person_id" && k !== "display_name")) return bad("ukjent felt i tenant_owner");
  if (typeof o["person_id"] !== "string" || !ID_PATTERN.test(o["person_id"])) return bad("person_id må være a-z, 0-9, bindestrek og understrek (2-64 tegn)");
  if (o["display_name"] === undefined) return { person_id: o["person_id"] };
  if (typeof o["display_name"] !== "string" || FORBIDDEN_NAME_CHARS.test(o["display_name"]) || C1_CONTROL_CHARS.test(o["display_name"])) return bad("visningsnavn kan ikke inneholde kontrolltegn, < eller >");
  const display_name = o["display_name"].normalize("NFC").replace(/\s+/g, " ").trim();
  if (display_name.length < 1 || display_name.length > MAX_NAME_LENGTH) return bad(`visningsnavn må være 1-${MAX_NAME_LENGTH} tegn`);
  return { person_id: o["person_id"], display_name };
}

/**
 * Ren plan (ingen DB). Slug oppgitt av eieren valideres STRENGT (ingen stille retting).
 * WP-MC2: `initiatorPersonId` (plattformeieren som oppretter) trengs KUN når `tenant_owner`/`legal` er oppgitt: relasjonen utledes av om tenant-eieren er en annen person enn initiatoren. Uten MC-input er resultatet nøyaktig main sitt (ingen `org`).
 */
export function previewBusinessTenant(input: ProvisionBusinessTenantInput, initiatorPersonId?: string): BusinessTenantPlan {
  const plan = previewMainBusinessTenant(input);
  if (input.tenant_owner === undefined && input.legal === undefined) return plan;
  if (initiatorPersonId === undefined || !ID_PATTERN.test(initiatorPersonId)) throw new BusinessTenantProvisioningError("owner_invalid", "initiatoren må oppgis for å utlede organisasjonens relasjon");
  const owner = input.tenant_owner === undefined ? undefined : normalizeTenantOwner(input.tenant_owner);
  let legal: OrgLegalIdentity = {};
  if (input.legal !== undefined) {
    const parsed = parseOrgLegalIdentity(input.legal);
    if (!parsed.ok) throw new BusinessTenantProvisioningError("legal_identity_invalid", "juridisk identitet er ugyldig (navn 1-200 tegn uten kontrolltegn; registreringsnummer krever jurisdiksjon; jurisdiksjon = to store bokstaver)");
    legal = parsed.identity;
  }
  validateMcName(plan.name);
  rejectSecretLikeText("tenant_owner_invalid", "visningsnavn", owner?.display_name);
  rejectSecretLikeText("legal_identity_invalid", "juridisk navn", legal.legal_name);
  rejectSecretLikeText("legal_identity_invalid", "registreringsnummer", legal.registration_id);
  const relation = deriveOrgOwnershipRelation(initiatorPersonId, owner?.person_id);
  return {
    ...plan,
    org: { relation, tenant_owner_person_id: owner?.person_id ?? initiatorPersonId, ...(owner?.display_name !== undefined ? { tenant_owner_display_name: owner.display_name } : {}), legal }
  };
}

function previewMainBusinessTenant(input: ProvisionBusinessTenantInput): BusinessTenantPlan {
  const name = normalizeBusinessTenantName(input.name);
  let slug: string;
  if (input.slug === undefined) {
    slug = deriveBusinessTenantSlug(name);
  } else {
    if (typeof input.slug !== "string" || !SLUG_PATTERN.test(input.slug)) {
      throw new BusinessTenantProvisioningError("slug_invalid", "slug må være 2-48 tegn av a-z, 0-9 og bindestrek (ikke bindestrek først/sist)");
    }
    slug = input.slug;
  }
  const tenant_id = `${BUSINESS_TENANT_ID_PREFIX}${slug}`;
  if (!ID_PATTERN.test(tenant_id)) throw new BusinessTenantProvisioningError("slug_invalid", "tenant_id ble ugyldig");
  return { tenant_id, name, slug, kind: "business", memory_spaces: BUSINESS_TENANT_SPACES, owner_role: BUSINESS_TENANT_OWNER_ROLE };
}

/**
 * Det eieren selv må gjøre/sette ETTER provisjonering. Ren funksjon - dokumentasjonen (runbook), CLI-en og dashbord-svaret bruker SAMME tekst.
 * Ingenting herfra gjøres automatisk (Q-48 C: «la stå til tenant-topologien er besluttet»).
 */
export function ownerActionsFor(tenantId: string, relation: OrgOwnershipRelation = "owner_controlled"): string[] {
  if (relation === "external") {
    // WP-MC2: en EKSTERN organisasjon er en egen juridisk enhet. Plattformeieren er IKKE suveren der: hele eier-handlingslisten for en egen tenant (owner_tenants, eierens enhet, eierens connectorer) gjelder ikke.
    return [
      `${tenantId} er en EKSTERN organisasjon: plattformeieren er IKKE suveren der og skal ALDRI stå i owner_tenants. IKKE sett JARVIS_OWNER_EXTRA_TENANTS til denne tenanten - api og worker nekter å starte med en ekstern tenant i den når JARVIS_MC_MEMBERSHIP_V2=true (HF3 §16.2/PC-2).`,
      `Organisasjonens EIER (ikke plattformeieren) må selv få en innrullert enhet i tenanten: utsted en billett til eierens person og kjør ops/nas/enroll-device.sh <https-adresse> dashboard ${tenantId} på eierens enhet. Enheter er per tenant.`,
      `Før ekstern persondata kobles til ${tenantId}: databehandleravtale, tjenesteavtale og instruks må være signert og registrert (HF3 §1.2). Sveipene (open loops, scoring, brief, finans, vekst) er IKKE per organisasjon før MC-9: de kjører over ALLE business-tenants med delt credentials, så ikke koble connectorer eller persondata for ${tenantId} før per-org-sveip er på plass.`,
      `Medlemskap og livssyklus (suspender, offboarding, arkiv) endres med eier-CLI-en mot admin-databasen (docs/runbooks/WPMC2_ORG_SCHEMA.md); ingen rute finnes ennå.`
    ];
  }
  return [
    `Eier-autoritet i den nye tenanten er IKKE gitt av dette steget. For at du som eier skal være suveren og kunne bruke eier-tilkoblede connectorer (Gmail, Kalender, GitHub …) i ${tenantId}: sett JARVIS_OWNER_EXTRA_TENANTS=${tenantId} i .env (api OG worker) og start dem på nytt. Uten den gjelder eier-autoriteten kun i JARVIS_TENANT_ID. Merk: planlagte jobber som kjører med din egen person-id (ukentlig forretningsbrief, situasjonssveip) blir også suverene i ${tenantId} - som de allerede er i JARVIS_TENANT_ID.`,
    `Chat/dashbord i ${tenantId} krever en innrullert enhet i tenanten: ops/nas/enroll-device.sh <https-adresse> dashboard ${tenantId}. Enheter er per tenant.`,
    `Planlagte jobber (business-events-sync, conversation-graph-sync, support-inbox-sync) kaller Gmail/Kalender som «system» og avvises med credential_not_bound_to_identity inntil du velger A eller B i Q-48. De vises som feilet (D-442/D-443) - det er ærlig, ikke en feil i provisjoneringen.`,
    `Produktbruk-kilden (webhook/import) er av: sett JARVIS_PRODUCT_USAGE_TENANT_ID=${tenantId} og JARVIS_PRODUCT_USAGE_WEBHOOK_SECRET (eller bruk CSV/JSONL-importen) når du vil ta den i bruk.`,
    `Sveipene (open loops, scoring, brief, finans, vekst) finner tenanten ved neste kjøring; den starter tom - opprett selskaper/kontakter/leads via dashbordet eller chatten (bak bekreftelse).`
  ];
}

interface Counts { tenants: number; memory_spaces: number; person_tenants: number }

async function countRows(client: pg.PoolClient, tenantId: string): Promise<Counts> {
  const q = async (table: string): Promise<number> =>
    Number(((await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId])).rows[0] as { n: number }).n);
  return { tenants: await q("tenants"), memory_spaces: await q("memory_spaces"), person_tenants: await q("person_tenants") };
}

/**
 * Oppretter (eller bekrefter) bedrifts-tenanten. Kaster `BusinessTenantProvisioningError` ved ugyldig input, konflikt (samme id med annen type/annet navn) eller
 * ukjent eier. Alt-eller-ingenting: feiler noe underveis (f.eks. ukjent eier-person), rulles HELE transaksjonen tilbake - ingen halv tenant.
 */
export async function provisionBusinessTenant(
  pool: pg.Pool,
  owner: ProvisionBusinessTenantOwner,
  input: ProvisionBusinessTenantInput,
  options: ProvisionBusinessTenantOptions
): Promise<BusinessTenantProvisioningReport> {
  // WP-MC2: MC-input uten flagget avvises FØR noe annet (og før databasen): med flagget AV finnes ingen vei til de nye feltene.
  const mc = options.membershipV2 === true;
  if (!mc && (input.tenant_owner !== undefined || input.legal !== undefined)) {
    throw new BusinessTenantProvisioningError("mc_input_requires_flag", "tenant_owner/legal krever JARVIS_MC_MEMBERSHIP_V2=true");
  }
  if (!ID_PATTERN.test(owner.owner_person_id) || !ID_PATTERN.test(owner.owner_tenant_id)) throw new BusinessTenantProvisioningError("owner_invalid", "ugyldig eier-id");
  const plan = previewBusinessTenant(input, owner.owner_person_id);
  // Fiks-runde 1 (F5): med flagget PÅ skannes navnet også når forhåndsvisningen returnerte tidlig (ingen MC-input): servicens standardsti lagrer navnet i `organizations.name`, så den må ha samme K7e-vern som MC-grenen.
  if (mc && plan.org === undefined) validateMcName(plan.name);
  // Med flagget PÅ og uten eksplisitt MC-input er organisasjonen eier-kontrollert med initiatoren som eier (dagens atferd + profil).
  const orgPlan: BusinessTenantOrgPlan | undefined = !mc ? undefined : plan.org ?? { relation: "owner_controlled", tenant_owner_person_id: owner.owner_person_id, legal: {} };
  // VAKTEN (PC-2): en EKSTERN tenant kan aldri havne i owner_tenants. Feiler lukket FØR noe skrives.
  if (orgPlan?.relation === "external" && options.ownerTenants !== undefined) assertNoExternalTenantInOwnerTenants(options.ownerTenants, [plan.tenant_id]);
  const subject = {
    person_id: owner.owner_person_id,
    ...(options.session_id !== undefined ? { session_id: options.session_id } : {}),
    ...(options.device_id !== undefined ? { device_id: options.device_id } : {})
  };

  let outcome: { created: BusinessTenantProvisioningReport["created"]; already: BusinessTenantProvisioningReport["already_present"]; org?: { profile_created: boolean; lifecycle_state: string } };
  try {
    outcome = await withTenantTransaction(pool, plan.tenant_id, async (client) => {
      // RLS (`tenants_self`) krever at jarvis.tenant_id er den NYE tenantens id for at INSERT-en skal passere WITH CHECK - derfor kjøres hele transaksjonen i den konteksten.
      const insertedTenant = await client.query(
        "INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'business') ON CONFLICT (tenant_id) DO NOTHING RETURNING tenant_id",
        [plan.tenant_id, plan.name]
      );
      const tenantCreated = insertedTenant.rowCount === 1;
      if (!tenantCreated) {
        const existing = (await client.query("SELECT name, kind FROM tenants WHERE tenant_id = $1", [plan.tenant_id])).rows[0] as { name: string; kind: string } | undefined;
        if (!existing) throw new BusinessTenantProvisioningError("tenant_exists_with_other_kind", "tenant_id er i bruk, men raden er ikke synlig");
        if (existing.kind !== "business") throw new BusinessTenantProvisioningError("tenant_exists_with_other_kind", `${plan.tenant_id} finnes allerede som «${existing.kind}»`);
        // Samme slug, annet navn: stille omdøping eller stille gjenbruk begge er feil - eieren velger et nytt navn/en ny slug eller bekrefter det eksisterende navnet.
        if (existing.name !== plan.name) throw new BusinessTenantProvisioningError("tenant_name_mismatch", `${plan.tenant_id} finnes allerede med navnet «${existing.name}»`);
      }
      // WP-MC2: en EKSISTERENDE tenant kan aldri gjøres ekstern ved provisjonering (ingen medlemskap legges til): kun en allerede ekstern profil med SAMME eier er en lovlig gjentakelse.
      if (orgPlan?.relation === "external" && !tenantCreated) {
        const profile = (await client.query("SELECT ownership_relation, owner_person_id FROM organizations WHERE tenant_id = $1", [plan.tenant_id])).rows[0] as { ownership_relation: string; owner_person_id: string | null } | undefined;
        if (profile?.ownership_relation !== "external" || profile.owner_person_id !== orgPlan.tenant_owner_person_id) {
          throw new BusinessTenantProvisioningError("org_profile_mismatch", `${plan.tenant_id} finnes allerede og kan ikke gjøres ekstern ved provisjonering (eierskapsoverdragelse er en runbook-handling)`);
        }
      }

      const spacesCreated: string[] = [];
      const spacesPresent: string[] = [];
      for (const space of BUSINESS_TENANT_SPACES) {
        const r = await client.query(
          "INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, space) DO NOTHING RETURNING space",
          [`ms-${plan.tenant_id}-${space}`, plan.tenant_id, space]
        );
        (r.rowCount === 1 ? spacesCreated : spacesPresent).push(space);
      }

      // WP-MC2: personen opprettes ved behov (kun når visningsnavn er oppgitt; `people` har WITH CHECK (true), så en tenant-kontekst kan opprette identitetsposten FØR medlemskapet finnes). En ukjent person uten navn gir FK-brudd under.
      // ON CONFLICT UTEN konflikt-mål er med vilje: et mål krever SELECT på personen, og SELECT-policyen (people_via_membership) slipper ikke en person som ennå ikke er medlem - det ville avvist den nye raden.
      if (orgPlan?.tenant_owner_display_name !== undefined) {
        await client.query("INSERT INTO people (person_id, display_name) VALUES ($1, $2) ON CONFLICT DO NOTHING", [orgPlan.tenant_owner_person_id, orgPlan.tenant_owner_display_name]);
      }
      const membership = orgPlan === undefined
        ? await client.query(
          "INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3) ON CONFLICT (person_id, tenant_id) DO NOTHING RETURNING person_id",
          [owner.owner_person_id, plan.tenant_id, BUSINESS_TENANT_OWNER_ROLE]
        )
        // MC: tenantens EIER (initiatoren, eller den eksplisitte eksterne eieren) blir medlem med typet rolle. Initiatoren blir ALDRI medlem av en ekstern organisasjon.
        : await client.query(
          "INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, $3, ARRAY['owner']::text[]) ON CONFLICT (person_id, tenant_id) DO NOTHING RETURNING person_id",
          [orgPlan.tenant_owner_person_id, plan.tenant_id, BUSINESS_TENANT_OWNER_ROLE]
        );
      const membershipCreated = membership.rowCount === 1;

      // WP-MC2: organisasjonsprofilen (1:1 mot tenanten) + opprettelseshendelsen. En eksisterende profil som ikke stemmer med forespørselen (annen relasjon/eier) eller ikke er aktiv gir feil og ruller ALT tilbake.
      let orgOutcome: { profile_created: boolean; lifecycle_state: string } | undefined;
      if (orgPlan !== undefined) {
        const legal = orgPlan.legal;
        const inserted = await client.query(
          `INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, owner_person_id, legal_name, registration_id, jurisdiction)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id) DO NOTHING RETURNING org_id`,
          [`org-${plan.tenant_id}`, plan.tenant_id, plan.name, orgPlan.relation, orgPlan.tenant_owner_person_id, legal.legal_name ?? null, legal.registration_id ?? null, legal.jurisdiction ?? null]
        );
        if (inserted.rowCount === 1) {
          await client.query(
            "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, NULL, 'active', 'owner', $3, $4)",
            [`orgev-${randomUUID()}`, plan.tenant_id, owner.owner_person_id, `opprettet via provisjonering (${options.via})`]
          );
          orgOutcome = { profile_created: true, lifecycle_state: "active" };
        } else {
          const profile = (await client.query("SELECT ownership_relation, owner_person_id, lifecycle_state FROM organizations WHERE tenant_id = $1", [plan.tenant_id])).rows[0] as { ownership_relation: string; owner_person_id: string | null; lifecycle_state: string } | undefined;
          if (profile === undefined || profile.ownership_relation !== orgPlan.relation || (profile.owner_person_id !== null && profile.owner_person_id !== orgPlan.tenant_owner_person_id)) {
            throw new BusinessTenantProvisioningError("org_profile_mismatch", `${plan.tenant_id} har allerede en organisasjonsprofil med annen relasjon eller eier enn forespørselen`);
          }
          if (profile.lifecycle_state !== "active") throw new BusinessTenantProvisioningError("org_not_active", `${plan.tenant_id} er ${profile.lifecycle_state}: provisjonering gjentas aldri mot en organisasjon som ikke er aktiv`);
          orgOutcome = { profile_created: false, lifecycle_state: profile.lifecycle_state };
        }
      }

      const created = { tenant: tenantCreated, memory_spaces: spacesCreated, membership: membershipCreated };
      const already = { tenant: !tenantCreated, memory_spaces: spacesPresent, membership: !membershipCreated };
      const replay = !tenantCreated && spacesCreated.length === 0 && !membershipCreated && orgOutcome?.profile_created !== true;
      const payload = { tenant_id: plan.tenant_id, name: plan.name, slug: plan.slug, spaces: [...BUSINESS_TENANT_SPACES], via: options.via, created, already_present: already, ...(orgPlan !== undefined ? { relation: orgPlan.relation } : {}) };
      const type = replay ? "tenant.business_provision_replayed" : "tenant.business_provisioned";
      await writeAudit(client, { ...subject, tenant_id: plan.tenant_id }, { type, decision: "ALLOW", payload: { ...payload, scope: "new_tenant" } });
      if (owner.owner_tenant_id !== plan.tenant_id) {
        // Samme transaksjon, ny RLS-kontekst: sporet om HVEM som opprettet tenanten skal også ligge i eierens egen tenant (der eieren leser revisjonen sin).
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [owner.owner_tenant_id]);
        await writeAudit(client, { ...subject, tenant_id: owner.owner_tenant_id }, { type, decision: "ALLOW", payload: { ...payload, scope: "owner_tenant" } });
      }
      return { created, already, ...(orgOutcome !== undefined ? { org: orgOutcome } : {}) };
    });
  } catch (err) {
    // FK-brudd på person_tenants.person_id: eier-personen finnes ikke i `people`. Hele transaksjonen er rullet tilbake (ingen halv tenant).
    if ((err as { code?: string }).code === "23503" && /person_tenants/.test(String((err as { constraint?: string; table?: string }).constraint ?? (err as { table?: string }).table ?? ""))) {
      throw new BusinessTenantProvisioningError("owner_person_not_found", "eier-personen finnes ikke i people (kjør migrate/seed med riktig JARVIS_OWNER_PERSON_ID)");
    }
    // Fiks-runde 1 (F4): en CHECK på den juridiske identiteten som kontrakten ikke fanget (TS/DB-drift, f.eks. en annen locale i `[[:cntrl:]]`) er en brukerfeil (400), ikke en rå 500. Hele transaksjonen er rullet tilbake.
    if ((err as { code?: string }).code === "23514" && /^organizations_(legal_name|registration_id|jurisdiction)_ck$/.test(String((err as { constraint?: string }).constraint ?? ""))) {
      throw new BusinessTenantProvisioningError("legal_identity_invalid", "juridisk identitet ble avvist av databasen (kontrakten og databasen er ikke helt i takt)");
    }
    throw err;
  }

  // Bevis ETTER commit (ikke inne i transaksjonen): det sveipene faktisk ser, og det en fremmed tenant-kontekst faktisk ser.
  let visible: boolean | null = null;
  try {
    visible = (await listBusinessTenantIds(pool, 1000)).includes(plan.tenant_id);
  } catch {
    visible = null;
  }
  const rls = await probeRls(pool, plan.tenant_id, owner.owner_tenant_id);
  const replay = !outcome.created.tenant && outcome.created.memory_spaces.length === 0 && !outcome.created.membership && outcome.org?.profile_created !== true;
  // `org` i planen (preview) er forespørselen; i rapporten er `org` utfallet (se `BusinessTenantProvisioningReport`). Uten flagg finnes ingen av dem: rapporten har nøyaktig main sine nøkler.
  const { org: _requested, ...mainPlan } = plan;
  void _requested;
  return {
    ...mainPlan,
    idempotent_replay: replay,
    created: outcome.created,
    already_present: outcome.already,
    visible_to_business_sweeps: visible,
    rls_probe: rls,
    owner_actions: orgPlan?.relation === "external" ? ownerActionsFor(plan.tenant_id, "external") : ownerActionsFor(plan.tenant_id),
    ...(orgPlan !== undefined && outcome.org !== undefined ? { org: { profile_created: outcome.org.profile_created, relation: orgPlan.relation, owner_person_id: orgPlan.tenant_owner_person_id, lifecycle_state: outcome.org.lifecycle_state } } : {})
  };
}

async function probeRls(pool: pg.Pool, tenantId: string, ownerTenantId: string): Promise<BusinessTenantProvisioningReport["rls_probe"]> {
  try {
    const foreignTenant = ownerTenantId !== tenantId ? ownerTenantId : `${tenantId}-probe`;
    const own = await withTenantTransaction(pool, tenantId, (client) => countRows(client, tenantId));
    const { foreign, bypass } = await withTenantTransaction(pool, foreignTenant, async (client) => {
      const role = (await client.query("SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user")).rows[0] as { bypass: boolean } | undefined;
      return { foreign: await countRows(client, tenantId), bypass: role?.bypass ?? true };
    });
    return { enforced: !bypass, foreign_context_rows: foreign, own_context_rows: own };
  } catch {
    return { enforced: null, foreign_context_rows: null, own_context_rows: null };
  }
}

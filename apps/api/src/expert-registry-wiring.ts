// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import {
  APPROVAL_V2_CONTRACT_VERSION, AuthStrengthSchema, DEFAULT_DEVICE_TRUST_POLICY, authorityResolveStoredReason, hashApprovalParameters, requestDigest,
  type AuthStrength, type AuthorityPolicy, type IdentityContext, type JsonValue, type ToolCall
} from "@jarvis/contracts";
import { PgApprovalConsumerV2, PgApproverRegistryV2, PgAuthorityAuditWriter, PgAuthorityFacts, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { ConstitutionCheck, ConstitutionGatePort, ModelCatalogPort, PublicationRequest, RegistryClock } from "@jarvis/expert-registry";
import { modelCatalogFromEnv } from "@jarvis/model-gateway";
import { AuthorityV2Gate, approvalRequirements, clientSafeStoredReason, type ApprovalV2Context, type AuthorizationRequest } from "@jarvis/policy";
import { loadConstitution } from "@jarvis/self-modification";
import { loggingAuthoritySignalSink } from "./authority-v2-wiring.ts";
import { parseMinVersion } from "./ev0-boot.ts";
import type { ExpertRegistryPorts } from "./expert-registry-cli.ts";
import { gatewayInjectionReviewer, q26SupportEvaluator, type ReviewerGateway } from "./expert-verification.ts";

/**
 * WP-EX0b del b (punkt 7): de EKTE portene bak eier-CLI-ens evalbevis og publisering. Registeret har ingen signaturkode og ingen egen policy:
 *  - konstitusjonen verifiseres FERSKT i hvert kall, med SAMME filer og pinning som oppstartssjekken (`ev0-boot.ts`: manifest, signatur og offentlig nøkkel i `config/evolution/`, `JARVIS_CONSTITUTION_PUBKEY_SHA256` og `JARVIS_CONSTITUTION_MIN_VERSION`);
 *  - modellfeltene i et dossier må stå i modellkatalogen (`modelCatalogFromEnv`), som aldri kopieres hit;
 *  - verifikasjonen (WP-EX4, `JARVIS_EXPERT_VERIFY`, lest i CLI-en) bruker kunnskapens egen Q-26-regel og, KUN når en `ModelGateway` er gitt, en modellbasert injeksjonskontroll (`expert-verification.ts`). Prosess-inngangen gir ingen gateway
 *    (migrate-tjenesten har ingen modellnøkler): modellkontrollen er BUILT_UNWIRED i produksjon;
 *  - publiseringsautoriteten er MC-7s EGNE deler (`AuthorityV2Gate.verifyApproval` + `consumeApproval`, `mode: "enforce"`, de samme Postgres-portene som api), UAVHENGIG av `JARVIS_MC_AUTHORITY_V2` i api og worker. `evaluate()` brukes bevisst IKKE: kravet er
 *    ubetinget, også for den suverene eieren. Tenanten må ha en PUBLISERT authority-policy (den implisitte kodestandarden er ikke nok); en policy som nekter klasse D, eller krever sterkere autentisering (`min_auth_strength`) enn CLI-ens `active`, nekter publisering.
 */
export const EXPERT_PUBLISH_TOOL_ID = "expertise";
export const EXPERT_PUBLISH_ACTION = "publish_version";
const CLI_SESSION = "cli-expert-registry";
/** Styrken CLI-ens egen eierkommando har. Enhetssignaturen på godkjenningen regnes IKKE som en sterkere sesjon: et policykrav over dette nekter publiseringen (`auth_strength_insufficient`). */
const CLI_AUTH_STRENGTH: AuthStrength = "active";
const REQUIRE_REASON = "policy_approval_only";
const CONSTITUTION_DIR = fileURLToPath(new URL("../../../config/evolution/", import.meta.url));
const NOT_VERIFIED: ConstitutionCheck = Object.freeze({ ok: false, code: "constitution_not_verified" });

type Env = Readonly<Record<string, string | undefined>>;
type Log = (line: Record<string, unknown>) => void;

/** (i): verifisert konstitusjon, lest på nytt i hvert kall (aldri en cachet oppstartsstatus). Årsaken til et nekt går kun til loggen (en lukket kode). */
export function constitutionGate(env: Env, options: { readonly configDir?: string; readonly log?: Log } = {}): ConstitutionGatePort {
  const configDir = options.configDir ?? CONSTITUTION_DIR;
  const refuse = (code: string): ConstitutionCheck => {
    options.log?.({ msg: "expert_registry_constitution_not_verified", code });
    return NOT_VERIFIED;
  };
  return {
    async verify(): Promise<ConstitutionCheck> {
      const min = parseMinVersion(env["JARVIS_CONSTITUTION_MIN_VERSION"]);
      if (!min.ok) return refuse("constitution_min_version_invalid");
      try {
        const constitution = await loadConstitution({
          manifestPath: join(configDir, "constitution.v1.json"),
          signaturePath: join(configDir, "constitution.v1.sig"),
          publicKeyPath: join(configDir, "constitution.pub.pem"),
          pinnedPublicKeySha256: env["JARVIS_CONSTITUTION_PUBKEY_SHA256"]?.trim() || null,
          ...(min.value !== undefined ? { minVersion: min.value } : {})
        });
        return { ok: true, version: constitution.version, digest: constitution.digest };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return refuse(typeof code === "string" ? code : "constitution_load_failed");
      }
    }
  };
}

/** Modellkatalogen lukker dossierets modellfelt (leverandør OG modell må stemme). Leses ved hvert oppslag; en ugyldig `JARVIS_MODEL_CATALOG` er en feil (aldri en stille standard). */
export function modelCatalogPort(env: Env): ModelCatalogPort {
  return { isRegistered: (provider, model) => modelCatalogFromEnv(env).some((entry) => entry.provider === provider && entry.model === model) };
}

/** Parametrene godkjenningen bindes til (`request_digest`): tenant, ekspert, versjon, målscope, dossier-avtrykk og den verifiserte konstitusjonen. */
export function publicationParameters(publication: PublicationRequest): Record<string, JsonValue> {
  return {
    tenant_id: publication.tenant_id,
    expert_id: publication.expert_id,
    version_id: publication.version_id,
    target_scope: publication.target_scope,
    dossier_digest: publication.dossier_digest,
    constitution_version: publication.constitution_version,
    constitution_digest: publication.constitution_digest
  };
}

const identityOf = (publication: PublicationRequest, owner: string): IdentityContext => ({
  person_id: owner,
  tenant_id: publication.tenant_id,
  memory_space_id: publication.target_scope === "private" ? "personal" : "business",
  session_id: CLI_SESSION,
  device_id: CLI_SESSION,
  channel: "system",
  auth_strength: CLI_AUTH_STRENGTH
});

/** `AuthStrengthSchema` er ordnet fra svakest til sterkest; et ukjent krav (-1) regnes som ikke oppfylt. */
const strengthSuffices = (required: AuthStrength): boolean => {
  const need = AuthStrengthSchema.options.indexOf(required);
  return need >= 0 && need <= AuthStrengthSchema.options.indexOf(CLI_AUTH_STRENGTH);
};

const toolCallOf = (publication: PublicationRequest): ToolCall => ({ tool_id: EXPERT_PUBLISH_TOOL_ID, action: EXPERT_PUBLISH_ACTION, capability_class: "D", parameters: publicationParameters(publication) });

type PolicyLookup = { readonly ok: true; readonly version: number; readonly policy: AuthorityPolicy } | { readonly ok: false; readonly code: string };

/** Den PUBLISERTE policyen (høyeste versjon). Ingen rad, en uleselig rad, et forbud mot klasse D eller et sterkere autentiseringskrav enn CLI-ens er et nekt. */
async function publishedPolicy(facts: PgAuthorityFacts, tenantId: string, ownerPersonId: string): Promise<PolicyLookup> {
  let loaded;
  try {
    loaded = await facts.load(tenantId, ownerPersonId);
  } catch {
    return { ok: false, code: "authority_facts_unavailable" };
  }
  if (loaded.policy_unreadable) return { ok: false, code: "authority_policy_unreadable" };
  if (loaded.policy === null) return { ok: false, code: "authority_policy_missing" };
  if (loaded.policy.policy.classes.D.authority === "deny") return { ok: false, code: "authority_policy_denies" };
  if (!strengthSuffices(loaded.policy.policy.classes.D.min_auth_strength)) return { ok: false, code: "auth_strength_insufficient" };
  return { ok: true, version: loaded.policy.version, policy: loaded.policy.policy };
}

/** Den faste avgjørelsen gaten verifiserer mot: godkjenning kreves, ingen pengebinding, ingen kryss-enhet. Rollene og godkjennerens enhet avgjøres av policyen i `verifyApproval`. */
const approvalContext = (version: number, policy: AuthorityPolicy): ApprovalV2Context => ({
  decision: { decision: "require_approval_v2", reasons: [REQUIRE_REASON], policy_version: version, policy, grants_class_c: false, pc1: false, cross_entity_target: null, binding: null, binding_required: false },
  policy,
  policy_version: version,
  require_reason: REQUIRE_REASON
});

export interface PublicationAuthorityDeps {
  /** RUNTIME-pool (samme som CLI-en): policy, godkjenner-oppslag, engangsforbruk og revisjon. */
  readonly pool: pg.Pool;
  readonly owner_person_id: string;
  readonly clock: RegistryClock;
  readonly log?: Log;
}

/** (vi): autoriteten. `authorize` verifiserer og FORBRUKER; `signingRequest` gir det enheten skal signere, ut fra samme policy og samme parametre. */
export function publicationAuthority(deps: PublicationAuthorityDeps): Pick<ExpertRegistryPorts, "authority" | "signingRequest"> {
  const facts = new PgAuthorityFacts(deps.pool);
  const gate = new AuthorityV2Gate({
    mode: "enforce",
    authority: undefined,
    facts,
    registry: new PgApproverRegistryV2(deps.pool),
    consumer: new PgApprovalConsumerV2(deps.pool),
    audit: new PgAuthorityAuditWriter(deps.pool),
    signals: loggingAuthoritySignalSink(deps.log ?? (() => undefined)),
    trustPolicy: DEFAULT_DEVICE_TRUST_POLICY,
    clock: () => deps.clock.now()
  });

  /** Et nekt i forberedelsen revideres (samme type som nekt i publiseringen); best effort, aldri en grunn til å slippe noe gjennom. */
  const auditRequestDenied = async (publication: PublicationRequest, code: string): Promise<void> => {
    try {
      await withTenantTransaction(deps.pool, publication.tenant_id, (client) =>
        writeAudit(client, { tenant_id: publication.tenant_id, person_id: deps.owner_person_id }, {
          type: "expertise.publish_denied", decision: "deny", reason: "authority_denied", tool_id: EXPERT_PUBLISH_TOOL_ID, action: EXPERT_PUBLISH_ACTION, capability_class: "D",
          payload: { code: "authority_denied", detail: code, stage: "request", version_id: publication.version_id }
        })
      );
    } catch {
      /* best effort */
    }
  };

  return {
    authority: {
      async authorize(publication, approval) {
        const policy = await publishedPolicy(facts, publication.tenant_id, deps.owner_person_id);
        if (!policy.ok) return policy;
        const identity = identityOf(publication, deps.owner_person_id);
        const toolCall = toolCallOf(publication);
        const request: AuthorizationRequest = { identity, toolCall, approval };
        const context = approvalContext(policy.version, policy.policy);
        const verified = await gate.verifyApproval(request, identity, toolCall, context);
        if (!verified.valid) return { ok: false, code: verified.code };
        const consumed = await gate.consumeApproval(verified, request, identity, toolCall, context);
        if (!consumed.ok) return { ok: false, code: consumed.code };
        const signed = verified.approval;
        return { ok: true, proof: { approval_nonce: signed.nonce, request_digest: signed.request_digest, approver_device_id: signed.approving_device_id, policy_version: signed.policy_version } };
      }
    },
    async signingRequest(publication) {
      const policy = await publishedPolicy(facts, publication.tenant_id, deps.owner_person_id);
      if (!policy.ok) {
        await auditRequestDenied(publication, policy.code);
        return policy;
      }
      const parameters = publicationParameters(publication);
      return {
        ok: true,
        request: {
          contract_version: APPROVAL_V2_CONTRACT_VERSION,
          tool_id: EXPERT_PUBLISH_TOOL_ID,
          action: EXPERT_PUBLISH_ACTION,
          parameters_hash: hashApprovalParameters(parameters),
          request_digest: requestDigest({ tool_id: EXPERT_PUBLISH_TOOL_ID, action: EXPERT_PUBLISH_ACTION, parameters, tenant_id: publication.tenant_id, person_id: deps.owner_person_id }),
          tenant_id: publication.tenant_id,
          person_id: deps.owner_person_id,
          policy_version: policy.version,
          amount: null,
          currency: null,
          target: null,
          ...approvalRequirements(policy.policy, null, false),
          reason: clientSafeStoredReason(authorityResolveStoredReason(REQUIRE_REASON)),
          parameters
        }
      };
    }
  };
}

export interface ExpertRegistryPortsInput extends PublicationAuthorityDeps {
  readonly env: Env;
  /** Kun testene bytter katalogen (en test-signert konstitusjon); produksjonen leser `config/evolution/`. */
  readonly constitution_dir?: string;
  /** WP-EX4: valgfri modellkontroll gjennom `ModelGateway`. Utelatt (prosess-inngangen): kun den deterministiske skanneren. */
  readonly reviewer_gateway?: ReviewerGateway;
}

/** Alle portene samlet (prosess-inngangen og testene bygger dem her, aldri i CLI-logikken). */
export function expertRegistryPorts(input: ExpertRegistryPortsInput): ExpertRegistryPorts {
  return {
    constitution: constitutionGate(input.env, { ...(input.constitution_dir === undefined ? {} : { configDir: input.constitution_dir }), ...(input.log === undefined ? {} : { log: input.log }) }),
    models: modelCatalogPort(input.env),
    verification: (tenant_id) => ({
      support: q26SupportEvaluator,
      reviewer: input.reviewer_gateway === undefined ? null : gatewayInjectionReviewer({ gateway: input.reviewer_gateway, tenant_id })
    }),
    ...publicationAuthority(input)
  };
}

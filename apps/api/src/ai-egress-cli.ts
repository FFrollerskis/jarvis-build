// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  AI_DATA_CLASSES, AI_EGRESS_SERVICES, AI_ORG_POLICY_DECISIONS, AI_ORG_POLICY_MAX_CLASSES, AI_ORG_POLICY_WILDCARD, AI_REGISTRY_VERIFICATION_STATUSES, MC_AI_EGRESS_ENV, PROVIDER_SLUG_RE,
  aiEgressConfigProblems, aiEgressMode, evaluateAiEgress,
  type AiDataClass, type AiEgressService, type AiOrgPolicyDecision, type AiRegistryVerificationStatus, type DataSensitivity
} from "@jarvis/contracts";
import {
  AI_ORG_POLICY_REASON_CODES, AiEgressStoreError, appendOrgModelPolicy, listAiProviderRegistry, listOrgModelPolicies, listSubprocessors, publishRegistryVersion, publishSubprocessorVersion, readAiEgressFacts, redactForLog, withTenantTransaction,
  type AiOrgPolicyReasonCode, type AiProviderRegistryRecord, type SubprocessorRecord, type VerificationChange
} from "@jarvis/core";
import { terminalSafe } from "./device-trust-cli.ts";

/**
 * WP-MC6b (HF3 §7, K8): EIER-CLI for AI-grensen: leverandørregisteret (`model_provider_registry`), underdatabehandlerne (`subprocessors`) og organisasjonens modellpolicy (`org_model_policies`). KUN metadata: ingen kommando leser, skriver eller viser en
 * hemmelighetsverdi, og ingen kommando kaller en leverandør. Skilt fra prosess-inngangen (`ai-egress-main.ts`) så den kan testes uten å starte en prosess. Autoritet som `connections`/`vault-refs` (D-131): en EKSPLISITT eier-handling på eierens egen maskin
 * med ADMIN-databasetilgang (`migrate`-tjenesten). Runtime-rollen kan kun LESE registeret og kun legge til `deny` i policyen (databasen håndhever det).
 *
 * Kommandoer (første argument):
 *   status            [--tenant <id>]        flaggets modus og konfigurasjonskontroll, registeret og underdatabehandlerne; med --tenant: hva porten avgjør NÅ for S1 og S2 per ekstern leverandør (skriver aldri)
 *   policy-list       --tenant <id>          les: organisasjonens policyhistorikk (nyeste først)
 *   policy-set        --tenant <id> --provider <slug|*> --decision allow|deny [--max-class S0|S1|S2] --reason <kode> [--confirm <tenant>]
 *   registry-set      --provider <slug> --service <tjeneste> --reason <kode> [--verification VERIFIED|NOT_VERIFIED|EXPIRED|REVOKED] [--evidence <ref>] [--owner <ref>] [--expires <ISO>] [--max-class S0..S3] [--enabled true|false]
 *                     [--endpoint-hosts <a,b>] [--dpa <v>] [--transfer <v>] [--training <v>] [--retention <v>] [--zero-retention <v>] [--regions <a,b>] [--legal-entity <tekst>] [--confirm <slug>/<tjeneste>]
 *   subprocessor-set  --subprocessor <slug> --reason <kode> [--provider <slug>] [--name <tekst>] [--role <rolle>] [--location <v>] [--transfer-review <v>] [--verification <status>] [--evidence <ref>] [--owner <ref>] [--expires <ISO>] [--confirm <slug>]
 *
 * Organisasjonens provider-verifisering (juridisk + teknisk) registreres fortsatt med `ops/nas/connections.sh provider-seed|provider-set`; porten krever den for S2.
 * ALLE skrivende kommandoer er en DRY-RUN uten `--confirm` (samme transaksjon, rullet tilbake: regler og databasevakter er de faktiske). All utskrift går gjennom `terminalSafe`. Exit: 0 = ok/dry-run, 2 = feil bruk/bekreftelse, 3 = avvist.
 */
export interface AiEgressCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface AiEgressCliContext {
  /** Den konfigurerte eieren: aktøren i revisjonen; `tenant_id` er plattformorganisasjonen registerendringer revideres i. */
  owner: { owner_person_id: string; tenant_id: string };
  /** ADMIN-pool (kun `migrate`). */
  pool: pg.Pool;
  env: Readonly<Record<string, string | undefined>>;
  io: AiEgressCliIo;
  now?: () => Date;
}

export class AiEgressCliUsageError extends Error {}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant"], required: [] },
  "policy-list": { flags: ["tenant"], required: ["tenant"] },
  "policy-set": { flags: ["tenant", "provider", "decision", "max-class", "reason", "confirm"], required: ["tenant", "provider", "decision", "reason"] },
  "registry-set": {
    flags: ["provider", "service", "reason", "verification", "evidence", "owner", "expires", "max-class", "enabled", "endpoint-hosts", "dpa", "transfer", "training", "retention", "zero-retention", "regions", "legal-entity", "confirm"],
    required: ["provider", "service", "reason"]
  },
  "subprocessor-set": {
    flags: ["subprocessor", "reason", "provider", "name", "role", "location", "transfer-review", "verification", "evidence", "owner", "expires", "confirm"],
    required: ["subprocessor", "reason"]
  }
};

export const AI_EGRESS_COMMANDS: readonly string[] = Object.freeze(Object.keys(SPECS));

export interface AiEgressCliArgs {
  command: string;
  flags: Record<string, string>;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export function parseAiEgressCliArgs(argv: readonly string[]): AiEgressCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new AiEgressCliUsageError(`kommando mangler (${AI_EGRESS_COMMANDS.join(", ")})`);
  const spec = Object.hasOwn(SPECS, command) ? SPECS[command] : undefined;
  if (spec === undefined) throw new AiEgressCliUsageError(`ukjent kommando (${AI_EGRESS_COMMANDS.join(", ")})`);
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const token = rest[i] as string;
    const key = token.startsWith("--") ? token.slice(2) : null;
    // Et ukjent flagg eller argument gjengis ikke (det kan være innlimt tekst): kun listen over gyldige.
    if (key === null || !spec.flags.includes(key)) throw new AiEgressCliUsageError(`ukjent flagg for ${command} (gyldige: ${spec.flags.map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new AiEgressCliUsageError(`--${key} mangler verdi`);
    if (Object.hasOwn(flags, key)) throw new AiEgressCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new AiEgressCliUsageError(`--${key} er påkrevd for ${command}`);
  }
  const oneOf = (key: string, allowed: readonly string[]): void => {
    if (flags[key] !== undefined && !allowed.includes(flags[key])) throw new AiEgressCliUsageError(`--${key} må være ${allowed.join(", ")}`);
  };
  if (flags["tenant"] !== undefined && flags["tenant"].trim() === "") throw new AiEgressCliUsageError("--tenant må være en ikke-tom id");
  if (flags["provider"] !== undefined && !PROVIDER_SLUG_RE.test(flags["provider"]) && !(command === "policy-set" && flags["provider"] === AI_ORG_POLICY_WILDCARD)) throw new AiEgressCliUsageError("--provider må være en leverandør-slug (policy-set: eller *)");
  if (flags["subprocessor"] !== undefined && !PROVIDER_SLUG_RE.test(flags["subprocessor"])) throw new AiEgressCliUsageError("--subprocessor må være en slug");
  oneOf("service", AI_EGRESS_SERVICES);
  oneOf("decision", AI_ORG_POLICY_DECISIONS);
  oneOf("verification", AI_REGISTRY_VERIFICATION_STATUSES);
  oneOf("enabled", ["true", "false"]);
  oneOf("max-class", command === "policy-set" ? AI_ORG_POLICY_MAX_CLASSES : AI_DATA_CLASSES);
  if (command === "policy-set") oneOf("reason", AI_ORG_POLICY_REASON_CODES);
  if (flags["max-class"] !== undefined && command === "policy-set" && flags["decision"] !== "allow") throw new AiEgressCliUsageError("--max-class kan kun brukes med --decision allow");
  if (flags["expires"] !== undefined && !(ISO_INSTANT.test(flags["expires"]) && Number.isFinite(Date.parse(flags["expires"])))) throw new AiEgressCliUsageError("--expires må være en ISO-dato");
  if ((flags["evidence"] !== undefined || flags["owner"] !== undefined || flags["expires"] !== undefined) && flags["verification"] !== "VERIFIED") throw new AiEgressCliUsageError("--evidence, --owner og --expires gjelder kun --verification VERIFIED");
  if (flags["verification"] === "VERIFIED" && (flags["evidence"] === undefined || flags["owner"] === undefined)) throw new AiEgressCliUsageError("--verification VERIFIED krever --evidence (ugjennomsiktig referanse) og --owner (ansvarlig)");
  return { command, flags };
}

const list = (raw: string): string[] => (raw === "" ? [] : raw.split(","));

/** Spørsmålene `status --tenant` svarer på: det porten avgjør NÅ for en typisk lavsensitiv (S1) og personlig/forretningsmessig (S2) nyttelast. */
const PROBES: ReadonlyArray<{ readonly cls: AiDataClass; readonly sensitivity: DataSensitivity }> = [
  { cls: "S1", sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" },
  { cls: "S2", sensitivity: "PRIVATE" }
];

const orDash = (value: string | null): string => (value === null || value === "" ? "-" : value);

/** To linjer per rad: avgjørende felt, og alle vilkårsfeltene en godkjenning gjelder for. */
function registryLines(r: AiProviderRegistryRecord): readonly string[] {
  return [
    `  ${r.provider_id}/${r.service} v${r.registry_version}: ${r.locality}, tak ${r.max_data_class}, ${r.verification_status}${r.verification_expires_at === null ? "" : ` (utløper ${r.verification_expires_at})`}, ${r.enabled ? "aktiv" : "DEAKTIVERT"}${r.endpoint_hosts.length > 0 ? `, verter ${r.endpoint_hosts.join(",")}` : ""}`,
    `      selskap ${orDash(r.legal_entity)}; regioner ${orDash(r.regions.join(","))}; DPA ${r.dpa_status}; overføring ${r.transfer_basis}; trening ${r.training_use}; oppbevaring ${r.retention_terms}; zero-retention ${r.zero_retention}; evidens ${orDash(r.evidence_ref)}; ansvarlig ${orDash(r.verification_owner)}`
  ];
}

const subprocessorLine = (s: SubprocessorRecord): string =>
  `${s.subprocessor_id} v${s.version}: ${s.provider_id ?? "plattform"}, ${s.role}, ${s.verification_status}${s.verification_expires_at === null ? "" : ` (utløper ${s.verification_expires_at})`}; sted ${s.processing_location}; overføringsvurdering ${s.transfer_review}; evidens ${orDash(s.evidence_ref)}; ansvarlig ${orDash(s.verification_owner)}`;

const RESET_NOTE = "MERK: vilkårene endres uten ny verifisering, så den gamle godkjenningen nullstilles til NOT_VERIFIED. Legg til --verification VERIFIED --evidence <ref> --owner <ref> hvis du har kontrollert de nye vilkårene.";

async function status(ctx: AiEgressCliContext, tenantId: string | undefined): Promise<number> {
  const problems = aiEgressConfigProblems(ctx.env);
  ctx.io.out(`${MC_AI_EGRESS_ENV}: ${problems.length > 0 ? "UGYLDIG verdi (api, worker og voice nekter å starte)" : aiEgressMode(ctx.env)}`);
  const registry = await listAiProviderRegistry(ctx.pool);
  ctx.io.out(`Leverandørregisteret (${registry.length}):`);
  for (const row of registry) for (const line of registryLines(row)) ctx.io.out(line);
  const subprocessors = await listSubprocessors(ctx.pool);
  ctx.io.out(`Underdatabehandlere (${subprocessors.length}):`);
  for (const s of subprocessors) ctx.io.out(`  ${subprocessorLine(s)}`);
  if (tenantId === undefined) return 0;
  const now = (ctx.now ?? (() => new Date()))();
  ctx.io.out(`Avgjørelse nå for ${tenantId} (S1 = lavsensitivt, S2 = personlig/forretningsmessig; S3 går aldri ut):`);
  for (const row of registry) {
    if (row.locality !== "external") continue;
    const facts = await withTenantTransaction(ctx.pool, tenantId, (client) => readAiEgressFacts(client, { tenant_id: tenantId, provider_id: row.provider_id, service: row.service }));
    const results = PROBES.map((p) => {
      const decision = evaluateAiEgress({ tenant_id: tenantId, provider_id: row.provider_id, service: row.service, locality: "external", sensitivity: p.sensitivity }, facts, now);
      return `${p.cls}: ${decision.allowed ? "tillatt" : `nektet (${decision.reason})`}`;
    });
    ctx.io.out(`  ${row.provider_id}/${row.service}: ${results.join("; ")}`);
  }
  return 0;
}

async function policyList(ctx: AiEgressCliContext, tenantId: string): Promise<number> {
  const rows = await listOrgModelPolicies(ctx.pool, tenantId);
  ctx.io.out(`Modellpolicy for ${tenantId}: ${rows.length} rader (nyeste først; ingen rad = registeret bestemmer alene)`);
  for (const r of rows) ctx.io.out(`  v${r.policy_version} ${r.provider_id}: ${r.decision}${r.max_data_class === null ? "" : ` tak ${r.max_data_class}`} (${r.reason_code}, ${r.source}, ${r.created_at})`);
  return 0;
}

/** Bekreftelsen må være NØYAKTIG det kommandoen oppgir; ellers dry-run (uten `--confirm`) eller feil bruk. */
function confirmation(ctx: AiEgressCliContext, flags: Record<string, string>, expected: string): "dry_run" | "execute" | "mismatch" {
  const given = flags["confirm"];
  if (given === undefined) return "dry_run";
  if (given === expected) return "execute";
  ctx.io.err(`avvist: --confirm må være nøyaktig ${expected} - ingenting er endret`);
  return "mismatch";
}

function verificationFrom(flags: Record<string, string>): VerificationChange | undefined {
  const status = flags["verification"] as AiRegistryVerificationStatus | undefined;
  if (status === undefined) return undefined;
  return {
    status,
    ...(flags["evidence"] !== undefined ? { evidence_ref: flags["evidence"] } : {}),
    ...(flags["owner"] !== undefined ? { verification_owner: flags["owner"] } : {}),
    ...(flags["expires"] !== undefined ? { expires_at: flags["expires"] } : {})
  };
}

const writeContext = (ctx: AiEgressCliContext, reason: string, dryRun: boolean) => ({
  actor_person_id: ctx.owner.owner_person_id, audit_tenant_id: ctx.owner.tenant_id, change_reason: reason, dry_run: dryRun, ...(ctx.now !== undefined ? { now: ctx.now() } : {})
});

async function policySet(ctx: AiEgressCliContext, flags: Record<string, string>): Promise<number> {
  const tenantId = flags["tenant"] as string;
  const mode = confirmation(ctx, flags, tenantId);
  if (mode === "mismatch") return 2;
  const record = await appendOrgModelPolicy(ctx.pool, {
    tenant_id: tenantId, provider_id: flags["provider"] as string, decision: flags["decision"] as AiOrgPolicyDecision,
    max_data_class: (flags["max-class"] as (typeof AI_ORG_POLICY_MAX_CLASSES)[number] | undefined) ?? null,
    reason_code: flags["reason"] as AiOrgPolicyReasonCode, actor_person_id: ctx.owner.owner_person_id, source: "owner_cli", dry_run: mode === "dry_run"
  });
  ctx.io.out(`${mode === "dry_run" ? "DRY-RUN" : "Skrevet"}: policyversjon ${record.policy_version} for ${tenantId}: ${record.provider_id} -> ${record.decision}${record.max_data_class === null ? "" : ` (tak ${record.max_data_class})`}`);
  if (mode === "dry_run") ctx.io.out(`Ingenting er endret. Utfør med: --confirm ${tenantId}`);
  return 0;
}

async function registrySet(ctx: AiEgressCliContext, flags: Record<string, string>): Promise<number> {
  const provider = flags["provider"] as string;
  const service = flags["service"] as AiEgressService;
  const mode = confirmation(ctx, flags, `${provider}/${service}`);
  if (mode === "mismatch") return 2;
  const verification = verificationFrom(flags);
  const result = await publishRegistryVersion(ctx.pool, {
    provider_id: provider, service,
    ...(verification !== undefined ? { verification } : {}),
    ...(flags["max-class"] !== undefined ? { max_data_class: flags["max-class"] as AiDataClass } : {}),
    ...(flags["enabled"] !== undefined ? { enabled: flags["enabled"] === "true" } : {}),
    ...(flags["endpoint-hosts"] !== undefined ? { endpoint_hosts: list(flags["endpoint-hosts"]) } : {}),
    ...(flags["dpa"] !== undefined ? { dpa_status: flags["dpa"] } : {}),
    ...(flags["transfer"] !== undefined ? { transfer_basis: flags["transfer"] } : {}),
    ...(flags["training"] !== undefined ? { training_use: flags["training"] } : {}),
    ...(flags["retention"] !== undefined ? { retention_terms: flags["retention"] } : {}),
    ...(flags["zero-retention"] !== undefined ? { zero_retention: flags["zero-retention"] } : {}),
    ...(flags["regions"] !== undefined ? { regions: list(flags["regions"]) } : {}),
    ...(flags["legal-entity"] !== undefined ? { legal_entity: flags["legal-entity"] } : {})
  }, writeContext(ctx, flags["reason"] as string, mode === "dry_run"));
  ctx.io.out(`${mode === "dry_run" ? "DRY-RUN" : "Skrevet"}:`);
  for (const line of registryLines(result.record)) ctx.io.out(line);
  if (result.verification_reset) ctx.io.out(RESET_NOTE);
  if (mode === "dry_run") ctx.io.out(`Ingenting er endret. Utfør med: --confirm ${provider}/${service}`);
  return 0;
}

async function subprocessorSet(ctx: AiEgressCliContext, flags: Record<string, string>): Promise<number> {
  const id = flags["subprocessor"] as string;
  const mode = confirmation(ctx, flags, id);
  if (mode === "mismatch") return 2;
  const verification = verificationFrom(flags);
  const result = await publishSubprocessorVersion(ctx.pool, {
    subprocessor_id: id,
    ...(flags["provider"] !== undefined ? { provider_id: flags["provider"] } : {}),
    ...(flags["name"] !== undefined ? { display_name: flags["name"] } : {}),
    ...(flags["role"] !== undefined ? { role: flags["role"] } : {}),
    ...(flags["location"] !== undefined ? { processing_location: flags["location"] } : {}),
    ...(flags["transfer-review"] !== undefined ? { transfer_review: flags["transfer-review"] } : {}),
    ...(verification !== undefined ? { verification } : {})
  }, writeContext(ctx, flags["reason"] as string, mode === "dry_run"));
  ctx.io.out(`${mode === "dry_run" ? "DRY-RUN" : "Skrevet"}: ${subprocessorLine(result.record)}`);
  if (result.verification_reset) ctx.io.out(RESET_NOTE);
  if (mode === "dry_run") ctx.io.out(`Ingenting er endret. Utfør med: --confirm ${id}`);
  return 0;
}

export async function runAiEgressCli(argv: readonly string[], rawCtx: AiEgressCliContext): Promise<number> {
  const ctx: AiEgressCliContext = { ...rawCtx, io: { out: (line) => rawCtx.io.out(terminalSafe(line)), err: (line) => rawCtx.io.err(terminalSafe(line)) } };
  let args: AiEgressCliArgs;
  try {
    args = parseAiEgressCliArgs(argv);
  } catch (err) {
    if (!(err instanceof AiEgressCliUsageError)) throw err;
    ctx.io.err(`feil bruk: ${err.message}`);
    return 2;
  }
  const flags = args.flags;
  try {
    switch (args.command) {
      case "status":
        return await status(ctx, flags["tenant"]);
      case "policy-list":
        return await policyList(ctx, flags["tenant"] as string);
      case "policy-set":
        return await policySet(ctx, flags);
      case "registry-set":
        return await registrySet(ctx, flags);
      default:
        return await subprocessorSet(ctx, flags);
    }
  } catch (err) {
    if (err instanceof AiEgressStoreError) {
      const hint = err.code === "unknown_provider" ? " (leverandøren finnes ikke i registeret; se status)" : "";
      ctx.io.err(`avvist: ${err.code}${hint}${err.problems.length > 0 ? ` (${err.problems.join(", ")})` : ""} - ingenting er endret`);
      return 3;
    }
    // En databasefeil kan bære verdier: skann FØRST, kutt etterpå.
    ctx.io.err(`avvist: ${redactForLog(err instanceof Error ? err.message : String(err), 300)} - ingenting er endret`);
    return 3;
  }
}

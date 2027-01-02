// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SloReport } from "@jarvis/executive";
import {
  CHANGE_KINDS, EVAL_ATTESTATION_NOTE_NO, LKG_ATTESTED_NOTE_NO, ROLLBACK_REASONS, RELEASE_HEALTH, abandonBlock, assessAdvance, assessDeploy, assessManifest, currentLkg, decidePlan, earlierReleaseProblems, earlierReleases, getRelease,
  isDeployAuthorized, isEvalComparisonId, isGitSha, isReleaseId, isReviewRef, manifestProblems, releaseContent, releaseHistory, releaseSchemaPresent, verifyReleaseChain,
  type AdvanceAssessment, type AdvanceInput, type DeployAssessment, type DeployInput, type LkgManifest, type ManifestContent, type ReleaseHealth, type ReleaseRun, type ReleaseStage
} from "@jarvis/self-modification";
import { writeAbandon, writeAdvance, writeDeploy, writeGatedDeploy, writeManifest, writePlan, writeRefusedPlan, writeRollback, type ReleaseActor } from "@jarvis/self-modification/release-writer";
import { terminalSafe } from "./device-trust-cli.ts";
import { collectReleaseSignals, loadReleaseConstitution, loadReleaseConstitutionDocument, parseReleasePlaneFlag, readEvalFact, RELEASE_PLANE_FLAG } from "./release-signals.ts";
import { createReleasePlaneView, type ReleasePlaneView } from "./release-view.ts";

/**
 * WP-EV8 del a (HF2 §15): EIER-CLI for utgivelsesregisteret, skilt fra prosess-inngangen (`release-main.ts`) slik at den kan testes uten å starte en prosess. Dette er den ENESTE skriveveien til registeret:
 * ingen HTTP-rute, ingen modellverktøy og ingen jobb i api eller worker (`check:containment`). Ingenting her utfører, deployer eller ruller tilbake noe (selvendring er frosset, D-397); utføreren er den
 * eierkjørte kommandoen i `ops/release/` (del b), som kun bruker CLI-en under.
 * Lesing går med RUNTIME-rollen; kun en bekreftet skriving åpner en admin-forbindelse (runtime har bare SELECT på release-tabellene).
 *
 * Kommandoer:
 *   status                                                                                                   les: flagget, frys, budsjett, last-known-good, kjeden og siste utgivelser
 *   lkg       [--release <id>] [--confirm <tenant_id>]                                                       les (én JSON-linje): last-known-good; med --release: den som ikke er utgivelsens egen commit.
 *                                                                                                             --confirm skriver ingenting, men stanser en feil tenant-id før noe annet gjøres
 *   preflight --release <id> --stage canary|full [--diff-stdin --expect-lkg <sha>] [--confirm <tenant_id>]  les (én JSON-linje): får utføreren rulle ut NÅ? Nektes med flagget av; exit 3 ved avslag.
 *                                                                                                             --confirm skriver ingenting, men stanser en feil tenant-id før noe annet gjøres.
 *                                                                                                             --diff-stdin: `git diff --no-renames --no-ext-diff --ignore-submodules=none --no-relative --raw -z <lkg> <head>` fra
 *                                                                                                             stdin (høyst 4 MiB), med --expect-lkg = <lkg>. Uten diff er innholdet ukjent og utrullingen nektes.
 *   plan    --sha <40 hex> --class E0|E1|E2 --kind <type> [--confirm <tenant_id>]                            ny utgivelse i `shadow` (E3 avvises; klassen kan ikke ligge under typens gulv eller en tidligere
 *                                                                                                             utgivelse av samme commit; ingen annen utgivelse av commiten kan stå åpen)
 *   advance --release <id> --to staging|canary|full [--eval <evc_…>] [--review <referanse>] [--confirm <tenant_id>]
 *                                                                                                             neste trinn (shadow -> staging -> canary -> full); kun hvis porten tillater, og kun hvis `--to` ER neste trinn
 *   record deploy   --release <id> --stage staging|canary|full [--confirm <tenant_id>]                       eier-attestert: utrullingen ER gjort
 *   record deploy   --release <id> --stage canary|full --gated --diff-stdin --expect-lkg <sha> [--confirm <tenant_id>]
 *                                                                                                             utførerens vei (én JSON-linje): registreres KUN når porten tillater, ellers `refused` og exit 3. Diff og LKG
 *                                                                                                             som for preflight; LKG vurderes i den låste transaksjonen
 *   record rollback --release <id> --reason <årsak> [--confirm <tenant_id>]                                   eier-attestert: tilbakerullingen ER gjort (gjelder COMMITEN)
 *   record abandon  --release <id> [--confirm <tenant_id>]                                                    lukker en utgivelse som aldri har vært i canary/full, uten å merke commiten som dårlig
 *   record manifest --sha <40 hex> [--release <id>] --health healthy|unhealthy|unknown [--lkg] [--manual-baseline] (--manifest-stdin | --manifest-file <sti>) [--confirm <tenant_id>]
 *                                                                                                             manifest (image-id-er, konfig-hash, migrasjonshode); uten --release = grunnlinje. En grunnlinje som
 *                                                                                                             merkes LKG når en annen commit alt er LKG krever --manual-baseline (attestert av eier)
 *
 * Alle skrivende kommandoer er TØRRKJØRING uten `--confirm`; `--confirm` må være NØYAKTIG den konfigurerte tenant-id-en (et vern mot tastefeil, ikke autentisering). Et avslag med `--confirm` skrives i kjeden (plan og advance).
 * Flagget `JARVIS_EV_RELEASE_PLANE` (`on` = på; usatt, tom eller `off` = av; alt annet = feil): av -> skrivende kommandoer nektes uten databasetilgang; `status` virker og sier at flagget er av.
 * Exit-koder: 0 = ok / tillatt tørrkjøring; 2 = feil bruk, ugyldig input eller ugyldig flagg (ingenting gjort); 3 = avvist av reglene (eller av flagget/skjemaet).
 */
export interface ReleaseCliContext {
  readonly owner: { readonly owner_person_id: string; readonly tenant_id: string };
  /** RUNTIME-pool (NOSUPERUSER, NOBYPASSRLS): all lesing. */
  readonly pool: pg.Pool;
  /** Admin-pool; kalles KUN ved en bekreftet skriving. */
  readonly adminPool: () => pg.Pool;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Katalogen med den signerte konstitusjonen. */
  readonly configDir: string;
  readonly slo: () => Promise<SloReport>;
  readonly killSwitchActive: () => Promise<boolean>;
  readonly io: { out(line: string): void; err(line: string): void };
  /** Leser en vanlig fil på høyst `maxBytes` byte (kaster ellers). */
  readFile(path: string, maxBytes: number): string;
  /** Leser stdin med et hardt tak (kaster ved overskridelse). */
  readStdin(maxBytes: number): Promise<string>;
}

export const MAX_MANIFEST_BYTES = 65_536;
export const MAX_DIFF_BYTES = 4 * 1024 * 1024;

class UsageError extends Error {}

interface Parsed {
  readonly command: "status" | "lkg" | "preflight" | "plan" | "advance" | "record-deploy" | "record-rollback" | "record-abandon" | "record-manifest";
  readonly flags: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
}

/** Kommandoene som aldri skriver og derfor virker med flagget av (rollback må kunne finne LKG selv om flagget er slått av). `preflight` er en port foran en skriving og nektes med flagget av. */
const READ_ONLY: readonly Parsed["command"][] = Object.freeze(["status", "lkg"]);

const SPECS: Readonly<Record<Parsed["command"], { flags: readonly string[]; required: readonly string[]; switches: readonly string[] }>> = {
  status: { flags: [], required: [], switches: [] },
  lkg: { flags: ["release", "confirm"], required: [], switches: [] },
  preflight: { flags: ["release", "stage", "confirm", "expect-lkg"], required: ["release", "stage"], switches: ["diff-stdin"] },
  plan: { flags: ["sha", "class", "kind", "confirm"], required: ["sha", "class", "kind"], switches: [] },
  advance: { flags: ["release", "to", "eval", "review", "confirm"], required: ["release", "to"], switches: [] },
  "record-deploy": { flags: ["release", "stage", "confirm", "expect-lkg"], required: ["release", "stage"], switches: ["gated", "diff-stdin"] },
  "record-rollback": { flags: ["release", "reason", "confirm"], required: ["release", "reason"], switches: [] },
  "record-abandon": { flags: ["release", "confirm"], required: ["release"], switches: [] },
  "record-manifest": { flags: ["sha", "release", "health", "manifest-file", "confirm"], required: ["sha", "health"], switches: ["lkg", "manifest-stdin", "manual-baseline"] }
};

function parse(argv: readonly string[]): Parsed {
  let rest = argv.slice(1);
  let command: string = argv[0] ?? "";
  if (command === "record") {
    command = `record-${rest[0] ?? ""}`;
    rest = rest.slice(1);
  }
  const spec = Object.hasOwn(SPECS, command) ? SPECS[command as Parsed["command"]] : undefined;
  if (spec === undefined) throw new UsageError("ukjent kommando (status | lkg | preflight | plan | advance | record deploy|rollback|abandon|manifest)");
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) throw new UsageError("uventet argument uten flagg");
    const name = token.slice(2);
    if (flags.has(name) || switches.has(name)) throw new UsageError(`flagget --${name} er oppgitt flere ganger`);
    if (spec.switches.includes(name)) {
      switches.add(name);
    } else if (spec.flags.includes(name)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`flagget --${name} mangler en verdi`);
      flags.set(name, value);
    } else {
      throw new UsageError(`ukjent flagg for ${command}`);
    }
  }
  for (const name of spec.required) if (!flags.has(name)) throw new UsageError(`mangler --${name}`);
  return { command: command as Parsed["command"], flags, switches };
}

/** Formkontroll av alt brukeren oppgir (før noe leses eller skrives). */
function validate(p: Parsed): void {
  const sha = p.flags.get("sha");
  if (sha !== undefined && !isGitSha(sha)) throw new UsageError("--sha må være 40 små heksadesimale tegn (hele commit-id-en)");
  const release = p.flags.get("release");
  if (release !== undefined && !isReleaseId(release)) throw new UsageError("--release må være en utgivelses-id (uuid)");
  const cls = p.flags.get("class");
  if (cls !== undefined && !["E0", "E1", "E2", "E3"].includes(cls)) throw new UsageError("--class må være E0, E1, E2 eller E3 (E3 avvises)");
  const kind = p.flags.get("kind");
  if (kind !== undefined && !(CHANGE_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind må være en av ${CHANGE_KINDS.join(", ")}`);
  const evaluation = p.flags.get("eval");
  if (evaluation !== undefined && !isEvalComparisonId(evaluation)) throw new UsageError("--eval må være en sammenligningsid (evc_ + 32 heksadesimale tegn)");
  const review = p.flags.get("review");
  if (review !== undefined && !isReviewRef(review)) throw new UsageError("--review må være en kort referanse uten mellomrom (f.eks. pr-170), og aldri en hemmelighet");
  const stage = p.flags.get("stage");
  if (stage !== undefined && !["staging", "canary", "full"].includes(stage)) throw new UsageError("--stage må være staging, canary eller full");
  const to = p.flags.get("to");
  if (to !== undefined && !["staging", "canary", "full"].includes(to)) throw new UsageError("--to må være staging, canary eller full");
  if (p.switches.has("manual-baseline") && (!p.switches.has("lkg") || p.flags.has("release"))) throw new UsageError("--manual-baseline hører kun til --lkg uten --release (en grunnlinje)");
  const reason = p.flags.get("reason");
  if (reason !== undefined && !ROLLBACK_REASONS.includes(reason)) throw new UsageError(`--reason må være en av ${ROLLBACK_REASONS.join(", ")}`);
  const health = p.flags.get("health");
  if (health !== undefined && !(RELEASE_HEALTH as readonly string[]).includes(health)) throw new UsageError("--health må være healthy, unhealthy eller unknown");
  if (p.command === "record-manifest" && p.switches.has("manifest-stdin") === p.flags.has("manifest-file")) throw new UsageError("oppgi nøyaktig én av --manifest-stdin eller --manifest-file <sti>");
  const expected = p.flags.get("expect-lkg");
  if (expected !== undefined && !isGitSha(expected)) throw new UsageError("--expect-lkg må være 40 små heksadesimale tegn (hele commit-id-en)");
  if (p.switches.has("diff-stdin") !== (expected !== undefined)) throw new UsageError("--diff-stdin og --expect-lkg hører sammen (diffen gjelder nettopp den LKG-en)");
  if (p.command === "record-deploy" && p.switches.has("gated") !== p.switches.has("diff-stdin")) throw new UsageError("--gated krever --diff-stdin og --expect-lkg (og de brukes kun med --gated)");
}

async function readDiff(ctx: ReleaseCliContext): Promise<string> {
  try {
    return await ctx.readStdin(MAX_DIFF_BYTES);
  } catch {
    throw new UsageError("kunne ikke lese diffen (stdin, gyldig UTF-8, høyst 4 MiB)");
  }
}

async function readManifest(p: Parsed, ctx: ReleaseCliContext): Promise<ManifestContent> {
  let text: string;
  try {
    const file = p.flags.get("manifest-file");
    text = file !== undefined ? ctx.readFile(file, MAX_MANIFEST_BYTES) : await ctx.readStdin(MAX_MANIFEST_BYTES);
  } catch {
    throw new UsageError("kunne ikke lese manifestet (vanlig UTF-8-fil/stdin, høyst 64 KiB)");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new UsageError("manifestet er ikke gyldig JSON");
  }
  const keys = body !== null && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort() : null;
  if (keys === null || keys.join(",") !== "config_hash,images,migration_head") throw new UsageError("manifestet må ha nøyaktig feltene images, config_hash og migration_head");
  const b = body as { images: Record<string, string>; config_hash: string; migration_head: string };
  const manifest: ManifestContent = {
    release_id: p.flags.get("release") ?? null, git_sha: p.flags.get("sha")!, images: b.images, config_hash: b.config_hash, migration_head: b.migration_head,
    health: p.flags.get("health") as ReleaseHealth, lkg: p.switches.has("lkg")
  };
  const problems = manifestProblems(manifest);
  if (problems.length > 0) throw new UsageError(`ugyldig manifest: ${problems.join(", ")}`);
  return manifest;
}

const short = (sha: string): string => sha.slice(0, 12);

/** Maskinlesbar LKG til utføreren: kun id-er, hasher og tidspunkt (image-id-er og konfig-hash er ikke hemmeligheter). */
const lkgJson = (lkg: LkgManifest | null): Record<string, unknown> | null =>
  lkg === null ? null : {
    release_id: lkg.release_id, git_sha: lkg.git_sha, images: lkg.images, config_hash: lkg.config_hash, migration_head: lkg.migration_head,
    recorded_at: lkg.recorded_at.toISOString(), attested_only: lkg.release_id === null, manual_baseline: lkg.manual_baseline
  };

/** Endringen utrullingen gjelder: rå git-diff mot LKG og hvilken LKG den er regnet mot. */
interface MeasuredDiff {
  readonly raw: string;
  readonly lkg_git_sha: string;
}

/** Det porten foran utføreren måler nå (preflight og `record deploy --gated`): systemsignaler, signert konstitusjon, eval-evidensen utgivelsen alt er bundet til og hva endringen inneholder. */
async function deployInput(ctx: ReleaseCliContext, run: ReleaseRun, stage: ReleaseStage, diff: MeasuredDiff | null): Promise<DeployInput> {
  const [signals, { fact: constitution, constitution: document }, evals] = await Promise.all([
    collectReleaseSignals({ pool: ctx.pool, tenantId: ctx.owner.tenant_id, slo: ctx.slo, killSwitchActive: ctx.killSwitchActive }),
    loadReleaseConstitutionDocument(ctx.env, ctx.configDir),
    readEvalFact(ctx.pool, ctx.owner.tenant_id, run.eval_comparison_id, run.git_sha)
  ]);
  // Klassen måles KUN av en verifisert konstitusjon: ellers er innholdet ukjent.
  const content = diff === null || document === null ? null : releaseContent(document, diff.raw);
  return { signals, constitution, evals, deploy_stage: stage, content, expected_lkg_git_sha: diff?.lkg_git_sha ?? null };
}

/** Én maskinlesbar linje til utføreren (kun id-er, koder og tall). `budget` er null når konstitusjonen ikke er verifisert (grensene er da ukjente). */
function deployGateLine(msg: "release_preflight" | "release_deploy_gate", run: ReleaseRun, input: DeployInput, a: DeployAssessment, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msg, release_id: run.release_id, git_sha: run.git_sha, change_class: run.change_class, content_class: input.content?.change_class ?? null, kind: run.kind, release_stage: run.stage, deploy_stage: input.deploy_stage,
    allowed: a.allowed, reasons: a.reasons, lkg: lkgJson(a.lkg),
    budget: input.constitution.verified
      ? { deploys_this_hour: a.usage_after.deploys_this_hour, max_per_hour: input.constitution.caps.max_deploys_per_hour, deploys_today: a.usage_after.deploys_today, max_per_day: input.constitution.caps.max_deploys_per_day }
      : null,
    ...extra
  });
}

function statusLines(flag: "on" | "off", view: ReleasePlaneView): string[] {
  const lines = [`utgivelsesplanet: flagget ${RELEASE_PLANE_FLAG} er ${flag === "on" ? "på" : "av"}`];
  lines.push(view.schema_present ? "migrasjon 288: kjørt" : "migrasjon 288: IKKE kjørt (ingenting kan registreres)");
  lines.push(view.freeze.frozen ? `endringsfrys: PÅ (${view.freeze.reasons.join(", ")})` : "endringsfrys: av (målt nå)");
  lines.push(view.constitution.verified
    ? `konstitusjon: verifisert (versjon ${view.constitution.version}); grenser: ${view.constitution.caps.max_deploys_per_hour}/UTC-time, ${view.constitution.caps.max_deploys_per_day}/UTC-døgn`
    : `konstitusjon: IKKE verifisert (${view.constitution.code}); budsjettet er ukjent, så alle trinnskifter blokkeres`);
  if (view.usage !== null) lines.push(`brukt budsjett: ${view.usage.deploys_this_hour} denne UTC-timen, ${view.usage.deploys_today} i dag (auto-merge E1: ${view.usage.auto_merges_today})`);
  if (view.schema_present && view.lkg === null) lines.push("last-known-good: INGEN (ingen utgivelse kan gå videre)");
  if (view.lkg !== null) {
    // Hele commit-id-en: den brukes i `git checkout` ved tilbakerulling (runbooken §5).
    const attested = view.lkg.attested_only ? ` - ${LKG_ATTESTED_NOTE_NO}${view.lkg.manual_baseline ? " (--manual-baseline)" : ""}` : "";
    const broken = view.chain !== null && !view.chain.ok ? " - OBS: kjeden er ødelagt, kontroller før du bruker dette" : "";
    lines.push(`last-known-good: commit ${view.lkg.git_sha} (registrert ${view.lkg.recorded_at.toISOString()})${attested}${broken}`);
  }
  // Image-id-ene er ikke hemmeligheter, og eieren trenger dem for å rulle tilbake (runbooken §5).
  for (const [service, image] of Object.entries(view.lkg?.images ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) lines.push(`  image ${service}: ${image}`);
  if (view.chain !== null) {
    lines.push(view.chain.ok ? `kjeden: intakt (${view.chain.events} hendelser)` : `kjeden: ØDELAGT (første hendelse ${view.chain.broken_seq ?? "-"}, manifest ${view.chain.broken_manifest_seq ?? "-"}); ingen trinnskifter tillates`);
  }
  if (view.schema_present && view.releases.length === 0) lines.push("utgivelser: ingen");
  for (const r of view.releases) {
    lines.push(`utgivelse ${r.release_id}: ${short(r.git_sha)} ${r.change_class} ${r.kind}, trinn ${r.stage}${r.last_event_type === null ? "" : `, siste hendelse ${r.last_event_type}`}`);
  }
  lines.push(EVAL_ATTESTATION_NOTE_NO);
  return lines;
}

function assessmentLines(releaseId: string, a: AdvanceAssessment, input: AdvanceInput): string[] {
  const d = a.decision;
  const lines = [d.allowed ? `utgivelse ${releaseId}: ${d.from} -> ${d.target} er TILLATT` : `utgivelse ${releaseId}: trinnskiftet ${d.from} -> ${d.target ?? "(ingen)"} er AVSLÅTT: ${d.reasons.join(", ")}`];
  const limits = input.constitution.verified ? `${a.usage.deploys_this_hour}/${input.constitution.caps.max_deploys_per_hour} denne UTC-timen, ${a.usage.deploys_today}/${input.constitution.caps.max_deploys_per_day} i dag` : "ukjent (konstitusjonen er ikke verifisert)";
  lines.push(`budsjett: ${limits}`);
  lines.push(a.lkg === null ? "last-known-good: ingen" : `last-known-good: commit ${short(a.lkg.git_sha)}`);
  lines.push(input.evals.ok ? `eval: ${input.evals.comparison_id} (dom pass, bundet til commiten)` : `eval: ${input.evals.code}`);
  lines.push(EVAL_ATTESTATION_NOTE_NO);
  lines.push(a.review_ref === null ? "review: ingen" : `review: ${a.review_ref} (attestert av deg, ikke verifisert)`);
  if (d.needs_canary) lines.push("denne utgivelsen krever registrert og frisk canary før `full`");
  return lines;
}

export async function runReleaseCli(argv: readonly string[], ctx: ReleaseCliContext): Promise<number> {
  const out = (line: string): void => ctx.io.out(terminalSafe(line));
  const err = (line: string): void => ctx.io.err(terminalSafe(line));
  try {
    const p = parse(argv);
    const flag = parseReleasePlaneFlag(ctx.env[RELEASE_PLANE_FLAG]);
    if (flag === "invalid") {
      err(`ugyldig verdi for ${RELEASE_PLANE_FLAG} («on», «off», eller usatt/tom = av): release_plane_flag_invalid`);
      return 2;
    }
    if (!READ_ONLY.includes(p.command) && flag === "off") {
      err(`utgivelsesplanet er av (${RELEASE_PLANE_FLAG} er ikke «on»): release_plane_off`);
      return 3;
    }
    const confirm = p.flags.get("confirm");
    if (confirm !== undefined && confirm !== ctx.owner.tenant_id) {
      // Den lukkede koden til slutt er det utføreren (ops/release) gjenkjenner: exit 2 alene betyr også bruksfeil og ugyldig flagg.
      err("--confirm må være nøyaktig den konfigurerte tenant-id-en (ingenting er gjort): release_confirm_mismatch");
      return 2;
    }
    validate(p);
    const manifest = p.command === "record-manifest" ? await readManifest(p, ctx) : null;
    const diff: MeasuredDiff | null = p.switches.has("diff-stdin") ? { raw: await readDiff(ctx), lkg_git_sha: p.flags.get("expect-lkg")! } : null;
    const actor: ReleaseActor = { person_id: ctx.owner.owner_person_id, tenant_id: ctx.owner.tenant_id, session_id: `cli-release-${randomUUID()}` };

    if (p.command === "status") {
      const view = await createReleasePlaneView({ pool: ctx.pool, tenantId: ctx.owner.tenant_id, env: ctx.env, configDir: ctx.configDir, slo: ctx.slo, killSwitchActive: ctx.killSwitchActive })();
      for (const line of statusLines(flag === "on" ? "on" : "off", view)) out(line);
      return 0;
    }
    if (!(await releaseSchemaPresent(ctx.pool))) {
      err("migrasjon 288 er ikke kjørt (ingenting kan registreres): release_schema_missing");
      return 3;
    }
    const dryRun = "tørrkjøring (ingenting er skrevet)";
    const confirmHint = `kjør med --confirm ${ctx.owner.tenant_id} for å registrere`;
    const refused = (reasons: readonly string[]): number => {
      err(`avslått: ${reasons.join(", ")}`);
      return 3;
    };

    switch (p.command) {
      case "lkg": {
        const releaseId = p.flags.get("release");
        const run = releaseId === undefined ? null : await getRelease(ctx.pool, releaseId);
        if (releaseId !== undefined && run === null) return refused(["release_unknown"]);
        const [lkg, chain] = await Promise.all([currentLkg(ctx.pool, run?.git_sha ?? null), verifyReleaseChain(ctx.pool)]);
        out(JSON.stringify({ msg: "release_lkg", release: run === null ? null : { release_id: run.release_id, git_sha: run.git_sha, stage: run.stage }, chain_ok: chain.ok, lkg: lkgJson(lkg) }));
        return 0;
      }
      case "preflight": {
        const releaseId = p.flags.get("release")!;
        const stage = p.flags.get("stage") as ReleaseStage;
        const run = await getRelease(ctx.pool, releaseId);
        if (run === null) return refused(["release_unknown"]);
        const input = await deployInput(ctx, run, stage, diff);
        const a = await assessDeploy(ctx.pool, run, input);
        out(deployGateLine("release_preflight", run, input, a));
        return a.allowed ? 0 : 3;
      }
      case "plan": {
        const raw = { git_sha: p.flags.get("sha")!, change_class: p.flags.get("class")!, kind: p.flags.get("kind")! };
        const decision = decidePlan(raw);
        if (!decision.ok) {
          if (confirm !== undefined) await writeRefusedPlan(ctx.adminPool(), actor, { ...raw, reasons: decision.reasons });
          else out(dryRun);
          return refused(decision.reasons);
        }
        if (confirm === undefined) {
          const blocked = earlierReleaseProblems(await earlierReleases(ctx.pool, decision.git_sha), decision.change_class);
          if (blocked.length > 0) {
            out(dryRun);
            return refused(blocked);
          }
          out(`${dryRun}: plan for ${short(decision.git_sha)} (${decision.change_class} ${decision.kind}) er gyldig${decision.needs_canary ? " og krever canary" : ""}; ${confirmHint}`);
          return 0;
        }
        const planned = await writePlan(ctx.adminPool(), actor, decision);
        if (!planned.ok) return refused(planned.reasons);
        out(`registrert utgivelse ${planned.release_id} i trinn shadow (${short(decision.git_sha)}, ${decision.change_class} ${decision.kind})`);
        return 0;
      }
      case "advance": {
        const releaseId = p.flags.get("release")!;
        const run = await getRelease(ctx.pool, releaseId);
        if (run === null) return refused(["release_unknown"]);
        const [signals, constitution, evals] = await Promise.all([
          collectReleaseSignals({ pool: ctx.pool, tenantId: ctx.owner.tenant_id, slo: ctx.slo, killSwitchActive: ctx.killSwitchActive }),
          loadReleaseConstitution(ctx.env, ctx.configDir),
          readEvalFact(ctx.pool, ctx.owner.tenant_id, p.flags.get("eval") ?? run.eval_comparison_id, run.git_sha)
        ]);
        const input: AdvanceInput = { signals, constitution, evals, review_ref: p.flags.get("review") ?? null, expected_to: p.flags.get("to") as ReleaseStage };
        if (confirm === undefined) {
          const assessment = await assessAdvance(ctx.pool, run, input);
          out(`${dryRun}${assessment.decision.allowed ? `; ${confirmHint}` : ""}`);
          for (const line of assessmentLines(releaseId, assessment, input)) out(line);
          return assessment.decision.allowed ? 0 : 3;
        }
        const result = await writeAdvance(ctx.adminPool(), actor, releaseId, input);
        if (result.assessment === undefined) return refused(result.ok ? [] : result.reasons);
        for (const line of assessmentLines(releaseId, result.assessment, input)) out(line);
        out(result.ok ? `registrert: utgivelsen står nå i trinn ${result.assessment.decision.target}. Registeret utfører ingenting: selve utrullingen gjør du, og registrerer den med «record deploy».` : "avslaget er registrert i kjeden");
        return result.ok ? 0 : 3;
      }
      case "record-deploy": {
        const releaseId = p.flags.get("release")!;
        const stage = p.flags.get("stage") as ReleaseStage;
        const run = await getRelease(ctx.pool, releaseId);
        if (run === null) return refused(["release_unknown"]);
        if (p.switches.has("gated")) {
          // Utførerens vei: porten vurderes og utrullingen registreres i samme låste transaksjon; avslag registreres som `refused` og utrullingen skjer ikke.
          const input = await deployInput(ctx, run, stage, diff);
          if (confirm === undefined) {
            const a = await assessDeploy(ctx.pool, run, input);
            out(deployGateLine("release_deploy_gate", run, input, a, { recorded: false }));
            return a.allowed ? 0 : 3;
          }
          const gated = await writeGatedDeploy(ctx.adminPool(), actor, releaseId, input);
          if (gated.assessment === undefined) return refused(gated.ok ? [] : gated.reasons);
          out(deployGateLine("release_deploy_gate", run, input, gated.assessment, { recorded: gated.ok }));
          return gated.ok ? 0 : refused(gated.reasons);
        }
        const notAuthorized = `IKKE autorisert (registeret står i ${run.stage}, eller utgivelsen er tilbakerullet eller forlatt)`;
        if (confirm === undefined) {
          const history = await releaseHistory(ctx.pool, releaseId);
          const authorized = isDeployAuthorized(run.stage, stage, history);
          out(`${dryRun}: utrulling ${stage} av ${short(run.git_sha)} ville blitt registrert${authorized ? "" : ` som ${notAuthorized}`}; ${confirmHint}`);
          if (!authorized && stage !== "staging" && !history.production_deploy) out("OBS: en registrert utrulling til canary eller full gjør at utgivelsen ikke lenger kan forlates (record abandon)");
          return 0;
        }
        const result = await writeDeploy(ctx.adminPool(), actor, releaseId, stage);
        if (!result.ok) return refused(result.reasons);
        out(result.authorized ? `registrert: utrulling ${stage} av ${short(run.git_sha)}` : `registrert, men ${notAuthorized}. Hendelsen teller i budsjettet og gjelder ikke som canary-evidens.`);
        return 0;
      }
      case "record-rollback": {
        const releaseId = p.flags.get("release")!;
        const reason = p.flags.get("reason")!;
        const run = await getRelease(ctx.pool, releaseId);
        if (run === null) return refused(["release_unknown"]);
        if (confirm === undefined) {
          out(`${dryRun}: tilbakerulling av ${short(run.git_sha)} (${reason}) ville blitt registrert; utgivelsen kan deretter aldri gå videre; ${confirmHint}`);
          return 0;
        }
        const result = await writeRollback(ctx.adminPool(), actor, releaseId, reason);
        if (!result.ok) return refused(result.reasons);
        out(`registrert: tilbakerulling av ${short(run.git_sha)} (${reason})`);
        return 0;
      }
      case "record-abandon": {
        const releaseId = p.flags.get("release")!;
        const run = await getRelease(ctx.pool, releaseId);
        if (run === null) return refused(["release_unknown"]);
        if (confirm === undefined) {
          const block = await abandonBlock(ctx.pool, run);
          if (block !== null) {
            out(dryRun);
            return refused([block]);
          }
          out(`${dryRun}: utgivelsen av ${short(run.git_sha)} ville blitt forlatt og går aldri videre (commiten merkes ikke som dårlig); ${confirmHint}`);
          return 0;
        }
        const result = await writeAbandon(ctx.adminPool(), actor, releaseId);
        if (!result.ok) return refused(result.reasons);
        out(`registrert: utgivelsen av ${short(run.git_sha)} er forlatt (commiten er ikke merket som dårlig)`);
        return 0;
      }
      case "record-manifest": {
        const m = manifest!;
        const manualBaseline = p.switches.has("manual-baseline");
        if (confirm === undefined) {
          const assessment = await assessManifest(ctx.pool, m, { manualBaseline });
          if (assessment.block !== null) return refused([assessment.block]);
          out(`${dryRun}: manifest for ${short(m.git_sha)} (${Object.keys(m.images).length} tjenester, ${m.health}${m.lkg ? ", LKG" : ""}) er gyldig; ${confirmHint}`);
          return 0;
        }
        const result = await writeManifest(ctx.adminPool(), actor, m, { manualBaseline });
        if (!result.ok) return refused(result.reasons);
        out(`registrert: manifest ${result.manifest_seq} for ${short(m.git_sha)}${m.lkg ? " (merket last-known-good)" : ""}${manualBaseline ? ` - ${LKG_ATTESTED_NOTE_NO}` : ""}`);
        return 0;
      }
    }
    return 2;
  } catch (error) {
    if (error instanceof UsageError) {
      err(`bruksfeil: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

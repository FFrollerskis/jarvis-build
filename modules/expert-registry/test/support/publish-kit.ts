import type pg from "pg";
import type { PublishDeps, PublishRequest } from "../../src/publish.ts";
import type { PublicationRequest, RegistryClock } from "../../src/ports.ts";
import { registerEvalDossier } from "../../src/evals.ts";
import { candidate, type Candidate, type DossierOptions, type SuiteOptions } from "./evidence.ts";
import type { DraftOptions } from "./fixtures.ts";
import { asApp, sha256, uid, insertApproval } from "./seed.ts";
import { P_A, T_A, actorOf, registerOk, type Harness } from "./harness.ts";

/**
 * WP-EX0b del b: felles testutstyr for publiseringen. Portene er fakes som HUSKER hva de ble kalt med (rekkefølgen er låst av testene): konstitusjonsporten svarer det testen setter, og autoritetsporten «forbruker» godkjenningen slik MC-7 ville
 * (en rad i `approvals`, satt inn som admin) og gir beviset tilbake. De EKTE adapterne (konstitusjon, authority v2, modellkatalog) testes i apps/api.
 */
export const CATALOG = new Set(["anthropic/claude-sonnet-5-5", "openai/gpt-5"]);
export const CONSTITUTION_DIGEST = sha256("test-constitution");

export interface Approval {
  readonly nonce: string;
  readonly approving_device_id: string;
}

export const approvalOf = (nonce: string = `${uid("nonce")}-abcdefgh12345678`, device = "device-1"): Approval => ({ nonce, approving_device_id: device });

export interface Kit {
  readonly deps: PublishDeps;
  /** Rekkefølgen portene ble spurt i (`constitution`, `authority`). */
  readonly log: string[];
  readonly requests: PublicationRequest[];
  /** Settes av testen. */
  constitution: { ok: boolean; version: number; digest: string };
  authority: { deny: string | null; approvalRow: boolean; requestDigest: (r: PublicationRequest) => string };
}

export function createKit(h: Harness, clock: RegistryClock = h.clock): Kit {
  const kit: Kit = {
    log: [],
    requests: [],
    constitution: { ok: true, version: 3, digest: CONSTITUTION_DIGEST },
    authority: { deny: null, approvalRow: true, requestDigest: (r) => sha256(`request:${JSON.stringify(r)}`) },
    deps: {
      pool: h.db.appPool,
      scopes: h.scopes,
      clock,
      verification: "off",
      models: { isRegistered: (provider, model) => CATALOG.has(`${provider}/${model}`) },
      constitution: {
        verify: async () => {
          kit.log.push("constitution");
          return kit.constitution.ok ? { ok: true, version: kit.constitution.version, digest: kit.constitution.digest } : { ok: false, code: "constitution_not_verified" };
        }
      },
      authority: {
        authorize: async (request, approval) => {
          kit.log.push("authority");
          kit.requests.push(request);
          if (kit.authority.deny !== null) return { ok: false, code: kit.authority.deny };
          const a = approval as Approval;
          const request_digest = kit.authority.requestDigest(request);
          if (kit.authority.approvalRow) {
            await insertApproval(h.db.adminPool, request.tenant_id, { nonce: a.nonce, request_digest, device: a.approving_device_id, policy_version: 7 });
          }
          return { ok: true, proof: { approval_nonce: a.nonce, request_digest, approver_device_id: a.approving_device_id, policy_version: 7 } };
        }
      }
    }
  };
  return kit;
}

/** Venter til minst én sesjon står og venter på en rådgivende lås (høyst ca. 5 s); sier om det skjedde. Brukes til å flette inn en endring FØR en transaksjon som venter på ekspertlåsen får den. */
export async function waitForBlockedLock(h: Harness): Promise<boolean> {
  for (let i = 0; i < 200; i += 1) {
    const r = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
    if (Number(r.rows[0]?.n) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** Holder ekspertlåsen i en egen transaksjon (som `jarvis_app`), kjører `inside` og starter så `run`. Når `run` venter på låsen, committes transaksjonen. Gir svaret fra `run` og om den faktisk ventet. */
export async function commitWhileWaiting<T>(h: Harness, expertId: string, inside: (client: pg.PoolClient) => Promise<void>, run: () => Promise<T>): Promise<{ result: T; waited: boolean }> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready!: () => void;
  const locked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const holder = asApp(h.db, T_A, async (client) => {
    await client.query("SELECT expert_registry_lock($1, $2)", [T_A, expertId]);
    await inside(client);
    ready();
    await released;
  });
  await locked;
  const running = run();
  const waited = await waitForBlockedLock(h);
  release();
  await holder;
  return { result: await running, waited };
}

export type Registered = Candidate & { expert_id: string };

let experts = 0;
/** Registrerer en fersk kandidat og (normalt) dens eval-dossier. */
export async function prepared(h: Harness, kit: Kit, risk: "low" | "medium" | "high" = "low", draftOpts: DraftOptions = {}, dossierOpts: DossierOptions = {}, suiteOpts: SuiteOptions = {}, withDossier = true): Promise<Registered> {
  const expert_id = draftOpts.expert_id ?? `pub-${(experts += 1)}`;
  const c = candidate(risk, { variant: expert_id, ...draftOpts, expert_id }, { now: kit.deps.clock.now(), ...dossierOpts }, suiteOpts);
  await registerOk(h, T_A, c.draft);
  if (withDossier) {
    const r = await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: c.submission, ...actorOf() });
    if (!r.ok) throw new Error(`eval failed: ${r.code}${r.detail === null ? "" : `:${r.detail}`}`);
  }
  return { ...c, expert_id };
}

export const publishRequest = (versionId: string, over: Partial<PublishRequest> = {}): PublishRequest => ({ tenant_id: T_A, version_id: versionId, approval: approvalOf(), ...actorOf(P_A), ...over });

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import { BackupService } from "@jarvis/watchdog";
import { ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { RecordingConnectionSignalSink } from "../../../modules/core/test/support/connections-fakes.ts";
import { connectorCatalogFromRegistry } from "../src/connections-catalog.ts";
import { runConnectionsCli, type ConnectionsCliContext } from "../src/connections-cli.ts";
import { CONNECTIONS_OFF, connectionsOrExit, standardProcessCaches, type ConnectionsProcessKind, type ConnectionsRuntime } from "../src/connections-wiring.ts";

/**
 * WP-MC6a fiksrunde 1: FLYTTESTEN (hele kjeden i ett løp, uten delte antakelser). Ekte: embedded Postgres med alle migrasjoner (runtime-rollen er et NOSUPERUSER-medlem av `jarvis_app`, så RLS og tabellrettigheter gjelder), den ekte oppstarten `connectionsOrExit`
 * (samme inngang som `main.ts` og `worker-main.ts`: ekte katalog fra `CONNECTOR_REGISTRY`, ekte port, ekte poller og cache-sinker), en ekte `ToolGateway` med de EKTE produksjonsdefinisjonene (`firstWaveTools`, slack-verktøyene) og opsjonene `...runtime.gateway` slik inngangene spreder dem,
 * og den ekte eier-CLI-en (`runConnectionsCli`: register, link, verify, activate, suspend, resume, revoke, retire, sweep) mot en ADMIN-pool. Falskt: KUN leverandørtransporten (`FakeSlack`; ingen nettverkskall) og klokken der en test må flytte den (CLI-ens `now`).
 *
 *  A. enforce: eieren registrerer, lenker, verifiserer og aktiverer (CLI) -> kallet er tillatt -> suspender og gjenoppta -> tilbakekall (CLI) -> SAMME kall nektes `connection_unavailable` uten at en hemmelighet leses eller leverandøren kalles; `connection.denied` + signal;
 *     avhengige bekreftelser utløper; pollerens runde invaliderer prosessens cacher og skriver `connection.invalidation_done` (prosess api). To rader for samme connector (F1 deny-wins): en tilbakekalt rad stopper connectoren selv om en annen er aktiv til den er avviklet.
 *  B. sveipet (CLI `sweep`) degraderer en rad hvis verifisering er utløpt (en MÅLING: kallet er fortsatt tillatt), og går tilbake når eieren har verifisert på nytt.
 *  C. observe: SAMME kall går den eldre stien (samme utfall som med flagget AV), `connection.would_deny` skrives, ingenting nektes. AV: ingenting leses (ingen spørring mot registeret), ingen revisjon, en tilbakekalt rad påvirker ingenting.
 *  D. Tier-1 backup -> restore -> eier-CLI `revoke` og porten virker (A-M1: identitetssekvensene står på største verdi, så revisjonsraden til nødbremsen kolliderer ikke med en gjenopprettet rad).
 * Koblingen i `main.ts`/`worker-main.ts` selv (at begge spreder `...connections.gateway` inn i `new ToolGateway`) bevises av den strukturelle vakten `wpmc6a-fix1-entry-wiring.test.ts` og boot-smoken (api over HTTP). IKKE bevist her: en ekte api-/worker-prosess med cacher i drift, ekte NAS,
 * ekte leverandørkall (BLOCKED_EXTERNAL), og en worker som nekter et kall over HTTP (workeren har ingen rute). Alt er sammensatt; hemmeligheten er bygd ved kjøring.
 */
const OWNER = "person-flow-owner";
const TENANTS = Array.from({ length: 10 }, (_, i) => `tenant-flow-${i + 1}`);
const SECRET = `secret-${Date.now().toString(36)}-aaaa`;
const DAY = 86_400_000;
const isoIn = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
const ENV = (mode: string): Record<string, string> => ({ JARVIS_MC_CONNECTIONS: mode, JARVIS_ENV: "prod" });
const DENIED = { ok: false, reason: "connection_unavailable" };

let kit: ConnectionsKit;
let dst: ConnectionsKit | undefined;
let tenantIdx = 0;
const tenant = (): string => TENANTS[tenantIdx++] as string;
const runtimes: ConnectionsRuntime[] = [];
const cliSignals = new RecordingConnectionSignalSink();
const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: TENANTS } });
const identity = (tenantId: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenantId, memory_space_id: "business", session_id: "sess-flow", device_id: "dev-pc", channel: "api", auth_strength: "active" });

/** Leverandøren: tar imot kallet og svarer ok (ingen nettverk). Teller kall og de credentials som kom frem. */
class FakeSlack implements ToolTransport {
  readonly actions: string[] = [];
  readonly credentials: string[] = [];
  async invoke(action: string, _parameters: Record<string, JsonValue>, credential: string, _context: ToolInvocationContext): Promise<{ external_id?: string; data?: JsonValue }> {
    this.actions.push(action);
    this.credentials.push(credential);
    return { data: { ok: true } };
  }
}

/** En pool som noterer hver spørring (tekst) som går gjennom den, også de som tas via en klient. */
function spyPool(pool: pg.Pool, sink: string[]): pg.Pool {
  const textOf = (arg: unknown): string => String(typeof arg === "string" ? arg : (arg as { text?: string } | undefined)?.text ?? "");
  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, { get(c, p, r) { return p === "query" ? (...args: unknown[]) => { sink.push(textOf(args[0])); return (c.query as (...a: unknown[]) => unknown)(...args); } : Reflect.get(c, p, r); } });
        };
      }
      if (prop === "query") return (...args: unknown[]) => { sink.push(textOf(args[0])); return (target.query as (...a: unknown[]) => unknown)(...args); };
      return Reflect.get(target, prop, receiver);
    }
  });
}

interface Proc {
  readonly runtime: ConnectionsRuntime;
  readonly gw: ToolGateway;
  readonly slack: FakeSlack;
  readonly secretReads: string[];
  readonly logs: Array<Record<string, unknown>>;
  readonly signals: RecordingConnectionSignalSink;
  readonly queries: string[];
  readonly sinks: readonly string[];
}

/** En «prosess»: den ekte oppstarten, en ekte ToolGateway med produksjonsdefinisjonene og opsjonene spredt som i `main.ts`/`worker-main.ts`, cachene tilkoblet. Hver test får sin egen (egen rategrense, egen helsecache, egen poller). */
async function startProcess(mode: "off" | "observe" | "enforce", options: { pool?: pg.Pool; kind?: ConnectionsProcessKind } = {}): Promise<Proc> {
  const logs: Array<Record<string, unknown>> = [];
  const signals = new RecordingConnectionSignalSink();
  const queries: string[] = [];
  const pool = spyPool(options.pool ?? kit.db.app, queries);
  const runtime = await connectionsOrExit(pool, options.kind ?? "api", mode === "off" ? { JARVIS_MC_CONNECTIONS: "off" } : ENV(mode), { signals, log: (line) => void logs.push(line) });
  runtimes.push(runtime);
  const slack = new FakeSlack();
  const secretReads: string[] = [];
  const secrets = { name: "flow", get: async (ref: string): Promise<string> => { secretReads.push(ref); return SECRET; } };
  const gw = new ToolGateway(pool, policy, secrets, undefined, undefined, {
    credentialBinding: { owner_person_id: OWNER, owner_tenants: TENANTS, internalRefs: new Set<string>() },
    ...runtime.gateway
  });
  for (const tool of firstWaveTools({ slack })) gw.register(tool);
  const sinks = runtime.attachCaches(standardProcessCaches({ health: gw.health }));
  return { runtime, gw, slack, secretReads, logs, signals, queries, sinks };
}

const call = (p: Proc, tenantId: string, action = "get_bot_info"): ReturnType<ToolGateway["execute"]> => p.gw.execute({ identity: identity(tenantId), tool_id: "slack", action, parameters: {} });

async function cli(argv: string[], over: Partial<ConnectionsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const ctx: ConnectionsCliContext = {
    owner: { owner_person_id: OWNER }, pool: kit.db.admin, env: ENV("enforce"), catalog: connectorCatalogFromRegistry(), signals: cliSignals,
    io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, ...over
  };
  const code = await runConnectionsCli(argv, ctx);
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const registerArgs = (t: string, label: string): string[] => ["register", "--tenant", t, "--environment", "prod", "--mode", "organization_owned", "--connector", "slack", "--label", label, "--data-class", "BUSINESS_CONFIDENTIAL"];
const createdId = (out: string): string => (/Utført: registrert (conn_[a-z2-7]{26})/.exec(out) as RegExpExecArray)[1] as string;
async function run(argv: string[], over: Partial<ConnectionsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const res = await cli(argv, over);
  expect(res.code, `${argv.slice(0, 1).join()}: ${res.err}\n${res.out}`).toBe(0);
  return res;
}

/** Eieren gjør hele oppsettet med CLI-en: register (pending) -> link -> verify (30 dager) -> activate. */
async function ownerActivates(t: string, label: string = kit.label()): Promise<string> {
  const id = createdId((await run([...registerArgs(t, label), "--confirm", t])).out);
  const ref = await kit.secretRef(t, "prod", "slack");
  await run(["link", "--tenant", t, "--connection", id, "--secret-ref", ref, "--confirm", id]);
  await run(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", isoIn(30), "--confirm", id]);
  await run(["activate", "--tenant", t, "--connection", id, "--confirm", id]);
  return id;
}
const statusOf = async (id: string, k: ConnectionsKit = kit): Promise<string> => (await k.db.admin.query("SELECT status FROM service_connections WHERE connection_id = $1", [id])).rows[0].status as string;
const rowsIn = async (t: string): Promise<number> => Number((await kit.db.admin.query("SELECT count(*)::int AS n FROM service_connections WHERE tenant_id = $1", [t])).rows[0].n);
const countAudit = async (t: string, type: string, k: ConnectionsKit = kit): Promise<number> => (await k.auditRows(t, type)).length;

let confSeq = 0;
async function confirmation(t: string, status: string): Promise<string> {
  const id = `conf-flow-${++confSeq}-${t}`;
  await kit.db.admin.query(
    `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at)
     VALUES ($1,$2,$3,'slack','notify','fp','bh',$4,'{}'::jsonb,$5, now() + interval '5 minutes')`,
    [id, t, OWNER, `n-flow-${confSeq}-${t}`, status]
  );
  return id;
}
const confStatus = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;

beforeAll(async () => {
  kit = await ConnectionsKit.start("fix1-flow", TENANTS);
  await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const t of TENANTS) await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, t]);
}, 300_000);

afterAll(async () => {
  for (const runtime of runtimes) runtime.dispose();
  await dst?.stop();
  await kit?.stop();
}, 180_000);

describe("A: enforce: eierens livsløp gjennom CLI-en, den ekte oppstarten og den ekte Tool Gateway", () => {
  it("register -> link -> verify -> activate gir et tillatt kall; suspender/gjenoppta og tilbakekall nekter SAMME kall (connection_unavailable) uten hemmelighet og leverandørkall; revisjon, signal, bekreftelser og cacher følger", async () => {
    const t = tenant();
    const p = await startProcess("enforce");
    expect(p.logs.map((l) => l["msg"])).toContain("mc_connections_enabled");
    expect(p.sinks).toEqual(["oauth_token_cache", "connector_health_cache"]);

    // uregistrert = den eldre stien UENDRET (alltid)
    expect((await call(p, t)).ok).toBe(true);
    expect(p.secretReads).toEqual(["JARVIS_SLACK_BOT_TOKEN"]);
    expect(p.slack.credentials).toEqual([SECRET]);

    // dry-run uten --confirm skriver ingenting; med --confirm registreres en PENDING rad (ren lesing er tillatt: proben som verifiserer den)
    const dry = await run(registerArgs(t, "acct_flow_a"));
    expect(dry.out).toContain("DRY-RUN");
    expect(await rowsIn(t)).toBe(0);
    const id = createdId((await run([...registerArgs(t, "acct_flow_a"), "--confirm", t])).out);
    expect(await statusOf(id)).toBe("pending");
    expect((await call(p, t)).ok).toBe(true);

    const ref = await kit.secretRef(t, "prod", "slack");
    await run(["link", "--tenant", t, "--connection", id, "--secret-ref", ref, "--confirm", id]);
    await run(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", isoIn(30), "--confirm", id]);
    await run(["activate", "--tenant", t, "--connection", id, "--confirm", id]);
    expect(await statusOf(id)).toBe("active");
    expect((await call(p, t)).ok).toBe(true);
    expect(p.gw.health.get("slack")).toMatchObject({ state: "healthy" });
    expect(await countAudit(t, "connection.denied")).toBe(0);

    // suspender (CLI): dry-run endrer ingenting; deretter nektes kallet, og en gjenopptakelse åpner det igjen
    const dryS = await run(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision"]);
    expect(dryS.out).toContain("DRY-RUN");
    expect(await statusOf(id)).toBe("active");
    expect((await call(p, t)).ok).toBe(true);
    await run(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(await call(p, t)).toEqual(DENIED);
    await run(["resume", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(await statusOf(id)).toBe("active");
    expect((await call(p, t)).ok).toBe(true);

    // en ventende bekreftelse for connectorens verktøy, så tilbakekallingen (CLI): kallet nektes UMIDDELBART og bekreftelsen utløper i samme transaksjon
    const conf = await confirmation(t, "pending");
    const before = { actions: p.slack.actions.length, reads: p.secretReads.length };
    const dryR = await run(["revoke", "--tenant", t, "--connection", id, "--reason", "leak"]);
    expect(dryR.out).toContain("DRY-RUN");
    expect(await statusOf(id)).toBe("active");
    expect(await confStatus(conf)).toBe("pending");
    await run(["revoke", "--tenant", t, "--connection", id, "--reason", "leak", "--confirm", id]);
    expect(await statusOf(id)).toBe("revoked");
    expect(await confStatus(conf)).toBe("expired");
    expect(await call(p, t)).toEqual(DENIED);
    expect(await call(p, t, "list_channels")).toEqual(DENIED);
    expect(p.slack.actions.length).toBe(before.actions);
    expect(p.secretReads.length).toBe(before.reads);

    // revisjon: nektelsene er connection.denied med den lukkede årsaken (F4: dedupet per kode og vindu), tool.denied per kall; signalene er av arten denied
    const denied = await kit.auditRows(t, "connection.denied");
    expect(denied.map((r) => r.reason)).toEqual(["connection_suspended", "connection_revoked"]);
    expect(denied.every((r) => r.decision === "DENY" && r.tool_id === "slack")).toBe(true);
    expect(await countAudit(t, "tool.denied")).toBe(3);
    expect(p.signals.ofKind("denied").map((s) => [s.code, s.tenant_id, s.connection_id])).toEqual([["connection_suspended", t, id], ["connection_revoked", t, id]]);
    expect(cliSignals.ofKind("revoked").some((s) => s.tenant_id === t && s.connection_id === id)).toBe(true);

    // pollerens runde (prosessens cacher): helsecachen for connectorens verktøy tømmes, og begge stoppene er revidert som fullført i prosessen «api»
    expect(p.gw.health.has("slack")).toBe(true);
    const round = await p.runtime.pollOnce();
    expect(round).toMatchObject({ failed: false, partial: 0 });
    expect(round.events_seen).toBeGreaterThanOrEqual(2);
    expect(p.gw.health.has("slack")).toBe(false);
    const done = await kit.auditRows(t, "connection.invalidation_done");
    expect(done.map((r) => r.payload["to_status"]).sort()).toEqual(["revoked", "suspended"]);
    for (const row of done) {
      expect(row.payload["process"]).toBe("api");
      expect(row.payload["sinks"]).toEqual([{ sink: "oauth_token_cache", outcome: "ok" }, { sink: "connector_health_cache", outcome: "ok" }]);
    }
  }, 180_000);

  it("to rader for samme connector (F1 deny-wins): en tilbakekalt rad stopper connectoren selv om den andre er aktiv; CLI-en sier det; å avvikle den stoppede raden åpner connectoren", async () => {
    const t = tenant();
    const p = await startProcess("enforce");
    const a = await ownerActivates(t, "acct_flow_one");
    // den andre raden: CLI-en advarer (en annen levende rad finnes), men blokkerer ikke
    const regB = await run([...registerArgs(t, "acct_flow_two"), "--confirm", t]);
    expect(regB.out).toContain("ADVARSEL: en annen levende tilkobling finnes allerede for samme connector");
    const b = createdId(regB.out);
    const ref = await kit.secretRef(t, "prod", "slack");
    await run(["link", "--tenant", t, "--connection", b, "--secret-ref", ref, "--confirm", b]);
    await run(["verify", "--tenant", t, "--connection", b, "--outcome", "verified", "--expires", isoIn(30), "--confirm", b]);
    await run(["activate", "--tenant", t, "--connection", b, "--confirm", b]);
    expect((await call(p, t)).ok).toBe(true);

    const plan = await run(["revoke", "--tenant", t, "--connection", a, "--reason", "leak"]);
    expect(plan.out).toContain("EFFEKT (deny-wins): connectoren slack er STOPPET for HELE omfanget");
    expect(plan.out).toContain(`${b} (active) er berørt`);
    await run(["revoke", "--tenant", t, "--connection", a, "--reason", "leak", "--confirm", a]);
    expect(await statusOf(b)).toBe("active");
    const reads = p.secretReads.length;
    expect(await call(p, t)).toEqual(DENIED);
    expect(p.secretReads.length).toBe(reads);
    const denied = await kit.auditRows(t, "connection.denied");
    expect(denied.map((r) => [r.reason, r.payload["connection_id"]])).toEqual([["connection_revoked", a]]);
    const shown = await run(["show", "--tenant", t, "--connection", b]);
    expect(shown.out).toContain("tilgang akkurat nå, klasse A (lesing): NEKTET (connection_revoked)");
    expect(shown.out).toContain(`MERK: ${a} (en ANNEN rad for slack) nekter: connection_revoked`);

    await run(["retire", "--tenant", t, "--connection", a, "--reason", "superseded", "--confirm", a]);
    expect(await statusOf(a)).toBe("retired");
    expect((await call(p, t)).ok).toBe(true);
  }, 180_000);
});

describe("B: sveipet degraderer (en måling), aldri en sperre", () => {
  it("sveip (CLI) med utløpt verifisering gir degraded og kallet er fortsatt tillatt; ny verifisering og sveip gir active igjen", async () => {
    const t = tenant();
    const p = await startProcess("enforce");
    const id = await ownerActivates(t);
    const later = new Date(Date.now() + 40 * DAY);
    const dry = await run(["sweep", "--tenant", t], { now: () => later });
    expect(dry.out).toContain("Plan");
    expect(await statusOf(id)).toBe("active");
    await run(["sweep", "--tenant", t, "--confirm", t], { now: () => later });
    expect(await statusOf(id)).toBe("degraded");
    expect(await kit.eventSummaries(id, t)).toEqual(expect.arrayContaining(["active>active:verification_expired:verification_expired", "active>degraded:degraded:verification_expired"]));
    expect((await call(p, t)).ok).toBe(true);
    expect(await countAudit(t, "connection.denied")).toBe(0);
    await run(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", isoIn(60), "--confirm", id]);
    await run(["sweep", "--tenant", t, "--confirm", t]);
    expect(await statusOf(id)).toBe("active");
    expect((await call(p, t)).ok).toBe(true);
  }, 180_000);
});

describe("C: observe og AV", () => {
  it("observe: en tilbakekalt tilkobling endrer ingenting (samme utfall som AV, hemmeligheten leses, leverandøren kalles), connection.would_deny skrives og signaleres, og ingenting nektes", async () => {
    const t = tenant();
    const id = await ownerActivates(t);
    await run(["revoke", "--tenant", t, "--connection", id, "--reason", "leak", "--confirm", id]);
    const off = await startProcess("off");
    const observe = await startProcess("observe");
    const a = await call(off, t);
    const b = await call(observe, t);
    expect(b).toEqual(a);
    expect(b.ok).toBe(true);
    expect(observe.secretReads).toEqual(off.secretReads);
    expect(observe.slack.credentials).toEqual([SECRET]);
    expect(await countAudit(t, "connection.would_deny")).toBe(1);
    expect((await kit.auditRows(t, "connection.would_deny")).map((r) => r.reason)).toEqual(["connection_revoked"]);
    expect(await countAudit(t, "connection.denied")).toBe(0);
    expect(await countAudit(t, "tool.denied")).toBe(0);
    expect(observe.signals.ofKind("would_deny").map((s) => [s.code, s.connection_id])).toEqual([["connection_revoked", id]]);
    expect(observe.signals.ofKind("denied")).toEqual([]);
    expect(off.signals.signals).toEqual([]);
  }, 180_000);

  it("AV: oppstarten er identitet (ingen port, ingen sinker, ingen logglinje), registeret leses aldri (ingen spørring nevner tilkoblingstabellene), og en tilbakekalt rad påvirker ingenting", async () => {
    const t = tenant();
    const id = await ownerActivates(t);
    await run(["revoke", "--tenant", t, "--connection", id, "--reason", "leak", "--confirm", id]);
    const off = await startProcess("off");
    expect(off.runtime).toBe(CONNECTIONS_OFF);
    expect(off.runtime.gateway).toEqual({});
    expect(off.sinks).toEqual([]);
    expect(off.logs.filter((l) => String(l["msg"]).startsWith("mc_connections"))).toEqual([]);
    expect(await off.runtime.pollOnce()).toEqual({ events_seen: 0, invalidated: 0, partial: 0, failed: false });
    expect((await call(off, t)).ok).toBe(true);
    expect((await call(off, t, "list_channels")).ok).toBe(true);
    expect(off.queries.length).toBeGreaterThan(0);
    expect(off.queries.filter((q) => /service_connection|provider_verification/i.test(q))).toEqual([]);
    expect(await countAudit(t, "connection.denied")).toBe(0);
    expect(await countAudit(t, "connection.would_deny")).toBe(0);
  }, 180_000);
});

describe("D: Tier-1 backup -> restore -> nødbremsen virker (A-M1)", () => {
  it("etter en restore er eier-CLI-ens revoke vellykket (ikke conflict), porten nekter og revisjonsraden skrives; revoke-all rammer resten", async () => {
    const t = tenant();
    const ids: string[] = [];
    for (const connector of ["slack", "google_calendar", "google_drive", "gmail"]) ids.push((await kit.active({ tenant_id: t, connector_id: connector })).connection_id);
    const dir = await mkdtemp(join(tmpdir(), "mc6a-fix1-flow-bk-"));
    const backup = await new BackupService(kit.db.admin).backup(dir);
    expect(backup.rows).toBeGreaterThan(50);
    dst = await ConnectionsKit.start("fix1-flow-dst", []);
    await new BackupService(kit.db.admin).restore(dir, dst.db.admin, { erasureLedger: { kind: "none" } });
    expect(Number((await dst.db.admin.query("SELECT count(*)::int AS n FROM service_connections WHERE tenant_id = $1", [t])).rows[0].n)).toBe(4);
    await dst.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier') ON CONFLICT DO NOTHING", [OWNER]);
    await dst.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [OWNER, t]);

    const slackId = ids[0] as string;
    const revoked = await cli(["revoke", "--tenant", t, "--connection", slackId, "--reason", "leak", "--confirm", slackId], { pool: dst.db.admin });
    expect(revoked.code, `${revoked.err}\n${revoked.out}`).toBe(0);
    expect(await statusOf(slackId, dst)).toBe("revoked");
    expect(await countAudit(t, "connection.revoked", dst)).toBe(1);

    const p = await startProcess("enforce", { pool: dst.db.app });
    expect(await call(p, t)).toEqual(DENIED);
    expect((await dst.auditRows(t, "connection.denied")).map((r) => r.reason)).toEqual(["connection_revoked"]);

    const rest = await cli(["revoke-all", "--tenant", t, "--reason", "leak", "--confirm", t], { pool: dst.db.admin });
    expect(rest.code, `${rest.err}\n${rest.out}`).toBe(0);
    for (const id of ids.slice(1)) expect(await statusOf(id, dst)).toBe("revoked");
  }, 300_000);
});

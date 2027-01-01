import { withTenantTransaction } from "@jarvis/core";
import { experienceIdFor, retentionWindows, runExperienceProjection, type CorrectionTarget } from "@jarvis/learning";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertTask, insertToolExecution, rearmToolExecution } from "../../../modules/learning/test/support/ci-db.ts";
import { correctionAppender } from "../src/experience-correction.ts";
import { createExperiencePorts } from "../src/experience-ledger-wiring.ts";
import { OTHER, OWNER, OWNER_UI_EXPERIENCE_ENV, TENANT_A, TENANT_B, startOwnerUiWorld, type ApiReply, type Grant, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";

/**
 * WP-CI1b: de EKTE rutene for eierens «dette stemmer ikke» (`POST /owner/experience-ledger/correct`) i en ekte `createApiServer` mot ekte Postgres (app-rolle, FORCE RLS) med det ekte erfaringsregisteret: porten (grant, suveren
 * eier, step-up, felt), 404 for ukjent/glemt/annen tenants erfaring uten noen rad, «allerede rettet», hendelsen med KUN referanser, erfaringen urørt, nødbremsen, glem etterpå og flagget av. Rettelsen produseres av
 * `experience-correction.ts` (samme konvolutt prøves direkte nederst).
 */
const READ = "/owner/experience-ledger";
const CORRECT = `${READ}/correct`;
const FORGET = `${READ}/forget`;
const OWNER_SESSION = "s-owner-route";

let world: OwnerUiWorld;
let server: OwnerUiServer;
let off: OwnerUiServer;

beforeAll(async () => {
  world = await startOwnerUiWorld("ci1broutes");
  server = await world.listen({ env: OWNER_UI_EXPERIENCE_ENV, experience: true });
  off = await world.listen({ env: OWNER_UI_EXPERIENCE_ENV });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
let device = 0;
beforeEach(async () => {
  server.setKillSwitch("off");
  // Én enhet per test: den per-enhet-baserte rate-grensen skal ikke styre utfallet.
  device += 1;
  world.grants.set("t-owner", world.grant({ session_id: OWNER_SESSION, device_id: `web-ci1b-${device}` }));
  await world.resetAuditBaseline();
});

const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await world.db.adminPool.query(sql, params)).rows as T[];
const project = async (): Promise<void> => { await server.experience!.projector.kick(); };
/** En avsluttet jobb blir én erfaring (prosjektoren kjøres av testen). */
async function seed(): Promise<{ id: string; taskId: string }> {
  const taskId = await insertTask(world.db.adminPool, { tenant: TENANT_A, person: OWNER });
  await project();
  return { id: experienceIdFor(TENANT_A, "tasks", taskId), taskId };
}
const call = (path: string, body: Record<string, unknown>, token: string | null = "t-owner"): Promise<ApiReply> => world.call(server.base, path, token, body);
const correct = (id: string, token: string | null = "t-owner"): Promise<ApiReply> => call(CORRECT, { experience_id: id, confirm: true }, token);
const list = async (): Promise<Array<{ experience_id: string; corrected: boolean }>> => (await call(READ, { action: "list", limit: 100 })).body.data.experiences;
const correctedFlag = async (id: string): Promise<boolean | undefined> => (await list()).find((row) => row.experience_id === id)?.corrected;

interface EventRow { tenant_id: string; person_id: string; session_id: string | null; task_id: string | null; source: string; type: string; trust_level: string; actor_ref: string; memory_space_id: string | null; idempotency_key: string; envelope_version: number; payload: Record<string, unknown> }
const events = (id: string): Promise<EventRow[]> =>
  q<EventRow>(`SELECT tenant_id, person_id, session_id, task_id, source, type, trust_level, actor_ref, memory_space_id, idempotency_key, envelope_version, payload
                 FROM events WHERE type = 'CorrectionReceived' AND starts_with(idempotency_key, $1) ORDER BY recorded_at`, [`ci-correction:${id}:`]);
const allCorrectionEvents = async (): Promise<number> => Number((await q<{ n: string }>("SELECT count(*) AS n FROM events WHERE type = 'CorrectionReceived'"))[0]!.n);
const rowOf = async (id: string): Promise<string | undefined> => (await q<{ j: string }>("SELECT to_jsonb(e)::text AS j FROM ci_experiences e WHERE experience_id = $1", [id]))[0]?.j;
const deltasOf = async (id: string): Promise<number> =>
  Number((await q<{ n: string }>("SELECT count(*) AS n FROM ci_session_deltas WHERE prior_ref = $1 OR target_ref = $1", [`experience:${id}`]))[0]!.n);

describe("rettelsen: én hendelse med kun referanser", () => {
  it("200, no-store, hendelsen bærer eieren, økten, jobben og erfaringens minneområde; revisjonen bærer kun id-er; erfaringen er urørt", async () => {
    const { id, taskId } = await seed();
    const before = await rowOf(id);
    await world.resetAuditBaseline();
    const reply = await correct(id);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true, data: { status: "corrected", experience_id: id } });
    expect(reply.headers.get("cache-control")).toBe("no-store");

    const rows = await events(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: TENANT_A, person_id: OWNER, session_id: OWNER_SESSION, task_id: taskId, source: "ci.experience-ledger", type: "CorrectionReceived",
      trust_level: "trusted", actor_ref: `user:${OWNER}`, memory_space_id: "business", envelope_version: 2
    });
    expect(Object.keys(rows[0]!.payload).sort()).toEqual(["confirmation", "corrected_at", "correction_scope", "experience_ref"]);
    expect(rows[0]!.payload).toMatchObject({ experience_ref: { kind: "experience", id }, correction_scope: "memory_space", confirmation: "confirmed" });
    expect(Number.isNaN(Date.parse(String(rows[0]!.payload["corrected_at"])))).toBe(false);
    // Ingen råverdi fra kilden (målet, ledetekst, resultat) følger med.
    expect(JSON.stringify(rows[0])).not.toContain("KANARI");
    expect(await rowOf(id)).toBe(before);

    const audit = await world.audit("ci.experience_corrected");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ person_id: OWNER, session_id: OWNER_SESSION, task_id: taskId });
    expect(Object.keys(audit[0]!.payload).sort()).toEqual(["corrections", "event_id", "experience_id"]);
  });

  it("to like kall (også samtidig) gir én rettelse og «allerede rettet», aldri 500", async () => {
    const { id } = await seed();
    const both = await Promise.all([correct(id), correct(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)?.body).toMatchObject({ error: "already_corrected" });
    const again = await correct(id);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: "already_corrected" });
    expect(again.headers.get("cache-control")).toBe("no-store");
    expect(await events(id)).toHaveLength(1);
    expect(await world.audit("ci.experience_corrected")).toHaveLength(1);
  });

  it("et nytt utfall (ny utførelse under samme nøkkel) kan rettes på nytt; samme utfall kan ikke rettes to ganger", async () => {
    const taskId = await insertTask(world.db.adminPool, { tenant: TENANT_A, person: OWNER });
    const key = await insertToolExecution(world.db.adminPool, { tenant: TENANT_A, person: OWNER, taskId, status: "failed" });
    await project();
    const id = experienceIdFor(TENANT_A, "tool_executions", key);
    expect((await correct(id)).status).toBe(200);
    expect(await correctedFlag(id)).toBe(true);
    expect((await correct(id)).status).toBe(409);
    await rearmToolExecution(world.db.adminPool, TENANT_A, key, "succeeded");
    await project();
    expect(await correctedFlag(id)).toBe(false); // det nye utfallet er ikke rettet
    expect((await correct(id)).status).toBe(200);
    expect(await correctedFlag(id)).toBe(true);
    expect((await correct(id)).status).toBe(409);
    expect(await events(id)).toHaveLength(2);
    expect(await world.audit("ci.experience_corrected")).toHaveLength(2);
  });

  it("rettelsen vises med en gang i listen, og etter prosjektering i get (rettelsen) og stats; andre erfaringer merkes ikke", async () => {
    const a = await seed();
    const b = await seed();
    expect([await correctedFlag(a.id), await correctedFlag(b.id)]).toEqual([false, false]);
    expect((await correct(a.id)).status).toBe(200);
    expect([await correctedFlag(a.id), await correctedFlag(b.id)]).toEqual([true, false]);
    await project();
    expect([await correctedFlag(a.id), await correctedFlag(b.id)]).toEqual([true, false]);
    const got = (await call(READ, { action: "get", experience_id: a.id })).body;
    expect(Object.keys(got.data.experience)).not.toContain("source_digest");
    const detail = got.data;
    expect(detail.corrections).toEqual([expect.objectContaining({ confirmation: "confirmed", correction_scope: "memory_space", prior_ref: `experience:${a.id}` })]);
    expect((await call(READ, { action: "stats" })).body.data.corrections).toBeGreaterThanOrEqual(1);
    expect(await deltasOf(a.id)).toBe(1);
  });

  it("glem etter rettelse: erfaringen og deltaen fjernes, ny rettelse er 404, hendelsen (kun referanser) blir stående", async () => {
    const { id } = await seed();
    expect((await correct(id)).status).toBe(200);
    await project();
    expect(await deltasOf(id)).toBe(1);
    const forgotten = await call(FORGET, { experience_id: id, confirm: true });
    expect(forgotten.status).toBe(200);
    expect(await rowOf(id)).toBeUndefined();
    expect(await deltasOf(id)).toBe(0);
    expect((await call(READ, { action: "get", experience_id: id })).status).toBe(404);
    expect((await correct(id)).status).toBe(404);
    // Kilden (jobben) finnes fortsatt, men er merket: en ny prosjektering fanger den aldri igjen.
    await project();
    expect(await rowOf(id)).toBeUndefined();
    expect(await deltasOf(id)).toBe(0);
    expect(await events(id)).toHaveLength(1);
  });

  it("en ulest rettelse av en erfaring som glemmes før prosjekteringen undertrykkes", async () => {
    const { id } = await seed();
    server.setKillSwitch("active"); // prosjektoren står under bremsen, så hendelsen blir liggende ulest
    expect((await correct(id)).status).toBe(200);
    expect((await call(FORGET, { experience_id: id, confirm: true })).status).toBe(200);
    server.setKillSwitch("off");
    await project();
    expect(await deltasOf(id)).toBe(0);
    expect(await events(id)).toHaveLength(1);
  });
});

describe("404: ukjent, glemt og annen tenants erfaring gir ingen rad", () => {
  it("ukjent id, glemt id og en annen tenants erfaring svarer likt 404", async () => {
    const taskB = await insertTask(world.db.adminPool, { tenant: TENANT_B, person: OWNER });
    await runExperienceProjection({ pool: world.db.appPool, tenantId: TENANT_B, ports: createExperiencePorts({ get: () => undefined }), windows: retentionWindows() });
    const foreign = experienceIdFor(TENANT_B, "tasks", taskB);
    expect(await rowOf(foreign)).toBeDefined();
    const forgotten = (await seed()).id;
    expect((await call(FORGET, { experience_id: forgotten, confirm: true })).status).toBe(200);
    await world.resetAuditBaseline();
    const before = await allCorrectionEvents();
    for (const id of [`exp_${"0".repeat(32)}`, forgotten, foreign]) {
      const reply = await correct(id);
      expect(reply.status, id).toBe(404);
      expect(reply.body, id).toMatchObject({ error: "not_found" });
      expect(reply.headers.get("cache-control"), id).toBe("no-store");
    }
    expect(await allCorrectionEvents()).toBe(before);
    expect(await world.audit("ci.experience_corrected")).toEqual([]);
    expect(await rowOf(foreign)).toBeDefined();
  });
});

describe("porten: kun den suverene eieren på en signert eier-kanal", () => {
  const denied: Array<[string, Partial<Grant>, string]> = [
    ["medlem", { person_id: OTHER }, "owner_required"],
    ["delegert agent", { session_id: "s-deleg-1" }, "owner_required"],
    ["annen tenant", { tenant_id: TENANT_B }, "owner_required"],
    ["talekanal", { channel: "voice" }, "step_up_required"],
    ["systemkanal", { channel: "system" }, "step_up_required"],
    ["uten signert økt", { auth_strength: "password" }, "step_up_required"]
  ];

  it("medlem, delegert, annen tenant, tale/system og usignert økt avvises uten noen rad, og avslaget er revidert", async () => {
    const { id } = await seed();
    await world.resetAuditBaseline();
    let i = 0;
    for (const [label, over, error] of denied) {
      i += 1;
      world.grants.set(`t-bad-${i}`, world.grant({ session_id: "s-bad", device_id: `web-bad-${device}-${i}`, ...over }));
      const reply = await correct(id, `t-bad-${i}`);
      expect(reply.status, label).toBe(403);
      expect(reply.body, label).toMatchObject({ error });
    }
    expect(await events(id)).toEqual([]);
    expect(await world.audit("ci.experience_corrected")).toEqual([]);
    // Eier-porten reviderer avslag mot eierens tenant (de tre første), merket med handlingen.
    expect((await world.audit("tool.denied")).length).toBeGreaterThanOrEqual(2);
    expect(await q("SELECT DISTINCT tool_id, action FROM audit_events WHERE type = 'tool.denied' AND session_id IN ('s-bad', 's-deleg-1')")).toEqual([{ tool_id: "experience_ledger", action: "correct" }]);
    // Og eieren selv kan fortsatt.
    expect((await correct(id)).status).toBe(200);
  });

  it("step-up gjelder også sletting (forget), og lesing krever kun eieren", async () => {
    const { id } = await seed();
    world.grants.set("t-voice", world.grant({ channel: "voice", device_id: `web-voice-${device}` }));
    const forget = await call(FORGET, { experience_id: id, confirm: true }, "t-voice");
    expect([forget.status, forget.body["error"]]).toEqual([403, "step_up_required"]);
    expect(await rowOf(id)).toBeDefined();
    expect((await call(READ, { action: "get", experience_id: id }, "t-voice")).status).toBe(200);
  });

  it("uten grant eller med ukjent grant: 401/403 uten noen rad", async () => {
    const { id } = await seed();
    expect((await correct(id, null)).status).toBe(401);
    expect((await correct(id, "t-finnes-ikke")).status).toBe(403);
    expect(await events(id)).toEqual([]);
  });
});

describe("lukkede felter: ingen fritekst, ingen identitet, uttrykkelig bekreftelse", () => {
  it("ekstra felt, fritekst og identitetsfelt avvises før tjenesten, og ingen hendelse skrives", async () => {
    const { id } = await seed();
    const extra: Array<Record<string, unknown>> = [
      { reason: "dette stemte ikke" }, { note: "x" }, { correction: "tekst" }, { correction_scope: "tenant" }, { confirmation: "rejected" }, { corrected_at: "2026-01-01T00:00:00.000Z" }, { action: "correct" }
    ];
    for (const more of extra) {
      const reply = await call(CORRECT, { experience_id: id, confirm: true, ...more });
      expect([reply.status, reply.body["reason"]], Object.keys(more)[0]).toEqual([400, "unknown_field"]);
    }
    for (const key of ["memory_space", "memory_space_id", "tenant_id", "person_id", "session_id", "actor_person_id"]) {
      const reply = await call(CORRECT, { experience_id: id, confirm: true, [key]: "x" });
      expect([reply.status, reply.body["error"], reply.body["field"]], key).toEqual([400, "identity_field_forbidden", key]);
    }
    for (const confirm of [undefined, false, "true", 1]) {
      const reply = await call(CORRECT, { experience_id: id, ...(confirm === undefined ? {} : { confirm }) });
      expect([reply.status, reply.body["reason"]], String(confirm)).toEqual([400, "confirm_required"]);
    }
    for (const bad of [undefined, 7, "exp_x", `exp_${"0".repeat(31)}`, `EXP_${"0".repeat(32)}`, `exp_${"0".repeat(32)} `]) {
      const reply = await call(CORRECT, { ...(bad === undefined ? {} : { experience_id: bad }), confirm: true });
      expect([reply.status, reply.body["reason"]], String(bad)).toEqual([400, "experience_id"]);
    }
    expect(await events(id)).toEqual([]);
  });
});

describe("nødbremsen", () => {
  it("rettelsen er ren database (klasse config): den virker med bremsen på og merkes, prosjektoren står stille til bremsen er av", async () => {
    const { id } = await seed();
    server.setKillSwitch("active");
    const reply = await correct(id);
    expect([reply.status, reply.body["kill_switch"]]).toEqual([200, "active"]);
    await project(); // bremset: hopper over
    expect(await correctedFlag(id)).toBe(true); // listen leser hendelsen selv, uten å vente på prosjektoren
    expect(await deltasOf(id)).toBe(0);
    server.setKillSwitch("off");
    await project();
    expect(await correctedFlag(id)).toBe(true);
    expect(await deltasOf(id)).toBe(1);
  });

  it("kan ikke bremsen leses, merkes svaret «unreadable» og prosjektoren står stille", async () => {
    const { id } = await seed();
    server.setKillSwitch("unreadable");
    const reply = await correct(id);
    expect([reply.status, reply.body["kill_switch"]]).toEqual([200, "unreadable"]);
    await project();
    expect(await deltasOf(id)).toBe(0);
  });

  it("sletting (forget) virker fortsatt med bremsen på", async () => {
    const { id } = await seed();
    server.setKillSwitch("active");
    expect((await call(FORGET, { experience_id: id, confirm: true })).status).toBe(200);
    expect(await rowOf(id)).toBeUndefined();
  });
});

describe("flagget AV", () => {
  it("rutene finnes ikke (404), flaten er inaktiv og ingenting skrives", async () => {
    const { id } = await seed();
    const before = await allCorrectionEvents();
    for (const [path, body] of [[READ, { action: "list" }], [CORRECT, { experience_id: id, confirm: true }], [FORGET, { experience_id: id, confirm: true }]] as Array<[string, Record<string, unknown>]>) {
      const reply = await world.call(off.base, path, "t-owner", body);
      expect([reply.status, reply.body["error"]], path).toEqual([404, "not_found"]);
    }
    expect(await allCorrectionEvents()).toBe(before);
    expect(await rowOf(id)).toBeDefined();
    const surfaces = await world.call(off.base, "/owner/surfaces", "t-owner", {});
    expect(surfaces.status).toBe(200);
    expect(surfaces.body.data.surfaces.map((s: { id: string }) => s.id)).not.toContain("experience");
    expect(surfaces.body.data.inactive).toContainEqual({ id: "experience", reason: "domain_disabled" });
    // Med registeret montert er flaten aktiv.
    const active = await world.call(server.base, "/owner/surfaces", "t-owner", {});
    expect(active.body.data.surfaces.map((s: { id: string }) => s.id)).toContain("experience");
  });
});

describe("produsenten: konvolutten og idempotensen", () => {
  const target = (over: Partial<CorrectionTarget> = {}): CorrectionTarget => {
    const experience = over.experience_id ?? `exp_${"c".repeat(32)}`;
    return { experience_id: experience, memory_space_id: "personal", task_id: null, dedupe_key: `ci-correction:${experience}:k_${"0".repeat(32)}`, ...over };
  };
  const append = (actorSession: string, at: Date, t: CorrectionTarget): Promise<{ status: string }> =>
    withTenantTransaction(world.db.appPool, TENANT_A, (client) => correctionAppender(TENANT_A, { person_id: OWNER, session_id: actorSession }, () => at)(client, t));

  it("samme tidspunkt (duplikat) og nytt tidspunkt (annet innhold) gir begge «allerede»; økt-id uten gyldig form og manglende jobb utelates", async () => {
    const at = new Date("2026-12-01T08:00:00.000Z");
    const t = target();
    expect(await append("økt med mellomrom", at, t)).toMatchObject({ status: "appended" });
    expect(await append("økt med mellomrom", at, t)).toEqual({ status: "already" });
    expect(await append("s-ny", new Date("2026-12-01T09:00:00.000Z"), t)).toEqual({ status: "already" });
    const rows = await events(t.experience_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: null, task_id: null, memory_space_id: "personal" });
    expect(rows[0]!.payload["corrected_at"]).toBe(at.toISOString());
  });

  it("en annen erfaring får sin egen hendelse, med jobb- og økt-id når de har gyldig form", async () => {
    const t = target({ experience_id: `exp_${"d".repeat(32)}`, task_id: "task-gyldig" });
    expect(await append("s-gyldig.1:a", new Date("2026-12-01T08:00:00.000Z"), t)).toMatchObject({ status: "appended" });
    expect((await events(t.experience_id))[0]).toMatchObject({ session_id: "s-gyldig.1:a", task_id: "task-gyldig" });
  });
});

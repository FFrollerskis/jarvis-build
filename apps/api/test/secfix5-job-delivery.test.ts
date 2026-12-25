import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { MessageStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue } from "@jarvis/tasks";
import { ChatJobs, JOB_DELIVERY_TAINT_SOURCE } from "../src/chat-jobs.ts";
import { createDeliverySaver } from "../src/restricted-context-guard.ts";

/**
 * WP-SECFIX5 (P1 + P9) mot ekte Postgres (RLS som jarvis_app).
 *  P1: en bakgrunnsjobbs LEVERING i samtalen er alltid DATA fra jobben (resultatet kan stamme fra ubetrodd innhold) - den lagres ALLTID merket (`messages.tainted`, kilde `tasks.job_delivery`), uavhengig av jobbens utfall
 *      og av begrenset-vakten. Neste tur i økten starter da tainted, og minneuttrekket ser den aldri.
 *  P9: svepet leverer kun eierens EGNE jobber. En delegert jobb som tilhører en annen person leveres aldri i eierens økt, lagres aldri som eierens assistentmelding, utløser ikke eierens varsel, og beholdes umerket til sin egen eier.
 * Alle data er syntetiske.
 */
const TENANT = "tenant-secfix5-jd";
const OWNER = "person-eier";
const OTHER = "person-annen";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix5jd-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix5_jd LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix5_jd;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX5','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier'), ('${OTHER}','Annen');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}'), ('${OTHER}','${TENANT}');
    INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES
      ('s-own-1','${TENANT}','${OWNER}','closed','web','d'), ('s-own-2','${TENANT}','${OWNER}','closed','web','d'), ('s-own-3','${TENANT}','${OWNER}','closed','web','d'), ('s-own-4','${TENANT}','${OWNER}','closed','web','d'),
      ('s-other','${TENANT}','${OTHER}','closed','web','d');
  `);
  app = createPool({ ...base, user: "jarvis_secfix5_jd", password: "pw2" });
  queue = new PgTaskQueue(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const contract = (owner: string, title: string, session: string, extra: Record<string, unknown> = {}): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: owner, tenant_id: TENANT, goal: title,
  acceptance_criteria: ["svar"],
  input: { data: { prompt: "gjør noe", delegated_from_chat: true, ...extra }, trust_level: "internal", provenance: `chat:${session}` },
  allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive",
  model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
});
const base: IdentityContext = { tenant_id: TENANT, person_id: OWNER, memory_space_id: "personal", device_id: "dev", session_id: "brief", channel: "system" } as never;

async function finish(job: JobContract, outcome: "ok" | "fail" | "cancel", text = "Resultatet er klart."): Promise<void> {
  await queue.enqueue(TENANT, job);
  if (outcome === "cancel") {
    expect(await queue.requestCancel(TENANT, job.task_id)).toBe("cancelled");
    return;
  }
  const claimed = await queue.claimNext("w-1", 30, ["executive"]);
  expect(claimed?.task_id).toBe(job.task_id);
  if (outcome === "ok") await queue.complete(TENANT, job.task_id, "w-1", { text });
  else await queue.fail(TENANT, job.task_id, "w-1", "lokal modell nede");
}
const quiet = async (): Promise<void> => {
  await admin.query("UPDATE tasks SET status = 'cancelled', finished_at = now(), delivered_at = now() WHERE delivered_at IS NULL");
};
const rows = async (session: string) =>
  (await admin.query("SELECT role, content, tainted, taint_sources, spoken, restricted FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [session])).rows as Array<{ role: string; content: string; tainted: boolean; taint_sources: string[]; spoken: boolean; restricted: boolean }>;

describe("P1: leveringen lagres ALLTID merket (ChatJobs -> createDeliverySaver -> MessageStore)", () => {
  it("kilden er et navn, ikke tekst: en konstant som består taint-kildeformen", () => {
    expect(JOB_DELIVERY_TAINT_SOURCE).toBe("tasks.job_delivery");
    expect(JOB_DELIVERY_TAINT_SOURCE).toMatch(/^[a-z0-9_-]{1,40}\.[a-z0-9_]{1,80}$/);
  });

  it("ChatJobs gir saveMessage en taint-opsjon ved HVER levering - ferdig, feilet og avbrutt jobb", async () => {
    await quiet();
    const seen: Array<{ session: string; opts: unknown }> = [];
    const jobs = new ChatJobs(app, { saveMessage: async (id, _role, _text, opts) => { seen.push({ session: id.session_id, opts }); } });
    await finish(contract(OWNER, "Ferdig", "s-own-1"), "ok");
    await finish(contract(OWNER, "Feilet", "s-own-2"), "fail");
    await finish(contract(OWNER, "Avbrutt", "s-own-3"), "cancel");
    expect(await jobs.sweepDeliveries(base)).toBe(3);
    expect(seen.map((s) => s.session).sort()).toEqual(["s-own-1", "s-own-2", "s-own-3"]);
    for (const s of seen) expect(s.opts, s.session).toEqual({ taint: { sources: [JOB_DELIVERY_TAINT_SOURCE] } });
  });

  it("med den ekte lagringen: raden ligger tainted=true med kilden tasks.job_delivery (lagringen bryr seg ikke om begrenset-vakten); begrenset kun når jobben har begrenset innhold - resultattekst (WP-SECFIX13) eller en LÅST jobbstart", async () => {
    await quiet();
    const store = new MessageStore(app);
    for (const [session, text, restricted] of [["s-own-1", "Kontonummeret er 1234 56 78901", true], ["s-own-2", "Resultatet er klart.", false]] as const) {
      const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(store) });
      await finish(contract(OWNER, `Levering ${session}`, session), "ok", text);
      expect(await jobs.sweepDeliveries(base)).toBe(1);
      const delivered = (await rows(session)).filter((r) => r.content.includes("Levering"));
      expect(delivered, session).toEqual([expect.objectContaining({ role: "assistant", tainted: true, taint_sources: ["tasks.job_delivery"], spoken: false, restricted })]);
    }
    // låst start: begge merkene
    const locked = new ChatJobs(app, { saveMessage: createDeliverySaver(store) });
    await finish(contract(OWNER, "Låst levering", "s-own-3", { restricted_origin: true }), "ok");
    expect(await locked.sweepDeliveries(base)).toBe(1);
    expect((await rows("s-own-3")).filter((r) => r.content.includes("Låst levering"))).toEqual([expect.objectContaining({ tainted: true, taint_sources: ["tasks.job_delivery"], restricted: true })]);
  });

  it("revisjonsraden for leveringen bærer kildenavnet men aldri leveringsteksten", async () => {
    await quiet();
    const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)) });
    await finish(contract(OWNER, "Revisjon", "s-own-4"), "ok", "HEMMELIG-RESULTAT-TEKST");
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    const audit = (await admin.query("SELECT payload::text AS p FROM audit_events WHERE session_id = 's-own-4' AND type = 'message.saved' ORDER BY audit_id DESC LIMIT 1")).rows as Array<{ p: string }>;
    expect(audit[0]!.p).toContain("tasks.job_delivery");
    expect(audit[0]!.p).not.toContain("HEMMELIG-RESULTAT-TEKST");
  });
});

describe("P9: svepet leverer kun eierens egne jobber", () => {
  it("en delegert jobb med en ANNEN owner_person_id leveres ikke i eierens sveip: ingen melding i økten, ingen varsling, og leveringsmerket står urørt (jobben beholdes til sin egen eier)", async () => {
    await quiet();
    const saved: Array<{ session: string; text: string }> = [];
    const notified: string[] = [];
    const jobs = new ChatJobs(app, { saveMessage: async (id, _r, text) => { saved.push({ session: id.session_id, text }); }, notify: async (t) => { notified.push(t); } });
    const foreign = contract(OTHER, "Annens jobb", "s-other");
    await finish(foreign, "ok", "Annens resultat");
    const own = contract(OWNER, "Min jobb", "s-own-1");
    await finish(own, "ok", "Mitt resultat");

    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(saved.map((m) => m.session)).toEqual(["s-own-1"]);
    expect(saved.some((m) => m.text.includes("Annens"))).toBe(false);
    expect(notified).toHaveLength(1);
    expect(notified.join("\n")).not.toContain("Annens");
    const state = (await admin.query("SELECT task_id, delivered_at FROM tasks WHERE task_id = ANY($1) ORDER BY task_id", [[foreign.task_id, own.task_id]])).rows as Array<{ task_id: string; delivered_at: Date | null }>;
    expect(state.find((r) => r.task_id === foreign.task_id)!.delivered_at).toBeNull();
    expect(state.find((r) => r.task_id === own.task_id)!.delivered_at).not.toBeNull();
    // gjentatt sveip: fortsatt ingenting for den fremmede jobben
    expect(await jobs.sweepDeliveries(base)).toBe(0);
    expect(saved).toHaveLength(1);
  });

  it("kontroll: eierens egne jobber leveres fortsatt, og en annen persons sveip (egen identitet) leverer den andres jobb til den andres økt - ikke til eierens", async () => {
    await quiet();
    const saved: Array<{ session: string; person: string }> = [];
    const jobs = new ChatJobs(app, { saveMessage: async (id) => { saved.push({ session: id.session_id, person: id.person_id }); } });
    await finish(contract(OTHER, "Annens jobb 2", "s-other"), "ok");
    await finish(contract(OWNER, "Min jobb 2", "s-own-2"), "ok");
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(saved).toEqual([{ session: "s-own-2", person: OWNER }]);
    // sveipet med den andres identitet (slik en framtidig per-person-levering ville kalle det) tar bare den andres jobb
    expect(await jobs.sweepDeliveries({ ...base, person_id: OTHER })).toBe(1);
    expect(saved[1]).toEqual({ session: "s-other", person: OTHER });
  });
});

describe("P9: liste, oppslag og antall gjelder kun egne jobber (to personer, samme tenant)", () => {
  it("list, get og activeCount ser bare eierens egne; den andre personen ser sine", async () => {
    await quiet();
    const mine = contract(OWNER, "Min ventende", "s-own-1");
    const theirs = contract(OTHER, "Andres ventende", "s-other");
    await queue.enqueue(TENANT, mine);
    await queue.enqueue(TENANT, theirs);
    const jobs = new ChatJobs(app, { saveMessage: async () => undefined });
    const owner = { tenant_id: TENANT, person_id: OWNER };
    const other = { tenant_id: TENANT, person_id: OTHER };
    expect((await jobs.list(owner, 25)).map((j) => j.task_id)).toContain(mine.task_id);
    expect((await jobs.list(owner, 25)).map((j) => j.task_id)).not.toContain(theirs.task_id);
    expect(await jobs.get(owner, theirs.task_id)).toBeNull();
    expect((await jobs.get(owner, mine.task_id))?.task_id).toBe(mine.task_id);
    expect((await jobs.get(other, theirs.task_id))?.task_id).toBe(theirs.task_id);
    expect(await jobs.activeCount(owner)).toBe(1);
    expect(await jobs.activeCount(other)).toBe(1);
  });
});

describe("sveipet: samtidige sveip leverer hver jobb nøyaktig én gang", () => {
  it("tre sveip samtidig over de samme jobbene gir én levering per jobb", async () => {
    await quiet();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const job = contract(OWNER, `Samtidig ${i}`, "s-own-1");
      await finish(job, "ok");
      ids.push(job.task_id);
    }
    const saved: string[] = [];
    const jobs = new ChatJobs(app, { saveMessage: async (_id, _role, text) => { await new Promise((resolve) => setTimeout(resolve, 50)); saved.push(text); } });
    const counts = await Promise.all([jobs.sweepDeliveries(base), jobs.sweepDeliveries(base), jobs.sweepDeliveries(base)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(3);
    expect(saved).toHaveLength(3);
  });
});

describe("sveipet: en levering som ikke kan lykkes står aldri i veien", () => {
  const marked = async (ids: readonly string[]) =>
    (await admin.query("SELECT count(*)::int AS n FROM tasks WHERE task_id = ANY($1::text[]) AND delivered_at IS NOT NULL", [ids])).rows[0].n as number;

  it("økten finnes ikke: jobben markeres (revisjonsrad uten innhold) og de friske bak leveres i samme sveip", async () => {
    await quiet();
    const lost: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const job = contract(OWNER, `Tapt ${i}`, "s-finnes-ikke");
      await finish(job, "ok", "HEMMELIG-RESULTAT-TEKST");
      lost.push(job.task_id);
    }
    await finish(contract(OWNER, "Frisk 1", "s-own-1"), "ok");
    await finish(contract(OWNER, "Frisk 2", "s-own-2"), "ok");
    const logged: Array<Record<string, unknown>> = [];
    const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)), log: (entry) => { logged.push(entry as Record<string, unknown>); } });
    expect(await jobs.sweepDeliveries(base)).toBe(2);
    expect(await marked(lost)).toBe(10);
    const audit = (await admin.query("SELECT task_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'chat_job.delivery_undeliverable' ORDER BY audit_id", [TENANT])).rows as Array<{ task_id: string; payload: Record<string, unknown> }>;
    expect(audit.map((a) => a.task_id).sort()).toEqual([...lost].sort());
    expect(audit[0]!.payload).toEqual({ code: "23503", status: "completed" });
    expect(JSON.stringify([audit, logged])).not.toContain("HEMMELIG");
    // ingen evig gjentakelse
    logged.length = 0;
    expect(await jobs.sweepDeliveries(base)).toBe(0);
    expect(logged).toEqual([]);
  });

  it("en forbigående feil (ikke en databaseregel) prøves på nytt, og en rekke slike blokkerer ikke de friske bak", async () => {
    await quiet();
    const flaky: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const job = contract(OWNER, `Ustabil ${i}`, "s-own-4");
      await finish(job, "ok");
      flaky.push(job.task_id);
    }
    await finish(contract(OWNER, "Frisk 3", "s-own-1"), "ok");
    const jobs = new ChatJobs(app, { saveMessage: async (id) => { if (id.session_id === "s-own-4") throw new Error("db nede"); } });
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(await marked(flaky)).toBe(0);
  });

  it("bare data- og integritetsfeil (SQLSTATE 22 og 23) regnes som varige; andre databasefeil (f.eks. tilgang) prøves på nytt", async () => {
    await quiet();
    const bad = contract(OWNER, "Ugyldige data", "s-own-1");
    await finish(bad, "ok");
    const denied = contract(OWNER, "Manglende tilgang", "s-own-2");
    await finish(denied, "ok");
    const jobs = new ChatJobs(app, { saveMessage: async (id) => { throw Object.assign(new Error("db"), { code: id.session_id === "s-own-1" ? "22021" : "42501" }); } });
    expect(await jobs.sweepDeliveries(base)).toBe(0);
    expect(await marked([bad.task_id])).toBe(1);
    expect(await marked([denied.task_id])).toBe(0);
  });

  it("taket på leveringer per sveip er uendret (10)", async () => {
    await quiet();
    for (let i = 0; i < 12; i += 1) await finish(contract(OWNER, `Mange ${i}`, "s-own-1"), "ok");
    const jobs = new ChatJobs(app, { saveMessage: async () => undefined });
    expect(await jobs.sweepDeliveries(base)).toBe(10);
    expect(await jobs.sweepDeliveries(base)).toBe(2);
  });
});

describe("ærlig leveringsstatus", () => {
  const marked = async (id: string): Promise<boolean> =>
    (await admin.query("SELECT delivered_at IS NOT NULL AS m FROM tasks WHERE task_id = $1", [id])).rows[0].m as boolean;
  const undeliverable = async (id: string): Promise<number> =>
    (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND task_id = $2 AND type = 'chat_job.delivery_undeliverable'", [TENANT, id])).rows[0].n as number;

  it("en udeliverbar levering vises ikke som levert (verken i oppslaget eller i listen); en vanlig levering gjør det", async () => {
    await quiet();
    const lost = contract(OWNER, "Udeliverbar", "s-finnes-ikke");
    await finish(lost, "ok");
    const ok = contract(OWNER, "Levert", "s-own-1");
    await finish(ok, "ok");
    const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)) });
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(await jobs.get(base, lost.task_id)).toMatchObject({ delivered: false, delivery_failed: true, result_text: "Resultatet er klart." });
    expect((await jobs.list(base, 25)).find((v) => v.task_id === lost.task_id)).toMatchObject({ delivered: false, delivery_failed: true });
    const delivered = await jobs.get(base, ok.task_id);
    expect(delivered).toMatchObject({ delivered: true });
    expect(delivered).not.toHaveProperty("delivery_failed");
  });

  it("det tilbakeholdte skyviewet av en låst jobb har samme ærlige status", async () => {
    await quiet();
    const lost = contract(OWNER, "Låst udeliverbar", "s-finnes-ikke", { restricted_origin: true });
    await finish(lost, "ok");
    const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)) });
    await jobs.sweepDeliveries(base);
    expect(await jobs.get(base, lost.task_id, { withholdRestricted: true })).toMatchObject({ delivered: false, delivery_failed: true, withheld: true, result_text: null });
  });

  it("kan revisjonsraden ikke skrives, fjernes merket så neste sveip prøver og reviderer på nytt", async () => {
    await quiet();
    const lost = contract(OWNER, "Uten revisjon", "s-finnes-ikke");
    await finish(lost, "ok");
    const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)) });
    await admin.query(`CREATE FUNCTION secfix5_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER secfix5_refuse_audit BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'chat_job.delivery_undeliverable') EXECUTE FUNCTION secfix5_refuse_audit();`);
    try {
      expect(await jobs.sweepDeliveries(base)).toBe(0);
      expect(await marked(lost.task_id)).toBe(false);
    } finally {
      await admin.query("DROP TRIGGER secfix5_refuse_audit ON audit_events; DROP FUNCTION secfix5_refuse_audit();");
    }
    expect(await jobs.sweepDeliveries(base)).toBe(0);
    expect(await marked(lost.task_id)).toBe(true);
    expect(await undeliverable(lost.task_id)).toBe(1);
  });

  it("feiler visningen av en jobb etter at den er tatt, går leveringen ikke tapt: de andre leveres, og den prøves igjen", async () => {
    await quiet();
    const odd = contract(OWNER, "Rar tid", "s-own-1");
    await finish(odd, "ok");
    await admin.query("UPDATE tasks SET finished_at = 'infinity' WHERE task_id = $1", [odd.task_id]);
    await finish(contract(OWNER, "Frisk", "s-own-2"), "ok");
    const seen: string[] = [];
    const jobs = new ChatJobs(app, { saveMessage: async (_id, _role, text) => { seen.push(text); } });
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(await marked(odd.task_id)).toBe(false);
    await admin.query("UPDATE tasks SET finished_at = now() WHERE task_id = $1", [odd.task_id]);
    expect(await jobs.sweepDeliveries(base)).toBe(1);
    expect(seen.map((t) => t.includes("Rar tid"))).toEqual([false, true]);
  });
});

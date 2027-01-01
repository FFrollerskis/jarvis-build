import { randomUUID } from "node:crypto";
import { experienceIdFor, listExperiences, runExperienceProjection } from "@jarvis/learning";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendCorrection, freshTenant, insertTask, insertToolExecution, startCiDb, type CiDb } from "../../../modules/learning/test/support/ci-db.ts";
import { TasksDelegateTransport } from "../src/chat-jobs.ts";
import { createExperiencePorts, experienceRetentionWindows } from "../src/experience-ledger-wiring.ts";
import { buildExperienceSurface } from "../src/owner-ui/surfaces/experience.ts";

/**
 * WP-CI1b: det eierskjermen lover om hva registeret utelater, mot den ekte prosjektoren og de ekte portene fra apps/api (klassifiseringen av jobber og verktøy). Teksten og atferden endres sammen.
 */
const SCREEN_TEXT =
  "Gjenkjente helseopplysninger, økonomiverktøy (også jobber som har fått tilgang til dem), strengt fortrolig innhold og gjesterom utelates. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst.";

let db: CiDb;
beforeAll(async () => {
  db = await startCiDb("ci1bexcl");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const project = (tenant: string) =>
  runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}) });

/** Lagrede erfaringer som «oppgave kilde», sortert. */
const storedOf = async (tenant: string): Promise<string[]> =>
  ((await db.admin.query("SELECT task_id, source_id FROM ci_experiences WHERE tenant_id = $1", [tenant])).rows as Array<{ task_id: string | null; source_id: string }>)
    .map((row) => `${row.task_id ?? "-"} ${row.source_id}`)
    .sort();
const both = (...jobs: string[]): string[] => jobs.flatMap((id) => [`${id} tasks`, `${id} tool_executions`]).sort();

/** Kontrakten den EKTE delegeringstransporten bygger for en tur (kun `submit` og antall aktive jobber er falske). */
async function delegatedContract(tenant: string, person: string, context: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const transport = new TasksDelegateTransport(
    { submit: async (_identity: unknown, contract: Record<string, unknown>) => { captured = contract; return { ok: true, value: { task_id: contract["task_id"] } }; } } as never,
    { activeCount: async () => 0 } as never
  );
  await transport.invoke("delegate_background_task", { title: "Lag en oversikt", prompt: "Lag en oversikt over det vi snakket om" }, "", {
    identity: { tenant_id: tenant, person_id: person, session_id: "s-1", memory_space_id: "personal", channel: "web" },
    ...context
  } as never);
  return captured!;
}

const setResult = (taskId: string, result: Record<string, unknown>) => db.admin.query("UPDATE tasks SET result = $2::jsonb WHERE task_id = $1", [taskId, JSON.stringify(result)]);
const finish = (taskId: string, result: Record<string, unknown>) =>
  db.admin.query("UPDATE tasks SET status = 'completed', finished_at = now(), result = $2::jsonb WHERE task_id = $1", [taskId, JSON.stringify(result)]);

/** En delegert jobb med ett verktøykall (`notes.list` er ukjent for gatewayen her: det er jobbens merke som teller). */
async function jobWithCall(tenant: string, person: string, opts: { context?: Record<string, unknown>; status?: string; result?: Record<string, unknown>; taskId?: string; key?: string } = {}): Promise<string> {
  const contract = await delegatedContract(tenant, person, opts.context);
  const taskId = await insertTask(db.admin, { tenant, person, contract, ...(opts.status === undefined ? {} : { status: opts.status }), ...(opts.taskId === undefined ? {} : { taskId: opts.taskId }) });
  if (opts.result !== undefined) await setResult(taskId, opts.result);
  await insertToolExecution(db.admin, { tenant, person, tool: "notes", action: "list", taskId, ...(opts.key === undefined ? {} : { key: opts.key }) });
  return taskId;
}

describe("jobber systemet selv merker begrenset fanges ikke, og heller ikke kallene under dem", () => {
  it("bestilt fra en låst tur, fra en tur med merkede eller uferdige rader, eller med begrenset resultat", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const locked = await delegatedContract(tenant, person, { restrictedOrigin: true });
    const marked = await delegatedContract(tenant, person, { historyOrigin: "marked" });
    // Merkene settes av den ekte transporten (samme nøkler registeret leser).
    expect((locked["input"] as { data: Record<string, unknown> }).data).toMatchObject({ restricted_origin: true, tools: true });
    expect((marked["input"] as { data: Record<string, unknown> }).data).toMatchObject({ history_origin: "marked" });
    const excluded = [
      await jobWithCall(tenant, person, { context: { restrictedOrigin: true } }),
      await jobWithCall(tenant, person, { context: { historyOrigin: "marked" } }),
      await jobWithCall(tenant, person, { context: { historyOrigin: "unsettled" } }),
      await jobWithCall(tenant, person, { result: { text: "x", restricted: true } }),
      await jobWithCall(tenant, person, { result: { text: "x", restricted: "true" } })
    ];
    const captured = [await jobWithCall(tenant, person), await jobWithCall(tenant, person, { result: { text: "x", restricted: false } })];

    const report = await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(...captured));
    expect(report).toMatchObject({ captured: 4, excluded_restricted: excluded.length * 2, withdrawn: 0 });
  });

  it("merket settes når jobben er ferdig: kallene under en jobb med verktøy venter til da", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const restricted = await jobWithCall(tenant, person, { status: "running" });
    const plain = await jobWithCall(tenant, person, { status: "running" });
    const paused = await jobWithCall(tenant, person, { status: "paused" });
    await project(tenant);
    expect(await storedOf(tenant)).toEqual([]);

    await finish(restricted, { text: "x", restricted: true });
    await finish(plain, { text: "x" });
    await project(tenant);
    // Den pausede jobben er fortsatt uavsluttet: kallet venter, og fanges når jobben er avsluttet (ingenting går tapt).
    expect(await storedOf(tenant)).toEqual(both(plain));
    await finish(paused, { text: "x" });
    await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(plain, paused));
  });

  it("erfaringer som alt er lagret trekkes tilbake når merket kommer, med korreksjonene som peker på dem", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const callKey = `idem-${randomUUID()}`;
    const late = await jobWithCall(tenant, person, { key: callKey });
    const lockedLater = await jobWithCall(tenant, person);
    // En jobb-id med mellomrom har ingen scope-id i registeret: den finnes igjen på kildemerket.
    const spaced = await jobWithCall(tenant, person, { taskId: `jobb uten scope-id ${randomUUID()}` });
    const kept = await jobWithCall(tenant, person);
    await project(tenant);
    expect(await storedOf(tenant)).toHaveLength(8);
    const correct = (ref: { kind: string; id: string }) => appendCorrection(db.app, { tenant, person, experienceRef: ref });
    await correct({ kind: "experience", id: experienceIdFor(tenant, "tool_executions", callKey) });
    await correct({ kind: "tool_execution", id: callKey });
    await correct({ kind: "task", id: late });
    await correct({ kind: "experience", id: experienceIdFor(tenant, "tasks", kept) });
    await project(tenant);
    const deltas = async () => (await db.admin.query("SELECT prior_ref FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows.map((r) => String(r.prior_ref));
    expect(await deltas()).toHaveLength(4);

    // En ny utførelse av samme kall kan mangle jobben i kilden: erfaringen finnes igjen på jobb-id-en den har.
    await db.admin.query("UPDATE tool_executions SET task_id = NULL WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, callKey]);
    await finish(late, { text: "x", restricted: true });
    await finish(spaced, { text: "x", restricted: true });
    await db.admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{input,data,restricted_origin}', 'true') WHERE task_id = $1", [lockedLater]);
    const report = await project(tenant);

    expect(report.withdrawn).toBe(6);
    expect(await storedOf(tenant)).toEqual(both(kept));
    expect(await deltas()).toEqual([`experience:${experienceIdFor(tenant, "tasks", kept)}`]);
    const marks = (await db.admin.query("SELECT disposition, count(*)::int AS n FROM ci_capture_marks WHERE tenant_id = $1 AND source_id <> 'events' GROUP BY disposition", [tenant])).rows;
    expect(marks.sort((a, b) => String(a.disposition).localeCompare(String(b.disposition)))).toEqual([{ disposition: "captured", n: 2 }, { disposition: "excluded_restricted", n: 6 }]);
    const audit = (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'ci.projection' ORDER BY audit_id DESC LIMIT 1", [tenant])).rows[0];
    expect(audit.payload).toMatchObject({ withdrawn: 6 });
    // Neste runde fanger dem ikke igjen.
    await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(kept));
  });
});

describe("utelatelsene slik skjermteksten sier", () => {
  it("flatens tekst om registeret er nøyaktig denne", () => {
    expect(buildExperienceSurface().sections.find((section) => section.id === "experiences")?.description_no).toBe(SCREEN_TEXT);
  });

  it("jobber som bare nevner penger fanges uten tekst; helse, økonomiverktøy, strengt fortrolig innhold og gjesterom fanges ikke", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const job = (goal: string, over: Record<string, unknown> = {}): Promise<string> =>
      insertTask(db.admin, { tenant, person, contract: { goal, allowed_memory_spaces: ["business"], allowed_tools: ["email"], input: { data: { prompt: goal } }, ...over } });
    const captured = {
      budsjett: await job("Lag budsjett for neste år"),
      // Samme allowlist som delegerte chat-jobber: en executive-handling uten økonomi utelates ikke.
      faktura: await job("Sjekk fakturaene fra forrige måned", { allowed_memory_spaces: ["personal"], allowed_tools: ["email", "executive.get_capability_status"] })
    };
    const excluded = {
      helse: await job("Bestill time hos fastlegen"),
      fortrolig: await job("Vis saldo på kontoene"),
      gjesterom: await job("Lag en liste", { allowed_memory_spaces: ["guest"] }),
      helserom: await job("Lag en liste", { allowed_memory_spaces: ["health"] }),
      okonomiverktoy: await job("Lag budsjett for neste år", { allowed_tools: ["email", "finance_stripe"] }),
      okonomisenter: await job("Lag budsjett for neste år", { allowed_tools: ["executive.get_finance_center"] }),
      // Hele verktøyet `executive` gir også økonomisenteret.
      heleExecutive: await job("Lag budsjett for neste år", { allowed_tools: ["executive"] }),
      helseverktoy: await job("Lag en liste", { allowed_tools: ["health_records.read"] })
    };
    // Verktøykall: et økonomiverktøy utelates, og det gjør også et annet verktøy under en jobb med økonomitilgang.
    await insertToolExecution(db.admin, { tenant, person, tool: "finance", action: "list_invoices", taskId: captured.budsjett });
    await insertToolExecution(db.admin, { tenant, person, tool: "notes", action: "list", taskId: excluded.okonomiverktoy });
    await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}) });

    const stored = (await db.admin.query("SELECT task_id, to_jsonb(e)::text AS j FROM ci_experiences e WHERE tenant_id = $1", [tenant])).rows as Array<{ task_id: string; j: string }>;
    expect(stored.map((row) => row.task_id).sort()).toEqual(Object.values(captured).sort());
    expect(await listExperiences(db.app, tenant, { limit: 100 })).toHaveLength(2);
    // Referanser og lukkede trekk - ingen tekst fra jobben.
    for (const row of stored) expect(row.j).not.toMatch(/budsjett|faktura/i);
  });
});

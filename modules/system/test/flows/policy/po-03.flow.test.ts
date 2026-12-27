import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, unsettledSchedulerRows, until,
  type ApiHandle, type ChatResult, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";
import { modelIdle } from "../../support/memory-flow.ts";

/**
 * PO-03: klasse C-pipelinen (preflight, FØR-snapshot, utførelse, readback, journal, rollback-plan) gjennom to ekte api-prosesser mot samme database, i
 * `observe` og i `enforce`. Handlingen er `drive.rename`, bedt om i eierens chat (modellen er skriptet), godkjent via `/confirmations` og utført av
 * serveren mot Google Drive-faken. Beviset går på det faken faktisk mottok (metadata-lesinger og navnebytter), på `tool_executions` (journalen),
 * på `audit_events.class_c` og på `policy_decisions`, aldri bare på statuskoder.
 *
 * Krasjet (SIGKILL) skjer etter at leverandøren har utført navnebyttet og før svaret når fram: journalen står `reserved` (ukjent utfall), og verken
 * omstarten eller en ny godkjenning av samme bekreftelse utfører noe på nytt.
 */
const flow = defineFlow("PO-03");

type Api = "observe" | "enforce";
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const CLIENT_ID = `sys-client-${hex(6)}`;
const CLIENT_SECRET = `sys-secret-${hex(12)}`;
const REFRESH_TOKEN = `sys-refresh-${hex(14)}`;
/** Én fil per scenario, så leverandørkall og tilstand aldri blandes mellom stegene. */
const FILES = ["ok", "preflight", "readback", "observe-pre", "observe-read", "krasj-enforce", "krasj-observe", "tenant"].map((label) => `f-po03-${label}`);
const oldName = (fileId: string): string => `sys-po03-gammel-${fileId}`;
const newName = (fileId: string): string => `sys-po03-ny-${fileId}`;

describe(`${flow.id} klasse C-pipelinen: preflight, readback, journal og krasj midt i mutasjonen i observe og enforce`, () => {
  let system: System;
  let apis: Record<Api, ApiHandle>;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  const web = {} as Record<Api, OwnerDevice>;
  let bWeb: OwnerDevice;

  const ops = (fileId: string): string[] => system.vendors.google.driveCalls.filter((c) => c.fileId === fileId).map((c) => c.op);
  const renames = (fileId: string): number => ops(fileId).filter((op) => op === "rename").length;
  const providerName = (fileId: string): string | undefined => system.vendors.google.driveFile(fileId)?.name;
  const ledger = (confirmationId: string): Promise<Row[]> => system.rows.of("tool_executions", owner.tenantId, { column: "idempotency_key", value: `confirmation:${confirmationId}` });
  const renameAudit = async (): Promise<Row[]> => (await system.rows.audit(owner.tenantId)).filter((r) => r["tool_id"] === "drive" && r["action"] === "rename");
  const lastAudit = async (type: string): Promise<Row> => {
    const found = (await renameAudit()).filter((r) => r["type"] === type).at(-1);
    expect(found, type).toBeDefined();
    return found as Row;
  };
  const classC = (row: Row): Record<string, unknown> => (row["payload"] as { class_c: Record<string, unknown> }).class_c;

  /** Eierens (eller tenantens) melding i chatten: modellen ber om navnebyttet, og serveren binder en bekreftelse. Ingenting utføres ennå. */
  const askRename = async (device: OwnerDevice, fileId: string): Promise<string> => {
    await modelIdle(system);
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: "drive__rename", arguments: { file_id: fileId, new_name: newName(fileId) } }] },
      { kind: "reply", text: "Venter på bekreftelse (sys-fake)." }
    );
    const res: ChatResult = await device.chat(`endre navnet på filen ${fileId} i Drive til ${newName(fileId)}`);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ confirmations: [{ tool: "drive.rename", status: "confirmation_required" }] });
    return (res.body as { confirmations: Array<{ confirmation_id: string }> }).confirmations[0]!.confirmation_id;
  };
  const approve = (device: OwnerDevice, confirmationId: string): Promise<HttpResult> =>
    device.post("/confirmations", { grant_token: device.grantToken, action: "decide", parameters: { confirmation_id: confirmationId, decision: "approve" } });
  const pendingIds = async (device: OwnerDevice): Promise<string[]> => {
    const res = await device.post("/confirmations", { grant_token: device.grantToken, action: "list" });
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: Array<{ confirmation_id: string }> }).data.map((c) => c.confirmation_id);
  };

  /**
   * Dreper api-prosessen mens navnebyttet er utført hos leverandøren, men svaret ikke har nådd fram, og starter den igjen. Journalraden står `reserved`
   * (utfallet er ukjent for Jarvis), bekreftelsen er brukt, og verken omstarten eller en ny godkjenning gir et nytt leverandørkall.
   */
  const crashMidMutation = async (mode: Api, fileId: string): Promise<void> => {
    const confirmationId = await askRename(web[mode], fileId);
    const executedBefore = (await renameAudit()).filter((r) => r["type"] === "tool.executed").length;
    system.vendors.google.holdNextRename(30_000);
    const inflight = approve(web[mode], confirmationId).then((r) => `svar ${r.status}`, () => "brutt forbindelse");
    await until(`navnebyttet av ${fileId} hos leverandøren`, () => (renames(fileId) > 0 ? true : undefined), 30_000, 50);
    const proc = apis[mode].proc;
    process.kill(proc.pid as number, "SIGKILL");
    expect(await proc.waitForExit(15_000)).toEqual({ code: null, signal: "SIGKILL" });
    expect(await inflight).toBe("brutt forbindelse");
    expect(await system.startupFailures()).toEqual([`${proc.spec.name}: process_exited_unexpectedly code=null signal=SIGKILL`]);
    system.allowProcessExit(proc.spec.name, "flyten dreper api-prosessen midt i et leverandørkall for å bevise journaltilstanden");

    // Leverandøren HAR utført (navnet er nytt), Jarvis vet det ikke: raden står reservert, uten ETTER-tilstand og uten ekstern referanse.
    expect(providerName(fileId)).toBe(newName(fileId));
    const reserved = await ledger(confirmationId);
    expect(reserved).toMatchObject([{ status: "reserved", tool_id: "drive", action: "rename", external_id: null, after_state: null }]);
    expect(reserved[0]?.["before_state"]).toMatchObject({ state: { name: { hmac_12: expect.stringMatching(/^[0-9a-f]{12}$/) } } });
    expect((await system.rows.of("action_confirmations", owner.tenantId, { column: "confirmation_id", value: confirmationId }))[0]).toMatchObject({ status: "consumed" });

    await proc.restart();
    await web[mode].authorize({ channel: "web" });
    expect((await approve(web[mode], confirmationId)).status).toBe(404);
    await sleep(2_000);
    expect(ops(fileId)).toEqual(["metadata", "rename"]);
    expect((await ledger(confirmationId))[0]).toMatchObject({ status: "reserved" });
    expect((await renameAudit()).filter((r) => r["type"] === "tool.executed")).toHaveLength(executedBefore);
  };

  beforeAll(async () => {
    system = await System.create({ label: "po03" });
    system.scanner.addCanary("google_client_secret", CLIENT_SECRET);
    system.scanner.addCanary("google_refresh_token", REFRESH_TOKEN);
    system.vendors.google.expectOAuth({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_TOKEN });
    system.vendors.google.setDrive(...FILES.map((id) => ({
      id, name: oldName(id), mimeType: "text/plain", modifiedTime: "2026-01-05T09:00:00.000Z", parentId: "folder-po03", content: "sys", editable: true
    })));
    system.vendors.model.setDefault({ kind: "reply", text: "Hei (sys-fake)." });
    const flags = {
      JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
      JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
      JARVIS_TOOL_TURN_MODEL: "off",
      JARVIS_POLICY_AUDIT_SINK: "db",
      JARVIS_GOOGLE_CLIENT_ID: CLIENT_ID,
      JARVIS_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
      JARVIS_GOOGLE_TOKEN: REFRESH_TOKEN,
      JARVIS_GOOGLE_ACCOUNT: "eier@sys.invalid"
    };
    await settleDailySchedulers(system.db.adminPool);
    const observe = await system.startApi({ name: "api-observe", flags: { ...flags, JARVIS_CLASS_C_PIPELINE: "observe" } });
    const enforce = await system.startApi({ name: "api-enforce", flags: { ...flags, JARVIS_CLASS_C_PIPELINE: "enforce" } });
    apis = { observe, enforce };
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    web.enforce = await OwnerDevice.enroll({ baseUrl: enforce.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po03-web", kind: "web_browser" });
    web.observe = web.enforce.via(observe.baseUrl);
    bWeb = await OwnerDevice.enroll({ baseUrl: enforce.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-po03-b-web", kind: "web_browser" });
    for (const device of [web.enforce, web.observe, bWeb]) await device.authorize({ channel: "web" });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("enforce: preflight, utførelse og readback; journalen står succeeded med FØR-/ETTER-avtrykk og rollback-plan, og gjenbruk utfører ingenting", async () => {
    const fileId = "f-po03-ok";
    const confirmationId = await askRename(web.enforce, fileId);
    // Bekreftelsen er ikke en utførelse: verken lesing eller skriving hos leverandøren ennå.
    expect(ops(fileId)).toEqual([]);
    const res = await approve(web.enforce, confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { executed: true, tool: "drive.rename", result: { ok: true, external_id: fileId } } });
    expect(ops(fileId)).toEqual(["metadata", "rename", "metadata"]);
    expect(providerName(fileId)).toBe(newName(fileId));

    const row = (await ledger(confirmationId))[0] as Row;
    expect(row).toMatchObject({ status: "succeeded", tool_id: "drive", action: "rename", external_id: fileId, postcondition_reason: null });
    const before = row["before_state"] as { state: { name: { hmac_12: string } } };
    const after = row["after_state"] as { state: { name: { hmac_12: string } } };
    expect(before.state.name.hmac_12).toMatch(/^[0-9a-f]{12}$/);
    expect(after.state.name.hmac_12).not.toBe(before.state.name.hmac_12);

    const executed = await lastAudit("tool.executed");
    expect(classC(executed)).toMatchObject({
      mode: "enforce", adapter: "drive.rename", preflight: { outcome: "passed" }, verdict: "verified", would_block: [], violations: [],
      rollback: { kind: "manual", ref: expect.stringMatching(/^crb-[0-9a-f]{16}$/) }
    });
    expect((classC(executed)["diff"] as Array<{ path: string }>).map((d) => d.path)).toEqual(["name.hmac_12"]);
    // Filnavn er aldri fritekst i journalen eller revisjonen (kun nøklede avtrykk).
    expect(JSON.stringify([row, executed])).not.toContain("sys-po03-");

    expect((await approve(web.enforce, confirmationId)).status).toBe(404);
    expect(ops(fileId)).toHaveLength(3);
    await until("policy_decisions ALLOW drive.rename", async () => {
      const rows = (await system.rows.policyDecisions(owner.tenantId)).filter((r) => r["tool_id"] === "drive" && r["action"] === "rename" && r["decision"] === "ALLOW");
      return rows.some((r) => r["reason"] === "class_c_sovereign_authority") ? rows : undefined;
    }, 20_000, 200);

    // Google-klientens id/secret leses fra miljøet i harnessen (intet hvelv) og meldes som utfaset (kun referansenavnet).
    for (const ref of ["JARVIS_GOOGLE_CLIENT_ID", "JARVIS_GOOGLE_CLIENT_SECRET"]) {
      system.allowStderr({ msg: "credential_env_fallback_deprecated", match: { ref }, reason: "Google-klienten leses fra miljøet i harnessen (intet hvelv), og leseren logger det som utfaset (kun referansenavnet)" });
    }
    expect(await system.startupFailures()).toEqual([]);
  }, 180_000);

  flow.negative("enforce: feiler preflight-lesingen, blokkeres kallet før noe reserveres eller sendes, og avslaget står i revisjonen", async () => {
    const fileId = "f-po03-preflight";
    const confirmationId = await askRename(web.enforce, fileId);
    system.vendors.google.scriptDrive("metadata", 500);
    const res = await approve(web.enforce, confirmationId);
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "class_c_preflight_failed:file:read_failed" } } });
    expect(ops(fileId)).toEqual(["metadata"]);
    expect(providerName(fileId)).toBe(oldName(fileId));
    expect(await ledger(confirmationId)).toEqual([]);
    const denied = await lastAudit("tool.denied");
    expect(denied["reason"]).toBe("class_c_preflight_failed:file:read_failed");
    expect(classC(denied)).toMatchObject({ mode: "enforce", preflight: { outcome: "blocked" }, verdict: "not_run" });
  }, 90_000);

  flow.negative("enforce: feilet readback gir unverified (aldri suksess), mutasjonen skjedde nøyaktig én gang og bekreftelsen kan ikke brukes igjen", async () => {
    const fileId = "f-po03-readback";
    const confirmationId = await askRename(web.enforce, fileId);
    system.vendors.google.scriptDrive("metadata", "ok", 500);
    const res = await approve(web.enforce, confirmationId);
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "postcondition_unverified:readback_failed" } } });
    expect(ops(fileId)).toEqual(["metadata", "rename", "metadata"]);
    expect(providerName(fileId)).toBe(newName(fileId));
    expect((await ledger(confirmationId))[0]).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_unverified:readback_failed", external_id: fileId });
    expect(classC(await lastAudit("tool.postcondition_unverified"))).toMatchObject({ mode: "enforce", verdict: "unverified", verdict_detail: "readback_read_failed:file" });
    expect((await approve(web.enforce, confirmationId)).status).toBe(404);
    expect(renames(fileId)).toBe(1);
  }, 90_000);

  flow.step("observe: de samme to feilene blokkerer ingenting og endrer ikke status, men revisjonen viser hva enforce ville gjort", async () => {
    const preFile = "f-po03-observe-pre";
    const preId = await askRename(web.observe, preFile);
    system.vendors.google.scriptDrive("metadata", 500);
    const pre = await approve(web.observe, preId);
    expect(pre.status, pre.text).toBe(200);
    // Uten FØR-tilstand leses det heller ikke tilbake: ett metadata-forsøk, ett navnebytte.
    expect(ops(preFile)).toEqual(["metadata", "rename"]);
    expect((await ledger(preId))[0]).toMatchObject({ status: "succeeded", external_id: preFile });
    expect(classC(await lastAudit("tool.executed"))).toMatchObject({
      mode: "observe", preflight: { outcome: "would_block", reason: "preflight_failed:file:read_failed" }, verdict: "unverified",
      would_block: ["preflight:preflight_failed:file:read_failed", "verify:postcondition_unverified:class_c_no_baseline"]
    });

    const readFile = "f-po03-observe-read";
    const readId = await askRename(web.observe, readFile);
    system.vendors.google.scriptDrive("metadata", "ok", 500);
    const read = await approve(web.observe, readId);
    expect(read.status, read.text).toBe(200);
    expect(ops(readFile)).toEqual(["metadata", "rename", "metadata"]);
    expect((await ledger(readId))[0]).toMatchObject({ status: "succeeded", postcondition_reason: null });
    expect(classC(await lastAudit("tool.executed"))).toMatchObject({
      mode: "observe", preflight: { outcome: "passed" }, verdict: "unverified", verdict_detail: "readback_read_failed:file",
      would_block: ["verify:postcondition_unverified:readback_failed"]
    });
  }, 120_000);

  flow.negative("enforce: api-prosessen dør midt i mutasjonen; journalen står reserved, og verken omstart eller ny godkjenning utfører på nytt", async () => {
    await crashMidMutation("enforce", "f-po03-krasj-enforce");
  }, 180_000);

  flow.negative("observe: api-prosessen dør midt i mutasjonen; samme journaltilstand og ingen dobbel utførelse", async () => {
    await crashMidMutation("observe", "f-po03-krasj-observe");
  }, 180_000);

  flow.tenantProbe("tenant b kan verken godkjenne eierens bekreftelse eller utføre navnebyttet i eierens Drive, og ser ingen rad av eierens", async () => {
    const fileId = "f-po03-tenant";
    const confirmationId = await askRename(web.enforce, fileId);
    expect((await approve(bWeb, confirmationId)).status).toBe(404);
    expect(await pendingIds(bWeb)).toEqual([]);
    // b ber om det samme i sin egen chat: en egen bekreftelse, men eierens Google-nøkkel er bundet til eieren, så kallet nektes før noen lesing eller skriving.
    const own = await askRename(bWeb, fileId);
    const denied = await approve(bWeb, own);
    expect(denied.status, denied.text).toBe(409);
    expect(denied.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "credential_not_bound_to_identity" } } });
    expect(ops(fileId)).toEqual([]);
    expect(providerName(fileId)).toBe(oldName(fileId));
    // Eierens bekreftelse står urørt og virker: avslaget gjaldt b, ikke handlingen.
    const res = await approve(web.enforce, confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(renames(fileId)).toBe(1);

    // Avslaget er journalført hos b; journalen (`tool_executions`) har kun eierens rader, og under RLS ser b ingen av dem.
    expect((await system.rows.audit(tenantB.tenantId)).filter((r) => r["type"] === "tool.denied").map((r) => r["reason"])).toEqual(["credential_not_bound_to_identity"]);
    expect((await system.rows.visibleTo(owner.tenantId, "tool_executions")).length).toBeGreaterThan(0);
    expect(await system.rows.visibleTo(tenantB.tenantId, "tool_executions")).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events", "action_confirmations"]));
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 180_000);
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  GoogleDriveTransport,
  ToolGateway,
  createClassCPipeline,
  defaultClassCAdapters,
  firstWaveTools,
  resetGoogleAccessTokenCache,
  type ClassCMode,
  type ToolResult
} from "@jarvis/tool-gateway";
import { HARNESS_IDENTITY } from "./support/class-c-baseline-harness.ts";
import { FAKE_DRIVE_ROOT_ID, FakeDrive, installFakeVendors } from "./support/class-c-fake-vendors.ts";
import { startClassCTestDb, type ClassCTestDb } from "./support/class-c-test-db.ts";

/**
 * WP-AUTH2b: klasse C-adaptere i tool-gateway-modulen som kom i AUTH2b, mot den EKTE `GoogleDriveTransport`, den EKTE produksjonsdefinisjonen og den EKTE gatewayen med ekte (embedded) Postgres.
 * Leverandøren er en tilstandsfull falsk Drive (`support/class-c-fake-vendors.ts`): ingen nettverk, alt er `NOT VERIFIED` mot ekte Google Drive.
 */
const SECRET = ["tok", "en-", "Z9Y8X7W6V5U4T3"].join("");
let db: ClassCTestDb;
let drive: FakeDrive;
let restore: () => void;

beforeAll(async () => {
  db = await startClassCTestDb();
  process.env["JARVIS_GOOGLE_CLIENT_ID"] = "client-id-test";
  process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "client-secret-test";
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);
beforeEach(() => {
  drive = new FakeDrive();
  resetGoogleAccessTokenCache();
  restore = installFakeVendors({ drive });
});
afterEach(() => restore());

let counter = 0;
function rig(mode: ClassCMode): { run(tool: string, action: string, parameters: Record<string, JsonValue>, key?: string): Promise<ToolResult> } {
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"] } });
  const gw = new ToolGateway(db.appPool, policy, { name: "t", get: async () => SECRET }, new OwnerControls(killSwitch), undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"], internalRefs: new Set<string>() },
    classCPipeline: createClassCPipeline({ mode, adapters: defaultClassCAdapters() })
  });
  for (const def of firstWaveTools({ drive: new GoogleDriveTransport("owner@example.invalid") })) gw.register(def);
  return { run: (tool, action, parameters, key = `auth2b-ad-${(counter += 1)}`) => gw.execute({ identity: HARNESS_IDENTITY, tool_id: tool, action, parameters, idempotency_key: key }) };
}

async function mark(): Promise<number> { return Number((await db.adminPool.query("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_events")).rows[0].m); }
async function auditSince(watermark: number): Promise<Array<{ type: string; reason: string | null; payload: Record<string, unknown> }>> {
  return (await db.adminPool.query("SELECT type, reason, payload FROM audit_events WHERE audit_id > $1 AND tenant_id = 'tenant-a' ORDER BY audit_id", [watermark])).rows as never;
}
async function ledger(key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> {
  return (await db.adminPool.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as never;
}
const lastClassC = async (w: number): Promise<Record<string, any>> => // eslint-disable-line @typescript-eslint/no-explicit-any
  ((await auditSince(w)).filter((a) => ["tool.executed", "tool.postcondition_unverified", "tool.denied", "tool.failed"].includes(a.type)).at(-1)?.payload["class_c"] ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const FOLDER = "application/vnd.google-apps.folder";

describe("drive.create_folder (AUTH2b) mot den ekte GoogleDriveTransport", () => {
  it("enforce: forelder leses (må være en mappe), mappen opprettes, readback bekrefter mappetypen og forelderen; rollback = legg mappen i papirkurven (registrert verktøy) og kan utføres", async () => {
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-folder-1";
    const res = await r.run("drive", "create_folder", { name: "Prosjekt X", parent_folder_id: "folder-b" }, key);
    expect(res).toMatchObject({ ok: true });
    const id = (res as { external_id: string }).external_id;
    expect(drive.files.get(id)).toMatchObject({ name: "Prosjekt X", mimeType: FOLDER, parents: ["folder-b"], trashed: false });
    expect(await ledger(key)).toMatchObject({ status: "succeeded", postcondition_reason: null });
    const block = await lastClassC(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "drive.create_folder", verdict: "verified", violations: [], unobservable: [],
      preflight: { outcome: "passed", reads: [{ id: "parent", ok: true }] },
      before: { state: { file: null } },
      after: { state: { file: { id, trashed: false, parents: ["folder-b"], mime_type: FOLDER } } },
      coverage: { complete: true },
      rollback: { kind: "compensating_action", complete: true, registered: [true], steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: id } }] }
    });
    // navnet er fritekst: kun avtrykk i beviset
    expect(JSON.stringify(block)).not.toContain("Prosjekt X");
    const undo = block["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    expect((await r.run(undo.tool_id, undo.action, undo.parameters)).ok).toBe(true);
    expect(drive.files.get(id)?.trashed).toBe(true);
  });

  it("enforce uten forelder: ingenting leses i forkant, mappen havner i rotmappen og bekreftes", async () => {
    const r = rig("enforce");
    const w = await mark();
    drive.requests.length = 0;
    const res = await r.run("drive", "create_folder", { name: "Rotmappe" });
    expect(res).toMatchObject({ ok: true });
    const id = (res as { external_id: string }).external_id;
    expect(drive.files.get(id)).toMatchObject({ mimeType: FOLDER, parents: [FAKE_DRIVE_ROOT_ID] });
    expect(drive.requests.filter((q) => q.startsWith("GET")).length).toBe(1); // kun readback
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", preflight: { outcome: "passed", reads: [] } });
  });

  it("enforce: forelder som ikke er en mappe, forelder som ikke finnes og tomt navn blokkerer FØR noe opprettes (ingen ledger-rad)", async () => {
    const r = rig("enforce");
    const key = "auth2b-folder-block";
    expect(await r.run("drive", "create_folder", { name: "x", parent_folder_id: "note-1" }, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:parent_not_folder" });
    expect(await r.run("drive", "create_folder", { name: "x", parent_folder_id: "finnes-ikke" })).toEqual({ ok: false, reason: "class_c_target_not_found:parent" });
    expect(await r.run("drive", "create_folder", { name: " " })).toEqual({ ok: false, reason: "class_c_target_invalid:name_missing" });
    expect(drive.requests.filter((q) => q.startsWith("POST"))).toEqual([]);
    expect(await ledger(key)).toBeUndefined();
  });

  it("enforce: en leverandør som svarer ok men lager en vanlig fil i stedet for en mappe gir `mismatch` på mappetypen (ledger `unverified`, aldri en stille suksess)", async () => {
    drive.ignoreFolderType = true;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-folder-mismatch";
    expect(await r.run("drive", "create_folder", { name: "Feil type" }, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified" });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ verdict: "mismatch" });
    expect((block["violations"] as Array<{ path: string }>).map((v) => v.path)).toContain("file.mime_type");
  });

  it("observe endrer aldri utfallet: samme resultat som uten pipeline, men `class_c` med verdikt; et mismatch noteres kun (would_block) og kallet lykkes", async () => {
    drive.ignoreFolderType = true;
    const w = await mark();
    expect((await rig("observe").run("drive", "create_folder", { name: "Observe" })).ok).toBe(true);
    const block = await lastClassC(w);
    expect(block).toMatchObject({ mode: "observe", verdict: "mismatch" });
    expect((block["would_block"] as string[]).length).toBeGreaterThan(0);
    const w2 = await mark();
    expect((await rig("off").run("drive", "create_folder", { name: "Av" })).ok).toBe(true);
    expect((await auditSince(w2)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });

  it("replay med samme idempotensnøkkel gir deduplicated uten nye kall til leverandøren", async () => {
    const r = rig("enforce");
    const key = "auth2b-folder-replay";
    expect((await r.run("drive", "create_folder", { name: "Replay" }, key)).ok).toBe(true);
    const seen = drive.requests.length;
    expect(await r.run("drive", "create_folder", { name: "Replay" }, key)).toMatchObject({ ok: true, deduplicated: true });
    expect(drive.requests.length).toBe(seen);
  });

  it("ingen hemmeligheter (credential, tilgangstoken, klient-hemmelighet) i noe bevis", async () => {
    const r = rig("enforce");
    const w = await mark();
    await r.run("drive", "create_folder", { name: "Hemmelighetstest", parent_folder_id: "folder-a" });
    const text = JSON.stringify(await auditSince(w)) + JSON.stringify((await db.adminPool.query("SELECT before_state, after_state FROM tool_executions")).rows);
    for (const secret of [SECRET, "fake-access-token", "client-secret-test", "client-id-test"]) expect(text, secret).not.toContain(secret);
  });
});

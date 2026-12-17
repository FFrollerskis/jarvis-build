import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  GithubTransport,
  GoogleDriveTransport,
  ToolGateway,
  VercelTransport,
  classCTextFingerprint,
  createClassCPipeline,
  defaultClassCAdapters,
  firstWaveTools,
  resetGoogleAccessTokenCache,
  type ClassCMode,
  type ToolResult
} from "@jarvis/tool-gateway";
import { HARNESS_IDENTITY } from "./support/class-c-baseline-harness.ts";
import { FAKE_DRIVE_ROOT_ID, FakeDrive, FakeGithub, FakeVercel, installFakeVendors } from "./support/class-c-fake-vendors.ts";
import { startClassCTestDb, type ClassCTestDb } from "./support/class-c-test-db.ts";

/**
 * WP-AUTH2b: klasse C-adaptere i tool-gateway-modulen som kom i AUTH2b, mot de EKTE transportene (`GoogleDriveTransport`, `GithubTransport`, `VercelTransport`), de EKTE produksjonsdefinisjonene og den EKTE gatewayen med
 * ekte (embedded) Postgres. Leverandørene er tilstandsfulle falske (`support/class-c-fake-vendors.ts`): ingen nettverk, alt er `NOT VERIFIED` mot ekte Google Drive, GitHub og Vercel.
 */
const SECRET = ["tok", "en-", "Z9Y8X7W6V5U4T3"].join("");
let db: ClassCTestDb;
let drive: FakeDrive;
let github: FakeGithub;
let vercel: FakeVercel;
let restore: () => void;

beforeAll(async () => {
  db = await startClassCTestDb();
  process.env["JARVIS_GOOGLE_CLIENT_ID"] = "client-id-test";
  process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "client-secret-test";
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);
beforeEach(() => {
  drive = new FakeDrive();
  github = new FakeGithub();
  vercel = new FakeVercel();
  resetGoogleAccessTokenCache();
  restore = installFakeVendors({ drive, github, vercel });
});
afterEach(() => restore());

let counter = 0;
/** `extensions: false` bygger registeret UTEN utvidelsesverktøyene (flagg-AV-formen) selv om adapterne er på: viser at en manglende rollback-handling er synlig i beviset (`registered: [false]`). */
function rig(mode: ClassCMode, options: { extensions?: boolean } = {}): { run(tool: string, action: string, parameters: Record<string, JsonValue>, key?: string): Promise<ToolResult> } {
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"] } });
  const gw = new ToolGateway(db.appPool, policy, { name: "t", get: async () => SECRET }, new OwnerControls(killSwitch), undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"], internalRefs: new Set<string>() },
    classCPipeline: createClassCPipeline({ mode, adapters: defaultClassCAdapters() })
  });
  for (const def of firstWaveTools(
    { drive: new GoogleDriveTransport("owner@example.invalid"), github: new GithubTransport(), vercel: new VercelTransport() },
    { classCExtensions: options.extensions ?? true }
  )) gw.register(def);
  return { run: (tool, action, parameters, key = `auth2b-ad-${(counter += 1)}`) => gw.execute({ identity: HARNESS_IDENTITY, tool_id: tool, action, parameters, idempotency_key: key }) };
}

/** Avtrykket beregnet UAVHENGIG av produksjonskoden (samme algoritme som den dokumenterte `{sha256_12, length}`). */
const fpOf = (text: string): { sha256_12: string; length: number } => ({ sha256_12: createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12), length: text.length });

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

const stored = async (key: string): Promise<string> => JSON.stringify((await db.adminPool.query("SELECT before_state, after_state FROM tool_executions WHERE idempotency_key = $1", [key])).rows);

describe("drive.untrash (AUTH2b, ny handling) og rollback for drive.trash mot den ekte GoogleDriveTransport", () => {
  it("enforce: trash gir en rollback-plan med et ferdig, REGISTRERT kall mot drive.untrash; planen utføres gjennom gatewayen, filen er tilbake og gjenopprettingen har egen verifisering", async () => {
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("drive", "trash", { file_id: "file-1" }, "auth2b-untrash-trash")).toMatchObject({ ok: true });
    expect(drive.files.get("file-1")?.trashed).toBe(true);
    const trashBlock = await lastClassC(w);
    expect(trashBlock).toMatchObject({
      adapter: "drive.trash", verdict: "verified",
      rollback: { kind: "compensating_action", complete: true, registered: [true], steps: [{ tool_id: "drive", action: "untrash", parameters: { file_id: "file-1" } }] }
    });
    const w2 = await mark();
    const undo = trashBlock["rollback"].steps[0] as { tool_id: string; action: string; parameters: Record<string, JsonValue> };
    drive.requests.length = 0;
    expect(await r.run(undo.tool_id, undo.action, undo.parameters, "auth2b-untrash-undo")).toMatchObject({ ok: true });
    expect(drive.files.get("file-1")).toMatchObject({ trashed: false, parents: ["folder-a"], name: "rapport.txt" });
    expect(drive.requests.filter((q) => q.startsWith("PATCH")).length).toBe(1); // nøyaktig ÉN mutasjon (ingen retry/duplikat)
    expect(await ledger("auth2b-untrash-undo")).toMatchObject({ status: "succeeded", postcondition_reason: null });
    const restored = await lastClassC(w2);
    expect(restored).toMatchObject({
      mode: "enforce", adapter: "drive.untrash", verdict: "verified", violations: [], coverage: { complete: true },
      preflight: { outcome: "passed", warnings: [], reads: [{ id: "file", ok: true }] },
      before: { state: { trashed: true, parents: ["folder-a"] } }, after: { state: { trashed: false, parents: ["folder-a"] } },
      rollback: { kind: "compensating_action", complete: true, registered: [true], steps: [{ tool_id: "drive", action: "trash", parameters: { file_id: "file-1" } }] }
    });
    expect(JSON.stringify(restored)).not.toContain("rapport.txt");
    expect(await stored("auth2b-untrash-undo")).not.toContain("rapport.txt");
  });

  it("enforce: en fil som ikke ligger i papirkurven er en idempotent no-op (advarsel not_trashed, verifisert, rollback none)", async () => {
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("drive", "untrash", { file_id: "file-1" })).toMatchObject({ ok: true });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", preflight: { warnings: ["not_trashed"] }, rollback: { kind: "none", steps: [] } });
    expect(drive.files.get("file-1")?.trashed).toBe(false);
  });

  it("enforce: en leverandør som svarer ok men ikke gjenoppretter filen gir mismatch på `trashed` (ledger unverified, replay gir samme avslag uten nytt kall); en bivirkning på foreldrene gir mismatch på `parents`", async () => {
    drive.put({ id: "gone-1", name: "slettet.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true });
    drive.ignoreUntrash = true;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-untrash-ignored";
    expect(await r.run("drive", "untrash", { file_id: "gone-1" }, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_mismatch" });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ verdict: "mismatch" });
    expect((block["violations"] as Array<{ path: string }>).map((v) => v.path)).toEqual(["trashed"]);
    const seen = drive.requests.length;
    expect(await r.run("drive", "untrash", { file_id: "gone-1" }, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(drive.requests.length).toBe(seen);

    drive.ignoreUntrash = false;
    drive.moveToRootOnUntrash = true;
    const w2 = await mark();
    expect(await r.run("drive", "untrash", { file_id: "gone-1" }, "auth2b-untrash-parents")).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(((await lastClassC(w2))["violations"] as Array<{ path: string }>).map((v) => v.path)).toEqual(["parents"]);
  });

  it("enforce: ukjent fil, foreldet revisjon og ugyldig id blokkerer FØR noe gjøres (ingen mutasjon, ingen ledger-rad)", async () => {
    drive.put({ id: "gone-2", name: "slettet.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true });
    const r = rig("enforce");
    const key = "auth2b-untrash-block";
    expect(await r.run("drive", "untrash", { file_id: "finnes-ikke" }, key)).toEqual({ ok: false, reason: "class_c_target_not_found:file" });
    expect(await r.run("drive", "untrash", { file_id: "gone-2", expected_head_revision_id: "rev-0" })).toEqual({ ok: false, reason: "class_c_preflight_invalid:stale_revision" });
    expect(await r.run("drive", "untrash", { file_id: "a/b" })).toEqual({ ok: false, reason: "class_c_target_invalid:file_id_invalid" });
    expect(drive.requests.filter((q) => q.startsWith("PATCH"))).toEqual([]);
    expect(drive.files.get("gone-2")?.trashed).toBe(true);
    expect(await ledger(key)).toBeUndefined();
    // med riktig revisjon går kallet gjennom
    const head = drive.files.get("gone-2")!.headRevisionId!;
    expect(await r.run("drive", "untrash", { file_id: "gone-2", expected_head_revision_id: head })).toMatchObject({ ok: true });
  });

  it("flagg-AV-formen på registeret (uten utvidelsesverktøyene): ingen drive.untrash, og rollback-planen for trash viser at steget IKKE er registrert (`registered: [false]`), aldri stille", async () => {
    const r = rig("enforce", { extensions: false });
    const w = await mark();
    expect(await r.run("drive", "trash", { file_id: "file-1" })).toMatchObject({ ok: true });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", rollback: { kind: "compensating_action", registered: [false], steps: [{ tool_id: "drive", action: "untrash" }] } });
    expect(await r.run("drive", "untrash", { file_id: "file-1" })).toEqual({ ok: false, reason: "unknown_tool" });
  });

  it("observe endrer aldri utfallet (leverandør som ignorerer untrash: ok, men verdikt mismatch og would_block); off gir ingen class_c-blokk", async () => {
    drive.put({ id: "gone-3", name: "slettet.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true });
    drive.ignoreUntrash = true;
    const w = await mark();
    expect(await rig("observe").run("drive", "untrash", { file_id: "gone-3" })).toMatchObject({ ok: true });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ mode: "observe", verdict: "mismatch" });
    expect((block["would_block"] as string[]).length).toBeGreaterThan(0);
    const w2 = await mark();
    expect(await rig("off").run("drive", "untrash", { file_id: "gone-3" })).toMatchObject({ ok: true });
    expect((await auditSince(w2)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });
});

describe("delte stasjoner (fiksrunde 3, M2): supportsAllDrives=true på HVERT kall, og preflight stopper et manglende mål FØR en sletting", () => {
  const SHARED = { id: "shared-1", name: "delt.txt", mimeType: "text/plain", parents: ["folder-a"], driveId: "drive-1" } as const;

  it("emulatoren er ikke vakuøs: en fil i en delt stasjon gir 404 uten parameteren og 200 med den", async () => {
    drive.put({ ...SHARED, parents: [...SHARED.parents] });
    expect((await fetch("https://www.googleapis.com/drive/v3/files/shared-1")).status).toBe(404);
    expect((await fetch("https://www.googleapis.com/drive/v3/files/shared-1?supportsAllDrives=true")).status).toBe(200);
  });

  it("drive.trash og drive.untrash av en fil i en delt stasjon: preflight, mutasjon og readback bærer alle supportsAllDrives=true, og verdiktet er verified (uten parameteren hadde preflight fått 404)", async () => {
    drive.put({ ...SHARED, parents: [...SHARED.parents] });
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("drive", "trash", { file_id: "shared-1" }, "auth2b-shared-trash")).toMatchObject({ ok: true });
    expect(drive.files.get("shared-1")?.trashed).toBe(true);
    expect(await ledger("auth2b-shared-trash")).toMatchObject({ status: "succeeded" });
    expect(await lastClassC(w)).toMatchObject({ adapter: "drive.trash", verdict: "verified", violations: [] });
    expect(await r.run("drive", "untrash", { file_id: "shared-1" }, "auth2b-shared-untrash")).toMatchObject({ ok: true });
    expect(drive.files.get("shared-1")?.trashed).toBe(false);
    const driveCalls = drive.requests.filter((q) => q.includes("/drive/v3/files/shared-1") || q.includes("/upload/drive/v3/files/shared-1"));
    expect(driveCalls.length).toBeGreaterThanOrEqual(6); // 3 lesinger/skrivinger per handling
    for (const call of driveCalls) expect(call, call).toContain("supportsAllDrives=true");
  });

  it("drive.rename og drive.move av en fil i en delt stasjon går gjennom (klasse C-adapterne leser og skriver med parameteren)", async () => {
    drive.put({ ...SHARED, parents: [...SHARED.parents] });
    const r = rig("enforce");
    expect(await r.run("drive", "rename", { file_id: "shared-1", new_name: "omdøpt.txt" })).toMatchObject({ ok: true });
    expect(drive.files.get("shared-1")?.name).toBe("omdøpt.txt");
    expect(await r.run("drive", "move", { file_id: "shared-1", new_parent_folder_id: "folder-b" })).toMatchObject({ ok: true });
    expect(drive.files.get("shared-1")?.parents).toEqual(["folder-b"]);
  });

  it("«404 = allerede borte» er beholdt i transporten, men preflight (get_metadata/read_permissions) stopper et manglende mål FØR files.delete / permissions.delete: ingen DELETE sendes", async () => {
    const r = rig("enforce");
    drive.requests.length = 0;
    const permanent = await r.run("drive", "delete_permanent", { file_id: "finnes-ikke" });
    expect(permanent.ok).toBe(false);
    const permission = await r.run("drive", "delete_permission", { file_id: "finnes-ikke", permission_id: "perm-1" });
    expect(permission.ok).toBe(false);
    expect(drive.requests.some((q) => q.startsWith("GET /drive/v3/files/finnes-ikke"))).toBe(true); // preflight leste målet
    expect(drive.requests.filter((q) => q.startsWith("DELETE"))).toEqual([]);
  });
});

describe("kapabiliteter (fiksrunde 3, L7): trash/untrash stopper i preflight når leverandøren sier at brukeren ikke kan, og explicitlyTrashed vises i beviset", () => {
  const LOCKED = { id: "locked-1", name: "last.txt", mimeType: "text/plain", parents: ["folder-a"] } as const;

  it("emulatoren er ikke vakuøs: uten preflight svarer leverandøren 403 på en trash der canTrash er false, og en untrash der canUntrash er false; filen er uendret", async () => {
    drive.put({ ...LOCKED, parents: [...LOCKED.parents], capabilities: { canTrash: false } });
    const trash = await fetch("https://www.googleapis.com/drive/v3/files/locked-1?supportsAllDrives=true", { method: "PATCH", body: JSON.stringify({ trashed: true }) });
    expect(trash.status).toBe(403);
    expect(drive.files.get("locked-1")?.trashed).toBe(false);
    drive.put({ id: "locked-2", name: "last2.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true, capabilities: { canUntrash: false } });
    const untrash = await fetch("https://www.googleapis.com/drive/v3/files/locked-2?supportsAllDrives=true", { method: "PATCH", body: JSON.stringify({ trashed: false }) });
    expect(untrash.status).toBe(403);
    expect(drive.files.get("locked-2")?.trashed).toBe(true);
  });

  it("enforce: drive.trash av en fil med canTrash false blokkeres i preflight med egen kode: ingen PATCH sendes, ingen ledger-rad, filen er urørt", async () => {
    drive.put({ ...LOCKED, parents: [...LOCKED.parents], capabilities: { canTrash: false } });
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-cap-trash";
    drive.requests.length = 0;
    expect(await r.run("drive", "trash", { file_id: "locked-1" }, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:capability_cannot_trash" });
    expect(drive.requests.filter((q) => q.startsWith("PATCH"))).toEqual([]);
    expect(drive.requests.some((q) => q.startsWith("GET /drive/v3/files/locked-1"))).toBe(true); // forhåndslesingen er gjort, og den ba om kapabilitetene
    expect(drive.requests.find((q) => q.startsWith("GET /drive/v3/files/locked-1"))).toContain("capabilities");
    expect(drive.files.get("locked-1")?.trashed).toBe(false);
    expect(await ledger(key)).toBeUndefined();
    expect(await lastClassC(w)).toMatchObject({ adapter: "drive.trash", preflight: { outcome: "blocked", reason: "preflight_invalid:capability_cannot_trash" } });
  });

  it("enforce: drive.untrash av en fil med canUntrash false blokkeres i preflight med egen kode (ikke trash sin); en fil som ikke ligger i papirkurven er fortsatt en no-op selv om canUntrash er false", async () => {
    drive.put({ id: "locked-2", name: "last2.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true, capabilities: { canUntrash: false } });
    drive.put({ id: "live-2", name: "levende.txt", mimeType: "text/plain", parents: ["folder-a"], capabilities: { canUntrash: false } });
    const r = rig("enforce");
    drive.requests.length = 0;
    expect(await r.run("drive", "untrash", { file_id: "locked-2" }, "auth2b-cap-untrash")).toEqual({ ok: false, reason: "class_c_preflight_invalid:capability_cannot_untrash" });
    expect(drive.requests.filter((q) => q.startsWith("PATCH"))).toEqual([]);
    expect(drive.files.get("locked-2")?.trashed).toBe(true);
    const w = await mark();
    expect(await r.run("drive", "untrash", { file_id: "live-2" }, "auth2b-cap-untrash-noop")).toMatchObject({ ok: true });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", preflight: { warnings: ["not_trashed"] }, rollback: { kind: "none" } });
  });

  it("observe endrer aldri utfallet: kallet går til leverandøren (som svarer 403) og feiler som uten pipeline; beviset sier would_block med kapabilitetskoden. off gir ingen class_c-blokk og samme feil", async () => {
    drive.put({ ...LOCKED, parents: [...LOCKED.parents], capabilities: { canTrash: false } });
    const w = await mark();
    drive.requests.length = 0;
    const observed = await rig("observe").run("drive", "trash", { file_id: "locked-1" });
    expect(observed.ok).toBe(false);
    expect(drive.requests.filter((q) => q.startsWith("PATCH")).length).toBe(1); // observe stopper aldri: leverandøren fikk kallet
    expect(drive.files.get("locked-1")?.trashed).toBe(false);
    expect(((await lastClassC(w))["would_block"] as string[])).toContain("preflight:preflight_invalid:capability_cannot_trash");
    const w2 = await mark();
    drive.requests.length = 0;
    const off = await rig("off").run("drive", "trash", { file_id: "locked-1" });
    expect(off.ok).toBe(false);
    expect(JSON.stringify(off)).not.toContain("capability_cannot_trash");
    expect(drive.requests.filter((q) => q.startsWith("PATCH")).length).toBe(1);
    expect((await auditSince(w2)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });

  it("enforce: en fil der leverandøren ikke sier noe om kapabilitetene (eller sier true) går som før, og explicitlyTrashed og kapabilitetene vises kun i beviset: trash gir explicitly_trashed false før og true etter, state har ingen nye nøkler", async () => {
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("drive", "trash", { file_id: "file-1" }, "auth2b-cap-ok")).toMatchObject({ ok: true });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ verdict: "verified", violations: [], preflight: { outcome: "passed", warnings: [] }, before: { context: { explicitly_trashed: false } }, after: { context: { explicitly_trashed: true } } });
    expect(Object.keys(block["before"].state).sort()).toEqual(["name", "parents", "trashed"]);
    expect(JSON.stringify(block)).not.toContain("canTrash"); // selve kapabilitetene lagres ikke i beviset, kun beslutningen
  });

  it("enforce: untrash av en fil som ligger i papirkurven bare via en forelder (explicitlyTrashed false) viser det i beviset, og verdiktet er uendret (her gjenoppretter fakeen filen, så verified)", async () => {
    drive.put({ id: "child-1", name: "barn.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true, explicitlyTrashed: false });
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("drive", "untrash", { file_id: "child-1" }, "auth2b-cap-parent")).toMatchObject({ ok: true });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", before: { state: { trashed: true }, context: { explicitly_trashed: false } }, after: { state: { trashed: false } } });
  });
});

describe("github.comment_on_issue + github.get_issue_comment (AUTH2b) mot den ekte GithubTransport", () => {
  const BODY = "Syntetisk kommentar som aldri skal i bevis";
  const C = { repo: "owner/repo", issue_number: "7", body: BODY };

  it("enforce: POST, deretter nøyaktig ÉN lesing av kommentaren; verifisert (finnes på riktig issue), avtrykket av teksten stemmer, teksten står aldri i bevis; rollback er manuell", async () => {
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-gh-comment-1";
    const res = await r.run("github", "comment_on_issue", C, key);
    expect(res).toMatchObject({ ok: true, external_id: "9001" });
    expect(github.requests).toEqual(["POST /issues/7/comments", "GET /issues/comments/9001"]);
    expect(github.comments.get(9001)).toMatchObject({ issue: 7, body: BODY });
    expect(await ledger(key)).toMatchObject({ status: "succeeded", postcondition_reason: null });
    const block = await lastClassC(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "github.comment_on_issue", verdict: "verified", violations: [], unobservable: ["body"],
      coverage: { complete: false, unobservable: ["body"] },
      preflight: { outcome: "passed", reads: [] },
      before: { state: { comment: null } },
      after: { state: { comment: { exists: true, id: "9001", issue_number: "7" } }, context: { html_url: "https://github.com/owner/repo/issues/7#issuecomment-9001", body_fingerprint: fpOf(BODY), body_matches_request: true } },
      rollback: { kind: "manual", complete: true, steps: [] }
    });
    expect(JSON.stringify(block)).not.toContain(BODY);
    expect(JSON.stringify(block)).not.toContain("Syntetisk kommentar");
    expect(await stored(key)).not.toContain("Syntetisk kommentar");
    expect(JSON.stringify(block["rollback"])).toContain("9001");
  });

  it("transporten returnerer aldri kommentarteksten (kun id, issue, lenke og avtrykk), og avtrykket er det samme som pipelinens `textFingerprint` (uavhengig regnet)", async () => {
    const created = await new GithubTransport().invoke("comment_on_issue", C, SECRET);
    const read = await new GithubTransport().invoke("get_issue_comment", { repo: "owner/repo", comment_id: created.external_id ?? "" }, SECRET);
    expect(read).toEqual({
      external_id: "9001",
      data: { id: "9001", issue_number: "7", html_url: "https://github.com/owner/repo/issues/7#issuecomment-9001", body_fingerprint: fpOf(BODY) }
    });
    expect(JSON.stringify(read)).not.toContain("Syntetisk");
    expect(classCTextFingerprint(BODY)).toEqual(fpOf(BODY));
    // flerlinjet tekst med ikke-ASCII-tegn: samme avtrykk begge veier (lengde i UTF-16-enheter, som pipelinen)
    const odd = "linje én\nlinje to – æøå 🙂";
    expect(classCTextFingerprint(odd)).toEqual(fpOf(odd));
  });

  it("F6 (B-F6 + A-I3, M07/RI02): transporten avviser en kommentar-id som ikke er et positivt heltall FØR noen forespørsel (`..`, `/`, `%2f`, `1?x=1`, `1#f`, blank), og en gyldig id går mot nøyaktig én sti", async () => {
    const transport = new GithubTransport();
    for (const comment_id of ["", "..", ".", "/", "../9001", "9001/..", "%2f", "%2F", "%2e%2e", "1%2f2", "9001?x=1", "9001#f", " 9001", "9001 ", "abc", "-1", "1.5", "1".repeat(21)]) {
      await expect(transport.invoke("get_issue_comment", { repo: "owner/repo", comment_id }, SECRET), JSON.stringify(comment_id)).rejects.toThrow(/^github_(invalid|missing)_parameter:comment_id$/);
    }
    expect(github.requests, "ingen forespørsel for en avvist id").toEqual([]);
    const created = await transport.invoke("comment_on_issue", C, SECRET);
    expect(created.external_id).toBe("9001");
    expect(await transport.invoke("get_issue_comment", { repo: "owner/repo", comment_id: "9001" }, SECRET)).toMatchObject({ external_id: "9001" });
    expect(github.requests).toEqual(["POST /issues/7/comments", "GET /issues/comments/9001"]);
  });

  it("GitHub normaliserer teksten (CRLF til LF, trimmer): verdiktet er fortsatt verified, men body_matches_request=false (BEVIS, ikke en forventning som kan blokkere en vellykket kommentar)", async () => {
    github.normalizeBody = true;
    const r = rig("enforce");
    const w = await mark();
    const body = "første linje\r\nandre linje\r\n";
    expect(await r.run("github", "comment_on_issue", { ...C, body })).toMatchObject({ ok: true });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", after: { context: { body_matches_request: false, body_fingerprint: fpOf("første linje\nandre linje") } } });
  });

  it("leverandøren svarer 201 men lagrer ikke kommentaren: ikke funnet rett etter skriving er unverified (target_missing), ALDRI mismatch; ledger unverified og replay gir samme avslag uten ny POST", async () => {
    github.ignoreComment = true;
    const r = rig("enforce");
    const key = "auth2b-gh-comment-ignored";
    expect(await r.run("github", "comment_on_issue", C, key)).toEqual({ ok: false, reason: "postcondition_unverified:target_missing" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_unverified:target_missing" });
    expect(github.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1);
    expect(await r.run("github", "comment_on_issue", C, key)).toEqual({ ok: false, reason: "postcondition_unverified:target_missing" });
    expect(github.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1); // en kommentar er ikke idempotent hos GitHub: replay-vernet er ledgeren
  });

  it("forsinket replikering (første lesing gir 404, retry lykkes) gir verified; en permanent 403 på lesingen gir unverified readback_failed", async () => {
    github.failOnce.set("GET /issues/comments/9001", 404);
    const r = rig("enforce");
    expect(await r.run("github", "comment_on_issue", C)).toMatchObject({ ok: true });
    expect(github.requests.filter((q) => q.startsWith("GET /issues/comments/"))).toHaveLength(2);
    github.failures.set("GET /issues/comments/", 403);
    expect(await r.run("github", "comment_on_issue", C)).toEqual({ ok: false, reason: "postcondition_unverified:readback_failed" });
  });

  it("kommentaren havner på et ANNET issue enn bedt om: mismatch på comment.issue_number (ledger unverified)", async () => {
    github.issues.add(8);
    github.commentOnIssue = 8;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-gh-comment-wrong-issue";
    expect(await r.run("github", "comment_on_issue", C, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified" });
    expect(((await lastClassC(w))["violations"] as Array<{ path: string }>).map((v) => v.path)).toEqual(["comment.issue_number"]);
  });

  it("ukjent issue (404 fra selve POST-en): mutasjonen feiler (ledger failed), ingen lesing gjøres, og ingen kommentar finnes", async () => {
    const r = rig("enforce");
    const key = "auth2b-gh-comment-404";
    const res = await r.run("github", "comment_on_issue", { ...C, issue_number: "99" }, key);
    expect(res.ok).toBe(false);
    expect(github.requests).toEqual(["POST /issues/99/comments"]);
    expect((await ledger(key))?.status).toBe("failed");
    expect(github.comments.size).toBe(0);
  });

  it("replay med samme idempotensnøkkel gir deduplicated uten ny POST (en kommentar er ikke idempotent hos leverandøren)", async () => {
    const r = rig("enforce");
    const key = "auth2b-gh-comment-replay";
    expect(await r.run("github", "comment_on_issue", C, key)).toMatchObject({ ok: true });
    expect(await r.run("github", "comment_on_issue", C, key)).toMatchObject({ ok: true, deduplicated: true });
    expect(github.comments.size).toBe(1);
    expect(github.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1);
  });

  it("ugyldig repo og ugyldig issue-nummer blokkerer før noe sendes (ingen standard-repo for en skrivende handling); tom tekst likeså", async () => {
    const r = rig("enforce");
    expect(await r.run("github", "comment_on_issue", { ...C, repo: "ikke-en-slug" })).toEqual({ ok: false, reason: "class_c_target_invalid:repo_invalid" });
    expect(await r.run("github", "comment_on_issue", { ...C, issue_number: "7/../8" })).toEqual({ ok: false, reason: "class_c_target_invalid:issue_number_invalid" });
    expect(await r.run("github", "comment_on_issue", { ...C, body: "  " })).toEqual({ ok: false, reason: "class_c_target_invalid:body_missing" });
    expect(github.requests).toEqual([]);
  });

  it("observe endrer aldri utfallet (mismatch: ok, men verdikt og would_block i audit); off gir ingen class_c-blokk", async () => {
    github.issues.add(8);
    github.commentOnIssue = 8;
    const w = await mark();
    expect(await rig("observe").run("github", "comment_on_issue", C)).toMatchObject({ ok: true });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ mode: "observe", verdict: "mismatch" });
    expect((block["would_block"] as string[]).length).toBeGreaterThan(0);
    const w2 = await mark();
    expect(await rig("off").run("github", "comment_on_issue", C)).toMatchObject({ ok: true });
    expect((await auditSince(w2)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });

  it("ingen hemmeligheter (credential) i noe bevis", async () => {
    const w = await mark();
    const key = "auth2b-gh-comment-secrets";
    await rig("enforce").run("github", "comment_on_issue", C, key);
    expect(JSON.stringify(await auditSince(w)) + (await stored(key))).not.toContain(SECRET);
  });

  it("F-4: en `html_url` som ikke er kallets egen GitHub-adresse (her en fiendtlig verdi fra leverandøren) står verken i `context.html_url` eller i rollback-notatet; id og issue-nummer står der uansett og planen er komplett", async () => {
    github.htmlUrlOverride = "https://evil.example/x";
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("github", "comment_on_issue", C, "auth2b-gh-comment-evil-url")).toMatchObject({ ok: true, external_id: "9001" });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ verdict: "verified", after: { context: { html_url: null } }, rollback: { kind: "manual", complete: true } });
    expect(JSON.stringify(block)).not.toContain("evil.example");
    expect(block["rollback"].note).toContain("kommentar 9001");
    expect(block["rollback"].note).toContain("issue/PR 7");
  });

  it("F-4: leverandørens egen adresse (`https://github.com/<eier>/<repo>/issues/<nummer>#issuecomment-<id>` for kallets repo, nummer og id) tas med i beviset og i rollback-notatet, og notatet er komplett (under 200 tegn)", async () => {
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("github", "comment_on_issue", C, "auth2b-gh-comment-own-url")).toMatchObject({ ok: true });
    const block = await lastClassC(w);
    const own = "https://github.com/owner/repo/issues/7#issuecomment-9001";
    expect(block).toMatchObject({ after: { context: { html_url: own } }, rollback: { complete: true } });
    expect(block["rollback"].note).toContain(own);
    expect(block["rollback"].note.length).toBeLessThanOrEqual(200);
  });

  it("F-4 (PR, samme mønster fra AUTH2a): `create_pr` tar med `html_url` kun når den er PR-ens egen GitHub-adresse (`https://github.com/<eier>/<repo>/pull/<nummer>` for kallets repo og det returnerte nummeret)", async () => {
    const C_PR = { repo: "owner/repo", branch: "feature/x", base: "main", title: "Endring" };
    const w = await mark();
    expect(await rig("enforce").run("github", "create_pr", C_PR, "auth2b-gh-pr-own-url")).toMatchObject({ ok: true, external_id: "1" });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", after: { context: { html_url: "https://github.com/owner/repo/pull/1" } } });
    github.htmlUrlOverride = "https://evil.example/pull/2";
    github.prs.length = 0;
    const w2 = await mark();
    expect(await rig("enforce").run("github", "create_pr", C_PR, "auth2b-gh-pr-evil-url")).toMatchObject({ ok: true });
    const evil = await lastClassC(w2);
    expect(evil).toMatchObject({ after: { context: { html_url: null } } });
    expect(JSON.stringify(evil)).not.toContain("evil.example");
  });
});

describe("vercel.upsert_env (AUTH2b) mot den ekte VercelTransport", () => {
  const VALUE = "verdi-som-aldri-skal-i-bevis";
  const U = { project: "prj_synthetic", key: "NEW_KEY", value: VALUE };
  // Fiksrunde 3 (M1): listen leses fra `GET /v10/projects/{id}/env` (den dokumenterte `filterProjectEnvs`), og en hemmelighet sendes som `sensitive` (write-only), ikke `encrypted` (lesbar Config).
  const ENV_GET = "GET /v10/projects/prj_synthetic/env";
  const ENV_POST = "POST /v10/projects/prj_synthetic/env?upsert=true";

  it("enforce: liste før, upsert, liste etter; verifisert (nøkkelen finnes med alle mål, ingen annen nøkkel rørt), men verdien er `unobservable` (coverage.complete=false) og står aldri i bevis, selv om leverandøren returnerer verdier i listen", async () => {
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-vercel-1";
    expect(await r.run("vercel", "upsert_env", U, key)).toMatchObject({ ok: true });
    expect(vercel.requests).toEqual([ENV_GET, ENV_POST, ENV_GET]);
    expect(vercel.envs.find((e) => e.key === "NEW_KEY")).toMatchObject({ value: VALUE, type: "sensitive", target: ["production", "preview", "development"] });
    expect(vercel.upserts).toEqual([{ key: "NEW_KEY", value: VALUE, type: "sensitive", target: ["production", "preview", "development"] }]);
    expect(await ledger(key)).toMatchObject({ status: "succeeded", postcondition_reason: null });
    const block = await lastClassC(w);
    expect(block).toMatchObject({
      mode: "enforce", adapter: "vercel.upsert_env", verdict: "verified", violations: [], unobservable: ["value"], coverage: { complete: false, unobservable: ["value"] },
      preflight: { outcome: "passed", warnings: [], reads: [{ id: "env", ok: true }] },
      before: { state: { key: { present: false, targets: [], covers_requested: false, type_class: "none", updated_at: null }, others: { count: 2 } } },
      after: { state: { key: { present: true, targets: ["development", "preview", "production"], covers_requested: true, type_class: "write_only" }, others: { count: 2 } } },
      rollback: { kind: "manual", steps: [] }
    });
    expect(block["before"].state.others.digest).toEqual(block["after"].state.others.digest);
    const text = JSON.stringify(block) + (await stored(key));
    for (const secret of [VALUE, "annen-verdi", "OTHER_ONE", "OTHER_TWO", SECRET]) expect(text, secret).not.toContain(secret);
  });

  it("oppdatering av en eksisterende nøkkel med en delmengde av mål og `sensitive: false`: advarsel key_exists, verifisert, og de andre nøklene er urørt", async () => {
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("vercel", "upsert_env", { project: "prj_synthetic", key: "OTHER_ONE", value: VALUE, target: ["production", "preview"], sensitive: false })).toMatchObject({ ok: true });
    expect(vercel.envs.find((e) => e.key === "OTHER_ONE")).toMatchObject({ type: "plain", target: ["production", "preview"] });
    expect(await lastClassC(w)).toMatchObject({ verdict: "verified", preflight: { warnings: ["key_exists"] }, before: { state: { others: { count: 1 } } }, after: { state: { others: { count: 1 } } } });
  });

  it("leverandøren svarer ok men lagrer ingenting: nøkkelen finnes ikke etterpå, mismatch på key.present (ledger unverified); replay gir samme avslag uten ny POST", async () => {
    vercel.ignoreUpsert = true;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-vercel-ignored";
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_mismatch" });
    expect(((await lastClassC(w))["violations"] as Array<{ path: string }>).map((v) => v.path)).toEqual(expect.arrayContaining(["key.present"]));
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(vercel.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1);
  });

  it("bivirkning: leverandøren fjerner OGSÅ en annen nøkkel: mismatch på others.count og others.digest (en endring utenfor målet fanges)", async () => {
    vercel.dropOtherOnUpsert = "OTHER_TWO";
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("vercel", "upsert_env", U)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(((await lastClassC(w))["violations"] as Array<{ path: string }>).map((v) => v.path).sort()).toEqual(["others.count", "others.digest"]);
  });

  it("leverandøren lagrer kun ett av de ønskede målene: mismatch på key.covers_requested", async () => {
    vercel.keepFirstTargetOnly = true;
    const r = rig("enforce");
    const w = await mark();
    expect(await r.run("vercel", "upsert_env", U)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(((await lastClassC(w))["violations"] as Array<{ path: string }>).map((v) => v.path)).toEqual(["key.covers_requested"]);
  });

  it("F3 (B-F3): leverandøren lagrer `plain` selv om en beskyttet type ble bedt (en hemmelighet ville stått lesbar): mismatch på key.type_class, aldri verified; med `sensitive: false` er `plain` nettopp det som ble bedt", async () => {
    vercel.storeAsPlain = true;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-vercel-plain";
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_mismatch" });
    expect(await lastClassC(w)).toMatchObject({ verdict: "mismatch", violations: [{ path: "key.type_class", rule: "expected_equals", expected: "write_only", actual: "readable" }], after: { state: { key: { type_class: "readable" } } } });
    expect(vercel.envs.find((e) => e.key === "NEW_KEY")).toMatchObject({ type: "plain" });
    expect(await r.run("vercel", "upsert_env", { ...U, key: "NEW_PLAIN_KEY", sensitive: false })).toMatchObject({ ok: true });
  });

  it("M1: leverandøren lagrer `encrypted` (lesbar Config) selv om en hemmelighet ble bedt: mismatch (aldri «beskyttet»), også når leverandøren oppgir `visibility`; `sensitive: false` gir `encrypted`/`config` som verified", async () => {
    vercel.storeAsType = "encrypted";
    vercel.withVisibility = true;
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-vercel-encrypted";
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_mismatch" });
    expect(await lastClassC(w)).toMatchObject({
      verdict: "mismatch", violations: [{ path: "key.type_class", rule: "expected_equals", expected: "write_only", actual: "readable" }],
      after: { state: { key: { type_class: "readable" } }, context: { types: ["encrypted"], visibilities: ["config"] } }
    });
    const w2 = await mark();
    expect(await r.run("vercel", "upsert_env", { ...U, key: "NEW_CONFIG_KEY", sensitive: false })).toMatchObject({ ok: true });
    expect(await lastClassC(w2)).toMatchObject({ verdict: "verified", after: { state: { key: { type_class: "readable" } } } });
    expect(vercel.upserts.map((b) => b["type"])).toEqual(["sensitive", "plain"]); // typen som SENDES følger `sensitive`; det er leverandørens svar (`encrypted`) som feller verdiktet
  });

  it("M1: en `sensitive`-skriving som leverandøren lagrer som `sensitive`/`secret` med `visibility: secret` er verified (write-only), og listeformene array og `{envs, hiddenProductionEnvCount: 0}` gir samme verdikt", async () => {
    vercel.withVisibility = true;
    for (const shape of ["envs_pagination", "array", "envs_hidden"] as const) {
      vercel.listShape = shape;
      const w = await mark();
      expect(await rig("enforce").run("vercel", "upsert_env", { ...U, key: `KEY_${shape.toUpperCase()}` })).toMatchObject({ ok: true }); // verktøyets skjema krever store bokstaver i nøkkelen
      expect(await lastClassC(w), shape).toMatchObject({ verdict: "verified", after: { state: { key: { type_class: "write_only" } }, context: { types: ["sensitive"], visibilities: ["secret"] } } });
    }
  });

  it("M1 (L2): en delvis liste (pagination.next ulik null) blokkerer FØR noe skrives (ingen POST, ingen ledger-rad); observe lar skrivingen gå og noterer «ville blokkert»", async () => {
    vercel.paginationNext = 1_700_000_000_000;
    const r = rig("enforce");
    const key = "auth2b-vercel-partial";
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "class_c_preflight_invalid:env_list_partial" });
    expect(vercel.requests).toEqual([ENV_GET]);
    expect(await ledger(key)).toBeUndefined();
    const w = await mark();
    expect(await rig("observe").run("vercel", "upsert_env", U, "auth2b-vercel-partial-observe")).toMatchObject({ ok: true });
    expect((await lastClassC(w))["would_block"]).toEqual(expect.arrayContaining(["preflight:preflight_invalid:env_list_partial"]));
  });

  it("M1 (L1): `failed[]` i 201-svaret er en FEIL med kode og mål (ledger `failed`, ingen etterlesing), og verken meldingen, verdien eller leverandørens fritekst står i svaret, ledgeren eller auditen", async () => {
    vercel.failedOnUpsert = [{ error: { code: "ENV_CONFLICT", message: `kan ikke lagre ${VALUE}`, target: ["production"], value: VALUE } }];
    const r = rig("enforce");
    const w = await mark();
    const key = "auth2b-vercel-failed";
    const res = await r.run("vercel", "upsert_env", U, key);
    expect(res).toEqual({ ok: false, reason: "tool_failed:vercel_upsert_failed:ENV_CONFLICT:production" });
    expect(vercel.requests).toEqual([ENV_GET, ENV_POST]); // ingen etterlesing etter en feilet skriving
    expect(await ledger(key)).toMatchObject({ status: "failed" });
    const text = JSON.stringify(res) + JSON.stringify(await auditSince(w)) + (await stored(key));
    for (const forbidden of [VALUE, "kan ikke lagre"]) expect(text, forbidden).not.toContain(forbidden);
  });

  it("F3 (B-F3b + A-I1): upsert på en EKSISTERENDE nøkkel der leverandøren ikke flytter endringstidspunktet (en vellykket no-op) er ikke bevist: mismatch på key.updated_at; flyttes det, er det verified", async () => {
    vercel.keepUpdatedAt = true;
    const r = rig("enforce");
    const w = await mark();
    const existing = { project: "prj_synthetic", key: "OTHER_ONE", value: VALUE, target: ["production"] };
    expect(await r.run("vercel", "upsert_env", existing)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await lastClassC(w)).toMatchObject({ verdict: "mismatch", violations: [{ path: "key.updated_at", rule: "expected_changed" }] });
    vercel.keepUpdatedAt = false;
    const w2 = await mark();
    expect(await r.run("vercel", "upsert_env", existing)).toMatchObject({ ok: true });
    expect(await lastClassC(w2)).toMatchObject({ verdict: "verified", violations: [], preflight: { warnings: ["key_exists"] } });
  });

  it("ukjent prosjekt: listen gir 404 FØR noe skrives (ingen POST, ingen ledger-rad); mål utenfor settet avvises av verktøyets skjema uten noen forespørsel", async () => {
    const r = rig("enforce");
    const key = "auth2b-vercel-404";
    expect(await r.run("vercel", "upsert_env", { ...U, project: "prj_ukjent" }, key)).toEqual({ ok: false, reason: "class_c_target_not_found:env" });
    expect(vercel.requests).toEqual(["GET /v10/projects/prj_ukjent/env"]);
    expect(await ledger(key)).toBeUndefined();
    vercel.requests.length = 0;
    expect((await r.run("vercel", "upsert_env", { ...U, target: ["staging"] })).ok).toBe(false);
    expect(vercel.requests).toEqual([]);
  });

  it("forsinket liste etter skriving (første lesing 404) gir verified etter ett retry", async () => {
    vercel.failFirstReadAfterWrite = 404;
    const r = rig("enforce");
    expect(await r.run("vercel", "upsert_env", U)).toMatchObject({ ok: true });
    expect(vercel.requests.filter((q) => q === ENV_GET)).toHaveLength(3); // før, etter (404), etter (retry)
  });

  it("permanent nektet lesing etter skriving (403) gir unverified readback_failed (skrivingen er gjort: ledger unverified, replay gir samme avslag uten ny POST)", async () => {
    vercel.failReadsAfterWrite = 403;
    const r = rig("enforce");
    const key = "auth2b-vercel-denied-read";
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_unverified:readback_failed" });
    expect(await ledger(key)).toMatchObject({ status: "unverified", postcondition_reason: "postcondition_unverified:readback_failed" });
    expect(await r.run("vercel", "upsert_env", U, key)).toEqual({ ok: false, reason: "postcondition_unverified:readback_failed" });
    expect(vercel.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1);
  });

  it("replay med samme idempotensnøkkel gir deduplicated uten ny POST", async () => {
    const r = rig("enforce");
    const key = "auth2b-vercel-replay";
    expect(await r.run("vercel", "upsert_env", U, key)).toMatchObject({ ok: true });
    expect(await r.run("vercel", "upsert_env", U, key)).toMatchObject({ ok: true, deduplicated: true });
    expect(vercel.requests.filter((q) => q.startsWith("POST"))).toHaveLength(1);
  });

  it("observe endrer aldri utfallet (mismatch: ok, men verdikt og would_block); off gir ingen class_c-blokk", async () => {
    vercel.ignoreUpsert = true;
    const w = await mark();
    expect(await rig("observe").run("vercel", "upsert_env", U)).toMatchObject({ ok: true });
    const block = await lastClassC(w);
    expect(block).toMatchObject({ mode: "observe", verdict: "mismatch" });
    expect((block["would_block"] as string[]).length).toBeGreaterThan(0);
    const w2 = await mark();
    expect(await rig("off").run("vercel", "upsert_env", U)).toMatchObject({ ok: true });
    expect((await auditSince(w2)).every((a) => a.payload["class_c"] === undefined)).toBe(true);
  });
});

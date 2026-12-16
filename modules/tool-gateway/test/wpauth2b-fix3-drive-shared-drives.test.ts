import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { GoogleDriveTransport, resetGoogleAccessTokenCache } from "@jarvis/tool-gateway";

/**
 * WP-AUTH2b fiksrunde 3 (M2): Drive-kall skal sende `supportsAllDrives=true`, ellers gir filer i DELTE STASJONER 404 (Googles guide for delte stasjoner krever parameteren for apper; i referansen er det kun
 * `supportsTeamDrives` som er utfaset, `supportsAllDrives` er dokumentert på `files.get/create/update/delete/copy/list` og `permissions.*`; lest 2026-12-16). `files.export` (kun `mimeType`) og `files.emptyTrash`
 * (kun `driveId`) har IKKE parameteren og får den ikke.
 *
 * Fiksrunde 4 (M-1): `includeItemsFromAllDrives=true` sendes på `files.list` KUN når kallet har `folder_id` (listingen er da avgrenset av `q` til barna av én mappe, som i en mappe i en delt stasjon). Rot-listingen (ingen
 * `folder_id`; den kunnskapskilden `whole_drive` bruker) sender `supportsAllDrives=true` men IKKE `includeItemsFromAllDrives`, slik at befolkningen forblir Min disk og det som er delt med brukeren: Googles guide sier at
 * elementer fra delte stasjoner ellers ikke returneres, og med `true` og standard `corpora=user` blir listen utvidet til delte stasjoner brukeren har åpnet (lest 2026-12-16). En kunnskapskilde som tombstoner det som
 * er fraværende i en full listing skal ikke få en uprøvd, muligens ustabil befolkning uten et eiervalg; rot-listing av delte stasjoner er `DEFERRED` (krever eksplisitt scope og `corpora=drive` med `driveId`).
 *
 * Her: (1) en TABELL over ALLE handlinger i `GoogleDriveTransport` (metode, sti og forventet parameter, for HVERT kall en handling gjør, også forhåndslesingen i `assertNotStale` og `move`), (2) en dekningskontroll
 * som feller tabellen når en NY handling legges til transporten uten en rad, (3) en kildevakt som feller en NY Drive-URL i kildekoden som verken går gjennom hjelperen `allDrives(` eller står på den eksplisitte unntakslisten
 * (med begrunnelse), og (4) de to «404 = allerede borte»-stiene som er beholdt (en retry etter en vellykket sletting), mens preflight stopper et manglende mål FØR sletting (se `wpauth2b-class-c-adapters.test.ts`).
 */
const DOC = "application/vnd.google-apps.document";

interface Seen { method: string; url: URL; body: string | null }
let seen: Seen[];
let respond: (call: Seen) => Response;
const originalFetch = global.fetch;

const FILE_JSON = { id: "f1", name: "n", mimeType: "text/plain", trashed: false, parents: ["p1"], headRevisionId: "r1", modifiedTime: null, type: "user", role: "reader", permissions: [], files: [] };
const okJson = (): Response => new Response(JSON.stringify(FILE_JSON), { status: 200, headers: { "content-type": "application/json" } });

beforeEach(() => {
  seen = [];
  respond = (call) => (call.method === "DELETE" ? new Response(null, { status: 204 }) : okJson());
  resetGoogleAccessTokenCache();
  process.env["JARVIS_GOOGLE_CLIENT_ID"] = "client-id-test";
  process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "client-secret-test";
  global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host === "oauth2.googleapis.com") return new Response(JSON.stringify({ access_token: "fake-access-token", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
    const call: Seen = { method: (init?.method ?? "GET").toUpperCase(), url, body: typeof init?.body === "string" ? init.body : null };
    seen.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
});
afterEach(() => { global.fetch = originalFetch; });

interface Row { name: string; action: string; params: Record<string, JsonValue>; calls: Array<{ call: string; query?: Record<string, string>; allDrives: boolean; includeItems?: true }> }

/** ÉN rad per handling og variant. `allDrives: false` er KUN `files.export` (dokumentert uten parameteren). `includeItems: true` (`includeItemsFromAllDrives=true`) er KUN mappe-listingen; alle andre kall skal IKKE ha parameteren. */
const TABLE: Row[] = [
  { name: "list_files (rot)", action: "list_files", params: {}, calls: [{ call: "GET /drive/v3/files", query: { q: "trashed=false", spaces: "drive" }, allDrives: true }] },
  { name: "list_files (mappe + side)", action: "list_files", params: { folder_id: "fold1", page_token: "pt1" }, calls: [{ call: "GET /drive/v3/files", query: { q: "'fold1' in parents and trashed=false", pageToken: "pt1" }, allDrives: true, includeItems: true }] },
  { name: "get_metadata", action: "get_metadata", params: { file_id: "f1" }, calls: [{ call: "GET /drive/v3/files/f1", allDrives: true }] },
  { name: "read_document (rå tekst, alt=media)", action: "read_document", params: { document_id: "t1", mime_type: "text/plain" }, calls: [{ call: "GET /drive/v3/files/t1", query: { alt: "media" }, allDrives: true }] },
  { name: "read_document (Google-dokument, files.export: ingen parameter)", action: "read_document", params: { document_id: "d1", mime_type: DOC }, calls: [{ call: "GET /drive/v3/files/d1/export", query: { mimeType: "text/plain" }, allDrives: false }] },
  { name: "read_permissions", action: "read_permissions", params: { file_id: "f1" }, calls: [{ call: "GET /drive/v3/files/f1/permissions", allDrives: true }] },
  { name: "create_folder", action: "create_folder", params: { name: "Mappe" }, calls: [{ call: "POST /drive/v3/files", allDrives: true }] },
  { name: "create_file (opplasting)", action: "create_file", params: { name: "a.txt", content: "x", parent_folder_id: "p1" }, calls: [{ call: "POST /upload/drive/v3/files", query: { uploadType: "multipart" }, allDrives: true }] },
  { name: "update_content (opplasting)", action: "update_content", params: { file_id: "f1", content: "y" }, calls: [{ call: "PATCH /upload/drive/v3/files/f1", query: { uploadType: "media" }, allDrives: true }] },
  { name: "update_content med forhåndskontroll av revisjon", action: "update_content", params: { file_id: "f1", content: "y", expected_head_revision_id: "r1" }, calls: [{ call: "GET /drive/v3/files/f1", allDrives: true }, { call: "PATCH /upload/drive/v3/files/f1", query: { uploadType: "media" }, allDrives: true }] },
  { name: "rename", action: "rename", params: { file_id: "f1", new_name: "b.txt" }, calls: [{ call: "PATCH /drive/v3/files/f1", allDrives: true }] },
  { name: "rename med forhåndskontroll av revisjon", action: "rename", params: { file_id: "f1", new_name: "b.txt", expected_head_revision_id: "r1" }, calls: [{ call: "GET /drive/v3/files/f1", allDrives: true }, { call: "PATCH /drive/v3/files/f1", allDrives: true }] },
  { name: "move (leser foreldrene først)", action: "move", params: { file_id: "f1", new_parent_folder_id: "p2" }, calls: [{ call: "GET /drive/v3/files/f1", allDrives: true }, { call: "PATCH /drive/v3/files/f1", query: { addParents: "p2", removeParents: "p1" }, allDrives: true }] },
  { name: "trash", action: "trash", params: { file_id: "f1" }, calls: [{ call: "PATCH /drive/v3/files/f1", allDrives: true }] },
  { name: "trash med forhåndskontroll av revisjon", action: "trash", params: { file_id: "f1", expected_head_revision_id: "r1" }, calls: [{ call: "GET /drive/v3/files/f1", allDrives: true }, { call: "PATCH /drive/v3/files/f1", allDrives: true }] },
  { name: "untrash", action: "untrash", params: { file_id: "f1" }, calls: [{ call: "PATCH /drive/v3/files/f1", allDrives: true }] },
  { name: "delete_permanent", action: "delete_permanent", params: { file_id: "f1" }, calls: [{ call: "DELETE /drive/v3/files/f1", allDrives: true }] },
  { name: "create_permission", action: "create_permission", params: { file_id: "f1", role: "reader", type: "user", email_address: "someone@example.invalid" }, calls: [{ call: "POST /drive/v3/files/f1/permissions", allDrives: true }] },
  { name: "update_permission", action: "update_permission", params: { file_id: "f1", permission_id: "perm1", role: "writer" }, calls: [{ call: "PATCH /drive/v3/files/f1/permissions/perm1", allDrives: true }] },
  { name: "delete_permission", action: "delete_permission", params: { file_id: "f1", permission_id: "perm1" }, calls: [{ call: "DELETE /drive/v3/files/f1/permissions/perm1", allDrives: true }] }
];

describe("M2: hvert Drive-kall sender supportsAllDrives=true (unntatt files.export), og files.list for en MAPPE også includeItemsFromAllDrives=true (M-1: aldri for rot-listingen)", () => {
  it.each(TABLE)("$name", async (row) => {
    await new GoogleDriveTransport("owner@example.invalid").invoke(row.action, row.params, "refresh-token-test");
    expect(seen.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(row.calls.map((c) => c.call));
    row.calls.forEach((expected, index) => {
      const params = seen[index]!.url.searchParams;
      expect(params.getAll("supportsAllDrives"), `${expected.call}: supportsAllDrives (nøyaktig én gang)`).toEqual(expected.allDrives ? ["true"] : []);
      expect(params.getAll("includeItemsFromAllDrives"), `${expected.call}: includeItemsFromAllDrives (kun mappe-listingen)`).toEqual(expected.includeItems === true ? ["true"] : []);
      for (const [key, value] of Object.entries(expected.query ?? {})) expect(params.get(key), `${expected.call}: ${key}`).toBe(value);
    });
  });

  it("M-1: rot-listingen (whole_drive) sender supportsAllDrives=true men IKKE includeItemsFromAllDrives (befolkningen forblir Min disk og det som er delt med brukeren), og ingen corpora/driveId", async () => {
    await new GoogleDriveTransport("owner@example.invalid").invoke("list_files", {}, "refresh-token-test");
    expect(seen).toHaveLength(1);
    const params = seen[0]!.url.searchParams;
    expect(params.get("supportsAllDrives")).toBe("true");
    expect(params.has("includeItemsFromAllDrives")).toBe(false);
    expect(params.get("q")).toBe("trashed=false");
    expect(params.has("corpora")).toBe(false);
    expect(params.has("driveId")).toBe(false);
    expect(seen[0]!.url.toString()).not.toContain("includeItemsFromAllDrives");
  });

  it("M-1: mappe-listingen (en mappe i en delt stasjon, D-41) sender includeItemsFromAllDrives=true sammen med supportsAllDrives=true, avgrenset av q til barna av ÉN mappe; en side til beholder begge", async () => {
    const transport = new GoogleDriveTransport("owner@example.invalid");
    await transport.invoke("list_files", { folder_id: "fold1" }, "refresh-token-test");
    await transport.invoke("list_files", { folder_id: "fold1", page_token: "pt2" }, "refresh-token-test");
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
      expect(call.url.searchParams.get("supportsAllDrives")).toBe("true");
      expect(call.url.searchParams.get("q")).toBe("'fold1' in parents and trashed=false");
      expect(call.url.searchParams.has("corpora")).toBe(false);
    }
  });

  it("M-1: parameteren følger NØYAKTIG samme betingelse som mappe-avgrensningen i q: den sendes aldri uten at q er begrenset til barna av én mappe, uansett hva folder_id er (utelatt, tom streng, tom liste, 0, null og false er rot-listinger)", async () => {
    const transport = new GoogleDriveTransport("owner@example.invalid");
    const cases: Array<[string, Record<string, JsonValue>, boolean]> = [
      ["utelatt", {}, false], ["tom streng", { folder_id: "" }, false], ["tom liste (truthy, men gir en tom streng)", { folder_id: [] }, false], ["0", { folder_id: 0 }, false],
      ["null", { folder_id: null }, false], ["false", { folder_id: false }, false], ["fold1", { folder_id: "fold1" }, true], ["med mellomrom", { folder_id: "a b" }, true], ["tall", { folder_id: 7 }, true]
    ];
    for (const [label, parameters, folderScoped] of cases) {
      seen.length = 0;
      await transport.invoke("list_files", parameters, "refresh-token-test");
      const params = seen[0]!.url.searchParams;
      expect((params.get("q") ?? "").includes("' in parents"), `${label}: q er mappe-avgrenset`).toBe(folderScoped);
      expect(params.has("includeItemsFromAllDrives"), `${label}: includeItemsFromAllDrives (q=${params.get("q")})`).toBe(folderScoped);
      expect(params.get("supportsAllDrives"), `${label}: supportsAllDrives`).toBe("true");
    }
  });

  it("M-1: ingen annen handling enn mappe-listingen sender includeItemsFromAllDrives (tabellen har nøyaktig ÉN rad med parameteren)", () => {
    const withInclude = TABLE.filter((row) => row.calls.some((call) => call.includeItems === true));
    expect(withInclude.map((row) => row.name)).toEqual(["list_files (mappe + side)"]);
  });

  it("tabellen dekker NØYAKTIG handlingene i GoogleDriveTransport (en ny handling uten rad feller testen)", () => {
    const source = readFileSync(join(ROOT, "modules/tool-gateway/src/live-transports.ts"), "utf8");
    const start = source.indexOf("export class GoogleDriveTransport");
    expect(start).toBeGreaterThan(0);
    const classText = source.slice(start, source.indexOf("\n}\n", start));
    const actions = [...classText.matchAll(/case "([a-z_]+)":/g)].map((m) => m[1]!).sort();
    expect(actions.length).toBeGreaterThanOrEqual(15);
    expect([...new Set(TABLE.map((row) => row.action))].sort()).toEqual(actions);
  });
});

describe("«404 = allerede borte» er beholdt for permanent sletting og sletting av en tilgang (en retry etter en vellykket sletting)", () => {
  it("delete_permanent: 404 gir already_deleted=true, og kallet bar fortsatt supportsAllDrives (et 404 betyr da ikke lenger «filen ligger i en delt stasjon»)", async () => {
    respond = () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    const result = await new GoogleDriveTransport("owner@example.invalid").invoke("delete_permanent", { file_id: "f1" }, "refresh-token-test");
    expect(result.data).toEqual({ id: "f1", already_deleted: "true" });
    expect(seen.map((c) => `${c.method} ${c.url.pathname} ${c.url.searchParams.get("supportsAllDrives")}`)).toEqual(["DELETE /drive/v3/files/f1 true"]);
  });

  it("delete_permission: 404 gir already_deleted=true, og kallet bar fortsatt supportsAllDrives", async () => {
    respond = () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    const result = await new GoogleDriveTransport("owner@example.invalid").invoke("delete_permission", { file_id: "f1", permission_id: "perm1" }, "refresh-token-test");
    expect(result.data).toEqual({ id: "perm1", already_deleted: "true" });
    expect(seen.map((c) => `${c.method} ${c.url.pathname} ${c.url.searchParams.get("supportsAllDrives")}`)).toEqual(["DELETE /drive/v3/files/f1/permissions/perm1 true"]);
  });

  it("andre feil enn 404 er fortsatt feil (aldri en stille «allerede borte»)", async () => {
    respond = () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    await expect(new GoogleDriveTransport("owner@example.invalid").invoke("delete_permanent", { file_id: "f1" }, "refresh-token-test")).rejects.toThrow("drive_auth_error_403");
    await expect(new GoogleDriveTransport("owner@example.invalid").invoke("delete_permission", { file_id: "f1", permission_id: "perm1" }, "refresh-token-test")).rejects.toThrow("drive_auth_error_403");
  });
});

/** Kildevakten: ingen NY Drive-URL i produksjonskoden uten parameteren (eller en eksplisitt, begrunnet unntaksrad). */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DRIVE_URL = /\bdrive\/v3\//;
/** Unntak: (fil, tekst som må stå på linjen, begrunnelse). Ingenting annet enn disse får en Drive-URL uten `allDrives(` på samme linje. */
const EXCEPTIONS: Array<{ file: string; needle: string; why: string }> = [
  { file: "modules/tool-gateway/src/live-transports.ts", needle: "/export?mimeType=", why: "files.export dokumenterer kun mimeType (ingen supportsAllDrives)" },
  { file: "modules/core/scripts/lib/google-drive-reauth-lib.ts", needle: "files/root?fields=id", why: "rotprobe av brukerens egen disk i reauth-skriptet (ingen fil i en delt stasjon)" },
  { file: "apps/api/src/control-center/integration.ts", needle: 'needle: "www.googleapis.com/drive/v3/files"', why: "bevisnål for en kildesjekk, ikke et kall" }
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (["node_modules", "dist", "build", "coverage", "test", "tests", ".git", ".claude", ".next"].includes(entry.name)) continue;
      sourceFiles(join(dir, entry.name), out);
    } else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

describe("kildevakt: en ny Drive-URL i produksjonskoden må gå gjennom allDrives( eller stå på den eksplisitte unntakslisten", () => {
  const found: Array<{ file: string; line: number; text: string }> = [];
  for (const top of ["apps", "modules", "packages", "ops"]) {
    let files: string[] = [];
    try { files = sourceFiles(join(ROOT, top)); } catch { files = []; }
    for (const path of files) {
      const text = readFileSync(path, "utf8");
      if (!DRIVE_URL.test(text)) continue;
      text.split("\n").forEach((line, index) => {
        if (DRIVE_URL.test(line)) found.push({ file: relative(ROOT, path), line: index + 1, text: line });
      });
    }
  }

  it("vakten ser Drive-URL-ene i transporten (ellers er den blind)", () => {
    expect(found.filter((f) => f.file === "modules/tool-gateway/src/live-transports.ts").length).toBeGreaterThanOrEqual(15);
  });

  it("hver Drive-URL (utenom kommentarer) bruker allDrives( på samme linje eller står på unntakslisten", () => {
    const violations = found
      .filter((f) => !/^\s*(\/\/|\*|\/\*)/.test(f.text))
      .filter((f) => !f.text.includes("allDrives("))
      .filter((f) => !EXCEPTIONS.some((e) => e.file === f.file && f.text.includes(e.needle)))
      .map((f) => `${f.file}:${f.line}: ${f.text.trim().slice(0, 120)}`);
    expect(violations).toEqual([]);
  });

  it("unntakslisten er ikke stale: hver rad treffer nøyaktig en linje i kildekoden", () => {
    for (const e of EXCEPTIONS) {
      const hits = found.filter((f) => f.file === e.file && f.text.includes(e.needle));
      expect(hits.length, `${e.file}: ${e.needle} (${e.why})`).toBe(1);
    }
  });
});

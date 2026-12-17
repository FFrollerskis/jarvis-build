import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleDriveTransport, resetGoogleAccessTokenCache } from "@jarvis/tool-gateway";
import { FakeDrive, installFakeVendors } from "./support/class-c-fake-vendors.ts";

/**
 * WP-AUTH2b fiksrunde 3 (L7): `get_metadata` ber nå også om `explicitlyTrashed` og `capabilities(canTrash,canUntrash)` (Drive `files.get`; lest 2026-12-16: `canTrash` = «kan brukeren legge filen i papirkurven», `canUntrash` = «kan
 * brukeren gjenopprette den», `explicitlyTrashed` = «lagt i papirkurven selv, ikke bare via en forelder»). Transporten gir dem videre som boolean eller `null` (aldri en rå leverandørverdi). Klasse C-adapterne bruker dem
 * (se `wpauth2b-class-c-adapters.test.ts` og `apps/api/test/wpauth2b-class-c-adapters-unit.test.ts`); her er det kun transportens del: hva som bes om og hva som returneres.
 */
let drive: FakeDrive;
let restore: () => void;
beforeEach(() => {
  drive = new FakeDrive();
  resetGoogleAccessTokenCache();
  process.env["JARVIS_GOOGLE_CLIENT_ID"] = "client-id-test";
  process.env["JARVIS_GOOGLE_CLIENT_SECRET"] = "client-secret-test";
  restore = installFakeVendors({ drive });
});
afterEach(() => restore());

const transport = (): GoogleDriveTransport => new GoogleDriveTransport("owner@example.invalid");
const metadata = async (id: string): Promise<Record<string, unknown>> => (await transport().invoke("get_metadata", { file_id: id }, "refresh-token")).data as Record<string, unknown>;
/** `fields` har komma også INNE i parenteser (`capabilities(a,b)`): del kun på komma utenfor parenteser. */
const topLevel = (fields: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of fields) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) { parts.push(current); current = ""; } else current += ch;
  }
  return [...parts, current];
};

describe("L7: get_metadata ber om explicitlyTrashed og capabilities(canTrash,canUntrash)", () => {
  it("`fields` har de syv grunnfeltene (uendret) PLUSS explicitlyTrashed og capabilities(canTrash,canUntrash); supportsAllDrives=true er fortsatt med", async () => {
    await metadata("file-1");
    const request = drive.requests.find((r) => r.startsWith("GET /drive/v3/files/file-1"));
    expect(request).toBeDefined();
    const url = new URL(`https://www.googleapis.com${request!.slice("GET ".length)}`);
    expect(topLevel(url.searchParams.get("fields") ?? "")).toEqual(["id", "name", "mimeType", "trashed", "parents", "headRevisionId", "modifiedTime", "explicitlyTrashed", "capabilities(canTrash,canUntrash)"]);
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
  });

  it("svaret har nøyaktig de ni nøklene (ingen andre leverandørfelt slipper gjennom), og en vanlig fil gir explicitlyTrashed false og begge kapabiliteter true", async () => {
    const data = await metadata("file-1");
    expect(Object.keys(data).sort()).toEqual(["capabilities", "explicitlyTrashed", "headRevisionId", "id", "mimeType", "modifiedTime", "name", "parents", "trashed"]);
    expect(data).toMatchObject({ id: "file-1", trashed: false, explicitlyTrashed: false, capabilities: { canTrash: true, canUntrash: true } });
    expect(Object.keys(data["capabilities"] as object).sort()).toEqual(["canTrash", "canUntrash"]);
  });

  it("en fil som ligger i papirkurven bare via en forelder (trashed sann, explicitlyTrashed usann) og kapabiliteter satt til false gis videre uendret", async () => {
    drive.put({ id: "child-1", name: "barn.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true, explicitlyTrashed: false, capabilities: { canTrash: false, canUntrash: false } });
    expect(await metadata("child-1")).toMatchObject({ trashed: true, explicitlyTrashed: false, capabilities: { canTrash: false, canUntrash: false } });
    drive.put({ id: "own-1", name: "egen.txt", mimeType: "text/plain", parents: ["folder-a"], trashed: true, capabilities: { canTrash: true, canUntrash: false } });
    expect(await metadata("own-1")).toMatchObject({ trashed: true, explicitlyTrashed: true, capabilities: { canTrash: true, canUntrash: false } });
  });

  it("alt som ikke er en boolean (streng, tall, objekt) eller mangler blir null: transporten gir aldri en rå leverandørverdi videre", async () => {
    const answer = (body: Record<string, unknown>): void => {
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.host === "oauth2.googleapis.com") return new Response(JSON.stringify({ access_token: "fake-access-token", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ id: "f1", name: "n", mimeType: "text/plain", trashed: false, parents: [], ...body }), { status: 200, headers: { "content-type": "application/json" } });
      }));
    };
    const nulls = { explicitlyTrashed: null, capabilities: { canTrash: null, canUntrash: null } };
    answer({ explicitlyTrashed: "false", capabilities: { canTrash: "yes", canUntrash: 0 } });
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({ explicitlyTrashed: 1, capabilities: "alt" });
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({ explicitlyTrashed: { a: 1 }, capabilities: [true, false] });
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({ explicitlyTrashed: null, capabilities: null }); // JSON null er et eget tilfelle (typeof null er «object»): ukjent, aldri et unntak
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({});
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({ capabilities: {} });
    expect(await metadata("f1")).toMatchObject(nulls);
    answer({ explicitlyTrashed: true, capabilities: { canTrash: false, canUntrash: true, canEdit: true } });
    const mixed = await metadata("f1");
    expect(mixed).toMatchObject({ explicitlyTrashed: true, capabilities: { canTrash: false, canUntrash: true } });
    expect(Object.keys(mixed["capabilities"] as object).sort()).toEqual(["canTrash", "canUntrash"]); // et ukjent underfelt (canEdit) slipper ikke gjennom
  });

  it("andre handlinger som leser metadata internt (move: foreldrene; stale-sjekk) bruker fortsatt kun det de trenger, og skrivingene er uendret", async () => {
    drive.requests.length = 0;
    await transport().invoke("move", { file_id: "file-1", new_parent_folder_id: "folder-b" }, "refresh-token");
    expect(drive.files.get("file-1")?.parents).toEqual(["folder-b"]);
    expect(drive.requests.map((r) => r.split("?")[0])).toEqual(["GET /drive/v3/files/file-1", "PATCH /drive/v3/files/file-1"]);
  });
});

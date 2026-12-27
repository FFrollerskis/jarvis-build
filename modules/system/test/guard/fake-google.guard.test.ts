import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * Google-fakens kontrakt (SYS2a): formen er den modules/tool-gateway/src/live-transports.ts sender og leser (token-utveksling, Gmail messages.list/get,
 * Calendar events.list), og ALT annet er uhåndtert (404 + uventet utgående trafikk). Autorisasjonsheaderen er maskert av FakeWorld før leverandøren
 * ser den: uten `expectOAuth` kreves kun at den er til stede, med `expectOAuth` må den være et access token faken har utstedt. Verdiene her er komponert i testen og ligner ikke en ekte leverandør-nøkkel.
 */
let world: FakeWorld;
let vendors: WorldVendors;

const OAUTH = "oauth2.googleapis.com";
const GMAIL = "gmail.googleapis.com";
const API = "www.googleapis.com";

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  vendors.google.reset();
});

const call = (host: string, path: string, init: { method?: string; body?: string; auth?: boolean } = {}) =>
  fetch(`${world.url}${path}`, {
    method: init.method ?? "GET",
    headers: { "x-sys-original-host": host, ...(init.auth === false ? {} : { authorization: "Bearer composed-at-runtime" }), ...(init.body !== undefined ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    ...(init.body !== undefined ? { body: init.body } : {})
  });
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const refreshForm = (extra: Record<string, string> = {}) => form({ client_id: "cid-sys", client_secret: "csec-sys", grant_type: "refresh_token", refresh_token: "rt-sys", ...extra });

describe("Google-fake: token-utveksling", () => {
  it("utsteder access_token og expires_in for en refresh_token-utveksling (og teller dem)", async () => {
    const res = await call(OAUTH, "/token", { method: "POST", body: refreshForm() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    expect(body.access_token.length).toBeGreaterThan(16);
    expect(body.expires_in).toBe(3600);
    expect(vendors.google.accessTokensIssued).toBe(1);
    const second = (await (await call(OAUTH, "/token", { method: "POST", body: refreshForm() })).json()) as { access_token: string };
    expect(second.access_token).not.toBe(body.access_token);
  });

  it("avviser feil grant_type og manglende felt, og (med forventning) feil klient eller refresh token", async () => {
    expect((await call(OAUTH, "/token", { method: "POST", body: refreshForm({ grant_type: "authorization_code" }) })).status).toBe(400);
    expect((await call(OAUTH, "/token", { method: "POST", body: form({ grant_type: "refresh_token", client_id: "cid-sys" }) })).status).toBe(400);
    expect(vendors.google.accessTokensIssued).toBe(0);
    vendors.google.expectOAuth({ clientId: "cid-sys", clientSecret: "csec-sys", refreshToken: "rt-sys" });
    expect((await call(OAUTH, "/token", { method: "POST", body: refreshForm({ client_secret: "annet" }) })).status).toBe(401);
    const wrongToken = await call(OAUTH, "/token", { method: "POST", body: refreshForm({ refresh_token: "annet" }) });
    expect(wrongToken.status).toBe(400);
    expect(((await wrongToken.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await call(OAUTH, "/token", { method: "POST", body: refreshForm() })).status).toBe(200);
    expect(vendors.google.accessTokensIssued).toBe(1);
  });

  it("med forventning må lesingene bære et utstedt access token: refresh-tokenet, en annen verdi og et token fra før reset er 401, og skriving er fortsatt uventet utgående trafikk", async () => {
    vendors.google.expectOAuth({ clientId: "cid-sys", clientSecret: "csec-sys", refreshToken: "rt-sys" }).setMailbox({ id: "m1", from: "a@sys.invalid", subject: "S" });
    const before = world.unexpectedEgress().length;
    const read = (bearer: string) => fetch(`${world.url}/gmail/v1/users/me/messages?maxResults=1`, { headers: { "x-sys-original-host": GMAIL, authorization: `Bearer ${bearer}` } });
    // Ingen utveksling ennå: ingen verdi er gyldig.
    expect((await read("composed-at-runtime")).status).toBe(401);
    const { access_token: issued } = (await (await call(OAUTH, "/token", { method: "POST", body: refreshForm() })).json()) as { access_token: string };
    for (const wrong of ["rt-sys", "composed-at-runtime", `${issued}x`, issued.toUpperCase()]) expect((await read(wrong)).status, wrong).toBe(401);
    expect(world.requests("google").at(-1)?.headers["authorization"]).toBe("<rejected>");
    expect((await read(issued)).status).toBe(200);
    expect(world.requests("google").at(-1)?.headers["authorization"]).toBe("<masked>");
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/send", { method: "POST", body: "{}" })).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(before + 1);
    vendors.google.reset();
    vendors.google.setMailbox({ id: "m1", from: "a@sys.invalid", subject: "S" });
    expect((await read("composed-at-runtime")).status).toBe(200);
    vendors.google.expectOAuth({ clientId: "cid-sys", clientSecret: "csec-sys", refreshToken: "rt-sys" });
    expect((await read(issued)).status).toBe(401);
  });
});

describe("Google-fake: Gmail", () => {
  const messages = [
    { id: "m1", from: "a@sys.invalid", subject: "Første", labelIds: ["UNREAD"], bodyText: "kropp en" },
    { id: "m2", from: "b@sys.invalid", subject: "Andre", to: "eier@sys.invalid", date: "Mon, 5 Jan 2026 10:00:00 +0000" },
    { id: "m3", from: "c@sys.invalid", subject: "Tredje" }
  ];

  it("lister ID-er i rekkefølge med maxResults og nextPageToken, og krever autorisasjonsheader", async () => {
    vendors.google.setMailbox(...messages);
    expect((await call(GMAIL, "/gmail/v1/users/me/messages?maxResults=2&q=newer_than%3A2d", { auth: false })).status).toBe(401);
    const page1 = (await (await call(GMAIL, "/gmail/v1/users/me/messages?maxResults=2&q=newer_than%3A2d")).json()) as { messages: { id: string }[]; nextPageToken?: string };
    expect(page1.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(page1.nextPageToken).toBeDefined();
    const page2 = (await (await call(GMAIL, `/gmail/v1/users/me/messages?maxResults=2&q=newer_than%3A2d&pageToken=${encodeURIComponent(page1.nextPageToken as string)}`)).json()) as { messages: { id: string }[]; nextPageToken?: string };
    expect(page2.messages.map((m) => m.id)).toEqual(["m3"]);
    expect(page2.nextPageToken).toBeUndefined();
    expect((await call(GMAIL, "/gmail/v1/users/me/messages?maxResults=2&pageToken=ugyldig")).status).toBe(400);
  });

  it("metadata returnerer kun de forespurte headerne og ingen kropp; full returnerer kroppen som base64url", async () => {
    vendors.google.setMailbox(...messages);
    const meta = (await (await call(GMAIL, "/gmail/v1/users/me/messages/m2?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date")).json()) as {
      id: string; threadId: string; internalDate: string; payload: { headers: { name: string; value: string }[]; body?: unknown };
    };
    expect(meta.payload.headers.map((h) => h.name)).toEqual(["From", "Subject", "Date"]);
    expect(meta.payload.body).toBeUndefined();
    expect(Number(meta.internalDate)).toBeGreaterThan(0);
    const full = (await (await call(GMAIL, "/gmail/v1/users/me/messages/m1?format=full")).json()) as { labelIds: string[]; payload: { mimeType: string; body: { data: string } } };
    expect(full.labelIds).toEqual(["UNREAD"]);
    expect(full.payload.mimeType).toBe("text/plain");
    expect(Buffer.from(full.payload.body.data, "base64url").toString("utf8")).toBe("kropp en");
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/finnes-ikke?format=metadata")).status).toBe(404);
  });

  it("vedlegg (kun meldinger som har dem): full viser delene, nedlastingen gir base64url; ukjent vedlegg er 404, og uten autorisasjon gis ingenting", async () => {
    vendors.google.setMailbox({ id: "v1", from: "a@sys.invalid", subject: "Med vedlegg", bodyText: "kropp", attachments: [{ id: "att-1", filename: "notat.txt", mimeType: "text/plain", content: "vedlegg æøå" }] });
    const before = world.unexpectedEgress().length;
    const full = (await (await call(GMAIL, "/gmail/v1/users/me/messages/v1?format=full")).json()) as { payload: { mimeType: string; parts: { mimeType: string; filename?: string; body: { data?: string; attachmentId?: string; size: number } }[] } };
    expect(full.payload.mimeType).toBe("multipart/mixed");
    expect(full.payload.parts.map((p) => [p.filename ?? "", p.body.attachmentId ?? ""])).toEqual([["", ""], ["notat.txt", "att-1"]]);
    const file = (await (await call(GMAIL, "/gmail/v1/users/me/messages/v1/attachments/att-1")).json()) as { size: number; data: string };
    expect(Buffer.from(file.data, "base64url").toString("utf8")).toBe("vedlegg æøå");
    expect(file.size).toBe(Buffer.byteLength("vedlegg æøå", "utf8"));
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/v1/attachments/finnes-ikke")).status).toBe(404);
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/v1/attachments/att-1", { auth: false })).status).toBe(401);
    expect(world.unexpectedEgress().length).toBe(before);
  });

  it("skrivekall og vedlegg på meldinger uten vedlegg er ikke modellert: 404 og uventet utgående trafikk", async () => {
    vendors.google.setMailbox(...messages);
    const before = world.unexpectedEgress().length;
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/send", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call(GMAIL, "/gmail/v1/users/me/messages/m1/attachments/a1")).status).toBe(404);
    expect(world.unexpectedEgress().slice(before).map((e) => e.kind)).toEqual(["unhandled_world_request", "unhandled_world_request"]);
  });
});

describe("Google-fake: Calendar", () => {
  const events = [
    { id: "e1", summary: "Møte A", start: { dateTime: "2026-01-05T09:00:00+01:00" }, end: { dateTime: "2026-01-05T10:00:00+01:00" }, attendees: [{ email: "x@sys.invalid" }] },
    { id: "e2", summary: "Møte B", start: { dateTime: "2026-01-05T11:00:00+01:00" }, end: { dateTime: "2026-01-05T12:00:00+01:00" } }
  ];
  const path = "/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&timeMin=2026-01-05T00%3A00%3A00%2B01%3A00&timeMax=2026-01-06T00%3A00%3A00%2B01%3A00";

  it("lister hendelser med maxResults/nextPageToken, og krever autorisasjonsheader", async () => {
    vendors.google.setCalendar(...events);
    expect((await call(API, `${path}&maxResults=1`, { auth: false })).status).toBe(401);
    const page1 = (await (await call(API, `${path}&maxResults=1`)).json()) as { items: { id: string }[]; nextPageToken?: string };
    expect(page1.items.map((e) => e.id)).toEqual(["e1"]);
    const page2 = (await (await call(API, `${path}&maxResults=1&pageToken=${encodeURIComponent(page1.nextPageToken as string)}`)).json()) as { items: { id: string }[]; nextPageToken?: string };
    expect(page2.items.map((e) => e.id)).toEqual(["e2"]);
    expect(page2.nextPageToken).toBeUndefined();
  });

  it("skriving (Calendar insert/patch/delete, Drive opplasting/sletting), Drive-metadata og alt annet på www.googleapis.com er uhåndtert og teller som uventet utgående trafikk", async () => {
    const before = world.unexpectedEgress().length;
    expect((await call(API, "/calendar/v3/calendars/primary/events", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call(API, "/calendar/v3/calendars/primary/events/e1", { method: "DELETE" })).status).toBe(404);
    expect((await call(API, "/upload/drive/v3/files?uploadType=multipart", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call(API, "/drive/v3/files/f1", { method: "DELETE" })).status).toBe(404);
    expect((await call(API, "/drive/v3/files/f1/permissions")).status).toBe(404);
    expect((await call(API, "/drive/v3/files/f1?fields=id%2Cname&supportsAllDrives=true")).status).toBe(404);
    expect(world.unexpectedEgress().length - before).toBe(6);
  });

  it("autorisasjonsheaderen lagres aldri i klartekst i forespørselsloggen", async () => {
    vendors.google.setCalendar(...events);
    await call(API, `${path}&maxResults=5`);
    const logged = world.requests("google").at(-1);
    expect(logged?.headers["authorization"]).toBe("<masked>");
    expect(logged?.vendor).toBe("google");
  });
});

describe("Google-fake: Drive", () => {
  const files = [
    { id: "doc1", name: "Notat", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-01-05T09:00:00.000Z", parentId: "folder-a", content: "Innhold i dokumentet" },
    { id: "txt1", name: "notes.txt", mimeType: "text/plain", modifiedTime: "2026-01-06T09:00:00.000Z", parentId: "folder-a", content: "rå tekst" },
    { id: "txt2", name: "annet.txt", mimeType: "text/plain", modifiedTime: "2026-01-07T09:00:00.000Z", parentId: "folder-b", content: "annen mappe" }
  ];
  const list = (q: string, extra = ""): string => `/drive/v3/files?q=${encodeURIComponent(q)}${extra}`;
  const names = async (res: Response): Promise<string[]> => ((await res.json()) as { files: { id: string }[] }).files.map((f) => f.id);

  it("lister filene i en mappe (eller alle) med paginering, og krever autorisasjonsheader", async () => {
    vendors.google.setDrive(...files);
    expect((await call(API, list("trashed=false"), { auth: false })).status).toBe(401);
    expect(await names(await call(API, list("trashed=false")))).toEqual(["doc1", "txt1", "txt2"]);
    const page1 = (await (await call(API, list("'folder-a' in parents and trashed=false", "&pageSize=1"))).json()) as { files: unknown[]; nextPageToken?: string };
    expect(page1.files).toEqual([{ id: "doc1", name: "Notat", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-01-05T09:00:00.000Z", size: "20" }]);
    expect(await names(await call(API, list("'folder-a' in parents and trashed=false", `&pageSize=1&pageToken=${page1.nextPageToken as string}`)))).toEqual(["txt1"]);
    expect((await call(API, list("name contains 'x'"))).status).toBe(400);
  });

  it("export gjelder kun Google-egne dokumenter og alt=media kun andre filer; ukjent fil og uten autorisasjon avvises", async () => {
    vendors.google.setDrive(...files);
    const exported = await call(API, "/drive/v3/files/doc1/export?mimeType=text%2Fplain");
    expect([exported.status, await exported.text()]).toEqual([200, "Innhold i dokumentet"]);
    const media = await call(API, "/drive/v3/files/txt1?alt=media&supportsAllDrives=true");
    expect([media.status, await media.text()]).toEqual([200, "rå tekst"]);
    expect((await call(API, "/drive/v3/files/doc1?alt=media")).status).toBe(400);
    expect((await call(API, "/drive/v3/files/txt1/export?mimeType=text%2Fplain")).status).toBe(400);
    expect((await call(API, "/drive/v3/files/finnes-ikke?alt=media")).status).toBe(404);
    expect((await call(API, "/drive/v3/files/txt1?alt=media", { auth: false })).status).toBe(401);
  });

  it("metadata og navnebytte finnes kun for `editable`-filer; manus avviser uten å endre, og et holdt svar har alt endret filen", async () => {
    vendors.google.setDrive(...files, { id: "edit1", name: "gammelt", mimeType: "text/plain", modifiedTime: "2026-01-08T09:00:00.000Z", parentId: "folder-b", content: "x", editable: true });
    const meta = "/drive/v3/files/edit1?fields=id%2Cname&supportsAllDrives=true";
    const rename = (body: string, auth = true) => call(API, "/drive/v3/files/edit1?fields=id,name", { method: "PATCH", body, auth });
    const before = world.unexpectedEgress().length;
    expect((await call(API, "/drive/v3/files/txt1?fields=id")).status).toBe(404);
    expect((await call(API, "/drive/v3/files/txt1", { method: "PATCH", body: "{\"name\":\"nytt\"}" })).status).toBe(404);
    expect((await call(API, "/drive/v3/files/edit1", { method: "DELETE" })).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(before + 3);
    expect((await call(API, meta, { auth: false })).status).toBe(401);
    expect(vendors.google.driveCalls).toEqual([]);

    expect(await (await call(API, meta)).json()).toMatchObject({ id: "edit1", name: "gammelt", trashed: false, parents: ["folder-b"], capabilities: { canTrash: true, canUntrash: true } });
    vendors.google.scriptDrive("metadata", "ok", 500).scriptDrive("rename", 503);
    expect([(await call(API, meta)).status, (await call(API, meta)).status, (await call(API, meta)).status]).toEqual([200, 500, 200]);
    expect((await rename("{\"name\":\"avvist\"}")).status).toBe(503);
    expect((await rename("{}")).status).toBe(400);
    expect(vendors.google.driveFile("edit1")?.name).toBe("gammelt");

    vendors.google.holdNextRename(200);
    const started = Date.now();
    const held = await rename("{\"name\":\"nytt\"}");
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(await held.json()).toEqual({ id: "edit1", name: "nytt" });
    expect(vendors.google.driveFile("edit1")?.name).toBe("nytt");
    expect(vendors.google.driveCalls.filter((c) => c.op === "rename").map((c) => c.name)).toEqual(["avvist", "nytt"]);
    expect(() => vendors.google.holdNextRename(70_000)).toThrow("google_hold_out_of_range");
  });
});

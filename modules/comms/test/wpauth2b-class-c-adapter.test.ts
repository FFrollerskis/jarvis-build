import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, classCKeyedFingerprint, classCTextFingerprint, createClassCPipeline, type ClassCMode, type SecretProvider, type ToolResult } from "@jarvis/tool-gateway";
import { CommsStore, CommsTransport, GoogleContacts, OutboundFunnel, commsClassCAdapters, commsToolDefinitions, parseCommsConfig } from "../src/index.ts";
import { OWNER, TENANT_A, scriptedAdapter, startCommsDb, type CommsDb, testContentHasher } from "./support/harness.ts";

/**
 * WP-AUTH2b: klasse C-adapterne for kommunikasjon (`comms.contacts_create`, `comms.contacts_update`, `comms.edit_message`) gjennom den EKTE `ToolGateway`-kjeden mot embedded Postgres (RLS som app-rolle), den EKTE
 * `CommsTransport`/`OutboundFunnel`/`GoogleContacts` og de EKTE produksjonsdefinisjonene. Leverandørene er falske: en tilstandsfull People API (stubbet `fetch`) og en skriptet Slack-adapter. Alt er `NOT VERIFIED`
 * mot ekte Google/Slack. Personopplysninger (navn, e-post, telefon, organisasjon) og meldingstekst skal ALDRI stå i bevis: kun avtrykk, flagg og tellinger.
 */
let db: CommsDb;
let store: CommsStore;
let graph: ConversationGraphService;
let funnel: OutboundFunnel;
/** Slack `chat.update` svarer med tidsstempelet til den REDIGERTE meldingen (samme id som målet); `otherEditId` simulerer en leverandør som svarer med en annen id. `NOT VERIFIED` mot ekte Slack. */
let otherEditId = false;
let messageSeq = 0; // unike meldings-id-er (som Slack-tidsstempler): journalen slår opp målet på leverandørens id
const slack = scriptedAdapter("slack", (op) => (op === "send" ? { provider_message_id: `1700000000.${String((messageSeq += 1)).padStart(6, "0")}` } : op === "edit" && otherEditId ? { provider_message_id: `1799999999.${String((messageSeq += 1)).padStart(6, "0")}` } : {}));
const clock = () => new Date("2026-11-17T11:00:00Z");
const owner: IdentityContext = { person_id: OWNER, tenant_id: TENANT_A, memory_space_id: "business", session_id: "sess-auth2b-comms", device_id: "dev-auth2b", channel: "api", auth_strength: "signed" };
let counter = 0;
const key = (p: string): string => `${p}-${(counter += 1)}-${Math.random().toString(36).slice(2, 8)}`;

interface Call { url: string; method: string; body: Record<string, unknown> | null }
let calls: Call[] = [];
const people = new Map<string, Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
let seq = 0;
/** Leverandøren «sier ok» til en endring uten å utføre den (en leverandør som ikke oppfyller kallet). */
let ignorePatch = false;
const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Tilstandsfull People API (kun det transporten bruker): createContact, get, updateContact. */
function peopleApi(call: Call): Response {
  const url = new URL(call.url);
  if (call.method === "POST" && url.pathname === "/v1/people:createContact") {
    seq += 1;
    const id = `c9${seq}`;
    const body = (call.body ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const name = (body["names"]?.[0] ?? {}) as { givenName?: string; familyName?: string };
    const person = {
      resourceName: `people/${id}`, etag: `etag-${seq}-0`, metadata: { sources: [{ type: "CONTACT", id, etag: `src-${seq}` }] },
      names: name.givenName !== undefined || name.familyName !== undefined ? [{ ...name, displayName: [name.givenName, name.familyName].filter(Boolean).join(" ") }] : undefined,
      emailAddresses: body["emailAddresses"], phoneNumbers: body["phoneNumbers"], organizations: body["organizations"]
    };
    people.set(person.resourceName, person);
    return jsonRes(person);
  }
  const get = /^\/v1\/(people\/c\d+)$/.exec(url.pathname);
  if (get !== null && call.method === "GET") {
    const person = people.get(get[1]!);
    return person === undefined ? jsonRes({ error: { code: 404, status: "NOT_FOUND" } }, 404) : jsonRes(person);
  }
  const patch = /^\/v1\/(people\/c\d+):updateContact$/.exec(url.pathname);
  if (patch !== null && call.method === "PATCH") {
    const person = people.get(patch[1]!);
    if (person === undefined) return jsonRes({ error: { code: 404 } }, 404);
    if (!ignorePatch) {
      const body = (call.body ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const field of ["emailAddresses", "phoneNumbers", "organizations"]) if (body[field] !== undefined) person[field] = body[field];
      if (body["names"] !== undefined) {
        const n = body["names"][0] as { givenName?: string; familyName?: string };
        person["names"] = [{ ...n, displayName: [n.givenName, n.familyName].filter(Boolean).join(" ") }];
      }
      person["etag"] = `${String(person["etag"]).replace(/-\d+$/, "")}-${Number(/-(\d+)$/.exec(String(person["etag"]))?.[1] ?? 0) + 1}`;
    }
    return jsonRes(person);
  }
  return jsonRes({ error: { code: 404, message: `fake_people_unhandled ${call.method} ${url.pathname}` } }, 404);
}

let api: GoogleContacts;
beforeAll(async () => {
  db = await startCommsDb("auth2b");
  store = new CommsStore(db.app, clock);
  graph = new ConversationGraphService(db.app);
  funnel = new OutboundFunnel({ contentHasher: testContentHasher, store, graph, adapters: { slack }, config: parseCommsConfig({ JARVIS_COMMS_OUTBOUND: "on", JARVIS_COMMS_CHANNELS: "slack", JARVIS_COMMS_CONTACTS: "on" }), clock });
  api = new GoogleContacts(async () => "fake-access-token", { warmupDelayMs: 0 });
  // eierens allowlist (via selve verktøyet), én gang
  const gw = gateway("off");
  const r = await gw.execute({ identity: owner, tool_id: "comms", action: "authorize_account", parameters: { channel: "slack", account_ref: "T0AAAAAAAA", provider: "slack" }, idempotency_key: key("auth") });
  if (!r.ok) throw new Error(`authorize: ${r.reason}`);
}, 240_000);

afterAll(async () => { await db?.stop(); }, 120_000);

beforeEach(() => {
  calls = [];
  ignorePatch = false;
  otherEditId = false;
  slack.calls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call: Call = { url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null };
    calls.push(call);
    return peopleApi(call);
  });
});
afterEach(() => vi.unstubAllGlobals());

/** Samme oppsett som produksjon: de EKTE produksjonsdefinisjonene og de EKTE adapterne i modus `mode` (`off` = ingen pipeline, som med flagget AV). */
function gateway(mode: ClassCMode): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [TENANT_A] } });
  const secrets: SecretProvider = { name: "fake", get: async (ref) => (ref === BUSINESS_INTERNAL_CREDENTIAL_REF ? "internal-no-external-credential" : ref.startsWith("JARVIS_") ? "fake-token-for-test" : null) };
  const gw = new ToolGateway(db.app, policy, secrets, controls, undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT_A], internalRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]) },
    ...(mode === "off" ? {} : { classCPipeline: createClassCPipeline({ mode, adapters: commsClassCAdapters() }) })
  });
  for (const d of commsToolDefinitions({ transport: new CommsTransport({ funnel, store, contacts: { api, graph } }), store, rateLimitPerMinute: 1000, contacts: true })) gw.register({ ...d, rate_limit_per_minute: 1_000_000 });
  return gw;
}

const run = (gw: ToolGateway, action: string, parameters: Record<string, JsonValue>, idem = key(action)): Promise<ToolResult> => gw.execute({ identity: owner, tool_id: "comms", action, parameters, idempotency_key: idem });
const mark = async (): Promise<number> => Number((await db.admin.query("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_events")).rows[0].m);
type AuditRow = { type: string; payload: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
const block = async (w: number): Promise<Record<string, any>> => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const rows = (await db.admin.query("SELECT type, payload FROM audit_events WHERE audit_id > $1 AND tenant_id = $2 ORDER BY audit_id", [w, TENANT_A])).rows as AuditRow[];
  return (rows.filter((r) => r.payload["class_c"] !== undefined).at(-1)?.payload["class_c"] ?? {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const ledger = async (k: string): Promise<{ status: string } | undefined> => (await db.admin.query("SELECT status FROM tool_executions WHERE idempotency_key = $1", [k])).rows[0] as never;
/** Det USALTEDE avtrykket (SHA-256, første 12 hex) en angriper kan regne ut for en kandidat. */
const sha12 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

const EMAIL = "kontakt.auth2b@example.test";
const PHONE = "+12025550123"; // reservert fiktivt område (NANP 555-01xx): kan aldri tilhøre en ekte person
const NAME = "Testperson";
const ORG = "Syntetisk Firma AS";
const CREATE = { given_name: NAME, family_name: "Auth2b", emails: [EMAIL], phones: [PHONE], organization: ORG };

describe("comms.contacts_create og comms.contacts_update mot den ekte transporten (tilstandsfull falsk People API)", () => {
  it("enforce: kontakten opprettes, readback `contacts_get` bekrefter avtrykkene, personopplysningene står ALDRI i bevis, rollback = contacts_delete (registrert)", async () => {
    const gw = gateway("enforce");
    const w = await mark();
    const idem = key("ct-create");
    const res = await run(gw, "contacts_create", CREATE, idem);
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    const resource = (res as { external_id: string }).external_id;
    expect(people.has(resource)).toBe(true);
    expect(await ledger(idem)).toMatchObject({ status: "succeeded" });
    const b = await block(w);
    expect(b).toMatchObject({
      mode: "enforce", adapter: "comms.contacts_create", verdict: "verified", violations: [],
      before: { state: { contact: null } },
      after: { state: { contact: { exists: true, resource_name: resource } } },
      rollback: { kind: "compensating_action", registered: [true], steps: [{ tool_id: "comms", action: "contacts_delete", parameters: { resource_name: resource } }] }
    });
    const text = JSON.stringify(b);
    for (const pii of [EMAIL, PHONE, NAME, ORG]) expect(text, pii).not.toContain(pii);
    // B-F2: kun NØKLEDE avtrykk (samme prosess = samme nøkkel); ingen `sha256_12`/`length`, og ikke det usaltede SHA-256-avtrykket en angriper kan regne ut
    expect(text).not.toContain("sha256_12");
    expect(b["after"].state.contact).toMatchObject({
      emails: classCKeyedFingerprint.set("contact_emails", [EMAIL]), phones: classCKeyedFingerprint.set("contact_phones", [PHONE]),
      organization: classCKeyedFingerprint.value("contact_organization", ORG), name: classCKeyedFingerprint.value("contact_name", `${NAME} Auth2b`)
    });
    for (const pii of [EMAIL, PHONE, `${NAME} Auth2b`, ORG]) expect(text, pii).not.toContain(sha12(pii));
    // replay: ingen nye kall og ingen ny kontakt
    const before = calls.length;
    expect(await run(gw, "contacts_create", CREATE, idem)).toMatchObject({ ok: true, deduplicated: true });
    expect(calls.length).toBe(before);
  });

  it("enforce: update med riktig etag endrer KUN oppgitte felt og bekreftes; utdatert etag blokkerer FØR noe skrives (ingen PATCH, ingen ledger-rad); ukjent kontakt blokkerer", async () => {
    const gw = gateway("enforce");
    const created = await run(gw, "contacts_create", { given_name: NAME, emails: [EMAIL], phones: [PHONE] });
    const resource = (created as { external_id: string }).external_id;
    const etag = people.get(resource)!["etag"] as string;
    calls.length = 0;
    const staleKey = key("ct-upd-stale");
    expect(await run(gw, "contacts_update", { resource_name: resource, etag: "utdatert", organization: ORG }, staleKey)).toEqual({ ok: false, reason: "class_c_preflight_invalid:etag_conflict" });
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
    expect(await ledger(staleKey)).toBeUndefined();
    const w = await mark();
    const ok = await run(gw, "contacts_update", { resource_name: resource, etag, organization: ORG });
    expect(ok, JSON.stringify(ok)).toMatchObject({ ok: true });
    expect(people.get(resource)!["organizations"]).toEqual([{ name: ORG }]);
    const b = await block(w);
    expect(b).toMatchObject({ adapter: "comms.contacts_update", verdict: "verified", violations: [], rollback: { kind: "manual" } });
    for (const pii of [EMAIL, PHONE, NAME, ORG]) expect(JSON.stringify(b), pii).not.toContain(pii);
    const gone = await run(gw, "contacts_update", { resource_name: "people/c404404", etag: "x", organization: ORG });
    expect(gone.ok).toBe(false);
    expect((gone as { reason: string }).reason).toMatch(/^class_c_(preflight_invalid:contact_not_found|target_not_found:contact)/);
  });

  it("enforce: en leverandør som svarer ok uten å endre kontakten gir `mismatch` (ledger `unverified`); observe lar kallet lykkes og noterer would_block; AV gir ingen class_c-blokk", async () => {
    const gw = gateway("enforce");
    const created = await run(gw, "contacts_create", { given_name: NAME, emails: [EMAIL] });
    const resource = (created as { external_id: string }).external_id;
    ignorePatch = true;
    const idem = key("ct-upd-ignored");
    const res = await run(gw, "contacts_update", { resource_name: resource, etag: people.get(resource)!["etag"] as string, organization: ORG }, idem);
    expect(res).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(idem)).toMatchObject({ status: "unverified" });
    const w = await mark();
    expect((await run(gateway("observe"), "contacts_update", { resource_name: resource, etag: people.get(resource)!["etag"] as string, organization: ORG })).ok).toBe(true);
    expect(await block(w)).toMatchObject({ mode: "observe", verdict: "mismatch" });
    const w2 = await mark();
    expect((await run(gateway("off"), "contacts_update", { resource_name: resource, etag: people.get(resource)!["etag"] as string, organization: ORG })).ok).toBe(true);
    expect(Object.keys(await block(w2))).toEqual([]);
  });
});

/** Skanner ALLE tabeller (som admin, forbi RLS) etter en bokstavelig verdi: personopplysninger kan aldri ligge i revisjon, ledger eller policyjournal. */
async function tablesContaining(needle: string): Promise<string[]> {
  const tables = (await db.admin.query("SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")).rows as Array<{ schemaname: string; tablename: string }>;
  const hits: string[] = [];
  for (const t of tables) {
    try {
      const n = (await db.admin.query(`SELECT count(*)::int AS n FROM "${t.schemaname}"."${t.tablename}" x WHERE x::text LIKE $1`, [`%${needle}%`])).rows[0].n as number;
      if (n > 0) hits.push(`${t.tablename}(${n})`);
    } catch { /* tabellen kan ikke leses som tekst: hopp over */ }
  }
  return hits;
}
const PII_NEEDLES = [EMAIL, PHONE, NAME, ORG, "Annetnavn", "kontakt.auth2b", "Auth2b"];
const JOURNALS = ["audit_events", "tool_executions", "policy_decisions"];
/** Alle 12-hex-«ord» (de 12 første tegnene i et SHA-256-avtrykk) i teksten til alle rader i revisjon, ledger og policyjournal. */
async function twelveHexWordsInJournals(): Promise<Set<string>> {
  const words = new Set<string>();
  for (const table of JOURNALS) {
    for (const row of (await db.admin.query(`SELECT x::text AS t FROM "${table}" x`)).rows as Array<{ t: string }>) for (const m of row.t.matchAll(/(?<![0-9a-f])[0-9a-f]{12}(?![0-9a-f])/g)) words.add(m[0]);
  }
  return words;
}

describe("fiksrunde 1: comms.contacts_update (B-F1 navn, e-post, telefon) og ingen personopplysninger i journalene", () => {
  const stateOf = (resource: string): Record<string, any> => people.get(resource)!; // eslint-disable-line @typescript-eslint/no-explicit-any
  const created = async (gw: ToolGateway): Promise<string> => {
    const res = await run(gw, "contacts_create", CREATE);
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    return (res as { external_id: string }).external_id;
  };

  it("B-F1: leverandøren IGNORERER en navneendring (kun navn oppgitt): enforce gir IKKE ok/verified, ledger `unverified`, coverage.complete=false med navnet i `unobservable`", async () => {
    const gw = gateway("enforce");
    const resource = await created(gw);
    ignorePatch = true;
    const idem = key("ct-upd-name-ignored");
    const w = await mark();
    const res = await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, given_name: "Annetnavn" }, idem);
    expect(res).toEqual({ ok: false, reason: "postcondition_unverified:class_c_unobservable" });
    expect(await ledger(idem)).toMatchObject({ status: "unverified" });
    expect(stateOf(resource)["names"][0].givenName, "leverandøren endret ingenting").toBe(NAME);
    expect(await block(w)).toMatchObject({ adapter: "comms.contacts_update", mode: "enforce", verdict: "unverified", coverage: { complete: false, unobservable: ["contact.name"] }, violations: [{ path: "contact.name", rule: "unobservable" }] });
  }, 120_000);

  it("B-F1: leverandøren UTFØRER navneendringen: fortsatt ikke `verified` (visningsnavnet er Googles beregning, så endringen kan ikke bevises), men heller ikke `mismatch`; observe lar kallet lykkes; AV gir ingen class_c-blokk", async () => {
    const gw = gateway("enforce");
    const resource = await created(gw);
    const idem = key("ct-upd-name-done");
    const w = await mark();
    const res = await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, given_name: "Annetnavn" }, idem);
    expect(res).toEqual({ ok: false, reason: "postcondition_unverified:class_c_unobservable" });
    expect(await ledger(idem)).toMatchObject({ status: "unverified" });
    expect(stateOf(resource)["names"][0].givenName, "leverandøren utførte endringen").toBe("Annetnavn");
    expect(await block(w)).toMatchObject({ verdict: "unverified", coverage: { complete: false } });
    // observe: utfallet endres aldri (ok), men verdiktet står i revisjonen
    const w2 = await mark();
    expect((await run(gateway("observe"), "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, given_name: "Tredjenavn" })).ok).toBe(true);
    expect(await block(w2)).toMatchObject({ mode: "observe", verdict: "unverified", coverage: { complete: false } });
    const w3 = await mark();
    expect((await run(gateway("off"), "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, given_name: "Fjerdenavn" })).ok).toBe(true);
    expect(Object.keys(await block(w3))).toEqual([]);
  }, 120_000);

  it("e-post og telefon: utført endring er `verified` (avtrykk, lest tilbake via contacts_get), ignorert endring er `mismatch` (ledger `unverified`); et navn som ikke ble rørt er uendret og dekket", async () => {
    const gw = gateway("enforce");
    const resource = await created(gw);
    const NEW_EMAIL = "ny.adresse.auth2b@example.test";
    const NEW_PHONE = "+12025550124";
    const w = await mark();
    const done = await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, emails: [NEW_EMAIL] });
    expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
    expect(stateOf(resource)["emailAddresses"]).toEqual([{ value: NEW_EMAIL }]);
    expect(await block(w)).toMatchObject({ verdict: "verified", violations: [], coverage: { complete: true, checked: expect.arrayContaining(["contact.name", "contact.emails", "contact.phones", "contact.organization"]) } });
    const w2 = await mark();
    const phoned = await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, phones: [NEW_PHONE] });
    expect(phoned, JSON.stringify(phoned)).toMatchObject({ ok: true });
    expect(await block(w2)).toMatchObject({ verdict: "verified", violations: [] });
    // leverandøren ignorerer e-postendringen: mismatch (ikke maskert av at andre felt er uendret)
    ignorePatch = true;
    const idemE = key("ct-upd-email-ignored");
    expect(await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, emails: [EMAIL] }, idemE)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(idemE)).toMatchObject({ status: "unverified" });
    const idemP = key("ct-upd-phone-ignored");
    expect(await run(gw, "contacts_update", { resource_name: resource, etag: stateOf(resource)["etag"] as string, phones: [PHONE] }, idemP)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(idemP)).toMatchObject({ status: "unverified" });
  }, 120_000);

  it("PERSONVERN: etter alle operasjonene over (opprett, navn, e-post, telefon, ignorert, observe) står ingen råverdi (e-post, telefon, navn, organisasjon) i revisjon, ledger eller policyjournal (heltabellskanning)", async () => {
    for (const needle of PII_NEEDLES) {
      const hits = await tablesContaining(needle);
      for (const journal of JOURNALS) expect(hits.some((h) => h.startsWith(`${journal}(`)), `${needle} står i ${journal}`).toBe(false);
    }
  }, 120_000);

  it("B-F2: en angriper med lesetilgang til revisjon/ledger/policyjournal som hasher HELE kandidatrommet (alle 10 000 numre i området, og de kjente verdiene) finner INGEN av avtrykkene i radene", async () => {
    const candidates = [EMAIL, PHONE, `${NAME} Auth2b`, NAME, "Auth2b", ORG, "Annetnavn", "ny.adresse.auth2b@example.test", "+12025550124"];
    for (let i = 0; i < 10_000; i += 1) candidates.push(`+1202555${String(i).padStart(4, "0")}`);
    const attack = new Set(candidates.flatMap((c) => [sha12(c), classCTextFingerprint(c).sha256_12, sha12(JSON.stringify([c]))]));
    expect(attack.has(sha12(PHONE)), "kontroll: angrepet finner et usaltet avtrykk av telefonnummeret").toBe(true);
    const words = await twelveHexWordsInJournals();
    expect(words.size, "journalene har 12-hex-ord (nøklede avtrykk, digest-prefiks osv.)").toBeGreaterThan(0);
    expect([...words].filter((w) => attack.has(w))).toEqual([]);
    // og de nøklede avtrykkene vi forventer finnes faktisk i revisjonen (angrepet ser på riktig sted)
    const audit = (await db.admin.query("SELECT payload::text AS t FROM audit_events WHERE tenant_id = $1", [TENANT_A])).rows.map((r) => (r as { t: string }).t).join("\n");
    expect(audit).toContain(classCKeyedFingerprint.set("contact_emails", [EMAIL]).hmac_12);
  }, 120_000);
});

describe("comms.edit_message mot den ekte funnelen (skriptet Slack-adapter)", () => {
  // hver test bruker en egen mottaker (kanal), fordi policyen har en daglig grense for kalde mottakere
  const baseFor = (recipient: string) => ({ channel: "slack", account_ref: "T0AAAAAAAA", recipient });
  const sendFirst = async (gw: ToolGateway, recipient: string): Promise<string> => {
    const requestId = key("req");
    const sent = await run(gw, "send", { request_id: requestId, ...baseFor(recipient), purpose: "transactional", purpose_basis: "existing_customer_relationship", text: "Første" }, requestId);
    if (!sent.ok) throw new Error(`send: ${sent.reason}`);
    return sent.external_id as string;
  };

  it("enforce: meldingen finnes før og etter, leverandøren bekrefter redigeringen av NØYAKTIG denne meldingen; teksten står i `unobservable` (`coverage.complete: false`) og er aldri i bevis", async () => {
    const gw = gateway("enforce");
    const base = baseFor("C0DDDDDDDD");
    const id = await sendFirst(gw, "C0DDDDDDDD");
    const w = await mark();
    const text = "Rettet tekst som aldri skal i bevis";
    const res = await run(gw, "edit_message", { request_id: key("req"), ...base, target_message_id: id, text });
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    expect(slack.calls.filter((c) => c.op === "edit")).toHaveLength(1);
    const b = await block(w);
    expect(b).toMatchObject({
      mode: "enforce", adapter: "comms.edit_message", verdict: "verified", violations: [], unobservable: ["message_text"], coverage: { complete: false },
      after: { state: { message: { exists: true }, edit: { acknowledged: true } } },
      rollback: { kind: "manual" }
    });
    expect(JSON.stringify(b)).not.toContain(text);
  });

  it("enforce: en leverandør som bekrefter redigeringen med en ANNEN id enn målet gir `mismatch` (aldri en stille suksess), og ledger-raden står `unverified`", async () => {
    const gw = gateway("enforce");
    const base = baseFor("C0FFFFFFFF");
    const id = await sendFirst(gw, "C0FFFFFFFF");
    otherEditId = true;
    const idem = key("edit-other-id");
    expect(await run(gw, "edit_message", { request_id: key("req"), ...base, target_message_id: id, text: "ny" }, idem)).toEqual({ ok: false, reason: "postcondition_mismatch" });
    expect(await ledger(idem)).toMatchObject({ status: "unverified" });
  });

  it("enforce: en melding Jarvis ikke har sendt blokkeres FØR leverandøren kalles; observe og AV lar redigeringen gå som før (observe noterer would_block)", async () => {
    const gw = gateway("enforce");
    const base = baseFor("C0EEEEEEEE");
    const id = await sendFirst(gw, "C0EEEEEEEE");
    slack.calls.length = 0;
    const res = await run(gw, "edit_message", { request_id: key("req"), ...base, target_message_id: "9999.0001", text: "x" });
    expect(res.ok).toBe(false);
    expect(slack.calls.filter((c) => c.op === "edit")).toHaveLength(0);
    const w = await mark();
    expect((await run(gateway("observe"), "edit_message", { request_id: key("req"), ...base, target_message_id: id, text: "y" })).ok).toBe(true);
    expect(await block(w)).toMatchObject({ mode: "observe", adapter: "comms.edit_message", verdict: "verified" });
    const w2 = await mark();
    expect((await run(gateway("off"), "edit_message", { request_id: key("req"), ...base, target_message_id: id, text: "z" })).ok).toBe(true);
    expect(Object.keys(await block(w2))).toEqual([]);
  });
});

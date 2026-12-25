import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  ToolGateway, type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolGatewayOptions, type ToolTransport
} from "../src/index.ts";
import { credentialLiterals, guardTransport, redactFreeText } from "../src/credential-redaction.ts";

/**
 * WP-SECFIX12 R4: verdien av connectorens egen credential hører aldri hjemme i noe som lagres, logges, varsles eller returneres, heller ikke når den ikke har en gjenkjennelig form. Fritekstfelter fra leverandøren i `data` redigeres
 * i tillegg med de felles hemmelighetsmønstrene. Konfigurasjonsfelter (`content`, `expression`) endres bare der credential-verdien faktisk står. Ekte gateway + policy + embedded Postgres (app-rolle, RLS).
 */
const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-sf12v", memory_space_id: "personal", session_id: "sess-sf12v", device_id: "dev-pc", channel: "api", auth_strength: "signed"
};
/** Uten gjenkjennelig form (mønsterskanneren tar den ikke), satt sammen ved kjøring. */
const CANARY = ["sf12r4", "kanari", "q7x9k2m4p8z1"].join("-");
/** En gjenkjennelig form (ikke connectorens egen), satt sammen ved kjøring. */
const SHAPE = `ghp_${"A1b2".repeat(9)}`;
const MARKER = "[REDACTED:connector_credential]";
const B64 = Buffer.from(CANARY).toString("base64");
const WEB = "https://hooks.example.test/v1?token=";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12r4-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12r4 LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12r4");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12v','SF12V','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12v');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12r4", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

interface Options { values?: Record<string, string>; gateway?: ToolGatewayOptions }

function newGateway(options: Options = {}): { gateway: ToolGateway; sent: ClassDNotification[]; seen: string[] } {
  const values: Record<string, string> = { SF12R4_TOKEN: CANARY, ...options.values };
  const seen: string[] = [];
  const secrets = { name: "t", get: async (ref: string) => values[ref] ?? null };
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12v"] } });
  const sent: ClassDNotification[] = [];
  const notifier: ClassDNotifier = { ready: () => true, notify: async (n) => { sent.push(n); } };
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier }, ...options.gateway });
  return { gateway, sent, seen };
}

/** Fritekst og konfigurasjon slik en leverandør kan sende den tilbake: credential-verdien rå, base64, URL-kodet, og en gjenkjennelig annen hemmelighet. */
function vendorRecord(extra: Record<string, JsonValue> = {}): Record<string, JsonValue> {
  return {
    id: "rec-1", name: "old.example.test",
    content: `v=1 k=${CANARY}`,
    expression: `(http.host eq "x" and http.cookie contains "${SHAPE}")`,
    comment: `rotert ${CANARY} og ${SHAPE}`,
    body: `Authorization-kopi ${B64} ${SHAPE}`,
    description: WEB + encodeURIComponent(CANARY),
    nested: { comments: [`${SHAPE}`], [CANARY]: "nøkkel" },
    ...extra
  };
}

const LEAKS = [CANARY, B64, encodeURIComponent(CANARY)];
const leaked = (value: unknown): string[] => {
  const text = JSON.stringify(value);
  return LEAKS.filter((needle) => text.includes(needle));
};

let seq = 0;
function setup(transport: (tool: string) => ToolTransport, extra: Partial<ToolDefinition> = {}, options: Options = {}) {
  const tool = `sf12v-${(seq += 1)}`;
  const t = newGateway(options);
  t.gateway.register({
    tool_id: tool, action: "change", description: "test", input_schema: anySchema, capability_class: "D", scopes: [], reversible: true,
    rollback_procedure: "gjenopprett fra before_state", idempotent_external: false, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "SF12R4_TOKEN", output_trust: "untrusted", transport: transport(tool),
    preflight_action: "check", preflight_requires_target: true,
    preflight_validator: () => null,
    postcondition_predicate: () => true,
    notification_summary: (state) => `post ${String((state as Record<string, JsonValue>)["comment"])}`,
    ...extra
  });
  const request = (parameters: Record<string, JsonValue> = {}, key: string | undefined = `k-${tool}`) => ({ identity, tool_id: tool, action: "change", parameters, ...(key === undefined ? {} : { idempotency_key: key }) });
  return { tool, request, ...t };
}

const ledger = async (tool: string): Promise<Record<string, unknown>> =>
  (await adminPool.query("SELECT status, external_id, before_state, after_state, postcondition_reason FROM tool_executions WHERE tool_id = $1", [tool])).rows[0] as Record<string, unknown>;
const auditRows = async (tool: string): Promise<unknown[]> =>
  (await adminPool.query("SELECT type, reason, payload FROM audit_events WHERE tool_id = $1 ORDER BY audit_id", [tool])).rows;

const working = (credentials: string[] = []): ToolTransport => ({
  invoke: async (action, _parameters, credential) => {
    credentials.push(credential);
    if (action === "check") return { data: vendorRecord() };
    return { external_id: `ext-${CANARY}`, data: vendorRecord({ changed: true }) };
  }
});

describe("R4: credential-verdien forlater aldri gatewayen", () => {
  it("vellykket klasse D: svar, ledger (før/etter/ekstern id), revisjon og varsel er uten verdien og kodede former av den; transporten får den ekte", async () => {
    const credentials: string[] = [];
    const t = setup(() => working(credentials));
    const result = await t.gateway.execute(t.request());
    expect(result).toMatchObject({ ok: true, external_id: `ext-${MARKER}` });
    expect(leaked(result)).toEqual([]);
    const row = await ledger(t.tool);
    expect(row["status"]).toBe("succeeded");
    expect(leaked(row)).toEqual([]);
    expect(leaked(await auditRows(t.tool))).toEqual([]);
    expect(t.sent).toHaveLength(1);
    expect(leaked(t.sent)).toEqual([]);
    expect(t.sent[0]!.summary).toContain(MARKER);
    expect(credentials.every((c) => c === CANARY)).toBe(true);
  });

  it("fritekstfelter i `data`, ledger og varsel redigeres også for andre gjenkjennelige hemmeligheter; konfigurasjonsfelter (`content`, `expression`) står uendret bortsett fra credential-verdien", async () => {
    const t = setup(() => working());
    const result = await t.gateway.execute(t.request());
    const data = (result.ok ? result.data : null) as Record<string, JsonValue>;
    for (const field of ["comment", "body"]) expect(String(data[field])).not.toContain(SHAPE);
    expect(String(data["comment"])).toContain("[REDACTED:");
    expect((data["nested"] as { comments: string[] }).comments[0]).not.toContain(SHAPE);
    expect(data["content"]).toBe(`v=1 k=${MARKER}`);
    expect(data["expression"]).toContain(SHAPE);
    expect(data["name"]).toBe("old.example.test");
    const row = await ledger(t.tool);
    for (const state of [row["before_state"], row["after_state"]] as Array<Record<string, JsonValue>>) {
      expect(String(state["comment"])).not.toContain(SHAPE);
      expect(state["content"]).toBe(`v=1 k=${MARKER}`);
      expect(state["expression"]).toContain(SHAPE);
    }
    expect(t.sent[0]!.summary).not.toContain(SHAPE);
  });

  it("en leverandørfeil som siterer verdien: årsak, helse, ledger og revisjon er uten den", async () => {
    const t = setup(() => ({
      invoke: async (action) => {
        if (action === "check") return { data: vendorRecord() };
        throw new Error(`vendor_api_error_403:denied for ${CANARY}`);
      }
    }));
    const result = await t.gateway.execute(t.request());
    expect(result).toEqual({ ok: false, reason: `tool_failed:vendor_api_error_403:denied for ${MARKER}` });
    expect(t.gateway.health.get(t.tool)?.detail).toContain("denied for [REDACTED:"); // kuttet til 60 tegn
    expect(t.gateway.health.get(t.tool)?.detail).not.toContain("sf12r4");
    expect(leaked(t.gateway.health.get(t.tool))).toEqual([]);
    expect(leaked(await ledger(t.tool))).toEqual([]);
    expect(leaked(await auditRows(t.tool))).toEqual([]);
  });

  it("NUL-tegn inne i verdien omgår ikke redigeringen, verken i en feil (NUL fjernes senere) eller i `data`", async () => {
    const split = `${CANARY.slice(0, 7)}\u0000${CANARY.slice(7)}`;
    const t = setup(() => ({
      invoke: async (action) => {
        if (action === "check") return { data: vendorRecord() };
        throw new Error(`vendor_api_error_403:denied for ${split}`);
      }
    }));
    expect(await t.gateway.execute(t.request())).toEqual({ ok: false, reason: `tool_failed:vendor_api_error_403:denied for ${MARKER}` });
    expect(leaked(t.gateway.health.get(t.tool))).toEqual([]);
    expect(leaked(await ledger(t.tool))).toEqual([]);
    expect(leaked(await auditRows(t.tool))).toEqual([]);

    const u = setup(() => ({ invoke: async (action) => (action === "check" ? { data: { id: "1" } } : { data: { id: "1", content: split } }) }), { notification_summary: () => "ok" });
    expect(await u.gateway.execute(u.request())).toMatchObject({ ok: true, data: { content: MARKER } });
    // En tekst uten verdien endres ikke (NUL-en står).
    const guarded = guardTransport({ invoke: async () => ({ data: { keep: "a\u0000b", [`n\u0000${CANARY}`]: 1 } }) }, [CANARY]);
    expect((await guarded.invoke("a", {}, "c", {} as never)).data).toEqual({ keep: "a\u0000b", [`n${MARKER}`]: 1 });
  });

  it("verdien finnes også URL-kodet med små heksadesimaler og med skråstrek escapet (JSON), hel eller klippet", async () => {
    // Skråstrek og pluss gjør at kodingene skiller seg fra rå verdi; spørsmålstegnene gir en skråstrek i base64.
    const value = ["sf12r4", "Kq7/Lm+2Xv???", "7Rt5Yw8Nc1Bd4"].join("-");
    const lowerHex = encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
    const escaped = value.replaceAll("/", "\\/");
    const escapedB64 = Buffer.from(value).toString("base64").replaceAll("/", "\\/");
    expect([lowerHex.includes("%2f"), escaped.includes("\\/"), escapedB64.includes("\\/")]).toEqual([true, true, true]);
    const cut = async (text: string): Promise<unknown> =>
      (await guardTransport({ invoke: async () => ({ data: { note: text } }) }, credentialLiterals("SF12R4_TOKEN", value)).invoke("a", {}, "c", {} as never)).data;
    expect(await cut(`u=${lowerHex}&x=1`)).toEqual({ note: `u=${MARKER}&x=1` });
    expect(await cut(`{"t":"${escaped}"}`)).toEqual({ note: `{"t":"${MARKER}"}` });
    expect(await cut(`{"b":"${escapedB64}"}`)).toEqual({ note: `{"b":"${MARKER}"}` });
    expect(await cut(`klippet ${lowerHex.slice(0, 20)}…`)).toEqual({ note: `klippet ${MARKER}…` });
    expect(await cut(`klippet ${encodeURIComponent(value).slice(0, 20)}…`)).toEqual({ note: `klippet ${MARKER}…` });
    expect(await cut(`klippet ${escaped.slice(0, 20)}…`)).toEqual({ note: `klippet ${MARKER}…` });
    // Et `Basic`-hode i en JSON-kodet tekst: hele løpet fjernes, og det escapede anførselstegnet etter det står.
    const basic = Buffer.from(`bruker1:${value}`).toString("base64").replaceAll("/", "\\/");
    // Uten utfylling (`=`) ligger den escapede skråstreken foran anførselstegnet helt inntil løpet.
    expect([basic.includes("\\/"), basic.includes("=")]).toEqual([true, false]);
    expect(await cut(`{\\"auth\\":\\"Basic ${basic}\\"}`)).toEqual({ note: `{\\"auth\\":\\"Basic ${MARKER}\\"}` });
    // Alle fire justeringer prøves også når en escapet skråstrek står blant de første tegnene i løpet.
    expect(await cut(`x A\\/A${Buffer.from(`bruker:${value}`).toString("base64")} y`)).toEqual({ note: `x ${MARKER} y` });
  });

  it("en hel adresse escapet med skråstrek (JSON) klippes ikke bort del for del: bare hele verdien og de hemmelige delene fjernes", async () => {
    const literals = credentialLiterals("SF12R4_TOKEN", `postgres://jarvis:${CANARY}@db.example.test:5432/app_production`);
    const escape = (url: string): string => url.replaceAll("/", "\\/");
    const note = `annen tilkobling ${escape("postgres://jarvis:annetpassord@db.example.test:5432/app_production")}`;
    const guarded = async (text: string): Promise<unknown> => (await guardTransport({ invoke: async () => ({ data: { note: text } }) }, literals).invoke("a", {}, "c", {} as never)).data;
    expect(await guarded(note)).toEqual({ note });
    expect(await guarded(`hele ${escape(`postgres://jarvis:${CANARY}@db.example.test:5432/app_production`)}`)).toEqual({ note: `hele ${MARKER}` });
  });

  it("en verdi som er klippet før vakten (prefiks eller suffiks på minst 12 tegn) fjernes også, til lengste treff", async () => {
    const long = `${"Zq7!Kp2.".repeat(12)}slutt`;
    const t = setup(() => ({
      invoke: async (action) => {
        if (action === "check") return { data: { id: "1" } };
        throw new Error(`vendor_api_error_400:rejected ${long.slice(0, 40)}`);
      }
    }), {}, { values: { SF12R4_TOKEN: long } });
    expect(await t.gateway.execute(t.request())).toEqual({ ok: false, reason: `tool_failed:vendor_api_error_400:rejected ${MARKER}` });

    const cut = async (text: string): Promise<unknown> =>
      (await guardTransport({ invoke: async () => ({ data: { note: text } }) }, [long, CANARY]).invoke("a", {}, "c", {} as never)).data;
    expect(await cut(`start ${long.slice(0, 12)}…`)).toEqual({ note: `start ${MARKER}…` });
    expect(await cut(`…${long.slice(-20)} slutt`)).toEqual({ note: `…${MARKER} slutt` });
    expect(await cut(`${CANARY.slice(0, 15)} og ${CANARY.slice(-13)}`)).toEqual({ note: `${MARKER} og ${MARKER}` });
    expect(await cut(`${CANARY.slice(-13)} og ${CANARY.slice(0, 15)}`)).toEqual({ note: `${MARKER} og ${MARKER}` });
    // Under tolv tegn står (kjent rest).
    expect(await cut(`${long.slice(0, 11)} og ${long.slice(-11)}`)).toEqual({ note: `${long.slice(0, 11)} og ${long.slice(-11)}` });
  });

  it("avkortede treff matches ikke mot en hel URL-verdi (skjema, vert og navn ville blitt markører), bare mot de hemmelige delene", async () => {
    const url = `postgres://jarvis:${CANARY}@db.example.test:5432/app_production`;
    const literals = credentialLiterals("JARVIS_POSTGRES_OPS_URL", url);
    const note = `postgres://other.example.test/x og app_production og ${CANARY.slice(0, 16)}`;
    expect((await guardTransport({ invoke: async () => ({ data: { note } }) }, literals).invoke("a", {}, "c", {} as never)).data)
      .toEqual({ note: `postgres://other.example.test/x og app_production og ${MARKER}` });
  });

  it("en credential på JWT-form: en klippet start teller først når den når inn i signaturen (søskentokener deler hode og ofte starten på innholdet)", async () => {
    const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = segment({ alg: "HS256", typ: "JWT" });
    const payload = (role: string): string => segment({ iss: "example-issuer", ref: "projectref1234", role });
    const signature = ["sf12r4sig", "Kq7x9k2m4p8z1wXyZaBcD"].join("-");
    const token = [header, payload("service"), signature].join(".");
    const sibling = [header, payload("anon"), "annenSignatur-1234567890abcdef"].join(".");
    const cut = async (text: string): Promise<unknown> =>
      (await guardTransport({ invoke: async () => ({ data: { note: text } }) }, credentialLiterals("SF12R4_TOKEN", token)).invoke("a", {}, "c", {} as never)).data;
    expect(await cut(`annet token ${sibling}`)).toEqual({ note: `annet token ${sibling}` });
    expect(await cut(`klippet ${token.slice(0, -10)}…`)).toEqual({ note: `klippet ${MARKER}…` });
    expect(await cut(`slutten …${signature.slice(-14)}`)).toEqual({ note: `slutten …${MARKER}` });
    expect(await cut(`helt ${token}`)).toEqual({ note: `helt ${MARKER}` });
  });

  it("avkortede treff letes opp i lineær tid (stor tekst full av prefikset)", async () => {
    const note = CANARY.slice(0, 12).repeat(100_000);
    const started = Date.now();
    const result = await guardTransport({ invoke: async () => ({ data: { note } }) }, [CANARY]).invoke("a", {}, "c", {} as never);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((result.data as { note: string }).note).toBe(MARKER.repeat(100_000));
  });

  it("et sammensatt `Basic`-hode (base64 av bruker:verdi), også feiljustert eller klippet, fjernes; annet base64 står", async () => {
    const basic = (user: string): string => Buffer.from(`${user}:${CANARY}`).toString("base64");
    const t = setup(() => ({
      invoke: async (action) => {
        if (action === "check") return { data: { id: "1" } };
        throw new Error(`vendor_api_error_401:bad header Basic ${basic("api@example.test")}`);
      }
    }));
    expect(await t.gateway.execute(t.request())).toEqual({ ok: false, reason: `tool_failed:vendor_api_error_401:bad header Basic ${MARKER}` });

    const cut = async (text: string): Promise<unknown> =>
      (await guardTransport({ invoke: async () => ({ data: { echo: text } }) }, [CANARY]).invoke("a", {}, "c", {} as never)).data;
    for (const user of ["a", "ab", "abc", "AC00112233445566"]) expect(await cut(`Basic ${basic(user)}`), user).toEqual({ echo: `Basic ${MARKER}` });
    expect(await cut(`Basic%20${basic("abc")}`)).toEqual({ echo: `Basic%${MARKER}` });
    expect(await cut(`Basic ${basic("user").slice(0, 36)}`)).toEqual({ echo: `Basic ${MARKER}` });
    const harmless = `${Buffer.from("helt vanlig tekst uten hemmeligheter").toString("base64")} og /api/v1/prosjekter/1234567890abcdef`;
    expect(await cut(harmless)).toEqual({ echo: harmless });
  });

  it("feil i forhåndssjekken og i årsakskjeden redigeres; en feil uten verdien er urørt", async () => {
    const cause = new Error(`ECONNRESET ${CANARY}`);
    const thrown = new TypeError(`fetch failed ${CANARY}`, { cause });
    void thrown.stack; // stakken er allerede lest (og bufret) av kallerens egen logging
    const t = setup(() => ({ invoke: async () => { throw thrown; } }));
    const result = await t.gateway.execute(t.request());
    expect(result.ok === false && result.reason).toBe(`preflight_failed:fetch failed ${MARKER}`);
    expect(thrown.message).toBe(`fetch failed ${MARKER}`);
    expect(cause.message).toBe(`ECONNRESET ${MARKER}`);
    expect(String(thrown.stack)).not.toContain(CANARY);

    const plain = new Error("vendor_api_error_404:Not Found");
    const u = setup(() => ({ invoke: async () => { throw plain; } }));
    expect(await u.gateway.execute(u.request())).toEqual({ ok: false, reason: "preflight_failed:vendor_api_error_404:Not Found" });
    expect(plain.message).toBe("vendor_api_error_404:Not Found");
  });

  it("en kastet verdi uten lesbar tekst bæres uendret; et lest felt som ikke kan byttes gir et ukjent utfall (verdien følger aldri med)", async () => {
    // Svaret pakkes i `{ err }` helt ut til kallstedet: en Proxy returnert fra en async-funksjon ville ellers bli lest som en «thenable».
    const rejectionOf = (thrown: unknown): Promise<{ err: unknown }> => {
      const guarded = guardTransport({ invoke: async () => { throw thrown; } }, [CANARY]);
      return guarded.invoke("a", {}, "c", {} as never).then(() => ({ err: "resolved" }), (err: unknown) => ({ err }));
    };
    const hostile = new Proxy({}, { get() { throw new Error("trap"); }, ownKeys() { throw new Error("trap"); } });
    expect((await rejectionOf(hostile)).err === hostile).toBe(true);
    const noCause = Object.defineProperty(new Error(`boom ${CANARY}`), "cause", { get(): never { throw new Error("cause"); } });
    expect((await rejectionOf(noCause)).err === noCause).toBe(true);
    expect(noCause.message).toBe(`boom ${MARKER}`);
    const { err: replaced } = await rejectionOf(Object.freeze(new Error(`frozen ${CANARY}`)));
    expect((replaced as Error).message).toBe("outcome_unknown:redaction_failed");
    expect(JSON.stringify(replaced, Object.getOwnPropertyNames(replaced as object))).not.toContain(CANARY);
  });

  it("klasse A-lesing og det deduplisert-svaret: samme regler, ingen ledger", async () => {
    const t = setup(() => working(), { capability_class: "A", action: "read", preflight_action: undefined, preflight_requires_target: undefined } as unknown as Partial<ToolDefinition>);
    const result = await t.gateway.execute({ identity, tool_id: t.tool, action: "read", parameters: {} });
    expect(leaked(result)).toEqual([]);
    expect(JSON.stringify(result.ok ? (result.data as Record<string, JsonValue>)["comment"] : "")).not.toContain(SHAPE);
  });

  it("revisjonsavstemmingen (`reconcile`) viser heller ikke verdien eller gjenkjennelige hemmeligheter i fritekst", async () => {
    const t = setup(() => ({
      invoke: async (action) => {
        if (action === "check") return { data: vendorRecord() };
        throw new Error("vendor_api_error_503:x");
      }
    }));
    expect((await t.gateway.execute(t.request())).ok).toBe(false);
    const rows = (await t.gateway.reconcile("tenant-sf12v")).filter((r) => r.tool_id === t.tool);
    expect(rows).toHaveLength(1);
    expect(leaked(rows)).toEqual([]);
    expect(JSON.stringify((rows[0]!.before_state as Record<string, JsonValue>)["comment"])).not.toContain(SHAPE);
    // En rad skrevet før rettelsen (rå hemmelighetsform i begge øyeblikksbilder): visningen redigerer den likevel.
    await adminPool.query("UPDATE tool_executions SET before_state = $2, after_state = $2 WHERE tool_id = $1", [t.tool, JSON.stringify({ comment: `gammel ${SHAPE}` })]);
    const legacy = (await t.gateway.reconcile("tenant-sf12v")).filter((r) => r.tool_id === t.tool);
    expect(JSON.stringify(legacy)).not.toContain(SHAPE);
    expect(JSON.stringify(legacy)).toContain("gammel [REDACTED:");
  });

  it("revisjonsraden merker at den har redigert en gjenkjennelig hemmelighet (skriverens egen skanning) og har ingen rå verdi", async () => {
    const t = setup(() => working());
    expect((await t.gateway.execute(t.request())).ok).toBe(true);
    const audit = JSON.stringify(await auditRows(t.tool));
    expect(audit).not.toContain(SHAPE);
    expect(audit).toContain("secret_redacted");
    expect(leaked(await auditRows(t.tool))).toEqual([]);
  });
});

/**
 * De heuristiske funnene (`NAVN: verdi` og uttalt passord) traff vanlig tekst («AUTH» i «Author»). De gjelder nå bare verdier som ser ut som en hemmelighet: minst 12 tegn, bokstaver og sifre/symboler, ikke e-post, ord eller tall.
 * Formbaserte funn (tokenformater, private nøkler, JWT, adresser med passord, `Authorization`/cookie, JSON-par) er uendret. Kortere/ordlignende hemmeligheter i ren fritekst redigeres derfor IKKE (`PARTIAL`).
 */
describe("R4: heuristiske funn i fritekst", () => {
  const redact = (text: string): string => (redactFreeText({ body: text }) as { body: string }).body;
  const SECRET = ["Vinter2026", "Sommer", "99"].join("");

  it.each([
    "Author: Kristoffer Hansen",
    "Authors: Ingrid Olsen, Per Nilsen",
    "Co-authored-by: noreply@example.test",
    "Authentication: disabled in staging",
    "Auth: rate-limiting-enabled",
    "Tokens: 1500000 used this month",
    "max_tokens: 200000",
    "token_expires_at: 2026-12-24T10:00:00Z",
    "Password: required",
    "Husk passord er viktig",
    "Authorized by: Kari-Anne Johansen",
    "Set password: process.env.DB_PASSWORD",
    // Kort blandet verdi (under 12 tegn), tall med skilletegn, og ord der skilletegnet etterpå ikke hører til verdien.
    "PASSWORD=Ab1!x9 i dag",
    "token: 1500-000-000-000",
    "Authentication: configuration-managed.",
    "Auth: (se-dokumentasjonen)",
    "Auth: [se-dokumentasjonen],",
    "Auth: {se-dokumentasjonen};",
    "Auth: <se-dokumentasjonen>:",
    // Et kort navnefunn inne i en kort verdi er ikke noe formbasert funn.
    "token: auth=none12"
  ])("vanlig tekst er uendret: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  it.each([
    [`API_KEY=${SECRET}`, "[REDACTED:named_secret]"],
    [`client_secret: '${SECRET}'.`, "[REDACTED:named_secret]"],
    [`Logg inn med passordet mitt er ${SECRET} i morgen`, "[REDACTED:spoken_password]"],
    [`AUTH_TOKEN=a1!b2!c3!d4!e5`, "[REDACTED:named_secret]"],
    [`Auth: ${SECRET}!`, "[REDACTED:named_secret]"]
  ])("en ekte hemmelighet redigeres fortsatt: %s", (text, marker) => {
    const out = redact(text);
    expect(out).toContain(marker);
    expect(out).not.toContain(SECRET);
  });

  /** Standard testkortnummer, satt sammen ved kjøring. */
  const CARD = ["4111", "1111", "1111", "1111"];

  it.each([
    [`Password: ${CARD.join("")}`, "Password: [REDACTED:named_secret]"],
    [`Password: ${CARD.join("-")}.`, "Password: [REDACTED:named_secret]"],
    [`auth_card=${CARD.join("")}`, "auth_card=[REDACTED:named_secret]"],
    [`Password: ${CARD.join("")}@example.test`, "Password: [REDACTED:named_secret]"],
    [`passord er ${CARD.join("")} og æ`, "passord er [REDACTED:spoken_password] og æ"],
    // Kortet står i grupper: navnefunnet tar bare første gruppe, resten følger med.
    [`Password: ${CARD.join(" ")}`, "Password: [REDACTED:spoken_password]"],
    [`password=pin:1234`, "password=[REDACTED:named_secret]"]
  ])("et formbasert funn i verdien beholder redigeringen: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it.each(["Token: 1500000000000", "Password: 1234567890123456", "auth_card=9999-9999-9999-9999"])("et tall som ikke er et kortnummer står urørt: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  // Et funn som beholdes, stopper ved første blank: resten av det grupperte nummeret (eller en kode) hører med.
  it.each([
    [`password=Kundekort-${CARD.join(" ")}`, "password=[REDACTED:named_secret]"],
    [`password=Kundekort-${CARD.join(" ")} takk`, "password=[REDACTED:named_secret] takk"],
    [`passord er Kundekort-${CARD.join(" ")}.`, "passord er [REDACTED:spoken_password]."],
    [`A_KEY=Kundekort-${CARD.join(" ")}`, "A_KEY=[REDACTED:named_secret]"],
    [`pin er ${CARD.join(" ")}`, "pin er [REDACTED:spoken_code]"],
    [`bankid-kode er ${CARD.join(" ")} takk`, "bankid-kode er [REDACTED:spoken_code] takk"],
    [`Authorization: Basic ${CARD.join(" ")}`, "Authorization: Basic [REDACTED:authorization_header]"],
    [`AccountKey=${SECRET}-${CARD.join(" ")}`, "AccountKey=[REDACTED:azure_key]"]
  ])("et nummer som fortsetter etter en beholdt verdi tas med: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it.each([
    [`pin er 4111 1111 1111 1112`, "pin er [REDACTED:spoken_code] 1111 1111 1112"],
    [`pin er 4821 24.12.2026 kl 10`, "pin er [REDACTED:spoken_code] 24.12.2026 kl 10"],
    [`Authorization: Basic ${SECRET} 1234 5678`, "Authorization: Basic [REDACTED:authorization_header] 1234 5678"]
  ])("tall etter et annet beholdt funn står når de ikke er et funn: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it.each([
    [`password=Kundekort-4111 1111 1111 1112`, "password=[REDACTED:named_secret] 1111 1111 1112"],
    [`password=${SECRET} 1234 5678`, "password=[REDACTED:named_secret] 1234 5678"],
    [`password=${SECRET} ${CARD.join(" ")}`, "password=[REDACTED:named_secret] [REDACTED:card_number]"],
    [`password=${SECRET} 24.12.2026 kl 10`, "password=[REDACTED:named_secret] 24.12.2026 kl 10"]
  ])("tall etter en beholdt verdi som ikke er et funn i den, står: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it("et funn etter verdien beholder ikke det navnebaserte funnet", () => {
    expect(redact(`Password: required, kort ${CARD.join("")}`)).toBe("Password: required, kort [REDACTED:card_number]");
  });

  it("formbaserte funn er uendret, også når verdien er kort: JSON-par, tokenformat, adresse med passord, Authorization", () => {
    expect(redact('{"password":"abc123"}')).toBe('{"password":"[REDACTED:named_secret]"}');
    expect(redact(`key ${SHAPE}`)).toContain("[REDACTED:github_token]");
    expect(redact("postgres://jarvis:kort@db.example.test/x")).toBe("postgres://jarvis:[REDACTED:url_credentials]@db.example.test/x");
    expect(redact("Authorization: Basic abc123")).toContain("[REDACTED:authorization_header]");
  });
});

describe("R4: hva som IKKE redigeres", () => {
  it("uten noe å redigere er svaret og det lagrede uendret", async () => {
    const clean: Record<string, JsonValue> = { id: "1", name: "example.test", content: "192.0.2.1", comment: "vanlig kommentar", list: [1, true, null] };
    const t = setup(() => ({ invoke: async () => ({ external_id: "e1", data: clean }) }), { notification_summary: () => "ok" });
    const result = await t.gateway.execute(t.request());
    expect(result).toMatchObject({ ok: true, external_id: "e1", data: clean });
    expect((await ledger(t.tool))["before_state"]).toEqual(clean);
    expect((await ledger(t.tool))["after_state"]).toEqual(clean);
  });

  it.each(["JARVIS_BUSINESS_INTERNAL_TOKEN", "JARVIS_DOCKER_BIN", "JARVIS_BROWSER_GATEWAY_BASE_URL", "JARVIS_COMMS_OWNER_BINDING"])("en ref som ikke er en hemmelighet (%s) redigeres ikke bort fra svaret", async (ref) => {
    const t = setup(() => ({ invoke: async () => ({ data: { note: CANARY } }) }), { credential_ref: ref, capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>, { values: { [ref]: CANARY } });
    const result = await t.gateway.execute(t.request({}, undefined));
    expect(result).toMatchObject({ ok: true, data: { note: CANARY } });
  });

  it("en ref i `credentialBinding.internalRefs` redigeres ikke", async () => {
    const t = setup(() => ({ invoke: async () => ({ data: { note: CANARY } }) }), { capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>,
      { gateway: { credentialBinding: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12v"], internalRefs: new Set(["SF12R4_TOKEN"]) } } });
    expect(await t.gateway.execute(t.request({}, undefined))).toMatchObject({ ok: true, data: { note: CANARY } });
  });

  it("en kort verdi (under åtte tegn) brukes ikke til å redigere", async () => {
    const t = setup(() => ({ invoke: async () => ({ data: { note: "abc abcabc" } }) }), { capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>, { values: { SF12R4_TOKEN: "abc" } });
    expect(await t.gateway.execute(t.request({}, undefined))).toMatchObject({ ok: true, data: { note: "abc abcabc" } });
  });

  it("sammensatte verdier: passordet i en tilkoblingsstreng og delen etter kolon redigeres også alene", async () => {
    const url = `postgres://jarvis:${CANARY}@db.example.test:5432/app`;
    const t = setup(() => ({ invoke: async () => ({ data: { note: `kunne ikke koble til med ${CANARY}` } }) }), { capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>, { values: { SF12R4_TOKEN: url } });
    expect(await t.gateway.execute(t.request({}, undefined))).toMatchObject({ ok: true, data: { note: `kunne ikke koble til med ${MARKER}` } });
    const bot = `123456:${CANARY}`;
    const u = setup(() => ({ invoke: async () => ({ data: { note: `delen ${CANARY}` } }) }), { capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>, { values: { SF12R4_TOKEN: bot } });
    expect(await u.gateway.execute(u.request({}, undefined))).toMatchObject({ ok: true, data: { note: `delen ${MARKER}` } });
  });

  it.each(["postgres", "postgresql"])("databaseadresse (%s): bare passordet og hele adressen fjernes; databasenavn og spørreverdier står", async (scheme) => {
    const url = `${scheme}://jarvis_ops:${CANARY}@db.example.test:5432/jarvis_production_db?sslmode=verify-full&application_name=jarvis-ops`;
    const row = { application_name: "jarvis-ops", datname: "jarvis_production_db", ssl: "verify-full" };
    const t = setup(() => ({ invoke: async () => ({ data: { ...row, note: `tilkobling ${url} feilet, passord ${CANARY} avvist` } }) }),
      { capability_class: "A", preflight_action: undefined } as unknown as Partial<ToolDefinition>, { values: { SF12R4_TOKEN: url } });
    const result = await t.gateway.execute(t.request({}, undefined));
    expect(result).toMatchObject({ ok: true, data: { ...row, note: `tilkobling ${MARKER} feilet, passord ${MARKER} avvist` } });
  });

  it("databaseadresse: passord i spørrestrengen (`password`/`sslpassword`) fjernes også, andre spørreverdier ikke", () => {
    const literals = credentialLiterals("SF12R4_TOKEN", `postgresql:///jarvis_production_db?user=jarvis_ops&password=${CANARY}&sslpassword=${CANARY}-key&sslmode=verify-full`);
    expect(literals).toContain(CANARY);
    expect(literals).toContain(`${CANARY}-key`);
    for (const kept of ["jarvis_ops", "verify-full", "jarvis_production_db"]) expect(literals).not.toContain(kept);
  });
});

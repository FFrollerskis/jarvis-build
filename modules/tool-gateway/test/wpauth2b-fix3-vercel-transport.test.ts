import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { VercelTransport } from "@jarvis/tool-gateway";
import { FakeVercel, installFakeVendors, type FakeEnvListShape } from "./support/class-c-fake-vendors.ts";

/**
 * WP-AUTH2b fiksrunde 3 (M1 + L1 + L2): `VercelTransport` mot den tilstandsfulle falske leverandøren (ingen nettverk). Dokumentasjonskontrollen 2026-12-16 viste at (1) `encrypted` IKKE er write-only (kun `sensitive`/`secret`
 * er det), (2) listen skal leses fra `GET /v10/projects/{idOrName}/env` med TRE dokumenterte svarformer (en ren liste, `{envs, pagination}`, `{envs, hiddenProductionEnvCount}`), og (3) 201-svaret fra opprettelsen har et PÅKREVD
 * `failed[]`. Alt her er `NOT VERIFIED` mot en ekte Vercel-konto (kun mot en fake som følger de dokumenterte formene). Ingen test eller loggfrase inneholder en ekte verdi: verdiene er syntetiske og skal aldri nå resultatet.
 */
let vercel: FakeVercel;
let restore: () => void;
beforeEach(() => {
  vercel = new FakeVercel();
  restore = installFakeVendors({ vercel });
});
afterEach(() => restore());

const TOKEN = ["fake-token", "for-test"].join("-");
const VALUE = "hemmelig-verdi-som-aldri-skal-ut";
const transport = (): VercelTransport => new VercelTransport();
const list = async (parameters: Record<string, JsonValue> = { project: "prj_synthetic" }): Promise<{ envs: Array<Record<string, JsonValue>>; partial: boolean; partial_reason: string | null }> =>
  (await transport().invoke("list_env", parameters, TOKEN)).data as never;
const upsert = (parameters: Record<string, JsonValue>) => transport().invoke("upsert_env", { project: "prj_synthetic", key: "NEW_KEY", value: VALUE, ...parameters }, TOKEN);
const posts = (): string[] => vercel.requests.filter((q) => q.startsWith("POST"));
const ALL_TARGETS = ["production", "preview", "development"];

describe("vercel.list_env: GET /v10 og de tre dokumenterte svarformene (M1/L2)", () => {
  it("leser fra GET /v10/projects/{id}/env (aldri v9), og teamId legges på spørringen", async () => {
    await list();
    expect(vercel.requests).toEqual(["GET /v10/projects/prj_synthetic/env"]);
    vercel.requests.length = 0;
    await new VercelTransport(async () => "team_synthetic").invoke("list_env", { project: "prj_synthetic" }, TOKEN);
    expect(vercel.requests).toEqual(["GET /v10/projects/prj_synthetic/env?teamId=team_synthetic"]);
    vercel.requests.length = 0;
    await list({ project: "a b/c" }).catch(() => undefined); // prosjektnavnet URL-kodes (dybdeforsvar); ukjent prosjekt gir 404
    expect(vercel.requests).toEqual(["GET /v10/projects/a%20b%2Fc/env"]);
  });

  for (const shape of ["envs_pagination", "array", "envs_hidden", "bare_envs"] as FakeEnvListShape[]) {
    it(`svarformen ${shape}: radene normaliseres (id, key, type, visibility, target, updated_at), listen er fullstendig, og VERDIEN er aldri med`, async () => {
      vercel.listShape = shape;
      const out = await list();
      expect(out.partial, shape).toBe(false);
      expect(out.partial_reason, shape).toBeNull();
      expect(out.envs).toEqual([
        { id: "env-1", key: "OTHER_ONE", type: "encrypted", visibility: null, target: ["production"], updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toISOString() },
        { id: "env-2", key: "OTHER_TWO", type: "encrypted", visibility: null, target: ALL_TARGETS, updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 2)).toISOString() }
      ]);
      for (const row of out.envs) expect(Object.keys(row).sort(), `${shape}: ingen verdi-felt`).toEqual(["id", "key", "target", "type", "updated_at", "visibility"]);
      expect(JSON.stringify(out), shape).not.toContain("annen-verdi"); // fakens listesvar BÆRER verdien; transporten leser den aldri
    });
  }

  it("`type` og `visibility` fra leverandøren tas med (visibility er null når leverandøren ikke oppgir den: eldre rader)", async () => {
    vercel.withVisibility = true;
    vercel.add("SECRET_ONE", ["production"], "x", "sensitive");
    vercel.add("PLAIN_ONE", ["preview"], "y", "plain");
    const out = await list();
    const by = (key: string) => out.envs.find((e) => e["key"] === key);
    expect(by("SECRET_ONE")).toMatchObject({ type: "sensitive", visibility: "secret" });
    expect(by("PLAIN_ONE")).toMatchObject({ type: "plain", visibility: "config" });
    expect(by("OTHER_ONE")).toMatchObject({ type: "encrypted", visibility: "config" });
    vercel.withVisibility = false;
    expect((await list()).envs.every((e) => e["visibility"] === null)).toBe(true);
  });

  it("target kan være en liste, en enkelt streng eller mangle (egendefinerte miljøer): normaliseres til en liste; tidspunkt som ikke er et tall, ikke er positivt eller ikke er en gyldig dato gir null", async () => {
    vercel.rawListBody = [
      { id: "a", key: "A", type: "plain", value: "", target: "production", updatedAt: 1_700_000_000_000, securityIssues: [] },
      { id: "b", key: "B", type: "plain", value: "", updatedAt: "ikke-et-tall", securityIssues: [] },
      { id: "c", key: "C", type: "plain", value: "", target: ["preview", "development"], updatedAt: 1e300, securityIssues: [] },
      // 0 og negative tall er ikke et brukbart endringstidspunkt (ellers ville «1970-01-01» stå som bevis for når nøkkelen sist ble skrevet)
      { id: "d", key: "D", type: "plain", value: "", updatedAt: 0, securityIssues: [] },
      { id: "e", key: "E", type: "plain", value: "", updatedAt: -5, securityIssues: [] }
    ];
    const out = await list();
    expect(out.envs.map((e) => [e["key"], e["target"], e["updated_at"]])).toEqual([
      ["A", ["production"], "2023-11-14T22:13:20.000Z"], ["B", [], null], ["C", ["preview", "development"], null], ["D", [], null], ["E", [], null]
    ]);
  });

  it("en tom liste (et prosjekt uten variabler) er fullstendig og tom, ikke ulesbar", async () => {
    vercel.rawListBody = [];
    expect(await list()).toEqual({ envs: [], partial: false, partial_reason: null });
    vercel.rawListBody = { envs: [], pagination: { count: 0, next: null, prev: null } };
    expect(await list()).toEqual({ envs: [], partial: false, partial_reason: null });
  });

  it("pagination.next ulik null betyr FLERE sider: listen merkes `partial` (aldri «alt sett»), og de radene som ble lest følger med", async () => {
    vercel.paginationNext = 1_700_000_000_000;
    const out = await list();
    expect(out.partial).toBe(true);
    expect(out.partial_reason).toBe("more_pages");
    expect(out.envs.map((e) => e["key"])).toEqual(["OTHER_ONE", "OTHER_TWO"]);
  });

  it("pagination som ikke er et objekt med `next: null` kan ikke bevise at dette er siste side: partial (fail-lukket)", async () => {
    for (const pagination of [null, "x", 5, {}, { count: 1 }, { count: 1, next: undefined }, { count: 1, next: "1700000000000" }] as unknown[]) {
      vercel.rawListBody = { envs: [], pagination };
      const out = await list();
      expect(out.partial, JSON.stringify(pagination) ?? "undefined").toBe(true);
      expect(out.partial_reason).toBe("more_pages");
    }
  });

  it("hiddenProductionEnvCount > 0 betyr at produksjonsvariabler er skjult for dette tokenet: partial; 0 er fullstendig; alt annet enn 0 (ikke-tall) er partial (fail-lukket)", async () => {
    vercel.listShape = "envs_hidden";
    expect(await list()).toMatchObject({ partial: false, partial_reason: null });
    vercel.hiddenProductionEnvCount = 3;
    expect(await list()).toMatchObject({ partial: true, partial_reason: "hidden_production_envs" });
    for (const hidden of [-1, "0", null, 1.5] as unknown[]) {
      vercel.rawListBody = { envs: [], hiddenProductionEnvCount: hidden };
      expect((await list()).partial, JSON.stringify(hidden)).toBe(true);
    }
  });

  it("fiksrunde 4 (L-C): har svaret BEGGE signaler (flere sider OG skjulte produksjonsvariabler) er `partial_reason` `more_pages` (presedens); er det siste side er den `hidden_production_envs`", async () => {
    // Svarformen {envs, pagination, hiddenProductionEnvCount} er ikke en dokumentert form, men leseren må ikke avhenge av at leverandøren aldri sender begge: presedensen er en del av kontrakten (V13).
    vercel.rawListBody = { envs: [], pagination: { count: 0, next: 1_700_000_000_000, prev: null }, hiddenProductionEnvCount: 2 };
    expect(await list()).toEqual({ envs: [], partial: true, partial_reason: "more_pages" });
    vercel.rawListBody = { envs: [], pagination: { count: 0, next: null, prev: null }, hiddenProductionEnvCount: 2 };
    expect(await list()).toEqual({ envs: [], partial: true, partial_reason: "hidden_production_envs" });
    vercel.rawListBody = { envs: [], pagination: { count: 0, next: null, prev: null }, hiddenProductionEnvCount: 0 };
    expect(await list()).toEqual({ envs: [], partial: false, partial_reason: null });
  });

  it("en ukjent eller ødelagt svarform er ULESBAR (kaster `vercel_env_list_unreadable`), aldri «ingen variabler»", async () => {
    const bad: unknown[] = [
      "tekst", 42, true, {}, { variables: [] }, { envs: "nei" }, { envs: { a: 1 } }, { envs: null }, [1], [null], ["x"], { envs: [42] },
      [{ id: "a" }], [{ key: 7 }], [{ key: "A", target: ["production", 1] }], [{ key: "A", target: { a: 1 } }], { envs: [{ key: "A" }, { nokkel: "B" }] }
    ];
    for (const body of bad) {
      vercel.rawListBody = body;
      await expect(list(), JSON.stringify(body)).rejects.toThrow("vercel_env_list_unreadable");
    }
    // en tom kropp (null etter JSON-parsing) er også ulesbar, ikke en tom liste
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 200 })));
    await expect(list()).rejects.toThrow("vercel_env_list_unreadable");
  });

  it("HTTP-feil er uendret: 404 (ukjent prosjekt) og 403 kaster `vercel_error_<status>`", async () => {
    await expect(list({ project: "prj_ukjent" })).rejects.toThrow("vercel_error_404");
    vercel.failures.set("GET /v10/projects/prj_synthetic/env", 403);
    await expect(list()).rejects.toThrow("vercel_error_403");
  });
});

describe("vercel.upsert_env: lagringstype per mål (M1/L1) - `sensitive` er write-only, `encrypted` er IKKE det", () => {
  it("standard (uten `sensitive`) og `sensitive: true` sender type `sensitive`; `sensitive: false` sender lesbar `plain`; ingen `visibility` sendes, og kroppen har kun de dokumenterte feltene", async () => {
    await upsert({});
    await upsert({ sensitive: true, key: "SECOND_KEY" });
    await upsert({ sensitive: false, key: "THIRD_KEY" });
    expect(vercel.upserts.map((b) => b["type"])).toEqual(["sensitive", "sensitive", "plain"]);
    for (const body of vercel.upserts) expect(Object.keys(body).sort(), "kun key, value, type og target").toEqual(["key", "target", "type", "value"]);
    expect(posts()).toEqual(Array(3).fill("POST /v10/projects/prj_synthetic/env?upsert=true"));
  });

  it("mål: hvert enkelt mål og delmengder sendes uendret med type `sensitive` (dokumentasjonen 2026-08-28 tillater Secret også i Development): ingen avvisning FØR sending, ingen nedgradering", async () => {
    const cases: string[][] = [["production"], ["preview"], ["development"], ["production", "preview"], ["preview", "development"], ["production", "development"], ALL_TARGETS];
    for (const [index, target] of cases.entries()) await upsert({ key: `KEY_${index}`, target });
    expect(vercel.upserts.map((b) => b["target"])).toEqual(cases);
    expect(vercel.upserts.every((b) => b["type"] === "sensitive")).toBe(true);
    await upsert({ key: "DEFAULT_TARGETS" }); // utelatt `target` betyr alle tre
    expect(vercel.upserts.at(-1)).toMatchObject({ type: "sensitive", target: ALL_TARGETS });
  });

  it("nekter leverandøren `sensitive` for et mål (HTTP 400), kastes leverandørens feilkode i klartekst og det gjøres NØYAKTIG ett forsøk: aldri en stille nedgradering til `encrypted`/`plain`", async () => {
    vercel.refuseUpsert = { status: 400, code: "invalid_sensitive_target" };
    await expect(upsert({ target: ["development"] })).rejects.toThrow(/^vercel_error_400:invalid_sensitive_target$/);
    expect(posts()).toHaveLength(1);
    expect(vercel.upserts.map((b) => b["type"])).toEqual(["sensitive"]);
    expect(vercel.envs.find((e) => e.key === "NEW_KEY")).toBeUndefined();
  });

  it("feilkoden fra leverandøren er kun en kode: et trygt tegnsett og en kort lengde, aldri fritekst (leverandørens melding BÆRER den innsendte verdien i denne testen)", async () => {
    let thrown = "";
    for (const code of ["bad code <script>", "x".repeat(61), "", "kode med mellomrom"]) {
      vercel.refuseUpsert = { status: 400, code };
      thrown = await upsert({}).then(() => "", (err: Error) => err.message);
      expect(thrown, JSON.stringify(code)).toBe("vercel_error_400:invalid_code");
    }
    vercel.refuseUpsert = { status: 409, code: "ENV_CONFLICT.v2-x_y" };
    thrown = await upsert({}).then(() => "", (err: Error) => err.message);
    expect(thrown).toBe("vercel_error_409:ENV_CONFLICT.v2-x_y");
    expect(thrown).not.toContain(VALUE);
    // et svar uten lesbar feilkode (ikke-JSON) gir den korte formen uten kode
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>nede</html>", { status: 502 })));
    await expect(upsert({})).rejects.toThrow(/^vercel_error_502$/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "streng" }), { status: 500 })));
    await expect(upsert({})).rejects.toThrow(/^vercel_error_500$/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: 42 } }), { status: 500 })));
    await expect(upsert({})).rejects.toThrow(/^vercel_error_500$/);
  });
});

describe("vercel.upsert_env: `failed[]` i 201-svaret (påkrevd felt) gir en feil med KODER og målnavn - aldri verdier", () => {
  const failure = (over: Record<string, unknown> = {}): unknown => ({
    error: { code: "ENV_CONFLICT", message: `kunne ikke lagre ${VALUE}`, envVarKey: "NEW_KEY", target: ["production", "preview"], value: VALUE, ...over }
  });

  it("en ikke-tom `failed` kaster `vercel_upsert_failed:<kode>:<mål>` (team-regelen «Separate Production Secret Values» kan avvise standardmålene); verken `message` eller `value` fra leverandøren når feilen", async () => {
    vercel.failedOnUpsert = [failure()];
    const message = await upsert({}).then(() => "", (err: Error) => err.message);
    expect(message).toBe("vercel_upsert_failed:ENV_CONFLICT:production+preview");
    expect(message).not.toContain(VALUE);
    expect(message).not.toContain("kunne ikke lagre");
    expect(posts()).toHaveLength(1); // ett forsøk, ingen retry
  });

  it("flere oppføringer (maks 5 vises, resten telles), målet kan være en streng, ukjente mål droppes, målrekkefølgen er kanonisk, og en ødelagt oppføring gir `invalid_code` (feilen forsvinner aldri)", async () => {
    vercel.failedOnUpsert = [
      failure({ code: "A_CODE", target: "development" }), failure({ code: "B_CODE", target: ["development", "production"] }), failure({ code: "C_CODE", target: ["staging"] }),
      failure({ code: "D CODE", target: undefined }), { nope: true }, failure({ code: "G_CODE" }), failure({ code: "H_CODE" })
    ];
    const message = await upsert({}).then(() => "", (err: Error) => err.message);
    expect(message).toBe("vercel_upsert_failed:A_CODE:development,B_CODE:production+development,C_CODE,invalid_code,invalid_code,+2_more");
    expect(message).not.toContain(VALUE);
  });

  it("tom `failed`, manglende `failed` og `created` som liste er alle suksess (etterlesingen avgjør); en `failed` som ikke er en liste er en ulesbar respons (feil), ikke en stille suksess", async () => {
    expect(await upsert({})).toMatchObject({ external_id: "env-3", data: { key: "NEW_KEY", target: ALL_TARGETS } });
    vercel.rawUpsertBody = { created: [{ id: "env-9", key: "K" }], failed: [] };
    expect(await upsert({ key: "K2" })).toMatchObject({ external_id: "env-9" });
    vercel.rawUpsertBody = { created: { id: "env-10", key: "K" } };
    expect(await upsert({ key: "K3" })).toMatchObject({ external_id: "env-10" });
    vercel.rawUpsertBody = { created: { key: "K" }, failed: [] };
    expect(await upsert({ key: "K4" })).toMatchObject({ external_id: "prj_synthetic:K4" });
    for (const failed of ["feil", { error: { code: "X" } }, 7, null]) {
      vercel.rawUpsertBody = { created: [], failed };
      await expect(upsert({ key: "K5" }), JSON.stringify(failed)).rejects.toThrow("vercel_upsert_response_invalid");
    }
  });
});

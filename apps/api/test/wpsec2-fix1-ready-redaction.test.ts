import { afterEach, describe, expect, it, vi } from "vitest";
import { makeReadiness } from "../src/server.ts";

/**
 * WP-SEC2 fiks-runde 1 (review B, L2) + WP-SYSFIX1: `/ready` (og `/health`) er HTTP-synlig og uautentisert. Komponentstatusen er en lukket kode eller klasse, aldri driverens feiltekst (den kan nevne token, vert, port og rollenavn).
 * Token-eksempelet er bygget sammensatt ved kjøring.
 */
const TOKEN = ["gh", "p_"].join("") + "Zx3Qk9Lm2Vb7Nc4Rt8Wy1Hd5Fs6Jg0Pa8TnX";

const failing = async (error: unknown): Promise<string> => {
  const result = await makeReadiness({ database: async () => { throw error; } })();
  expect(result.ready).toBe(false);
  return String(result.checks["database"]);
};

describe("/ready: en feil fra en sonde vises kun som kode eller klasse", () => {
  it("fritekst (også med token, rundt kuttgrensen eller ikke) gir bare klassen", async () => {
    for (const message of [`connect failed ${TOKEN}`, `${"x".repeat(50)} ${TOKEN}`, "connection refused"]) {
      expect(await failing(new Error(message))).toBe("unavailable:error");
    }
  });

  it("system- og databasefeilkoder vises, men aldri vert, port eller rollenavn fra meldingen", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.11.12.13:5432"), { code: "ECONNREFUSED" });
    const role = Object.assign(new Error('password authentication failed for user "jarvis_runtime_role"'), { code: "28P01" });
    expect(await failing(refused)).toBe("unavailable:ECONNREFUSED");
    expect(await failing(role)).toBe("unavailable:28P01");
  });

  it("en kode som ikke er en kort kode (kunne båret innhold) vises ikke", async () => {
    for (const code of ["ECONNREFUSED 10.11.12.13:5432", "role jarvis_runtime_role", "X".repeat(41), "", 28_001]) {
      expect(await failing(Object.assign(new Error("x"), { code }))).toBe("unavailable:error");
    }
    expect(await failing(undefined)).toBe("unavailable:error");
    expect(await failing("ren streng med 10.11.12.13")).toBe("unavailable:error");
  });

  it("sondens egen frist gir `timeout`", async () => {
    const result = await makeReadiness({ database: () => new Promise(() => undefined) }, { timeoutMs: 15 })();
    expect(result.checks["database"]).toBe("unavailable:timeout");
  });
});

describe("sondens feil står i egen logg ved tilstandsskifte (strupet, hemmelighetsskannet), aldri i svaret", () => {
  const capture = (): string[] => {
    const lines: string[] = [];
    const push = (line: unknown): void => { lines.push(String(line)); };
    vi.spyOn(console, "error").mockImplementation(push);
    vi.spyOn(console, "log").mockImplementation(push);
    return lines;
  };
  afterEach(() => vi.restoreAllMocks());

  it("en feil uten kode står i loggen uten token, adresser, porter eller navn; svaret utad er uendret", async () => {
    const lines = capture();
    const message = `Connection terminated unexpectedly for user "jarvis_runtime_role" at db.internal.example:5432 (10.11.12.13), ${TOKEN}`;
    const result = await makeReadiness({ database: async () => { throw new Error(message); } })();
    expect(result).toEqual({ ready: false, checks: { database: "unavailable:error" } });
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!) as Record<string, string>;
    expect(line).toMatchObject({ msg: "readiness_check_failed", check: "database", state: "unavailable:error" });
    expect(line["detail"]).toContain("Connection terminated unexpectedly");
    for (const hidden of ["jarvis_runtime_role", "db.internal.example", "5432", "10.11.12.13", TOKEN]) expect(lines[0]).not.toContain(hidden);
  });

  it.each([
    ["connect ECONNREFUSED 10.11.12.13:5432", ["10.11.12.13", "5432"]],
    ["connect ETIMEDOUT dbhost:6543", ["dbhost", "6543"]],
    ["getaddrinfo ENOTFOUND dbhost", ["dbhost"]],
    ["getaddrinfo EAI_AGAIN db.internal.example", ["db.internal.example"]],
    ["connect ECONNREFUSED ::1:5432", ["::1", "5432"]],
    ["connect ENOENT /var/run/postgresql/.s.PGSQL.5432", ["/var/run", "5432"]],
    ["timeout expired waiting for dbhost:6543", ["dbhost", "6543"]],
    ["server closed the connection, peer fe80::abcd:beef", ["fe80", "abcd:beef"]],
    ["no response from db.internal.example", ["db.internal", "internal.example"]],
    ['no pg_hba.conf entry for host "192.168.1.7", user "owner_x", database "jarvisdb"', ["192.168.1.7", "owner_x", "jarvisdb"]],
    ["passordautentisering feilet for bruker «owner_x»", ["owner_x"]],
    [["postgres", "://owner_x:", "hemmelig", "@dbhost:5432/jarvisdb"].join(""), ["owner_x", "hemmelig", "dbhost", "jarvisdb"]]
  ])("vert, port, rolle og database maskeres: «%s»", async (message, hidden) => {
    const lines = capture();
    await makeReadiness({ database: async () => { throw new Error(message); } })();
    expect(lines).toHaveLength(1);
    for (const value of hidden) expect(lines[0], value).not.toContain(value);
  });

  it("frisk sonde logger ingenting; et skifte logges én gang, vakling strupes i vinduet, og friskmeldingen kommer etterpå", async () => {
    const lines = capture();
    let clock = 1_000_000;
    let broken = false;
    const ready = makeReadiness({ database: async () => { if (broken) throw Object.assign(new Error("the database system is starting up"), { code: "57P03" }); } }, { cacheMs: 0, now: () => clock });
    await ready();
    expect(lines).toEqual([]);
    broken = true;
    await ready();
    await ready();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: "readiness_check_failed", state: "unavailable:57P03", detail: "Error: the database system is starting up" });
    for (const flap of [false, true, false]) {
      broken = flap;
      clock += 5_000;
      await ready();
    }
    expect(lines).toHaveLength(1);
    clock += 30_000;
    await ready();
    await ready();
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toEqual({ msg: "readiness_check_recovered", check: "database" });
  });
});

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RetrievalGuard, consoleViolationSink, validateRetrievedRows, type RetrievalScope, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";

/**
 * WP-MC8b DA2: den rene valideringen FØR retur. Hver test er en mutantmåltavle (se runbook): fjernet sjekk, snudd sammenligning, hoppet over rad N, tom tenant.
 * Syntetiske data; ingen databasen trengs her (DB-beviset med ødelagt RLS ligger i mc8b-*-isolation.test.ts i memory/knowledge/vision).
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const scope = (extra: Partial<RetrievalScope> = {}): RetrievalScope => ({ entry: "test:Entry.read", tenantId: A, ...extra });
const row = (tenant: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ tenant_id: tenant, id: `r-${String(tenant)}`, ...extra });
const fp = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);

afterEach(() => vi.restoreAllMocks());

describe("validateRetrievedRows: tenant", () => {
  it("slipper egne rader gjennom UENDRET (samme objekter, samme rekkefølge) og rapporterer ingenting", () => {
    const rows = [row(A, { n: 1 }), row(A, { n: 2 }), row(A, { n: 3 })];
    const { admitted, violations } = validateRetrievedRows(rows, scope());
    expect(violations).toEqual([]);
    expect(admitted).toHaveLength(3);
    admitted.forEach((r, i) => expect(r).toBe(rows[i])); // identitet, ikke kopi
  });

  it("fjerner en fremmed rad og beholder posisjonene til resten (hopper aldri over feil rad)", () => {
    const rows = [row(A, { n: 0 }), row(B, { n: 1 }), row(A, { n: 2 }), row(B, { n: 3 }), row(A, { n: 4 })];
    const { admitted, violations } = validateRetrievedRows(rows, scope());
    expect(admitted.map((r) => r["n"])).toEqual([0, 2, 4]);
    expect(violations.map((v) => [v.index, v.reason])).toEqual([[1, "tenant_mismatch"], [3, "tenant_mismatch"]]);
  });

  it("er STRENG: store/små bokstaver, ledende/etterfølgende mellomrom og Unicode-varianter er andre tenanter", () => {
    const fullwidthA = String.fromCodePoint(0xff41);
    const nul = String.fromCodePoint(0);
    for (const foreign of ["Tenant-Iso-A", "tenant-iso-a ", " tenant-iso-a", "tenant-iso-a\n", `tenant-iso-a${nul}`, `tenant-iso-${fullwidthA}`, "TENANT-ISO-A"]) {
      const { admitted, violations } = validateRetrievedRows([row(foreign)], scope());
      expect(admitted, JSON.stringify(foreign)).toEqual([]);
      expect(violations[0]?.reason, JSON.stringify(foreign)).toBe("tenant_mismatch");
    }
  });

  it("rader uten tenant (undefined, null, tom streng, tall, objekt, ikke-objekt) avvises som tenant_missing", () => {
    const rows: unknown[] = [{ id: 1 }, row(null), row(""), row(42), row({ x: 1 }), null, undefined, "tekst", 7];
    const { admitted, violations } = validateRetrievedRows(rows, scope());
    expect(admitted).toEqual([]);
    expect(violations).toHaveLength(rows.length);
    expect(new Set(violations.map((v) => v.reason))).toEqual(new Set(["tenant_missing"]));
  });

  it("tom eller ugyldig forespurt tenant avviser ALT (selv rader med tom tenant), som scope_invalid", () => {
    for (const bad of ["", undefined as unknown as string, null as unknown as string, 5 as unknown as string]) {
      const { admitted, violations } = validateRetrievedRows([row(A), row(""), row(B)], scope({ tenantId: bad }));
      expect(admitted, String(bad)).toEqual([]);
      expect(violations.map((v) => v.reason)).toEqual(["scope_invalid", "scope_invalid", "scope_invalid"]);
    }
  });

  it("rapporten har aldri den fremmede tenant-id-en i klartekst, kun et 12-tegns fingeravtrykk, og aldri radinnhold", () => {
    const secretish = "innhold-som-aldri-skal-ut";
    const { violations } = validateRetrievedRows([row(B, { content: secretish })], scope());
    const text = JSON.stringify(violations);
    expect(violations[0]?.foreign_tenant_fingerprint).toBe(fp(B));
    expect(text).not.toContain(B);
    expect(text).not.toContain(secretish);
  });

  it("egendefinert tenantOf brukes (resultatsett med andre kolonnenavn) og feiler lukket når den returnerer noe annet enn en streng", () => {
    const rows = [{ org: A }, { org: B }, { org: undefined }];
    const { admitted, violations } = validateRetrievedRows(rows, scope(), { tenantOf: (r) => r.org });
    expect(admitted).toEqual([{ org: A }]);
    expect(violations.map((v) => v.reason)).toEqual(["tenant_mismatch", "tenant_missing"]);
  });

  it("muterer aldri inndata-listen", () => {
    const rows = [row(A), row(B)];
    const copy = [...rows];
    validateRetrievedRows(rows, scope());
    expect(rows).toEqual(copy);
    expect(rows).toHaveLength(2);
  });
});

describe("validateRetrievedRows: memory space", () => {
  const withSpace = (space: unknown, key: "memory_space_id" | "space" = "memory_space_id") => row(A, { [key]: space });

  it("slipper kun autoriserte spaces gjennom (begge kolonnenavn), avviser resten som space_not_authorized", () => {
    const rows = [withSpace("personal"), withSpace("health"), withSpace("business", "space"), withSpace("home", "space")];
    const { admitted, violations } = validateRetrievedRows(rows, scope({ spaces: ["personal", "business"] }));
    expect(admitted).toEqual([rows[0], rows[2]]);
    expect(violations.map((v) => [v.index, v.reason, v.space])).toEqual([[1, "space_not_authorized", "health"], [3, "space_not_authorized", "home"]]);
  });

  it("tom liste av autoriserte spaces = ingenting er autorisert", () => {
    const { admitted, violations } = validateRetrievedRows([withSpace("personal")], scope({ spaces: [] }));
    expect(admitted).toEqual([]);
    expect(violations[0]?.reason).toBe("space_not_authorized");
  });

  it("uten spaces i scope gjøres ingen space-sjekk (kun tenant)", () => {
    const { admitted } = validateRetrievedRows([withSpace("health"), row(A)], scope());
    expect(admitted).toHaveLength(2);
  });

  it("rad uten space (eller med tom/ikke-streng space) når space kreves = space_missing", () => {
    const rows = [row(A), withSpace(""), withSpace(null), withSpace(3)];
    const { admitted, violations } = validateRetrievedRows(rows, scope({ spaces: ["personal"] }));
    expect(admitted).toEqual([]);
    expect(violations.map((v) => v.reason)).toEqual(["space_missing", "space_missing", "space_missing", "space_missing"]);
  });

  it("en rad med BÅDE memory_space_id og space må ha begge autorisert (motstridende rom avvises)", () => {
    const conflicting = row(A, { memory_space_id: "personal", space: "health" });
    const consistent = row(A, { memory_space_id: "personal", space: "personal" });
    const { admitted, violations } = validateRetrievedRows([conflicting, consistent], scope({ spaces: ["personal"] }));
    expect(admitted).toEqual([consistent]);
    expect(violations[0]).toMatchObject({ index: 0, reason: "space_not_authorized", space: "health" });
  });

  it("en rad med ETT gyldig og ETT manglende/tomt romfelt er space_missing (aldri space_not_authorized, aldri et unntak): alle formene avvises (fiksrunde 2, F9: G04)", () => {
    const rows = [
      row(A, { memory_space_id: "personal", space: "" }),
      row(A, { memory_space_id: "", space: "personal" }),
      row(A, { memory_space_id: "personal", space: null }),
      row(A, { memory_space_id: 7, space: "personal" })
    ];
    const { admitted, violations } = validateRetrievedRows(rows, scope({ spaces: ["personal"] }));
    expect(admitted).toEqual([]);
    expect(violations.map((v) => [v.index, v.reason])).toEqual([[0, "space_missing"], [1, "space_missing"], [2, "space_missing"], [3, "space_missing"]]);
    // kontroll: samme rommet i begge feltene slippes gjennom, og et felt som mangler helt (undefined) er ikke «manglende romfelt»
    const fine = [row(A, { memory_space_id: "personal", space: "personal" }), row(A, { space: "personal" })];
    expect(validateRetrievedRows(fine, scope({ spaces: ["personal"] })).admitted).toEqual(fine);
  });

  it("tenant sjekkes FØR space: en fremmed rad i et autorisert space er fortsatt tenant_mismatch", () => {
    const { violations } = validateRetrievedRows([row(B, { memory_space_id: "personal" })], scope({ spaces: ["personal"] }));
    expect(violations[0]?.reason).toBe("tenant_mismatch");
  });

  it("egendefinert spaceOf brukes", () => {
    const rows = [row(A, { rom: "personal" }), row(A, { rom: "health" })];
    const { admitted } = validateRetrievedRows(rows, scope({ spaces: ["personal"] }), { spaceOf: (r) => r["rom"] });
    expect(admitted).toEqual([rows[0]]);
  });
});

describe("validateRetrievedRows: person", () => {
  it("krever person_id lik forespurt person når scope.person er satt (personscopede innganger)", () => {
    const rows = [row(A, { person_id: "p1" }), row(A, { person_id: "p2" }), row(A), row(A, { person_id: null })];
    const { admitted, violations } = validateRetrievedRows(rows, scope({ person: "p1" }));
    expect(admitted).toEqual([rows[0]]);
    expect(violations.map((v) => v.reason)).toEqual(["person_mismatch", "person_mismatch", "person_mismatch"]);
  });

  it("uten scope.person ignoreres person_id", () => {
    const { admitted } = validateRetrievedRows([row(A, { person_id: "p2" })], scope());
    expect(admitted).toHaveLength(1);
  });
});

describe("RetrievalGuard: rapportering som fail-closed og best-effort", () => {
  const collect = (): { sink: RetrievalViolationSink; reports: Array<{ scope: RetrievalScope; violations: readonly RetrievalViolation[] }> } => {
    const reports: Array<{ scope: RetrievalScope; violations: readonly RetrievalViolation[] }> = [];
    return { reports, sink: { report: (s, v) => void reports.push({ scope: s, violations: v }) } };
  };

  it("kaller sinken NÅR (og bare når) noe ble fjernet, med scope og alle overtredelser", async () => {
    const { sink, reports } = collect();
    const guard = new RetrievalGuard({ sink });
    expect(guard.admit([row(A)], scope())).toHaveLength(1);
    await guard.drain();
    expect(reports).toHaveLength(0);
    expect(guard.admit([row(A), row(B), row(B)], scope({ taskId: "task-1", sessionId: "sess-1" }))).toHaveLength(1);
    await guard.drain();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.violations).toHaveLength(2);
    expect(reports[0]?.scope).toMatchObject({ entry: "test:Entry.read", tenantId: A, taskId: "task-1", sessionId: "sess-1" });
    expect(guard.violations).toBe(2);
  });

  it("raden er borte selv når sinken kaster synkront eller avviser asynkront (aldri en lekkasje, aldri et unntak inn i kallet)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const throwing = new RetrievalGuard({ sink: { report: () => { throw new Error("sink-down-internal-detail"); } } });
    const rejecting = new RetrievalGuard({ sink: { report: () => Promise.reject(new Error("sink-down-internal-detail")) } });
    for (const guard of [throwing, rejecting]) {
      expect(guard.admit([row(B), row(A)], scope()).map((r) => r["tenant_id"])).toEqual([A]);
      await expect(guard.drain()).resolves.toBeUndefined();
    }
    const logged = errors.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("retrieval_violation_report_failed");
    expect(logged).not.toContain("sink-down-internal-detail"); // kun en kode, aldri feilteksten
  });

  it("konsollsinken skriver kun koder/tellere/fingeravtrykk: ingen fremmed tenant-id, ingen innhold, men egen tenant og korrelasjons-id-er", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secretish = "kundens-hemmelige-notat";
    const checked = validateRetrievedRows([row(B, { content: secretish })], scope({ taskId: "task-9", sessionId: "sess-9" }));
    consoleViolationSink.report(scope({ taskId: "task-9", sessionId: "sess-9" }), checked.violations);
    const line = String(errors.mock.calls[0]?.[0]);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed).toMatchObject({ msg: "retrieval_isolation_violation", entry: "test:Entry.read", tenant_id: A, task_id: "task-9", session_id: "sess-9", count: 1, reasons: { tenant_mismatch: 1 }, foreign_tenant_fingerprints: [fp(B)] });
    expect(line).not.toContain(B);
    expect(line).not.toContain(secretish);
  });

  it("konsollsinken teller overtredelsene PER GRUNN (to fremmede rader fra samme tenant og én uten tenant gir tenant_mismatch: 2 og tenant_missing: 1, aldri 1 per grunn)", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const checked = validateRetrievedRows([row(B), { id: "uten-tenant" }, row(B), row(A)], scope());
    expect(checked.violations.map((v) => v.reason)).toEqual(["tenant_mismatch", "tenant_missing", "tenant_mismatch"]);
    consoleViolationSink.report(scope(), checked.violations);
    const parsed = JSON.parse(String(errors.mock.calls[0]?.[0])) as { count: number; reasons: Record<string, number>; foreign_tenant_fingerprints: string[] };
    expect(parsed.count).toBe(3);
    expect(parsed.reasons).toEqual({ tenant_mismatch: 2, tenant_missing: 1 });
    expect(parsed.foreign_tenant_fingerprints).toEqual([fp(B)]); // to rader fra samme fremmede tenant gir ETT fingeravtrykk
  });

  it("standardvakt (ingen sink) logger via konsollsinken og fjerner raden", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    expect(guard.admit([row(B)], scope())).toEqual([]);
    await guard.drain();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain("retrieval_isolation_violation");
  });
});

describe("revisjonssinken (F11: enhetsnivå, uten database)", () => {
  /** Falsk pool som fanger SQL og parametere; ingen database. */
  function fakePool(): { pool: never; inserts: unknown[][] } {
    const inserts: unknown[][] = [];
    const client = {
      query: async (sql: string, params?: unknown[]): Promise<{ rows: never[] }> => {
        if (/INSERT INTO audit_events/.test(sql)) inserts.push(params ?? []);
        return { rows: [] };
      },
      release: (): void => undefined
    };
    return { pool: { connect: async () => client } as never, inserts };
  }
  // Parameterrekkefølgen i writeAudit: 1 tenant, 2 person, 5 type, 6 decision, 7 reason, 11 payload (JSON).
  const P = { tenant: 0, person: 1, type: 4, decision: 5, reason: 6, payload: 10 };

  it("g11/G14/G19: raden er DENY, bærer den FORESPURTE personen og en oppsummering uten rå violations-liste", async () => {
    const { pool, inserts } = fakePool();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = RetrievalGuard.forPool(pool);
    expect(guard.admit([row(B), row(A)], scope({ actorPersonId: "person-asker", taskId: "t-1" }))).toEqual([row(A)]);
    await guard.drain();
    expect(inserts.length).toBe(1);
    const p = inserts[0] as unknown[];
    expect(p[P.tenant]).toBe(A);
    expect(p[P.person]).toBe("person-asker");
    expect(p[P.type]).toBe("retrieval_isolation_violation");
    expect(p[P.decision]).toBe("DENY");
    expect(p[P.reason]).toBe("rows_dropped_before_return");
    const payload = JSON.parse(String(p[P.payload])) as Record<string, unknown>;
    expect(payload["entry"]).toBe("test:Entry.read");
    expect(Object.keys(payload)).not.toContain("violations");
    expect(JSON.stringify(payload)).not.toContain(B);
  });

  it("uten oppgitt person skrives raden som `system`", async () => {
    const { pool, inserts } = fakePool();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = RetrievalGuard.forPool(pool);
    guard.admit([row(B)], scope());
    await guard.drain();
    expect((inserts[0] as unknown[])[P.person]).toBe("system");
  });
});

import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ScopeResolver } from "../src/ports.ts";
import { MAX_PACK_BYTES, registerVersion, type RegisterRequest, type RegisterResult } from "../src/service.ts";
import { inRegistryTx, registryTablesPresent } from "../src/store.ts";
import { MAX_DRAFT_ARRAY, MAX_DRAFT_DEPTH, MAX_DRAFT_NODES, MAX_PACK_CLAIMS, MAX_PACK_SOURCES, draftLimitExceeded } from "../src/validate.ts";
import { claim, companyScope, draftPack, publicSource, type Raw } from "./support/fixtures.ts";
import { T_A, actorOf, startHarness, type Harness } from "./support/harness.ts";
import { uid } from "./support/seed.ts";

/**
 * WP-EX0b fiksrunde 1 (F3): strukturelle grenser for et utkast (kontrolleres FØRST, før hemmelighetsskanning og kompilering, iterativt og med avbrudd ved første brudd), lukkede avvisninger for pakker som ikke lar seg kanonisere,
 * og en `isDriverError` som bare tar databasefeil (SQLSTATE eller en lukket liste Node-koder). Alle avvisninger er `pack_too_large` (med detalj) eller `compile_rejected`: aldri `store_error`, og aldri en kastet feil.
 */
let h: Harness;
beforeAll(async () => {
  h = await startHarness("ex0b-input-limits");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const readText = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;
async function snapshot(tenant: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE tenant_id = $1`, [tenant])).rows[0]?.n);
  out["audit_events"] = Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenant])).rows[0]?.n);
  return out;
}
const withoutAudit = (s: Record<string, number>): Record<string, number> => ({ ...s, audit_events: 0 });
const denialsOf = async (tenant: string): Promise<Array<{ reason: string | null; payload: string }>> =>
  (await h.db.adminPool.query("SELECT reason, payload::text AS payload FROM audit_events WHERE tenant_id = $1 AND type = 'expertise.import_denied' ORDER BY audit_id", [tenant])).rows;

const request = (draft: unknown, over: Partial<RegisterRequest> = {}): RegisterRequest => ({ tenant_id: T_A, draft, ...actorOf(), ...over });
const register = (draft: unknown, over: Partial<RegisterRequest> = {}): Promise<RegisterResult> => registerVersion(h.write, request(draft, over));
const pad = (n: number): string => String(n).padStart(4, "0");

/** Antall JSON-noder (verdier) i en struktur, talt uavhengig av koden som testes (iterativt). */
function countNodes(root: unknown): number {
  let nodes = 0;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    nodes += 1;
    if (Array.isArray(v)) for (const x of v) stack.push(x);
    else if (v !== null && typeof v === "object") for (const x of Object.values(v)) stack.push(x);
  }
  return nodes;
}

/** En struktur med NØYAKTIG `levels` nestede beholdere (lister), uten blader. */
function nested(levels: number, kind: "array" | "object" = "array"): unknown {
  let value: unknown = kind === "array" ? [] : {};
  for (let i = 1; i < levels; i += 1) value = kind === "array" ? [value] : { a: value };
  return value;
}

/** En struktur med NØYAKTIG `total` verdier: en rotliste med beholdere (lister eller objekter) fylt med blader. Roten, hver beholder og hvert blad er hver sin verdi. */
function withNodes(total: number, leaf: () => unknown = () => "x", container: "array" | "object" = "array"): unknown[] {
  const root: unknown[] = [];
  let remaining = total - 1;
  while (remaining > 0) {
    const take = Math.min(remaining - 1, 4000);
    if (container === "array") root.push(Array.from({ length: take }, leaf));
    else {
      const record: Record<string, unknown> = {};
      for (let i = 0; i < take; i += 1) record[`k${i}`] = leaf();
      root.push(record);
    }
    remaining -= take + 1;
  }
  return root;
}

/** Et gyldig utkast med nøyaktig `claims` minimale claims og `sources` kilder (alle claims hviler på den første kilden). */
function sizedDraft(expertId: string, claims: number, sources: number): Raw {
  const d = draftPack({ expert_id: expertId, scope: companyScope(T_A), variant: `sized-${claims}-${sources}` });
  d["sources"] = Array.from({ length: sources }, (_, i) => publicSource(`src-${pad(i + 1)}`));
  d["claims"] = Array.from({ length: claims }, (_, i) => claim(`c-${pad(i + 1)}`, { statement: `S ${i + 1}.`, evidence_refs: ["src-0001"] }));
  d["procedures"] = [];
  d["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-0001"], from_version_id: null }];
  return d;
}

describe("grensene er de samme som databasens og hemmelighetsskannerens (ingen stille avvik)", () => {
  it("MAX_PACK_CLAIMS og MAX_PACK_SOURCES er tallene i CHECK-en expert_versions_counts_ck i migrasjon 190", () => {
    const migration = readText("../../core/src/db/migrations/190_expert_registry.sql");
    const match = /CONSTRAINT expert_versions_counts_ck CHECK \(claim_count BETWEEN 1 AND (\d+) AND source_count BETWEEN 0 AND (\d+)\)/.exec(migration);
    expect(match, "CHECK-en ble ikke funnet i migrasjonsteksten").not.toBeNull();
    expect(Number(match?.[1])).toBe(MAX_PACK_CLAIMS);
    expect(Number(match?.[2])).toBe(MAX_PACK_SOURCES);
    expect([MAX_PACK_CLAIMS, MAX_PACK_SOURCES]).toEqual([5000, 2000]);
  });

  it("dybde- og nodegrensen er hemmelighetsskannerens (samme tall, så skanneren aldri er den som avviser først)", () => {
    const scanner = readText("../../core/src/services/secret-scan-structured.ts");
    expect(Number(/export const STRUCTURED_MAX_DEPTH = (\d+);/.exec(scanner)?.[1])).toBe(MAX_DRAFT_DEPTH);
    expect(Number((/export const STRUCTURED_MAX_NODES = ([\d_]+);/.exec(scanner)?.[1] ?? "").replace(/_/g, ""))).toBe(MAX_DRAFT_NODES);
  });

  it("listegrensen er den høyeste listegrensen i pakkeskjemaet (en gyldig pakke avvises aldri av den, og grensen er ikke løsere enn skjemaet)", () => {
    const schema = readText("../../expertise/src/pack-schema.ts");
    const bounds: number[] = [];
    for (const line of schema.split("\n")) {
      if (line.includes("z.array(")) for (const m of line.matchAll(/\.max\((\d[\d_]*)\)/g)) bounds.push(Number((m[1] ?? "").replace(/_/g, "")));
      if (line.includes("stringSet(")) for (const m of line.matchAll(/max: (\d+)/g)) bounds.push(Number(m[1]));
    }
    expect(bounds.length).toBeGreaterThan(10);
    expect(Math.max(...bounds)).toBe(MAX_PACK_CLAIMS);
    expect(MAX_DRAFT_ARRAY).toBe(Math.max(...bounds));
  });
});

describe("draftLimitExceeded (ren, iterativ, avbrytes ved første brudd)", () => {
  it("et gyldig utkast og alle andre former under grensene gir null", () => {
    expect(draftLimitExceeded(draftPack({ expert_id: "ok" }))).toBeNull();
    for (const value of [null, undefined, 0, "tekst", true, [], {}, [1, 2, 3], { claims: [] }, { claims: "ikke en liste", sources: 5 }]) expect(draftLimitExceeded(value), String(value)).toBeNull();
  });

  it("claims og sources: nøyaktig grensen er greit, ett over er avvist med navnet på listen", () => {
    expect(draftLimitExceeded({ claims: new Array<number>(MAX_PACK_CLAIMS).fill(0) })).toBeNull();
    expect(draftLimitExceeded({ claims: new Array<number>(MAX_PACK_CLAIMS + 1).fill(0) })).toBe("claims");
    expect(draftLimitExceeded({ sources: new Array<number>(MAX_PACK_SOURCES).fill(0) })).toBeNull();
    expect(draftLimitExceeded({ sources: new Array<number>(MAX_PACK_SOURCES + 1).fill(0) })).toBe("sources");
    expect(draftLimitExceeded({ claims: new Array<number>(MAX_PACK_CLAIMS).fill(0), sources: new Array<number>(MAX_PACK_SOURCES).fill(0) })).toBeNull();
  });

  it("en liste: nøyaktig listegrensen er greit, ett over er avvist uten å gå gjennom elementene", () => {
    expect(draftLimitExceeded({ tags: new Array<string>(MAX_DRAFT_ARRAY).fill("a") })).toBeNull();
    expect(draftLimitExceeded({ tags: new Array<string>(MAX_DRAFT_ARRAY + 1).fill("a") })).toBe("array");
    // en sparsom liste med enorm lengde: avvist på lengden alene (ingen iterasjon, ingen minne)
    const huge = new Array<number>(4_000_000_000);
    const started = performance.now();
    expect(draftLimitExceeded({ extra: huge })).toBe("array");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("dybde: nøyaktig skannerens grense er greit, ett nivå til er avvist (lister og objekter)", () => {
    for (const kind of ["array", "object"] as const) {
      expect(draftLimitExceeded(nested(MAX_DRAFT_DEPTH, kind)), kind).toBeNull();
      expect(draftLimitExceeded(nested(MAX_DRAFT_DEPTH + 1, kind)), kind).toBe("depth");
      expect(draftLimitExceeded(nested(100_000, kind)), kind).toBe("depth");
    }
    // dybden regnes fra roten: en beholder på nivå 2 (rot, ekspert, nest) og 62 nivåer nedover ender på nivå 63 (greit), én til gir nivå 64 (avvist)
    expect(draftLimitExceeded({ expert: { nest: nested(MAX_DRAFT_DEPTH - 2) } })).toBeNull();
    expect(draftLimitExceeded({ expert: { nest: nested(MAX_DRAFT_DEPTH - 1) } })).toBe("depth");
  });

  it("noder: nøyaktig grensen er greit og én verdi over er avvist, i lister og i objekter, og alle slags blader teller (strenger, tall, null, boolske)", () => {
    for (const container of ["array", "object"] as const) {
      for (const leaf of [() => "x", () => 7, () => null, () => true]) {
        const atLimit = withNodes(MAX_DRAFT_NODES, leaf, container);
        expect(countNodes(atLimit)).toBe(MAX_DRAFT_NODES);
        expect(draftLimitExceeded(atLimit), `${container} ved taket`).toBeNull();
        const over = withNodes(MAX_DRAFT_NODES + 1, leaf, container);
        expect(countNodes(over)).toBe(MAX_DRAFT_NODES + 1);
        expect(draftLimitExceeded(over), `${container} ett over taket`).toBe("nodes");
      }
    }
  });

  it("binære buffere (typede lister) er blader: indeksene telles ikke som nøkler, og andre ikke-opplistbare verdier er blader", () => {
    expect(draftLimitExceeded({ blob: new Uint8Array(1_000_000), buf: Buffer.alloc(1_000_000), view: new Float64Array(10_000), when: new Date(0), plain: new ArrayBuffer(8), m: new Map([[1, 2]]), s: new Set([1]) })).toBeNull();
  });

  it("kun egne opplistbare strengnøkler telles (som en JSON-uthenting ville sett dem): en Symbol-nøkkel og en ikke-opplistbar egenskap endrer ikke tellingen ved taket", () => {
    const atLimit = withNodes(MAX_DRAFT_NODES, () => "x", "object");
    const last = atLimit[atLimit.length - 1] as Record<string | symbol, unknown>;
    last[Symbol("skjult")] = "x";
    Object.defineProperty(last, "ikke-opplistbar", { value: "x", enumerable: false });
    expect(countNodes(atLimit)).toBe(MAX_DRAFT_NODES);
    expect(draftLimitExceeded(atLimit)).toBeNull();
  });

  it("raske avvisninger: 600 000 noder, en liste på 1 000 000 elementer og dybde 100 000 avvises på under ett sekund hver", () => {
    const cases: Array<[string, unknown, string]> = [
      ["600 000 noder", withNodes(600_000), "nodes"],
      ["en liste på 1 000 000", { claims: [], extra: new Array<string>(1_000_000).fill("x") }, "array"],
      ["dybde 100 000", nested(100_000), "depth"]
    ];
    for (const [name, draft, expected] of cases) {
      const started = performance.now();
      expect(draftLimitExceeded(draft), name).toBe(expected);
      expect(performance.now() - started, name).toBeLessThan(1000);
    }
  });

  it("en struktur som er sykliske eller deler noder går ikke i løkke: nodetaket avbryter", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    expect(draftLimitExceeded(cyclic)).toBe("depth");
    // samme delte liste gjentatt: hver kopi telles på nytt (som en uthenting av strukturen ville gjort)
    const shared = Array.from({ length: 4000 }, () => "x");
    const copies = Math.floor(MAX_DRAFT_NODES / 4001) + 1;
    expect(copies).toBeLessThanOrEqual(MAX_DRAFT_ARRAY);
    expect(draftLimitExceeded(Array.from({ length: copies }, () => shared))).toBe("nodes");
    expect(draftLimitExceeded(Array.from({ length: copies - 2 }, () => shared))).toBeNull();
  });
});

describe("registerVersion: grensene gir lukkede avvisninger, uten at noe skrives", () => {
  const closedRejections: ReadonlyArray<[string, () => unknown, string]> = [
    ["flere claims enn pakken kan ha", () => sizedDraft(uid("lim-claims"), MAX_PACK_CLAIMS + 1, 2), "claims"],
    ["flere kilder enn pakken kan ha", () => sizedDraft(uid("lim-sources"), 3, MAX_PACK_SOURCES + 1), "sources"],
    ["en liste lengre enn noen liste i en pakke", () => ({ ...draftPack({ expert_id: uid("lim-array"), scope: companyScope(T_A) }), extra: new Array<string>(MAX_DRAFT_ARRAY + 1).fill("x") }), "array"],
    ["en liste på 1 000 000 elementer", () => ({ ...draftPack({ expert_id: uid("lim-million"), scope: companyScope(T_A) }), extra: new Array<string>(1_000_000).fill("x") }), "array"],
    ["dybde over skannerens grense (65 nivåer)", () => ({ ...draftPack({ expert_id: uid("lim-depth"), scope: companyScope(T_A) }), nest: nested(65) }), "depth"],
    ["600 000 noder (tall, som skanneren selv teller)", () => ({ ...draftPack({ expert_id: uid("lim-nodes"), scope: companyScope(T_A) }), extra: withNodes(600_000, () => 1) }), "nodes"],
    ["600 000 noder (strenger, som skanneren ikke teller)", () => ({ ...draftPack({ expert_id: uid("lim-nodes-s"), scope: companyScope(T_A) }), extra: withNodes(600_000) }), "nodes"]
  ];

  it.each(closedRejections)("%s: pack_too_large med riktig detalj, dry-run og ekte kjøring likt, ingen rader og én avvisningsrevisjon som ikke er en lagringsfeil", async (_name, build, detail) => {
    const draft = build();
    const before = await snapshot(T_A);
    const started = performance.now();
    const dry = await register(draft, { dry_run: true });
    expect(dry).toMatchObject({ ok: false, code: "pack_too_large", detail, violations: [], security_event: false });
    expect(await snapshot(T_A)).toEqual(before);
    const real = await register(draft);
    expect(real).toEqual(dry);
    expect(performance.now() - started).toBeLessThan(15_000);
    const after = await snapshot(T_A);
    expect(withoutAudit(after)).toEqual(withoutAudit(before));
    expect(after["audit_events"]).toBe((before["audit_events"] ?? 0) + 1);
    const denial = (await denialsOf(T_A)).at(-1);
    expect(denial?.reason).toBe("pack_too_large");
    expect(denial?.payload).not.toContain("store_error");
    expect(JSON.stringify(real)).not.toContain("store_error");
  }, 120_000);

  it("en gyldig pakke med nøyaktig grensen (5000 minimale claims innenfor taket på kanonisk tekst) registreres, og telleren i databasen stemmer", async () => {
    const expert_id = uid("lim-max-claims");
    const result = await register(sizedDraft(expert_id, MAX_PACK_CLAIMS, 2));
    expect(result).toMatchObject({ ok: true, outcome: "registered", plan: { claim_count: MAX_PACK_CLAIMS, source_count: 2 } });
    if (result.ok) expect(result.plan.canonical_bytes).toBeLessThanOrEqual(MAX_PACK_BYTES);
    const rows = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_claims WHERE tenant_id = $1 AND expert_id = $2", [T_A, expert_id]);
    expect(rows.rows[0]?.n).toBe(String(MAX_PACK_CLAIMS));
  }, 120_000);

  it("en gyldig pakke med nøyaktig 2000 kilder registreres, og telleren i databasen stemmer", async () => {
    const expert_id = uid("lim-max-sources");
    const result = await register(sizedDraft(expert_id, 3, MAX_PACK_SOURCES));
    expect(result).toMatchObject({ ok: true, outcome: "registered", plan: { claim_count: 3, source_count: MAX_PACK_SOURCES } });
    const rows = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_sources WHERE tenant_id = $1 AND expert_id = $2", [T_A, expert_id]);
    expect(rows.rows[0]?.n).toBe(String(MAX_PACK_SOURCES));
  }, 120_000);

  it("et utkast med et objekt som ikke lar seg lese (kastende egenskap) gir en lukket invalid_input, ikke en kastet feil og ikke en lagringsfeil", async () => {
    const hostile = { ...draftPack({ expert_id: uid("lim-hostile"), scope: companyScope(T_A) }) };
    Object.defineProperty(hostile, "trap", {
      enumerable: true,
      get() {
        throw new Error("hostile getter");
      }
    });
    const before = await snapshot(T_A);
    const result = await register(hostile);
    expect(result).toMatchObject({ ok: false, code: "invalid_input", detail: "scan_failed" });
    expect(withoutAudit(await snapshot(T_A))).toEqual(withoutAudit(before));
  });
});

describe("pakker som ikke lar seg kanonisere avvises lukket (compile_rejected:canonical)", () => {
  const HIGH = String.fromCharCode(0xd800);
  const LOW = String.fromCharCode(0xdc00);
  const surrogates: ReadonlyArray<[string, string]> = [
    ["et enslig høyt surrogat", `Price ${HIGH} tier.`],
    ["et enslig lavt surrogat", `Price ${LOW} tier.`],
    ["et surrogatpar i feil rekkefølge", `Price ${LOW}${HIGH} tier.`],
    ["et enslig surrogat helt til slutt", `Price tier.${HIGH}`]
  ];

  it.each(surrogates)("%s i en claim: compile_rejected:canonical, dry-run og ekte kjøring likt, ingen rader, og revisjonen bærer compile_rejected (ikke store_error)", async (_name, statement) => {
    const draft = draftPack({ expert_id: uid("lim-surrogate"), scope: companyScope(T_A) });
    (draft["claims"] as Raw[])[0] = claim("c-001", { statement });
    const before = await snapshot(T_A);
    const dry = await register(draft, { dry_run: true });
    expect(dry).toMatchObject({ ok: false, code: "compile_rejected", detail: "canonical" });
    expect(await snapshot(T_A)).toEqual(before);
    const real = await register(draft);
    expect(real).toEqual(dry);
    const after = await snapshot(T_A);
    expect(withoutAudit(after)).toEqual(withoutAudit(before));
    expect(after["audit_events"]).toBe((before["audit_events"] ?? 0) + 1);
    const denial = (await denialsOf(T_A)).at(-1);
    expect(denial?.reason).toBe("compile_rejected");
    expect(JSON.stringify(real)).not.toContain("store_error");
  });

  it("det samme gjelder tittelen (et annet tekstfelt), og et gyldig par (emoji) og vanlig tekst registreres fortsatt", async () => {
    const titled = draftPack({ expert_id: uid("lim-surrogate-title"), scope: companyScope(T_A) });
    (titled["expert"] as Raw)["title"] = `Pricing ${HIGH}`;
    expect(await register(titled)).toMatchObject({ ok: false, code: "compile_rejected", detail: "canonical" });
    const valid = draftPack({ expert_id: uid("lim-pair"), scope: companyScope(T_A) });
    (valid["claims"] as Raw[])[0] = claim("c-001", { statement: `Price ${String.fromCodePoint(0x1f4b0)} tier, caf${String.fromCharCode(0x65, 0x301)}.` });
    expect(await register(valid)).toMatchObject({ ok: true, outcome: "registered" });
  });
});

describe("databasefeil eller ikke: hver av de tre fangstene gir en lukket kode for en databasefeil og kaster alt annet videre uendret", () => {
  /** En feil fra et bibliotek som bærer en `code`-streng av egen art, og en databasefeil (SQLSTATE fra serveren). */
  const libraryError = (): Error => Object.assign(new Error("library failure"), { code: "lone_surrogate" });
  const connectionError = (): Error => Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
  const failingPool = (error: Error): pg.Pool => ({ connect: async () => Promise.reject(error), query: async () => Promise.reject(error) }) as unknown as pg.Pool;
  const failingScopes = (error: Error): ScopeResolver => ({ resolve: async () => Promise.reject(error), routerCallerFor: async () => Promise.reject(error) });

  it("inRegistryTx: en databasefeil blir en lukket store_error med SQLSTATE som detalj; en feil med en annen kode kastes uendret", async () => {
    const library = libraryError();
    await expect(inRegistryTx(failingPool(library), T_A, ["business"], async () => 1)).rejects.toBe(library);
    const closed = await inRegistryTx(failingPool(connectionError()), T_A, ["business"], async () => 1).catch((e: unknown) => e);
    expect(closed).toMatchObject({ name: "RegistryError", code: "store_error", detail: "57p01" });
    expect(String((closed as Error).message)).not.toContain("administrator");
  });

  it("registryTablesPresent: det samme (tilkoblingsfeil lukkes, en bibliotekfeil kastes uendret)", async () => {
    const library = libraryError();
    await expect(registryTablesPresent(failingPool(library))).rejects.toBe(library);
    const closed = await registryTablesPresent(failingPool(connectionError())).catch((e: unknown) => e);
    expect(closed).toMatchObject({ name: "RegistryError", code: "store_error", detail: "57p01" });
  });

  it("registerVersion: en feil fra scope-oppslaget (utenfor transaksjonen) følger samme regel, og ingenting er skrevet", async () => {
    const draft = draftPack({ expert_id: uid("lim-driver"), scope: companyScope(T_A) });
    const before = await snapshot(T_A);
    const library = libraryError();
    await expect(registerVersion({ ...h.write, scopes: failingScopes(library) }, request(draft))).rejects.toBe(library);
    expect(await register(draft, { dry_run: true }), "kontroll: utkastet er gyldig").toMatchObject({ ok: true, outcome: "would_register" });
    const closed = await registerVersion({ ...h.write, scopes: failingScopes(connectionError()) }, request(draft));
    expect(closed).toMatchObject({ ok: false, code: "store_error", detail: "57p01" });
    expect(withoutAudit(await snapshot(T_A))).toEqual(withoutAudit(before));
  });
});

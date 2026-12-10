import { describe, expect, it } from "vitest";
import { CI_EVENT_CATALOG, CI_MAX_ARRAY_LENGTH, CI_MAX_ISSUES, ciEventEntry, parseCiEvent, parseCiEventFromEnvelope, type CiEventSchemaEntry } from "../src/learning-events.ts";
import { validView } from "./wpci0-fixtures.ts";

/**
 * WP-CI0 fiks-runde 1 (L3): AVGRENSEDE FUNNLISTER OG LISTER SOM ALDRI PARSES I SIN HELHET. Reviewen målte at 200 000 ugyldige refs ga 400 001 funn på 0,8 s (Zod parser alle elementer også etter `max`). Nå kuttes funnlisten på `CI_MAX_ISSUES` (50), og en liste
 * lengre enn katalogens lengste (`CI_MAX_ARRAY_LENGTH`, 100) i et DEKLARERT felt avvises med `too_big` FØR Zod ser elementene: en teller-proxy på listen viser at ikke ett element leses.
 */
const schemaEntries = (): CiEventSchemaEntry[] => CI_EVENT_CATALOG.filter((e): e is CiEventSchemaEntry => e.kind === "schema");
const BAD_REF = "a b";
const GOOD_REF = (i: number): string => `source:s-${i}`;

/** En liste (eller et objekt) i en teller-proxy: `reads` teller elementtilgangene, `lengthReads` leser av `length`. */
function counted<T extends object>(target: T): { proxy: T; counts: { elements: number; length: number } } {
  const counts = { elements: 0, length: 0 };
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) counts.elements += 1;
      if (prop === "length") counts.length += 1;
      return Reflect.get(t, prop, receiver);
    }
  });
  return { proxy, counts };
}

const dd = (source_refs: unknown): Record<string, unknown> => ({ ...validView("DataDeletionRequired"), source_refs });
const metric = (name: unknown = "task_success"): Record<string, unknown> => ({ name, value: 0.5, n: 10, uncertainty: 0.1 });
const ec = (metrics: unknown): Record<string, unknown> => ({ ...validView("EvaluationCompleted"), metrics });
const issuesOf = (type: string, input: unknown): Array<{ path: string; code: string }> => {
  const r = parseCiEvent(type, input);
  if (r.ok) throw new Error(`forventet avvisning, fikk ok for ${type}`);
  return r.issues.map((i) => ({ path: i.path, code: i.code }));
};

/** Alle `ZodArray`-tak i et skjema (leser Zods `_def`; effekt, valgfri, nullable, objekt, union og liste følges). */
function arrayCaps(schema: unknown, found: Array<number | null> = []): Array<number | null> {
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (def === undefined) return found;
  const typeName = def["typeName"];
  if (typeName === "ZodArray") {
    const max = def["maxLength"] as { value: number } | null | undefined;
    found.push(max === null || max === undefined ? null : max.value);
    arrayCaps(def["type"], found);
  } else if (typeName === "ZodObject") {
    for (const child of Object.values((def["shape"] as () => Record<string, unknown>)())) arrayCaps(child, found);
  } else if (typeName === "ZodEffects") arrayCaps(def["schema"], found);
  else if (typeName === "ZodOptional" || typeName === "ZodNullable") arrayCaps(def["innerType"], found);
  else if (typeName === "ZodUnion") for (const option of def["options"] as unknown[]) arrayCaps(option, found);
  return found;
}

describe("L3: grensene er pinnet og følger katalogens skjemaer (ingen lovlig liste avvises av forkontrollen)", () => {
  it("CI_MAX_ISSUES er 50 og CI_MAX_ARRAY_LENGTH er katalogens LENGSTE listetak (100): ingen skjemaliste har et høyere tak, og alle har et", () => {
    expect(CI_MAX_ISSUES).toBe(50);
    expect(CI_MAX_ARRAY_LENGTH).toBe(100);
    const caps = schemaEntries().flatMap((e) => arrayCaps(e.schema));
    expect(caps.every((cap) => typeof cap === "number"), "hver liste har et tak").toBe(true);
    expect((caps as number[]).sort((a, b) => a - b)).toEqual([10, 20, 32, 50, 100]);
    expect(Math.max(...(caps as number[]))).toBe(CI_MAX_ARRAY_LENGTH);
  });
});

describe("L3: funnlisten avkortes på CI_MAX_ISSUES", () => {
  it("100 ugyldige refs (under listetaket) gir nøyaktig 50 funn av de 200 Zod ville gitt, i rekkefølge, uten verdier", () => {
    const input = dd(Array.from({ length: 100 }, () => BAD_REF));
    const raw = (ciEventEntry("DataDeletionRequired") as CiEventSchemaEntry).schema.safeParse(input);
    expect(raw.success).toBe(false);
    if (raw.success) return;
    expect(raw.error.issues.length).toBe(200);
    const r = parseCiEvent("DataDeletionRequired", input);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues).toHaveLength(CI_MAX_ISSUES);
    expect(r.issues.every((i) => /^source_refs\.\d+$/.test(i.path))).toBe(true);
    expect(r.issues[0]?.path).toBe("source_refs.0");
    expect(r.issues[CI_MAX_ISSUES - 1]?.path).toBe(`source_refs.${CI_MAX_ISSUES / 2 - 1}`);
    expect(JSON.stringify(r)).not.toContain(BAD_REF);
  });

  it("under taket avkortes ingenting: 3 ugyldige refs gir alle 6 funn, og nøyaktig 25 ugyldige (50 funn) gir 50", () => {
    expect(issuesOf("DataDeletionRequired", dd([BAD_REF, BAD_REF, BAD_REF]))).toHaveLength(6);
    expect(issuesOf("DataDeletionRequired", dd(Array.from({ length: 25 }, () => BAD_REF)))).toHaveLength(CI_MAX_ISSUES);
    expect(issuesOf("DataDeletionRequired", dd(Array.from({ length: 24 }, () => BAD_REF)))).toHaveLength(CI_MAX_ISSUES - 2);
    expect(issuesOf("DataDeletionRequired", dd(Array.from({ length: 26 }, () => BAD_REF)))).toHaveLength(CI_MAX_ISSUES);
  });

  it("5 000 ekstra nøkler på en PRODUSERT (strict) type gir høyst 50 funn, alle unrecognized_key med trygge feltnavn", () => {
    const produced = schemaEntries().find((e) => e.role === "produced") as CiEventSchemaEntry;
    const input: Record<string, unknown> = { ...validView(produced.type) };
    for (let i = 0; i < 5000; i += 1) input[`extra_${i}`] = i;
    const issues = issuesOf(produced.type, input);
    expect(issues).toHaveLength(CI_MAX_ISSUES);
    expect(issues.every((i) => i.code === "unrecognized_key" && /^extra_\d+$/.test(i.path))).toBe(true);
    // Et feltnavn som ikke ser ut som et feltnavn navngis aldri (heller ikke i den avkortede listen).
    const odd: Record<string, unknown> = { ...validView(produced.type) };
    for (let i = 0; i < 80; i += 1) odd[`Ugyldig navn ${i}`] = i;
    const oddIssues = issuesOf(produced.type, odd);
    expect(oddIssues).toHaveLength(CI_MAX_ISSUES);
    expect(oddIssues.every((i) => i.path === "(ukjent felt)" && i.code === "unrecognized_key")).toBe(true);
  });

  it("funn av ulike slag deler SAMME tak (ikke 50 av hvert slag): to funn på en ugyldig ref pluss 60 ukjente felt gir 50 totalt, og de ekte funnene kommer først", () => {
    const produced = schemaEntries().find((e) => e.role === "produced") as CiEventSchemaEntry;
    const input: Record<string, unknown> = { ...validView(produced.type), dedupe_key: BAD_REF };
    for (let i = 0; i < 60; i += 1) input[`extra_${i}`] = i;
    const issues = issuesOf(produced.type, input);
    expect(issues).toHaveLength(CI_MAX_ISSUES);
    expect(issues.some((i) => i.path === "dedupe_key")).toBe(true);
  });
});

describe("L3: en liste lengre enn katalogens lengste i et deklarert felt avvises FØR Zod ser elementene", () => {
  it("200 000 ugyldige elementer: ett funn (source_refs: too_big) på under 500 ms", () => {
    const big = Array.from({ length: 200_000 }, () => BAD_REF);
    const t0 = performance.now();
    const issues = issuesOf("DataDeletionRequired", dd(big));
    const ms = performance.now() - t0;
    expect(issues).toEqual([{ path: "source_refs", code: "too_big" }]);
    expect(ms).toBeLessThan(500);
  });

  it("en teller-proxy viser at ikke ett element leses (bare length), også med 200 000 gyldige elementer", () => {
    for (const make of [() => BAD_REF, GOOD_REF] as Array<(i: number) => string>) {
      const { proxy, counts } = counted(Array.from({ length: 200_000 }, (_, i) => make(i)));
      const r = parseCiEvent("DataDeletionRequired", dd(proxy));
      expect(r).toEqual({ ok: false, issues: [{ path: "source_refs", code: "too_big" }] });
      expect(counts.elements).toBe(0);
      expect(counts.length).toBeGreaterThan(0);
    }
  });

  it("grensen er skarp: 100 gyldige refs godtas, 101 avvises med too_big (forkontrollen), 100 ugyldige kuttes på 50 funn", () => {
    expect(parseCiEvent("DataDeletionRequired", dd(Array.from({ length: 100 }, (_, i) => GOOD_REF(i)))).ok).toBe(true);
    expect(parseCiEvent("DataDeletionRequired", dd(Array.from({ length: 99 }, (_, i) => GOOD_REF(i)))).ok).toBe(true);
    const over = counted(Array.from({ length: 101 }, (_, i) => GOOD_REF(i)));
    expect(parseCiEvent("DataDeletionRequired", dd(over.proxy))).toEqual({ ok: false, issues: [{ path: "source_refs", code: "too_big" }] });
    expect(over.counts.elements).toBe(0);
    const under = counted(Array.from({ length: 100 }, (_, i) => GOOD_REF(i)));
    expect(parseCiEvent("DataDeletionRequired", dd(under.proxy)).ok).toBe(true);
    expect(under.counts.elements).toBeGreaterThan(0);
  });

  it("listetak under 100 gjelder fortsatt (Zod): 51 diagnoserefs, 21 evalbestillingsrefs og 33 metrikker avvises med too_big på feltets sti, 50, 20 og 32 godtas", () => {
    const refsOf = (n: number): string[] => Array.from({ length: n }, (_, i) => GOOD_REF(i));
    const bundle = (n: number): Record<string, unknown> => ({ ...validView("DiagnosticBundleReady"), evidence_refs: refsOf(n) });
    const request = (n: number): Record<string, unknown> => ({ ...validView("EvalRequested"), evidence_refs: refsOf(n) });
    expect(parseCiEvent("DiagnosticBundleReady", bundle(50)).ok).toBe(true);
    expect(issuesOf("DiagnosticBundleReady", bundle(51))).toEqual([{ path: "evidence_refs", code: "too_big" }]);
    expect(parseCiEvent("EvalRequested", request(20)).ok).toBe(true);
    expect(issuesOf("EvalRequested", request(21))).toEqual([{ path: "evidence_refs", code: "too_big" }]);
    expect(parseCiEvent("EvaluationCompleted", ec(Array.from({ length: 32 }, () => metric()))).ok).toBe(true);
    expect(issuesOf("EvaluationCompleted", ec(Array.from({ length: 33 }, () => metric())))).toEqual([{ path: "metrics", code: "too_big" }]);
  });

  it("en lang liste i et UDEKLARERT ekstra felt på en mottatt type leses aldri (ingen forkontroll, ingen feil): ok med feltnavnet i extra_keys", () => {
    const { proxy, counts } = counted(Array.from({ length: 200_000 }, () => BAD_REF));
    const r = parseCiEvent("TaskCompleted", { ...validView("TaskCompleted"), extra_list: proxy });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.extra_keys).toEqual(["extra_list"]);
    expect(counts.elements).toBe(0);
  });

  it("en lang liste NØSTET i et deklarert felt finnes også, med feltets sti; et nøstet feltnavn som ikke ser ut som et feltnavn navngis aldri", () => {
    const big = Array.from({ length: 200_000 }, () => "x");
    expect(issuesOf("EvaluationCompleted", ec([metric(big)]))).toEqual([{ path: "metrics.0.name", code: "too_big" }]);
    // Flere nøstede lister gir stiene i sortert rekkefølge (ikke LIFO-rekkefølgen forkontrollen gikk dem i).
    expect(issuesOf("EvaluationCompleted", ec([metric(big), metric(), metric(big)]))).toEqual([
      { path: "metrics.0.name", code: "too_big" },
      { path: "metrics.2.name", code: "too_big" }
    ]);
    const odd = { ...metric(), "Åpen nøkkel": big };
    const r = parseCiEvent("EvaluationCompleted", ec([odd]));
    expect(r).toEqual({ ok: false, issues: [{ path: "metrics.0.(ukjent felt)", code: "too_big" }] });
    expect(JSON.stringify(r)).not.toContain("Åpen");
  });

  it("forkontrollen er avgrenset: de funne stiene kuttes på 50, dybden er 4 (liste på nivå 4 finnes, nivå 5 ikke), og noder telles (en million noder leses ikke)", () => {
    // 100 metrikker (taket for metrics er 32, men forkontrollen går bare etter lister over 100), hver med en for lang liste: 100 mulige stier, 50 rapportert.
    const many = Array.from({ length: 100 }, () => metric(Array.from({ length: 101 }, () => "x")));
    const capped = issuesOf("EvaluationCompleted", ec(many));
    expect(capped).toHaveLength(CI_MAX_ISSUES);
    expect(capped.every((i) => i.code === "too_big" && /^metrics\.\d+\.name$/.test(i.path))).toBe(true);
    // Dybde: source_refs er nivå 1; en liste på nivå 4 (source_refs.0.0.0) finnes, en på nivå 5 gjør ikke.
    const big = Array.from({ length: 101 }, () => "x");
    expect(issuesOf("DataDeletionRequired", dd([[big]]))).toEqual([{ path: "source_refs.0.0", code: "too_big" }]);
    expect(issuesOf("DataDeletionRequired", dd([[[big]]]))).toEqual([{ path: "source_refs.0.0.0", code: "too_big" }]);
    const level5 = issuesOf("DataDeletionRequired", dd([[[[big]]]]));
    expect(level5.some((i) => i.code === "too_big" && i.path.startsWith("source_refs.0.0.0.0"))).toBe(false);
    // Det samme for objekter: et objekt på nivå 3 gås etter (listen under det finnes), et objekt på nivå 4 gjør ikke (listen under det er nivå 5).
    expect(issuesOf("DataDeletionRequired", dd([[{ xyz: big }]]))).toEqual([{ path: "source_refs.0.0.xyz", code: "too_big" }]);
    expect(issuesOf("DataDeletionRequired", dd([[[{ xyz: big }]]])).some((i) => i.code === "too_big")).toBe(false);
    // Alle nøklene i et lite objekt gås etter (ikke bare de første).
    expect(issuesOf("DataDeletionRequired", dd([[{ aaa: 1, bbb: 2, ccc: 3, ddd: 4, eee: big }]]))).toEqual([{ path: "source_refs.0.0.eee", code: "too_big" }]);
    // Nodebudsjett: 100 x 100 x (teller-proxy med 100 elementer) = én million noder; bare en brøkdel leses.
    let reads = 0;
    const leaf = (): number[] => new Proxy(Array.from({ length: 100 }, () => 1), { get(t, p, r) { if (typeof p === "string" && /^\d+$/.test(p)) reads += 1; return Reflect.get(t, p, r); } });
    const tree = Array.from({ length: 100 }, () => Array.from({ length: 100 }, leaf));
    const t0 = performance.now();
    const r = parseCiEvent("DataDeletionRequired", dd(tree));
    expect(r.ok).toBe(false);
    expect(reads).toBeLessThan(5000);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("forkontrollen endrer ikke avvisningene for annet enn lister: ikke-objekter, null/tall/streng/objekt i deklarerte felt og et stort objekt får Zods egne funn (invalid_type), og et objekt med over tusen nøkler gås ikke etter i sømmene", () => {
    for (const bad of [null, undefined, 5, "x", [], true]) expect(issuesOf("DataDeletionRequired", bad), String(bad)).toEqual([{ path: "", code: "invalid_type" }]);
    const view = validView("DataDeletionRequired");
    for (const bad of [null, 5, {}, true, []]) expect(issuesOf("DataDeletionRequired", { ...view, policy_ref: bad }), JSON.stringify(bad)).toEqual([{ path: "policy_ref", code: "invalid_type" }]);
    // En streng som ikke er en gyldig ref gir Zods egne funn (to: alfabetet og den egendefinerte), ikke forkontrollens too_big.
    expect(issuesOf("DataDeletionRequired", { ...view, policy_ref: BAD_REF }).every((i) => i.path === "policy_ref" && i.code !== "too_big")).toBe(true);
    const wide: Record<string, unknown> = { tenant_id: "tenant-1" };
    for (let i = 0; i < 5000; i += 1) wide[`k${i}`] = i;
    let keyReads = 0;
    const proxy = new Proxy(wide, { get(t, p, r) { if (typeof p === "string" && /^k\d+$/.test(p)) keyReads += 1; return Reflect.get(t, p, r); } });
    const issues = issuesOf("DataDeletionRequired", { ...view, scope: proxy });
    expect(issues).toHaveLength(CI_MAX_ISSUES);
    expect(issues.every((i) => i.code === "unrecognized_key")).toBe(true);
    expect(keyReads).toBe(0);
    // Et lite objekt (under tusen nøkler) gås derimot etter: de nøstede nøklene leses.
    const small: Record<string, unknown> = { tenant_id: "tenant-1" };
    for (let i = 0; i < 20; i += 1) small[`k${i}`] = i;
    keyReads = 0;
    const smallProxy = new Proxy(small, { get(t, p, r) { if (typeof p === "string" && /^k\d+$/.test(p)) keyReads += 1; return Reflect.get(t, p, r); } });
    expect(issuesOf("DataDeletionRequired", { ...view, scope: smallProxy }).length).toBeGreaterThan(0);
    expect(keyReads).toBeGreaterThanOrEqual(20);
  });

  it("en dypt nøstet liste (100 000 nivåer) gir ok:false uten å kaste og uten å bruke stakken", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    const r = parseCiEvent("DataDeletionRequired", dd(deep));
    expect(r.ok).toBe(false);
    const nested = parseCiEvent("DataDeletionRequired", dd([deep]));
    expect(nested.ok).toBe(false);
  });

  it("fiendtlige lister: en proxy hvis length kaster gir unreadable_input uten å kaste og uten å gjengi meldingen", () => {
    const hostile = new Proxy([] as string[], { get(t, p, r) { if (p === "length") throw new Error("hemmelig"); return Reflect.get(t, p, r); } });
    let r: ReturnType<typeof parseCiEvent> | undefined;
    expect(() => { r = parseCiEvent("DataDeletionRequired", dd(hostile)); }).not.toThrow();
    expect(r).toEqual({ ok: false, issues: [{ path: "", code: "unreadable_input" }] });
    expect(JSON.stringify(r)).not.toContain("hemmelig");
  });
});

describe("L3: konvolutt-veien kopierer ikke en for lang liste og avviser den på samme måte", () => {
  const envelope = (type: string, payload: Record<string, unknown>): Record<string, unknown> => ({
    event_id: "3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
    event_type: type,
    payload_schema_version: "1.0.0",
    trace_id: "0af7651916cd43dd8448eb211c80319c",
    tenant_id: "tenant-1",
    memory_space_id: "business",
    actor_ref: "user:u-1",
    occurred_at: "2026-12-03T10:00:00.000Z",
    dedupe_key: "task-1:deleted",
    payload
  });
  const scoped = (i: number): { kind: string; id: string } => ({ kind: "source", id: `s-${i}` });

  it("200 000 {kind,id}-refs i en konvolutt: too_big på source_refs, ingen element leses, og under to hundre millisekunder", () => {
    const { proxy, counts } = counted(Array.from({ length: 200_000 }, (_, i) => scoped(i)));
    const t0 = performance.now();
    const r = parseCiEventFromEnvelope(envelope("DataDeletionRequired", { source_refs: proxy }));
    expect(r).toEqual({ ok: false, issues: [{ path: "source_refs", code: "too_big" }] });
    expect(counts.elements).toBe(0);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("under taket normaliseres {kind,id} fortsatt til kind:id: 100 refs godtas, 101 avvises", () => {
    // Minst én av frist og policy-ref er påkrevd av selve typen.
    const withPolicy = (source_refs: unknown): Record<string, unknown> => envelope("DataDeletionRequired", { source_refs, policy_ref: "policy:erasure-1" });
    const ok = parseCiEventFromEnvelope(withPolicy(Array.from({ length: 100 }, (_, i) => scoped(i))));
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    if (ok.ok) expect((ok.view["source_refs"] as string[])[3]).toBe("source:s-3");
    const over = parseCiEventFromEnvelope(withPolicy(Array.from({ length: 101 }, (_, i) => scoped(i))));
    expect(over).toEqual({ ok: false, issues: [{ path: "source_refs", code: "too_big" }] });
  });
});

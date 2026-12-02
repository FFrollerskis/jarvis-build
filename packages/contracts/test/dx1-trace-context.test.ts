import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { scheduledRunCorrelation } from "../src/run-correlation.ts";
import {
  CORRELATION_ID_FORMAT,
  DEFAULT_TRACE_FLAGS,
  SPAN_ID_FORMAT,
  TRACE_FLAGS_FORMAT,
  TRACE_ID_FORMAT,
  TraceContextError,
  childSpan,
  formatTraceparent,
  isSpanId,
  isTraceFlags,
  isTraceId,
  legacySpanToW3c,
  legacyTraceToW3c,
  newSpanId,
  newTraceId,
  parseTraceparent,
  runCorrelationToContext,
  type RandomSource
} from "../src/trace-context.ts";

/**
 * WP-DX1a K2: sporings-ID i W3C Trace Context-format uten SDK. Egenskapstestene bruker en PRNG med FAST SEED (mulberry32, ingen ny avhengighet), så et brudd er reproduserbart.
 * Eksempelheaderen under er fra W3C Trace Context-standarden (offentlig eksempel, ingen ekte ID).
 */
const W3C_EXAMPLE = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

function seeded(seed: number): RandomSource {
  let a = seed >>> 0;
  return (size) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
    }
    return out;
  };
}

const thrownReason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof TraceContextError) return e.reason;
    throw e;
  }
  return "no_throw";
};

describe("newTraceId / newSpanId", () => {
  it("gir 32 / 16 små heksadesimale tegn, aldri alle-null (standardkilden er node:crypto)", () => {
    for (let i = 0; i < 200; i += 1) {
      const t = newTraceId();
      const s = newSpanId();
      expect(t).toMatch(/^[0-9a-f]{32}$/);
      expect(s).toMatch(/^[0-9a-f]{16}$/);
      expect(t).not.toBe("0".repeat(32));
      expect(s).not.toBe("0".repeat(16));
    }
  });

  it("er unike: 5000 trekk med fast seed gir 5000 ulike trace_id og 5000 ulike span_id", () => {
    const random = seeded(20261201);
    const traces = new Set<string>();
    const spans = new Set<string>();
    for (let i = 0; i < 5000; i += 1) {
      traces.add(newTraceId(random));
      spans.add(newSpanId(random));
    }
    expect(traces.size).toBe(5000);
    expect(spans.size).toBe(5000);
  });

  it("en kilde som først gir alle-null trekkes på nytt; en kilde som kun gir null er en feil (aldri en ugyldig ID)", () => {
    let calls = 0;
    const zeroThenReal: RandomSource = (size) => {
      calls += 1;
      return calls === 1 ? new Uint8Array(size) : new Uint8Array(size).fill(0xab);
    };
    expect(newTraceId(zeroThenReal)).toBe("ab".repeat(16));
    calls = 0;
    expect(newSpanId(zeroThenReal)).toBe("ab".repeat(8));
    expect(thrownReason(() => newTraceId((size) => new Uint8Array(size)))).toBe("random_source_all_zero");
    expect(thrownReason(() => newSpanId((size) => new Uint8Array(size)))).toBe("random_source_all_zero");
  });

  it("en kilde med feil lengde eller feil type avvises", () => {
    expect(thrownReason(() => newTraceId(() => new Uint8Array(15).fill(1)))).toBe("random_source_invalid");
    expect(thrownReason(() => newTraceId(() => new Uint8Array(17).fill(1)))).toBe("random_source_invalid");
    expect(thrownReason(() => newSpanId(() => new Uint8Array(7).fill(1)))).toBe("random_source_invalid");
    expect(thrownReason(() => newSpanId((() => "abcdefgh") as unknown as RandomSource))).toBe("random_source_invalid");
  });

  it("alle-null med ett byte satt er gyldig (grensen er nøyaktig alle-null)", () => {
    const one = (size: number): Uint8Array => {
      const b = new Uint8Array(size);
      b[size - 1] = 1;
      return b;
    };
    expect(newTraceId(one)).toBe(`${"0".repeat(31)}1`);
    expect(newSpanId(one)).toBe(`${"0".repeat(15)}1`);
  });
});

describe("formatPredicates", () => {
  it("isTraceId/isSpanId/isTraceFlags: format og alle-null", () => {
    expect(isTraceId("0af7651916cd43dd8448eb211c80319c")).toBe(true);
    expect(isTraceId("0".repeat(32))).toBe(false);
    expect(isTraceId("0AF7651916CD43DD8448EB211C80319C")).toBe(false);
    expect(isTraceId("0af7651916cd43dd8448eb211c80319")).toBe(false);
    expect(isTraceId("0af7651916cd43dd8448eb211c80319cc")).toBe(false);
    expect(isTraceId("0af7651916cd43dd8448eb211c80319g")).toBe(false);
    expect(isTraceId(undefined)).toBe(false);
    expect(isSpanId("b7ad6b7169203331")).toBe(true);
    expect(isSpanId("0".repeat(16))).toBe(false);
    expect(isSpanId("B7AD6B7169203331")).toBe(false);
    expect(isSpanId("b7ad6b716920333")).toBe(false);
    expect(isTraceFlags("01")).toBe(true);
    expect(isTraceFlags("ff")).toBe(true);
    expect(isTraceFlags("1")).toBe(false);
    expect(isTraceFlags("0F")).toBe(false);
    expect(isTraceFlags("001")).toBe(false);
    expect(TRACE_ID_FORMAT.test("a".repeat(32))).toBe(true);
    expect(SPAN_ID_FORMAT.test("a".repeat(16))).toBe(true);
    expect(TRACE_FLAGS_FORMAT.test("ab")).toBe(true);
    expect(DEFAULT_TRACE_FLAGS).toBe("01");
  });

  it("korrelasjons-ID-alfabetet er [A-Za-z0-9._:-], 1-128 tegn (ingen mellomrom, skråstrek, e-post, linjeskift)", () => {
    for (const ok of ["a", "tenant-a", "sched:daily-brief:2026-12-01", "task_1.2:x-y", "A".repeat(128)]) expect(CORRELATION_ID_FORMAT.test(ok), ok).toBe(true);
    for (const bad of ["", "a b", "a/b", "a@b.invalid", "a\nb", "a\n", "a,b", "a=b", "a\"b", "ø", "A".repeat(129), " a", "a "]) expect(CORRELATION_ID_FORMAT.test(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("formatTraceparent / parseTraceparent", () => {
  it("setter sammen nøyaktig `00-<trace>-<span>-<flagg>` (55 tegn), standard flagg 01", () => {
    expect(formatTraceparent({ trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331" })).toBe(W3C_EXAMPLE);
    expect(formatTraceparent({ trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331", flags: "00" })).toBe("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00");
    expect(W3C_EXAMPLE).toHaveLength(55);
  });

  it("avviser en ugyldig trace_id, span_id eller flagg ved setting sammen (en feil header sendes aldri videre)", () => {
    const base = { trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331" };
    expect(thrownReason(() => formatTraceparent({ ...base, trace_id: "0".repeat(32) }))).toBe("trace_id_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, trace_id: "ABC".padEnd(32, "a") }))).toBe("trace_id_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, trace_id: base.trace_id.slice(1) }))).toBe("trace_id_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, span_id: "0".repeat(16) }))).toBe("span_id_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, span_id: "xyz" }))).toBe("span_id_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, flags: "0F" }))).toBe("trace_flags_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, flags: "001" }))).toBe("trace_flags_invalid");
    expect(thrownReason(() => formatTraceparent({ ...base, flags: "" }))).toBe("trace_flags_invalid");
  });

  it("leser W3C-eksemplet og bevarer alle felt, også flagg", () => {
    const parsed = parseTraceparent(W3C_EXAMPLE);
    expect(parsed).toEqual({ ok: true, value: { version: "00", trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331", flags: "01" } });
    for (const flags of ["00", "01", "02", "03", "80", "ff"]) {
      const header = `00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-${flags}`;
      const r = parseTraceparent(header);
      expect(r.ok && r.value.flags).toBe(flags);
      expect(formatTraceparent({ trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331", flags })).toBe(header);
    }
  });

  const rejections: Array<[string, unknown, string]> = [
    ["ikke en streng (undefined)", undefined, "not_a_string"],
    ["ikke en streng (tall)", 55, "not_a_string"],
    ["ikke en streng (null)", null, "not_a_string"],
    ["ikke en streng (objekt)", { traceparent: W3C_EXAMPLE }, "not_a_string"],
    ["tom streng", "", "length"],
    ["54 tegn", W3C_EXAMPLE.slice(0, 54), "length"],
    ["56 tegn (ekstra felt: versjon 00 tillater ingen etterhengte data)", `${W3C_EXAMPLE}-`, "length"],
    ["avsluttende linjeskift", `${W3C_EXAMPLE}\n`, "length"],
    ["ledende mellomrom", ` ${W3C_EXAMPLE}`, "length"],
    ["55 tegn med linjeskift inni", W3C_EXAMPLE.replace("-b7", "\nb7"), "format"],
    ["store bokstaver i trace_id", "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01", "format"],
    ["store bokstaver i span_id", "00-0af7651916cd43dd8448eb211c80319c-B7AD6B7169203331-01", "format"],
    ["store bokstaver i flagg", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-0A", "format"],
    ["ikke-heksadesimalt tegn", "00-0af7651916cd43dd8448eb211c80319g-b7ad6b7169203331-01", "format"],
    ["feil skilletegn", "00_0af7651916cd43dd8448eb211c80319c_b7ad6b7169203331_01", "format"],
    ["skilletegn på feil plass", "000-af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "format"],
    ["versjon ff er forbudt av standarden", "ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "version_forbidden"],
    ["versjon 01 er ukjent (vi gjetter ikke formen)", "01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "version_unsupported"],
    ["versjon fe er ukjent", "fe-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "version_unsupported"],
    ["alle-null trace_id", `00-${"0".repeat(32)}-b7ad6b7169203331-01`, "trace_id_zero"],
    ["alle-null span_id", `00-0af7651916cd43dd8448eb211c80319c-${"0".repeat(16)}-01`, "span_id_zero"]
  ];
  it.each(rejections)("avviser: %s", (_name, input, reason) => {
    expect(parseTraceparent(input)).toEqual({ ok: false, reason });
  });

  it("egenskap (fast seed): parse(format(x)) = x og format(parse(h)) = h for 1000 tilfeldige gyldige ID-er og flagg", () => {
    const random = seeded(7);
    for (let i = 0; i < 1000; i += 1) {
      const flags = Buffer.from(random(1)).toString("hex");
      const fields = { trace_id: newTraceId(random), span_id: newSpanId(random), flags };
      const header = formatTraceparent(fields);
      expect(header).toHaveLength(55);
      const parsed = parseTraceparent(header);
      expect(parsed).toEqual({ ok: true, value: { version: "00", ...fields } });
      if (parsed.ok) expect(formatTraceparent({ trace_id: parsed.value.trace_id, span_id: parsed.value.span_id, flags: parsed.value.flags })).toBe(header);
    }
  });

  it("parseTraceparent kaster aldri, uansett input (ubetrodd header)", () => {
    for (const hostile of [Symbol("x"), 1n, () => 1, [], new Date(), "x".repeat(10_000), "\u0000".repeat(55), "-".repeat(55)]) {
      expect(() => parseTraceparent(hostile)).not.toThrow();
      expect(parseTraceparent(hostile).ok).toBe(false);
    }
  });
});

describe("childSpan", () => {
  const parent = { trace_id: "0af7651916cd43dd8448eb211c80319c", span_id: "b7ad6b7169203331", trace_flags: "01", component_id: "core.api", operation: "x" };

  it("samme trace, nytt span, parent_span_id = forelderens span, flagg og øvrige felt arves", () => {
    const child = childSpan(parent, seeded(3));
    expect(child.trace_id).toBe(parent.trace_id);
    expect(child.span_id).not.toBe(parent.span_id);
    expect(child.span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(child.parent_span_id).toBe(parent.span_id);
    expect(child.trace_flags).toBe("01");
    expect(child.component_id).toBe("core.api");
    expect(child.operation).toBe("x");
    expect(parent).not.toHaveProperty("parent_span_id");
  });

  it("en kjede på 200 barn: samme trace, unike span, hver lenke peker på forrige (egenskap med fast seed)", () => {
    const random = seeded(99);
    let ctx: { trace_id: string; span_id: string; parent_span_id?: string | undefined } = { trace_id: newTraceId(random), span_id: newSpanId(random) };
    const seen = new Set<string>([ctx.span_id]);
    for (let i = 0; i < 200; i += 1) {
      const next = childSpan(ctx, random);
      expect(next.trace_id).toBe(ctx.trace_id);
      expect(next.parent_span_id).toBe(ctx.span_id);
      expect(seen.has(next.span_id)).toBe(false);
      seen.add(next.span_id);
      ctx = next;
    }
    expect(seen.size).toBe(201);
  });

  it("et nytt span som tilfeldigvis er lik forelderens trekkes på nytt; en kilde som alltid gir forelderens span er en feil", () => {
    let n = 0;
    const colliding: RandomSource = (size) => {
      n += 1;
      return n === 1 ? Buffer.from(parent.span_id, "hex") : new Uint8Array(size).fill(0x11);
    };
    expect(childSpan(parent, colliding).span_id).toBe("11".repeat(8));
    expect(thrownReason(() => childSpan(parent, () => Buffer.from(parent.span_id, "hex")))).toBe("random_source_invalid");
  });

  it("avviser en ugyldig forelder (trace_id, span_id, parent_span_id, flagg)", () => {
    expect(thrownReason(() => childSpan({ ...parent, trace_id: "0".repeat(32) }))).toBe("trace_id_invalid");
    expect(thrownReason(() => childSpan({ ...parent, span_id: "nope" }))).toBe("span_id_invalid");
    expect(thrownReason(() => childSpan({ ...parent, parent_span_id: "nope" }))).toBe("parent_span_id_invalid");
    expect(thrownReason(() => childSpan({ ...parent, trace_flags: "zz" }))).toBe("trace_flags_invalid");
    expect(thrownReason(() => childSpan({ ...parent, parent_span_id: undefined }))).toBe("no_throw");
  });
});

describe("legacyTraceToW3c / legacySpanToW3c", () => {
  const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

  it("er sha256 av ID-ens UTF-8-bytes, de 32 første tegnene (uavhengig regnet), deterministisk og aldri alle-null", () => {
    for (const legacy of ["trace-3f2b8c1e-5d4a-4e7b-9a10-0c2d3e4f5a6b", "sched-daily-brief-2026-12-01-a1", "x", "æøå-trace"]) {
      const out = legacyTraceToW3c(legacy);
      expect(out).toBe(sha(legacy).slice(0, 32));
      expect(out).toMatch(/^[0-9a-f]{32}$/);
      expect(legacyTraceToW3c(legacy)).toBe(out);
      expect(out).not.toBe("0".repeat(32));
    }
  });

  it("ulike gamle ID-er gir ulike W3C-ID-er (1000 forsøksnummer gir 1000 ulike)", () => {
    const outs = new Set<string>();
    for (let i = 1; i <= 1000; i += 1) outs.add(legacyTraceToW3c(`sched-job-2026-12-01-a${i}`));
    expect(outs.size).toBe(1000);
  });

  it("en ID som allerede er en gyldig W3C trace_id returneres uendret (idempotent), men en alle-null-streng behandles som en gammel ID og hashes", () => {
    const w3c = "0af7651916cd43dd8448eb211c80319c";
    expect(legacyTraceToW3c(w3c)).toBe(w3c);
    expect(legacyTraceToW3c(legacyTraceToW3c("trace-x"))).toBe(legacyTraceToW3c("trace-x"));
    const zero = "0".repeat(32);
    expect(legacyTraceToW3c(zero)).toBe(sha(zero).slice(0, 32));
    expect(legacyTraceToW3c(zero)).not.toBe(zero);
    // store bokstaver er ikke et W3C-format: gammel ID, hashes
    expect(legacyTraceToW3c(w3c.toUpperCase())).toBe(sha(w3c.toUpperCase()).slice(0, 32));
  });

  it("alle-null-resultat (kan ikke fremkalles med en ekte hash) erstattes: neste 32 tegn, til sist en fast ikke-null verdi", () => {
    expect(legacyTraceToW3c("x", () => `${"0".repeat(32)}${"ab".repeat(16)}`)).toBe("ab".repeat(16));
    expect(legacyTraceToW3c("x", () => "0".repeat(64))).toBe(`${"0".repeat(31)}1`);
    expect(legacySpanToW3c("x", () => `${"0".repeat(16)}${"cd".repeat(8)}${"0".repeat(32)}`)).toBe("cd".repeat(8));
    expect(legacySpanToW3c("x", () => "0".repeat(64))).toBe(`${"0".repeat(15)}1`);
  });

  it("en ugyldig hash fra en injisert funksjon avvises (aldri en delvis ID)", () => {
    for (const bad of ["", "abc", "A".repeat(64), "g".repeat(64), "a".repeat(63)]) {
      expect(thrownReason(() => legacyTraceToW3c("x", () => bad)), bad).toBe("digest_invalid");
      expect(thrownReason(() => legacySpanToW3c("x", () => bad)), bad).toBe("digest_invalid");
    }
    expect(thrownReason(() => legacyTraceToW3c("x", (() => 42) as unknown as () => string))).toBe("digest_invalid");
  });

  it("avviser tom, ikke-streng og for lang gammel ID (grense 512)", () => {
    expect(thrownReason(() => legacyTraceToW3c(""))).toBe("legacy_trace_id_invalid");
    expect(thrownReason(() => legacyTraceToW3c(undefined as unknown as string))).toBe("legacy_trace_id_invalid");
    expect(thrownReason(() => legacyTraceToW3c("a".repeat(513)))).toBe("legacy_trace_id_invalid");
    expect(thrownReason(() => legacyTraceToW3c("a".repeat(512)))).toBe("no_throw");
    expect(thrownReason(() => legacySpanToW3c(""))).toBe("legacy_trace_id_invalid");
  });

  it("rotspennet er sha256 over `span:<ID>` (16 tegn), deterministisk, aldri alle-null og ulikt trace-delen", () => {
    const legacy = "sched-daily-brief-2026-12-01-a1";
    const span = legacySpanToW3c(legacy);
    expect(span).toBe(sha(`span:${legacy}`).slice(0, 16));
    expect(span).toMatch(/^[0-9a-f]{16}$/);
    expect(legacySpanToW3c(legacy)).toBe(span);
    expect(span).not.toBe(legacyTraceToW3c(legacy).slice(0, 16));
  });
});

describe("runCorrelationToContext: dagens RunCorrelation kobles uten å endres", () => {
  it("task_id står ordrett; trace_id og rotspenn er deterministiske W3C-ID-er av den gamle trace-ID-en", () => {
    const run = scheduledRunCorrelation("daily-brief", "2026-12-01", 1);
    expect(run).toEqual({ task_id: "sched:daily-brief:2026-12-01", trace_id: "sched-daily-brief-2026-12-01-a1" });
    const ctx = runCorrelationToContext(run);
    expect(ctx.task_id).toBe("sched:daily-brief:2026-12-01");
    expect(ctx.trace_id).toBe(legacyTraceToW3c(run.trace_id));
    expect(ctx.span_id).toBe(legacySpanToW3c(run.trace_id));
    expect(isTraceId(ctx.trace_id)).toBe(true);
    expect(isSpanId(ctx.span_id)).toBe(true);
    expect(runCorrelationToContext(run)).toEqual(ctx);
  });

  it("to forsøk samme dag: samme task_id, ulike trace_id (forsøk kan skilles); inndata endres ikke (frosset objekt godtas)", () => {
    const a1 = Object.freeze(scheduledRunCorrelation("daily-brief", "2026-12-01", 1));
    const a2 = Object.freeze(scheduledRunCorrelation("daily-brief", "2026-12-01", 2));
    const c1 = runCorrelationToContext(a1);
    const c2 = runCorrelationToContext(a2);
    expect(c1.task_id).toBe(c2.task_id);
    expect(c1.trace_id).not.toBe(c2.trace_id);
    expect(c1.span_id).not.toBe(c2.span_id);
    expect(a1).toEqual({ task_id: "sched:daily-brief:2026-12-01", trace_id: "sched-daily-brief-2026-12-01-a1" });
  });

  it("`trace-<uuid>`-formen kobles likt, og en allerede konvertert trace_id gir samme spor (ikke et nytt)", () => {
    const run = { task_id: "task-1", trace_id: "trace-3f2b8c1e-5d4a-4e7b-9a10-0c2d3e4f5a6b" };
    const once = runCorrelationToContext(run);
    const again = runCorrelationToContext({ task_id: run.task_id, trace_id: once.trace_id });
    expect(again.trace_id).toBe(once.trace_id);
  });

  it("avviser en task_id som ikke er en gyldig korrelasjons-ID og en ugyldig trace-ID", () => {
    expect(thrownReason(() => runCorrelationToContext({ task_id: "has space", trace_id: "trace-x" }))).toBe("task_id_invalid");
    expect(thrownReason(() => runCorrelationToContext({ task_id: "", trace_id: "trace-x" }))).toBe("task_id_invalid");
    expect(thrownReason(() => runCorrelationToContext({ task_id: "ok", trace_id: "" }))).toBe("legacy_trace_id_invalid");
    expect(thrownReason(() => runCorrelationToContext(null as unknown as { task_id: string; trace_id: string }))).toBe("legacy_trace_id_invalid");
  });
});

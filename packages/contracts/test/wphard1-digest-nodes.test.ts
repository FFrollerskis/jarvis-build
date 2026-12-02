import { describe, expect, it } from "vitest";
import { REQUEST_DIGEST_MAX_NODES, RequestDigestError, requestDigest, toStrictJson } from "../src/index.ts";

/**
 * WP-HARD1 (T1b A-L5-rest): en DELT DAG (samme objekt referert flere ganger, ingen syklus) har eksponentielt mange stier; `ancestors`-vakten stopper bare sykler. 2^24 besøk ga heap-OOM før. Nå har ÉN beregning et tak på besøkte
 * verdier (`REQUEST_DIGEST_MAX_NODES`) og feiler med `too_many_nodes` FØR minnet blåses opp. Vanlige forespørsler er uendret (kjente svar i `request-digest.test.ts`).
 */
const sharedDag = (depth: number): unknown => {
  let node: unknown = { leaf: 1 };
  for (let i = 0; i < depth; i += 1) node = { a: node, b: node };
  return node;
};
const input = (parameters: Record<string, unknown>) => ({ tool_id: "t", action: "a", parameters, tenant_id: "tenant", person_id: "person" });
const codeOf = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof RequestDigestError ? e.code : `annen:${String(e)}`; } };

describe("node-teller (`too_many_nodes`)", () => {
  it("taket er 200 000 og ligger over det en reell forespørsel trenger, men under 2^18", () => {
    expect(REQUEST_DIGEST_MAX_NODES).toBe(200_000);
    expect(REQUEST_DIGEST_MAX_NODES).toBeLessThan(2 ** 18);
  });

  it("en delt DAG på 2^18, 2^20 og 2^24 besøk avvises RASKT med too_many_nodes (ingen heap-OOM, ingen tidsbruk)", () => {
    for (const depth of [17, 18, 20, 24, 40]) {
      const dag = sharedDag(depth);
      const started = Date.now();
      expect(codeOf(() => requestDigest(input({ x: dag }))), `depth=${depth}`).toBe("too_many_nodes");
      expect(codeOf(() => toStrictJson(dag)), `toStrictJson depth=${depth}`).toBe("too_many_nodes");
      expect(Date.now() - started, `depth=${depth} tid`).toBeLessThan(3000);
    }
  });

  it("feilen bærer kode og sti, aldri verdien", () => {
    try { requestDigest(input({ x: sharedDag(20) })); throw new Error("skulle feilet"); } catch (e) {
      expect(e).toBeInstanceOf(RequestDigestError);
      const err = e as RequestDigestError;
      expect(err.code).toBe("too_many_nodes");
      expect(err.path).toMatch(/^\$/);
      expect(err.message).toMatch(/^request_digest_invalid:too_many_nodes/);
      expect(JSON.stringify(err.message)).not.toContain("leaf");
    }
  });

  it("nøyaktig grense: en liste med MAX-1 tall (+ selve listen = MAX besøk) går, MAX tall gir too_many_nodes", () => {
    const ok = Array.from({ length: REQUEST_DIGEST_MAX_NODES - 1 }, (_, i) => i);
    const over = Array.from({ length: REQUEST_DIGEST_MAX_NODES }, (_, i) => i);
    expect(codeOf(() => toStrictJson(ok))).toBeNull();
    expect(codeOf(() => toStrictJson(over))).toBe("too_many_nodes");
  });

  it("en delt DAG under taket (2^16 løv) og vanlige forespørsler er uendret: samme digest to ganger, og en kjent form har fast digest", () => {
    const dag = sharedDag(15);
    expect(codeOf(() => requestDigest(input({ x: dag })))).toBeNull();
    expect(requestDigest(input({ x: dag }))).toBe(requestDigest(input({ x: dag })));
    const normal = input({ message: "hei", list: [1, 2, { k: "v" }], nested: { a: { b: { c: null } } } });
    expect(requestDigest(normal)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestDigest(normal)).toBe(requestDigest({ ...normal, parameters: { nested: { a: { b: { c: null } } }, list: [1, 2, { k: "v" }], message: "hei" } }));
  });

  it("teller hver verdi, også flate lister og tomme objekter (en bred, ikke-delt struktur over taket avvises også)", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < REQUEST_DIGEST_MAX_NODES + 5; i += 1) wide[`k${i}`] = {};
    expect(codeOf(() => toStrictJson(wide))).toBe("too_many_nodes");
  });

  it("sykler og dybde gir fortsatt sine egne koder (teller-sjekken skygger dem ikke for små strukturer)", () => {
    const cyc: Record<string, unknown> = {}; cyc["self"] = cyc;
    expect(codeOf(() => toStrictJson(cyc))).toBe("cycle");
    let deep: unknown = 1;
    for (let i = 0; i < 80; i += 1) deep = { d: deep };
    expect(codeOf(() => toStrictJson(deep))).toBe("too_deep");
  });
});

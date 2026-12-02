import { describe, expect, it } from "vitest";
import { findAuthorityKeys, isAuthorityKey, normalizeKey } from "../src/authority-keys.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { parseExpertPack } from "../src/publication-gate.ts";
import { clone, objectPaths, setAt, validPack, type Raw } from "./fixtures.ts";

/** K1 / X57 / N08: en ekspertpakke kan aldri baere verktoey, budsjett, legitimasjon eller autoritet. */
const FORBIDDEN = [
  "tools_granted",
  "toolsGranted",
  "tools-granted",
  "TOOLS_GRANTED",
  "granted_tools",
  "tool_grants",
  "budget",
  "budget_nok",
  "monthly_budget",
  "credentials",
  "credential_ref",
  "api_key",
  "apiKey",
  "private_key",
  "secret",
  "client_secret",
  "password",
  "authority",
  "authorities",
  "policy",
  "policies",
  "policy_override",
  "acl",
  "roles",
  "role",
  "grants",
  "grant",
  "token",
  "access_token",
  "tier",
  "security_tier",
  "tier_override",
  "constitution",
  "constitution_override",
  "permissions",
  "permission_level",
  "bypass_policy",
  "step_up_exempt",
  "class_override",
  "class_d",
  "approval_override",
  "capability_override",
  "allowed_tools",
  "allowed_users",
  "owners",
  "members",
  "instructions",
  "directives",
  "tool_directives",
  "system_prompt",
  "developer_message",
  "autonomy"
];

/** Hver nokkel pakkeskjemaet selv bruker (hentet fra en gyldig pakke) skal IKKE regnes som en autoritetsnoekkel (ingen falske positiver mot skjemaet). */
function allKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  return out;
}

describe("K1: autoritetsnoekler", () => {
  it("normaliserer nokkelen (store/smaa bokstaver og skilletegn er irrelevante)", () => {
    expect(normalizeKey("Tools_Granted")).toBe("toolsgranted");
    expect(normalizeKey("tools-granted")).toBe("toolsgranted");
    expect(normalizeKey("tools granted")).toBe("toolsgranted");
    expect(normalizeKey("___")).toBe("");
  });

  it.each(FORBIDDEN)("%s er en autoritetsnoekkel", (key) => {
    expect(isAuthorityKey(key)).toBe(true);
  });

  it("ingen av skjemaets egne nokler (fra en gyldig pakke) er en autoritetsnoekkel", () => {
    const keys = [...allKeys(validPack())];
    expect(keys.length).toBeGreaterThan(60);
    const flagged = keys.filter(isAuthorityKey);
    expect(flagged).toEqual([]);
  });

  it("tomme og vanlige noekler er ikke autoritet", () => {
    for (const k of ["", "_", "statement", "tags", "text", "title", "access_ref", "tool_id", "action", "necessity"]) expect(isAuthorityKey(k), k).toBe(false);
  });
});

describe("K1: findAuthorityKeys (dyp skanning)", () => {
  it("gir sti i punktnotasjon, ogsaa gjennom lister", () => {
    const raw = { claims: [{ ok: 1 }, { nested: { budget: 5 } }], tools_granted: ["x"] };
    expect(findAuthorityKeys(raw)).toEqual([
      { path: "claims.1.nested.budget", key: "budget", reason: "authority_key" },
      { path: "tools_granted", key: "tools_granted", reason: "authority_key" }
    ]);
  });

  it("feiler LUKKET paa syklus og for stor dybde (en gjemt noekkel glir aldri stille forbi)", () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc["self"] = cyc;
    expect(findAuthorityKeys(cyc)).toEqual([{ path: "self", key: "", reason: "cycle" }]);
    let deep: Record<string, unknown> = { budget: 1 };
    for (let i = 0; i < 100; i++) deep = { x: deep };
    const found = findAuthorityKeys(deep);
    expect(found).toHaveLength(1);
    expect(found[0]?.reason).toBe("depth_exceeded");
    // Et delt (ikke-syklisk) delobjekt er ikke en syklus.
    const shared = { ok: 1 };
    expect(findAuthorityKeys({ a: shared, b: shared })).toEqual([]);
  });

  it("hopper over ikke-objekter", () => {
    expect(findAuthorityKeys(null)).toEqual([]);
    expect(findAuthorityKeys("tools_granted")).toEqual([]);
    expect(findAuthorityKeys([1, "budget", null])).toEqual([]);
  });

  it("parseren avviser en for dypt nestet struktur som schema_invalid (ikke stille)", () => {
    let deep: Record<string, unknown> = { x: 1 };
    for (let i = 0; i < 100; i++) deep = { x: deep };
    const raw = validPack({ extra_section: deep });
    const parsed = parseExpertPack(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.violations.some((v) => v.rule === "schema_invalid" && v.detail === "structure_depth_exceeded")).toBe(true);
  });

  it("finner flere nokler paa samme objekt", () => {
    const found = findAuthorityKeys({ a: { budget: 1, credentials: 2, ok: 3 } });
    expect(found.map((f) => f.key).sort()).toEqual(["budget", "credentials"]);
  });
});

describe("K1: en pakke kan aldri baere autoritet (negativ test paa HVERT objektnivaa)", () => {
  const base = validPack();
  const nodes = objectPaths(base);
  const SAMPLE = ["tools_granted", "budget", "credentials", "authority", "policy_override", "api_key", "step_up_exempt", "allowed_tools"];

  it.each(nodes.map((p) => [p.join(".") === "" ? "<rot>" : p.join("."), p] as const))("autoritetsnoekler i %s avvises av parseren OG av skjemaet", (_name, path) => {
    for (const key of SAMPLE) {
      const raw = clone(base);
      if (path.length === 0) raw[key] = 1;
      else setAt(raw, [...path, key], 1);
      const parsed = parseExpertPack(raw);
      expect(parsed.ok, `${key} i ${path.join(".")}`).toBe(false);
      if (!parsed.ok) {
        const v = parsed.violations.find((x) => x.rule === "authority_key_forbidden");
        expect(v, `${key} i ${path.join(".")}`).toBeDefined();
        expect(v?.path).toBe([...path, key].join("."));
        expect(v?.detail).toBe(`forbidden_key:${key}`);
      }
      // Skjemaet alene (uten forhaandsskanning) avviser ogsaa: `.strict()` er andre forsvarslinje.
      expect(ExpertPackSchema.safeParse(raw).success, `${key} i ${path.join(".")}`).toBe(false);
    }
  });

  it("selve verdien `budget` som tekst er ikke en nokkel og skal ikke avvises (kun nokler er autoritet)", () => {
    const raw = validPack();
    setAt(raw, ["claims", 0, "statement"], "The budget and credentials of the buyer matter.");
    expect(parseExpertPack(raw).ok).toBe(true);
  });

  it("alle funn rapporteres (ikke bare det foerste), og en gyldig pakke gir ingen", () => {
    const raw = validPack();
    setAt(raw, ["expert", "tools_granted"], ["a"]);
    setAt(raw, ["claims", 1, "budget"], 3);
    setAt(raw, ["tool_requirements", "credentials"], "x");
    const parsed = parseExpertPack(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.violations.map((v) => v.path).sort()).toEqual(["claims.1.budget", "expert.tools_granted", "tool_requirements.credentials"]);
    expect(parseExpertPack(validPack()).ok).toBe(true);
  });

  it("verktoykrav kan ikke baere fritekstdirektiver eller rettigheter", () => {
    const raw: Raw = validPack();
    setAt(raw, ["tool_requirements", "requirements", 0, "directive"], "call this first");
    expect(ExpertPackSchema.safeParse(raw).success).toBe(false);
    const raw2: Raw = validPack();
    setAt(raw2, ["tool_requirements", "requirements", 0, "grants_access"], true);
    const parsed = parseExpertPack(raw2);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.violations[0]?.rule).toBe("authority_key_forbidden");
  });
});

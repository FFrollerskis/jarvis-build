import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_ACT_TIER_KEYS,
  CHAT_READ_TIER_KEYS,
  CLASS_C_EXTENSION_TOOL_KEYS,
  classCExtensionTools,
  classCExtensionsEnabled,
  firstWaveTools,
  type ToolDefinition,
  type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * WP-AUTH2b: utvidelsesverktøyene (`github.get_issue_comment`, `drive.untrash`) er DORMANT. Registeret skal være IDENTISK med main når `JARVIS_CLASS_C_PIPELINE` er av/utelatt/ukjent, og de to verktøyene kommer KUN på
 * slutten av listen (før `additionalTools`) med `observe`/`enforce` (API og worker kaller begge `firstWaveTools()` og leser samme miljøvariabel). De er aldri i chattens verktøytrinn (fail-lukket).
 * Ren test (ingen database, ingen nettverk).
 */
const FLAG = "JARVIS_CLASS_C_PIPELINE";
const keys = (defs: readonly ToolDefinition[]): string[] => defs.map((d) => `${d.tool_id}.${d.action}`);
const EXTENSIONS = ["github.get_issue_comment", "drive.untrash"];

// A-L4 (hermetikk): filen leser `process.env` (`classCExtensionsEnabled()` / `firstWaveTools({})` uten opsjon). Et miljø der `JARVIS_CLASS_C_PIPELINE=observe|enforce` allerede er satt (f.eks. en kjøring med flagget PÅ)
// skal ikke endre utfallet: hver test starter med flagget tomt (= off) og stubber selv den verdien den vil prøve.
beforeEach(() => vi.stubEnv(FLAG, ""));
afterEach(() => vi.unstubAllEnvs());

describe("classCExtensionsEnabled: samme tolkning som createClassCWiring (ukjent verdi er off)", () => {
  it("AV for utelatt, tom, off og alle ukjente verdier; PÅ kun for observe og enforce", () => {
    for (const value of [undefined, "", "off", "OFF-ish", "true", "1", "on", "yes", "maybe", "enforced", " "]) {
      expect(classCExtensionsEnabled(value === undefined ? {} : { [FLAG]: value }), String(value)).toBe(false);
    }
    expect(classCExtensionsEnabled({ [FLAG]: "observe" })).toBe(true);
    expect(classCExtensionsEnabled({ [FLAG]: "enforce" })).toBe(true);
    expect(classCExtensionsEnabled({ OTHER: "enforce" })).toBe(false);
  });

  it("uten argument leses process.env (slik API og worker gjør), og flagget slås av igjen", () => {
    expect(classCExtensionsEnabled()).toBe(false);
    vi.stubEnv(FLAG, "enforce");
    expect(classCExtensionsEnabled()).toBe(true);
    vi.stubEnv(FLAG, "off");
    expect(classCExtensionsEnabled()).toBe(false);
  });
});

describe("firstWaveTools: registeret med flagget AV er identisk med main; med observe/enforce kommer kun de to verktøyene, på slutten", () => {
  it("flagget utelatt: ingen utvidelsesverktøy, og listen er lik den eksplisitte AV-formen (posisjonelle baselines er uberørt)", () => {
    const off = keys(firstWaveTools({}, { classCExtensions: false }));
    expect(keys(firstWaveTools({}))).toEqual(off);
    for (const key of EXTENSIONS) expect(off, key).not.toContain(key);
  });

  it("observe og enforce legger til nøyaktig de to verktøyene på SLUTTEN (resten av listen er uendret, i samme rekkefølge)", () => {
    const off = keys(firstWaveTools({}, { classCExtensions: false }));
    for (const mode of ["observe", "enforce"]) {
      vi.stubEnv(FLAG, mode);
      const on = keys(firstWaveTools({}));
      expect(on, mode).toEqual([...off, ...EXTENSIONS]);
      vi.unstubAllEnvs();
    }
    expect(keys(firstWaveTools({}, { classCExtensions: true }))).toEqual([...off, ...EXTENSIONS]);
  });

  it("opsjonen vinner over miljøvariabelen i begge retninger; ukjent verdi i miljøet gir ingen utvidelser", () => {
    vi.stubEnv(FLAG, "enforce");
    expect(keys(firstWaveTools({}, { classCExtensions: false }))).not.toContain("drive.untrash");
    vi.stubEnv(FLAG, "off");
    expect(keys(firstWaveTools({}, { classCExtensions: true }))).toContain("drive.untrash");
    vi.stubEnv(FLAG, "bogus");
    expect(keys(firstWaveTools({}))).not.toContain("github.get_issue_comment");
  });

  it("additionalTools ligger fortsatt SIST (etter utvidelsene), slik at domenepakkenes verktøy ikke flytter seg", () => {
    const extra = { ...classCExtensionTools(() => ({ invoke: async () => ({}) }) as ToolTransport)[0]!, tool_id: "zz-extra", action: "noop" } as ToolDefinition;
    const on = keys(firstWaveTools({}, { classCExtensions: true, additionalTools: [extra] }));
    expect(on.slice(-3)).toEqual([...EXTENSIONS, "zz-extra.noop"]);
    expect(keys(firstWaveTools({}, { classCExtensions: false, additionalTools: [extra] })).slice(-1)).toEqual(["zz-extra.noop"]);
  });

  it("ingen nøkkel registreres to ganger (ToolGateway.register ville kastet), med og uten flagg", () => {
    for (const classCExtensions of [false, true]) {
      const all = keys(firstWaveTools({}, { classCExtensions }));
      expect(new Set(all).size, String(classCExtensions)).toBe(all.length);
    }
  });
});

describe("utvidelsesverktøyene: definisjonene", () => {
  const transport = { invoke: async () => ({}) } as ToolTransport;
  const defs = classCExtensionTools(() => transport);
  const registry = firstWaveTools({}, { classCExtensions: true });
  const find = (key: string): ToolDefinition => registry.find((d) => `${d.tool_id}.${d.action}` === key)!;

  it("nøkkelkonstanten er nøyaktig settet verktøyene gir", () => {
    expect(keys(defs)).toEqual([...CLASS_C_EXTENSION_TOOL_KEYS]);
    expect([...CLASS_C_EXTENSION_TOOL_KEYS]).toEqual(EXTENSIONS);
  });

  it("github.get_issue_comment: klasse A (lesing), samme credential og scope som de andre GitHub-lesehandlingene, ubetrodd utdata", () => {
    const def = find("github.get_issue_comment");
    const sibling = find("github.get_pull_request");
    expect(def).toMatchObject({ capability_class: "A", scopes: ["repo:read"], output_trust: "untrusted", idempotent_external: true });
    expect(def.credential_ref).toBe(sibling.credential_ref);
    expect(def.scopes).toEqual(sibling.scopes);
    expect(def.input_schema.safeParse({ repo: "owner/repo", comment_id: "9001" }).success).toBe(true);
    expect(def.input_schema.safeParse({ repo: "owner/repo" }).success).toBe(false);
    expect(def.input_schema.safeParse({ repo: "owner/repo", comment_id: "9001", ekstra: 1 }).success).toBe(false); // strict
  });

  it("F6: kommentar-id i skjemaet er en ren sifferstreng (1-20 tegn); en id som kan endre stien avvises allerede av skjemaet", () => {
    const def = find("github.get_issue_comment");
    for (const comment_id of ["1", "9001", "1".repeat(20)]) expect(def.input_schema.safeParse({ repo: "owner/repo", comment_id }).success, comment_id).toBe(true);
    for (const comment_id of ["", "..", ".", "/", "../9001", "9001/..", "%2f", "%2F", "1%2f2", "9001?x=1", "9001#f", " 9001", "9001 ", "abc", "-1", "1.5", "1".repeat(21)]) {
      expect(def.input_schema.safeParse({ repo: "owner/repo", comment_id }).success, JSON.stringify(comment_id)).toBe(false);
    }
    expect(def.input_schema.safeParse({ repo: "owner/repo", comment_id: 9001 }).success).toBe(false); // et tall er ikke en streng
  });

  it("drive.untrash: klasse C, samme credential, scope, tidsavbrudd og preflight-lesing som drive.trash (speilbildet)", () => {
    const def = find("drive.untrash");
    const trash = find("drive.trash");
    expect(def).toMatchObject({ capability_class: "C", idempotent_external: true, preflight_action: "get_metadata", reversible: true });
    for (const field of ["credential_ref", "scopes", "timeout_ms", "rate_limit_per_minute", "output_trust", "preflight_action"] as const) expect(def[field], field).toEqual(trash[field]);
    expect(def.input_schema.safeParse({ file_id: "file-1" }).success).toBe(true);
    expect(def.input_schema.safeParse({ file_id: "file-1", expected_head_revision_id: "rev-1" }).success).toBe(true);
    expect(def.input_schema.safeParse({}).success).toBe(false);
    expect(def.input_schema.safeParse({ file_id: "file-1", trashed: false }).success).toBe(false); // strict: ingen vilkårlige felt
  });

  it("verktøyene står IKKE i chattens lese-/handlingstrinn (fail-lukket: en egen eierbeslutning kreves)", () => {
    for (const key of EXTENSIONS) {
      expect(CHAT_ACT_TIER_KEYS.has(key), `${key} i CHAT_ACT_TIER`).toBe(false);
      expect(CHAT_READ_TIER_KEYS.has(key), `${key} i CHAT_READ_TIER`).toBe(false);
    }
  });
});

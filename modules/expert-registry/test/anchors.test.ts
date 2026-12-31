import { createHash } from "node:crypto";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets, writeAudit } from "@jarvis/core";
import { anchorRecord, anchorsOf, checkpointMismatch, expertRef, type AnchorRecord } from "../src/anchors.ts";
import { sha } from "./support/fixtures.ts";

/**
 * WP-EX0b del b, fiks-runde 1: revisjonsankrene må overleve hemmelighetsskanneren i `writeAudit`. Ankeret er KUN tall, så det finnes ingen tekst skanneren kan redigere. Korpuset under er ment å trigge skanneren (ordene og prefiksene den leter etter), og
 * testen viser at den GAMLE formen (ekspert-id-en ved siden av avtrykkene) faktisk ble redigert for flere av disse id-ene.
 */
const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,79}$/;

const WORDS = [
  "secret", "key", "api_key", "apikey", "api-key", "token", "password", "passord", "passwd", "pwd", "client_secret", "signing_key", "private-key", "private_key", "bearer", "authorization", "cookie", "nokkel", "pin", "auth", "credential", "seed", "salt", "pepper", "hmac",
  "sk", "sk_live", "pk_test", "rk_live", "ghp", "gho", "github_pat", "xoxb", "xoxp", "ya29", "glpat", "npm", "hf", "enr", "whsec", "sk-ant", "sk-proj", "xapp-1", "basic", "eyj", "key-is", "token-is", "password-is", "session", "database_url", "connection_string"
];

const EXPLICIT = [
  "sk-law", "law-bearer", "sk-pricing", "law-sk-pricing", "tax-sk-v", "x.bearer", "ya29.law", "glpat-law", "enr_law", "law-sk-", "sk-", "bearer", "oslo-bearer", "law.sk-2", "a".repeat(80), `sk-${"a".repeat(77)}`, `law-bearer-${"9".repeat(69)}`, `enr_${"b".repeat(76)}`, `ya29.${"c".repeat(75)}`, "0".repeat(80),
  "4111111111111111", "5500-0000-0000-0004", "tax.4111111111111111"
];

const CORPUS: readonly string[] = [
  ...new Set([...EXPLICIT, ...WORDS, ...WORDS.flatMap((w) => [`law-${w}`, `${w}-law`, `law.${w}`, `${w}.law`, `law_${w}`, `${w}_law`, `tax-${w}-v2`])])
].filter((id) => ID_PATTERN.test(id));

const inputFor = (expertId: string, n: number) => ({ expert_id: expertId, version_id: `exv1_${sha(`v${n}:${expertId}`)}`, seq: String((n % 9) + 1), entry_hash: sha(`e${n}`), genesis_hash: sha(`g${n}`) });

/** Nyttelasten slik publiseringen skriver den (alle informative felt ved siden av ankeret). */
const published = (expertId: string, anchor: AnchorRecord, n: number): Record<string, unknown> => ({
  subject: { expert_id: expertId }, version_id: `exv1_${sha(`v${n}:${expertId}`)}`, older_than_recalled: false, newer_recalled: [], target_scope: "company", risk_class: "low", dossier_digest: sha("d"), constitution_version: 2,
  constitution_digest: sha("c"), policy_version: 1, request_digest: sha("r"), approver_device_id: "dev-owner-a", anchor
});

/** Den gamle formen (før fiksen): ekspert-id-en som søsken til avtrykkene. */
const oldShape = (expertId: string, n: number): Record<string, unknown> => ({ ...inputFor(expertId, n), target_scope: "company", risk_class: "low" });

describe("ankre overlever skanningen", () => {
  it("korpuset er gyldige ekspert-id-er og stort nok; den gamle formen ble redigert for flere av dem", () => {
    expect(CORPUS.length).toBeGreaterThan(350);
    for (const id of ["sk-law", "law-bearer", "sk-pricing"]) expect(CORPUS).toContain(id);
    const redacted = CORPUS.filter((id, n) => scanStructuredForSecrets(oldShape(id, n)).findings.length > 0);
    expect(redacted).toEqual(expect.arrayContaining(["law-bearer", "sk-pricing", "law-sk-pricing"]));
    expect(redacted.length).toBeGreaterThan(20);
  });

  it("for HVER id i korpuset er ankeret (også ekspertreferansen) byte-likt etter strukturskanningen av hele nyttelasten", () => {
    for (const [n, id] of CORPUS.entries()) {
      const anchor = anchorRecord(inputFor(id, n));
      expect(anchor.expert, id).toEqual(expertRef(id));
      const scanned = scanStructuredForSecrets(published(id, anchor, n)).value as { anchor: unknown };
      expect(JSON.stringify(scanned.anchor), id).toBe(JSON.stringify(anchor));
    }
  });

  it("gjennom `writeAudit` (den ekte revisjonsskriveren) står ankeret uendret i nyttelasten som settes inn, også for `sk-law` og `law-bearer`", async () => {
    for (const [n, id] of ["sk-law", "law-bearer", "sk-pricing", "flag-pricing"].entries()) {
      const inserted: unknown[][] = [];
      const client = { query: async (_text: string, params: unknown[]) => { inserted.push(params); return { rows: [] }; } } as unknown as pg.PoolClient;
      const anchor = anchorRecord(inputFor(id, n));
      await writeAudit(client, { tenant_id: "tenant-a", person_id: "person-a" }, { type: "expertise.version_published", payload: published(id, anchor, n) });
      expect((JSON.parse(inserted[0]![10] as string) as { anchor: unknown }).anchor, id).toEqual(anchor);
    }
  });

  it("4000 tilfeldige avtrykk (og et kortlignende `seq`) røres ikke: det finnes ingen tekst å redigere", () => {
    const digest = (seed: string): string => createHash("sha256").update(seed).digest("hex");
    for (let n = 0; n < 4000; n += 1) {
      const anchor = anchorRecord({ expert_id: `e-${n}`, version_id: `exv1_${digest(`v${n}`)}`, seq: n % 50 === 0 ? "4111111111111111" : String(n + 1), entry_hash: digest(`e${n}`), genesis_hash: digest(`g${n}`) });
      expect(scanStructuredForSecrets({ anchor }).findings).toEqual([]);
      expect(scanStructuredForSecrets({ anchor }).value).toEqual({ anchor });
    }
  });
});

describe("anchorRecord og anchorsOf", () => {
  const version = `exv1_${sha("version")}`;
  const input = { expert_id: "law-bearer", version_id: version, seq: "3", entry_hash: sha("entry"), genesis_hash: sha("genesis") };

  it("rundturen gir samme versjon og samme sjekkpunkt; referansen er 8 tall og aldri id-en selv", () => {
    const anchor = anchorRecord(input);
    expect(Object.keys(anchor).sort()).toEqual(["entry", "expert", "genesis", "seq", "version"]);
    for (const words of [anchor.expert, anchor.version, anchor.entry, anchor.genesis]) {
      expect(words).toHaveLength(8);
      for (const w of words) expect(Number.isInteger(w) && w >= 0 && w <= 0xffff_ffff).toBe(true);
    }
    expect(JSON.stringify(anchor)).not.toContain("law-bearer");
    const recalled = anchorsOf([{ tenant_id: "t", type: "expertise.version_recalled", anchor }]);
    expect([...recalled.recalled]).toEqual([version]);
    const read = anchorsOf([{ tenant_id: "t", type: "expertise.version_published", anchor }]);
    expect([...read.recalled]).toEqual([]);
    expect(read.checkpoints).toEqual([{ expert_ref: expect.stringMatching(/^[a-f0-9]{64}$/), seq: "3", entry_hash: input.entry_hash, genesis_hash: input.genesis_hash }]);
    const chain = [{ seq: "1", entry_hash: input.genesis_hash }, { seq: "2", entry_hash: sha("b") }, { seq: "3", entry_hash: input.entry_hash }];
    expect(checkpointMismatch(read, "law-bearer", chain)).toBe(false);
    expect(checkpointMismatch(read, "law-bearer", chain.slice(0, 2))).toBe(true);
    expect(checkpointMismatch(read, "other-expert", chain.slice(0, 2))).toBe(false);
  });

  it("ugyldig inndata er en programmeringsfeil (aldri et halvt anker)", () => {
    for (const over of [{ version_id: "exv1_zz" }, { entry_hash: "zz" }, { genesis_hash: sha("g").toUpperCase() }, { seq: "0" }, { seq: "-1" }, { seq: "1e3" }, { seq: "99999999999999999" }]) {
      expect(() => anchorRecord({ ...input, ...over }), JSON.stringify(over)).toThrow("anchor_input_invalid");
    }
  });
});

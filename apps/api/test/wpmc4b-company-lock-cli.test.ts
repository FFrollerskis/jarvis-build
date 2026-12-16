import { describe, expect, it } from "vitest";
import { DEFAULT_ORG_LOCK_POLICY } from "@jarvis/contracts";
import { CompanyLockCliUsageError, parseCompanyLockArgs, runCompanyLockCli, type CompanyLockCliContext } from "../src/company-lock-cli.ts";

/**
 * WP-MC4b K3: eier-CLI-en for Company Lock (`company-lock-cli.ts`): `status`, `template`, `set-tier` og `publish`, mot en stub-tjeneste (tjenesten selv er DB-testet i @jarvis/core). Streng parsing, DRY-RUN uten `--confirm <tenant>`, riktige kall, faste avvisningskoder (exit 3) og en trygg terminal.
 */
const TENANT = "tenant-eksempel";

function harness(over: Partial<Record<"setTier" | "publishPolicy" | "status" | "listInvalidTiers", (...args: never[]) => Promise<unknown>>> = {}) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const rec = (name: string, result: unknown) => (...args: unknown[]) => {
    calls.push({ name, args });
    return Promise.resolve(result);
  };
  const ctx = {
    admin: {
      listInvalidTiers: over.listInvalidTiers ?? rec("listInvalidTiers", []),
      setTier: over.setTier ?? rec("setTier", { ok: true, changed: true, from: null, to: "elevated" }),
      publishPolicy: over.publishPolicy ?? rec("publishPolicy", { ok: true, version: 1, supersedes: null, policy_digest: "a".repeat(64) }),
      status: over.status ?? rec("status", {
        tenant_id: TENANT, tier_raw: "elevated", tier_effective: "elevated", unknown_tier: false, has_organization_profile: true,
        versions: [{ version: 1, policy_digest: "b".repeat(64), created_by: "person:eier-1", created_at: new Date(), readable: true }], policy: DEFAULT_ORG_LOCK_POLICY
      })
    },
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    readStdin: () => Promise.resolve(JSON.stringify(DEFAULT_ORG_LOCK_POLICY)),
    readFile: (path: string) => (path === "/policy.json" ? JSON.stringify(DEFAULT_ORG_LOCK_POLICY) : (() => { throw new Error("nei"); })()),
    actor_ref: "person:eier-1"
  } as unknown as CompanyLockCliContext;
  return { ctx, calls, out, err };
}

describe("company-lock-cli", () => {
  it("avviser ukjent kommando og flagg, duplikater, manglende verdi og ugyldige verdier (exit 2, ingen tjeneste kalles)", async () => {
    const bad: string[][] = [
      [], ["slett"], ["status"], ["status", "--tenant", "T STOR"], ["status", "--tenant", TENANT, "--ukjent", "x"], ["status", "--tenant", TENANT, "--tenant", TENANT], ["set-tier", "--tenant", TENANT], ["set-tier", "--tenant", TENANT, "--tier", "ekstrem"],
      ["publish", "--tenant", TENANT, "--reason", "x"], ["publish", "--tenant", TENANT, "--reason", "x", "--stdin", "--file", "/policy.json"], ["publish", "--tenant", TENANT, "--reason", "", "--stdin"], ["publish", "--tenant", TENANT, "--reason", "x".repeat(501), "--stdin"]
    ];
    for (const argv of bad) {
      expect(() => parseCompanyLockArgs(argv), argv.join(" ")).toThrow(CompanyLockCliUsageError);
      const h = harness();
      expect(await runCompanyLockCli(argv, h.ctx), argv.join(" ")).toBe(2);
      expect(h.calls).toEqual([]);
    }
  });

  it("template skriver standardpolicyen som rå JSON (til en pipe); status er en ren lesing med modusnotat; skrivende kommandoer er DRY-RUN uten --confirm", async () => {
    const t = harness();
    expect(await runCompanyLockCli(["template"], t.ctx)).toBe(0);
    expect(JSON.parse(t.out.join("\n"))).toEqual(JSON.parse(JSON.stringify(DEFAULT_ORG_LOCK_POLICY)));
    const s = harness();
    expect(await runCompanyLockCli(["status", "--tenant", TENANT], s.ctx)).toBe(0);
    expect(s.calls.map((c) => c.name)).toEqual(["status"]);
    expect(s.out.join("\n")).toContain("ukjent her");
    expect(s.out.join("\n")).toContain("Tier: elevated (effektiv: elevated)");
    for (const argv of [["set-tier", "--tenant", TENANT, "--tier", "high"], ["publish", "--tenant", TENANT, "--reason", "strammere", "--stdin"]]) {
      const dry = harness();
      expect(await runCompanyLockCli(argv, dry.ctx)).toBe(0);
      expect(dry.out.join("\n")).toContain("DRY-RUN");
      expect(dry.calls).toEqual([]);
      const wrong = harness();
      expect(await runCompanyLockCli([...argv, "--confirm", "annen-tenant"], wrong.ctx)).toBe(2);
      expect(wrong.calls).toEqual([]);
    }
  });

  it("set-tier kaller tjenesten med tier (og none = null) og aktøren; publish leser fra stdin eller fil og kaller tjenesten; en avvisning gir exit 3 med den faste koden", async () => {
    const h = harness();
    expect(await runCompanyLockCli(["set-tier", "--tenant", TENANT, "--tier", "elevated", "--confirm", TENANT], h.ctx)).toBe(0);
    expect(await runCompanyLockCli(["set-tier", "--tenant", TENANT, "--tier", "none", "--confirm", TENANT], h.ctx)).toBe(0);
    expect(h.calls.map((c) => c.args[0])).toEqual([{ tenant_id: TENANT, tier: "elevated", by: "person:eier-1" }, { tenant_id: TENANT, tier: null, by: "person:eier-1" }]);
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "Strammere", "--stdin", "--confirm", TENANT], h.ctx)).toBe(0);
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "Strammere", "--file", "/policy.json", "--confirm", TENANT], h.ctx)).toBe(0);
    const published = h.calls.filter((c) => c.name === "publishPolicy").map((c) => c.args[0] as { tenant_id: string; reason: string; by: string; policy: unknown });
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({ tenant_id: TENANT, reason: "Strammere", by: "person:eier-1" });
    expect(published[0]?.policy).toEqual(JSON.parse(JSON.stringify(DEFAULT_ORG_LOCK_POLICY)));
    expect(h.out.join("\n")).toContain("kontrollsum");
    // avvisninger og lesefeil
    const denied = harness({ setTier: () => Promise.resolve({ ok: false, code: "no_organization_profile" }), publishPolicy: () => Promise.resolve({ ok: false, code: "policy_looser_than_default" }) });
    expect(await runCompanyLockCli(["set-tier", "--tenant", TENANT, "--tier", "high", "--confirm", TENANT], denied.ctx)).toBe(3);
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "x", "--stdin", "--confirm", TENANT], denied.ctx)).toBe(3);
    expect(denied.err).toEqual(["AVVIST: no_organization_profile", "AVVIST: policy_looser_than_default"]);
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "x", "--file", "/mangler", "--confirm", TENANT], harness().ctx)).toBe(3);
    const bad = harness();
    bad.ctx.readStdin = () => Promise.resolve("ikke json");
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "x", "--stdin", "--confirm", TENANT], bad.ctx)).toBe(3);
    const big = harness();
    big.ctx.readStdin = () => Promise.resolve("x".repeat(20_000));
    expect(await runCompanyLockCli(["publish", "--tenant", TENANT, "--reason", "x", "--stdin", "--confirm", TENANT], big.ctx)).toBe(3);
  });

  it("status av en ukjent tenant er en avvisning (exit 3), en uleselig versjon gir en tydelig advarsel, og utskriften er terminaltrygg", async () => {
    const missing = harness({ status: () => Promise.resolve(null) });
    expect(await runCompanyLockCli(["status", "--tenant", TENANT], missing.ctx)).toBe(3);
    const unreadable = harness({ status: () => Promise.resolve({ tenant_id: TENANT, tier_raw: "tier_1\u001b[31m", tier_effective: "high", unknown_tier: true, has_organization_profile: true, versions: [{ version: 1, policy_digest: "c".repeat(64), created_by: "person:eier-1", created_at: new Date(), readable: false }], policy: null }) });
    expect(await runCompanyLockCli(["status", "--tenant", TENANT], unreadable.ctx)).toBe(0);
    const text = unreadable.out.join("\n");
    expect(text).toContain("ULESELIG");
    expect(text).toContain("UKJENT verdi: behandles som high");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("\\u{1b}");
    // B-L3: advarselen er ærlig om hva som gjelder i drift (siste LESBARE versjon, aldri en påstand om «aldri slakkere»), og gjeldende policy oppgir versjonen
    expect(text).toContain("den siste LESBARE versjonen gjelder");
    expect(text).not.toContain("aldri en slakkere");
    // (fiks-runde 2, CLI02) en ADVARSEL (ikke en merknad) på en egen linje, og kun når en versjon er uleselig
    expect(unreadable.out.filter((line) => line.startsWith("ADVARSEL: en uleselig versjon hoppes over i drift"))).toHaveLength(1);
    const readable = harness();
    expect(await runCompanyLockCli(["status", "--tenant", TENANT], readable.ctx)).toBe(0);
    expect(readable.out.filter((line) => line.startsWith("ADVARSEL"))).toEqual([]);
    expect(readable.out.join("\n")).toMatch(/Gjeldende policy \(v\?\)|Gjeldende policy \(v\d+\)/);
    const withVersion = harness({ status: () => Promise.resolve({ tenant_id: TENANT, tier_raw: "elevated", tier_effective: "elevated", unknown_tier: false, has_organization_profile: true, versions: [], policy: DEFAULT_ORG_LOCK_POLICY, policy_version: 3 }) });
    await runCompanyLockCli(["status", "--tenant", TENANT], withVersion.ctx);
    expect(withVersion.out.join("\n")).toContain("Gjeldende policy (v3):");
  });

  it("list-invalid-tiers (A-L3) er en ren lesing uten flagg og uten --confirm: tom liste sier det, funnene skrives terminaltrygt med advarselen og veien ut (set-tier), og ingenting endres", async () => {
    const none = harness();
    expect(await runCompanyLockCli(["list-invalid-tiers"], none.ctx)).toBe(0);
    expect(none.calls.map((c) => c.name)).toEqual(["listInvalidTiers"]);
    expect(none.out.join("\n")).toContain("0 organisasjon(er)");
    expect(none.out.join("\n")).not.toContain("ADVARSEL");
    const some = harness({ listInvalidTiers: () => Promise.resolve([{ tenant_id: "tenant-a", tier_raw: "tier_x" }, { tenant_id: "tenant-b", tier_raw: "evil\u001b[31m" }]) });
    expect(await runCompanyLockCli(["list-invalid-tiers"], some.ctx)).toBe(0);
    const text = some.out.join("\n");
    expect(text).toContain("2 organisasjon(er)");
    expect(text).toContain("tenant-a: tier «tier_x»");
    expect(text).toContain("tenant-b");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("NOT VALID");
    expect(text).toContain("set-tier --tenant T");
    // (fiks-runde 2, CLI02) advarselen er en ADVARSEL (ikke en merknad: en eier skal ikke kunne overse at hver oppdatering av organisasjonsraden avvises) og står kun når det finnes funn
    expect(some.out.filter((line) => line.startsWith("ADVARSEL: tier-vokabularets CHECK-kontroll"))).toHaveLength(1);
    expect(none.out.filter((line) => line.startsWith("ADVARSEL"))).toEqual([]);
    // kun uten flagg: --tenant og --confirm er ukjente flagg
    for (const argv of [["list-invalid-tiers", "--tenant", TENANT], ["list-invalid-tiers", "--confirm", TENANT], ["list-invalid-tiers", "x"]]) {
      const h = harness();
      expect(await runCompanyLockCli(argv, h.ctx), argv.join(" ")).toBe(2);
      expect(h.calls).toEqual([]);
    }
  });
});

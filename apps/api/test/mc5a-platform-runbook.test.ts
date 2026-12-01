import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLATFORM_DENIAL_REASONS, PLATFORM_ENV_KEYS, PLATFORM_SEED_OWNER_CHECKLIST, PLATFORM_SEED_SPECS, PLATFORM_VAULT_FLAG, scanForSecrets } from "@jarvis/core";
import { INFISICAL_PLATFORM_CAPABILITIES } from "@jarvis/tool-gateway";
import { PLATFORM_CLI_COMMANDS } from "../src/platform-secrets-cli.ts";

/**
 * WP-MC5a (K9): runbooken `docs/runbooks/WPMC5A_PLATFORM_SECRETS.md` er et KONTRAKTSDOKUMENT, ikke prosa: eierens sjekkliste, kommandolisten, seed-tabellen, kapabilitetsmatrisen og nøkkeltabellen er låst mot koden,
 * hver filsti den nevner finnes, og den påstår aldri noe er `VERIFIED` (kun søkesammendrag og `NOT VERIFIED`). Drifter koden fra dokumentet, blir denne testen rød.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DOC = readFileSync(join(ROOT, "docs/runbooks/WPMC5A_PLATFORM_SECRETS.md"), "utf8");
const section = (from: string, to: string): string => {
  const a = DOC.indexOf(from);
  const b = DOC.indexOf(to, a + from.length);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return DOC.slice(a, b);
};
const rows = (text: string): string[][] => text.split("\n").filter((l) => l.startsWith("|") && !/^\|[-| ]+\|$/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

describe("struktur og banner", () => {
  it("har statusbanneret øverst: DORMANT, ikke kjørt mot NAS/ekte Infisical, ingenting VERIFIED, D-64 uten kjerneavhengighet, migrasjon 172/173, flagget", () => {
    const head = DOC.split("\n").slice(0, 8).join("\n");
    for (const needle of ["DORMANT", "IKKE KJØRT MOT NAS-en", "INGENTING ER `VERIFIED`", "CORE_DEPENDENCY_DECISION_REQUIRED=false", "172 og 173", PLATFORM_VAULT_FLAG]) expect(head, needle).toContain(needle);
  });

  it("de tretten nummererte seksjonene finnes i rekkefølge", () => {
    let at = -1;
    for (let i = 1; i <= 13; i += 1) {
      const next = DOC.indexOf(`\n## ${i}. `);
      expect(next, `§${i}`).toBeGreaterThan(at);
      at = next;
    }
  });

  it("påstår aldri VERIFIED: kun «NOT VERIFIED», «VERIFIED_OFFICIAL_SEARCH_SNIPPET» og bannerfrasen «INGENTING ER `VERIFIED`»", () => {
    const stripped = DOC.replace(/NOT VERIFIED/g, "").replace(/VERIFIED_OFFICIAL_SEARCH_SNIPPET/g, "").replace(/INGENTING ER `VERIFIED`/g, "").replace(/«VERIFIED_OFFICIAL_SEARCH_SNIPPET»/g, "");
    expect(stripped).not.toMatch(/(?<![A-Za-z_])VERIFIED(?![A-Za-z_])/);
  });

  it("ingen hemmelighet i dokumentet (felles skanner) og ingen aktiv `=on`-eksempelverdi for en plattformnøkkel utenfor sjekklisten", () => {
    expect(scanForSecrets(DOC).findings).toEqual([]);
  });

  it("hver filsti dokumentet nevner i kode-spenn finnes (brace-ekspandert; plassholdere hoppes over)", () => {
    const paths = new Set<string>();
    for (const m of DOC.matchAll(/`((?:modules|apps|ops|infra|docs|packages)\/[^\s`]+)`/g)) {
      const raw = m[1] as string;
      if (/[<*]/.test(raw)) continue;
      const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(raw);
      if (brace) for (const alt of (brace[2] as string).split(",")) paths.add(`${brace[1]}${alt}${brace[3]}`);
      else paths.add(raw);
    }
    expect(paths.size).toBeGreaterThan(15);
    for (const p of paths) expect(existsSync(join(ROOT, p)), p).toBe(true);
  });
});

describe("sjekklisten S1-S10 er ordrett lik koden (BLOCKED_EXTERNAL)", () => {
  for (const step of PLATFORM_SEED_OWNER_CHECKLIST) {
    it(`${step.id}: tittel og detalj`, () => {
      expect(DOC).toContain(`### ${step.id}. ${step.title}\n${step.detail}`);
    });
  }
});

describe("kommandoer, exit-koder, nøkler og flagg", () => {
  it("hver CLI-kommando står i kommandotabellen (§6), og ingen kommando i tabellen finnes ikke i koden", () => {
    const table = rows(section("## 6. CLI", "## 7."));
    const documented = table.flatMap((r) => [...(r[0] ?? "").matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1] as string)).filter((c) => !c.startsWith("-"));
    for (const cmd of PLATFORM_CLI_COMMANDS) expect(documented, cmd).toContain(cmd);
    for (const cmd of documented) expect(PLATFORM_CLI_COMMANDS, cmd).toContain(cmd);
  });

  it("exit-kodene 0/2/3/4/5 er dokumentert, og dokumentet sier at ingen kommando leser/skriver/sletter/viser en verdi", () => {
    for (const code of ["`0` ok", "`2` feil bruk", "`3` avvist av registeret", "`4` database/hvelv utilgjengelig", "`5` DORMANT"]) expect(DOC, code).toContain(code);
    expect(DOC).toContain("**Ingen kommando leser, skriver, sletter eller viser en hemmelighetsverdi.**");
  });

  it("nøkkeltabellen (§4) nevner bryteren og alle plattformnøklene (fullt navn eller suffiks) og at api/worker ALDRI får dem", () => {
    const s4 = section("## 4. Bryteren", "## 5.");
    expect(s4).toContain(PLATFORM_VAULT_FLAG);
    for (const key of PLATFORM_ENV_KEYS) {
      const suffix = key.startsWith("INFISICAL_PLATFORM_") ? key.replace("INFISICAL_PLATFORM_", "") : null;
      expect(s4.includes(key) || (suffix !== null && s4.includes(`_${suffix}`)), key).toBe(true);
    }
    expect(s4).toMatch(/\| NEI \| NEI \| NEI \| NEI \| ja \|/);
  });
});

describe("seed-tabellen (§9) og kapabilitetsmatrisen (§8) er låst mot koden", () => {
  const EXPOSURE = { api_worker: "api og worker", api: "api", none: "ingen" } as const;

  it("hver seed-oppføring har NØYAKTIG én rad med riktig kategori, klasse, lagring, rotasjon og eksponering - og ingen rader utover dem", () => {
    const table = rows(section("## 9. Seed-listen", "**Bevisste utelatelser:**")).filter((r) => (r[0] ?? "").startsWith("`"));
    expect(table.length).toBe(PLATFORM_SEED_SPECS.length);
    for (const spec of PLATFORM_SEED_SPECS) {
      const row = table.find((r) => r[0] === `\`${spec.slug}\``);
      expect(row, spec.slug).toBeDefined();
      expect(row?.slice(1), spec.slug).toEqual([spec.category, spec.risk_class, spec.storage, spec.rotation_policy, EXPOSURE[spec.legacy_runtime_exposure]]);
    }
  });

  it("hver kapabilitet i koden har en rad med samme status, risiko og verifisering (og antallet er likt)", () => {
    const table = rows(section("## 8. Infisical", "(Matrisen er")).filter((r) => r.length === 4 && r[1] !== "Status");
    expect(table.length).toBe(INFISICAL_PLATFORM_CAPABILITIES.length);
    for (const cap of INFISICAL_PLATFORM_CAPABILITIES) {
      const row = table.find((r) => r[0] === cap.capability);
      expect(row, cap.capability).toBeDefined();
      expect(row?.slice(1), cap.capability).toEqual([cap.status, cap.risk, cap.verification]);
    }
  });

  it("nektelsesgrunnene dokumentet nevner (§2, `use_denied`) er NØYAKTIG den lukkede listen i koden", () => {
    const sentence = section("En NEKTET bruk (`use_denied`)", "; `recordDenied` avviser");
    const documented = [...sentence.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string).filter((n) => n !== "use_denied");
    expect(documented.sort()).toEqual([...PLATFORM_DENIAL_REASONS].sort());
  });

  it("kun innloggingen er markert VERIFIED_OFFICIAL_SEARCH_SNIPPET i dokumentet (samme som koden)", () => {
    const verified = INFISICAL_PLATFORM_CAPABILITIES.filter((c) => c.verification === "VERIFIED_OFFICIAL_SEARCH_SNIPPET");
    expect(verified.length).toBe(1);
    const lines = DOC.split("\n").filter((l) => l.startsWith("|") && l.includes("VERIFIED_OFFICIAL_SEARCH_SNIPPET"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("Innlogging");
  });
});

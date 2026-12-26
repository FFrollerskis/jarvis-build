import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ORG_DIRECT_WRITE_AUDIT_TYPE, ORG_DIRECT_WRITE_SOURCES } from "@jarvis/core";
import { MC_PER_ORG_FANOUT_ENV, ORG_RUNTIME_AUDIT_TYPES, ORG_RUNTIME_ERROR_CODES, ORG_RUNTIME_GATE_AUDIT_TYPE, ORG_RUNTIME_GATE_CODES, ORG_RUNTIME_SIGNAL_KINDS, PER_ORG_FANOUT_MODES, SWEEP_EXCLUSION_CODES, perOrgFanoutConfigProblems } from "@jarvis/contracts";
import {
  CONNECTION_FACTS_NOT_READ, NON_FANOUT_SCHEDULER_JOBS, ORG_FACTS_TIMEOUT_BOUNDS, ORG_FACTS_TIMEOUT_MS, ORG_RUNTIME_DEFAULT_CACHE_MAX_ENTRIES, ORG_RUNTIME_DEFAULT_CACHE_TTL_MS, ORG_RUNTIME_MAX_CACHE_TTL_MS, SWEEP_REGISTRY, decideSweepTarget
} from "@jarvis/core";
import { ROTATION_TARGET_LIMIT, orgRuntimeConfig } from "../src/org-runtime-wiring.ts";
import { UNGATED_BASELINE } from "./support/org-direct-writers.ts";
import { REPO_ROOT, productionSourceFiles, readRepoFile, scanFanoutFunctions } from "./support/org-runtime-ast.ts";

/**
 * WP-MC9 del a (A7): dokumentvakt for `docs/runbooks/WPMC9_ORG_RUNTIME.md`. Runbooken er et KONTRAKTSDOKUMENT: registertabellen, avgjørelsestabellen, kodene, flagget og tallene i den er last mot koden (aldri hardkodet her), og hver filsti den nevner finnes.
 * En endring av registeret, en kode eller et tall feller testen til dokumentet er oppdatert. Påstanden «BUILT_UNWIRED» er knyttet til om wiring-modulen finnes: når del b lander, feller testen dokumentet til tilstanden er byttet (ikke en stille løgn).
 */
const DOC = readRepoFile("docs/runbooks/WPMC9_ORG_RUNTIME.md");
const WIRING = "apps/api/src/org-runtime-wiring.ts";
const wired = existsSync(`${REPO_ROOT}${WIRING}`);

const section = (from: string, to: string): string => {
  const start = DOC.indexOf(from);
  const end = DOC.indexOf(to, start + from.length);
  expect(start, `overskrift ${from}`).toBeGreaterThanOrEqual(0);
  expect(end, `overskrift ${to}`).toBeGreaterThan(start);
  return DOC.slice(start, end);
};

/** Én nivå klammeutvidelse: `a/{b,c}.ts` blir `a/b.ts` og `a/c.ts`. */
function expand(path: string): string[] {
  const m = path.match(/^(.*)\{([^}]+)\}(.*)$/);
  return m === null ? [path] : m[2]!.split(",").map((part) => `${m[1]}${part}${m[3]}`);
}

describe("tilstand og ærlighet", () => {
  it("tilstanden i dokumentet stemmer med om wiring-modulen finnes (BUILT_UNWIRED kun uten den)", () => {
    expect(DOC.includes("**Tilstand: BUILT_UNWIRED")).toBe(!wired);
    for (const needle of ["IKKE KJØRT MOT NAS-en", "INGENTING ER `VERIFIED`", "CORE_DEPENDENCY_DECISION_REQUIRED=false", "DORMANT", "NOT VERIFIED", "DEFERRED", "PARTIAL"]) expect(DOC, needle).toContain(needle);
  });

  it("ingen linje påstår `VERIFIED` uten å si NOT VERIFIED (kun «INGENTING ER `VERIFIED`» og statusordlisten er lov)", () => {
    for (const line of DOC.split("\n")) {
      if (!line.includes("VERIFIED")) continue;
      expect(/NOT VERIFIED|INGENTING ER `VERIFIED`|Statusord:/.test(line), line.slice(0, 120)).toBe(true);
    }
  });

  it("dokumentet inneholder ingen e-postadresse eller IP-adresse (offentlig repo)", () => {
    expect(DOC).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(DOC).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });
});

describe("registeret: tabellen er registerets rader, ikke en kopi som kan råtne", () => {
  const rowOf = (s: { job_name: string; fn: string; catalog: string; identity: string; credentials: string; connector_ids: readonly string[]; uses_model: boolean; audience: string; retention: boolean; scheduler_link: string }): string =>
    `| \`${s.job_name}\` | \`${s.fn}\` | ${s.catalog} | ${s.identity} | ${s.credentials} | ${s.connector_ids.length === 0 ? "-" : s.connector_ids.map((c) => `\`${c}\``).join(", ")} | ${s.uses_model ? "ja" : "nei"} | ${s.audience} | ${s.retention ? "ja" : "nei"} | ${s.scheduler_link} |`;

  it("HVER av de 24 registerradene har nøyaktig sin tabellrad, og tabellen har ingen flere", () => {
    const table = section("## 4. Sveipregisteret", "Katalog: `business`");
    const rows = table.split("\n").filter((l) => /^\| `[a-z-]+` \| `run\w+ForAllTenants` \|/.test(l));
    expect(rows).toHaveLength(24);
    expect(SWEEP_REGISTRY.size).toBe(24);
    for (const spec of SWEEP_REGISTRY.values()) expect(rows, spec.job_name).toContain(rowOf(spec));
  });

  it("«23 filer / 24 funksjoner» er tallene i produksjonskoden (AST over filene som nevner ForAllTenants)", () => {
    const found = productionSourceFiles().flatMap((file) => {
      const text = readRepoFile(file);
      return /ForAllTenants\s*\(/.test(text) ? scanFanoutFunctions(file, text) : [];
    });
    expect(found).toHaveLength(24);
    expect(new Set(found.map((f) => f.file)).size).toBe(23);
    expect(DOC).toContain("23 filer / 24 funksjoner");
  });

  it("de fem ikke-fan-out-jobbene står i dokumentet (av 29 blokker)", () => {
    expect(NON_FANOUT_SCHEDULER_JOBS).toHaveLength(5);
    const paragraph = section("**Ikke fan-out", "**Inventar");
    expect(paragraph).toContain("5 av 29");
    for (const job of NON_FANOUT_SCHEDULER_JOBS) expect(paragraph, job.job_name).toContain(`\`${job.job_name}\``);
  });
});

describe("avgjørelsestabellen: hva en ekstern org får og ikke får er det avgjørelsesfunksjonen faktisk gir", () => {
  const env = { connections_mode: "off" } as const;
  const decide = (profile: { ownership_relation: "external"; lifecycle_state: "active" } | null, spec: Parameters<typeof decideSweepTarget>[0]): ReturnType<typeof decideSweepTarget> =>
    decideSweepTarget(spec, { tenant_kind: "business", profile, external_in_owner_tenants: false }, CONNECTION_FACTS_NOT_READ, env);
  const external = { ownership_relation: "external", lifecycle_state: "active" } as const;

  it("de tretten som en ekstern org får står i avsnittet, og de 11 øvrige har en tabellrad med koden avgjørelsen gir (uten profil: org_profile_missing)", () => {
    const includedSpecs = [...SWEEP_REGISTRY.values()].filter((s) => decide(external, s).kind === "include");
    const excluded = [...SWEEP_REGISTRY.values()].filter((s) => decide(external, s).kind === "exclude");
    expect(includedSpecs).toHaveLength(13);
    expect(excluded).toHaveLength(11);
    const text = section("**En ekstern org (og en org uten profil) får disse tretten sveipene:**", "RT4 lukkes");
    // Antallet i teksten er det avgjørelsen gir (ikke et hardkodet tall som kan råtne uten at noen merker det).
    const cut = `De øvrige ${excluded.length} får den IKKE`;
    expect(text, "antallet øvrige sveip i teksten").toContain(cut);
    for (const spec of includedSpecs) {
      expect(text.split(cut)[0], spec.job_name).toContain(`\`${spec.job_name}\``);
      expect(decide(null, spec).kind, spec.job_name).toBe("include");
    }
    for (const spec of excluded) {
      const d = decide(external, spec);
      expect(text, spec.job_name).toContain(`| \`${spec.job_name}\` | \`${d.kind === "exclude" ? d.code : ""}\` |`);
      expect(decide(null, spec)).toEqual({ kind: "exclude", code: "org_profile_missing" });
    }
  });

  it("alle lukkede koder (ekskludering, feil, revisjonstype, signal) er omtalt i backticks", () => {
    for (const code of [...SWEEP_EXCLUSION_CODES, ...ORG_RUNTIME_ERROR_CODES, ...ORG_RUNTIME_AUDIT_TYPES, ...ORG_RUNTIME_SIGNAL_KINDS]) expect(DOC, code).toContain(`\`${code}\``);
  });

  it("avsnitt 7: HVER punktliste har hele sitt lukkede kodesett (ikke bare omtalt et sted i dokumentet)", () => {
    const bullet = (head: string): string => DOC.split("\n").find((l) => l.startsWith(`- **${head}`)) ?? "";
    const sets: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["Revisjon", ORG_RUNTIME_AUDIT_TYPES], ["Signal:", ORG_RUNTIME_SIGNAL_KINDS], ["Ekskluderingskoder:", SWEEP_EXCLUSION_CODES], ["Feilkoder:", ORG_RUNTIME_ERROR_CODES]
    ];
    for (const [head, codes] of sets) {
      const line = bullet(head);
      expect(line, `punktlisten ${head}`).not.toBe("");
      for (const code of codes) expect(line, `${head} ${code}`).toContain(`\`${code}\``);
    }
  });

  it("avgjørelsestabellen har rad 0-9 i prøverekkefølge, og de eksterne kodene står i rekkefølgen avgjørelsen prøver dem", () => {
    const table = section("## 5. Avgjørelsestabellen", "Kun NØYAKTIG");
    const rows = table.split("\n").filter((l) => /^\| \d \|/.test(l));
    expect(rows.map((r) => r.split("|")[1]!.trim())).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    const order = ["external_tenant_in_owner_tenants", "external_org_owner_identity", "external_org_owner_audience", "external_org_model_egress_unsettled", "external_org_shared_credential", "external_org_no_own_connection"];
    const positions = order.map((code) => table.indexOf(`\`${code}\``));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("flagg, tall og filer", () => {
  it("flagget, modusene og de tre oppstartsproblemene er kodens", () => {
    expect(DOC).toContain(`\`${MC_PER_ORG_FANOUT_ENV}\``);
    for (const mode of PER_ORG_FANOUT_MODES) expect(DOC, mode).toContain(`\`${mode}\``);
    const problems = new Set([
      ...perOrgFanoutConfigProblems({ [MC_PER_ORG_FANOUT_ENV]: "nonsense" }),
      ...perOrgFanoutConfigProblems({ [MC_PER_ORG_FANOUT_ENV]: "observe" }),
      ...perOrgFanoutConfigProblems({ [MC_PER_ORG_FANOUT_ENV]: "enforce", JARVIS_ENV: "nonsense" })
    ]);
    expect([...problems].sort()).toEqual(["per_org_fanout_environment_invalid", "per_org_fanout_environment_missing", "per_org_fanout_mode_invalid"]);
    for (const problem of problems) expect(DOC, problem).toContain(`\`${problem}\``);
  });

  it("«står ennå IKKE i service-env, compose og .env.example» gjelder bare så lenge flagget faktisk ikke står der", () => {
    const places = ["infra/local/service-env.mjs", ".env.example"].map((p) => readRepoFile(p).includes(MC_PER_ORG_FANOUT_ENV));
    expect(DOC.includes("Variabelen står ennå IKKE i")).toBe(!places.some(Boolean));
  });

  it("cache-tallene og tak på dedupe er kodens", () => {
    expect(DOC).toContain(`standard ${ORG_RUNTIME_DEFAULT_CACHE_TTL_MS / 1000} s, høyst ${ORG_RUNTIME_MAX_CACHE_TTL_MS / 1000} s, ${ORG_RUNTIME_DEFAULT_CACHE_MAX_ENTRIES} oppføringer`);
    const dedupe = readRepoFile("modules/core/src/org-runtime/planner.ts").match(/AUDIT_DEDUPE_MAX_KEYS = ([\d_]+)/);
    expect(dedupe).not.toBeNull();
    expect(DOC).toContain(`FIFO-tak ${Number(dedupe![1]!.replace(/_/g, ""))}`);
  });

  it("hver filsti dokumentet nevner finnes; wiring-modulen finnes kun hvis tilstanden ikke lenger er BUILT_UNWIRED", () => {
    const paths = new Set([...DOC.matchAll(/`((?:apps|modules|packages|docs|infra|config)\/[A-Za-z0-9_./{},-]+)`/g)].map((m) => m[1]!));
    expect(paths.size).toBeGreaterThan(10);
    for (const raw of paths) {
      for (const path of expand(raw)) {
        if (path === WIRING) {
          expect(existsSync(`${REPO_ROOT}${path}`), path).toBe(wired);
          continue;
        }
        expect(existsSync(`${REPO_ROOT}${path}`), path).toBe(true);
      }
    }
  });

  it("hver testfil dokumentet navngir (`wpmc9-...`) finnes i riktig pakke", () => {
    const where: Record<string, string> = {
      "wpmc9-org-runtime": "packages/contracts/test", "wpmc9-scope": "modules/core/test", "wpmc9-decision": "modules/core/test", "wpmc9-install": "modules/core/test", "wpmc9-planner": "modules/core/test", "wpmc9-planner-db": "modules/core/test",
      "wpmc9-registry": "modules/core/test", "wpmc9-guards": "apps/api/test", "wpmc9-fanout": "apps/api/test", "wpmc9-runbook": "apps/api/test", "wpmc9-embedding-local": "apps/api/test",
      "wpmc9-facts": "modules/core/test", "wpmc9-facts-timeout": "modules/core/test", "wpmc9-facts-timeout-db": "modules/core/test", "wpmc9-jumps": "apps/api/test", "wpmc9-outcome-ledger-sweep": "apps/api/test",
      "wpmc9-gate": "modules/core/test", "wpmc9-org-gate": "modules/tool-gateway/test", "wpmc9-startup-wiring": "apps/api/test", "wpmc9-boot-smoke": "apps/api/test", "wpmc9-fanout-flow": "apps/api/test",
      "wpmc9d-org-direct-write": "modules/core/test", "wpmc9d-direct-writers": "apps/api/test", "wpmc9d-direct-writers-flow": "apps/api/test"
    };
    const named = new Set([...DOC.matchAll(/`(wpmc9d?-[a-z-]+)`/g)].map((m) => m[1]!));
    expect(named.size).toBeGreaterThanOrEqual(9);
    for (const name of named) {
      expect(where[name], `ukjent testnavn ${name}`).toBeDefined();
      expect(existsSync(`${REPO_ROOT}${where[name]}/${name}.test.ts`), name).toBe(true);
    }
  });

  it("migrasjonen dokumentet viser til (MC2-bakfyllingen) finnes", () => {
    expect(DOC).toContain("161_org_profile_backfill.sql");
    expect(existsSync(`${REPO_ROOT}modules/core/src/db/migrations/161_org_profile_backfill.sql`)).toBe(true);
    expect(readFileSync(`${REPO_ROOT}modules/core/src/db/migrations/161_org_profile_backfill.sql`, "utf8").length).toBeGreaterThan(100);
  });

  it("dokumentet har alle seksjonene byggeordren krever (koblet/ikke koblet, registeret og nytt sveip, tabellen, flagg og aktivering, rollback, retensjon, NOT VERIFIED/DEFERRED/PARTIAL)", () => {
    for (const heading of ["## 2. Hva som er koblet, og hva som IKKE er det", "## 4. Sveipregisteret (A3) og hvordan et NYTT sveip legges inn", "## 5. Avgjørelsestabellen", "## 6. Flagg, moduser og aktiveringsrekkefølge", "## 8. Retensjon", "## 9. NOT VERIFIED, DEFERRED, PARTIAL"]) expect(DOC, heading).toContain(heading);
    for (const needle of ["**Slik legger du inn et nytt sveip:**", "kjør bakfyllingen før `enforce`", "`observe` først", "Rollback:", "Aldri for en ekstern org før eierens punkter"]) expect(DOC, needle).toContain(needle);
  });
});

describe("fiksrunde 1 (F6): tidsgrenser, modellegress, aktiveringsvilkår, lead-beslutninger og krav til del b og c", () => {
  const externalProfile = { ownership_relation: "external", lifecycle_state: "active" } as const;
  const externalOrgDecision = (spec: Parameters<typeof decideSweepTarget>[0]): ReturnType<typeof decideSweepTarget> =>
    decideSweepTarget(spec, { tenant_kind: "business", profile: externalProfile, external_in_owner_tenants: false }, CONNECTION_FACTS_NOT_READ, { connections_mode: "off" });

  it("avsnitt 3: tidsgrensene på faktalesingene er kodens (standard og grenser), og tidsavbruddet er omtalt", () => {
    expect(DOC).toContain(`\`ORG_FACTS_TIMEOUT_MS\` (standard ${ORG_FACTS_TIMEOUT_MS / 1000} s; injiserbar som heltall ${ORG_FACTS_TIMEOUT_BOUNDS.min}..${ORG_FACTS_TIMEOUT_BOUNDS.max} ms`);
    for (const needle of ["`org_facts_timeout`", "`OrgFactsTimeoutError`", "`OrgFactsConfigError`", "`modules/core/src/org-runtime/timebox.ts`"]) expect(DOC, needle).toContain(needle);
  });

  it("avsnitt 4: `uses_model` betyr modellegress, og akkurat memory-retention-sweep og situation-sweep er `uses_model: true` i registeret", () => {
    expect([...SWEEP_REGISTRY.values()].filter((s) => s.uses_model).map((s) => s.job_name).sort()).toEqual(["memory-retention-sweep", "situation-sweep"]);
    expect(DOC).toMatch(/Kun `memory-retention-sweep` \([^)]*\) og `situation-sweep` \([^)]*\) er `uses_model: true`/);
    expect(DOC).toContain("**Hva `uses_model` betyr (fiksrunde 1, F3):** MODELLEGRESS");
  });

  it("avsnitt 6 og 8: den ENESTE retensjonsraden en ekstern org mister er memory-retention-sweep, og aktiveringsvilkåret (MC6b eller en modellfri konsolidering) står i dokumentet", () => {
    expect([...SWEEP_REGISTRY.values()].filter((s) => s.retention && externalOrgDecision(s).kind === "exclude").map((s) => s.job_name)).toEqual(["memory-retention-sweep"]);
    const activation = DOC.split("\n").find((l) => l.startsWith("- **Aktiveringsrekkefølge")) ?? "";
    expect(activation).toContain("ingen ekstern org aktiveres før MC6b");
    expect(activation).toContain("modellfri konsolideringsvariant av `memory-retention-sweep`");
    expect(section("## 8. Retensjon", "## 9. NOT VERIFIED")).toContain("KUN `memory-retention-sweep`");
  });

  it("avsnitt 10 og 11: lead-beslutningene Q1-Q7 (én rad hver, under D-497) og kravene til del b og c står i dokumentet", () => {
    const decisions = section("## 10. Lead-beslutninger etter reviewene", "## 11. Kjente avgrensninger");
    expect(decisions).toContain("lead-beslutning under D-497");
    expect(decisions.split("\n").filter((l) => /^\| Q\d \|/.test(l)).map((l) => l.split("|")[1]!.trim())).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7"]);
    const limits = DOC.slice(DOC.indexOf("## 11. Kjente avgrensninger"));
    expect(limits.length).toBeGreaterThan(500);
    for (const needle of [
      "de 24 registrerte sveipene", "ÉN funksjon som gir enten modusen ELLER problemene", "MÅ feile lukket", "aldri fra et bufret objekt", "`DEFERRED` til del b",
      "FEILER når `installOrgRuntime`-linjen fjernes", "alarm på `audit_failed > 0`", "`org_facts_unavailable`", "FØR `enforce` kan slås på", "MC2/c"
    ]) expect(limits, needle).toContain(needle);
  });
});

describe("del b: oppstarten og porten (tekstene er kodens)", () => {
  const env = (mode: string, extra: Record<string, string> = {}): Record<string, string> => ({ [MC_PER_ORG_FANOUT_ENV]: mode, ...extra });
  const problemsOf = (e: Record<string, string>, over: { tenants?: string[]; membershipEnabled?: boolean; signalSinkConnected?: boolean } = {}): string[] => {
    const config = orgRuntimeConfig({ env: e, ownerTenantId: "t", tenants: over.tenants ?? ["t"], membershipEnabled: over.membershipEnabled ?? true, signalSinkConnected: over.signalSinkConnected ?? true });
    return config.ok ? [] : [...config.problems];
  };

  it("de lukkede oppstartsproblemene (fra konfigurasjonskontrollen og wiring-filen) står i backticks", () => {
    const fromConfig = [
      ...problemsOf(env("nonsense")), ...problemsOf(env("observe")), ...problemsOf(env("observe", { JARVIS_ENV: "nonsense" })),
      ...problemsOf(env("observe", { JARVIS_ENV: "dev" }), { tenants: [] }),
      ...problemsOf(env("enforce", { JARVIS_ENV: "dev" }), { membershipEnabled: false, signalSinkConnected: false })
    ];
    const wiring = readRepoFile(WIRING);
    const fromSource = [...wiring.matchAll(/"(per_org_fanout_[a-z0-9_]+)"/g)].map((m) => m[1]!);
    const all = new Set([...fromConfig, ...fromSource]);
    expect(all.size).toBeGreaterThanOrEqual(7);
    for (const problem of all) expect(DOC, problem).toContain(`\`${problem}\``);
  });

  it("porten: kodene og revisjonstypen står på ÉN punktlinje, og loggnavnene i wiring-filen står i dokumentet", () => {
    const line = DOC.split("\n").find((l) => l.startsWith("- **Port (del b):**")) ?? "";
    for (const code of [...ORG_RUNTIME_GATE_CODES, ORG_RUNTIME_GATE_AUDIT_TYPE]) expect(line, code).toContain(`\`${code}\``);
    const names = new Set([...readRepoFile(WIRING).matchAll(/msg: "(mc_org_runtime_[a-z_]+)"/g)].map((m) => m[1]!));
    expect(names.size).toBeGreaterThanOrEqual(5);
    for (const name of names) expect(DOC, name).toContain(`\`${name}\``);
  });

  it("rotasjonstaket er kodens", () => {
    expect(DOC).toContain(`høyst ${ROTATION_TARGET_LIMIT} org-er`);
  });
});


describe("del d: direkte skrivere (kildene, revisjonstypen og tallet er kodens)", () => {
  it("avsnitt 13 nevner hver kilde og revisjonstypen, og tallet uten port er inventarets grunnlinje", () => {
    const text = DOC.slice(DOC.indexOf("## 13. Direkte skrivere (del d)"));
    for (const source of ORG_DIRECT_WRITE_SOURCES) expect(text, source).toContain(`\`${source}\``);
    expect(text).toContain(`\`${ORG_DIRECT_WRITE_AUDIT_TYPE}\``);
    expect(text).toContain(`${UNGATED_BASELINE} ruter uten port`);
  });
});

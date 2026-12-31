import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-OPS2b: portmanifestet er festet. Alt som avgjør HVA en port gjør, NÅR den kjører og OM den kan bli rød (argv, fallback, jobb, status, blokkering, forutsetninger, frist, hendelser, målinger, tak og
 * `ci`-blokken) står her, skrevet ut for hånd. En endring i `config/ci/gates.json` må derfor stå i to filer: ingen port kan tømmes, slås av eller få et løsere tak med grønne tester. Tittel og begrunnelse
 * er prosa og er ikke festet.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const manifest = JSON.parse(readFileSync(join(ROOT, "config/ci/gates.json"), "utf8"));

const ALL = ["push", "pull_request", "local"];
const node = (...args) => ["node", ...args];
const tools = ["age", "age-keygen", "pg_dump", "pg_restore", "pg_dumpall", "psql"];
const active = { status: "active", blocking: true };
const testsMetric = [{ name: "tests_passed", regex: "^\\s*Tests\\s+.*?(\\d+) passed", absent_means: null }];

const PINNED = [
  {
    id: "dependency-check",
    argv: node("--experimental-transform-types", "--no-warnings", "{tool_root}/ops/evolution/dependency-check.ts", "--cwd", "{root}", "--base", "{base_ref}"),
    job: "supply-chain",
    ...active,
    needs: ["git_base_ref"],
    timeout_minutes: 5,
    on: ["pull_request", "local"],
    ci: { step_name: "Dependency check (EV-7)", if: "github.event_name == 'pull_request'", env: { JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}" } }
  },
  {
    id: "install-scripts",
    argv: node("--experimental-transform-types", "--no-warnings", "{tool_root}/ops/supply/install-scripts.ts", "--cwd", "{root}"),
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 5,
    on: ALL,
    ci: { step_name: "Install scripts allowlist (EV-7)" }
  },
  {
    id: "supply-risk",
    argv: node("--experimental-transform-types", "--no-warnings", "{tool_root}/ops/supply/risk.ts", "--cwd", "{root}", "--base", "{base_ref}", "--fetch"),
    job: "supply-chain",
    ...active,
    needs: ["git_base_ref"],
    timeout_minutes: 10,
    on: ["pull_request", "local"],
    ci: { step_name: "Supply risk for new packages (EV-7)", if: "github.event_name == 'pull_request' && !cancelled()", env: { JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}" } }
  },
  {
    id: "sbom",
    argv: node("--experimental-transform-types", "--no-warnings", "{tool_root}/ops/supply/sbom.ts", "check", "--cwd", "{root}"),
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 5,
    on: ALL,
    ci: { step_name: "SBOM check (EV-7)" }
  },
  {
    id: "backup-tooling-present",
    argv: node("ops/ci/check-tools.mjs", ...tools),
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 2,
    on: ALL,
    ci: { step_name: "Backup tooling present (age + PostgreSQL client)" }
  },
  {
    id: "containment",
    argv: ["pnpm", "check:containment"],
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 5,
    on: ALL,
    ci: { step_name: "Containment invariants (JARVIS-001/002/008/009/080/089)", replaces: "pnpm check:containment" }
  },
  {
    id: "program-index-report",
    argv: node("--experimental-transform-types", "--no-warnings", "packages/contracts/scripts/program-index.ts", "report"),
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 5,
    on: ALL,
    metrics: [{ name: "findings", regex: "^Funn: (\\d+) ", absent_means: null }],
    ratchet: { metric: "findings", max: 0 },
    ci: { step_name: "Program index report (0 findings)" }
  },
  {
    id: "schema-classes",
    argv: ["pnpm", "check:schema-classes"],
    job: "build-test",
    ...active,
    needs: ["non_root"],
    fallback: { when_unmet: ["non_root"], argv: ["pnpm", "check:schema-classes", "--static"] },
    timeout_minutes: 20,
    on: ALL,
    ci: { step_name: "Schema classes" }
  },
  {
    id: "lint",
    argv: ["pnpm", "lint"],
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 20,
    on: ALL,
    ci: { step_name: "Lint", replaces: "pnpm lint" }
  },
  {
    id: "typecheck",
    argv: ["pnpm", "typecheck"],
    job: "build-test",
    ...active,
    needs: [],
    timeout_minutes: 30,
    on: ALL,
    ci: { step_name: "Typecheck", replaces: "pnpm typecheck" }
  },
  {
    id: "test",
    argv: ["pnpm", "test"],
    job: "build-test",
    ...active,
    needs: ["non_root", "git_history", "git_base_ref", ...tools.map((t) => `tool:${t}`)],
    timeout_minutes: 240,
    on: ALL,
    metrics: testsMetric,
    ci: { step_name: "Test", replaces: "pnpm test" }
  },
  {
    id: "test-system",
    argv: ["pnpm", "test:system"],
    job: null,
    ...active,
    needs: ["non_root"],
    timeout_minutes: 30,
    on: ["local"],
    metrics: testsMetric
  },
  {
    id: "windows-git-auth",
    argv: node("node_modules/vitest/vitest.mjs", "run", "modules/tasks/test/git-auth.test.ts", "modules/tasks/test/git-credential-isolation.test.ts"),
    job: "windows-git-auth",
    ...active,
    needs: [],
    timeout_minutes: 15,
    on: ALL,
    ci: { step_name: "Windows git credential-helper autentiseringsregresjon (D-103 HOST-FIX v2)", replaces: "pnpm exec vitest run modules/tasks/test/git-auth.test.ts modules/tasks/test/git-credential-isolation.test.ts" }
  },
  {
    id: "gitleaks",
    argv: ["gitleaks", "detect", "--source", ".", "--no-banner", "--no-color", "--redact", "-v"],
    job: "gitleaks",
    ...active,
    needs: ["git_history"],
    timeout_minutes: 20,
    on: ALL,
    metrics: [{ name: "leaks", regex: "leaks found: (\\d+)", absent_means: 0 }],
    ci: { step_name: "Gitleaks (secret-skanning av hele historikken)", replaces: "./gitleaks detect --source . --no-banner -v" }
  }
];

describe("portmanifestet er festet", () => {
  it("skjema og jobbfrister", () => {
    const rest = Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== "gates"));
    expect(rest).toEqual({ schema: "ci-gates/v1", jobs: { "build-test": { timeout_minutes: 270 }, "windows-git-auth": { timeout_minutes: 30 }, gitleaks: { timeout_minutes: 40 }, "supply-chain": { timeout_minutes: 20 } } });
  });

  it("hver testfil en port peker på finnes i repoet (en testkjører hopper i stillhet over et filnavn den ikke finner, så halv dekning ville vært grønn)", () => {
    const files = manifest.gates.flatMap((g) => [...g.argv, ...(g.fallback?.argv ?? [])]).filter((arg) => /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/.test(arg));
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files.filter((arg) => !existsSync(join(ROOT, arg)))).toEqual([]);
  });

  it("portene og rekkefølgen", () => {
    expect(manifest.gates.map((g) => g.id)).toEqual(PINNED.map((g) => g.id));
  });

  it.each(PINNED)("$id gjør nøyaktig det som er festet", (pinned) => {
    const gate = manifest.gates.find((g) => g.id === pinned.id);
    const behaviour = Object.fromEntries(Object.entries(gate).filter(([key]) => key !== "title" && key !== "reason"));
    expect(behaviour).toStrictEqual(pinned);
  });
});

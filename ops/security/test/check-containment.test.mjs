import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  HARNESS_AWARE_FILES,
  HARNESS_CONFIG_FILES,
  SYSTEM_PRELOAD_FILE,
  checkCompose,
  checkDockerfile,
  checkDockerfilePins,
  checkEntrypoints,
  checkEnvExample,
  checkReleasePlane,
  checkScratchImageMatchesCompose,
  checkSystemHarness,
  extractCall,
  harnessSurface,
  joinContinuations,
  opsDockerfiles,
  publishedPorts,
  parseComposeServices,
  runChecks
} from "../check-containment.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIGEST = "@sha256:" + "a".repeat(64);

const compose = (service) => `services:\n${service}\nvolumes:\n  data:\n`;
const svc = (name, body) => `  ${name}:\n${body}`;

describe("repoet slik det ligger nå", () => {
  it("alle containment-invarianter holder (compose, Dockerfiler, entrypoints, .env.example, scratch-image)", () => {
    expect(runChecks(ROOT)).toEqual([]);
  });
});

describe("compose-porter: åpne publiseringer avvises", () => {
  const bad = [
    ['"5432:5432"', "ALL interfaces"],
    ['"0.0.0.0:3050:3000"', "0.0.0.0"],
    ['"${JARVIS_API_PORT:-3010}:3010"', "ALL interfaces"],
    ['"[::]:3060:8080"', "[::]"],
    ["3030:3030", "ALL interfaces"],
    ['"192.168.1.5:5432:5432"', "192.168.1.5"]
  ];
  for (const [entry, expected] of bad) {
    it(`avviser ${entry}`, () => {
      const v = checkCompose(compose(svc("postgres", `    image: pgvector/pgvector:pg16${DIGEST}\n    ports:\n      - ${entry}\n`)));
      expect(v.length).toBeGreaterThan(0);
      expect(v.join("\n")).toContain(expected);
    });
  }

  it("godtar kun loopback (kort og lang syntaks)", () => {
    const ok = compose(
      svc("postgres", `    image: pgvector/pgvector:pg16${DIGEST}\n    ports:\n      - "127.0.0.1:\${JARVIS_DB_PORT:-5432}:5432"\n      - "[::1]:5433:5432"\n`) +
        svc("api", `    <<: *hardening\n    image: x/y:1${DIGEST}\n    ports:\n      - target: 3010\n        published: 3010\n        host_ip: 127.0.0.1\n`)
    );
    expect(checkCompose(ok)).toEqual([]);
  });

  it("lang syntaks uten host_ip, eller med 0.0.0.0, avvises", () => {
    const noIp = compose(svc("api", `    <<: *hardening\n    image: x/y:1${DIGEST}\n    ports:\n      - target: 3010\n        published: 3010\n`));
    expect(checkCompose(noIp).join("\n")).toContain("ALL interfaces");
    const wide = compose(svc("api", `    <<: *hardening\n    image: x/y:1${DIGEST}\n    ports:\n      - target: 3010\n        published: 3010\n        host_ip: 0.0.0.0\n`));
    expect(checkCompose(wide).join("\n")).toContain("0.0.0.0");
  });

  it("browser-gateway (og redis/worker/migrate) skal ikke publisere NOEN port, heller ikke på loopback", () => {
    const v = checkCompose(compose(svc("browser-gateway", `    image: x/y:1${DIGEST}\n    ports:\n      - "127.0.0.1:3030:3030"\n`)));
    expect(v.join("\n")).toContain("must not publish any host port");
  });

  it("host-nettverk, privilegert modus, Docker-socket og flytende image avvises", () => {
    const v = checkCompose(
      compose(
        svc("a", `    image: redis:7-alpine\n    network_mode: host\n`) +
          svc("b", `    image: x/y:1${DIGEST}\n    privileged: true\n`) +
          svc("c", `    image: x/y:1${DIGEST}\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n`)
      )
    ).join("\n");
    expect(v).toContain("network_mode: host");
    expect(v).toContain("privileged");
    expect(v).toContain("Docker socket");
    expect(v).toContain("not pinned");
  });

  it("rå-lyd-dump-variabelen kan ikke videresendes i compose", () => {
    const v = checkCompose(compose(svc("voice-gateway", `    image: x/y:1${DIGEST}\n    environment:\n      JARVIS_VOICE_DEBUG_DUMP_DIR: "\${JARVIS_VOICE_DEBUG_DUMP_DIR:-}"\n`)));
    expect(v.join("\n")).toContain("JARVIS_VOICE_DEBUG_DUMP_DIR");
  });

  it("kommentarer teller ikke (en kommentert port-linje er ikke en publisering)", () => {
    const text = compose(svc("postgres", `    image: pgvector/pgvector:pg16${DIGEST}\n    ports:\n      # - "5432:5432"\n      - "127.0.0.1:5432:5432"\n`));
    expect(checkCompose(text)).toEqual([]);
    expect(publishedPorts(parseComposeServices(text)["postgres"])).toHaveLength(1);
  });
});

describe("Dockerfile-baseimages", () => {
  it("flytende FROM avvises; digest og stage-referanser godtas", () => {
    expect(checkDockerfile("FROM node:22-alpine\nUSER node\n", "x.Dockerfile")).toHaveLength(1);
    expect(checkDockerfile(`FROM node:22-alpine${DIGEST}\nUSER node\n`, "x.Dockerfile")).toEqual([]);
    expect(checkDockerfile(`FROM debian:bookworm-slim${DIGEST} AS build\nFROM build AS final\nUSER 1000\n`, "x.Dockerfile")).toEqual([]);
    expect(checkDockerfile(`FROM debian:bookworm-slim${DIGEST} AS build\nFROM node:22 AS runtime\nUSER node\n`, "x.Dockerfile")).toHaveLength(1);
  });
});

describe("entrypoints", () => {
  const good = {
    "apps/api/src/main.ts": "const s = resolveModelToolSurface(toolGateway);\n",
    "apps/api/src/worker-main.ts": "const s = resolveModelToolSurface(toolGateway, { onlyRegistered: true });\nexecutiveHandler({ gateway, tools })\ncreateCodingHandler({ sandbox: runner })\n",
    "apps/api/src/server.ts": 'if (deps.enableDevRoutes === true && req.method === "POST" && url.pathname === "/worker/tick") {\n',
    "apps/api/src/executive.ts": "export function executiveHandler() {}\n"
  };
  it("rent oppsett godtas", () => {
    expect(checkEntrypoints(good)).toEqual([]);
  });
  it("full mesh, delegering, selvmodifikasjon og dev-ruter inn igjen avvises", () => {
    for (const [file, add, expected] of [
      ["apps/api/src/main.ts", "const t = allMeshTools(toolGateway);", "allMeshTools("],
      ["apps/api/src/main.ts", "const t = [...fullMeshTools];", "fullMeshTools"],
      ["apps/api/src/main.ts", "const d = SPECIALIST_DELEGATION_TOOLS;", "SPECIALIST_DELEGATION_TOOLS"],
      ["apps/api/src/main.ts", "new SelfModificationService({});", "SelfModificationService"],
      ["apps/api/src/main.ts", "setInterval(() => svc.sweepApprovedRequests(), 1)", "sweepApprovedRequests"],
      ["apps/api/src/main.ts", "const deps = { enableDevRoutes: true };", "enableDevRoutes"],
      ["apps/api/src/worker-main.ts", "const t = allMeshTools(toolGateway);", "allMeshTools("],
      ["apps/api/src/executive.ts", "const sb = opts.sandbox.create();", "sandbox branch"]
    ]) {
      const files = { ...good, [file]: good[file] + add + "\n" };
      expect(checkEntrypoints(files).join("\n"), `${file} + ${add}`).toContain(expected);
    }
  });
  it("manglende resolveModelToolSurface avvises", () => {
    expect(checkEntrypoints({ ...good, "apps/api/src/main.ts": "const a = 1;\n" }).join("\n")).toContain("resolveModelToolSurface");
  });
  it("ugated /worker/tick eller /tools/critical-demo avvises", () => {
    const server = 'if (req.method === "POST" && url.pathname === "/tools/critical-demo") {\n';
    expect(checkEntrypoints({ ...good, "apps/api/src/server.ts": server }).join("\n")).toContain("not gated");
  });
  it("sandbox til executiveHandler i worker avvises, men sandbox til coding-handleren er lov", () => {
    const bad = { ...good, "apps/api/src/worker-main.ts": good["apps/api/src/worker-main.ts"].replace("executiveHandler({ gateway, tools })", "executiveHandler({ gateway, tools, sandbox: runner })") };
    expect(checkEntrypoints(bad).join("\n")).toContain("passes a sandbox to executiveHandler");
    expect(extractCall("a executiveHandler({ x: f(1) }) b )", "executiveHandler(")).toBe("executiveHandler({ x: f(1) })");
  });
});

describe("SYS1a: systemharnessen og preloaden er kun testmiljø", () => {
  const header = "// SYS1a: test-only preload (never wired into compose, Dockerfiles or any start script)\n";
  const clean = { "infra/local/docker-compose.yml": "services:\n  api:\n    image: x\n", "apps/api/src/main.ts": "export {};\n", [SYSTEM_PRELOAD_FILE]: header };

  it("ren produksjonsflate med preloaden på plass godtas", () => {
    expect(checkSystemHarness(clean)).toEqual([]);
  });

  it("en søstermodul hvis navn starter som harnessen (modules/system-health, modules/systemd) er ikke harnessen", () => {
    const sibling = { ...clean, "packages/foo/src/a.ts": 'const a = "modules/system-health/src/x.ts";\nconst b = "modules/systemd/src/y.ts";\n' };
    expect(checkSystemHarness(sibling)).toEqual([]);
  });

  it("avviser at compose, Dockerfiler, startskript eller produksjonskilder refererer harnessen eller preloaden", () => {
    for (const [label, text] of [
      ["infra/local/api.Dockerfile", 'CMD ["node", "--import", "modules/system/src/preload/sys-preload.mjs", "apps/api/src/main.ts"]\n'],
      ["infra/local/docker-compose.yml", "services:\n  api:\n    command: node --import ./sys-preload.mjs main.ts\n"],
      ["apps/api/package.json", '{ "scripts": { "start": "node --import ../../modules/system/src/preload/x.mjs main.ts" } }\n'],
      ["apps/api/src/main.ts", 'import { System } from "@jarvis/system";\n'],
      ["packages/foo/src/a.ts", 'const p = "modules/system/src/index.ts";\n']
    ]) {
      expect(checkSystemHarness({ ...clean, [label]: text }).join("\n"), label).toContain(`${label}: references the SYS1a system harness`);
    }
  });

  it("avviser en preload via NODE_OPTIONS i produksjonsflaten, men ikke andre NODE_OPTIONS", () => {
    expect(checkSystemHarness({ ...clean, "infra/local/docker-compose.yml": '    environment:\n      NODE_OPTIONS: "--import=./x.mjs"\n' }).join("\n")).toContain("loads a node preload via NODE_OPTIONS");
    expect(checkSystemHarness({ ...clean, "infra/local/docker-compose.yml": '    environment:\n      NODE_OPTIONS: "--require ./y.cjs"\n' })).toHaveLength(1);
    expect(checkSystemHarness({ ...clean, "infra/local/docker-compose.yml": '    environment:\n      NODE_OPTIONS: "--max-old-space-size=2048"\n' })).toEqual([]);
  });

  it("krever at preloaden finnes og bærer test-only-merknaden", () => {
    const without = { ...clean };
    delete without[SYSTEM_PRELOAD_FILE];
    expect(checkSystemHarness(without).join("\n")).toContain("missing");
    expect(checkSystemHarness({ ...clean, [SYSTEM_PRELOAD_FILE]: "export {};\n" }).join("\n")).toContain("lost its test-only header");
  });

  it("runChecks leser produksjonskildene: en referanse i en appkilde under src/ avvises, og modules/system selv er unntatt", () => {
    const root = mkdtempSync(join(tmpdir(), "containment-sys-"));
    try {
      const put = (rel, text) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      };
      put(SYSTEM_PRELOAD_FILE, header);
      put("modules/system/src/index.ts", 'export const x = "modules/system";\n');
      put("apps/web/src/page.ts", 'import "@jarvis/system";\n');
      const violations = runChecks(root).filter((v) => v.includes("SYS1a"));
      expect(violations.some((v) => v.startsWith("apps/web/src/page.ts:"))).toBe(true);
      expect(violations.some((v) => v.startsWith("modules/system/"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Hele produksjonsflaten (fixture-tre med plantet referanse per flate). Hver flate har en test som feiler hvis flaten slutter å skannes;
 * forrige versjon testet bare ferdig tekst og ett `apps/web/src`-tilfelle, så en flate kunne falle ut av `runChecks` uten at noen test så det.
 */
describe("SYS1a: hver flate i produksjonen skannes (plantet referanse per flate)", () => {
  const header = "// SYS1a: test-only preload (never wired into compose, Dockerfiles or any start script)\n";
  const REF = "modules/system/src/preload/sys-preload.mjs";

  /** Bygger et tre med preloaden + `files`, og kjører kun harness-sjekken (flaten + reglene) mot det. */
  function violationsFor(files) {
    const root = mkdtempSync(join(tmpdir(), "containment-surface-"));
    try {
      const put = (rel, text) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      };
      put(SYSTEM_PRELOAD_FILE, header);
      for (const [rel, text] of Object.entries(files)) put(rel, text);
      return checkSystemHarness(harnessSurface(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const SURFACES = {
    "infra/local/docker-compose.yml": `services:\n  api:\n    command: node --import ./${REF} main.ts\n`,
    "infra/local/docker-compose.override.yml": `services:\n  api:\n    command: node --import ./${REF} main.ts\n`,
    "infra/nas/compose.yml": `services:\n  api:\n    environment:\n      NODE_OPTIONS: "--import=./${REF}"\n`,
    "infra/local/api.Dockerfile": `FROM node:22\nCOPY modules/system /app/modules/system\n`,
    "infra/local/Dockerfile.job": `FROM node:22\nCMD ["node", "--import", "${REF}", "x.ts"]\n`,
    "infra/local/service-env.mjs": `export const PRELOAD = "${REF}";\n`,
    "infra/backup/jarvis-backup.service": `[Service]\nExecStart=/usr/bin/node --import ${REF} x.mjs\n`,
    "package.json": `{ "scripts": { "start": "node --import ./${REF} x.ts" } }\n`,
    "apps/api/package.json": `{ "dependencies": { "@jarvis/system": "workspace:*" } }\n`,
    "packages/y/package.json": `{ "scripts": { "start": "node --import ./${REF} x.ts" } }\n`,
    "modules/x/package.json": `{ "dependencies": { "@jarvis/system": "workspace:*" } }\n`,
    "modules/x/src/a.ts": 'import "@jarvis/system";\n',
    "packages/y/src/b.ts": `const p = "${REF}";\n`,
    "apps/web/src/c.tsx": 'import { System } from "@jarvis/system";\n',
    "apps/web/src/d.mts": 'import "@jarvis/system";\n',
    "apps/web/src/e.jsx": 'import "@jarvis/system";\n',
    "apps/web/src/f.cts": 'require("@jarvis/system");\n',
    "modules/x/src/g.ts": 'import "../../system/src/index.ts";\n',
    "ops/nas/start-api.sh": `#!/bin/sh\nnode --import ${REF} apps/api/src/main.ts\n`,
    "ops/nas/run.mjs": `export const p = "${REF}";\n`,
    "ops/nas/start.ps1": `node --import ${REF} main.ts\n`,
    "ops/nas/compose.yml": `services:\n  api:\n    command: node --import ${REF} main.ts\n`,
    ".github/workflows/deploy.yml": `jobs:\n  deploy:\n    steps:\n      - run: node --import ${REF} main.ts\n`,
    "apps/api/scripts/start.mjs": `export const p = "${REF}";\n`,
    "modules/x/scripts/run-host-run.ts": `export const p = "${REF}";\n`,
    "modules/x/bin/start.sh": `#!/bin/sh\nnode --import ${REF} main.ts\n`,
    "scripts/start.sh": `#!/bin/sh\nnode --import ${REF} main.ts\n`,
    "docker-compose.override.yml": `services:\n  api:\n    command: node --import ./${REF} main.ts\n`,
    "Dockerfile": `FROM node:22\nCOPY modules/system /app\n`,
    "Makefile": `start:\n\tnode --import ${REF} main.ts\n`,
    // F4: flaten er hele treet; hver av disse falt utenfor den gamle per-mappe-listen.
    "apps/api/Dockerfile": `FROM node:22\nENV NODE_OPTIONS="--import ./${REF}"\n`,
    "apps/voice-gateway/Dockerfile": `CMD ["node","--import","./${REF}","x"]\n`,
    "apps/web/next.config.mjs": `import "../../${REF}";\n`,
    "apps/api/entry.mjs": 'import "../../modules/system/src/index.ts";\n',
    "packages/x/index.ts": 'import "../../modules/system/src/index.ts";\n',
    "modules/foo/tsup.config.ts": 'import "../system/src/preload/sys-preload.mjs";\n',
    ".npmrc": `node-options=--import ./${REF}\n`,
    ".devcontainer/devcontainer.json": `{"containerEnv":{"X":"${REF}"}}\n`,
    ".husky/pre-push": `node ${REF}\n`,
    "docker/api.Dockerfile": `COPY ${REF} /app\n`,
    "deploy/run.sh": `node --import ./${REF} x\n`,
    "tools/run.mjs": 'import "../modules/system/src/index.ts";\n',
    "config/run.json": `{"preload":"${REF}"}\n`,
    "ops/run.md": `node --import ${REF}\n`,
    "ops/run.py": `os.system("node --import ${REF} x")\n`,
    "ops/nas/start.toml": `[service]\nexec = "node --import ${REF} main.ts"\n`,
    "newtop/anything.txt": `run ${REF}\n`,
    "apps/api/src/notes.md": `se ${REF}\n`,
    "modules/x/test/a.test.ts": 'import { System } from "@jarvis/system";\n',
    "docs-not/readme.md": `se ${REF}\n`,
    "modules/system-extra/src/a.ts": `import "${REF}";\n`
  };

  for (const [rel, text] of Object.entries(SURFACES)) {
    it(`en referanse i ${rel} avvises, med riktig fil som etikett`, () => {
      const violations = violationsFor({ [rel]: text });
      expect(violations.length, rel).toBeGreaterThan(0);
      expect(
        violations.every((v) => v.startsWith(`${rel}:`)),
        `${rel}: ${violations.join(" | ")}`
      ).toBe(true);
    });
  }

  it("den korte unntakslisten: harnessen selv, node_modules, docs/, nøstede worktrees, byggeutdata, binærfiler og låsfiler", () => {
    const planted = {
      "modules/system/src/index.ts": 'export const x = "@jarvis/system";\n',
      "modules/system/scripts/run.sh": `node --import ${REF}\n`,
      "modules/x/node_modules/y/src/z.ts": 'import "@jarvis/system";\n',
      "docs/runbooks/SYSTEM_FLOWS.md": `se ${REF}\n`,
      "docs/deep/er/ned/x.yml": `se ${REF}\n`,
      ".claude/worktrees/other/apps/api/src/a.ts": `import "${REF}";\n`,
      "apps/api/dist/main.js": `import "${REF}";\n`,
      "apps/web/.next/server.js": `import "${REF}";\n`,
      "infra/local/logo.png": `binary ${REF}`,
      "infra/job-runner/package-lock.json": `{ "x": "${REF}" }\n`,
      "infra/job-runner/node_modules/x/index.js": `export const p = "${REF}";\n`,
      "ops/foo/node_modules/y.mjs": `export const p = "${REF}";\n`,
      "apps/api/scripts/node_modules/z.mjs": `export const p = "${REF}";\n`
    };
    expect(violationsFor(planted)).toEqual([]);
  });

  it("bare de to filene som definerer og prøver regelen kan nevne harnessen; en søsterfil i samme mappe avvises", () => {
    expect(violationsFor({ "ops/security/check-containment.mjs": `const x = "${REF}";\n`, "ops/security/test/check-containment.test.mjs": `const x = "${REF}";\n` })).toEqual([]);
    const sibling = violationsFor({ "ops/security/other.mjs": `const x = "${REF}";\n`, "ops/security/test/other.test.mjs": `const x = "${REF}";\n` });
    expect(sibling.map((v) => v.split(":")[0]).sort()).toEqual(["ops/security/other.mjs", "ops/security/test/other.test.mjs"]);
    expect(HARNESS_AWARE_FILES).toEqual([SYSTEM_PRELOAD_FILE, "ops/security/check-containment.mjs", "ops/security/test/check-containment.test.mjs"]);
  });

  it("konfigurasjonsfilene som får nevne harnessen er en eksakt liste, og de får likevel ikke laste en preload", () => {
    expect(HARNESS_CONFIG_FILES).toEqual([
      "eslint.config.mjs",
      "vitest.config.ts",
      "vitest.system.config.ts",
      "config/program/components/sys.flows.json",
      "modules/core/test/wpmc13a-structure-guard.test.ts",
      "modules/core/test/d396-fake-export-guard.test.ts",
      "modules/core/test/wpmc4a-fix1-surfaces.test.ts",
      "modules/core/test/fixtures/secret-sink-baseline.json",
      "packages/contracts/test/d423-runtime-deps-guard.test.ts",
      "modules/core/test/support/mc8b-cache-scan.ts",
      "modules/core/test/mc8b-cache-register.test.ts",
      "apps/api/test/secfix2-client-guard.test.ts",
      "modules/expert-registry/test/importgraph.test.ts",
      "modules/tool-gateway/test/wpauth2b-fix3-drive-shared-drives.test.ts"
    ]);
    const named = Object.fromEntries(HARNESS_CONFIG_FILES.map((rel) => [rel, `exclude: ["modules/system/test/flows/**"]\n`]));
    expect(violationsFor(named)).toEqual([]);
    const preload = violationsFor({ "vitest.config.ts": "NODE_OPTIONS=--import ./x.mjs\n" });
    expect(preload.length).toBeGreaterThan(0);
    const sibling = violationsFor({ "vitest.other.config.ts": `exclude: ["modules/system/test/flows/**"]\n`, "config/program/components/other.json": `{"p":"modules/system"}\n` });
    expect(sibling.map((v) => v.split(":")[0]).sort()).toEqual(["config/program/components/other.json", "vitest.other.config.ts"]);
  });

  it("den ekte produksjonsflaten er stor og inneholder en representant for hver flate (en flate som faller ut feiler her)", () => {
    const keys = Object.keys(harnessSurface(ROOT));
    expect(keys.length).toBeGreaterThan(1000);
    for (const wanted of [
      "package.json",
      "infra/local/docker-compose.yml",
      "infra/local/service-env.mjs",
      "infra/local/api.Dockerfile",
      "infra/local/profiles/baseline.env",
      "infra/job-runner/build-job-image.sh",
      "ops/security/check-containment.mjs",
      "ops/nas/test",
      ".github/workflows/ci.yml",
      "config/program",
      "eslint.config.mjs",
      "tsconfig.base.json",
      "ops/claude-worker/README.md",
      "apps/api/package.json",
      "apps/api/src/main.ts",
      "apps/api/scripts",
      "modules/core/package.json",
      "modules/core/src",
      "modules/core/scripts",
      "packages/contracts/package.json",
      "packages/contracts/src",
      "packages/contracts/scripts"
    ]) {
      expect(keys.some((k) => k === wanted || k.startsWith(`${wanted}/`)), `${wanted} mangler på flaten`).toBe(true);
    }
    expect(keys.some((k) => k.startsWith("modules/system/") && k !== SYSTEM_PRELOAD_FILE)).toBe(false);
    expect(keys).toContain(SYSTEM_PRELOAD_FILE);
  });
});

describe("SYS1a: fortsettelseslinjer og alle preload-flagg i NODE_OPTIONS", () => {
  const header = "// SYS1a: test-only preload (never wired into compose, Dockerfiles or any start script)\n";
  const clean = { [SYSTEM_PRELOAD_FILE]: header };

  const EVADERS = {
    "brettet YAML (>-)": ["infra/local/docker-compose.yml", "services:\n  api:\n    environment:\n      NODE_OPTIONS: >-\n        --max-old-space-size=2048\n        --import ./x.mjs\n"],
    "brettet YAML (siterte linjer)": ["infra/local/docker-compose.yml", 'services:\n  api:\n    environment:\n      NODE_OPTIONS: "--max-old-space-size=2048\n        --require=./x.cjs"\n'],
    "Dockerfile med \\-fortsettelse": ["infra/local/api.Dockerfile", "FROM node:22\nENV NODE_OPTIONS=--max-old-space-size=2048 \\\n    --import=./x.mjs\n"],
    "shell med \\-fortsettelse": ["ops/nas/start.sh", "NODE_OPTIONS=--max-old-space-size=2048 \\\n  --require ./x.cjs node app.js\n"],
    "-r etter et annet flagg": ["infra/local/docker-compose.yml", '    environment:\n      NODE_OPTIONS: "--max-old-space-size=2048 -r ./x.cjs"\n'],
    "-r først": ["ops/nas/start.sh", 'NODE_OPTIONS="-r ./x.cjs" node app.js\n'],
    "--loader": ["infra/local/docker-compose.yml", '    environment:\n      NODE_OPTIONS: "--loader ./x.mjs"\n'],
    "--experimental-loader": ["infra/local/docker-compose.yml", '    environment:\n      NODE_OPTIONS: "--experimental-loader=./x.mjs"\n'],
    "listeform": ["infra/local/docker-compose.yml", "    environment:\n      - NODE_OPTIONS=--import=./x.mjs\n"],
    "--import først": ["infra/local/api.Dockerfile", 'ENV NODE_OPTIONS "--import ./x.mjs --max-old-space-size=2048"\n']
  };
  for (const [name, [label, text]] of Object.entries(EVADERS)) {
    it(`avviser en preload via NODE_OPTIONS: ${name}`, () => {
      const violations = checkSystemHarness({ ...clean, [label]: text });
      expect(violations.join("\n"), name).toContain(`${label}: loads a node preload via NODE_OPTIONS`);
    });
  }

  const BENIGN = {
    "kun minnegrense": ["infra/local/docker-compose.yml", '    environment:\n      NODE_OPTIONS: "--max-old-space-size=2048"\n'],
    "-r etter et skall-skille hører ikke til NODE_OPTIONS": ["ops/nas/start.sh", "NODE_OPTIONS=--max-old-space-size=2048 && rm -r /tmp/x\n"],
    "et CLI-flagg som starter med --require-": ["ops/nas/start.sh", "NODE_OPTIONS=--max-old-space-size=2048 node deploy.mjs --require-quiescence\n"],
    "en annen nøkkel etter en brettet verdi slås ikke sammen med den": ["infra/local/docker-compose.yml", "    environment:\n      NODE_OPTIONS: >-\n        --max-old-space-size=2048\n      OTHER: \"--import x\"\n"],
    "et listepunkt etter NODE_OPTIONS slås ikke sammen med den": ["infra/local/docker-compose.yml", "    environment:\n      - NODE_OPTIONS=--max-old-space-size=2048\n      - FLAG=--import\n"],
    "NODE_OPTIONS i en kommentar uten flagg": ["ops/nas/start.sh", "# NODE_OPTIONS settes ikke her\nnode app.js --import-map x\n"],
    "et flagg som bare ender på -r": ["ops/nas/start.sh", "NODE_OPTIONS=--max-old-space-size=2048 node --dry-r app.js\n"],
    "en annen mappe som heter system": ["modules/core/src/x.ts", 'import "../../systems/src/index.ts";\nimport "../../../apps/foo/system/src/a.ts";\n']
  };
  for (const [name, [label, text]] of Object.entries(BENIGN)) {
    it(`godtar: ${name}`, () => {
      expect(checkSystemHarness({ ...clean, [label]: text })).toEqual([]);
    });
  }

  it("joinContinuations slår sammen \\-fortsettelser overalt og brettede verdier kun i YAML (nøkler, listepunkter og kommentarer slås ikke sammen)", () => {
    expect(joinContinuations("a.sh", "a \\\n  b\nc")).toBe("a  b\nc");
    expect(joinContinuations("a.yml", "k: >-\n  a\n  b\nnext: 1")).toBe("k: >- a b\nnext: 1");
    expect(joinContinuations("a.yml", "l:\n  - x\n  - y")).toBe("l:\n  - x\n  - y");
    expect(joinContinuations("a.yml", "k: v\n  # kommentar")).toBe("k: v\n  # kommentar");
    expect(joinContinuations("a.yml", 'k: "a\n  b"\nj: 1')).toBe('k: "a b"\nj: 1');
    expect(joinContinuations("a.ts", "k: >-\n  a\n  b")).toBe("k: >-\n  a\n  b");
  });
});

describe(".env.example og scratch-image", () => {
  it("setter ikke rå-lyd-dump som standard (kommentert linje er ok)", () => {
    expect(checkEnvExample("# JARVIS_VOICE_DEBUG_DUMP_DIR=/x\nJARVIS_VOICE_DEBUG_DUMP_DIR=\n")).toEqual([]);
    expect(checkEnvExample("JARVIS_VOICE_DEBUG_DUMP_DIR=/voice-debug\n")).toHaveLength(1);
    expect(checkEnvExample("JARVIS_VOICE_DEBUG_DUMP_CONSENT=I_ACCEPT_RAW_AUDIO_ON_DISK\n")).toHaveLength(1);
  });
  it("scratch-imaget i restore-skriptet må være det samme som compose sitt pgvector-image", () => {
    const c = `image: pgvector/pgvector:pg16${DIGEST}`;
    expect(checkScratchImageMatchesCompose(c, `IMAGE="pgvector/pgvector:pg16${DIGEST}"\n`)).toEqual([]);
    expect(checkScratchImageMatchesCompose(c, `IMAGE="pgvector/pgvector:pg16@sha256:${"b".repeat(64)}"\n`)).toHaveLength(1);
    expect(checkScratchImageMatchesCompose(c, "")).toHaveLength(1);
  });
});

describe("Del 2: isolasjon (JARVIS-009/010/011) - strukturelle invarianter", () => {
  const hardened = "    <<: *hardening\n";
  it("avviser env_file, cap_add, unconfined seccomp og root-user", () => {
    for (const extra of ["    env_file: [../../.env]\n", "    cap_add: [SYS_ADMIN]\n", "    security_opt: [seccomp=unconfined]\n", "    user: root\n"]) {
      const v = checkCompose(compose(svc("api", `${hardened}${extra}`)));
      expect(v.length, extra).toBeGreaterThan(0);
    }
  });
  it("cap_add: kun SYS_CHROOT på browser-gateway (D-365); alt annet avvises", () => {
    const b = (extra) => checkCompose(compose(svc("browser-gateway", `${hardened}    networks: [browser]\n${extra}`)));
    expect(b('    cap_add: ["SYS_CHROOT"]\n')).toEqual([]);
    expect(b("    cap_add:\n      - SYS_CHROOT\n")).toEqual([]);
    expect(b('    cap_add: ["SYS_ADMIN"]\n').length).toBeGreaterThan(0);
    expect(b('    cap_add: ["SYS_CHROOT", "NET_ADMIN"]\n').length).toBeGreaterThan(0);
    expect(b("    cap_add:\n      - SYS_CHROOT\n      - SYS_ADMIN\n").length).toBeGreaterThan(0);
    // SYS_CHROOT er ikke et generelt unntak: andre tjenester får ikke legge den til.
    expect(checkCompose(compose(svc("api", `${hardened}    cap_add: ["SYS_CHROOT"]\n`))).length).toBeGreaterThan(0);
  });
  it("krever herding på api/worker/migrate/voice/browser", () => {
    const v = checkCompose(compose(svc("worker", "    command: [node]\n")));
    expect(v.some((x) => x.includes("drop all capabilities"))).toBe(true);
    expect(v.some((x) => x.includes("no-new-privileges"))).toBe(true);
    expect(v.some((x) => x.includes("read-only"))).toBe(true);
    expect(checkCompose(compose(svc("worker", hardened)))).toEqual([]);
  });
  it("browser-gateway kan kun ligge på browser-nettverket", () => {
    const body = `${hardened}    networks: [core, browser]\n`;
    expect(checkCompose(compose(svc("browser-gateway", body))).some((x) => x.includes("ONLY"))).toBe(true);
    expect(checkCompose(compose(svc("browser-gateway", `${hardened}    networks: [browser]\n`)))).toEqual([]);
  });
  it("vault/DB-admin-hemmeligheter nektes i api/worker/voice/browser", () => {
    for (const name of ["api", "worker", "voice-gateway", "browser-gateway"]) {
      const v = checkCompose(compose(svc(name, `${hardened}    environment:\n      INFISICAL_ENCRYPTION_KEY: x\n`)));
      expect(v.some((x) => x.includes("INFISICAL_ENCRYPTION_KEY")), name).toBe(true);
    }
  });
  it("Dockerfile uten (eller med root) USER avvises", () => {
    expect(checkDockerfile(`FROM node:22${DIGEST}\n`, "x.Dockerfile")).toHaveLength(1);
    expect(checkDockerfile(`FROM node:22${DIGEST}\nUSER root\n`, "x.Dockerfile")).toHaveLength(1);
    expect(checkDockerfile(`FROM node:22${DIGEST}\nUSER node\n`, "x.Dockerfile")).toEqual([]);
  });
});

/** WP-OPS2b (B5): Dockerfiler under ops/ (engangs-images) er på pin-flaten; USER-regelen gjelder fortsatt kun infra/local. */
describe("WP-OPS2b B5: Dockerfiler under ops/ må være pinnet på digest", () => {
  const AGE_DIGEST = "sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";

  function tree(files, fn) {
    const root = mkdtempSync(join(tmpdir(), "containment-ops-"));
    try {
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      return fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("checkDockerfilePins: kun baseimage-regelen (ingen USER-krav); stage-referanser og scratch godtas", () => {
    expect(checkDockerfilePins("FROM alpine:3.20\nRUN true\n", "ops/x.Dockerfile")).toEqual(["ops/x.Dockerfile: FROM alpine:3.20 is not pinned to a @sha256 digest"]);
    expect(checkDockerfilePins(`FROM alpine:3.20${DIGEST}\nRUN true\n`, "ops/x.Dockerfile")).toEqual([]);
    expect(checkDockerfilePins(`FROM debian:bookworm-slim${DIGEST} AS build\nFROM build AS final\nFROM scratch\n`, "ops/x.Dockerfile")).toEqual([]);
    expect(checkDockerfilePins(`# FROM alpine:3.20\nFROM alpine:3.20${DIGEST}\n`, "ops/x.Dockerfile")).toEqual([]);
    expect(checkDockerfilePins("FROM alpine:3.20@sha256:abc\n", "ops/x.Dockerfile")).toHaveLength(1);
  });

  it("checkDockerfile (infra/local) gir fortsatt både pin- og USER-brudd, i den rekkefølgen", () => {
    const v = checkDockerfile("FROM node:22\n", "infra/local/x.Dockerfile");
    expect(v).toHaveLength(2);
    expect(v[0]).toContain("not pinned");
    expect(v[1]).toContain("non-root USER");
  });

  it("opsDockerfiles finner Dockerfile/Containerfile (også .*) og *.dockerfile rekursivt (også via symlink), sortert; hopper over node_modules og andre filnavn", () => {
    tree({
      "ops/backup/a.Dockerfile": `FROM alpine:3.20${DIGEST}\n`,
      "ops/x/y/z/b.Dockerfile": `FROM alpine:3.20${DIGEST}\n`,
      "ops/c.dockerfile": "FROM alpine:3.20\n",
      "ops/d.Dockerfile.txt": "FROM alpine:3.20\n",
      "ops/node_modules/p/q.Dockerfile": "FROM alpine:3.20\n",
      "ops/job/Dockerfile": `FROM alpine:3.20${DIGEST}\n`,
      "ops/job/Dockerfile.test": `FROM alpine:3.20${DIGEST}\n`,
      "ops/job/NotDockerfile": "FROM alpine:3.20\n",
      "ops/job/Containerfile": `FROM alpine:3.20${DIGEST}\n`,
      "ops/job/Containerfile.test": `FROM alpine:3.20${DIGEST}\n`,
      "ops/job/containerfile.test.mjs": "FROM alpine:3.20\n",
      "ops/job/e.containerfile": `FROM alpine:3.20${DIGEST}\n`,
      "infra/local/e.Dockerfile": "FROM alpine:3.20\n"
    }, (root) => {
      symlinkSync(join(root, "ops/backup/a.Dockerfile"), join(root, "ops/link.Dockerfile"));
      expect(opsDockerfiles(root)).toEqual(["ops/backup/a.Dockerfile", "ops/c.dockerfile", "ops/job/Containerfile", "ops/job/Containerfile.test", "ops/job/Dockerfile", "ops/job/Dockerfile.test", "ops/job/e.containerfile", "ops/link.Dockerfile", "ops/x/y/z/b.Dockerfile"]);
    });
    expect(tree({ "apps/x.txt": "x\n" }, (root) => opsDockerfiles(root))).toEqual([]);
  });

  it("runChecks avviser en ny, upinnet Dockerfile under ops/ men krever ikke USER der", () => {
    const violations = (files) => tree(files, (root) => runChecks(root).filter((v) => v.startsWith("ops/new/")));
    expect(violations({ "ops/new/thing.Dockerfile": "FROM alpine:3.20\nRUN true\n" })).toEqual(["ops/new/thing.Dockerfile: FROM alpine:3.20 is not pinned to a @sha256 digest"]);
    expect(violations({ "ops/new/thing.Dockerfile": `FROM alpine:3.20${DIGEST}\nRUN true\n` })).toEqual([]);
    for (const name of ["Dockerfile", "Dockerfile.job", "Containerfile", "thing.dockerfile"]) {
      expect(violations({ [`ops/new/${name}`]: "FROM alpine:3.20\nRUN true\n" }), name).toEqual([`ops/new/${name}: FROM alpine:3.20 is not pinned to a @sha256 digest`]);
    }
  });

  it("repoet: ops/backup/age.Dockerfile er på flaten og er pinnet på den slåtte opp indeks-digesten", () => {
    expect(opsDockerfiles(ROOT)).toContain("ops/backup/age.Dockerfile");
    const text = readFileSync(join(ROOT, "ops/backup/age.Dockerfile"), "utf8");
    expect(text).toMatch(new RegExp(`^FROM alpine:3\\.20@${AGE_DIGEST}$`, "m"));
    expect(checkDockerfilePins(text, "ops/backup/age.Dockerfile")).toEqual([]);
    expect(runChecks(ROOT)).toEqual([]);
  });
});

describe("utgivelsesregisteret (WP-EV8 del a): skriveren nås kun av eierens CLI", () => {
  const legit = {
    "apps/api/src/release-cli.ts": 'import { writePlan } from "@jarvis/self-modification/release-writer";\n',
    "apps/api/src/release-main.ts": 'import { runReleaseCli } from "./release-cli.ts";\n',
    "apps/api/src/main.ts": 'import { createReleasePlaneView } from "./release-view.ts";\n// release-main.ts importeres aldri her\n',
    "modules/self-modification/src/evolution/index.ts": '// Skriveren (`release-writer.ts`) eksporteres ikke her.\nexport * from "./release-store.ts";\n',
    "modules/self-modification/test/ev8-release-db.test.ts": 'import { writePlan } from "../src/evolution/release-writer.ts";\n'
  };
  it("godtar de to lovlige veiene, lese-siden, kommentarer og tester", () => {
    expect(checkReleasePlane(legit)).toEqual([]);
  });
  it("avviser enhver annen import av skriveren eller CLI-en (statisk, dynamisk, relativ, re-eksport, require)", () => {
    for (const [label, text] of [
      ["apps/api/src/release-view.ts", 'import { writePlan } from "@jarvis/self-modification/release-writer";'],
      ["apps/worker/src/x.ts", 'const m = await import("@jarvis/self-modification/release-writer");'],
      ["modules/self-modification/src/evolution/index.ts", 'export * from "./release-writer.ts";'],
      ["modules/executive/src/x.ts", 'import x from "../../self-modification/src/evolution/release-writer.ts";'],
      ["ops/release/x.mjs", 'const w = require("../../modules/self-modification/src/evolution/release-writer.ts");'],
      ["apps/api/src/tools.ts", 'import { runReleaseCli } from "./release-cli.ts";'],
      ["packages/contracts/src/x.ts", 'import "./release-cli.ts";']
    ]) {
      expect(checkReleasePlane({ ...legit, [label]: text }).join("\n"), label).toContain(`${label}: imports the release`);
    }
  });
  it("api-, worker- og server-inngangen kan ikke navngi skriving eller utfører", () => {
    for (const label of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/server.ts"]) {
      for (const text of ["await writeAdvance(pool, a, id, i);", 'spawn("node", ["ops/release/run.ts"]);', 'await import("./release-main.ts");']) {
        expect(checkReleasePlane({ ...legit, [label]: text }).length, `${label}: ${text}`).toBeGreaterThan(0);
      }
    }
  });
});

describe("utgivelsesregisteret: kommentarer skjuler ikke kode, og regelen er koblet inn i runChecks", () => {
  const writerImport = 'import { writePlan } from "@jarvis/self-modification/release-writer";';
  const entry = "apps/api/src/main.ts";

  it("kode etter en blokkommentar (også en som går over flere linjer) blir kontrollert; ren kommentartekst blir ikke det", () => {
    for (const text of [
      `/* merknad */ ${writerImport}`,
      `/** doc */ await writeAdvance(pool, a, id, i);`,
      `/*\n * merknad\n */ ${writerImport}`,
      `  */ await writeAbandon(pool, a, id);`,
      `/* a */ /* b */ await writeDeploy(pool, a, id, "full");`
    ]) {
      expect(checkReleasePlane({ [entry]: text }).length, text).toBeGreaterThan(0);
    }
    for (const text of [`/* ${writerImport} */`, ` * writeAdvance nevnes her`, `/*\n * ${writerImport}\n */`, `// ${writerImport}`, `/** writeAbandon */`, `/* writePlan`, `/* a */ // writePlan`]) {
      expect(checkReleasePlane({ [entry]: text }), text).toEqual([]);
    }
  });

  it("runChecks kontrollerer utgivelsesregisteret: en import av skriveren utenfor CLI-en gir brudd, og den lovlige CLI-en gjør ikke det", () => {
    const root = mkdtempSync(join(tmpdir(), "containment-release-"));
    try {
      for (const [rel, text] of Object.entries({
        "apps/api/src/release-view.ts": `${writerImport}\n`,
        "apps/api/src/release-cli.ts": `${writerImport}\n`,
        "modules/executive/src/x.ts": 'export const ok = 1;\n'
      })) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      const violations = runChecks(root).filter((v) => v.includes("release"));
      expect(violations).toEqual(["apps/api/src/release-view.ts: imports the release register writer (only apps/api/src/release-cli.ts may)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("utgivelsesutføreren (WP-EV8 del b) startes kun av eieren for hånd: ingenting annet kan navngi den", () => {
  it("avviser kode, compose, workflow, cron/systemd, rotfiler og relative importer som navngir utføreren", () => {
    for (const [label, text] of [
      ["apps/worker/src/x.ts", 'spawn("node", ["ops/release/release-exec.mjs", "deploy"]);'],
      ["ops/claude-worker/lib/x.mjs", 'import { createEngine } from "../../release/lib/engine.mjs";'],
      ["apps/api/src/tools.ts", 'const engine = await import("../../../ops/release/lib/engine.mjs");'],
      ["modules/executive/src/x.ts", 'const script = join(root, "release-exec.mjs");'],
      ["infra/local/docker-compose.yml", '    command: ["node", "ops/release/release-exec.mjs"]'],
      [".github/workflows/deploy.yml", "      run: ops/release/release-exec.sh deploy --apply"],
      ["ops/nas/nightly.sh", 'exec "$ROOT/ops/release/release-exec.sh" deploy'],
      ["ops/nas/jarvis-deploy.service", "ExecStart=/srv/jarvis/ops/release/release-exec.sh rollback"],
      ["package.json", '{ "scripts": { "deploy": "node ops/release/release-exec.mjs deploy" } }'],
      ["ops/nas/win.ps1", "& node ops\\release\\release-exec.mjs deploy"]
    ]) {
      expect(checkReleasePlane({ [label]: text }).join("\n"), label).toContain(`${label}: references the release executor`);
    }
  });

  it("avviser også stier satt sammen av biter (join/resolve-argumenter, strengkonkatenering, liste, working-directory)", () => {
    for (const [label, text] of [
      ["apps/api/src/x.ts", 'await import(join(root, "ops", "release", "lib", "engine.mjs"));'],
      ["apps/worker/src/x.ts", 'await import("../../../ops/" + "release/lib/engine.mjs");'],
      ["modules/executive/src/x.ts", 'spawn("sh", [join(root, "ops", "release", "release-" + "exec.sh"), "deploy"]);'],
      ["modules/executive/src/y.ts", "const engine = resolve(base,\n  'ops',\n  'release');"],
      ["modules/executive/src/z.ts", 'const dir = ["ops", "release"].join("/");'],
      [".github/workflows/x.yml", "      - run: node release/lib/engine.mjs\n        working-directory: ops"],
      ["ops/nas/cron.sh", 'cd "$ROOT/ops" && node release/lib/state.mjs']
    ]) {
      expect(checkReleasePlane({ [label]: text }).join("\n"), label).toContain(`${label}: references the release executor`);
    }
  });

  it("oppdelte navn kan heller ikke nå skriveren, CLI-en eller api-/worker-prosessene", () => {
    for (const [label, text] of [
      ["modules/executive/src/w.ts", 'await import("../../self-modification/src/evolution/release-" + "writer.ts");'],
      ["apps/api/src/tools.ts", 'await import("./release-" + "cli.ts");'],
      ["apps/api/src/main.ts", 'await import("./release-" + "main.ts");']
    ]) {
      expect(checkReleasePlane({ [label]: text }).length, label).toBeGreaterThan(0);
    }
  });

  it("godtar utførerens egen mappe, dokumentasjon, programindeksen, tester, kommentarer og andre «release»-ord", () => {
    expect(
      checkReleasePlane({
        "ops/release/lib/engine.mjs": 'import x from "./docker.mjs"; // ops/release/release-exec.mjs',
        "ops/release/release-exec.sh": 'exec node "$HERE/release-exec.mjs" "$@"',
        "docs/runbooks/x.md": "ops/release/release-exec.sh deploy",
        "ops/nas/README.md": "kjør ops/release/release-exec.sh",
        "config/program/components/x.json": '{"note":"ops/release"}',
        "apps/api/test/x.test.ts": 'spawn("node", ["ops/release/release-exec.mjs"]);',
        "ops/nas/release.sh": '#   utføreren ops/release/release-exec.sh\ndocker compose run --rm migrate node apps/api/src/release-main.ts "$@"',
        "apps/api/src/release-cli.ts": "/** eierkjørte kommandoen i `ops/release/` */\nexport const x = 1;",
        "infra/local/docker-compose.yml": "# ops/release kjøres av eieren\nservices: {}",
        "apps/api/src/release-view.ts": 'import x from "./release-signals.ts"; const s = "releases";'
      })
    ).toEqual([]);
  });

  it("det ekte repoet holder regelen", () => {
    expect(runChecks(ROOT).filter((v) => v.includes("release executor"))).toEqual([]);
  });
});

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFileKind, compareBuildFiles, composeImageRefs, dockerImageRefs, scanBuildFile } from "../build-files.ts";
import { baseFiles, commitAll, gitRepo, write } from "./supply-fixtures.mjs";

/** WP-EV7: registry-/speil-overstyringer, avslått TLS-kontroll, upinnet installasjon og basebilder i byggfiler. Syntetiske verter, ingen nettverk; legitimasjon settes sammen ved kjøring. */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = join(ROOT, "ops/evolution/dependency-check.ts");
const MIRROR = "https://mirror.example.invalid/";
const DIGEST = (c) => c.repeat(64);
const kinds = (path, text) => scanBuildFile(path, text).map((m) => m.kind);
const PASSWORD = ["hunt", "er2x"].join("");

describe("gjenkjenning av byggfiler", () => {
  it.each([
    ["infra/local/api.Dockerfile", "dockerfile"],
    ["Dockerfile", "dockerfile"],
    ["x/Dockerfile.job", "dockerfile"],
    ["x/Containerfile", "dockerfile"],
    ["infra/local/docker-compose.yml", "compose"],
    ["compose.prod.yaml", "compose"],
    ["ops/backup/x.sh", "shell"],
    ["scripts/setup.ps1", "shell"],
    [".github/workflows/ci.yml", "workflow"],
    ["ops/ci/ci.yml.proposed", "workflow"],
    ["ops/claude-worker/ci/w.job.yml", "workflow"],
    [".env.example", "env"],
    ["infra/local/profiles/full.env", "env"],
    ["apps/api/package.json", "manifest"],
    ["Makefile", "make"],
    ["ops/x/jarvis.service", "unit"]
  ])("%s → %s", (path, kind) => expect(buildFileKind(path)).toBe(kind));

  it("annet innhold (kildekode, dokumenter, node_modules) er ikke byggfiler", () => {
    for (const p of ["apps/api/src/main.ts", "docs/x.md", "config/ci/gates.json", "node_modules/x/Dockerfile", ".corepack.env", "apps/web/.Corepack.ENV"]) expect(buildFileKind(p), p).toBeNull();
  });
});

describe("registry- og speil-overstyringer", () => {
  it.each([
    ["x.Dockerfile", `ENV npm_config_registry=${MIRROR}`],
    ["x.Dockerfile", `ENV NPM_CONFIG_REGISTRY=${MIRROR}`],
    ["x.Dockerfile", `ENV npm_config_@acme:registry=${MIRROR}`],
    ["x.Dockerfile", `RUN npm config set registry ${MIRROR}`],
    ["x.Dockerfile", `RUN pnpm config set @acme:registry ${MIRROR}`],
    ["x.Dockerfile", `RUN pnpm install --registry=${MIRROR} --frozen-lockfile`],
    ["x.Dockerfile", `RUN yarn config set npmRegistryServer ${MIRROR}`],
    ["x.Dockerfile", `ENV COREPACK_NPM_REGISTRY=${MIRROR}`],
    ["x.Dockerfile", "ENV COREPACK_INTEGRITY_KEYS=0"],
    ["x.Dockerfile", `ENV YARN_NPM_REGISTRY_SERVER=${MIRROR}`],
    ["x.Dockerfile", `ENV PIP_INDEX_URL=${MIRROR}`],
    ["x.Dockerfile", `RUN pip install --require-hashes --index-url ${MIRROR} -r r.txt`],
    ["x.Dockerfile", "RUN echo 'deb http://mirror.example.invalid/ stable main' >> /etc/apt/sources.list.d/m.list"],
    ["x.Dockerfile", "RUN add-apt-repository ppa:acme/x"],
    ["x.Dockerfile", `RUN apk add --repository ${MIRROR}edge age`],
    ["x.Dockerfile", `RUN echo ${MIRROR} >> /etc/apk/repositories`],
    ["x.Dockerfile", "# syntax=docker.example.invalid/frontend:1\nFROM scratch"],
    ["x.Dockerfile", `ENV GOPROXY=${MIRROR}`],
    ["infra/x/docker-compose.yml", `    environment:\n      npm_config_registry: ${MIRROR}`],
    [".env.example", `NPM_CONFIG_REGISTRY=${MIRROR}`],
    ["package.json", `{ "scripts": { "setup": "npm config set registry ${MIRROR}" } }`],
    ["x.sh", `export npm_config_registry=${MIRROR}`],
    ["x.sh", `npm ci --userconfig /tmp/x \\\n  --registry ${MIRROR}`]
  ])("%s: %s", (path, text) => expect(kinds(path, text)).toContain("registry_override"));

  it("en URL med innebygd legitimasjon merkes; en miljøvariabel som legitimasjon gjør ikke det (den avvises ikke, men flagges)", () => {
    const literal = scanBuildFile("x.Dockerfile", `ENV npm_config_registry=https://bot:${PASSWORD}@mirror.example.invalid/`);
    expect(literal.find((m) => m.kind === "registry_override")?.credential).toBe(true);
    const variable = scanBuildFile("x.Dockerfile", "ENV npm_config_registry=https://bot:${TOKEN}@mirror.example.invalid/");
    expect(variable.find((m) => m.kind === "registry_override")?.credential).toBe(false);
  });
});

describe("avslått TLS-kontroll og upinnet installasjon", () => {
  it.each([
    "ENV NODE_TLS_REJECT_UNAUTHORIZED=0",
    "RUN npm config set strict-ssl false",
    "ENV npm_config_strict_ssl=false",
    "RUN curl -fsSLk https://x.example.invalid/a",
    "RUN curl --insecure https://x.example.invalid/a",
    "RUN wget --no-check-certificate https://x.example.invalid/a",
    "RUN git config --global http.sslVerify false",
    "ENV GIT_SSL_NO_VERIFY=1",
    "RUN apk add --allow-untrusted x.apk",
    "RUN apt-get install -y --allow-unauthenticated x"
  ])("TLS/signatur: %s", (line) => expect(kinds("x.Dockerfile", line)).toContain("tls_disabled"));

  it.each([
    "RUN npm install -g some-cli",
    "RUN npm i some-cli",
    "RUN npm exec some-cli",
    "RUN pnpm add some-cli",
    "RUN pnpm dlx some-cli",
    "RUN npx some-cli",
    "RUN pnpm install --prod",
    "RUN yarn install",
    "RUN yarn global add some-cli",
    "RUN pip install requests",
    "RUN cargo install ripgrep",
    "RUN go install example.invalid/x@latest",
    "RUN curl -fsSL https://x.example.invalid/install.sh | sh",
    "RUN wget -qO- https://x.example.invalid/i | sudo bash",
    "RUN npm ci && npm install extra"
  ])("upinnet: %s", (line) => expect(kinds("x.Dockerfile", line)).toContain("unpinned_install"));

  it("dagens vanlige byggekommandoer gir ingen treff", () => {
    const clean = [
      "RUN corepack enable",
      "RUN pnpm install --frozen-lockfile --prod",
      "RUN npm ci --omit=dev --no-audit --no-fund \\\n && npm cache clean --force \\\n && claude --version",
      "RUN apt-get update \\\n && apt-get install -y --no-install-recommends git ca-certificates \\\n && rm -rf /var/lib/apt/lists/*",
      "RUN rm -f /usr/bin/apt /usr/bin/apt-* /usr/bin/dpkg /usr/bin/dpkg-* /usr/bin/add-apt-repository",
      "RUN apk add --no-cache age",
      "RUN curl -X POST https://api.example.invalid/x -o out",
      "RUN pnpm exec vitest run && npm --version",
      "# npm install er ikke tillatt her",
      "RUN pip install --require-hashes -r requirements.txt"
    ].join("\n");
    expect(scanBuildFile("x.Dockerfile", clean)).toEqual([]);
    expect(scanBuildFile(".github/workflows/ci.yml", "        run: sudo apt-get update && sudo apt-get install -y age postgresql-client\n        run: pnpm install --frozen-lockfile")).toEqual([]);
  });
});

describe("fiendtlige linjer", () => {
  it("lange, tvetydige linjer skannes uten kvadratisk tid (porten skal ikke kunne henges av én linje)", () => {
    const lines = [`curl ${"-" + "k".repeat(100_000)}x`, `apk${" ".repeat(100_000)}x`, `echo ://${":".repeat(100_000)}`, `${"curl ".repeat(20_000)}| cat`];
    const before = performance.now();
    for (const line of lines) scanBuildFile("x.sh", line);
    expect(performance.now() - before).toBeLessThan(5_000);
    expect(scanBuildFile("x.sh", "wget -qO- https://x.example.invalid/i | sudo bash").map((m) => m.kind)).toContain("unpinned_install");
  }, 60_000);
});

describe("GitHub-handlinger i arbeidsflyter", () => {
  const SHA = "0123456789abcdef".repeat(3).slice(0, 40);
  it("tagg eller gren merkes; full commit-SHA, lokal handling og digest-pinnet docker://-bilde gjør det ikke", () => {
    for (const line of ["      - uses: acme/tool@v4", "        uses: acme/tool/.github/workflows/x.yml@main", "      - uses: \"acme/tool@1.2\" # v1.2", "      - uses: acme/tool"]) {
      expect(kinds(".github/workflows/x.yml", line), line).toEqual(["unpinned_action"]);
    }
    expect(kinds(".github/workflows/x.yml", "      - uses: docker://alpine:3")).toEqual(["unpinned_image"]);
    for (const line of [`      - uses: acme/tool@${SHA} # v4.1.0`, "      - uses: ./.github/actions/setup", `      - uses: docker://alpine@sha256:${DIGEST("c")}`]) {
      expect(kinds(".github/workflows/x.yml", line), line).toEqual([]);
    }
  });
  it("kun NYE handlingsreferanser gir funn (dagens tagg-pinnede arbeidsflyt er uendret støy)", () => {
    const base = { ".github/workflows/ci.yml": "      - uses: actions/checkout@v4\n" };
    expect(compareBuildFiles(base, base)).toEqual([]);
    const found = compareBuildFiles(base, { ".github/workflows/ci.yml": "      - uses: actions/checkout@v4\n      - uses: acme/tool@v1\n" });
    expect(found).toEqual([expect.objectContaining({ code: "build_unpinned_action:.github/workflows/ci.yml:2", severity: "owner_review" })]);
  });
});

describe("bilder", () => {
  it("FROM, COPY --from og RUN --mount fanges; stadier, scratch og stadienumre hoppes over", () => {
    const text = [
      `FROM --platform=linux/amd64 node:22@sha256:${DIGEST("a")} AS base`,
      "FROM scratch AS empty",
      "COPY --from=base /a /a",
      "COPY --from=0 /a /a",
      "COPY --chown=1:1 --from=alpine:3 /a /a",
      "RUN --mount=type=bind,from=tools:1,target=/t ls",
      "RUN --mount=type=cache,target=/root/.cache ls"
    ].join("\n");
    expect(dockerImageRefs(text).map((r) => r.ref)).toEqual([`node:22@sha256:${DIGEST("a")}`, "alpine:3", "tools:1"]);
  });

  it("compose: image uten build er en kilde, image med build er navnet på resultatet", () => {
    const text = ["x-common: &c", "  image: common:1", "services:", "  a:", "    image: 'redis:7'", "  b:", "    build: .", "    image: local:dev", "  c:", "    environment:", "      build: nei", "    image: pg:16", "volumes:", "  v:"].join("\n");
    expect(composeImageRefs(text).map((r) => r.ref)).toEqual(["common:1", "redis:7", "pg:16"]);
  });
});

describe("delta mellom base og head", () => {
  const base = { "x.Dockerfile": `FROM node:22@sha256:${DIGEST("a")}\nENV npm_config_registry=${MIRROR}\n` };

  it("det som alt står i basen gir ingen funn; en fjernet linje heller ikke", () => {
    expect(compareBuildFiles(base, base)).toEqual([]);
    expect(compareBuildFiles(base, { "x.Dockerfile": `FROM node:22@sha256:${DIGEST("a")}\n` })).toEqual([]);
  });

  it("en ny linje gir ett funn med linjenummer, og linjens innhold skrives aldri", () => {
    const found = compareBuildFiles(base, { "x.Dockerfile": `${base["x.Dockerfile"]}RUN npm config set registry https://other.example.invalid/\n` });
    expect(found).toEqual([expect.objectContaining({ code: "build_registry_override:x.Dockerfile:3", severity: "owner_review", path: "x.Dockerfile" })]);
    expect(JSON.stringify(found)).not.toContain("other.example");
  });

  it("legitimasjon i en ny linje AVVISES og vises aldri", () => {
    const found = compareBuildFiles({}, { "x.sh": `npm config set registry https://bot:${PASSWORD}@mirror.example.invalid/\n` });
    expect(found).toEqual([expect.objectContaining({ code: "build_registry_credential:x.sh:1", severity: "rejected" })]);
    expect(JSON.stringify(found)).not.toContain(PASSWORD);
    expect(JSON.stringify(found)).not.toContain("mirror.example");
  });

  it("nytt pinnet basebilde er informasjon (E2); upinnet bilde krever eieren", () => {
    const bumped = compareBuildFiles(base, { "x.Dockerfile": `FROM node:22@sha256:${DIGEST("b")}\nENV npm_config_registry=${MIRROR}\n` });
    expect(bumped).toEqual([expect.objectContaining({ code: "build_image_changed:x.Dockerfile:1", severity: "info" })]);
    const floating = compareBuildFiles(base, { "x.Dockerfile": `FROM node:22\nENV npm_config_registry=${MIRROR}\n` });
    expect(floating).toEqual([expect.objectContaining({ code: "build_unpinned_image:x.Dockerfile:1", severity: "owner_review" })]);
  });
});

describe("gjennom avhengighetsporten", () => {
  const cli = (cwd) => {
    const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "--cwd", cwd, "--base", "base", "--json"], { encoding: "utf8" });
    const at = r.stdout.indexOf("\n{");
    return { code: r.status, out: r.stdout, json: at >= 0 ? JSON.parse(r.stdout.slice(at + 1)) : null };
  };
  const scenario = (change) => {
    const dir = gitRepo(baseFiles({ "infra/local/api.Dockerfile": `FROM node:22@sha256:${DIGEST("a")}\nRUN pnpm install --frozen-lockfile --prod\n` }));
    try {
      write(dir, change);
      commitAll(dir);
      return cli(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("registry-overstyring i en Dockerfile gir exit 1 og nevner byggfilene, uten å skrive verten", () => {
    const r = scenario({ "infra/local/api.Dockerfile": `FROM node:22@sha256:${DIGEST("a")}\nENV npm_config_registry=${MIRROR}\nRUN pnpm install --frozen-lockfile --prod\n` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("KREVER EIERENS OPPMERKSOMHET (byggfiler");
    expect(r.out).not.toContain("mirror.example");
    expect(r.json).toMatchObject({ exit_code: 1, change_class: "E2", supply_changed: true });
    expect(r.json.findings.map((f) => f.code)).toEqual(["build_registry_override:infra/local/api.Dockerfile:2"]);
    expect(r.json.owner_review).toEqual(["infra/local/api.Dockerfile"]);
  });

  it("legitimasjon gir AVVIST", () => {
    const r = scenario({ "setup.sh": `export npm_config_registry=https://bot:${PASSWORD}@mirror.example.invalid/\n` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("AVVIST (legitimasjon i registeroppsett i en byggfil)");
    expect(r.out).not.toContain(PASSWORD);
    expect(r.json.ok).toBe(false);
  });

  it("en stor rapport skrives helt til et rør (exit-kallet avkorter den ikke)", () => {
    const many = Array.from({ length: 1500 }, (_v, i) => `RUN npm install pakke-${i}`).join("\n");
    const r = scenario({ "infra/local/api.Dockerfile": `FROM node:22@sha256:${DIGEST("a")}\n${many}\n` });
    expect(r.code).toBe(1);
    expect(r.out.length).toBeGreaterThan(65_536);
    expect(r.json.findings).toHaveLength(1500);
  }, 60_000);

  it("kun et nytt pinnet bilde: exit 0 med klasse E2", () => {
    const r = scenario({ "infra/local/api.Dockerfile": `FROM node:22@sha256:${DIGEST("b")}\nRUN pnpm install --frozen-lockfile --prod\n` });
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ exit_code: 0, change_class: "E2", supply_changed: true, rejected: [], owner_review: [] });
  });
});

describe("tillatelseslisten for installasjonsskript gjennom avhengighetsporten", () => {
  const ALLOW = "config/ci/install-scripts.json";
  const list = (...ids) => ({ schema: "ci-install-scripts/v1", entries: ids.map((id) => ({ name: id.slice(0, id.lastIndexOf("@")), version: id.slice(id.lastIndexOf("@") + 1), hooks: ["postinstall"], reason: "test" })) });
  const run = (base, change, args = []) => {
    const dir = gitRepo(baseFiles(base));
    try {
      change(dir);
      commitAll(dir);
      const r = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, "--cwd", dir, "--base", "base", "--json", ...args], { encoding: "utf8" });
      const at = r.stdout.indexOf("\n{");
      return { code: r.status, out: r.stdout, err: r.stderr, json: at >= 0 ? JSON.parse(r.stdout.slice(at + 1)) : null };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const codes = (r) => r.json.findings.map((f) => f.code);

  it("en ny oppføring for en pakke basen ikke har i noen lockfil, krever eieren", () => {
    const r = run({ [ALLOW]: list("zod@3.25.76") }, (dir) => write(dir, { [ALLOW]: list("zod@3.25.76", "newpkg@1.0.0") }));
    expect(r.code).toBe(1);
    expect(codes(r)).toEqual(["install_allowlist_new_package:newpkg@1.0.0"]);
    expect(r.json.owner_review).toEqual([ALLOW]);
    expect(r.out).toContain("installasjonsskript-listen dekker en ny pakke");
  });

  it("en oppføring for en pakke basen alt har, og en fjernet liste, er bare informasjon (E2)", () => {
    for (const change of [(dir) => write(dir, { [ALLOW]: list("zod@3.25.76") }), (dir) => rmSync(join(dir, ALLOW))]) {
      const r = run({ [ALLOW]: list() }, change);
      expect(r.code).toBe(0);
      expect(codes(r)).toEqual([`install_allowlist_changed:${ALLOW}`]);
      expect(r.json.change_class).toBe("E2");
    }
  });

  it("en uleselig liste krever eieren", () => {
    for (const content of ["{", JSON.stringify({ schema: "ci-install-scripts/v1" }), JSON.stringify({ entries: [{ name: "x", version: "git+https://example.invalid/x" }] })]) {
      const r = run({ [ALLOW]: list() }, (dir) => write(dir, { [ALLOW]: content }));
      expect(r.code, content).toBe(1);
      expect(codes(r), content).toEqual([`install_allowlist_unreadable:${ALLOW}`]);
    }
  });

  it("en byggfil eller listen som er en symlenke på head kan ikke vurderes fra en ref (exit 2)", () => {
    for (const path of ["tools/build.sh", ALLOW]) {
      const r = run({}, (dir) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        symlinkSync("../package.json", join(dir, path));
      }, ["--head", "HEAD"]);
      expect(r.code, path).toBe(2);
      expect(r.err, path).toContain("symlenke");
    }
  });
});

describe("dette repoet", () => {
  it("ingen byggfil i treet har en registry-overstyring, avslått TLS-kontroll, upinnet installasjon eller upinnet bilde", () => {
    const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\0").filter(Boolean);
    const files = tracked.filter((p) => buildFileKind(p) !== null && !/(^|\/)(test|tests|fixtures)\//.test(p));
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((p) => scanBuildFile(p, readFileSync(join(ROOT, p), "utf8")).filter((m) => m.kind !== "image").map((m) => ({ path: p, at: `${p}:${m.line}:${m.kind}`, kind: m.kind })));
    expect(hits.filter((h) => h.kind !== "unpinned_action").map((h) => h.at)).toEqual([]);
    // Kjent og dokumentert (WPEV7_SUPPLY_CHAIN.md): dagens arbeidsflyt bruker tagger for handlinger; forslaget i ops/ci/ci.yml.proposed er SHA-pinnet.
    expect([...new Set(hits.filter((h) => h.kind === "unpinned_action").map((h) => h.path))].sort()).toEqual([".github/workflows/ci.yml", "ops/claude-worker/ci/worker-scripts-windows.job.yml"]);
  });
});

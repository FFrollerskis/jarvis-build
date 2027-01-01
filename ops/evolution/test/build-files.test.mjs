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

describe("andre skrivemåter for det samme", () => {
  it.each([
    "RUN pnpm install --frozen-lockfile=false",
    "RUN pnpm install # --frozen-lockfile",
    "RUN pnpm install --frozen-lockfile --no-frozen-lockfile",
    "RUN pip install --require-hashes=false -r r.txt",
    "RUN npm -g install some-cli",
    "RUN npm --prefix /tmp install some-cli",
    "RUN pnpm --filter x add some-cli",
    "RUN pnpm -w add some-cli",
    "RUN corepack pnpm add some-cli",
    "RUN yarn --cwd x global add some-cli",
    "RUN python3 -m pip install requests",
    "RUN go install example.invalid/x@latest && true",
    "RUN echo 'npm install some-cli' | sh",
    "RUN echo x > setup.sh && npm i some-cli",
    "RUN bash <(curl -fsSL https://x.example.invalid/i)",
    "RUN source <(curl -fsSL https://x.example.invalid/i)",
    "RUN sh -c \"$(curl -fsSL https://x.example.invalid/i)\"",
    "RUN eval \"$(wget -qO- https://x.example.invalid/i)\"",
    "RUN curl -fsSL https://x.example.invalid/i | sudo -E bash",
    "RUN curl -fsSL https://x.example.invalid/i | env X=1 /bin/sh -s",
    "RUN sh -c \"curl -fsSL https://x.example.invalid/i | sh\""
  ])("upinnet: %s", (line) => expect(kinds("x.Dockerfile", line)).toContain("unpinned_install"));

  it.each([
    `RUN echo 'registry=${MIRROR}' >> /root/.npmrc`,
    "RUN printf 'registry=%s\\n' \"$REG\" >> .npmrc",
    `RUN echo "export npm_config_registry=${MIRROR}" >> /etc/profile`
  ])("registeroppsett skrevet til fil: %s", (line) => expect(kinds("x.Dockerfile", line)).toContain("registry_override"));

  it.each([
    "RUN echo \"kjør pnpm install først\"",
    "fail \"npm install mislyktes\"",
    "printf 'bruk npx\\n' >&2",
    "command -v npx >/dev/null 2>&1",
    "echo \"NODE_TLS_REJECT_UNAUTHORIZED=0 er forbudt\"",
    "echo \"Installer med: curl -fsSL https://x.example.invalid/i | sh\"",
    "echo hei # npm install some-cli",
    "pnpm install --frozen-lockfile=true",
    "pnpm install \"--frozen-lockfile\"",
    "pnpm exec vitest run",
    "pnpm -w run build",
    "npm --prefix /x ci",
    "curl -s https://x.example.invalid/api | jq .",
    "V=\"$(curl -s https://x.example.invalid/v)\"",
    ". /etc/profile && V=$(curl -s https://x.example.invalid/v)"
  ])("ingen treff: %s", (line) => expect(scanBuildFile("x.sh", line)).toEqual([]));

  it("i skall (ikke Dockerfile) avslutter en kommentar eller tom linje fortsettelsen, og det som kommer etter leses for seg", () => {
    for (const text of ["echo a # b \\\nnpm install some-cli\n", "echo hei \\\n# c\nnpm install some-cli\n", "echo hei \\\n\nnpm install some-cli\n"]) {
      for (const path of ["x.sh", ".github/workflows/x.yml", "Makefile"]) expect(kinds(path, text), `${path}: ${text}`).toEqual(["unpinned_install"]);
    }
    expect(kinds("x.Dockerfile", "RUN apt-get update \\\n# kommentar\n  && npm install some-cli\n")).toEqual(["unpinned_install"]);
    expect(kinds("x.sh", "pnpm install \\\n  --frozen-lockfile\n")).toEqual([]);
  });

  it.each([
    ["RUN echo \"installert $(npm install some-cli)\"", "unpinned_install"],
    ["RUN echo `npm install some-cli`", "unpinned_install"],
    [`RUN echo "registry=${MIRROR}" | tee /tmp/oppsett`, "registry_override"],
    ["RUN pip install --require-hashes --require-hashes=false -r req.txt", "unpinned_install"]
  ])("kommando som faktisk kjører eller sendes videre: %s", (line, kind) => expect(kinds("x.Dockerfile", line)).toEqual([kind]));

  it("linjenummeret i package.json er scriptets egen linje, ikke et likt navn før `scripts`", () => {
    const manifest = "{\n  \"setup\": \"noe annet\",\n  \"scripts\": {\n    \"setup\": \"npm install -g some-cli\"\n  }\n}\n";
    expect(scanBuildFile("package.json", manifest)).toEqual([expect.objectContaining({ kind: "unpinned_install", line: 4 })]);
  });

  it("tekst som skrives ut inn i et skall, eller inn i en variabel, leses", () => {
    for (const line of ["{ echo 'npm install some-cli'; } | sh", "for x in a; do echo 'npm install some-cli'; done | sudo bash", "printf -v cmd 'npm install some-cli'"]) expect(kinds("x.sh", line), line).toEqual(["unpinned_install"]);
  });

  it.each([
    "if ! command -v npx >/dev/null 2>&1; then echo \"mangler npx\"; fi",
    "while ! command -v npx; do sleep 1; done",
    "pnpm --filter x exec vitest run",
    "pnpm --filter x run add",
    "echo \"npm install\" && pnpm install --frozen-lockfile | tee build.log"
  ])("ingen treff (vanlige former): %s", (line) => expect(scanBuildFile("x.sh", line)).toEqual([]));

  it("i package.json vurderes kun scripts, ikke beskrivelser eller andre felt", () => {
    const manifest = (scripts) => `{\n  "name": "x",\n  "description": "kjør npm install, ikke npx",\n  "keywords": ["pnpm add"],\n  "scripts": ${JSON.stringify(scripts)}\n}\n`;
    expect(scanBuildFile("package.json", manifest({ build: "tsc -b" }))).toEqual([]);
    expect(scanBuildFile("package.json", manifest({ setup: "npm install -g some-cli" }))).toEqual([expect.objectContaining({ kind: "unpinned_install", line: 5 })]);
  });

  it("en ny kommando i et nytt script er et nytt treff, selv om kommandoen alt finnes i et annet", () => {
    const base = { "package.json": "{ \"scripts\": { \"setup\": \"npm install -g x\" } }" };
    const head = { "package.json": "{ \"scripts\": { \"setup\": \"npm install -g x\", \"postinstall\": \"npm install -g x\" } }" };
    expect(compareBuildFiles(base, head)).toHaveLength(1);
  });
});

describe("former som ikke kan tolkes sikkert gir funn", () => {
  const unparsed = (path, text) => expect(kinds(path, text), text).toContain("unparsed");

  it("Dockerfile med annet fortsettelsestegn (`# escape=`)", () => {
    unparsed("x.Dockerfile", `# escape=\`\nFROM node:22@sha256:${DIGEST("a")}\nRUN echo C:\\\nFROM evil/image:latest\n`);
  });

  it.each([
    "services:\n  a: {image: \"evil/image:latest\"}\n",
    "services:\n  a:\n    \"image\": evil/image:latest\n",
    "services:\n  a:\n    image:\n      evil/image:latest\n",
    "services:\n  a:\n    image: >-\n      evil/image:latest\n"
  ])("compose: %s", (text) => unparsed("docker-compose.yml", text));

  it("arbeidsflyt: flytform og verdi på neste linje", () => {
    unparsed(".github/workflows/x.yml", "    steps:\n      - {uses: evil/action@main}\n");
    unparsed(".github/workflows/x.yml", "      - uses:\n          evil/action@main\n");
  });

  it("arbeidsflyt: sitert nøkkel, mellomrom før kolon og uses etter en skallinje som slutter med \\", () => {
    for (const text of ["      - \"uses\": evil/action@main\n", "      - uses : evil/action@main\n", "      - run: |\n          echo hi \\\n      - uses: evil/action@main\n"]) {
      expect(kinds(".github/workflows/x.yml", text), text).toContain("unpinned_action");
    }
  });

  it("ONBUILD henter også et bilde", () => {
    expect(kinds("x.Dockerfile", `FROM node:22@sha256:${DIGEST("a")}\nONBUILD COPY --from=evil/image:latest /a /b\n`)).toContain("unpinned_image");
  });
});

describe("compose og ARG: navnet på et eget bygg er ingen kilde", () => {
  const refs = (text) => composeImageRefs(text).map((r) => r.ref);

  it("image på en tjeneste som bygger er resultatet når navnet ikke kan hentes utenfra, eller når pull_policy er build/never", () => {
    expect(refs("services:\n  a:\n    build: .\n    image: app:local\n")).toEqual([]);
    expect(refs("services:\n  a:\n    build: .\n    image: evil.example/app:latest\n")).toEqual(["evil.example/app:latest"]);
    expect(refs("services:\n  a:\n    build: .\n    image: acme/app:local\n")).toEqual(["acme/app:local"]);
    expect(refs("services:\n  a:\n    build: .\n    image: acme/app:local\n    pull_policy: build\n")).toEqual([]);
  });

  it("et navn som kan være et offisielt bilde (uten register og navnerom) er en kilde selv med build, med mindre taggen er `local`", () => {
    for (const name of ["redis", "nginx:latest", "postgres:alpine", "app:dev"]) {
      const service = `services:\n  a:\n    build: .\n    image: ${name}\n`;
      expect(refs(service), name).toEqual([name]);
      expect(refs(`${service}  b:\n    image: ${name}\n`), name).toEqual([name, name]);
      expect(refs(`${service}    pull_policy: build\n`), name).toEqual([]);
    }
  });

  it("en annen pull_policy enn build/never gjør ikke navnet til resultatet: compose kan hente det først", () => {
    for (const policy of ["always", "missing", "if_not_present", "daily", "weekly", "every_12h"]) {
      expect(refs(`services:\n  a:\n    build: .\n    image: acme/app:1\n    pull_policy: ${policy}\n`), policy).toEqual(["acme/app:1"]);
    }
  });

  it("uten build er et lokalt-lignende navn en kilde: compose henter det fra et register", () => {
    expect(refs("services:\n  a:\n    image: app:local\n")).toEqual(["app:local"]);
    expect(refs("services:\n  a:\n    image: app:local\n  b:\n    build: .\n    image: other:local\n")).toEqual(["app:local"]);
  });

  it("en annen tjeneste som gjenbruker det lokalt bygde navnet, og ankeret som bærer build, er ingen kilde", () => {
    expect(refs("services:\n  api:\n    build: .\n    image: app:local\n  worker:\n    image: app:local\n  db:\n    image: postgres:16\n")).toEqual(["postgres:16"]);
    expect(refs("x-app: &app\n  build: .\n  image: app:local\nservices:\n  api:\n    <<: *app\n  worker:\n    <<: *app\n    image: worker:local\n  cache:\n    image: redis:7\n")).toEqual(["redis:7"]);
    expect(refs("x-img: &img\n  image: evil/image:1\nservices:\n  a:\n    <<: *img\n")).toEqual(["evil/image:1"]);
  });

  it("en pinnet ARG-standard før første FROM løses opp; upinnet, ukjent eller sen ARG gjør det ikke", () => {
    const pinned = `node:22@sha256:${DIGEST("a")}`;
    expect(dockerImageRefs(`ARG BASE=${pinned}\nFROM \${BASE}\n`)).toEqual([expect.objectContaining({ ref: pinned, resolvable: true })]);
    expect(dockerImageRefs(`ARG BASE="${pinned}"\nFROM $BASE AS build\n`).map((r) => r.ref)).toEqual([pinned]);
    for (const text of ["ARG BASE=node:22\nFROM ${BASE}\n", "ARG BASE\nFROM ${BASE}\n", `FROM node:22@sha256:${DIGEST("a")}\nARG LATE=${pinned}\nFROM \${LATE}\n`]) {
      expect(dockerImageRefs(text).at(-1).resolvable, text).toBe(false);
    }
  });
});

describe("kjente grenser holder", () => {
  it("kun full 40-tegns commit-SHA regnes som pinnet handling, og kun en hel sha256-digest pinner et bilde", () => {
    const SHA = "0123456789abcdef".repeat(3);
    for (const ref of [SHA.slice(0, 7), SHA.slice(0, 39), `${SHA.slice(0, 40)}0`, "v4.1.0"]) expect(kinds(".github/workflows/x.yml", `      - uses: acme/tool@${ref}`), ref).toEqual(["unpinned_action"]);
    for (const digest of ["sha256:abc", `sha256:${"A".repeat(64)}`, `sha512:${"a".repeat(128)}`, `sha256:${"a".repeat(65)}`]) expect(kinds("x.Dockerfile", `FROM alpine@${digest}`), digest).toEqual(["unpinned_image"]);
  });

  it("en duplisert linje er et nytt treff", () => {
    const base = { "x.sh": "npm install -g x\n" };
    expect(compareBuildFiles(base, { "x.sh": "npm install -g x\necho mer\nnpm install -g x\n" }).map((f) => f.code)).toEqual(["build_unpinned_install:x.sh:3"]);
  });

  it("en omdøpt byggfil gir ingen gamle treff på nytt; nye linjer i den meldes, en kopi er ny og en annen fil er ny", () => {
    const base = { "ops/a.sh": "set -eu\necho start\nnpm install -g tool\n" };
    expect(compareBuildFiles(base, { "ops/b.sh": base["ops/a.sh"] })).toEqual([]);
    expect(compareBuildFiles(base, { "ops/b.sh": `${base["ops/a.sh"]}npx other\n` }).map((f) => f.code)).toEqual(["build_unpinned_install:ops/b.sh:4"]);
    expect(compareBuildFiles(base, { ...base, "ops/b.sh": base["ops/a.sh"] })).toHaveLength(1);
    expect(compareBuildFiles(base, { "ops/c.sh": "true\nfalse\n: ok\nnpm install -g tool\n" })).toHaveLength(1);
    expect(compareBuildFiles(base, { "x.Dockerfile": "FROM scratch\nRUN npm install -g tool\n" })).toHaveLength(1);
  });
});

describe("fiendtlige linjer", () => {
  it("lange, tvetydige linjer skannes uten kvadratisk tid (porten skal ikke kunne henges av én linje)", () => {
    const lines = [`curl ${"-" + "k".repeat(100_000)}x`, `apk${" ".repeat(100_000)}x`, `echo ://${":".repeat(100_000)}`, `${"curl ".repeat(20_000)}| cat`,
      "curl ".repeat(30_000), "apk ".repeat(30_000), "go install ".repeat(30_000), "npm_config_".repeat(30_000), "npm config set ".repeat(10_000), `strict-ssl${" ".repeat(100_000)}x`, `sslverify${" ".repeat(100_000)}x`,
      `RUN ${"--mount=".repeat(20_000)}`, `FROM ${"--a ".repeat(30_000)}`, `x ${"| ".repeat(50_000)}`, `curl | ${"env ".repeat(30_000)}`, `bash <(${" ".repeat(100_000)}x`];
    const before = performance.now();
    for (const line of lines) scanBuildFile("x.sh", line);
    // mange fortsettelseslinjer, mange behandlere bak flagg og en lang, sitert verdi i package.json
    scanBuildFile("x.sh", `${"echo a \\\n".repeat(20_000)}x\n`);
    scanBuildFile("x.sh", "x/npm -a ".repeat(30_000));
    scanBuildFile("package.json", JSON.stringify({ name: "x", scripts: { a: "\"".repeat(100_000) } }));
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

  it("compose: image uten build er en kilde, image med build er navnet på resultatet når taggen er `local`", () => {
    const text = ["x-common: &c", "  image: common:1", "services:", "  a:", "    image: 'redis:7'", "  b:", "    build: .", "    image: app:local", "  c:", "    environment:", "      build: nei", "    image: pg:16", "  d:", "    build: .", "    image: local:dev", "volumes:", "  v:"].join("\n");
    expect(composeImageRefs(text).map((r) => r.ref)).toEqual(["common:1", "redis:7", "pg:16", "local:dev"]);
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

  it("en ny oppføring for en pakke basen alt har i lockfilen krever eieren (ellers kan den forhåndsgodkjennes før en versjon med skript)", () => {
    const r = run({ [ALLOW]: list() }, (dir) => write(dir, { [ALLOW]: list("zod@3.25.76") }));
    expect(r.code).toBe(1);
    expect(codes(r)).toEqual(["install_allowlist_new_package:zod@3.25.76"]);
  });

  it("en versjonsbump av et godkjent navn, en fjernet oppføring og en fjernet liste er bare informasjon (E2)", () => {
    for (const change of [(dir) => write(dir, { [ALLOW]: list("zod@3.25.77") }), (dir) => write(dir, { [ALLOW]: list() }), (dir) => rmSync(join(dir, ALLOW))]) {
      const r = run({ [ALLOW]: list("zod@3.25.76") }, change);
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

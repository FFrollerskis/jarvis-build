import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DOWNLOAD_KINDS, downloadKey, logicalLines, ratchetProblems, reconcileRatchet, scanDownloads } from "../lib/downloads.mjs";

/**
 * WP-OPS2b (B5): nedlastinger i Dockerfiler. Skanneren er ren tekst; ratchetten (`config/ci/unverified-downloads.json`) krymper bare.
 * Alt som sies om «verifisert» betyr kun at en `sha256sum -c` står på samme logiske linje: skanneren kan ikke se om sjekksummen er oppstrøms eller selvberegnet.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RATCHET = JSON.parse(readFileSync(join(ROOT, "config/ci/unverified-downloads.json"), "utf8"));
const HASH = "a".repeat(64);

/** Bygg- og cachemapper: ingenting håndskrevet ligger der (samme liste som containment-flaten bruker). */
const SKIP = new Set(["node_modules", ".git", "dist", ".claude", ".next", ".turbo", ".pnpm-store", "coverage"]);

/** Alle Dockerfiler i repoet: `Dockerfile`, `Dockerfile.*` og `*.Dockerfile`, uansett mappe. */
function dockerfiles(dir = "") {
  const out = [];
  for (const entry of readdirSync(join(ROOT, dir || "."), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...dockerfiles(rel));
    else if (/^Dockerfile(?:\..+)?$|\.Dockerfile$/.test(entry.name)) out.push(rel);
  }
  return out.sort();
}

const unverifiedIn = (file, text) => scanDownloads(text).filter((d) => !d.verified).map((d) => ({ file, kind: d.kind, url: d.url }));

describe("logicalLines", () => {
  it("slår sammen fortsettelseslinjer, hopper over kommentarer og tomme linjer, og beholder startlinjen", () => {
    const text = "# kommentar\nFROM a\n\nRUN curl -fL \\\n  # kommentar midt i\n  -o /x \\\n  https://h.example/a\nUSER node\n";
    expect(logicalLines(text)).toEqual([
      { line: 2, text: "FROM a" },
      { line: 4, text: "RUN curl -fL -o /x https://h.example/a" },
      { line: 8, text: "USER node" }
    ]);
    expect(logicalLines("RUN x \\\n")).toEqual([{ line: 1, text: "RUN x" }]);
  });
});

describe("scanDownloads", () => {
  it("curl/wget uten sjekksum er uverifisert; med sha256sum -c i samme logiske linje er den verifisert", () => {
    expect(scanDownloads("RUN curl -fL -o /x https://h.example/a.bin\n")).toEqual([{ kind: "download", url: "https://h.example/a.bin", line: 1, verified: false }]);
    expect(scanDownloads(`RUN curl -fL -o /x https://h.example/a.bin \\\n && echo "${HASH}  /x" | sha256sum -c -\n`)[0]).toMatchObject({ verified: true });
    expect(scanDownloads(`RUN wget -O /x https://h.example/a.bin && echo "${HASH}  /x" | sha256sum --check\n`)[0]).toMatchObject({ verified: true });
    expect(scanDownloads(`RUN curl -fL -o /x https://h.example/a.bin && echo "${HASH}  /x" | shasum -a 256 -c -\n`)[0]).toMatchObject({ verified: true });
  });
  it("sha256sum uten -c (kun beregning) er IKKE verifisering", () => {
    expect(scanDownloads("RUN curl -fL -o /x https://h.example/a.bin && sha256sum /x\n")[0]).toMatchObject({ verified: false });
    expect(scanDownloads("RUN curl -fL -o /x https://h.example/a.bin\nRUN sha256sum -c sums.txt\n")[0]).toMatchObject({ verified: false });
  });
  it("flere URL-er på én linje og i flere linjer: én oppføring per kilde, og uverifisert vinner", () => {
    const found = scanDownloads("RUN curl -o /a https://h.example/a && curl -o /b https://h.example/b\nRUN curl -o /a https://h.example/a\n");
    expect(found.map((d) => [d.url, d.line, d.verified])).toEqual([["https://h.example/a", 1, false], ["https://h.example/b", 1, false]]);
    const mixed = scanDownloads(`RUN curl -o /a https://h.example/a && echo "${HASH}  /a" | sha256sum -c -\nRUN curl -o /a https://h.example/a\n`);
    expect(mixed).toEqual([{ kind: "download", url: "https://h.example/a", line: 1, verified: false }]);
  });
  it("ADD <url> er en nedlasting; --checksum=sha256:<64 hex> verifiserer den", () => {
    expect(scanDownloads("ADD https://h.example/a.tgz /opt/\n")).toEqual([{ kind: "download", url: "https://h.example/a.tgz", line: 1, verified: false }]);
    expect(scanDownloads(`ADD --checksum=sha256:${HASH} https://h.example/a.tgz /opt/\n`)[0]).toMatchObject({ verified: true });
    expect(scanDownloads("ADD --checksum=sha256:abc https://h.example/a.tgz /opt/\n")[0]).toMatchObject({ verified: false });
  });
  it("git clone: tagg er ikke commit-pinning; en 40-tegns commit på samme logiske linje er det", () => {
    expect(scanDownloads("RUN git clone --branch v1.0 --depth 1 https://h.example/r.git /src\n")).toEqual([{ kind: "git_clone", url: "https://h.example/r.git", line: 1, verified: false }]);
    expect(scanDownloads(`RUN git clone https://h.example/r.git /src && git -C /src checkout ${"b".repeat(40)}\n`)[0]).toMatchObject({ kind: "git_clone", verified: true });
    expect(scanDownloads(`RUN git clone https://h.example/${"c".repeat(40)}.git /src\n`)[0]).toMatchObject({ verified: false });
  });
  it("en kort commit (7-39 tegn) og en 41-tegns streng er ikke commit-pinning", () => {
    for (const hex of ["abcdef1", "b".repeat(39), "b".repeat(41)]) {
      expect(scanDownloads(`RUN git clone https://h.example/r.git /src && git -C /src checkout ${hex}\n`)[0], hex).toMatchObject({ kind: "git_clone", verified: false });
    }
  });
  it("loopback er kun selve loopback-verten: en vert som bare BEGYNNER med localhost eller 127.0.0.1 er en ekte nedlasting", () => {
    expect(scanDownloads("RUN curl -fsSL http://localhost.example.invalid/x -o /x\n")).toEqual([{ kind: "download", url: "http://localhost.example.invalid/x", line: 1, verified: false }]);
    expect(scanDownloads("RUN curl -fsSL http://127.0.0.1.example.invalid/x -o /x\n")).toHaveLength(1);
    expect(scanDownloads("RUN curl -fsSL http://localhost/x -o /x\n")).toEqual([]);
    expect(scanDownloads("RUN curl -fsSL http://[::1]:8080/x -o /x\n")).toEqual([]);
  });
  it("git clone og curl i samme linje gir to kilder", () => {
    const found = scanDownloads("RUN git clone https://h.example/r.git /s && curl -o /m https://h.example/m\n");
    expect(found.map((d) => [d.kind, d.url])).toEqual([["git_clone", "https://h.example/r.git"], ["download", "https://h.example/m"]]);
  });
  it("loopback (helsesjekk), kommentarer og linjer uten curl/wget er ikke nedlastinger", () => {
    expect(scanDownloads("HEALTHCHECK CMD wget -qO- http://127.0.0.1:3020/health || exit 1\n")).toEqual([]);
    expect(scanDownloads("HEALTHCHECK CMD curl -f http://localhost:80/ || exit 1\n")).toEqual([]);
    expect(scanDownloads("# RUN curl -o /x https://h.example/a\n")).toEqual([]);
    expect(scanDownloads("LABEL source=https://h.example/repo\nRUN apt-get install -y curl wget\n")).toEqual([]);
  });
  it("URL-en kuttes ved sitat, backslash, semikolon og røravgrensere", () => {
    expect(scanDownloads('RUN curl -o /x "https://h.example/a b" ; true\n')[0].url).toBe("https://h.example/a");
    expect(scanDownloads("RUN curl -o /x https://h.example/a; true\n")[0].url).toBe("https://h.example/a");
    expect(scanDownloads("RUN (curl -o /x https://h.example/a) || true\n")[0].url).toBe("https://h.example/a");
  });
});

describe("reconcileRatchet", () => {
  const entry = (url) => ({ file: "f.Dockerfile", kind: "download", url });
  it("ny uverifisert kilde er unlisted; en oppføring uten kilde er stale; duplikat meldes", () => {
    const found = [entry("https://h.example/a"), entry("https://h.example/new")];
    const entries = [entry("https://h.example/a"), entry("https://h.example/gone")];
    expect(reconcileRatchet(found, entries)).toEqual({ unlisted: ["f.Dockerfile|download|https://h.example/new"], stale: ["f.Dockerfile|download|https://h.example/gone"], duplicate: [] });
    expect(reconcileRatchet([entry("https://h.example/a")], [entry("https://h.example/a"), entry("https://h.example/a")]).duplicate).toEqual(["f.Dockerfile|download|https://h.example/a"]);
    expect(reconcileRatchet([], [])).toEqual({ unlisted: [], stale: [], duplicate: [] });
    expect(downloadKey(entry("u"))).toBe("f.Dockerfile|download|u");
  });
});

describe("ratchetProblems", () => {
  const good = () => JSON.parse(JSON.stringify(RATCHET));
  it("repoets ratchet har gyldig, lukket form", () => {
    expect(ratchetProblems(RATCHET)).toEqual([]);
    expect(RATCHET.entries.length).toBeGreaterThan(0);
  });
  it.each([
    ["ukjent toppnøkkel", (d) => { d.extra = 1; }, "ukjent nøkkel"],
    ["feil schema", (d) => { d.schema = "x"; }, "schema"],
    ["manglende kommentar", (d) => { d.comment = "kort"; }, "comment"],
    ["ukjent kind", (d) => { d.entries[0].kind = "curl"; }, "kind"],
    ["status VERIFIED", (d) => { d.entries[0].status = "VERIFIED"; }, "PARTIAL"],
    ["for kort begrunnelse", (d) => { d.entries[0].reason = "kort"; }, "reason"],
    ["http-url", (d) => { d.entries[0].url = "http://h.example/a"; }, "https"],
    ["ukjent oppføringsnøkkel", (d) => { d.entries[0].sha256 = HASH; }, "ukjent nøkkel"],
    ["manglende felt", (d) => { delete d.entries[0].pinned_by; }, "pinned_by"]
  ])("avviser %s", (_name, mutate, fragment) => {
    const doc = good();
    mutate(doc);
    expect(ratchetProblems(doc).join("\n")).toContain(fragment);
  });
  it("avviser ikke-objekter og manglende liste", () => {
    expect(ratchetProblems(null)).toHaveLength(1);
    expect(ratchetProblems([])).toHaveLength(1);
    expect(ratchetProblems({ schema: "ci-unverified-downloads/v1", comment: "x".repeat(50) }).join()).toContain("entries");
  });
  it("kind-vokabularet er lukket", () => {
    expect([...DOWNLOAD_KINDS]).toEqual(["download", "git_clone"]);
  });
});

describe("repoets Dockerfiler mot ratchetten", () => {
  const files = dockerfiles();
  const found = files.flatMap((f) => unverifiedIn(f, readFileSync(join(ROOT, f), "utf8")));

  it("skanningen ser Dockerfilene i infra/ og ops/ (ingen tom flate)", () => {
    expect(files).toEqual(expect.arrayContaining(["infra/local/voice-gateway.Dockerfile", "ops/backup/age.Dockerfile", "infra/job-runner/Dockerfile.job"]));
  });
  it("hver uverifisert nedlasting står i ratchetten, og hver oppføring finnes fortsatt (ratchetten krymper bare)", () => {
    const r = reconcileRatchet(found, RATCHET.entries);
    expect(r.unlisted, "NY uverifisert nedlasting: verifiser med sha256sum -c (sjekksum fra oppstrøms) eller før den inn i config/ci/unverified-downloads.json med begrunnelse").toEqual([]);
    expect(r.stale, "foreldet ratchet-oppføring: fjern den fra config/ci/unverified-downloads.json").toEqual([]);
    expect(r.duplicate).toEqual([]);
  });
  it("voice-gateway-nedlastingene er nøyaktig de fem kjente (fire nedlastinger og én klone)", () => {
    expect(found.filter((d) => d.file === "infra/local/voice-gateway.Dockerfile").map((d) => `${d.kind}:${d.url.split("/").slice(2, 4).join("/")}`).sort()).toEqual([
      "download:github.com/rhasspy",
      "download:huggingface.co/ggerganov",
      "download:huggingface.co/rhasspy",
      "download:huggingface.co/rhasspy",
      "git_clone:github.com/ggml-org"
    ]);
    expect(RATCHET.entries).toHaveLength(5);
  });
  it("en NY uverifisert nedlasting i en Dockerfile blir fanget (plantet i et midlertidig tre)", () => {
    const root = mkdtempSync(join(tmpdir(), "downloads-"));
    try {
      mkdirSync(join(root, "ops/x"), { recursive: true });
      writeFileSync(join(root, "ops/x/new.Dockerfile"), "FROM alpine:3.20\nRUN wget -O /x https://h.example/planted.bin\n");
      const planted = unverifiedIn("ops/x/new.Dockerfile", readFileSync(join(root, "ops/x/new.Dockerfile"), "utf8"));
      expect(reconcileRatchet([...found, ...planted], RATCHET.entries).unlisted).toEqual(["ops/x/new.Dockerfile|download|https://h.example/planted.bin"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

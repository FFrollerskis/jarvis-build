import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { baseFiles, commitAll, gitRepo, write } from "../../evolution/test/supply-fixtures.mjs";
import { buildStatement, pae, sealStatement, verifyLedger } from "../provenance.ts";

/** WP-EV7: lokal, deterministisk proveniens (in-toto/SLSA-form i en DSSE-konvolutt) i en hash-kjedet ledger. Nøkler lages her, aldri i repoet. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = join(REPO, "ops/supply/provenance.ts");
const DIGEST = `sha256:${"a".repeat(64)}`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

let keys;
let dir;
beforeAll(() => {
  keys = mkdtempSync(join(tmpdir(), "prov-keys-"));
  for (const name of ["a", "b"]) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(join(keys, `${name}.key`), privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(join(keys, `${name}.pub`), publicKey.export({ type: "spki", format: "pem" }));
  }
  dir = gitRepo(baseFiles({ "infra/local/app.Dockerfile": `FROM node:22@${DIGEST}\n`, ".gitignore": "dist/\n" }));
});
afterAll(() => {
  rmSync(keys, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const run = (...args) => spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", CLI, ...args, "--cwd", dir], { encoding: "utf8" });
const ledgerPath = () => join(dir, "dist/supply/provenance.jsonl");
const lines = () => readFileSync(ledgerPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const rewrite = (entries) => writeFileSync(ledgerPath(), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
const statementOf = (entry) => JSON.parse(Buffer.from(entry.envelope.payload, "base64").toString("utf8"));
const headOf = (out) => /hode: ([0-9a-f]{64})/.exec(out)?.[1];
const reset = () => rmSync(join(dir, "dist"), { recursive: true, force: true });

describe("DSSE og ledger", () => {
  it("PAE følger DSSE-spesifikasjonens form", () => {
    expect(pae("http://example.com/HelloWorld", Buffer.from("hello world")).toString("utf8")).toBe("DSSEv1 29 http://example.com/HelloWorld 11 hello world");
  });

  it("record skriver en signert, hash-kjedet oppføring med SBOM, bilder, materialer og kildens commit; verify er grønn", () => {
    reset();
    const first = run("record", "--key", join(keys, "a.key"), "--image", `api=${DIGEST}`);
    expect(first.status, first.stderr).toBe(0);
    const second = run("record", "--key", join(keys, "a.key"));
    expect(second.status).toBe(0);
    const entries = lines();
    expect(entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(entries[0].prev).toBe("0".repeat(64));
    expect(entries[1].prev).toBe(entries[0].hash);
    expect(headOf(second.stdout)).toBe(entries[1].hash);
    const statement = statementOf(entries[0]);
    expect(statement).toMatchObject({ _type: "https://in-toto.io/Statement/v1", predicateType: "https://slsa.dev/provenance/v1" });
    const sbom = readFileSync(join(dir, "dist/supply/sbom.cdx.json"), "utf8");
    expect(statement.subject).toEqual(expect.arrayContaining([{ name: "sbom.cdx.json", digest: { sha256: sha256(sbom) } }, { name: "api", digest: { sha256: "a".repeat(64) } }]));
    const materials = statement.predicate.buildDefinition.resolvedDependencies;
    expect(materials.find((m) => m.uri === "file:pnpm-lock.yaml").digest.sha256).toBe(sha256(readFileSync(join(dir, "pnpm-lock.yaml"))));
    expect(materials.find((m) => m.uri === "urn:jarvis:source").digest.gitCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(statement.predicate.runDetails.builder.id).toBe("urn:jarvis:builder:local");
    for (const args of [[], ["--public-key", join(keys, "a.pub")], ["--public-key", join(keys, "a.pub"), "--current", "--expect-head", entries[1].hash]]) {
      const r = run("verify", ...args);
      expect(r.status, `${args.join(" ")}\n${r.stdout}`).toBe(0);
    }
  }, 60_000);

  it("tukling oppdages: innhold, rekkefølge, fjernet linje; avkortet hale bare mot et lagret hode", () => {
    reset();
    for (let i = 0; i < 3; i++) expect(run("record").status).toBe(0);
    const original = lines();
    const head = original[2].hash;

    const edited = structured(original);
    edited[1].envelope.payload = Buffer.from(JSON.stringify({ ...statementOf(original[1]), subject: [] })).toString("base64");
    rewrite(edited);
    expect(run("verify").stdout).toContain("chain_hash:2");

    rewrite([original[0], original[2]]);
    expect(run("verify").status).toBe(1);
    rewrite([original[1], original[0], original[2]]);
    expect(run("verify").status).toBe(1);

    rewrite(original.slice(0, 2));
    expect(run("verify").status).toBe(0);
    const truncated = run("verify", "--expect-head", head);
    expect(truncated.status).toBe(1);
    expect(truncated.stdout).toContain("head_mismatch");

    writeFileSync(ledgerPath(), "ikke json\n");
    expect(run("verify").status).toBe(1);
    writeFileSync(ledgerPath(), "");
    expect(run("verify").stdout).toContain("ledger_empty");
    rmSync(ledgerPath());
    expect(run("verify").status).toBe(2);
  }, 60_000);

  it("en omskrevet kjede (hashene regnet på nytt) stoppes av signaturen", () => {
    reset();
    expect(run("record", "--key", join(keys, "a.key")).status).toBe(0);
    const [entry] = lines();
    const statement = statementOf(entry);
    statement.subject[0].digest.sha256 = "b".repeat(64);
    const forged = { seq: 1, prev: entry.prev, envelope: { ...entry.envelope, payload: Buffer.from(JSON.stringify(statement)).toString("base64") } };
    rewrite([{ ...forged, hash: sha256(canonical(forged)) }]);
    expect(run("verify").status).toBe(0);
    const checked = run("verify", "--public-key", join(keys, "a.pub"));
    expect(checked.status).toBe(1);
    expect(checked.stdout).toContain("signature_invalid:1");
    expect(run("verify", "--public-key", join(keys, "b.pub")).status).toBe(1);
  }, 60_000);

  it("en fjernet midtoppføring med nytt løpenummer og ny hash avsløres av lenken bakover", () => {
    reset();
    for (let i = 0; i < 3; i++) expect(run("record").status).toBe(0);
    const [first, , third] = lines();
    const renumbered = { seq: 2, prev: third.prev, envelope: third.envelope };
    rewrite([first, { ...renumbered, hash: sha256(canonical(renumbered)) }]);
    const r = run("verify");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("chain_prev:2");
    expect(r.stdout).not.toContain("chain_seq");
    expect(r.stdout).not.toContain("chain_hash");
  }, 60_000);

  it("med offentlig nøkkel avsløres fjernet, omordnet og gjenbrukt oppføring selv når kjeden er regnet på nytt", () => {
    reset();
    for (let i = 0; i < 3; i++) expect(run("record", "--key", join(keys, "a.key")).status).toBe(0);
    const [first, second, third] = lines();
    const signed = () => run("verify", "--public-key", join(keys, "a.pub"));
    expect(signed().status).toBe(0);
    for (const [label, envelopes, line] of [
      ["fjernet midt i", [first, third], 2],
      ["omordnet", [third, first, second], 1],
      ["en gammel oppføring spilt av sist", [first, second, third, first], 4]
    ]) {
      rewrite(rechain(envelopes));
      expect(run("verify").stdout, label).toContain(`payload_position:${line}`);
      const r = signed();
      expect(r.status, label).toBe(1);
      expect(r.stdout, label).toContain(`payload_position:${line}`);
    }
    // en avkortet hale er en gyldig kjede med riktige plasser: bare et lagret hode avslører den
    rewrite([first, second]);
    expect(signed().status).toBe(0);
    expect(run("verify", "--public-key", join(keys, "a.pub"), "--expect-head", third.hash).status).toBe(1);
  }, 60_000);

  it("--current godtar verken en oppføring fra et skittent tre eller et tre som har ucommittede endringer nå", () => {
    reset();
    write(dir, { "ny-fil.txt": "x\n" });
    try {
      expect(run("record", "--allow-dirty").status).toBe(0);
    } finally {
      rmSync(join(dir, "ny-fil.txt"), { force: true });
    }
    const recorded = run("verify", "--current");
    expect(recorded.status).toBe(1);
    expect(recorded.stdout).toContain("current_mismatch:recorded_dirty");
    reset();
    expect(run("record").status).toBe(0);
    write(dir, { "ny-fil.txt": "x\n" });
    try {
      const r = run("verify", "--current");
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("current_mismatch:dirty");
      expect(r.stdout).not.toContain("recorded_dirty");
    } finally {
      rmSync(join(dir, "ny-fil.txt"), { force: true });
    }
  }, 60_000);

  it("en ødelagt ledger utvides aldri", () => {
    reset();
    expect(run("record").status).toBe(0);
    const [entry] = lines();
    rewrite([{ ...entry, hash: "0".repeat(64) }]);
    const before = readFileSync(ledgerPath(), "utf8");
    const r = run("record");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ødelagt");
    expect(readFileSync(ledgerPath(), "utf8")).toBe(before);
  }, 60_000);

  it("artefakter navngis relativt til repoet (utenfor: bare filnavnet) og en egen ledger-sti virker", () => {
    reset();
    const outside = join(keys, "image.tar");
    writeFileSync(outside, "bytes");
    const custom = join(keys, "egen", "ledger.jsonl");
    const r = run("record", "--ledger", custom, "--artifact", outside, "--artifact", "package.json");
    expect(r.status, r.stderr).toBe(0);
    const statement = statementOf(JSON.parse(readFileSync(custom, "utf8").trim()));
    expect(statement.subject.map((s) => s.name)).toEqual(["sbom.cdx.json", "image.tar", "package.json"]);
    expect(run("verify", "--ledger", custom).status).toBe(0);
  }, 60_000);

  it("med offentlig nøkkel godtas aldri en usignert eller strøket signatur; --allow-unsigned er uttrykkelig og krever nøkkel", () => {
    reset();
    expect(run("record", "--key", join(keys, "a.key")).status).toBe(0);
    const [entry] = lines();
    const stripped = { seq: 1, prev: entry.prev, envelope: { ...entry.envelope, signatures: [] } };
    rewrite([{ ...stripped, hash: sha256(canonical(stripped)) }]);
    const unsigned = run("verify", "--public-key", join(keys, "a.pub"));
    expect(unsigned.status).toBe(1);
    expect(unsigned.stdout).toContain("signature_missing:1");
    expect(run("verify", "--public-key", join(keys, "a.pub"), "--allow-unsigned").status).toBe(0);
    expect(run("verify", "--allow-unsigned").status).toBe(2);
  }, 60_000);

  it("--current finner at treet har endret seg etter oppføringen", () => {
    reset();
    expect(run("record").status).toBe(0);
    expect(run("verify", "--current").status).toBe(0);
    write(dir, { "infra/local/app.Dockerfile": `FROM node:22@sha256:${"c".repeat(64)}\n` });
    commitAll(dir, "endret bilde");
    const r = run("verify", "--current");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("current_mismatch:commit");
    expect(r.stdout).toContain("current_mismatch:file:infra/local/app.Dockerfile");
    expect(r.stdout).toContain("current_mismatch:sbom");
  }, 60_000);
});

describe("record nekter det som gir verdiløs proveniens eller lekker en nøkkel", () => {
  it("skittent tre nektes (med --allow-dirty merkes det), og nøkkel inne i en git-arbeidskopi nektes", () => {
    reset();
    write(dir, { "ny-fil.txt": "x\n" });
    try {
      const refused = run("record");
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain("ucommittede");
      const marked = run("record", "--allow-dirty");
      expect(marked.status).toBe(0);
      expect(statementOf(lines()[0]).predicate.buildDefinition.externalParameters.source.dirty).toBe(true);
    } finally {
      rmSync(join(dir, "ny-fil.txt"), { force: true });
    }
    reset();
    writeFileSync(join(dir, "ops-key.pem"), readFileSync(join(keys, "a.key")));
    try {
      const r = run("record", "--allow-dirty", "--key", join(dir, "ops-key.pem"));
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("git-arbeidskopi");
    } finally {
      rmSync(join(dir, "ops-key.pem"), { force: true });
    }
  }, 60_000);

  it.each([
    ["ugyldig bildedigest", ["record", "--image", "api=sha256:abc"]],
    ["ugyldig bildenavn", ["record", "--image", `a b=${DIGEST}`]],
    ["artefakt som ikke finnes", ["record", "--artifact", "finnes-ikke"]],
    ["ukjent argument", ["record", "--ukjent"]],
    ["ukjent kommando", ["slett"]]
  ])("%s: exit 2", (_label, args) => {
    reset();
    expect(run(...args).status).toBe(2);
  });
});

describe("verifyLedger (ren funksjon)", () => {
  it("en tom ledger er et funn, aldri grønt", () => {
    expect(verifyLedger("", {}).map((f) => f.code)).toEqual(["ledger_empty"]);
  });

  it("plassen i det signerte utsagnet må stemme med kjeden, både løpenummeret og forrige", () => {
    const tree = { commit: "c".repeat(40), dirty: false, sbom: "{}", materials: [] };
    const first = "0".repeat(64);
    for (const position of [{ seq: 7, prev: first }, { seq: 1, prev: "f".repeat(64) }, { seq: 1, prev: first }]) {
      const envelope = sealStatement(buildStatement({ tree, subjects: [], startedOn: "2026-01-01T00:00:00.000Z", position }), readFileSync(join(keys, "a.key"), "utf8"));
      const entry = { seq: 1, prev: first, envelope };
      const found = verifyLedger(`${JSON.stringify({ ...entry, hash: sha256(canonical(entry)) })}\n`, { publicKeyPem: readFileSync(join(keys, "a.pub"), "utf8") }).map((f) => f.code);
      expect(found, JSON.stringify(position)).toEqual(position.seq === 1 && position.prev === first ? [] : ["payload_position:1"]);
    }
  });

  it("en riktig kjedet oppføring som ikke er et proveniensutsagn er et funn", () => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
    const sealed = (envelope) => {
      const entry = { seq: 1, prev: "0".repeat(64), envelope };
      return `${JSON.stringify({ ...entry, hash: sha256(canonical(entry)) })}\n`;
    };
    for (const envelope of [
      { payloadType: "application/vnd.in-toto+json", payload: encode({ _type: "noe annet" }), signatures: [] },
      { payloadType: "text/plain", payload: encode({ _type: "https://in-toto.io/Statement/v1", predicateType: "https://slsa.dev/provenance/v1", subject: [], predicate: {} }), signatures: [] }
    ]) expect(verifyLedger(sealed(envelope), {}).map((f) => f.code), envelope.payloadType).toEqual(["payload_invalid:1"]);
  });
});

function structured(value) {
  return JSON.parse(JSON.stringify(value));
}
/** Nytt løpenummer, ny lenke bakover og ny hash for de samme (evt. signerte) konvoluttene: det en som kan skrive i ledgeren, kan gjøre. */
function rechain(entries) {
  let prev = "0".repeat(64);
  return entries.map((entry, index) => {
    const next = { seq: index + 1, prev, envelope: entry.envelope };
    prev = sha256(canonical(next));
    return { ...next, hash: prev };
  });
}
function canonical(value) {
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(value));
}

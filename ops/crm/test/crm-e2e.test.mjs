import * as realFs from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../crm-common.mjs";
import { CLI, OPS_CRM, REPO, getScanner, makeWorkspace, miniCrm, plantedSecrets, readAllText, runCli, snapshot, tableWith, writeTree } from "./helpers.mjs";

/**
 * WP-JX4a: BEVISET på at kjeden henger sammen. Verktøyene kjøres som egne prosesser, slik eieren kjører dem: syntetisk CRM-mappe -> inventar -> importgate -> tomt mapping -> utfylt mapping -> rapport.
 * Dette er også beviset for «FLYT OG KOBLING»: verktøyene kjøres for hånd, og ingenting i kjøretidskoden bruker dem.
 */
const spaces = [];
const ws = (label) => {
  const w = makeWorkspace(label);
  spaces.push(w);
  return w;
};
afterAll(() => {
  for (const w of spaces) w.cleanup();
});

/** Rent tre (PASS): miniCrm der også den andre modulen har en kjent lisens. */
const cleanFiles = () => {
  const f = miniCrm();
  f["reports/pyproject.toml"] = f["reports/pyproject.toml"].replace("Proprietary-Custom", "MIT");
  return f;
};

/** Som `snapshot`, men også tider og rettigheter: en kjøring som aldri skriver gir et identisk bilde (lesing endrer kun atime). */
function statSnapshot(root) {
  const rows = [];
  const walk = (dir, rel) => {
    for (const name of realFs.readdirSync(dir).sort()) {
      const p = join(dir, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = realFs.lstatSync(p);
      rows.push(`${r} mode=${st.mode.toString(8)} size=${st.size} mtime=${st.mtimeMs} ctime=${st.ctimeMs} ino=${st.ino} nlink=${st.nlink}`);
      if (st.isDirectory()) walk(p, r);
    }
  };
  const top = realFs.lstatSync(root);
  rows.push(`. mode=${top.mode.toString(8)} mtime=${top.mtimeMs} ctime=${top.ctimeMs} ino=${top.ino}`);
  walk(root, "");
  return rows.join("\n");
}

describe("kjeden med hemmeligheter plantet overalt (alle tre verktøyene som egne prosesser)", () => {
  // Hver verdi er bygget sammensatt ved kjøring. `parts` er delene som ALDRI skal stå i noen utdata (hele verdien og de ikke-trivielle bitene).
  const S = Array.from({ length: 9 }, (_, i) => plantedSecrets(300 + i));
  const parts = (s) => [s.token, s.token.slice(4), s.aws, s.aws.slice(4), s.named, s.named.split("=")[1], ...s.pem.split("\n").filter((l) => l.length > 30), s.pem];
  const ALL = S.flatMap(parts);
  const w = ws("e2e");
  const run = {};
  let srcBefore;
  let statBefore;

  beforeAll(() => {
    writeTree(w.src, {
      ...cleanFiles(),
      "config/settings.txt": `# generert\napi = ${S[0].token}\n`,
      [`docs/${S[1].aws}.md`]: "harmløs\n",
      [`${S[2].token}/notes.txt`]: "notat\n",
      "keys/server.txt": `${S[3].pem}\n`,
      ".env": `${S[4].named}\n`,
      "lic/package.json": JSON.stringify({ name: "lic", license: S[5].token }),
      "db/schema.sql": `CREATE TABLE ${S[6].token} (id int);\nCREATE TABLE customers (id int);\n`,
      "reports/NOTES.md": "ingenting her\n".repeat(400)
    });
    srcBefore = snapshot(w.src);
    statBefore = statSnapshot(w.src);
    run.inv1 = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv1")]);
    run.inv2 = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv2")]);
    const invFile = join(w.out("inv1"), "inventory.json");
    run.gate = runCli(CLI.gate, ["--inventory", invFile, "--out", w.out("gate")]);
    run.init = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("map"), "--init-mapping"]);
    const mapping = JSON.parse(realFs.readFileSync(join(w.out("map"), "mapping.json"), "utf8"));
    mapping.modules["."] = { decision: "extract", target_component: "ua.business", reason_code: "data_model_reusable", risk: "medium", note: "se kontrakten", owner_approval: "godkjent av eieren" };
    mapping.modules.reports = { decision: "reject", target_component: null, reason_code: "licence_unclear", risk: null, note: "", owner_approval: "godkjent av eieren" };
    run.filled = join(w.base, "mapping-filled.json");
    realFs.writeFileSync(run.filled, JSON.stringify(mapping, null, 2));
    run.report = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep"), "--mapping", run.filled]);
    // fiksrunde 1 (F6a): en hemmelighet i notatet eller godkjenningen gjør at mappingen ikke leses (før ble den redigert i rapporten)
    run.where = {};
    for (const [key, module, field, value] of [["leakyNote", ".", "note", `se ${S[7].token}`], ["leakyApproval", "reports", "owner_approval", S[8].named]]) {
      const leaky = JSON.parse(JSON.stringify(mapping));
      leaky.modules[module][field] = value;
      run.where[key] = `nr. ${Object.keys(leaky.modules).indexOf(module) + 1}.${field}`;
      const file = join(w.base, `mapping-${key}.json`);
      realFs.writeFileSync(file, JSON.stringify(leaky));
      run[key] = runCli(CLI.report, ["--inventory", invFile, "--out", w.out(key), "--mapping", file]);
    }
  }, 120_000);

  it("inventaret: exit 0, komplett, og to kjøringer gir byte-lik inventory.json", () => {
    expect(run.inv1.status).toBe(0);
    expect(run.inv2.status).toBe(0);
    expect(run.inv1.stdout).toContain("Avkortet: nei");
    const a = realFs.readFileSync(join(w.out("inv1"), "inventory.json"));
    const b = realFs.readFileSync(join(w.out("inv2"), "inventory.json"));
    expect(Buffer.compare(a, b)).toBe(0);
    expect(a.length).toBeGreaterThan(1000);
    expect(JSON.parse(a.toString("utf8")).tool).toBe("jarvis-crm-inventory");
    expect(realFs.statSync(join(w.out("inv1"), "inventory.json")).mode & 0o777).toBe(0o600);
    expect(realFs.statSync(w.out("inv1")).mode & 0o777).toBe(0o700);
    expect(realFs.readdirSync(w.out("inv1"))).toEqual(["inventory.json"]);
  });

  it("kilden er uendret etter alle kjøringene (innhold, struktur, tider og rettigheter), og ingenting er skrevet under den", () => {
    expect(snapshot(w.src)).toBe(srcBefore);
    expect(statSnapshot(w.src)).toBe(statBefore);
    for (const dir of ["inv1", "inv2", "gate", "map", "rep"]) expect(realFs.existsSync(join(w.src, dir))).toBe(false);
  });

  it("importgaten ser hemmelighetene: FAIL (exit 1) med secret_finding og ingen verdier", () => {
    expect(run.gate.status).toBe(1);
    expect(run.gate.stdout).toContain("Importgate-dom: FAIL");
    expect(run.gate.stdout).toContain("FAIL secret_finding");
    const gate = JSON.parse(realFs.readFileSync(join(w.out("gate"), "gate.json"), "utf8"));
    expect(gate).toMatchObject({ tool: "jarvis-crm-import-gate", verdict: "FAIL" });
    expect(gate.reasons.map((r) => r.code)).toContain("secret_finding");
    const inv = JSON.parse(realFs.readFileSync(join(w.out("inv1"), "inventory.json"), "utf8"));
    expect(gate.inventory_content_hash).toBe(inv.content_hash);
    expect(inv.secret_findings.length).toBeGreaterThanOrEqual(5);
    expect(inv.totals.findings).toBe(inv.secret_findings.length);
  });

  it("hver plantet hemmelighet står i INGEN utdatafil og ingen utskrift (stdout, stderr, inventar, gate, mapping, rapport)", () => {
    const texts = [];
    for (const r of [run.inv1, run.inv2, run.gate, run.init, run.report]) {
      expect(r.status === 0 || r.status === 1, r.stderr).toBe(true);
      expect(r.error).toBeUndefined();
      texts.push({ what: "stdout/stderr", text: `${r.stdout}\n${r.stderr}` });
    }
    for (const r of [run.leakyNote, run.leakyApproval]) texts.push({ what: "stdout/stderr (avvist mapping)", text: `${r.stdout}\n${r.stderr}` });
    for (const dir of ["inv1", "inv2", "gate", "map", "rep"]) texts.push(...readAllText(w.out(dir)).map((f) => ({ what: relative(w.base, f.path), text: f.text })));
    expect(texts.length).toBeGreaterThan(8);
    for (const { what, text } of texts) for (const secret of ALL) expect(text.includes(secret), `${what} viser en plantet hemmelighet`).toBe(false);
  });

  it("de plantede verdiene er likevel funnet (typer og stier), så at ingenting lekker er ikke bare et resultat av at skanningen ikke så dem", () => {
    const inv = JSON.parse(realFs.readFileSync(join(w.out("inv1"), "inventory.json"), "utf8"));
    const kinds = new Set(inv.secret_findings.map((f) => f.kind));
    expect(kinds.size).toBeGreaterThanOrEqual(3);
    const byPath = (p) => inv.secret_findings.filter((f) => f.path === p);
    expect(byPath("config/settings.txt")).toEqual([{ path: "config/settings.txt", line: 2, kind: expect.any(String) }]);
    expect(byPath("keys/server.txt").length).toBeGreaterThanOrEqual(1);
    expect(byPath(".env").length).toBeGreaterThanOrEqual(1);
    expect(inv.secret_findings.some((f) => f.line === 0 && f.path.startsWith("docs/"))).toBe(true);
    expect(inv.files.find((f) => f.path === "config/settings.txt").sha256).toBeNull();
    expect(inv.files.find((f) => f.path === "db/schema.sql").sha256).toBeNull();
    expect(inv.files.find((f) => f.path === "reports/NOTES.md").sha256).toMatch(/^[0-9a-f]{64}$/);
    const tables = inv.modules.flatMap((m) => m.table_candidates.map((t) => t.name));
    expect(tables).toContain("customers");
    expect(tables.some((n) => n.includes("REDACTED"))).toBe(true);
  });

  it("rapporten har avgjørelsene fra mappingen, redigerer stier og tabellnavn, og har tomme Business Graph-felt", () => {
    expect(run.init.status).toBe(0);
    expect(run.report.status).toBe(0);
    const text = realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8");
    expect(text).toContain("ua\\.business");
    expect(text).toContain("data\\_model\\_reusable");
    expect(text).toContain("licence\\_unclear");
    expect(text).toContain("REDACTED");
    expect(text).toContain("Dom: **FAIL**");
    expect(text).toContain("Avgjørelser (ikke undecided) uten eiergodkjenning: 0.");
    const candidates = tableWith(text, "Tabellkandidat");
    expect(candidates.header.at(-1)).toBe("Business Graph-felt");
    expect(candidates.rows.some((r) => r[0] === "customers")).toBe(true);
    expect(candidates.rows.some((r) => r[0].includes("REDACTED"))).toBe(true);
    for (const row of candidates.rows) expect(row.at(-1)).toBe("");
  });

  it("en mapping med en hemmelighet i notatet eller eiergodkjenningen leses ikke (fiksrunde 1, F6a): exit 2, ingen utdatamappe og ingen verdi i utskriften", () => {
    expect(run.where).toEqual({ leakyNote: "nr. 1.note", leakyApproval: expect.stringMatching(/^nr\. [2-9]\.owner_approval$/) });
    for (const key of ["leakyNote", "leakyApproval"]) {
      expect(run[key].status, run[key].stderr).toBe(2);
      expect(run[key].stderr).toMatch(new RegExp(`^mapping\\.modules ${run.where[key].replaceAll(".", "\\.")}: ligner en hemmelighet \\([a-z_, ]+\\); fjern den fra mapping\\.json\\n$`));
      expect(run[key].stdout).toBe("");
      expect(realFs.existsSync(w.out(key))).toBe(false);
      expect(realFs.existsSync(join(w.src, key))).toBe(false);
    }
    expect(run.report.status).toBe(0);
  });

  it("er verdt å gjenta: en ny rapport i en ny mappe er byte-lik, og i samme mappe overskrives aldri noe", () => {
    const invFile = join(w.out("inv1"), "inventory.json");
    const again = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep2"), "--mapping", run.filled]);
    expect(again.status).toBe(0);
    expect(realFs.readFileSync(join(w.out("rep2"), "report.md"), "utf8")).toBe(realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8"));
    const clash = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep"), "--mapping", run.filled]);
    expect(clash.status).toBe(2);
    expect(clash.stderr).toContain("overskriver aldri");
    const clashInv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv1")]);
    expect(clashInv.status).toBe(2);
    const clashGate = runCli(CLI.gate, ["--inventory", invFile, "--out", w.out("gate")]);
    expect(clashGate.status).toBe(2);
    expect(snapshot(w.src)).toBe(srcBefore);
  });

  it("alle tre verktøyene nekter utdata inne i kilden (via kildens id i inventaret), og skriver ingenting", () => {
    const invFile = join(w.out("inv1"), "inventory.json");
    const targets = [
      [CLI.inventory, ["--source", w.src, "--out", join(w.src, "ut")]],
      [CLI.gate, ["--inventory", invFile, "--out", join(w.src, "ut")]],
      [CLI.report, ["--inventory", invFile, "--out", join(w.src, "ut"), "--init-mapping"]],
      [CLI.report, ["--inventory", invFile, "--out", join(w.src, "reports", "ut")]]
    ];
    for (const [script, args] of targets) {
      const r = runCli(script, args);
      expect(r.status, `${script} ${args.join(" ")}`).toBe(2);
      expect(r.stderr).toContain("kildemappen");
    }
    expect(snapshot(w.src)).toBe(srcBefore);
    expect(statSnapshot(w.src)).toBe(statBefore);
  });
});

describe("en ren kilde gir PASS hele veien", () => {
  it("inventar (exit 0) -> gate PASS (exit 0) -> tomt mapping -> utfylt mapping -> rapport med Dom: PASS", () => {
    const w = ws("e2e-clean");
    writeTree(w.src, cleanFiles());
    const before = statSnapshot(w.src);
    const inv = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("inv")]);
    expect(inv.status, inv.stderr).toBe(0);
    const invFile = join(w.out("inv"), "inventory.json");
    const gate = runCli(CLI.gate, ["--inventory", invFile, "--out", w.out("gate")]);
    expect(gate.status, gate.stdout + gate.stderr).toBe(0);
    expect(gate.stdout).toContain("Importgate-dom: PASS");
    expect(JSON.parse(realFs.readFileSync(join(w.out("gate"), "gate.json"), "utf8"))).toMatchObject({ verdict: "PASS", reasons: [] });
    const init = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("map"), "--init-mapping"]);
    expect(init.status, init.stderr).toBe(0);
    const mapping = JSON.parse(realFs.readFileSync(join(w.out("map"), "mapping.json"), "utf8"));
    expect(Object.keys(mapping.modules)).toEqual([".", "reports"]);
    mapping.modules["."] = { decision: "rewrite", target_component: "jx.crm-calls", reason_code: "framework_mismatch", risk: "high", note: "skrives på nytt", owner_approval: "godkjent av eieren" };
    const filled = join(w.base, "filled.json");
    realFs.writeFileSync(filled, JSON.stringify(mapping));
    const report = runCli(CLI.report, ["--inventory", invFile, "--out", w.out("rep"), "--mapping", filled]);
    expect(report.status, report.stderr).toBe(0);
    const text = realFs.readFileSync(join(w.out("rep"), "report.md"), "utf8");
    expect(text).toContain("Dom: **PASS**");
    expect(text).toContain("jx\\.crm\\-calls");
    expect(text).toContain("skrives på nytt");
    expect(text).toContain("reuse 0, extract 0, rewrite 1, reject 0, undecided 1");
    expect(statSnapshot(w.src)).toBe(before);
  });

  it("samme tre bygget i to ulike rekkefølger gir byte-lik inventory.json (sortert vandring, ingen avhengighet av opprettelsesrekkefølge)", () => {
    const w = ws("e2e-order");
    const entries = Object.entries(cleanFiles());
    writeTree(w.src, Object.fromEntries(entries));
    const a = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("a")]);
    realFs.rmSync(w.src, { recursive: true, force: true });
    realFs.mkdirSync(w.src);
    writeTree(w.src, Object.fromEntries([...entries].reverse()));
    const b = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("b")]);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(Buffer.compare(realFs.readFileSync(join(w.out("a"), "inventory.json")), realFs.readFileSync(join(w.out("b"), "inventory.json")))).toBe(0);
  });
});

describe("et ugyldig inventar gir aldri en skriving i kilden (fiksrunde 1, F1: reviewerens repro som egne prosesser)", () => {
  it("gate og rapport med et skadet inventar og --out = kilden: exit 2, kilden uendret; med --source nektes også et gyldig inventar fra en annen mappe", () => {
    const w = ws("e2e-f1");
    writeTree(w.src, cleanFiles());
    const other = ws("e2e-f1-other");
    writeTree(other.src, cleanFiles());
    const before = statSnapshot(w.src);
    const bad = join(w.base, "skadd-inventar.json");
    realFs.writeFileSync(bad, "{}\n");
    const gate = runCli(CLI.gate, ["--inventory", bad, "--out", w.src]);
    expect(gate.status, gate.stdout + gate.stderr).toBe(2);
    expect(gate.stderr).toContain("--out kan ikke kontrolleres mot kilden");
    expect(gate.stdout).toBe("");
    for (const extra of [[], ["--init-mapping"]]) {
      const rep = runCli(CLI.report, ["--inventory", bad, "--out", w.src, ...extra]);
      expect(rep.status, rep.stderr).toBe(2);
    }
    const foreign = runCli(CLI.inventory, ["--source", other.src, "--out", other.out("inv")]);
    expect(foreign.status, foreign.stderr).toBe(0);
    const foreignInv = join(other.out("inv"), "inventory.json");
    for (const [script, extra] of [[CLI.gate, []], [CLI.report, []], [CLI.report, ["--init-mapping"]]]) {
      const r = runCli(script, ["--inventory", foreignInv, "--source", w.src, "--out", join(w.src, "ut"), ...extra]);
      expect(r.status, `${script} ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("kildemappen");
    }
    expect(statSnapshot(w.src)).toBe(before);
    expect(realFs.existsSync(join(w.src, "gate.json"))).toBe(false);
  });
});

describe("lukket feil: uten den delte skanneren kjører ingen av verktøyene", () => {
  it("node uten typestripping kan ikke laste skanneren: alle tre gir exit 2 med en klar melding, og ingenting skrives", () => {
    const w = ws("e2e-noscanner");
    writeTree(w.src, cleanFiles());
    const ok = runCli(CLI.inventory, ["--source", w.src, "--out", w.out("ok")]);
    expect(ok.status).toBe(0);
    const invFile = join(w.out("ok"), "inventory.json");
    const nodeArgs = ["--no-experimental-strip-types"];
    const runs = [
      [CLI.inventory, ["--source", w.src, "--out", w.out("x1")]],
      [CLI.gate, ["--inventory", invFile, "--out", w.out("x2")]],
      [CLI.gate, ["--inventory", invFile]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("x3")]],
      [CLI.report, ["--inventory", invFile, "--out", w.out("x4"), "--init-mapping"]]
    ];
    for (const [script, args] of runs) {
      const r = runCli(script, args, { nodeArgs });
      expect(r.status, `${script} ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain("skanner");
      expect(r.stdout).toBe("");
    }
    for (const d of ["x1", "x2", "x3", "x4"]) expect(realFs.existsSync(w.out(d))).toBe(false);
  });

  it("de tre verktøyene bruker den FELLES skanneren og har ingen egen: ingen skannermønstre i kildene, og lastingen peker på modules/core", () => {
    const common = realFs.readFileSync(join(OPS_CRM, "crm-common.mjs"), "utf8");
    expect(common).toContain("modules/core/src/services/secret-scan.ts");
    for (const name of ["crm-common.mjs", "crm-inventory.mjs", "crm-import-gate.mjs", "crm-report.mjs"]) {
      const src = realFs.readFileSync(join(OPS_CRM, name), "utf8");
      expect(src, name).not.toMatch(/PRIVATE KEY/i);
      expect(src, name).not.toMatch(/AKIA|ghp_|xox[abp]-|sk-[A-Za-z0-9]{8}/);
    }
  });
});

describe("typefilene stemmer med koden", () => {
  it.each(["crm-common", "crm-inventory", "crm-import-gate", "crm-report"])("%s.d.mts deklarerer nøyaktig verdiene modulen eksporterer", async (name) => {
    const dts = realFs.readFileSync(join(OPS_CRM, `${name}.d.mts`), "utf8");
    const declared = [...dts.matchAll(/^export declare (?:const|function|class|let|var) ([A-Za-z0-9_]+)/gm)].map((m) => m[1]).sort();
    const runtime = Object.keys(await import(pathToFileURL(join(OPS_CRM, `${name}.mjs`)).href)).sort();
    expect(declared).toEqual(runtime);
    expect(declared.length).toBeGreaterThan(3);
  });
});

describe("ingen kobling til kjøretidskoden (verktøy, ikke tjeneste)", () => {
  /** Alle kildefiler under modules/<m>/src, packages/<p>/src og apps/<a>/src. */
  function sourceFiles() {
    const out = [];
    const walk = (dir) => {
      for (const e of realFs.readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && e.name !== "dist") walk(p);
        } else if (/\.(?:ts|tsx|mts|js|mjs|cjs)$/.test(e.name)) out.push(p);
      }
    };
    for (const group of ["modules", "packages", "apps"]) {
      const root = join(REPO, group);
      for (const sub of realFs.readdirSync(root)) {
        const src = join(root, sub, "src");
        if (realFs.existsSync(src)) walk(src);
      }
    }
    return out;
  }

  it("ingen fil i modules/*/src, packages/*/src eller apps/*/src nevner ops/crm eller importerer verktøyene", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(500);
    const hits = files.filter((p) => /ops\/crm|crm-inventory|crm-import-gate|crm-report|crm-common/.test(realFs.readFileSync(p, "utf8"))).map((p) => relative(REPO, p));
    expect(hits).toEqual([]);
  });

  it("verktøyene selv importerer kun node-innebygde moduler, hverandre og den delte skanneren (ingen tredjepartspakker og ingen leverandør-SDK)", () => {
    for (const name of ["crm-common.mjs", "crm-inventory.mjs", "crm-import-gate.mjs", "crm-report.mjs"]) {
      const src = realFs.readFileSync(join(OPS_CRM, name), "utf8");
      const specs = [...src.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s+"([^"]+)"/g)].map((m) => m[1]);
      expect(specs.length, name).toBeGreaterThan(0);
      for (const spec of specs) expect(spec.startsWith("node:") || spec.startsWith("./crm-"), `${name}: ${spec}`).toBe(true);
      expect(src, name).not.toMatch(/\bfetch\(|node:http|node:https|node:net|node:child_process|node:worker_threads|node:dgram|node:dns/);
    }
  });

  it("verktøyene leser aldri miljøvariabler og skriver kun via de to skrivefunksjonene (ingen annen filskriving)", () => {
    for (const name of ["crm-common.mjs", "crm-inventory.mjs", "crm-import-gate.mjs", "crm-report.mjs"]) {
      const src = realFs.readFileSync(join(OPS_CRM, name), "utf8");
      expect(src, name).not.toMatch(/process\.env/);
      expect(src, name).not.toMatch(/appendFile|createWriteStream|rmSync|unlinkSync\(\s*[a-z]+\.[a-z]|renameSync|copyFileSync|chmodSync|symlinkSync|rmdirSync|cpSync/);
    }
    const writers = ["crm-inventory.mjs", "crm-import-gate.mjs", "crm-report.mjs"].filter((n) => /writeNewFile\(/.test(realFs.readFileSync(join(OPS_CRM, n), "utf8")));
    expect(writers).toEqual(["crm-inventory.mjs", "crm-import-gate.mjs", "crm-report.mjs"]);
  });

  it("testen finner den delte skanneren på samme sted som verktøyene", async () => {
    const scanner = await getScanner();
    expect(scanner.scanForSecrets(`${plantedSecrets(7).token}`).findings.length).toBe(1);
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });
});

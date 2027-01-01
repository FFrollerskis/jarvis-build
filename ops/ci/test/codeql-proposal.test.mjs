import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseWorkflow } from "../lib/workflow.mjs";
import { sub } from "./helpers.mjs";

/**
 * WP-EV7: CodeQL-forslaget (`ops/ci/codeql.yml.proposed`) er en egen arbeidsflyt som eieren selv tar i bruk. Testen fester sikkerhetsegenskapene til forslaget, så det ikke kan bli løsere uten at noen ser det:
 * pinnede handlinger, minste tillatelser, ingen kommandoer, ingen secrets eller hendelsesnyttelast. Den kjører ikke CodeQL (NOT VERIFIED; krever GitHub Actions).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const TEXT = read("ops/ci/codeql.yml.proposed");
const pins = JSON.parse(read("config/ci/pins.json"));

const ACTIONS = ["actions/checkout", "github/codeql-action/init", "github/codeql-action/analyze"];

/** Brudd (tom liste = OK). */
function problems(text) {
  const out = [];
  const doc = parseWorkflow(text);
  const top = (key) => doc.top.find((t) => t.key === key);
  if (top("permissions")?.body.join("\n") !== "  contents: read") out.push("top_permissions");
  const on = top("on")?.body.join("\n") ?? "";
  if (/pull_request_target|workflow_run|issue_comment/.test(on)) out.push("trigger");
  if (doc.jobs.length !== 1) return [...out, "jobs"];
  const [job] = doc.jobs;
  if (job.permissionsInline !== "" || job.permissions?.join("\n") !== "      contents: read\n      security-events: write") out.push("job_permissions");
  if (!/^[1-9]\d*$/.test(job.timeoutRaw ?? "")) out.push("timeout");
  if (job.steps.some((s) => s.run !== null)) out.push("run_step");
  const uses = job.steps.map((s) => s.uses);
  if (uses.map((u) => u?.action).join() !== ACTIONS.join()) out.push("actions");
  if (uses.some((u) => u === null || !/^[0-9a-f]{40}$/.test(u.ref ?? "") || !/^v\d+\.\d+\.\d+$/.test(u.comment ?? ""))) out.push("not_pinned");
  if (uses[0]?.ref !== pins.actions["actions/checkout"].sha) out.push("checkout_pin");
  if (uses[1]?.ref !== uses[2]?.ref) out.push("codeql_pins_differ");
  if (job.steps[0]?.with?.["persist-credentials"] !== "false") out.push("persist_credentials");
  if (job.steps[1]?.with?.["build-mode"] !== "none") out.push("build_mode");
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("#")) continue;
    if (/\bsecrets\b|github\.event\./.test(line)) out.push("forbidden_context");
    for (const expression of line.match(/\$\{\{[^}]*\}\}/g) ?? []) if (expression !== "${{ matrix.language }}") out.push("expression");
  }
  if (!/language: \[javascript-typescript, actions\]/.test(text)) out.push("languages");
  return out;
}

describe("CodeQL-forslaget", () => {
  it("forslaget har ingen brudd", () => {
    expect(problems(TEXT)).toEqual([]);
  });

  it("forslaget er ikke tatt i bruk (ingen arbeidsflyt under .github/ utover ci.yml; .github-vakten står uendret)", () => {
    expect(TEXT).not.toBe("");
    expect(() => read(".github/workflows/codeql.yml")).toThrow();
  });

  it.each([
    ["utvidede tillatelser på toppnivå", (t) => sub(t, "permissions:\n  contents: read\n", "permissions:\n  contents: write\n"), "top_permissions"],
    ["ekstra tillatelse i jobben", (t) => sub(t, "      security-events: write\n", "      security-events: write\n      id-token: write\n"), "job_permissions"],
    ["pull_request_target", (t) => sub(t, "  pull_request:\n", "  pull_request_target:\n"), "trigger"],
    ["flytende handlingsreferanse", (t) => sub(t, "init@536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7", "init@v4"), "not_pinned"],
    ["ny handling", (t) => sub(t, "github/codeql-action/analyze@", "github/codeql-action/upload-sarif@"), "actions"],
    ["et run-steg", (t) => `${t}\n      - run: echo hei\n`, "run_step"],
    ["secrets", (t) => sub(t, "          build-mode: none\n", "          build-mode: none\n          token: ${{ secrets.TOKEN }}\n"), "forbidden_context"],
    ["uttrykk med hendelsesdata", (t) => sub(t, "category: /language:${{ matrix.language }}", "category: ${{ github.head_ref }}"), "expression"],
    ["utsjekking som beholder legitimasjon", (t) => sub(t, "          persist-credentials: false\n", "          persist-credentials: true\n"), "persist_credentials"],
    ["avviker fra pins.json for checkout", (t) => sub(t, "checkout@11d5960a326750d5838078e36cf38b85af677262", "checkout@0000000000000000000000000000000000000000"), "checkout_pin"]
  ])("%s gir brudd %#", (_name, mutate, code) => {
    expect(problems(mutate(TEXT))).toContain(code);
  });
});

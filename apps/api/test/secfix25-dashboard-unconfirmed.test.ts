import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX25: dashbordets skriveskjemaer viser 409 `outcome_unconfirmed` som «Utfall ukjent», aldri som «Feil». Hjelperne og skrivefunksjonene kjøres ordrett i en liten sandkasse med forfalsket `fetch`.
 */
const html = readFileSync(fileURLToPath(new URL("../../web/dashboard.html", import.meta.url)), "utf8");
const between = (from: string, to: string): string => {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`fant ikke ${from}`);
  return html.slice(start, end);
};
/** En toppnivåfunksjon i skriptet: fra hodet til den første `}` med samme innrykk. */
const fn = (head: string): string => `${between(head, "\n  }\n")}\n  }\n`;

const WRITERS: Array<{ name: string; args: string }> = [
  { name: "mutateOwnerControls", args: '"set_connector_credential", {}' },
  { name: "mutateGovernance", args: '"create_decision", {}' },
  { name: "mutateExecutive", args: '"pause_domain", {}' },
  { name: "memoryProposals", args: '"approve_proposal", {}' },
  { name: "postRunRate", args: '"/runrate/maintenance", "record_connector_maintenance", {}' }
];

function sandbox(status: number, body: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const context: Record<string, unknown> = {
    JSON, Error, ensureGrant: async () => ({ grant_token: "g" }), fetch: async () => ({ status, ok: status >= 200 && status < 300, json: async () => body }), ...extra
  };
  createContext(context);
  runInContext([fn("function writeError("), fn("function failureText("), ...WRITERS.map((w) => fn(`async function ${w.name}(`))].join("\n"), context);
  return context;
}
const shown = async (context: Record<string, unknown>, writer: { name: string; args: string }, prefix?: string): Promise<string> =>
  runInContext(`${writer.name}(${writer.args}).then(() => "ok", (err) => failureText(err${prefix === undefined ? "" : `, ${JSON.stringify(prefix)}`}))`, context) as Promise<string>;

describe.each(WRITERS)("$name", (writer) => {
  it("409 outcome_unconfirmed: «Utfall ukjent», aldri «Feil» (uansett forstavelse)", async () => {
    const context = sandbox(409, { error: "outcome_unconfirmed", reason: "execution_in_flight_or_outcome_unknown" });
    for (const prefix of [undefined, "Feil ved lagring: ", ""]) {
      const text = await shown(context, writer, prefix);
      expect(text).toMatch(/^Utfall ukjent: .*execution_in_flight_or_outcome_unknown/);
      expect(text).not.toContain("Feil");
    }
  });

  it("andre avslag er uendret", async () => {
    expect(await shown(sandbox(403, { error: "tool_denied", reason: "kill_switch_active" }), writer)).toMatch(/^Feil: .*: kill_switch_active$/);
    expect(await shown(sandbox(409, { error: "idempotency_conflict", reason: "r" }), writer, "Feil ved lagring: ")).toMatch(/^Feil ved lagring: /);
    expect(await shown(sandbox(403, { error: "tool_denied", reason: "r" }), writer, "")).toBe(`${writer.name === "postRunRate" ? "record_connector_maintenance" : writer.args.split('"')[1]}: r`);
  });
});

describe("skjemaene", () => {
  it("eksekutivknappene viser «Utfall ukjent» på resultatfeltet", async () => {
    const resultEl = { textContent: "" };
    const context = sandbox(409, { error: "outcome_unconfirmed", reason: "tool_failed:outcome_unknown:nested_call" }, { openConfirmModal: async () => true, loadAll: async () => undefined, mutationResultText: () => "ok", resultEl });
    runInContext(fn("async function runExecutiveMutation("), context);
    await runInContext('runExecutiveMutation("pause_domain", {}, resultEl, null)', context);
    expect(resultEl.textContent).toMatch(/^Utfall ukjent: /);
  });

  it("hvert skrivekall viser feilen gjennom `failureText` (lesingene og bekreftelseslisten er de eneste andre)", () => {
    const calls = [...html.matchAll(/(?<!function )\b(mutateOwnerControls|mutateGovernance|mutateExecutive|memoryProposals|postRunRate)\((?!"list_proposals"|"\/runrate\/query"|"\/value\/query"|\))/g)];
    expect(calls.length).toBeGreaterThanOrEqual(15);
    for (const call of calls) {
      const after = html.slice(call.index, call.index + 1_500);
      const handler = after.slice(after.search(/catch\s*\(\s*\(?err\b/));
      expect(handler.slice(0, 300), `${call[1]} ved tegn ${call.index}`).toContain("failureText(err");
    }
  });
});

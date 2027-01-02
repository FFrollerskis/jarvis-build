import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { MemoryExport } from "@jarvis/memory";
import { MEMORY_DATA_BODY_KEYS, handleMemoryDataRoute, type MemoryDataRouteHelpers } from "../src/memory-data-routes.ts";
import { MEMORY_DATA_PATH, MEMORY_EXPORT_MARKDOWN_FLAG, type MemoryDataResult, type MemoryDataService, type MemoryExportRenderer } from "../src/memory-data.ts";
import { stepUpDenial } from "../src/step-up.ts";

/**
 * WP-WIRE1a: `format` på `POST /owner/memory-data` uten database og uten HTTP (falske hjelpere, falsk tjeneste, falsk visning). Beviser rekkefølgen (ingen visning eller eksport før eier-port og step-up), at feltet kun finnes når
 * visningsfunksjonen er gitt (`main.ts` gir den kun med flagget), og at JSON-veien er uendret. Hele sammensetningen (ekte main.ts, ekte grants, ekte Postgres) er `wpwire1a-memory-export-flight.test.ts`.
 */
const OWNER: IdentityContext = { person_id: "person-w-owner", tenant_id: "tenant-w-a", memory_space_id: "personal", session_id: "s-w", device_id: "d-w", channel: "web", auth_strength: "signed" };
const EXPORT = {
  contract_version: 1, kind: "jarvis.memory_export", generated_at: "2027-01-01T00:00:00.000Z", sections: { memory_items: { count: 0, truncated: false, rows: [] } },
  totals: { rows: 0, sections: 1, truncated_sections: [], redacted_values: 0, field_truncations: 0 }
} as unknown as MemoryExport;

interface Harness {
  helpers: MemoryDataRouteHelpers;
  service: Pick<MemoryDataService, "export" | "plan" | "erase">;
  calls: string[];
  responses: Array<{ status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined }>;
  authedKeys: Array<readonly string[]>;
  exportOptions: unknown[];
  rendered: MemoryExport[];
  renderer: MemoryExportRenderer;
}

function harness(opts: { body: Record<string, unknown>; owner?: boolean; identity?: IdentityContext; result?: MemoryDataResult<MemoryExport> } ): Harness {
  const h: Harness = { helpers: undefined as never, service: undefined as never, calls: [], responses: [], authedKeys: [], exportOptions: [], rendered: [], renderer: undefined as never };
  h.renderer = (data) => { h.calls.push("render"); h.rendered.push(data); return [{ name: "oversikt.md", content: "# Minne-eksport\n" }]; };
  h.service = {
    export: async (_identity, _scope, options) => { h.calls.push("service.export"); h.exportOptions.push(options); return opts.result ?? { ok: true, data: EXPORT }; },
    plan: async () => { h.calls.push("service.plan"); return { ok: true, data: {} as never }; },
    erase: async () => { h.calls.push("service.erase"); return { ok: true, data: {} as never }; }
  };
  h.helpers = {
    authed: async (keys) => { h.calls.push("authed"); h.authedKeys.push(keys); return { identity: opts.identity ?? OWNER, body: opts.body }; },
    requireOwner: async () => {
      h.calls.push("requireOwner");
      if (opts.owner === false) { h.responses.push({ status: 403, body: { error: "owner_required" }, headers: undefined }); return false; }
      return true;
    },
    stepUp: (identity, action) => { h.calls.push("stepUp"); return stepUpDenial(identity, action); },
    json: (status, body, headers) => { h.responses.push({ status, body: body as Record<string, unknown>, headers }); },
    requestId: () => "req-w-1"
  };
  return h;
}

const run = (h: Harness, markdown: boolean): Promise<boolean> =>
  handleMemoryDataRoute({ method: "POST" } as IncomingMessage, MEMORY_DATA_PATH, { service: h.service, ...(markdown ? { renderMarkdown: h.renderer } : {}) }, h.helpers);
const last = (h: Harness): { status: number; body: Record<string, unknown>; headers: Record<string, string> | undefined } => h.responses.at(-1) as never;
const export_ = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ action: "export", scope: "tenant", ...extra });

it("flagget har navnet miljøet bruker", () => {
  expect(MEMORY_EXPORT_MARKDOWN_FLAG).toBe("JARVIS_MEMORY_EXPORT_MARKDOWN");
});

describe("flagget AV (ingen visningsfunksjon): ingenting er annerledes", () => {
  it("de tillatte feltene er nøyaktig de gamle (samme liste), så serveren avviser `format` som ukjent felt", async () => {
    const h = harness({ body: export_() });
    await run(h, false);
    expect(h.authedKeys).toEqual([MEMORY_DATA_BODY_KEYS]);
    expect(h.authedKeys[0]).toBe(MEMORY_DATA_BODY_KEYS);
    expect(h.authedKeys[0]).not.toContain("format");
    expect(last(h)).toMatchObject({ status: 200, body: { ok: true } });
    expect((last(h).body as { data: unknown }).data).toBe(EXPORT);
  });

  it("selv om et `format`-felt nådde håndtereren, brukes det ikke: eksporten er JSON og visningen kalles aldri", async () => {
    const h = harness({ body: export_({ format: "markdown" }) });
    await run(h, false);
    expect((last(h).body as { data: unknown }).data).toBe(EXPORT);
    expect(h.rendered).toEqual([]);
    // Uten valget går heller ingen form til tjenesten (og dermed ikke til revisjonen).
    expect(Object.keys(h.exportOptions[0] as object)).toEqual(["includeHealth"]);
  });
});

describe("flagget PÅ", () => {
  it("`format` er et tillatt felt i tillegg til de gamle", async () => {
    const h = harness({ body: export_() });
    await run(h, true);
    expect(h.authedKeys).toEqual([[...MEMORY_DATA_BODY_KEYS, "format"]]);
  });

  it("`markdown` gir filene og tellerne av den SAMME eksporten, med no-store", async () => {
    const h = harness({ body: export_({ format: "markdown", include_health: true }) });
    await run(h, true);
    expect(h.calls).toEqual(["authed", "requireOwner", "stepUp", "service.export", "render"]);
    expect(h.rendered).toEqual([EXPORT]);
    expect(h.rendered[0]).toBe(EXPORT);
    expect(h.exportOptions).toEqual([{ includeHealth: true, format: "markdown" }]);
    expect(last(h).status).toBe(200);
    expect(last(h).headers).toEqual({ "cache-control": "no-store" });
    expect(last(h).body).toEqual({ ok: true, data: { format: "markdown", contract_version: 1, generated_at: EXPORT.generated_at, totals: EXPORT.totals, files: [{ name: "oversikt.md", content: "# Minne-eksport\n" }] } });
  });

  it("`json` og uten `format` er den uendrede JSON-eksporten; visningen kalles aldri", async () => {
    for (const body of [export_(), export_({ format: "json" })]) {
      const h = harness({ body });
      await run(h, true);
      expect((last(h).body as { data: unknown }).data).toBe(EXPORT);
      expect(h.rendered).toEqual([]);
      expect(h.exportOptions).toEqual([{ includeHealth: false, format: "json" }]);
    }
  });

  it("en ugyldig verdi avvises før eksporten leses", async () => {
    for (const format of ["xml", "Markdown", "", 1, null, true, ["markdown"]]) {
      const h = harness({ body: export_({ format }) });
      await run(h, true);
      expect(last(h), JSON.stringify(format)).toMatchObject({ status: 400, body: { error: "malformed_request", reason: "format" } });
      expect(h.calls, JSON.stringify(format)).not.toContain("service.export");
      expect(h.rendered).toEqual([]);
    }
  });

  it("`format` hører kun til `export`", async () => {
    for (const body of [{ action: "erasure_plan", scope: "tenant", format: "markdown" }, { action: "erase", scope: "tenant", idempotency_key: "wire1a-key-0001", format: "json" }]) {
      const h = harness({ body });
      await run(h, true);
      expect(last(h), body.action).toMatchObject({ status: 400, body: { reason: "field_not_allowed_for_action" } });
      expect(h.calls.filter((c) => c.startsWith("service."))).toEqual([]);
    }
  });

  it("ingen eksport og ingen visning før eier-port og step-up har sagt ja", async () => {
    const notOwner = harness({ body: export_({ format: "markdown" }), owner: false });
    await run(notOwner, true);
    expect(notOwner.calls).toEqual(["authed", "requireOwner"]);
    expect(last(notOwner).status).toBe(403);
    const voice = harness({ body: export_({ format: "markdown" }), identity: { ...OWNER, channel: "voice" } });
    await run(voice, true);
    expect(voice.calls).toEqual(["authed", "requireOwner", "stepUp"]);
    expect(last(voice)).toMatchObject({ status: 403, body: { error: "step_up_required" } });
    const unsigned = harness({ body: export_({ format: "markdown" }), identity: { ...OWNER, auth_strength: "basic" as IdentityContext["auth_strength"] } });
    await run(unsigned, true);
    expect(last(unsigned).status).toBe(403);
    expect([...notOwner.rendered, ...voice.rendered, ...unsigned.rendered]).toEqual([]);
  });

  it("en feil fra tjenesten går uendret tilbake, og visningen kalles ikke", async () => {
    for (const result of [{ ok: false, status: 429, error: "export_in_progress" }, { ok: false, status: 503, error: "audit_unavailable" }, { ok: false, status: 400, error: "malformed_request", reason: "include_health_required" }] as const) {
      const h = harness({ body: export_({ format: "markdown" }), result });
      await run(h, true);
      expect(last(h), result.error).toMatchObject({ status: result.status, body: { error: result.error } });
      expect(h.rendered).toEqual([]);
    }
  });
});

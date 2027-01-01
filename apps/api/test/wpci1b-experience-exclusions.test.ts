import { listExperiences, runExperienceProjection } from "@jarvis/learning";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshTenant, insertTask, insertToolExecution, startCiDb, type CiDb } from "../../../modules/learning/test/support/ci-db.ts";
import { createExperiencePorts, experienceRetentionWindows } from "../src/experience-ledger-wiring.ts";
import { buildExperienceSurface } from "../src/owner-ui/surfaces/experience.ts";

/**
 * WP-CI1b: det eierskjermen lover om hva registeret utelater, mot den ekte prosjektoren og de ekte portene fra apps/api (klassifiseringen av jobber og verktøy). Teksten og atferden endres sammen.
 */
const SCREEN_TEXT =
  "Gjenkjente helseopplysninger, økonomiverktøy (også jobber som har fått tilgang til dem), strengt fortrolig innhold og gjesterom utelates. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst.";

let db: CiDb;
beforeAll(async () => {
  db = await startCiDb("ci1bexcl");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("utelatelsene slik skjermteksten sier", () => {
  it("flatens tekst om registeret er nøyaktig denne", () => {
    expect(buildExperienceSurface().sections.find((section) => section.id === "experiences")?.description_no).toBe(SCREEN_TEXT);
  });

  it("jobber som bare nevner penger fanges uten tekst; helse, økonomiverktøy, strengt fortrolig innhold og gjesterom fanges ikke", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const job = (goal: string, over: Record<string, unknown> = {}): Promise<string> =>
      insertTask(db.admin, { tenant, person, contract: { goal, allowed_memory_spaces: ["business"], allowed_tools: ["email"], input: { data: { prompt: goal } }, ...over } });
    const captured = {
      budsjett: await job("Lag budsjett for neste år"),
      // Samme allowlist som delegerte chat-jobber: en executive-handling uten økonomi utelates ikke.
      faktura: await job("Sjekk fakturaene fra forrige måned", { allowed_memory_spaces: ["personal"], allowed_tools: ["email", "executive.get_capability_status"] })
    };
    const excluded = {
      helse: await job("Bestill time hos fastlegen"),
      fortrolig: await job("Vis saldo på kontoene"),
      gjesterom: await job("Lag en liste", { allowed_memory_spaces: ["guest"] }),
      helserom: await job("Lag en liste", { allowed_memory_spaces: ["health"] }),
      okonomiverktoy: await job("Lag budsjett for neste år", { allowed_tools: ["email", "finance_stripe"] }),
      okonomisenter: await job("Lag budsjett for neste år", { allowed_tools: ["executive.get_finance_center"] }),
      // Hele verktøyet `executive` gir også økonomisenteret.
      heleExecutive: await job("Lag budsjett for neste år", { allowed_tools: ["executive"] }),
      helseverktoy: await job("Lag en liste", { allowed_tools: ["health_records.read"] })
    };
    // Verktøykall: et økonomiverktøy utelates, og det gjør også et annet verktøy under en jobb med økonomitilgang.
    await insertToolExecution(db.admin, { tenant, person, tool: "finance", action: "list_invoices", taskId: captured.budsjett });
    await insertToolExecution(db.admin, { tenant, person, tool: "notes", action: "list", taskId: excluded.okonomiverktoy });
    await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}) });

    const stored = (await db.admin.query("SELECT task_id, to_jsonb(e)::text AS j FROM ci_experiences e WHERE tenant_id = $1", [tenant])).rows as Array<{ task_id: string; j: string }>;
    expect(stored.map((row) => row.task_id).sort()).toEqual(Object.values(captured).sort());
    expect(await listExperiences(db.app, tenant, { limit: 100 })).toHaveLength(2);
    // Referanser og lukkede trekk - ingen tekst fra jobben.
    for (const row of stored) expect(row.j).not.toMatch(/budsjett|faktura/i);
  });
});

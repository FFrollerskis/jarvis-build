import { describe, expect, it } from "vitest";
import { commsToolDefinitions, type CommsStore } from "@jarvis/comms";
import { growthWriteConfigFromEnv, growthWriteToolDefinitions } from "@jarvis/growth";
import { SituationSignalsTransport, SituationsTransport, situationSignalsToolDefinitions, situationsToolDefinitions } from "@jarvis/situations";
import {
  carCriticalConfigFromEnv, carCriticalToolDefinitions, homeCriticalConfigFromEnv, homeCriticalToolDefinitions, overwritesExistingContent, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";
import { conditionalDefinitionsStamped, productionDefinitions } from "./support/wpt1-production-definitions.ts";

/**
 * WP-SECFIX12 (fiksrunde 1): VAKT over hvilke handlinger gatewayen avslår redigeringsmarkører for. Alle registrerte handlinger (også de flaggstyrte) leses ut; enhver skrivende handling med et verb som kan overskrive innhold
 * må enten være dekket av `overwritesExistingContent` eller stå i unntakslisten med grunn. En ny handling med et slikt verb feiler her til noen har tatt stilling til den.
 */
const BROAD_VERBS = /(?:^|_)(?:update|edit|patch|replace|set|upsert|rename|modify|amend|change|overwrite|rewrite|write|put|save|apply|restore|revise|correct|reset)(?:_|$)/;

/** Treffer et verb over, men skriver ikke tilbake leverandørinnhold. */
const EXEMPT: Readonly<Record<string, string>> = {
  "eval_lab.revise_task": "legger til en NY versjon; forrige versjon består (append-only i databasen), så ingenting overskrives",
  "executive.restore_credential": "gjenoppretter en tilbakekalt nøkkel; ingen tekst",
  "executive.restore_autonomy_binding": "gjenoppretter bindinger fra revisjonsraden; kalleren gir kun domenet, ingen innholdsverdier",
  "gce.reset_instance": "starter en VM på nytt; ingen tekst",
  "owner_controls.restore_credential": "gjenoppretter en tilbakekalt nøkkel; ingen tekst",
  "situations.reset_rule_tuning": "nullstiller læringsverdier; ingen tekst",
  "situations.restore_autonomy_policy": "gjenoppretter bindinger fra revisjonsraden; kalleren gir kun domenet, ingen innholdsverdier"
};

function allDefinitions(): ToolDefinition[] {
  const transport = { invoke: async () => ({}) } as unknown as ToolTransport;
  const growth = growthWriteConfigFromEnv({ JARVIS_GROWTH_WRITE_PLATFORMS: "google_ads,meta_ads,ga4,search_console,google_business_profile,youtube,linkedin,tiktok" });
  return [
    ...productionDefinitions(),
    ...conditionalDefinitionsStamped(),
    ...commsToolDefinitions({ transport, store: {} as unknown as CommsStore, vendorReads: true, calls: true, contacts: true, meetings: true }),
    ...growthWriteToolDefinitions(growth, Object.fromEntries([...growth.platforms].map((platform) => [platform, transport]))),
    ...situationSignalsToolDefinitions(new SituationSignalsTransport({} as never), { feedback: true }),
    ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never), { autonomyExpiry: true, autonomyScope: true }),
    ...homeCriticalToolDefinitions(transport, homeCriticalConfigFromEnv({})),
    ...carCriticalToolDefinitions(transport, carCriticalConfigFromEnv({}))
  ];
}

const definitions = allDefinitions();
const id = (d: ToolDefinition): string => `${d.tool_id}.${d.action}`;
const mutations = definitions.filter((d) => d.capability_class !== "A");
const covered = (d: ToolDefinition): boolean => overwritesExistingContent(d.tool_id, d.action, { overwrite: true });

describe("handlinger som overskriver innhold", () => {
  it("oppregningen når de flaggstyrte familiene (ellers ville vakten vært tom for dem)", () => {
    const all = new Set(definitions.map(id));
    for (const name of [
      "comms.edit_message", "comms.contacts_update", "todoist.update_task", "drive.update_content", "google_sheets.update_range", "vercel.upsert_env", "dropbox.upload_file",
      "growth_googleads.set_campaign_budget", "growth_youtube.update_video_metadata", "growth_gbp.reply_to_review", "situations.set_autonomy_policy", "operations.update_runbook_content"
    ]) expect(all.has(name), name).toBe(true);
  });

  it("enhver skrivende handling med et overskrivingsverb er dekket eller begrunnet unntatt", () => {
    const uncovered = [...new Set(mutations.filter((d) => BROAD_VERBS.test(d.action) && !covered(d)).map(id))].sort();
    expect(uncovered).toEqual(Object.keys(EXEMPT).sort());
  });

  it("de navngitte overskrivingene er dekket, og send/opprett/varsel er det ikke", () => {
    const byId = new Map(definitions.map((d) => [id(d), d]));
    for (const name of ["todoist.update_task", "comms.edit_message", "drive.update_content", "google_sheets.update_range", "vercel.upsert_env", "dropbox.upload_file", "growth_gbp.reply_to_review", "home-assistant.light_set"]) {
      expect(covered(byId.get(name)!), name).toBe(true);
    }
    const additive = [...new Set(mutations.filter((d) => /(?:^|_)(?:send|create|notify|append|add|record|ingest|reply)(?:_|$)/.test(d.action) && !BROAD_VERBS.test(d.action) && d.tool_id !== "growth_gbp").map(id))];
    expect(additive.length).toBeGreaterThan(20);
    expect(additive.filter((name) => covered(byId.get(name)!))).toEqual([]);
  });
});

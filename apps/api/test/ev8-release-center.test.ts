import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import type { ControlCenterReport, ControlItem, ControlSection } from "@jarvis/executive";
import { EVAL_ATTESTATION_NOTE_NO, LKG_ATTESTED_NOTE_NO, type ReleasePlaneView } from "@jarvis/self-modification";
import { createEvolutionCenter, type EvolutionCenterDeps } from "../src/control-center/evolution.ts";
import { createControlCenterRegistry } from "../src/control-center/register.ts";
import { ScriptedPool } from "./support/scripted-pool.ts";

/**
 * WP-EV8 del a - ENHETSTESTER av utgivelsesseksjonen i Evolusjon-senteret mot et fast lesebilde (ingen database; den ekte veien med prosess og HTTP ligger i `ev8-release-flow-db.test.ts`). Seksjonen skal aldri
 * vise «i orden» for noe som ikke er det: frys, brukt budsjett, manglende last-known-good, brutt kjede, avslag/tilbakerulling og en annen tenant.
 */
const authority = { owner_person_id: "person-owner", owner_tenants: ["tenant-owner"] };
const owner: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const NOW = new Date("2027-03-02T10:00:00.000Z");
const SHA = "a".repeat(40);

const CAPS = { max_deploys_per_day: 3, max_deploys_per_hour: 1, max_auto_merges_per_day: 5 };
const view = (over: Partial<ReleasePlaneView> = {}): ReleasePlaneView => ({
  schema_present: true,
  freeze: { frozen: false, reasons: [] },
  constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: CAPS },
  usage: { deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 0 },
  lkg: { git_sha: SHA, recorded_at: NOW, images: {}, attested_only: false, manual_baseline: false },
  chain: { ok: true, events: 4, broken_seq: null, broken_manifest_seq: null },
  releases: [],
  ...over
});
const release = (last_event_type: ReleasePlaneView["releases"][number]["last_event_type"]): ReleasePlaneView["releases"][number] => ({
  release_id: "11111111-2222-4333-8444-555555555555", git_sha: SHA, change_class: "E0", kind: "config", stage: "staging", eval_comparison_id: null, review_ref: null, created_at: NOW, updated_at: NOW,
  last_event_type, last_event_at: NOW
});

interface Built { section: ControlSection | undefined; actions: number; calls: number }
async function centerWith(releasePlane: (() => Promise<ReleasePlaneView>) | undefined, over: Partial<EvolutionCenterDeps> = {}): Promise<Built> {
  let calls = 0;
  const registry = createControlCenterRegistry({ authority, now: () => NOW });
  registry.register(createEvolutionCenter({
    pool: new ScriptedPool([]).asPool(), env: {}, evolutionReport: async () => { throw new Error("ikke koblet i denne testen"); }, reportTenantId: "tenant-owner",
    ...(releasePlane === undefined ? {} : { releasePlane: () => { calls += 1; return releasePlane(); } }),
    ...over
  }));
  const report = (await registry.report("evolution", owner, {})) as ControlCenterReport;
  return { section: report.sections.find((s) => s.id === "releases"), actions: report.actions.length, calls };
}
async function sectionOf(over: Partial<ReleasePlaneView> = {}): Promise<ControlSection> {
  const { section } = await centerWith(async () => view(over));
  if (section === undefined) throw new Error("utgivelsesseksjonen mangler");
  return section;
}
const itemOf = (s: ControlSection, id: string): ControlItem => {
  const item = s.items.find((i) => i.id === id);
  if (item === undefined) throw new Error(`rad mangler: ${id}`);
  return item;
};

describe("senteret: utgivelsesseksjonen", () => {
  it("frisk tilstand er «i orden», har ingen handlinger og sier at eval-beviset er eierens attestasjon", async () => {
    const { section, actions } = await centerWith(async () => view());
    const s = section!;
    expect(s.items.map((i) => [i.id, i.status])).toEqual([["freeze", "OK"], ["budget", "OK"], ["lkg", "OK"], ["release_chain", "OK"]]);
    expect(actions).toBe(0);
    expect(s.summary_no).toContain(EVAL_ATTESTATION_NOTE_NO);
    expect(s.summary_no).toContain("Kun lesing");
  });

  it("frys: kjente årsaker er en advarsel, kun «kunne ikke måles» er ukjent; årsakene står i teksten", async () => {
    const known = itemOf(await sectionOf({ freeze: { frozen: true, reasons: ["kill_switch_active", "observability_missing"] } }), "freeze");
    expect(known.status).toBe("WARN");
    expect(known.detail_no).toContain("kill_switch_active");
    expect(known.facts).toMatchObject({ frozen: true, reasons: "kill_switch_active,observability_missing" });
    expect(itemOf(await sectionOf({ freeze: { frozen: true, reasons: ["observability_missing"] } }), "freeze").status).toBe("UNKNOWN");
    expect(itemOf(await sectionOf(), "freeze").status).toBe("OK");
  });

  it("budsjettet varsler NÅR grensen er nådd (ikke først over den), for døgnet og for timen hver for seg, og uten verifisert konstitusjon", async () => {
    const budget = async (usage: ReleasePlaneView["usage"], over: Partial<ReleasePlaneView> = {}): Promise<ControlItem> => itemOf(await sectionOf({ usage, ...over }), "budget");
    expect((await budget({ deploys_today: 2, deploys_this_hour: 0, auto_merges_today: 0 })).status).toBe("OK");
    expect((await budget({ deploys_today: 3, deploys_this_hour: 0, auto_merges_today: 0 })).status).toBe("WARN");
    expect((await budget({ deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 0 })).status).toBe("WARN");
    expect((await budget({ deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 0 }, { constitution: { verified: false, code: "constitution_key_not_pinned" } })).status).toBe("WARN");
    expect((await budget(null)).status).toBe("UNKNOWN");
  });

  it("manglende last-known-good er en advarsel, ikke «i orden»", async () => {
    const lkg = itemOf(await sectionOf({ lkg: null }), "lkg");
    expect(lkg.status).toBe("WARN");
    expect(lkg.facts).toMatchObject({ lkg: null, attested_only: null, manual_baseline: null });
  });

  it("en grunnlinje vises som attestert av eier (med bryteren når den ble brukt); en utgivelses LKG gjør ikke det", async () => {
    const passed = itemOf(await sectionOf(), "lkg");
    expect(passed.detail_no).not.toContain(LKG_ATTESTED_NOTE_NO);
    expect(passed.facts).toMatchObject({ attested_only: false, manual_baseline: false });
    const baseline = itemOf(await sectionOf({ lkg: { git_sha: SHA, recorded_at: NOW, images: {}, attested_only: true, manual_baseline: false } }), "lkg");
    expect(baseline.detail_no).toContain(LKG_ATTESTED_NOTE_NO);
    expect(baseline.detail_no).not.toContain("--manual-baseline");
    const manual = itemOf(await sectionOf({ lkg: { git_sha: SHA, recorded_at: NOW, images: {}, attested_only: true, manual_baseline: true } }), "lkg");
    expect(manual.detail_no).toContain(`${LKG_ATTESTED_NOTE_NO} (--manual-baseline)`);
    expect(manual.facts).toMatchObject({ attested_only: true, manual_baseline: true });
  });

  it("en brutt kjede er FEIL (og seksjonen med den); en kjede som ikke er kontrollert er ukjent", async () => {
    const broken = await sectionOf({ chain: { ok: false, events: 4, broken_seq: 2, broken_manifest_seq: null } });
    expect(itemOf(broken, "release_chain").status).toBe("FAIL");
    expect(itemOf(broken, "release_chain").facts).toMatchObject({ chain: "broken" });
    expect(broken.status).toBe("FAIL");
    expect(itemOf(await sectionOf({ chain: null }), "release_chain").status).toBe("UNKNOWN");
  });

  it("siste hendelse `refused` eller `rollback` varsler for utgivelsen; en vanlig hendelse gjør ikke", async () => {
    for (const [event, status] of [["refused", "WARN"], ["rollback", "WARN"], ["advanced", "OK"], ["abandoned", "OK"], [null, "OK"]] as const) {
      const s = await sectionOf({ releases: [release(event)] });
      expect(itemOf(s, "release:11111111-2222-4333-8444-555555555555").status, String(event)).toBe(status);
    }
  });

  it("en annen tenant enn den signalene hører til leser ALDRI registeret; seksjonen er ukjent", async () => {
    const { section, calls } = await centerWith(async () => view(), { reportTenantId: "tenant-annen" });
    expect(calls).toBe(0);
    expect(section!.status).toBe("UNKNOWN");
    expect(section!.items).toEqual([]);
  });

  it("uten lesebildet (flagget av) finnes seksjonen ikke; en leserfeil eller manglende migrasjon er ukjent, aldri «i orden»", async () => {
    expect((await centerWith(undefined)).section).toBeUndefined();
    const broken = await centerWith(async () => { throw new Error("nede"); });
    expect(broken.section!.status).toBe("UNKNOWN");
    expect(broken.section!.items).toEqual([]);
    expect((await sectionOf({ schema_present: false, usage: null, lkg: null, chain: null })).status).toBe("UNKNOWN");
  });
});

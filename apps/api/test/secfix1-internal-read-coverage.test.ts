import { describe, expect, it } from "vitest";
import {
  CHAT_READ_TIER, EXTERNAL_TEXT_FIELDS, MIN_REASON_LENGTH, REVIEWED_INTERNAL_READS, SURFACE_TOOL_GRANTS, externalTextViolations, internalReadCoverageViolations, unreviewedPendingReads
} from "@jarvis/tool-gateway";
import { secfix1ProductionDefinitions } from "./support/secfix1-definitions.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F2): L8-vakten er en DEKNINGSKONTROLL, ikke en liste. Hver klasse A-lesing med `output_trust: "internal"` på en modellflate står i NØYAKTIG ett av `returned_by` (da `untrusted`) eller registeret over
 * gjennomgåtte interne lesinger (`reviewed`, eller `unreviewed_pending` med pinnet antall). En ny intern lesing uten oppføring er rød her.
 */
const defs = secfix1ProductionDefinitions();
const byKey = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, d]));

/**
 * RATCHET (fiksrunde 2, F5): de lesingene som ikke er gjennomgått ennå, pinnet MED NAVN (sortert). Et ANTALL alene lot en ugjennomgått lesing byttes mot en annen uten at noe sa fra (én ut, én inn).
 * Listen kan bare krympe: å fjerne et navn krever at lesingen er gjennomgått (`reviewed`) eller ommerket `untrusted`; å legge til et navn krever en eksplisitt begrunnelse i PR-en.
 */
const PENDING_UNREVIEWED_PINNED_NAMES: readonly string[] = ["memory.search"];

describe("F2: dekningskontroll over interne lesinger på modellflatene", () => {
  it("produksjon: ingen intern klasse A-lesing på en flate mangler oppføring (rød før registeret ble fylt)", () => {
    expect(internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS)).toEqual([]);
  });

  it("ekstern-tekst-reglene er fortsatt grønne (alt i `returned_by` er untrusted)", () => {
    expect(externalTextViolations(defs)).toEqual([]);
  });

  it("harnessen dekker alle chattens lese-handlinger (en lesing uten definisjon her ville skjult seg for dekningen)", () => {
    for (const g of CHAT_READ_TIER) expect(byKey.has(`${g.tool_id}.${g.action}`), `${g.tool_id}.${g.action}`).toBe(true);
  });

  it("en NY intern lesing på en flate uten oppføring gir brudd (fail-closed)", () => {
    const fresh = { tool_id: "business", action: "ny_lesing_uten_oppfoering", capability_class: "A", output_trust: "internal" };
    const grants = { web_chat: [...SURFACE_TOOL_GRANTS.web_chat, { tool_id: "business", action: "ny_lesing_uten_oppfoering" }] };
    expect(internalReadCoverageViolations([...defs, fresh], grants)).toEqual([{ tool: "business.ny_lesing_uten_oppfoering", problem: "unregistered_internal_read" }]);
  });

  it("en intern lesing som IKKE står på noen flate krever ingen oppføring (kun modellflatene dekkes)", () => {
    const fresh = { tool_id: "business", action: "ny_lesing_uten_flate", capability_class: "A", output_trust: "internal" };
    expect(internalReadCoverageViolations([...defs, fresh], SURFACE_TOOL_GRANTS)).toEqual([]);
  });

  it("en skriving (klasse B) trenger ingen oppføring, og en untrusted lesing trenger ingen oppføring", () => {
    const write = { tool_id: "business", action: "ny_skriving", capability_class: "B", output_trust: "internal" };
    const untrusted = { tool_id: "business", action: "ny_untrusted", capability_class: "A", output_trust: "untrusted" };
    const grants = { web_chat: [...SURFACE_TOOL_GRANTS.web_chat, { tool_id: "business", action: "ny_skriving" }, { tool_id: "business", action: "ny_untrusted" }] };
    expect(internalReadCoverageViolations([...defs, write, untrusted], grants)).toEqual([]);
  });

  it("fjernes en oppføring fra registeret, feller dekningen akkurat den lesingen", () => {
    const dropped = REVIEWED_INTERNAL_READS.filter((r) => r.tool !== "business.find_contacts");
    expect(internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS, EXTERNAL_TEXT_FIELDS, dropped)).toEqual([{ tool: "business.find_contacts", problem: "unregistered_internal_read" }]);
  });

  it("en lesing som står i BÅDE `returned_by` og registeret feller (nøyaktig ett av to)", () => {
    const both = [...REVIEWED_INTERNAL_READS, { tool: "support.get_ticket", status: "reviewed" as const, reason: "feilaktig dobbeltoppføring av en untrusted lesing" }];
    expect(internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS, EXTERNAL_TEXT_FIELDS, both)).toContainEqual({ tool: "support.get_ticket", problem: "listed_in_both" });
  });

  it("duplikater, tomme grunner og foreldede oppføringer feller", () => {
    const first = REVIEWED_INTERNAL_READS[0]!;
    const tampered = [
      ...REVIEWED_INTERNAL_READS,
      first,
      { tool: "business.finnes_ikke", status: "reviewed" as const, reason: "en oppføring for en lesing som ikke finnes lenger" },
      { tool: "business.create_company", status: "reviewed" as const, reason: "en skriving kan aldri stå som gjennomgått lesing" },
      { tool: "support.get_ticket", status: "reviewed" as const, reason: "står nå som untrusted og skal ut av listen" },
      { tool: "business.update_lead_stage_ukjent", status: "reviewed" as const, reason: "x" }
    ];
    const problems = internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS, [], tampered);
    expect(problems).toContainEqual({ tool: first.tool, problem: "duplicate_entry" });
    expect(problems).toContainEqual({ tool: "business.finnes_ikke", problem: "stale_missing_definition" });
    expect(problems).toContainEqual({ tool: "business.create_company", problem: "stale_not_a_read" });
    expect(problems).toContainEqual({ tool: "support.get_ticket", problem: "stale_now_untrusted" });
    expect(problems).toContainEqual({ tool: "business.update_lead_stage_ukjent", problem: "missing_reason" });
  });

  it("en lesing i `returned_by` som er `internal` feller i den EKSISTERENDE regelen, ikke som manglende oppføring (ingen dobbeltmelding)", () => {
    const tampered = defs.map((d) => (d.tool_id === "business" && d.action === "list_open_loops" ? { ...d, output_trust: "internal" as const } : d));
    expect(internalReadCoverageViolations(tampered, SURFACE_TOOL_GRANTS)).toEqual([]);
    expect(externalTextViolations(tampered)).toHaveLength(1);
  });

  it("en grunn av bare blanke tegn teller som tom", () => {
    const blank = [...REVIEWED_INTERNAL_READS.slice(1), { ...REVIEWED_INTERNAL_READS[0]!, reason: " ".repeat(MIN_REASON_LENGTH + 4) }];
    expect(internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS, EXTERNAL_TEXT_FIELDS, blank)).toEqual([{ tool: REVIEWED_INTERNAL_READS[0]!.tool, problem: "missing_reason" }]);
  });

  it("en oppføring for en lesing som ikke står på noen modellflate er foreldet", () => {
    const grants = { web_chat: SURFACE_TOOL_GRANTS.web_chat.filter((g) => !(g.tool_id === "business" && g.action === "read_metrics")) };
    expect(internalReadCoverageViolations(defs, grants)).toContainEqual({ tool: "business.read_metrics", problem: "stale_not_on_model_surface" });
  });

  it("hver oppføring har en reell grunn, og `reviewed`/`unreviewed_pending` er de eneste statusene", () => {
    for (const entry of REVIEWED_INTERNAL_READS) {
      expect(entry.reason.trim().length, entry.tool).toBeGreaterThanOrEqual(MIN_REASON_LENGTH);
      expect(["reviewed", "unreviewed_pending"], entry.tool).toContain(entry.status);
    }
  });

  it("RATCHET: de ugjennomgåtte lesingene er pinnet MED NAVN (sortert) og kan bare krympe", () => {
    const names = unreviewedPendingReads().map((p) => p.tool).sort();
    expect(names).toEqual([...PENDING_UNREVIEWED_PINNED_NAMES].sort());
  });

  it("RATCHET: å bytte én ugjennomgått lesing mot en annen (samme antall) feller pinnen - et antall alene ville ikke sett det", () => {
    const swapped = REVIEWED_INTERNAL_READS.map((r) =>
      r.tool === "memory.search" ? { ...r, status: "reviewed" as const } : r.tool === "business.read_metrics" ? { ...r, status: "unreviewed_pending" as const } : r
    );
    const swappedNames = unreviewedPendingReads(swapped).map((p) => p.tool).sort();
    expect(swappedNames).toHaveLength(PENDING_UNREVIEWED_PINNED_NAMES.length);
    expect(swappedNames).not.toEqual([...PENDING_UNREVIEWED_PINNED_NAMES].sort());
  });

  it("statuslesingene som kan gjengi eksterne feiltekster (driftsstatus, tilkoblingsstatus, kapabilitetsstatus, selvdiagnose) står IKKE som gjennomgått intern lesing - de er `untrusted` og i registeret", () => {
    const keys = ["executive.get_infra_status", "executive.get_connector_status", "executive.get_capability_status", "executive.get_self_diagnosis"];
    const listed = new Set(REVIEWED_INTERNAL_READS.map((r) => r.tool));
    const returnedBy = new Set(EXTERNAL_TEXT_FIELDS.flatMap((f) => f.returned_by));
    for (const key of keys) {
      expect(listed.has(key), `${key} skal ikke stå i REVIEWED_INTERNAL_READS`).toBe(false);
      expect(returnedBy.has(key), `${key} skal stå i EXTERNAL_TEXT_FIELDS`).toBe(true);
      expect(byKey.get(key)?.output_trust, key).toBe("untrusted");
    }
  });

  it("operations-lesingene står som `reviewed` UNDER ET VILKÅR: grunnen navngir når de må flippes til `untrusted` (Todoist-synk inn i operations_tasks) og at feltet da registreres", () => {
    const rows = REVIEWED_INTERNAL_READS.filter((r) => r.tool.startsWith("operations."));
    expect(rows.map((r) => r.tool).sort()).toEqual(
      ["get_runbook", "get_task", "get_vendor", "list_by_vendor", "list_runbooks", "list_task_events", "list_tasks", "list_vendors", "search_tasks"].map((a) => `operations.${a}`)
    );
    for (const r of rows) {
      expect(r.status, r.tool).toBe("reviewed");
      expect(r.reason, r.tool).toContain("Todoist");
      expect(r.reason, r.tool).toContain("operations_tasks");
      expect(r.reason, r.tool).toContain("untrusted");
      expect(r.reason, r.tool).toContain("external-text-fields.ts");
    }
  });

  it("identitetslesingene som viser motpartens adresse har en grunn som sier hva som er vurdert: lokaldelen velges av avsenderen og har ingen lengdegrense", () => {
    for (const tool of ["conversation_graph.list_channel_links", "conversation_graph.read_identity"]) {
      const entry = REVIEWED_INTERNAL_READS.find((r) => r.tool === tool);
      expect(entry?.status, tool).toBe("reviewed");
      expect(entry?.reason, tool).toContain("lokaldel");
      expect(entry?.reason, tool).toContain("lengdegrense");
    }
  });

  it("memory.search er bevisst utenfor (egen pakke) og står som `unreviewed_pending` med den grunnen", () => {
    const entry = REVIEWED_INTERNAL_READS.find((r) => r.tool === "memory.search");
    expect(entry?.status).toBe("unreviewed_pending");
    expect(entry?.reason).toContain("SECFIX5");
    expect(byKey.get("memory.search")?.output_trust).toBe("internal");
  });
});

describe("fiksrunde 2 (F5): en rettighet uten definisjon feller - harnessen kan ikke skjule en lesing (blindsone)", () => {
  const ghost = { tool_id: "business", action: "finnes_ikke_i_registeret" };

  it("produksjon: hver rettighet på HVER flate (ikke bare chat) har en definisjon i harnessen, og vakten melder ingen `grant_without_definition`", () => {
    const surfaces = Object.keys(SURFACE_TOOL_GRANTS);
    expect(surfaces.length).toBeGreaterThanOrEqual(5);
    for (const [surface, list] of Object.entries(SURFACE_TOOL_GRANTS)) {
      for (const g of list) expect(byKey.has(`${g.tool_id}.${g.action}`), `${surface}: ${g.tool_id}.${g.action}`).toBe(true);
    }
    expect(internalReadCoverageViolations(defs, SURFACE_TOOL_GRANTS).filter((v) => v.problem === "grant_without_definition")).toEqual([]);
  });

  it("tampered rettigheter: en rettighet for et verktøy uten definisjon gir ÉTT brudd, også når den står på flere flater", () => {
    const grants = { ...SURFACE_TOOL_GRANTS, voice: [...SURFACE_TOOL_GRANTS.voice, ghost], telegram: [...SURFACE_TOOL_GRANTS.telegram, ghost], coding: [ghost] };
    expect(internalReadCoverageViolations(defs, grants)).toEqual([{ tool: "business.finnes_ikke_i_registeret", problem: "grant_without_definition" }]);
  });

  it("også en rettighet på en flate som ikke er chat (bakgrunn, kodeagent) og en skrive-rettighet uten definisjon feller", () => {
    const writeGhost = { tool_id: "slack", action: "ny_skriving_uten_definisjon" };
    const onlyBackground = { ...SURFACE_TOOL_GRANTS, background: [...SURFACE_TOOL_GRANTS.background, ghost, writeGhost] };
    expect(internalReadCoverageViolations(defs, onlyBackground)).toEqual([
      { tool: "business.finnes_ikke_i_registeret", problem: "grant_without_definition" },
      { tool: "slack.ny_skriving_uten_definisjon", problem: "grant_without_definition" }
    ]);
  });

  it("en harness som mangler en registrert lesing (blindsone) gir brudd: lesingen står på flatene, men har ingen definisjon", () => {
    const blind = defs.filter((d) => !(d.tool_id === "business" && d.action === "read_metrics"));
    const problems = internalReadCoverageViolations(blind, SURFACE_TOOL_GRANTS);
    expect(problems).toContainEqual({ tool: "business.read_metrics", problem: "grant_without_definition" });
    expect(problems).toContainEqual({ tool: "business.read_metrics", problem: "stale_missing_definition" });
  });

  it("en rettighet MED definisjon gir ikke dette bruddet (ingen falsk positiv for lesinger, skrivinger eller untrusted lesinger)", () => {
    const fine = [
      { tool_id: "business", action: "ny_skriving", capability_class: "B", output_trust: "internal" },
      { tool_id: "business", action: "ny_untrusted", capability_class: "A", output_trust: "untrusted" }
    ];
    const grants = { web_chat: [...SURFACE_TOOL_GRANTS.web_chat, { tool_id: "business", action: "ny_skriving" }, { tool_id: "business", action: "ny_untrusted" }] };
    expect(internalReadCoverageViolations([...defs, ...fine], grants).filter((v) => v.problem === "grant_without_definition")).toEqual([]);
  });
});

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

/** RATCHET: antall lesinger som ikke er gjennomgått ennå. Kan bare gå ned (senk tallet når en lesing er gjennomgått); å øke det krever en eksplisitt begrunnelse i PR-en. */
const PENDING_UNREVIEWED_PINNED = 11;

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

  it("RATCHET: antall `unreviewed_pending` er pinnet og kan bare gå ned", () => {
    const pending = unreviewedPendingReads();
    expect(pending.length, pending.map((p) => p.tool).join(", ")).toBe(PENDING_UNREVIEWED_PINNED);
  });

  it("memory.search er bevisst utenfor (egen pakke) og står som `unreviewed_pending` med den grunnen", () => {
    const entry = REVIEWED_INTERNAL_READS.find((r) => r.tool === "memory.search");
    expect(entry?.status).toBe("unreviewed_pending");
    expect(entry?.reason).toContain("SECFIX5");
    expect(byKey.get("memory.search")?.output_trust).toBe("internal");
  });
});

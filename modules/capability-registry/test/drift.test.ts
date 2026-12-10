import { describe, expect, it } from "vitest";
import { CAPABILITY_REVIEW_REASONS, CapabilityReviewRequestSchema, type CapabilitySkillView, type CapabilityState, type CapabilityVersionView, type CatalogEntry } from "@jarvis/contracts";
import { computeDrift, DRIFT_KINDS, reviewRequestsForDrift, type DriftReport } from "../src/drift.ts";
import { deriveClasses } from "../src/risk.ts";
import { parseSkillSpec, specHash } from "../src/skill.ts";

/**
 * WP-EV18 K8: DRIFT som en ren beregning (registeret mot katalogen). Synlig, aldri stille: manglende verktøy, endret klasse (opp og ned), uleselig spesifikasjon og verktøy uten skill.
 */
const entry = (tool_id: string, action: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  tool_id, action, risk: "A", effect: "read", network: "none", sensitivity: "business", step_up_required: false, source: "tool_manifest", ...over
});

const CATALOG: CatalogEntry[] = [
  entry("notes", "read_notes"),
  entry("notes", "write_note", { risk: "B", effect: "write" }),
  entry("mail", "send_mail", { risk: "C", effect: "send", network: "vendor", sensitivity: "private" })
];

function versionOf(specInput: Record<string, unknown>, state: CapabilityState, facts: CatalogEntry[], over: Partial<CapabilityVersionView> = {}): CapabilityVersionView {
  const spec = parseSkillSpec(specInput);
  const refs = spec.tool_refs.map((r) => facts.find((e) => e.tool_id === r.tool_id && e.action === r.action)).filter((e): e is CatalogEntry => e !== undefined);
  const classes = deriveClasses(spec, refs);
  return {
    version: "1.0.0", state, spec_hash: specHash(spec), activation_class: classes.activation_class as CapabilityVersionView["activation_class"], risk_class: classes.risk_class, eval_suite_ref: null,
    spec: JSON.parse(JSON.stringify(spec)) as CapabilityVersionView["spec"], head_seq: "1", head_hash: "0".repeat(64), ...over
  };
}

const skill = (id: string, slug: string, versions: CapabilityVersionView[]): CapabilitySkillView => ({
  ev_capability_id: id, slug, origin: "discovered", created_at: "2026-12-01T10:00:00.000000Z", versions, active_version: versions.find((v) => v.state === "ACTIVE")?.version ?? null
});

const ID = (n: number): string => `cap_${n.toString(16).padStart(24, "0")}`;
const refsOf = (...keys: string[]): Record<string, unknown> => ({ tool_refs: keys.map((k) => ({ tool_id: k.split(".")[0], action: k.split(".")[1] })) });

describe("computeDrift", () => {
  it("ingen drift når registeret og katalogen stemmer (og alle verktøy har en skill)", () => {
    const skills = CATALOG.map((e, i) => skill(ID(i + 1), `${e.tool_id}.${e.action}`, [versionOf(refsOf(`${e.tool_id}.${e.action}`), "ACTIVE", CATALOG)]));
    const report = computeDrift(skills, CATALOG);
    expect(report.findings).toEqual([]);
    expect(report).toMatchObject({ checked_skills: 3, checked_versions: 3, catalog_entries: 3 });
  });

  it("melder et verktøy som mangler i katalogen (for hver ikke-avviklet versjon), men ikke for en avviklet", () => {
    const gone = [versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG)];
    const shrunk = CATALOG.filter((e) => e.action !== "read_notes");
    const deprecated = [versionOf(refsOf("notes.read_notes"), "DEPRECATED", CATALOG)];
    const report = computeDrift([skill(ID(1), "notes.read_notes", gone), skill(ID(2), "old.skill", deprecated)], shrunk);
    expect(report.findings.filter((f) => f.kind === "tool_missing")).toEqual([
      { kind: "tool_missing", ev_capability_id: ID(1), slug: "notes.read_notes", version: "1.0.0", state: "ACTIVE", tool_ref: "notes.read_notes", stored: { risk_class: "A", activation_class: "E1" }, derived: null }
    ]);
  });

  it("melder alle manglende verktøy i en skill med flere referanser, og ingen klasse-drift når utledningen er ufullstendig", () => {
    const v = versionOf(refsOf("notes.read_notes", "mail.send_mail"), "VERIFIED", CATALOG);
    const none = CATALOG.filter((e) => e.tool_id === "notes" && e.action === "write_note");
    const report = computeDrift([skill(ID(1), "multi", [v])], none);
    expect(report.findings.filter((f) => f.kind === "tool_missing").map((f) => f.tool_ref)).toEqual(["mail.send_mail", "notes.read_notes"]);
    expect(report.findings.some((f) => f.kind === "class_raised" || f.kind === "class_lowered")).toBe(false);
  });

  it("melder en HEVET klasse (risiko eller aktivering) som alvorlig `class_raised`", () => {
    const stored = [versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG)];
    const raisedRisk = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, risk: "C" as const } : e));
    const r1 = computeDrift([skill(ID(1), "notes.read_notes", stored)], raisedRisk).findings.find((f) => f.kind === "class_raised");
    expect(r1).toMatchObject({ ev_capability_id: ID(1), stored: { risk_class: "A", activation_class: "E1" }, derived: { risk_class: "C", activation_class: "E2" } });
    const raisedNet = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, network: "vendor" as const } : e));
    const r2 = computeDrift([skill(ID(1), "notes.read_notes", stored)], raisedNet).findings.find((f) => f.kind === "class_raised");
    expect(r2?.derived).toEqual({ risk_class: "A", activation_class: "E2" });
  });

  it("melder en SENKET klasse som `class_lowered` (informasjon: den lagrede klassen står som gulv)", () => {
    const stored = [versionOf(refsOf("notes.write_note"), "ACTIVE", CATALOG)];
    const lowered = CATALOG.map((e) => (e.action === "write_note" ? { ...e, risk: "A" as const, effect: "read" as const } : e));
    const f = computeDrift([skill(ID(1), "notes.write_note", stored)], lowered).findings.find((x) => x.kind === "class_lowered");
    expect(f).toMatchObject({ stored: { risk_class: "B", activation_class: "E2" }, derived: { risk_class: "A", activation_class: "E1" } });
  });

  it("en hevet klasse vinner over en senket når begge forekommer i samme versjon (alvorligst)", () => {
    // lagret: risiko A og aktivering E2 (utgående nett); nå: risiko B og aktivering E1 (ingen nett)
    const before = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, network: "vendor" as const } : e));
    const stored = [versionOf(refsOf("notes.read_notes"), "ACTIVE", before)];
    expect(stored[0]).toMatchObject({ risk_class: "A", activation_class: "E2" });
    const now = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, risk: "B" as const } : e));
    const findings = computeDrift([skill(ID(1), "notes.read_notes", stored)], now).findings.filter((f) => f.kind.startsWith("class_"));
    expect(findings.map((f) => f.kind)).toEqual(["class_raised"]);
    expect(findings[0]?.derived).toEqual({ risk_class: "B", activation_class: "E1" });
  });

  it("en påstått (claimed) høyere klasse teller med: den utledede klassen under den er ikke drift", () => {
    const v = versionOf({ ...refsOf("notes.read_notes"), claimed: { activation_class: "E2", risk_class: "C" } }, "ACTIVE", CATALOG, { activation_class: "E2", risk_class: "C" });
    expect(computeDrift([skill(ID(1), "claimed", [v])], CATALOG).findings.filter((f) => f.kind.startsWith("class_"))).toEqual([]);
  });

  it("en skill med deklarerte tilganger bruker dem også i utledningen", () => {
    const v = versionOf({ ...refsOf("notes.read_notes"), permissions: { outbound_domains: ["api.example.com"] } }, "ACTIVE", CATALOG);
    expect(v.risk_class).toBe("C");
    expect(computeDrift([skill(ID(1), "net", [v])], CATALOG).findings.filter((f) => f.kind.startsWith("class_"))).toEqual([]);
  });

  it("melder et verktøy i katalogen som ingen skill peker på (uansett tilstand)", () => {
    const withDeprecated = skill(ID(1), "notes.read_notes", [versionOf(refsOf("notes.read_notes"), "DEPRECATED", CATALOG)]);
    const report = computeDrift([withDeprecated], CATALOG);
    expect(report.findings.filter((f) => f.kind === "unregistered_tool").map((f) => f.tool_ref)).toEqual(["mail.send_mail", "notes.write_note"]);
    for (const f of report.findings.filter((x) => x.kind === "unregistered_tool")) expect(f).toMatchObject({ ev_capability_id: null, slug: null, version: null, state: null, stored: null });
    // `derived` er klassen verktøyet har NÅ (skriving er E2/B, en sending med utgående nett er E2/C): samme beregning som registreringen og aktiveringen
    const byRef = new Map(report.findings.filter((x) => x.kind === "unregistered_tool").map((f) => [f.tool_ref, f.derived]));
    expect(byRef.get("notes.write_note")).toEqual({ risk_class: "B", activation_class: "E2" });
    expect(byRef.get("mail.send_mail")).toEqual({ risk_class: "C", activation_class: "E2" });
  });

  it("et authority-verktøy uten skill har utledet klasse E3 (av design aldri registrert: forventet og synlig, ikke et avvik å jage)", () => {
    const authority: CatalogEntry = { tool_id: "owner_controls", action: "kill_switch", risk: "D", effect: "control", network: "none", sensitivity: "restricted", step_up_required: true, source: "tool_manifest" };
    const report = computeDrift([], [authority]);
    expect(report.findings).toEqual([
      { kind: "unregistered_tool", ev_capability_id: null, slug: null, version: null, state: null, tool_ref: "owner_controls.kill_switch", stored: null, derived: { risk_class: "D", activation_class: "E3" } }
    ]);
  });

  it("en uleselig spesifikasjon rapporteres (ikke avviklet) og forstyrrer ikke resten", () => {
    const good = versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG);
    const broken: CapabilityVersionView = { ...good, version: "2.0.0", spec: { tool_refs: "not-a-list" } as never };
    const brokenDeprecated: CapabilityVersionView = { ...broken, version: "3.0.0", state: "DEPRECATED" };
    const report = computeDrift([skill(ID(1), "notes.read_notes", [good, broken, brokenDeprecated])], CATALOG);
    const unreadable = report.findings.filter((f) => f.kind === "spec_unreadable");
    expect(unreadable.map((f) => f.version)).toEqual(["2.0.0"]);
    expect(report.checked_versions).toBe(3);
  });

  it("rekkefølgen er deterministisk og uavhengig av inndatarekkefølgen", () => {
    const a = skill(ID(1), "a", [versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG)]);
    const b = skill(ID(2), "b", [versionOf(refsOf("mail.send_mail"), "ACTIVE", CATALOG)]);
    const shrunk = CATALOG.filter((e) => e.action === "write_note");
    const forward = computeDrift([a, b], shrunk);
    const backward = computeDrift([b, a], [...shrunk].reverse());
    expect(forward).toEqual(backward);
    // funn om en skill først (sortert på skill-id), verktøy uten skill sist
    expect(forward.findings.map((f) => f.ev_capability_id)).toEqual([ID(1), ID(2), null]);
  });

  it("mange skills: ingen drift når alt stemmer (property over genererte kataloger)", () => {
    let seed = 20261209;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
    for (let round = 0; round < 40; round += 1) {
      const catalog = Array.from({ length: 6 }, (_, i) =>
        entry(`tool${i}`, `act${i}`, { risk: pick(["A", "B", "C", "D"] as const), effect: pick(["read", "write", "send", "pay", "delete", "control"] as const), network: pick(["none", "vendor", "owner_configured_url"] as const), sensitivity: pick(["public", "private", "business", "restricted"] as const), step_up_required: next() < 0.2 })
      );
      const skills = catalog.map((e, i) => skill(ID(i + 1), `s${i}`, [versionOf(refsOf(`${e.tool_id}.${e.action}`), "ACTIVE", catalog)]));
      expect(computeDrift(skills, catalog).findings).toEqual([]);
    }
  });
});

describe("reviewRequestsForDrift", () => {
  const report = (): DriftReport => {
    const stored = [versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG)];
    const raised = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, risk: "C" as const } : e));
    const missing = skill(ID(2), "mail.send_mail", [versionOf(refsOf("mail.send_mail"), "ACTIVE", CATALOG)]);
    return computeDrift([skill(ID(1), "notes.read_notes", stored), missing], [...raised.filter((e) => e.tool_id === "notes"), entry("new", "tool")]);
  };

  it("bygger gyldige forespørsler for funn som gjelder en skill (ikke for et verktøy uten skill)", () => {
    const requests = reviewRequestsForDrift("tenant-a", report(), { kind: "discovery", ref: "service:radar-1" }, "ev.capability-registry");
    expect(requests.map((r) => [r.ev_capability_id, r.reason_code])).toEqual([[ID(1), "class_changed"], [ID(2), "tool_missing"]]);
    for (const r of requests) expect(CapabilityReviewRequestSchema.safeParse(r).success).toBe(true);
    for (const r of requests) expect(CAPABILITY_REVIEW_REASONS).toContain(r.reason_code);
  });

  it("nøkkelen er stabil for samme drift og ny for ny drift", () => {
    const a = reviewRequestsForDrift("tenant-a", report(), { kind: "discovery", ref: "service:radar-1" }, "ev.capability-registry");
    const b = reviewRequestsForDrift("tenant-a", report(), { kind: "discovery", ref: "service:radar-1" }, "ev.capability-registry");
    expect(a.map((r) => r.idempotency_key)).toEqual(b.map((r) => r.idempotency_key));
    expect(new Set(a.map((r) => r.idempotency_key)).size).toBe(a.length);
    const stored = [versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG)];
    const worse = CATALOG.map((e) => (e.action === "read_notes" ? { ...e, risk: "D" as const } : e));
    const c = reviewRequestsForDrift("tenant-a", computeDrift([skill(ID(1), "notes.read_notes", stored)], worse), { kind: "discovery", ref: "service:radar-1" }, "ev.capability-registry");
    expect(c[0]?.idempotency_key).not.toBe(a[0]?.idempotency_key);
  });

  it("alle driftvariantene har en gjennomgangsårsak (uleselig spesifikasjon er `drift_detected`)", () => {
    expect(DRIFT_KINDS).toEqual(["tool_missing", "class_raised", "class_lowered", "spec_unreadable", "unregistered_tool"]);
    const good = versionOf(refsOf("notes.read_notes"), "ACTIVE", CATALOG);
    const broken: CapabilityVersionView = { ...good, spec: { nope: true } as never };
    const requests = reviewRequestsForDrift("tenant-a", computeDrift([skill(ID(1), "x", [broken])], CATALOG), { kind: "release_pipeline", ref: "service:release-1" }, "ev.capability-registry");
    expect(requests.map((r) => r.reason_code)).toEqual(["drift_detected"]);
  });
});

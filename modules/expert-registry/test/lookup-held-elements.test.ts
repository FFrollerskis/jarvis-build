import { describe, expect, it } from "vitest";
import { parseExpertPack } from "../src/expertise-adapter.ts";
import { pageOfSection, viewOfPack, type LookupSection, type LookupUnit, type PackView } from "../src/lookup-content.ts";
import { NOW, claim, draftPack, type Raw } from "./support/fixtures.ts";

/**
 * WP-EX1: holdes et omstridt punkt tilbake fra skymodellen, merkes også alt som hviler på påstandene i punktet beskyttet (prosedyrer, sjekklister, trær, eksempler, kjente usikkerheter og utledede påstander);
 * det som ikke hviler på dem, og kildene, står urørt. Predikatet etterligner skyskjermens to grunner til å si nei: beskyttet, eller følsom tekst.
 */
const cloudish = (u: LookupUnit): boolean => u.protected === false && !/diagnos/i.test(u.text);
const provenance = (ref: string): Raw => ({ claim_refs: [ref], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global" });
const tree = (id: string, ref: string): Raw => ({
  tree_id: id, title: "A tree", jurisdictions: ["GLOBAL"], as_of: "2026-11-01", root_node_id: "n-1",
  nodes: [{ node_id: "n-1", kind: "question", text: "Start.", branches: [{ when: { fact: "size", op: "exists", value: null }, next_node_id: "n-2" }], escalation: "none" }, { node_id: "n-2", kind: "outcome", text: "End.", branches: [], escalation: "none" }],
  ...provenance(ref)
});

/** c-001 og c-002 står i et omstridt punkt hvis forbehold nevner helse; c-004 er utledet av c-001; c-003 står utenfor. Hvert element finnes i en utgave som hviler på punktet og en som ikke gjør det. */
function view(): PackView {
  const d = draftPack();
  d["claims"] = [
    claim("c-001", { kind: "heuristic", statement: "Fee 500." }),
    claim("c-002", { kind: "heuristic", statement: "Fee 700." }),
    claim("c-003", { statement: "Fee goes to the registry." }),
    claim("c-004", { statement: "Fee is paid yearly.", evidence_refs: [], derived_from: ["c-001"] })
  ];
  d["procedures"] = [["p-held", "c-001"], ["p-free", "c-003"]].map(([id, ref]) => ({ procedure_id: id, title: "A procedure", purpose: "Price.", jurisdictions: ["GLOBAL"], as_of: "2026-11-01", preconditions: [], steps: [{ step_id: "s-1", text: "Do it.", claim_refs: [] }], ...provenance(ref!) }));
  d["checklists"] = [["k-held", "c-001"], ["k-free", "c-003"]].map(([id, ref]) => ({ checklist_id: id, title: "A list", items: [{ item_id: "i-1", text: "Check.", claim_refs: [] }], ...provenance(ref!) }));
  d["decision_trees"] = [tree("t-held", "c-001"), tree("t-free", "c-003")];
  d["examples"] = [["e-held", "c-001"], ["e-free", "c-003"]].map(([id, ref]) => ({ example_id: id, title: "An example", text: "A tier.", ...provenance(ref!) }));
  const unknown = (id: string, kind: string, over: Raw): Raw => ({ unknown_id: id, kind, description: "Public sources disagree.", jurisdictions: ["GLOBAL"], ...provenance("c-001"), ...over });
  d["known_unknowns"] = [
    unknown("u-dis", "disputed", { description: "Disagreement about a diagnosis.", claim_refs: ["c-001", "c-002"] }),
    unknown("u-held", "gap", {}),
    unknown("u-free", "gap", { claim_refs: ["c-003"] })
  ];
  d["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: [], from_version_id: null }];
  const parsed = parseExpertPack(d);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.violations.slice(0, 4)));
  const built = viewOfPack(parsed.pack, { now: NOW, company_ref: null, user_ref: "user:p", protected_channel: true });
  if (!built.ok) throw new Error(built.reason);
  return built.view;
}

/** Merket på hodeenhetene i en seksjon (medlemmene i en gruppe arver hodets merke). */
const marks = (section: LookupSection, safe?: (u: LookupUnit) => boolean) =>
  Object.fromEntries(pageOfSection(view(), { section, offset: 0, limit: 20 }, NOW, safe).units.filter((u) => u.part_of === undefined).map((u) => [u.ref, u.protected]));

describe("elementer som hviler på et holdt omstridt punkt merkes beskyttet", () => {
  it.each<[LookupSection, string[], string[]]>([
    ["claims", ["c-001", "c-002", "c-004"], ["c-003"]],
    ["procedures", ["p-held"], ["p-free"]],
    ["checklists", ["k-held"], ["k-free"]],
    ["decision_trees", ["t-held"], ["t-free"]],
    ["examples", ["e-held"], ["e-free"]],
    ["known_unknowns", ["u-dis", "u-held"], ["u-free"]]
  ])("%s: det som hviler på punktet, merkes; resten ikke, og uten predikatet merkes ingen", (section, held, free) => {
    const expected = Object.fromEntries([...held.map((ref) => [ref, true] as const), ...free.map((ref) => [ref, false] as const)]);
    expect(marks(section, cloudish)).toEqual(expected);
    expect(marks(section)).toEqual(Object.fromEntries(Object.keys(expected).map((ref) => [ref, false])));
  });

  it("kildene merkes ikke av et holdt punkt", () => {
    expect(marks("sources", cloudish)).toEqual({ "src-gov": false, "src-std": false });
  });
});

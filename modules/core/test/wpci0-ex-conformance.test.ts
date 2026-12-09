import { describe, expect, it } from "vitest";
import { CI_EVENT_CATALOG, parseCiEvent } from "@jarvis/contracts";
import { RECALL_REASONS } from "../../expertise/src/recall.ts";

/**
 * WP-CI0 K2 (konformitet mot EKSISTERENDE produsentkode): `ExpertVersionRecalled` (eier `ex.expert-registry`) har ingen produsentkontrakt ennå, men EX0ac har allerede ordforrådet for tilbakekallsårsaker (`RECALL_REASONS` i `modules/expertise`). Konsument-minimumet
 * skal LESE alle årsakene EX kan oppgi: et tilbakekall er et sikkerhetssignal, og en lukket liste i konsumenten ville avvist det (4 av EXs 6 årsaker var utenfor den første, plan-utledede listen). Testen leser EXs liste direkte, så en ny EX-årsak som
 * bryter formen (snake_case, høyst 64 tegn) feller den her, ikke i drift.
 */
const view = (reason: string): Record<string, unknown> => ({
  event_type: "ExpertVersionRecalled",
  schema_version: "1.0.0",
  scope: { tenant_id: "tenant-1", memory_space_id: "business" },
  payload_ref: "event:3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab",
  occurred_at: "2026-12-03T10:00:00.000Z",
  dedupe_key: "recall-1",
  expert_ref: "expert:ex-1",
  expert_version: "expert-version:1.0.0",
  recall_reason: reason
});

describe("ExpertVersionRecalled: konsument-minimumet leser alle tilbakekallsårsaker EX0ac kjenner", () => {
  it("EX har et ikke-tomt, frosset ordforråd (testen leser faktisk koden)", () => {
    expect(RECALL_REASONS.length).toBeGreaterThanOrEqual(6);
    expect(Object.isFrozen(RECALL_REASONS)).toBe(true);
    expect(new Set(RECALL_REASONS).size).toBe(RECALL_REASONS.length);
  });

  it("hver årsak i EX sitt ordforråd gir en gyldig visning (og årsaken kommer uendret ut)", () => {
    for (const reason of RECALL_REASONS) {
      const r = parseCiEvent("ExpertVersionRecalled", view(reason));
      expect(r.ok, `${reason}: ${JSON.stringify(r)}`).toBe(true);
      if (r.ok) expect(r.view["recall_reason"], reason).toBe(reason);
    }
  });

  it("selvtest: en årsak som ikke har kodeformen (stor bokstav, mellomrom, for lang) avvises, så testen ikke er vakuøs; en ny kode med riktig form godtas", () => {
    for (const bad of ["Security_Incident", "security incident", "x".repeat(65), ""]) expect(parseCiEvent("ExpertVersionRecalled", view(bad)).ok, bad).toBe(false);
    expect(parseCiEvent("ExpertVersionRecalled", view("en_ny_aarsak_fra_ex")).ok).toBe(true);
  });

  it("katalogen eier typen hos ex.expert-registry og læringslaget leser den (ci.recall-unlearning)", () => {
    const entry = CI_EVENT_CATALOG.find((e) => e.type === "ExpertVersionRecalled");
    expect(entry?.owner_component).toBe("ex.expert-registry");
    expect(entry?.consumers).toEqual(["ci.recall-unlearning"]);
  });
});

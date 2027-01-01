import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TASK_FAMILIES, TASK_FAMILY_IDS } from "@jarvis/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  ADMISSIBLE_TASK_FAMILIES,
  LIMITS,
  PORT_IDS,
  REQUIRED_ITEMS,
  finetuneAdmissionVerdict,
  type FinetuneAdmissionConfig,
  type FinetuneAdmissionVerdict,
  type FinetunePortId
} from "../../../ops/acceptance/finetune-admission.mjs";

/**
 * WP-FT (HF6 §23, CI36): ADGANGSPORTEN FOR FINJUSTERING. Ren sjekkliste: «ikke adgang» med mindre alle åtte porter har dokumentert evidens, og selv da bare «klar for eierens beslutning», aldri «start».
 * Ingenting her trener, velger leverandør eller aktiverer noe. Vaktene: standard er nekt, ukjent er aldri PASS, innsjekket config har ingen evidens og kan ikke løsne gulvet i koden.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const config = JSON.parse(readFileSync(join(ROOT, "config/learning/finetune-admission.json"), "utf8")) as FinetuneAdmissionConfig;
const PURE_MODULE = join(ROOT, "ops/acceptance/finetune-admission.mjs");
const CLI = join(ROOT, "ops/acceptance/finetune-admission-cli.mjs");

const NOW = new Date("2026-12-31T12:00:00.000Z");
const FAMILY = "conversation.turn";
const DAY = 86_400_000;
/** Et tidspunkt `daysBefore` dager før `now` (negativt tall = i framtiden). */
const at = (daysBefore: number, now: Date = NOW): string => new Date(now.getTime() - daysBefore * DAY).toISOString();

type Obj = Record<string, unknown>;
interface Evidence extends Obj {
  task_family: unknown;
  ports: Record<string, Obj>;
}

/** Komplett, syntetisk evidens for alle åtte porter (ingen persondata): det EINE tilfellet som skal gi adgang. */
function fullEvidence(now: Date = NOW, family: string = FAMILY): Evidence {
  const base = (id: FinetunePortId): Obj => ({ status: "PASS", ref: `evidence/ft/${id}`, observed_at: at(1, now), covered: [...REQUIRED_ITEMS[id]] });
  return {
    task_family: family,
    ports: {
      value: { ...base("value"), effect_metric: "oppgaveløsningsrate", effect_value: 0.12 },
      plateau: {
        ...base("plateau"),
        periods: [
          { from: at(80, now), to: at(60, now), score: 0.812 },
          { from: at(40, now), to: at(20, now), score: 0.818 }
        ]
      },
      dataset: {
        ...base("dataset"),
        splits: { train: 1000, validation: 200, holdout: 200 },
        overlap: { train_validation: 0, train_holdout: 0, validation_holdout: 0 },
        personal_or_tenant_data: false
      },
      rights_privacy: base("rights_privacy"),
      economics: base("economics"),
      security: base("security"),
      lifecycle: base("lifecycle"),
      exit_criterion: { ...base("exit_criterion"), metric: "oppgaveløsningsrate", direction: "higher_is_better", system_only_baseline: 0.81, target: 0.85, measured_on: "holdout" }
    }
  };
}

const review = (ref = "evidence/ft/review-personvern"): Obj => ({ status: "PASS", ref, observed_at: at(1) });
const verdict = (evidence: unknown, family: unknown = FAMILY, cfg: unknown = config, now: unknown = NOW): FinetuneAdmissionVerdict => finetuneAdmissionVerdict(family, evidence, cfg, now as Date);
const codes = (v: FinetuneAdmissionVerdict): string[] => v.missing.map((m) => `${m.id}:${m.code}`);
const port = (e: Evidence, id: string): Obj => {
  const p = e.ports[id];
  if (p === undefined) throw new Error(`fixturen mangler porten ${id}`);
  return p;
};
/** Full evidens, endret av `fn`, og dommen over den. */
const changed = (fn: (e: Evidence) => void, family: unknown = FAMILY): FinetuneAdmissionVerdict => {
  const e = fullEvidence();
  fn(e);
  return verdict(e, family);
};
const expectDenied = (v: FinetuneAdmissionVerdict, expected: string[], label = ""): void => {
  expect(v.admissible, label).toBe(false);
  expect(v.activation_decision, label).toBe(false);
  expect(v.owner_decision_required, label).toBe(true);
  expect(codes(v), label).toEqual(expected);
};

describe("adgang krever alle åtte porter (HF6 §23)", () => {
  it("full, gyldig evidens: klar for eierens beslutning; aktivering er likevel alltid av, og eierbeslutning kreves", () => {
    const v = verdict(fullEvidence());
    expect(v.missing).toEqual([]);
    expect(v.admissible).toBe(true);
    expect(v.activation_decision).toBe(false);
    expect(v.owner_decision_required).toBe(true);
    expect(v.message_no).toContain("klar for eierens beslutning");
    expect(v.message_no).toContain("ingenting er startet, trent eller aktivert");
    expect(v.message_no).toContain("systemløsningen");
    expect(v.message_no, "billigere alternativ").toContain("nyere basemodell");
    expect(verdict({ task_family: FAMILY, ports: {} }).message_no, "avslag").toContain("nyere basemodell");
  });

  it("tom eller ugyldig evidens: ikke adgang, og alle åtte porter står som manglende", () => {
    const allMissing = [...PORT_IDS.map((id) => `${id}:port_missing`), "privacy_security_review:review_missing"];
    expectDenied(verdict({ task_family: FAMILY, ports: {} }), allMissing);
    for (const [name, bad] of [["undefined", undefined], ["null", null], ["tekst", "PASS"], ["tall", 7], ["matrise", []], ["tomt objekt", {}]] as const) {
      const v = verdict(bad);
      expect(v.admissible, name).toBe(false);
      for (const id of PORT_IDS) expect(codes(v), `${name} ${id}`).toContain(`${id}:port_missing`);
      if (name !== "tomt objekt") expect(codes(v), name).toContain("evidence:evidence_invalid");
    }
    for (const bad of ["PASS", 7, null, [], new Date()]) {
      const v = verdict({ task_family: FAMILY, ports: bad });
      expect(v.admissible, String(bad)).toBe(false);
      expect(codes(v), String(bad)).toContain("ports:ports_invalid");
    }
  });

  it("hver port utelatt ALENE gir ikke adgang, og bare den porten står i listen", () => {
    for (const id of PORT_IDS) {
      const v = changed((e) => {
        delete e.ports[id];
      });
      // Uten datasett-porten er persondata UKJENT, og da kreves også en egen review.
      expectDenied(v, id === "dataset" ? ["dataset:port_missing", "privacy_security_review:review_missing"] : [`${id}:port_missing`], id);
      expect(v.message_no, id).toContain(`Mangler: ${id}`);
    }
  });

  it("bare eksakt «PASS» teller: pass, true, 1 og alt annet er ikke oppfylt, i hver port", () => {
    for (const id of PORT_IDS) {
      for (const bad of ["pass", "Pass", "PASS ", "OK", "PASSED", true, 1, 0, null, undefined, ["PASS"], { status: "PASS" }]) {
        const v = changed((e) => {
          port(e, id)["status"] = bad;
        });
        expectDenied(v, [`${id}:not_pass`], `${id} ${JSON.stringify(bad) ?? "undefined"}`);
      }
    }
  });

  it("hver PASS trenger en evidensreferanse: manglende, tom, for kort, med mellomrom, @, ? eller = avvises; repo-stier og id-er godtas", () => {
    for (const id of PORT_IDS) {
      for (const bad of [undefined, "", "ab", " evidence/ft/x", "evidence ft x", "ref@x", "kjøring?t=1", "a=b=c", "a".repeat(201), 7, true]) {
        const v = changed((e) => {
          port(e, id)["ref"] = bad;
        });
        expectDenied(v, [`${id}:ref_invalid`], `${id} ${String(bad).slice(0, 20)}`);
      }
    }
    for (const ok of ["abc", "docs/eval/2026-12.md", "eval:run-17", "PR#412", "a".repeat(200)]) {
      const v = changed((e) => {
        port(e, "value")["ref"] = ok;
      });
      expect(v.admissible, ok).toBe(true);
    }
  });

  it("plassholdere er ikke evidens, verken i en port eller i reviewen: TBD, TBA, TODO, n/a, none, pending og xxx uansett skrivemåte", () => {
    for (const placeholder of ["TBD", "tbd", "TBA", "tba", "ToDo", "todo#1", "n/a", "N/A", "n//a", "n/a.", "none", "None:", "pending", "PENDING:", "xxx", "XXXX", "tbd/"]) {
      for (const id of PORT_IDS) {
        const v = changed((e) => {
          port(e, id)["ref"] = placeholder;
        });
        expectDenied(v, [`${id}:ref_invalid`], `${id} ${placeholder}`);
      }
      const reviewed = changed((e) => {
        e["privacy_security_review"] = review(placeholder);
      });
      expectDenied(reviewed, ["privacy_security_review:ref_invalid"], `review ${placeholder}`);
    }
    for (const ok of ["docs/todo-liste.md", "nonet-17", "xxxl/eval", "tbd-avklart"]) {
      const v = changed((e) => {
        port(e, "value")["ref"] = ok;
      });
      expect(v.admissible, ok).toBe(true);
    }
  });

  it("`..`-segmenter avvises i en referanse (samme dokument kan ikke skrives som en omvei); to punktum inne i et navn er greit", () => {
    for (const detour of ["evidence/ft/x/../security", "evidence/..", "a/../b", "evidence/ft/x/..#/security"]) {
      for (const id of PORT_IDS) {
        const v = changed((e) => {
          port(e, id)["ref"] = detour;
        });
        expectDenied(v, [`${id}:ref_invalid`], `${id} ${detour}`);
      }
      const reviewed = changed((e) => {
        e["privacy_security_review"] = review(detour);
      });
      expectDenied(reviewed, ["privacy_security_review:ref_invalid"], `review ${detour}`);
    }
    for (const ok of ["compare/main..feature", "docs/v1..2.md", "a.../b"]) {
      const v = changed((e) => {
        port(e, "value")["ref"] = ok;
      });
      expect(v.admissible, ok).toBe(true);
    }
  });
});

describe("ferskhet: foreldet, framtidig og ugyldig observed_at", () => {
  it("eldre enn maks alder og i framtiden avvises i hver port; grensen på nøyaktig 90 dager er innenfor", () => {
    for (const id of PORT_IDS) {
      const stale = changed((e) => {
        port(e, id)["observed_at"] = at(91);
      });
      // Plateauet kan ikke ha perioder som slutter etter observasjonstidspunktet: den sjekken slår også ut her.
      expectDenied(stale, id === "plateau" ? ["plateau:observed_at_stale", "plateau:period_after_observation"] : [`${id}:observed_at_stale`], id);
      const future = changed((e) => {
        port(e, id)["observed_at"] = at(-1);
      });
      expectDenied(future, [`${id}:observed_at_future`], id);
      if (id !== "plateau") {
        const edge = changed((e) => {
          port(e, id)["observed_at"] = at(90);
        });
        expect(edge.admissible, `${id} 90 dager`).toBe(true);
        const past = changed((e) => {
          port(e, id)["observed_at"] = new Date(NOW.getTime() - 90 * DAY - 1).toISOString();
        });
        expectDenied(past, [`${id}:observed_at_stale`], `${id} 90 dager + 1 ms`);
        const now = changed((e) => {
          port(e, id)["observed_at"] = at(0);
        });
        expect(now.admissible, `${id} akkurat nå`).toBe(true);
      }
    }
  });

  it("observed_at må være et strengt ISO-tidspunkt med tidssone: datoer uten tid, umulige datoer og tall avvises", () => {
    const bad = [
      "2026-12-30", "2026-12-30T10:00:00", "2026-02-30T10:00:00Z", "2026-13-01T10:00:00Z", "2026-00-10T10:00:00Z", "2026-12-00T10:00:00Z", "2026-12-30T24:00:00Z",
      "2026-12-30T10:60:00Z", "2026-12-30T10:00:60Z", "2026-12-30T10:00:00+99:00", "2026-12-30T10:00:00+02:60", "ikke en dato", "", " 2026-12-30T10:00:00Z", "2026-12-30T10:00:00Z ",
      1_767_000_000_000, null, undefined, {}
    ];
    for (const value of bad) {
      const v = changed((e) => {
        port(e, "value")["observed_at"] = value;
      });
      expectDenied(v, ["value:observed_at_invalid"], JSON.stringify(value) ?? "undefined");
    }
    for (const ok of ["2026-12-30T10:00:00Z", "2026-12-30T10:00:00.5Z", "2026-12-30T10:00:00+02:00", "2026-12-30T10:00:00-05:30", "2024-02-29T10:00:00Z"]) {
      const v = changed((e) => {
        port(e, "value")["observed_at"] = ok;
      });
      expect(v.admissible || codes(v)[0] === "value:observed_at_stale", ok).toBe(true);
    }
  });

  it("tidssone-offset regnes inn: 13:00+01:00 er nå, 13:00Z er framtid", () => {
    const sameInstant = changed((e) => {
      port(e, "value")["observed_at"] = "2026-12-31T13:00:00+01:00";
    });
    expect(sameInstant.admissible).toBe(true);
    const later = changed((e) => {
      port(e, "value")["observed_at"] = "2026-12-31T13:00:00Z";
    });
    expectDenied(later, ["value:observed_at_future"]);
    const behind = changed((e) => {
      port(e, "value")["observed_at"] = "2026-12-31T07:00:00-05:00";
    });
    expect(behind.admissible).toBe(true);
    const ahead = changed((e) => {
      port(e, "value")["observed_at"] = "2026-12-31T12:00:01+00:00";
    });
    expectDenied(ahead, ["value:observed_at_future"]);
    // Negativt offset legges TIL (12:00:01Z og 12:15Z, begge etter `now`), og minuttene i offsetet teller.
    for (const later of ["2026-12-31T07:00:01-05:00", "2026-12-31T06:45:00-05:30"]) {
      const v = changed((e) => {
        port(e, "value")["observed_at"] = later;
      });
      expectDenied(v, ["value:observed_at_future"], later);
    }
  });

  it("brøkdeler av sekund leses som brøkdeler: «.5» er et halvt sekund, ikke fem millisekunder", () => {
    const e = fullEvidence();
    port(e, "value")["observed_at"] = "2026-12-31T12:00:00.5Z";
    expectDenied(verdict(e, FAMILY, config, new Date(NOW.getTime() + 100)), ["value:observed_at_future"]);
    expect(verdict(e, FAMILY, config, new Date(NOW.getTime() + 500)).admissible).toBe(true);
  });

  it("klokken er en parameter: ugyldig eller manglende `now` gir ikke adgang", () => {
    for (const [name, now] of [["ugyldig dato", new Date("x")], ["tekst", "2026-12-31T12:00:00Z"], ["tall", NOW.getTime()], ["null", null], ["undefined", undefined]] as const) {
      // Direkte kall: hjelperens standardverdier ville ellers fylt inn en klokke for `undefined`.
      const v = finetuneAdmissionVerdict(FAMILY, fullEvidence(), config, now as unknown as Date);
      expectDenied(v, ["input:now_invalid"], name);
    }
    const later = verdict(fullEvidence(), FAMILY, config, new Date(NOW.getTime() + 200 * DAY));
    expect(later.admissible).toBe(false);
    // Uten en gyldig klokke vurderes ingen port: bare klokkefeilen står, ikke åtte «porten mangler».
    expectDenied(finetuneAdmissionVerdict(FAMILY, { task_family: FAMILY, ports: {} }, config, new Date("x")), ["input:now_invalid"]);
  });
});

describe("value: høyverdi oppgavefamilie med målt effekt", () => {
  it("målt effekt må ha en metrikk og et positivt, endelig tall", () => {
    for (const bad of [{ effect_metric: "" }, { effect_metric: undefined }, { effect_metric: 7 }, { effect_metric: " rate" }, { effect_value: 0 }, { effect_value: -0.1 }, { effect_value: Number.NaN }, { effect_value: Number.POSITIVE_INFINITY }, { effect_value: "0.12" }, { effect_value: undefined }]) {
      const v = changed((e) => {
        Object.assign(port(e, "value"), bad);
      });
      expectDenied(v, ["value:effect_invalid"], JSON.stringify(bad));
    }
  });

  it("alle tre kravpunktene må være dekket: høy verdi, stabil frekvens og målt effekt", () => {
    expect([...REQUIRED_ITEMS.value]).toEqual(["high_value_task_family", "stable_frequency", "measured_effect"]);
    for (const item of REQUIRED_ITEMS.value) {
      const v = changed((e) => {
        port(e, "value")["covered"] = REQUIRED_ITEMS.value.filter((x) => x !== item);
      });
      expectDenied(v, ["value:item_missing"], item);
      expect(v.missing[0]?.label_no).toContain(item);
    }
  });

  it("`covered` må være en liste med kjente punkter", () => {
    for (const bad of [undefined, null, "high_value_task_family", { 0: "high_value_task_family" }, [1, 2], ["high_value_task_family", "measured_effect", 3]]) {
      const v = changed((e) => {
        port(e, "value")["covered"] = bad;
      });
      expectDenied(v, ["value:covered_invalid"], JSON.stringify(bad) ?? "undefined");
    }
    const extra = changed((e) => {
      port(e, "value")["covered"] = [...REQUIRED_ITEMS.value, "noe_annet"];
    });
    expectDenied(extra, ["value:item_unknown"]);
    const duplicated = changed((e) => {
      port(e, "value")["covered"] = ["high_value_task_family", ...REQUIRED_ITEMS.value];
    });
    expect(duplicated.admissible).toBe(true);
  });
});

describe("plateau: systemløsningene er forsøkt og resultatet har flatet ut", () => {
  const periods = (list: unknown): FinetuneAdmissionVerdict =>
    changed((e) => {
      port(e, "plateau")["periods"] = list;
    });
  const p = (fromAgo: number, toAgo: number, score: unknown = 0.81): Obj => ({ from: at(fromAgo), to: at(toAgo), score });

  it("retrieval, kontekst, skills, verktøy, prompt og routing må alle være forsøkt", () => {
    expect([...REQUIRED_ITEMS.plateau]).toEqual(["retrieval", "context", "skills", "tools", "prompt", "routing"]);
    for (const item of REQUIRED_ITEMS.plateau) {
      const v = changed((e) => {
        port(e, "plateau")["covered"] = REQUIRED_ITEMS.plateau.filter((x) => x !== item);
      });
      expectDenied(v, ["plateau:item_missing"], item);
    }
  });

  it("minst to eval-perioder kreves: null, én eller ingen liste er ikke nok", () => {
    for (const [name, list] of [["ingen", []], ["en", [p(40, 20)]], ["ikke liste", "p1,p2"], ["objekt", { 0: p(80, 60), 1: p(40, 20) }], ["mangler", undefined]] as const) {
      expectDenied(periods(list), ["plateau:periods_too_few"], name);
    }
  });

  it("periodene må være adskilte og ikke overlappende (heller ikke i endepunktet), uansett rekkefølge i listen", () => {
    expectDenied(periods([p(80, 40), p(50, 20)]), ["plateau:periods_overlap"], "overlapp");
    expectDenied(periods([p(80, 40), p(40, 20)]), ["plateau:periods_overlap"], "felles endepunkt");
    expectDenied(periods([p(80, 20), p(60, 40)]), ["plateau:periods_overlap"], "en periode inne i en annen");
    expectDenied(periods([p(40, 20), p(40, 20)]), ["plateau:periods_overlap"], "samme periode to ganger");
    expectDenied(periods([p(80, 60), p(40, 20), p(30, 10)]), ["plateau:periods_overlap"], "den tredje overlapper den andre");
    expectDenied(periods([p(40, 20), p(80, 30)]), ["plateau:periods_overlap"], "feil rekkefølge og overlapp");
    expect(periods([p(40, 20), p(80, 60)]).admissible).toBe(true);
    expect(periods([p(80, 60), p(59, 40), p(39, 20)]).admissible).toBe(true);
  });

  it("hver periode må ha gyldig start, slutt (etter start) og en score mellom 0 og 1, og ingen andre felt", () => {
    for (const [name, bad] of [
      ["start lik slutt", p(20, 20)], ["start etter slutt", p(10, 20)], ["ikke dato", { from: "x", to: at(20), score: 0.8 }], ["mangler slutt", { from: at(40), score: 0.8 }],
      ["score over 1", p(40, 20, 1.01)], ["score under 0", p(40, 20, -0.01)], ["score NaN", p(40, 20, Number.NaN)], ["score tekst", p(40, 20, "0.8")], ["score mangler", { from: at(40), to: at(20) }],
      ["ekstra felt", { ...p(40, 20), note: "x" }], ["ikke objekt", 7], ["null", null]
    ] as const) {
      expectDenied(periods([p(80, 60), bad]), ["plateau:period_invalid"], name);
    }
  });

  it("en periode på under 7 dager er ingen evalueringsperiode: nøyaktig 7 dager er nok", () => {
    expect(periods([p(80, 73), p(40, 33)]).admissible).toBe(true);
    expectDenied(periods([p(80, 73), { from: at(40), to: new Date(Date.parse(at(33)) - 1).toISOString(), score: 0.81 }]), ["plateau:period_too_short"], "7 dager minus 1 ms");
    expectDenied(periods([p(80, 60), p(21, 20)]), ["plateau:period_too_short"], "én dag");
  });

  it("en periode kan ikke slutte etter observasjonstidspunktet, og den siste perioden må selv være fersk", () => {
    expectDenied(periods([p(80, 60), p(40, 0)]), ["plateau:period_after_observation"], "slutter etter observed_at (i går)");
    expectDenied(periods([p(40, 20), p(10, -1)]), ["plateau:period_after_observation"], "slutter i framtiden");
    expect(periods([p(80, 60), p(40, 1)]).admissible, "slutter akkurat når observed_at er").toBe(true);
    expectDenied(periods([p(200, 150), p(140, 100)]), ["plateau:periods_stale"], "gamle perioder, fersk observed_at");
    expect(periods([p(150, 130), p(110, 90)]).admissible, "siste periode slutter for nøyaktig 90 dager siden").toBe(true);
    expectDenied(periods([p(150, 130), { from: at(110), to: new Date(NOW.getTime() - 90 * DAY - 1).toISOString(), score: 0.81 }]), ["plateau:periods_stale"], "90 dager + 1 ms");
  });

  it("flatet ut: høyeste minus laveste score er høyst 0,02; klatring og fall innenfor det er platå, over feller, og toppen midt i teller", () => {
    expect(periods([p(100, 90, 0.8), p(80, 60, 0.81), p(40, 20, 0.82)]).admissible, "jevn klatring på 0,02 totalt (trend vurderes ikke)").toBe(true);
    expect(periods([p(80, 60, 0.82), p(40, 20, 0.805)]).admissible, "fall på 0,015").toBe(true);
    expectDenied(periods([p(100, 90, 0.8), p(80, 60, 0.9), p(40, 20, 0.8)]), ["plateau:not_flat"], "topp midt i");
    expectDenied(periods([p(80, 60, 0.8), p(40, 20, 0.82003)]), ["plateau:not_flat"], "0,02003 er over 0,02");
    expectDenied(periods([p(80, 60, 0.7), p(40, 20, 0.8)]), ["plateau:not_flat"], "tydelig stigning");
    expectDenied(periods([p(100, 90, 0.7), p(80, 60, 0.715), p(40, 20, 0.73)]), ["plateau:not_flat"], "små skritt, men 0,03 totalt");
    expectDenied(periods([p(80, 60, 0.82), p(40, 20, 0.7)]), ["plateau:not_flat"], "fall er ikke platå");
    expect(periods([p(80, 60, 0.71), p(40, 20, 0.73)]).admissible, "nøyaktig 0,02 (flyttall)").toBe(true);
    expectDenied(periods([p(80, 60, 0.71), p(40, 20, 0.7301)]), ["plateau:not_flat"], "over 0,02");
    expect(periods([p(80, 60, 0.5), p(40, 20, 0.5)]).admissible).toBe(true);
    expect(periods([p(80, 60, 0), p(40, 20, 0.02)]).admissible).toBe(true);
    expect(periods([p(80, 60, 0.98), p(40, 20, 1)]).admissible).toBe(true);
  });

  it("den siste perioden er den som slutter sist, ikke den som står sist etter start", () => {
    expectDenied(periods([p(80, 0), p(60, 40)]), ["plateau:periods_overlap", "plateau:period_after_observation"], "den lange perioden slutter etter observed_at");
  });

  it("høyst 100 perioder; en lengre liste er ugyldig og gir aldri et kast", () => {
    // n adskilte perioder på 7 dager bakover i tid, den nyeste slutter for 2 dager siden.
    const many = (n: number): Obj[] => Array.from({ length: n }, (_, k) => p(9 + k * 8, 2 + k * 8));
    expect(periods(many(100)).admissible).toBe(true);
    expectDenied(periods(many(101)), ["plateau:period_invalid"], "101");
    expectDenied(periods(Array.from({ length: 200_000 }, () => p(40, 20))), ["plateau:period_invalid"], "200 000");
  });
});

describe("dataset: dedupet, avgrenset, og uten overlapp mellom train, validation og skjult holdout", () => {
  const data = (patch: Obj): FinetuneAdmissionVerdict =>
    changed((e) => {
      Object.assign(port(e, "dataset"), patch);
    });

  it("alle tre splitter må finnes med et positivt heltall", () => {
    for (const bad of [undefined, null, [], { train: 1000, validation: 200 }, { train: 1000, validation: 200, holdout: 0 }, { train: 1000, validation: 200, holdout: -5 }, { train: 1000, validation: 200, holdout: 1.5 }, { train: 1000, validation: 200, holdout: "200" }, { train: 1000, validation: 200, holdout: Number.NaN }, { train: 1000, validation: 200, holdout: 2 ** 53 }, { train: 1000, validation: 200, holdout: 200, test: 5 }]) {
      expectDenied(data({ splits: bad }), ["dataset:splits_invalid"], JSON.stringify(bad) ?? "undefined");
    }
  });

  it("overlapp mellom hvert par må være målt til nøyaktig 0", () => {
    const zero = { train_validation: 0, train_holdout: 0, validation_holdout: 0 };
    for (const pair of Object.keys(zero)) {
      expectDenied(data({ overlap: { ...zero, [pair]: 1 } }), ["dataset:splits_overlap"], `${pair} = 1`);
      expectDenied(data({ overlap: { ...zero, [pair]: "0" } }), ["dataset:splits_overlap"], `${pair} = "0"`);
      expectDenied(data({ overlap: { ...zero, [pair]: null } }), ["dataset:splits_overlap"], `${pair} = null`);
      const { [pair as keyof typeof zero]: _drop, ...rest } = zero;
      void _drop;
      expectDenied(data({ overlap: rest }), ["dataset:splits_overlap"], `${pair} mangler`);
    }
    for (const bad of [undefined, null, [], { ...zero, ekstra: 0 }]) expectDenied(data({ overlap: bad }), ["dataset:splits_overlap"], JSON.stringify(bad) ?? "undefined");
  });

  it("dedupet, avgrenset, skjult holdout, nok gode eksempler og begrenset innhold holdt utenfor må alle være dekket", () => {
    expect([...REQUIRED_ITEMS.dataset]).toEqual(["deduplicated", "bounded", "holdout_hidden", "sufficient_quality_examples", "restricted_data_excluded"]);
    for (const item of REQUIRED_ITEMS.dataset) expectDenied(data({ covered: REQUIRED_ITEMS.dataset.filter((x) => x !== item) }), ["dataset:item_missing"], item);
  });
});

describe("rights_privacy, economics, security og lifecycle: hvert kravpunkt teller", () => {
  it("de pinnede kravpunktene", () => {
    expect([...REQUIRED_ITEMS.rights_privacy]).toEqual(["usage_rights", "legal_basis", "retention", "deletion", "cross_tenant_test"]);
    expect([...REQUIRED_ITEMS.economics]).toEqual(["system_solution_cost", "finetune_cost", "benefit_estimate", "favourable_over_system_solution"]);
    expect([...REQUIRED_ITEMS.security]).toEqual(["poisoning", "memorization", "injection", "model_supply_chain"]);
    expect([...REQUIRED_ITEMS.lifecycle]).toEqual(["model_registry", "versioning", "rollback", "vendor_hardware_plan", "sunset_plan"]);
  });

  it("fjernes ett kravpunkt i en port, er det ikke adgang (alle punkter i alle porter)", () => {
    for (const id of PORT_IDS) {
      expect(REQUIRED_ITEMS[id].length, id).toBeGreaterThan(0);
      for (const item of REQUIRED_ITEMS[id]) {
        const v = changed((e) => {
          port(e, id)["covered"] = REQUIRED_ITEMS[id].filter((x) => x !== item);
        });
        expectDenied(v, [`${id}:item_missing`], `${id}/${item}`);
      }
      const none = changed((e) => {
        port(e, id)["covered"] = [];
      });
      expect(codes(none), id).toEqual(REQUIRED_ITEMS[id].map(() => `${id}:item_missing`));
    }
  });
});

describe("persondata og tenantdata (ukjent regnes som JA): egen personvern-/sikkerhetsreview", () => {
  const flagged = (value: unknown, withReview: unknown | "uten"): FinetuneAdmissionVerdict =>
    changed((e) => {
      if (value === "mangler") delete port(e, "dataset")["personal_or_tenant_data"];
      else port(e, "dataset")["personal_or_tenant_data"] = value;
      if (withReview !== "uten") e["privacy_security_review"] = withReview;
    });

  it("alt annet enn eksakt false krever review: true, mangler, «false», 0, null og «no»", () => {
    for (const value of [true, "mangler", "false", 0, null, "no", {}]) {
      expectDenied(flagged(value, "uten"), ["privacy_security_review:review_missing"], JSON.stringify(value));
      expect(flagged(value, review()).admissible, `${JSON.stringify(value)} med review`).toBe(true);
    }
    expect(flagged(false, "uten").admissible).toBe(true);
  });

  it("reviewen må selv være eksakt PASS, ha egen referanse og være fersk", () => {
    const bad: Array<[string, unknown, string]> = [
      ["pass", { ...review(), status: "pass" }, "not_pass"],
      ["true", { ...review(), status: true }, "not_pass"],
      ["uten referanse", { status: "PASS", observed_at: at(1) }, "ref_invalid"],
      ["foreldet", { ...review(), observed_at: at(91) }, "observed_at_stale"],
      ["framtid", { ...review(), observed_at: at(-1) }, "observed_at_future"],
      ["uten tid", { status: "PASS", ref: "evidence/ft/review" }, "observed_at_invalid"]
    ];
    for (const [name, value, code] of bad) expectDenied(flagged(true, value), [`privacy_security_review:${code}`], name);
    for (const [name, value] of [["ikke objekt", "PASS"], ["null", null], ["matrise", ["PASS"]], ["ekstra felt", { ...review(), covered: [] }]] as const) {
      expectDenied(flagged(true, value), ["privacy_security_review:review_invalid"], name);
    }
  });

  it("reviewen kan ikke være en av portenes egne referanser (den er en EGEN vurdering)", () => {
    for (const id of PORT_IDS) expectDenied(flagged(true, review(`evidence/ft/${id}`)), ["privacy_security_review:review_ref_reused"], id);
    // En ikke bestått review meldes bare som ikke bestått.
    expectDenied(flagged(true, { ...review("evidence/ft/security"), status: "FAIL" }), ["privacy_security_review:not_pass"]);
  });

  it("samme dokument skrevet annerledes er fortsatt samme referanse: store bokstaver, skråstreker, «./» og anker etter en sti", () => {
    for (const same of ["Evidence/FT/Security", "evidence/ft/security/", "evidence/ft//security", "evidence/ft/./security", "evidence/ft/security#1", "EVIDENCE/ft/security#konklusjon"]) {
      expectDenied(flagged(true, review(same)), ["privacy_security_review:review_ref_reused"], same);
    }
    expect(flagged(true, review("evidence/ft/security-review")).admissible).toBe(true);
    const pair = (portRef: string, reviewRef: string): FinetuneAdmissionVerdict =>
      changed((e) => {
        port(e, "security")["ref"] = portRef;
        port(e, "dataset")["personal_or_tenant_data"] = true;
        e["privacy_security_review"] = review(reviewRef);
      });
    expectDenied(pair("docs/ft.md#tiltak", "docs/ft.md#review"), ["privacy_security_review:review_ref_reused"], "to anker i samme fil");
    expectDenied(pair("PR#412", "pr#412"), ["privacy_security_review:review_ref_reused"], "samme nummer");
    for (const same of ["PR#412/", "PR#412#", "PR#412#/", "PR/#412", "PR##412"]) {
      expectDenied(pair("PR#412", same), ["privacy_security_review:review_ref_reused"], same);
    }
    expectDenied(pair("evidence/ft/security", "evidence/ft/security#"), ["privacy_security_review:review_ref_reused"], "tomt anker");
    expectDenied(pair("review.md#a", "review.md#b"), ["privacy_security_review:review_ref_reused"], "to anker i samme filnavn uten sti");
    expect(pair("PR#412", "PR#500").admissible, "i «PR#412» er nummeret selve referansen").toBe(true);
  });

  it("en oppgitt, men ikke bestått review feller også når datasettet sier at det ikke har persondata", () => {
    expectDenied(flagged(false, { ...review(), status: "FAIL" }), ["privacy_security_review:not_pass"]);
    expect(flagged(false, review()).admissible).toBe(true);
  });

  it("persondata uten sletting gir ikke adgang, heller ikke med review", () => {
    const v = changed((e) => {
      port(e, "dataset")["personal_or_tenant_data"] = true;
      port(e, "rights_privacy")["covered"] = REQUIRED_ITEMS.rights_privacy.filter((x) => x !== "deletion");
      e["privacy_security_review"] = review();
    });
    expectDenied(v, ["rights_privacy:item_missing"]);
    expect(v.missing[0]?.label_no).toContain("deletion");
  });
});

describe("exit_criterion: definert og målbart før pilot, slår system-only-baseline på holdout", () => {
  const exit = (patch: Obj): FinetuneAdmissionVerdict =>
    changed((e) => {
      Object.assign(port(e, "exit_criterion"), patch);
    });

  it("metrikk, retning, baseline og mål må være målbare tall", () => {
    for (const bad of [{ metric: "" }, { metric: undefined }, { direction: "up" }, { direction: undefined }, { system_only_baseline: undefined }, { system_only_baseline: "0.81" }, { system_only_baseline: Number.NaN }, { target: undefined }, { target: Number.POSITIVE_INFINITY }]) {
      expectDenied(exit(bad), ["exit_criterion:criterion_invalid"], JSON.stringify(bad));
    }
  });

  it("målet må være strengt bedre enn system-only-baseline i riktig retning", () => {
    expectDenied(exit({ target: 0.81 }), ["exit_criterion:target_not_better"], "lik baseline");
    expectDenied(exit({ target: 0.8 }), ["exit_criterion:target_not_better"], "verre, høyere er bedre");
    expectDenied(exit({ direction: "lower_is_better", system_only_baseline: 0.2, target: 0.2 }), ["exit_criterion:target_not_better"], "lik, lavere er bedre");
    expectDenied(exit({ direction: "lower_is_better", system_only_baseline: 0.2, target: 0.3 }), ["exit_criterion:target_not_better"], "verre, lavere er bedre");
    expect(exit({ direction: "lower_is_better", system_only_baseline: 0.2, target: 0.1 }).admissible).toBe(true);
  });

  it("baselinen må være målt på skjult holdout", () => {
    for (const bad of ["validation", "train", "Holdout", "holdout ", undefined, true]) expectDenied(exit({ measured_on: bad }), ["exit_criterion:not_on_holdout"], JSON.stringify(bad) ?? "undefined");
  });

  it("definert før pilot og «ingen kritisk regresjon» må begge være dekket", () => {
    expect([...REQUIRED_ITEMS.exit_criterion]).toEqual(["defined_before_pilot", "no_critical_regression"]);
    for (const item of REQUIRED_ITEMS.exit_criterion) expectDenied(exit({ covered: REQUIRED_ITEMS.exit_criterion.filter((x) => x !== item) }), ["exit_criterion:item_missing"], item);
  });
});

describe("ukjent er nekt: oppgavefamilie, port-id, felt og prototype", () => {
  it("bare læringsberettigede oppgavefamilier i kontrakten kan få adgang (paritet mot TASK_FAMILIES)", () => {
    const eligible = TASK_FAMILIES.filter((f) => f.learning_eligible).map((f) => f.id);
    expect([...ADMISSIBLE_TASK_FAMILIES]).toEqual(eligible);
    for (const id of TASK_FAMILY_IDS) {
      const v = verdict(fullEvidence(NOW, id), id);
      expect(v.admissible, id).toBe(eligible.includes(id));
      if (!eligible.includes(id)) expectDenied(v, ["task_family:family_not_admissible"], id);
    }
  });

  it("UNKNOWN, ukjent og feiltypet oppgavefamilie gir ikke adgang", () => {
    for (const bad of ["UNKNOWN", "x", "", "conversation.turn ", "Conversation.turn", "__proto__", "constructor", null, undefined, 5, ["conversation.turn"]]) {
      const v = finetuneAdmissionVerdict(bad, fullEvidence(NOW, bad as string), config, NOW);
      expect(v.admissible, JSON.stringify(bad) ?? "undefined").toBe(false);
      expect(codes(v), JSON.stringify(bad) ?? "undefined").toContain("task_family:family_not_admissible");
    }
  });

  it("evidensen er bundet til én oppgavefamilie: en annen eller manglende familie i evidensen avvises", () => {
    for (const other of ["agent.readonly", undefined, null, "conversation.turn "]) {
      const v = changed((e) => {
        e.task_family = other;
      });
      expectDenied(v, ["task_family:family_mismatch"], JSON.stringify(other) ?? "undefined");
    }
  });

  it("ukjent port-id og ukjente felt feller: en skrivefeil kan aldri gi et stille hull", () => {
    const typo = changed((e) => {
      e.ports["plataeu"] = { ...port(e, "plateau") };
    });
    expectDenied(typo, ["ports:unknown_port"]);
    const smuggled = changed((e) => {
      Object.defineProperty(e.ports, "__proto__", { value: { status: "PASS" }, enumerable: true, configurable: true, writable: true });
    });
    expectDenied(smuggled, ["ports:unknown_port"]);
    const parsed = JSON.parse(JSON.stringify(fullEvidence()).replace('"ports":{', '"ports":{"__proto__":{"status":"PASS"},')) as unknown;
    expectDenied(verdict(parsed), ["ports:unknown_port"], "__proto__ fra JSON.parse");
    const top = changed((e) => {
      e["kommentar"] = "fri tekst";
    });
    expectDenied(top, ["evidence:unknown_field"]);
    for (const id of PORT_IDS) {
      const v = changed((e) => {
        port(e, id)["note"] = "fri tekst";
      });
      expectDenied(v, [`${id}:unknown_field`], id);
    }
    const stray = changed((e) => {
      port(e, "economics")["periods"] = [];
    });
    expectDenied(stray, ["economics:unknown_field"]);
  });

  it("port-oppføringer må være vanlige objekter", () => {
    for (const bad of [null, "PASS", 7, true, ["PASS"], new Date()]) {
      const v = changed((e) => {
        e.ports["economics"] = bad as unknown as Obj;
      });
      expectDenied(v, ["economics:port_invalid"], String(bad));
    }
  });

  it("en forurenset Object.prototype eller en prototype-kjede gir aldri adgang", () => {
    const proto = Object.prototype as unknown as Obj;
    const polluted: Record<string, unknown> = { status: "PASS", ref: "evidence/ft/pollution", observed_at: at(1), covered: ["poisoning", "memorization", "injection", "model_supply_chain"], ports: { security: {} }, privacy_security_review: review(), personal_or_tenant_data: false };
    const e = fullEvidence();
    e.ports["security"] = {};
    delete port(e, "dataset")["personal_or_tenant_data"];
    let v: FinetuneAdmissionVerdict;
    for (const [key, value] of Object.entries(polluted)) Object.defineProperty(proto, key, { value, configurable: true, enumerable: false, writable: true });
    try {
      v = verdict(e);
    } finally {
      for (const key of Object.keys(polluted)) delete proto[key];
    }
    expect(v.admissible).toBe(false);
    expect(codes(v)).toContain("security:not_pass");
    expect(codes(v)).toContain("privacy_security_review:review_missing");
    const inherited = Object.create(fullEvidence()) as unknown;
    expect(verdict(inherited).admissible).toBe(false);
  });

  it("funksjonen endrer ikke inndata og er deterministisk", () => {
    const freeze = <T>(v: T): T => {
      if (typeof v === "object" && v !== null) {
        for (const child of Object.values(v)) freeze(child);
        Object.freeze(v);
      }
      return v;
    };
    const evidence = freeze(fullEvidence());
    const before = JSON.stringify(evidence);
    const a = verdict(evidence, FAMILY, freeze(JSON.parse(JSON.stringify(config)) as unknown));
    const b = verdict(evidence);
    expect(JSON.stringify(evidence)).toBe(before);
    expect(a).toEqual(b);
    expect(a.admissible).toBe(true);
  });
});

describe("innsjekket config: åtte porter, ingen evidens (vakt mot avkryssing i repoet)", () => {
  it("nøyaktig åtte porter i fast rekkefølge, med norske titler og krav som matcher gulvet i koden", () => {
    expect(config.schema_version).toBe("1.0.0");
    expect(config.ports.map((p) => p.id)).toEqual([...PORT_IDS]);
    expect(config.ports).toHaveLength(8);
    for (const p of config.ports) {
      expect(Object.keys(p).sort(), p.id).toEqual(["id", "required_items", "requirement_no", "title_no"]);
      expect(p.title_no.length, p.id).toBeGreaterThan(3);
      expect(p.requirement_no.length, p.id).toBeGreaterThan(20);
      expect(p.required_items, p.id).toEqual([...REQUIRED_ITEMS[p.id as FinetunePortId]]);
    }
    expect(config.max_evidence_age_days).toBe(90);
    expect(config.plateau_max_score_spread).toBe(0.02);
  });

  it("fila har bare kravene: ingen status, referanse, tidspunkt, evidensfelt eller PASS-verdi noe sted", () => {
    expect(Object.keys(config).sort()).toEqual(["max_evidence_age_days", "note_no", "plateau_max_score_spread", "ports", "schema_version"]);
    const forbidden = ["status", "ref", "observed_at", "evidence", "covered", "task_family", "privacy_security_review"];
    const walk = (value: unknown, path: string): string[] => {
      if (typeof value === "string") return value === "PASS" ? [`${path}: PASS`] : [];
      if (typeof value !== "object" || value === null) return [];
      return Object.entries(value).flatMap(([k, v]) => [...(forbidden.includes(k) ? [`${path}.${k}`] : []), ...walk(v, `${path}.${k}`)]);
    };
    expect(walk(config, "config")).toEqual([]);
  });

  it("tom evidens mot den innsjekkede fila gir ikke adgang", () => {
    for (const family of ADMISSIBLE_TASK_FAMILIES) expect(verdict({ task_family: family, ports: {} }, family).admissible, family).toBe(false);
  });

  it("kravtekstene sier det koden krever: stabil frekvens, nok gode eksempler, begrenset innhold, persondata-regelen og sletting i modellvektene", () => {
    const text = (id: string): string => config.ports.find((p) => p.id === id)?.requirement_no ?? "";
    expect(text("value")).toContain("stabil frekvens");
    expect(text("dataset")).toContain("eksempler av høy kvalitet");
    expect(text("dataset")).toContain("helse-, økonomi-, gjesteroms- og SECRET_RESTRICTED-data");
    expect(text("dataset")).toContain("restricted-merkede meldinger");
    expect(text("dataset")).toContain("uten et klart «nei» regnes det som ja");
    expect(text("dataset")).not.toContain("eksplisitt svar");
    expect(text("rights_privacy")).toContain("modellvektene");
    expect(config.note_no).toContain("nyere basemodell");
  });
});

describe("config kan stramme inn, aldri løsne", () => {
  const tamper = (fn: (c: FinetuneAdmissionConfig & Obj) => void): FinetuneAdmissionVerdict => {
    const copy = JSON.parse(JSON.stringify(config)) as FinetuneAdmissionConfig & Obj;
    fn(copy);
    return verdict(fullEvidence(), FAMILY, copy);
  };
  const portOf = (c: FinetuneAdmissionConfig, id: string): FinetuneAdmissionConfig["ports"][number] => {
    const p = c.ports.find((x) => x.id === id);
    if (p === undefined) throw new Error(id);
    return p;
  };

  it("fjernes et kravpunkt fra en port i config, gir det ikke adgang (heller ikke med full evidens)", () => {
    for (const id of PORT_IDS) {
      for (const item of REQUIRED_ITEMS[id]) {
        const v = tamper((c) => {
          const p = portOf(c, id);
          p.required_items = p.required_items.filter((x) => x !== item);
        });
        expectDenied(v, ["config:config_port_requirements"], `${id}/${item}`);
      }
    }
  });

  it("lengre evidensalder enn 90 dager og større slingring enn 0,02 avvises", () => {
    for (const value of [91, 365, 0, -1, 89.5, "90", null]) {
      expectDenied(tamper((c) => { (c as Obj)["max_evidence_age_days"] = value; }), ["config:config_max_age"], `alder ${JSON.stringify(value)}`);
    }
    for (const value of [0.021, 0.5, -0.01, "0.02", null]) {
      expectDenied(tamper((c) => { (c as Obj)["plateau_max_score_spread"] = value; }), ["config:config_spread"], `slingring ${JSON.stringify(value)}`);
    }
  });

  it("en manglende, dobbelt eller ukjent port i config, ukjente eller manglende felt og feil skjemaversjon feller", () => {
    expectDenied(tamper((c) => { c.ports = c.ports.filter((p) => p.id !== "security"); }), ["config:config_ports"], "mangler port");
    expectDenied(tamper((c) => { c.ports = [...c.ports, { ...portOf(c, "value") }]; }), ["config:config_ports"], "ni porter");
    expectDenied(tamper((c) => { c.ports = c.ports.map((p) => (p.id === "security" ? { ...portOf(c, "value") } : p)); }), ["config:config_ports"], "dobbelt port");
    expectDenied(tamper((c) => { portOf(c, "value").id = "verdi"; }), ["config:config_ports"], "ukjent port-id");
    expectDenied(tamper((c) => { (portOf(c, "value") as unknown as Obj)["extra"] = 1; }), ["config:config_port_shape"], "ekstra felt i port");
    expectDenied(tamper((c) => { (portOf(c, "value") as unknown as Obj)["title_no"] = ""; }), ["config:config_port_shape"], "tom tittel");
    expectDenied(tamper((c) => { delete (portOf(c, "value") as unknown as Obj)["requirement_no"]; }), ["config:config_port_shape"], "mangler krav");
    expectDenied(tamper((c) => { (portOf(c, "value") as unknown as Obj)["required_items"] = "high_value_task_family"; }), ["config:config_port_requirements"], "ikke liste");
    expectDenied(tamper((c) => { c["skip_checks"] = true; }), ["config:config_shape"], "ukjent felt");
    expectDenied(tamper((c) => { delete (c as Obj)["note_no"]; }), ["config:config_shape"], "manglende felt");
    expectDenied(tamper((c) => { (c as Obj)["schema_version"] = "2.0.0"; }), ["config:config_schema_version"], "skjemaversjon");
    for (const bad of [null, undefined, "config", 7, []]) expectDenied(finetuneAdmissionVerdict(FAMILY, fullEvidence(), bad, NOW), ["config:config_invalid"], JSON.stringify(bad) ?? "undefined");
  });

  it("strengere config virker: kortere evidensalder og ekstra kravpunkt", () => {
    const short = JSON.parse(JSON.stringify(config)) as FinetuneAdmissionConfig;
    short.max_evidence_age_days = 10;
    const old = fullEvidence();
    port(old, "value")["observed_at"] = at(20);
    expectDenied(verdict(old, FAMILY, short), ["value:observed_at_stale", "plateau:periods_stale"]);
    const stricter = JSON.parse(JSON.stringify(config)) as FinetuneAdmissionConfig;
    portOf(stricter, "security").required_items.push("red_team");
    expectDenied(verdict(fullEvidence(), FAMILY, stricter), ["security:item_missing"]);
    const covered = fullEvidence();
    (port(covered, "security")["covered"] as string[]).push("red_team");
    expect(verdict(covered, FAMILY, stricter).admissible).toBe(true);
    const tighter = JSON.parse(JSON.stringify(config)) as FinetuneAdmissionConfig;
    tighter.plateau_max_score_spread = 0.01;
    const wobble = fullEvidence();
    port(wobble, "plateau")["periods"] = [{ from: at(80), to: at(60), score: 0.81 }, { from: at(40), to: at(20), score: 0.825 }];
    expectDenied(verdict(wobble, FAMILY, tighter), ["plateau:not_flat"]);
    expect(verdict(wobble).admissible, "innenfor 0,02 med den innsjekkede configen").toBe(true);
  });

  it("kravpunkter i config må være tekst: tall og tom tekst feller", () => {
    for (const extra of [5, ""]) {
      const v = tamper((c) => {
        (portOf(c, "value").required_items as unknown[]).push(extra);
      });
      expectDenied(v, ["config:config_port_requirements"], JSON.stringify(extra));
    }
  });

  it("gulvene i koden er pinnet", () => {
    expect(LIMITS).toEqual({ max_evidence_age_days: 90, plateau_max_score_spread: 0.02, min_eval_periods: 2, max_eval_periods: 100, min_eval_period_days: 7 });
    expect([...PORT_IDS]).toEqual(["value", "plateau", "dataset", "rights_privacy", "economics", "security", "lifecycle", "exit_criterion"]);
    expect(Object.isFrozen(PORT_IDS) && Object.isFrozen(REQUIRED_ITEMS) && Object.isFrozen(ADMISSIBLE_TASK_FAMILIES) && Object.isFrozen(LIMITS)).toBe(true);
    for (const id of PORT_IDS) expect(Object.isFrozen(REQUIRED_ITEMS[id]), id).toBe(true);
  });
});

describe("runbooken følger koden", () => {
  const runbook = readFileSync(join(ROOT, "docs/runbooks/WPFT_FINETUNE_GATE.md"), "utf8");
  const skeleton = (): string => {
    const block = /```json\n([\s\S]*?)\n```/.exec(runbook)?.[1];
    if (block === undefined) throw new Error("runbooken mangler evidensskjelettet");
    return block;
  };
  const times: Record<string, string> = {
    "<PASS>": "PASS",
    "<TID-observert>": at(1),
    "<TID-periode1-start>": at(80),
    "<TID-periode1-slutt>": at(60),
    "<TID-periode2-start>": at(40),
    "<TID-periode2-slutt>": at(20)
  };

  it("skjelettet er ikke evidens slik det står, men gir adgang når plassholderne fylles med gyldige verdier (skjemaet stemmer)", () => {
    const raw = verdict(JSON.parse(skeleton()) as unknown);
    expect(raw.admissible).toBe(false);
    for (const id of PORT_IDS) expect(codes(raw), id).toContain(`${id}:not_pass`);
    const filled = skeleton().replace(/<[^>"]+>/g, (placeholder) => times[placeholder] ?? placeholder);
    const v = verdict(JSON.parse(filled) as unknown);
    expect(v.missing).toEqual([]);
    expect(v.admissible).toBe(true);
    expect(v.activation_decision).toBe(false);
  });

  it("alle porter, kravpunkter og læringsberettigede familier er nevnt, og adgang betyr bare eierens beslutning", () => {
    for (const id of PORT_IDS) {
      expect(runbook, id).toContain(`\`${id}\``);
      for (const item of REQUIRED_ITEMS[id]) expect(runbook, `${id}/${item}`).toContain(`\`${item}\``);
    }
    for (const family of ADMISSIBLE_TASK_FAMILIES) expect(runbook, family).toContain(`\`${family}\``);
    expect(runbook).toContain("klar for eierens beslutning");
    expect(runbook).toContain("Standardvalget er alltid systemløsningen");
    expect(runbook).toContain("nyere basemodell");
    expect(runbook).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=true");
  });

  it("tallene, reglene og exit-kodene i teksten er kodens: endres en av dem, må teksten endres", () => {
    const comma = (n: number): string => String(n).replace(".", ",");
    const spread = comma(LIMITS.plateau_max_score_spread);
    const sentences = [
      `periodene er minst ${LIMITS.min_eval_period_days} dager`,
      `og den siste må ha sluttet innen ${LIMITS.max_evidence_age_days} dager.`,
      `Høyeste minus laveste score kan være høyst ${spread}.`,
      `Trend vurderes ikke: klatring eller fall på til sammen høyst ${spread} regnes som platå.`,
      `høyst ${LIMITS.max_eval_periods} perioder`,
      `Eldre enn ${LIMITS.max_evidence_age_days} dager er foreldet`,
      `høyst ${LIMITS.max_evidence_age_days} dager, høyst ${spread} slingring, minst to og høyst ${LIMITS.max_eval_periods} perioder på minst ${LIMITS.min_eval_period_days} dager`,
      "`dataset.personal_or_tenant_data` må være nøyaktig `false` for at kravet skal bortfalle.",
      "Reviewen må ha en egen referanse (ikke en ports).",
      "Dommen har alltid `activation_decision: false` og `owner_decision_required: true`.",
      "Exit 0 = klar for eierens beslutning, 1 = ikke adgang, 2 = bruksfeil eller ulesbar fil.",
      "at helse-, økonomi-, gjesteroms- og `SECRET_RESTRICTED`-data (D-378) og `restricted`-merkede meldinger er holdt utenfor, dokumenteres i `dataset`-porten.",
      "Plassholdere (`TBD`, `TBA`, `TODO`, `n/a`, `none`, `pending`, `xxx`) og `..`-segmenter avvises.",
      "Bruk `eier/repo/pull/412`, ikke `eier/repo#412`",
      "også i modellvektene"
    ];
    for (const sentence of sentences) expect(runbook, sentence).toContain(sentence);
    const example = JSON.parse(skeleton()) as { ports: { dataset: { personal_or_tenant_data: unknown } } };
    expect(typeof example.ports.dataset.personal_or_tenant_data).toBe("boolean");
  });
});

describe("funksjonen er ren: ingen import, I/O, nettverk eller klokke i modulen", () => {
  it("kildeteksten til porten har ingen import, ingen klokke og ingen I/O", () => {
    const source = readFileSync(PURE_MODULE, "utf8");
    const code = source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    expect(code).not.toMatch(/\bimport\b|\brequire\s*\(/);
    expect(code).not.toMatch(/Date\.now|new Date\(\s*\)|performance\.now/);
    expect(code).not.toMatch(/\bfetch\s*\(|\bprocess\.|\bconsole\.|\bglobalThis\b/);
  });
});

describe("CLI: skriver dommen på norsk og avslutter med 0 bare ved adgang", () => {
  const run = (args: string[], script: string = CLI): { code: number | null; out: string; err: string } => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 30_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const dir = mkdtempSync(join(tmpdir(), "wpft-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write =(name: string, value: unknown): string => {
    const file = join(dir, name);
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    return file;
  };
  // CLI-en bruker den ekte klokken: evidensen lages derfor relativt til nå.
  const realEvidence = (): Evidence => fullEvidence(new Date());

  it("full evidens: exit 0, «klar for eierens beslutning», ingen aktivering", () => {
    const file = write("full.json", realEvidence());
    const r = run(["--family", FAMILY, "--evidence", file]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("KLAR FOR EIERENS BESLUTNING");
    expect(r.out).toContain("Aktivering: nei");
    const json = run(["--family", FAMILY, "--evidence", file, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ admissible: true, activation_decision: false, owner_decision_required: true, missing: [] });
  });

  it("tom eller ufullstendig evidens: exit 1 og en liste over det som mangler", () => {
    const empty = write("empty.json", { task_family: FAMILY, ports: {} });
    const r = run(["--family", FAMILY, "--evidence", empty]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("IKKE ADGANG");
    for (const id of PORT_IDS) expect(r.out, id).toContain(id);
    const partial = realEvidence();
    delete partial.ports["security"];
    const p = run(["--family", FAMILY, "--evidence", write("partial.json", partial)]);
    expect(p.code).toBe(1);
    expect(p.out).toContain(" - security: porten mangler i evidensen");
    expect(run(["--family", "UNKNOWN", "--evidence", write("u.json", realEvidence())]).code).toBe(1);
  });

  it("startet gjennom en symlink gjelder samme regler: aldri en stille exit 0", () => {
    const link = join(dir, "lenke-til-cli.mjs");
    symlinkSync(CLI, link);
    const r = run(["--family", FAMILY, "--evidence", write("empty-link.json", { task_family: FAMILY, ports: {} })], link);
    expect(r.code).toBe(1);
    expect(r.out).toContain("IKKE ADGANG");
  });

  it("bruksfeil og ulesbar evidens: exit 2, og innholdet i fila skrives aldri ut", () => {
    for (const args of [[], ["--family", FAMILY], ["--evidence", "x.json"], ["--family", FAMILY, "--evidence", "x.json", "--ukjent"], ["--family"]]) {
      expect(run(args).code, args.join(" ")).toBe(2);
    }
    expect(run(["--family", FAMILY, "--evidence", join(dir, "finnes-ikke.json")]).code).toBe(2);
    // Uten oppgavefamilie er det bruksfeil selv med en gyldig fil.
    expect(run(["--evidence", write("alene.json", realEvidence())]).code).toBe(2);
    // Et ukjent argument avvises selv om alt annet er gyldig (ingen stille «--force»).
    expect(run(["--family", FAMILY, "--evidence", write("valid.json", realEvidence()), "--force"]).code).toBe(2);
    const marker = "MARKORSOMIKKESKALUT";
    // JSON-parserens feilmelding gjengir begynnelsen av et ugyldig innhold: den må aldri skrives ut.
    for (const content of [marker, `{ "${marker}": `, `{"a": ${marker}}`]) {
      const broken = run(["--family", FAMILY, "--evidence", write("broken.json", content)]);
      expect(broken.code, content).toBe(2);
      expect(broken.out + broken.err, content).not.toContain(marker);
    }
    const withExtra = realEvidence();
    withExtra["kommentar"] = marker;
    port(withExtra, "value")["effect_metric"] = marker.toLowerCase();
    for (const flags of [["--json"], []]) {
      const r = run(["--family", FAMILY, "--evidence", write("extra.json", withExtra), ...flags]);
      expect(r.code, flags.join(" ")).toBe(1);
      expect((r.out + r.err).toLowerCase(), flags.join(" ")).not.toContain(marker.toLowerCase());
    }
  });

  it("uten eksplisitt oppgavefamilie i evidensen (ikke samme familie): exit 1", () => {
    const file = write("other.json", { ...realEvidence(), task_family: "agent.readonly" });
    expect(run(["--family", FAMILY, "--evidence", file]).code).toBe(1);
  });
});

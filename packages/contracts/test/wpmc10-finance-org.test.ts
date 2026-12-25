import { describe, expect, it } from "vitest";
import {
  APPROVAL_BINDING_RULES,
  FINANCE_BUDGET_MAX_LIMIT_MINOR,
  FINANCE_BUDGET_PROVIDERS,
  FINANCE_ORG_ACTION_CLASS,
  FINANCE_ORG_COLLECTION_PROVIDERS,
  FINANCE_ORG_CLIENT_CODES,
  FINANCE_ORG_DENY_CODES,
  FinanceBudgetSchema,
  FinanceOrgCheckBlockSchema,
  MC_FINANCE_ORG_ENV,
  clientSafeFinanceOrgReason,
  financeBudgetCategoryOf,
  financeOrgActionClass,
  financeOrgConfigProblems,
  financeOrgMode
} from "../src/index.ts";

/** WP-MC10 del a: kontraktene (flagg, koder, klassifisering, budsjettform). Ingen database. */

describe("flagget JARVIS_MC_FINANCE_ORG", () => {
  it("off|observe|enforce; tom/usatt = off; alt annet er off OG et konfigproblem (aldri en stille av)", () => {
    expect(MC_FINANCE_ORG_ENV).toBe("JARVIS_MC_FINANCE_ORG");
    for (const raw of [undefined, "", "off"]) {
      const env = raw === undefined ? {} : { [MC_FINANCE_ORG_ENV]: raw };
      expect(financeOrgMode(env), String(raw)).toBe("off");
      expect(financeOrgConfigProblems(env), String(raw)).toEqual([]);
    }
    for (const raw of ["observe", "enforce"]) {
      expect(financeOrgMode({ [MC_FINANCE_ORG_ENV]: raw })).toBe(raw);
      expect(financeOrgConfigProblems({ [MC_FINANCE_ORG_ENV]: raw })).toEqual([]);
    }
    for (const raw of ["Enforce", "ENFORCE", " enforce", "enforce ", "on", "true", "1", "observer", "enforce,observe"]) {
      expect(financeOrgMode({ [MC_FINANCE_ORG_ENV]: raw }), raw).toBe("off");
      expect(financeOrgConfigProblems({ [MC_FINANCE_ORG_ENV]: raw }), raw).toEqual(["finance_org_mode_invalid"]);
    }
  });
});

describe("klassifiseringen av pengehandlinger (L4)", () => {
  it("VAKT: hver SPEND-binding i APPROVAL_BINDING_RULES er klassifisert, og listen har ingen foreldede oppføringer", () => {
    const moneyActions = Object.entries(APPROVAL_BINDING_RULES).filter(([, rule]) => rule.kind === "spend").map(([key]) => key).sort();
    expect(moneyActions.length).toBeGreaterThan(0);
    expect(Object.keys(FINANCE_ORG_ACTION_CLASS).sort()).toEqual(moneyActions);
  });

  it("intensjonsinnsending er `spend`, de to refusjonene `refund_bounded`, capture `inflow`; ukjent handling har ingen klasse", () => {
    expect(FINANCE_ORG_ACTION_CLASS).toEqual({
      "finance.submit_payment_intent": "spend",
      "finance_stripe.submit_refund": "refund_bounded",
      "finance_vipps.submit_refund": "refund_bounded",
      "finance_vipps.submit_capture": "inflow"
    });
    expect(Object.isFrozen(FINANCE_ORG_ACTION_CLASS)).toBe(true);
    expect(financeOrgActionClass("finance", "submit_payment_intent")).toBe("spend");
    expect(financeOrgActionClass("finance", "get_balance")).toBeNull();
    expect(financeOrgActionClass("constructor", "toString")).toBeNull();
    expect(financeOrgActionClass("__proto__", "x")).toBeNull();
  });

  it("retningen: intensjonsinnsending hos Stripe/Vipps er innkreving (`inflow`), hos alle andre (også ukjent/uoppgitt) forbruk; andre handlinger er uavhengige av leverandør", () => {
    expect([...FINANCE_ORG_COLLECTION_PROVIDERS]).toEqual(["stripe", "vipps"]);
    for (const provider of FINANCE_ORG_COLLECTION_PROVIDERS) {
      expect(FINANCE_BUDGET_PROVIDERS as readonly string[]).toContain(provider);
      expect(financeOrgActionClass("finance", "submit_payment_intent", provider), provider).toBe("inflow");
    }
    for (const provider of [undefined, "", "fiken", "neonomics", "wallester", "Stripe", "stripe "]) expect(financeOrgActionClass("finance", "submit_payment_intent", provider), String(provider)).toBe("spend");
    expect(financeOrgActionClass("finance_stripe", "submit_refund", "stripe")).toBe("refund_bounded");
    expect(financeOrgActionClass("finance_vipps", "submit_capture", "fiken")).toBe("inflow");
    expect(financeOrgActionClass("finance", "get_balance", "stripe")).toBeNull();
  });
});

describe("nektkoder", () => {
  it("klienten ser KUN to koder; kun «overskredet» sier det, alt annet er utilgjengelig", () => {
    expect([...FINANCE_ORG_CLIENT_CODES].sort()).toEqual(["finance_budget_exceeded", "finance_org_unavailable"]);
    expect(FINANCE_ORG_DENY_CODES.length).toBeGreaterThanOrEqual(4);
    for (const code of ["budget_exceeded", "budget_currency_mismatch", "budget_scope_unsupported", "budget_unreadable", "budget_category_unreadable"]) expect(FINANCE_ORG_DENY_CODES).toContain(code);
    for (const code of FINANCE_ORG_DENY_CODES) {
      expect(clientSafeFinanceOrgReason(code), code).toBe(code === "budget_exceeded" ? "finance_budget_exceeded" : "finance_org_unavailable");
    }
  });
});

describe("kategorien (hovedkonto)", () => {
  it("firesifret hovedkonto, med eller uten underkonto; alt annet er ukjent", () => {
    for (const [input, expected] of [["6000", "6000"], ["6000:10001", "6000"], ["1500:1", "1500"], ["0000", "0000"]] as const) expect(financeBudgetCategoryOf(input), input).toBe(expected);
    for (const input of ["", "600", "60000", "6000:", "6000:abc", " 6000", "6000 ", "konto-6000", "annet", "6000:12345678901"]) expect(financeBudgetCategoryOf(input), JSON.stringify(input)).toBeNull();
  });
});

describe("budsjettraden (gjeldende versjon slik den leses)", () => {
  const valid = {
    tenant_id: "tenant-mc10", budget_id: "drift-mnd", version: 1, business_unit_id: null, provider: null, category: null, period: "month", currency: "NOK", hard_limit_minor: 100_000n,
    soft_limit_minor: null, status: "active"
  };

  it("godtar en gyldig rad med og uten filtre og mykt tak", () => {
    expect(FinanceBudgetSchema.safeParse(valid).success).toBe(true);
    expect(FinanceBudgetSchema.safeParse({ ...valid, provider: "neonomics", category: "6000", period: "quarter", soft_limit_minor: 100_000n, business_unit_id: "bu-1", status: "retired" }).success).toBe(true);
    expect(FinanceBudgetSchema.safeParse({ ...valid, hard_limit_minor: 0n }).success).toBe(true);
    expect(FinanceBudgetSchema.safeParse({ ...valid, hard_limit_minor: FINANCE_BUDGET_MAX_LIMIT_MINOR }).success).toBe(true);
  });

  it("avviser ukjente former, verdier utenfor de lukkede settene og umulige grenser", () => {
    const bad: ReadonlyArray<readonly [string, unknown]> = [
      ["ekstra nøkkel", { ...valid, note: "x" }],
      ["ukjent leverandør", { ...valid, provider: "paypal" }],
      ["kategori med underkonto", { ...valid, category: "6000:1" }],
      ["kategori for kort", { ...valid, category: "600" }],
      ["ukjent periode", { ...valid, period: "week" }],
      ["valuta i feil form", { ...valid, currency: "nok" }],
      ["negativ hard grense", { ...valid, hard_limit_minor: -1n }],
      ["hard grense over taket", { ...valid, hard_limit_minor: FINANCE_BUDGET_MAX_LIMIT_MINOR + 1n }],
      ["mykt over hardt", { ...valid, soft_limit_minor: 100_001n }],
      ["negativt mykt", { ...valid, soft_limit_minor: -1n }],
      ["grense som tall (presisjonstap)", { ...valid, hard_limit_minor: 100_000 }],
      ["ukjent status", { ...valid, status: "paused" }],
      ["versjon 0", { ...valid, version: 0 }],
      ["ugyldig budget_id", { ...valid, budget_id: "Drift Mnd" }]
    ];
    for (const [name, row] of bad) expect(FinanceBudgetSchema.safeParse(row).success, name).toBe(false);
  });
});

describe("preflight-blokken `checks.org_finance`", () => {
  it("lukket form; koden er KUN en klientkode eller null", () => {
    expect(FinanceOrgCheckBlockSchema.safeParse({ v: 1, mode: "enforce", verdict: "deny", code: "finance_budget_exceeded" }).success).toBe(true);
    expect(FinanceOrgCheckBlockSchema.safeParse({ v: 1, mode: "observe", verdict: "would_deny", code: "finance_org_unavailable" }).success).toBe(true);
    expect(FinanceOrgCheckBlockSchema.safeParse({ v: 1, mode: "observe", verdict: "allow", code: null }).success).toBe(true);
    for (const block of [
      { v: 1, mode: "off", verdict: "allow", code: null },
      { v: 2, mode: "enforce", verdict: "allow", code: null },
      { v: 1, mode: "enforce", verdict: "deny", code: "budget_exceeded" },
      { v: 1, mode: "enforce", verdict: "deny", code: null, amount_ore: 1 }
    ]) expect(FinanceOrgCheckBlockSchema.safeParse(block).success, JSON.stringify(block)).toBe(false);
  });
});

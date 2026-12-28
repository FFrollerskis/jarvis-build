import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdSpendCapPort, AdSpendCapRequest, IdentityContext, JsonValue } from "@jarvis/contracts";
import { PolicyDeniedError, isFromNonMutatingCall, isPolicyDenied, type ToolInvocationContext, type ToolTransport } from "@jarvis/tool-gateway";
import {
  GROWTH_WRITE_PROVIDERS, GoogleAdsWriteTransport, LinkedinWriteTransport, TiktokWriteTransport, growthWriteSpecs, type ProviderToolSpec
} from "../src/index.ts";
import { MetaAdsWriteTransport } from "../src/write/meta-ads-write.ts";
import { ACCT, CID, FakeGoogleAds, FakeMeta, FakeVendor } from "./support/fake-vendors.ts";

/**
 * WP-SECFIX34 (D-497): en ØKT annonseramme holdes i den samlede utbetalingsgrensen rett før mutasjonen og får utfallet tilbake etterpå. Her: skrivemotoren med en opptakende port (ingen database) mot lokale
 * falske leverandører. Selve porten (tak, lås, avslag, revisjon) bevises i `modules/finance/test/wpsecfix34-spend-caps.test.ts` og hele veien i `apps/api/test/wpsecfix34-ad-budget-flow.test.ts`.
 */
const specs = growthWriteSpecs({ creativeHosts: new Set() });
const identity: IdentityContext = { person_id: "person-sf34", tenant_id: "tenant-sf34", memory_space_id: "business", session_id: "sess-sf34", device_id: "dev-sf34", channel: "api", auth_strength: "signed" };
const ctx = { identity };
const open = { financeKillSwitch: async () => false, sleep: async () => undefined };

class RecordingCap implements AdSpendCapPort {
  requests: AdSpendCapRequest[] = [];
  outcomes: string[] = [];
  deny: Error | null = null;
  settleError: Error | null = null;
  /** Antall mutasjoner leverandøren hadde sett da porten ble spurt (rekkefølgebevis: reservasjonen kommer FØR skrivingen). */
  seenAtReserve: number[] = [];
  observe: () => number = () => 0;

  async reserve(request: AdSpendCapRequest) {
    this.requests.push(request);
    this.seenAtReserve.push(this.observe());
    if (this.deny) throw this.deny;
    const settle = (outcome: string) => async (): Promise<void> => {
      this.outcomes.push(outcome);
      if (this.settleError) throw this.settleError;
    };
    return { confirm: settle("confirm"), release: settle("release"), unknown: settle("unknown") };
  }
}

const vendors: FakeVendor[] = [];
let cap: RecordingCap;
beforeEach(() => { cap = new RecordingCap(); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const v of vendors.splice(0)) await v.stop();
});

async function google(extra: Record<string, unknown> = { spendCap: cap }): Promise<{ v: FakeGoogleAds; t: ToolTransport }> {
  const v = new FakeGoogleAds();
  await v.start();
  vendors.push(v);
  cap.observe = () => v.mutations(v.isMutation).length;
  const t = new GoogleAdsWriteTransport({ ...open, spec: specs.google_ads, baseUrl: v.baseUrl, developerToken: async () => "fake-developer-token", accessToken: async () => "fake-access-token", ...extra });
  return { v, t };
}
const gParams = (amount: number): Record<string, JsonValue> => ({ customer_id: CID, campaign_id: "101", amount_ore: amount });
const setGoogle = (t: ToolTransport, amount: number) => t.invoke("set_campaign_budget", gParams(amount), "fake-refresh-token-for-test", ctx);
const gMutations = (v: FakeGoogleAds): number => v.mutations(v.isMutation).length;

async function meta(): Promise<{ v: FakeMeta; t: ToolTransport }> {
  const v = new FakeMeta();
  await v.start();
  vendors.push(v);
  return { v, t: new MetaAdsWriteTransport({ ...open, spec: specs.meta_ads, baseUrl: v.baseUrl, spendCap: cap }) };
}
const setMeta = (t: ToolTransport, amount: number) => t.invoke("set_ad_set_budget", { ad_account_id: `act_${ACCT}`, ad_set_id: "60010", daily_budget_ore: amount }, "fake-meta-token-for-test", ctx);

async function linkedin(): Promise<{ t: ToolTransport; campaign: { dailyBudget: { amount: string; currencyCode: string } } }> {
  const v = new FakeVendor();
  await v.start();
  vendors.push(v);
  const campaign = { id: 123456, name: "Kampanje", status: "ACTIVE", account: "urn:li:sponsoredAccount:555555", dailyBudget: { amount: "500.00", currencyCode: "NOK" } };
  v.handler = (r) => {
    if (r.method === "GET" && r.path === "/adAccounts/555555/adCampaigns/123456") return { json: campaign };
    if (r.method === "POST" && r.path === "/adAccounts/555555/adCampaigns/123456") {
      const set = r.body["patch"]["$set"];
      if (set.dailyBudget) campaign.dailyBudget = set.dailyBudget;
      return { status: 204 };
    }
    return { status: 404, json: {} };
  };
  return { t: new LinkedinWriteTransport({ ...open, spec: specs.linkedin, baseUrl: v.baseUrl, spendCap: cap }), campaign };
}
const setLinkedin = (t: ToolTransport, amount: number) => t.invoke("set_campaign_daily_budget", { account_id: "555555", campaign_id: "123456", daily_budget_ore: amount }, "fake-linkedin-token-for-test", ctx);

async function tiktok(mode: string, budget: number | null, update: () => { json: unknown } | undefined = () => undefined): Promise<{ t: ToolTransport; v: FakeVendor }> {
  const v = new FakeVendor();
  await v.start();
  vendors.push(v);
  const campaign: Record<string, unknown> = { campaign_id: "7001234567890", campaign_name: "TT", operation_status: "ENABLE", budget_mode: mode, ...(budget === null ? {} : { budget }) };
  v.handler = (r) => {
    if (r.path === "/campaign/get/") return { json: { code: 0, message: "OK", data: { list: [campaign] } } };
    if (r.path === "/advertiser/info/") return { json: { code: 0, message: "OK", data: { list: [{ currency: "NOK" }] } } };
    if (r.path === "/campaign/update/") {
      const reply = update();
      if (reply) return reply;
      campaign["budget"] = r.body["budget"];
      return { json: { code: 0, message: "OK", data: {} } };
    }
    return { json: { code: 40002, message: "param error" } };
  };
  return { t: new TiktokWriteTransport({ ...open, spec: specs.tiktok, baseUrl: v.baseUrl, spendCap: cap }), v };
}
const setTiktok = (t: ToolTransport, amount: number) => t.invoke("set_campaign_budget", { advertiser_id: "1234567890123", campaign_id: "7001234567890", budget_ore: amount }, "fake-tiktok-token-for-test", ctx);

const BUDGET_OPS = ["google_ads.set_campaign_budget", "linkedin.set_campaign_daily_budget", "meta_ads.set_ad_set_budget", "tiktok.set_campaign_budget"];

describe("hvilke handlinger som holdes i grensen", () => {
  it("nøyaktig de fire budsjetthandlingene (bud, nøkkelord, aktivering og sletting holdes ikke)", () => {
    const declared = GROWTH_WRITE_PROVIDERS.flatMap((p) => specs[p].ops.filter((o) => o.spendBudget !== undefined).map((o) => `${p}.${o.action}`)).sort();
    expect(declared).toEqual(BUDGET_OPS);
    // Enhver retningsbestemt pengehandling er enten en av budsjettene, et bud eller nøkkelord (ingen av de to siste har et budsjettbeløp: dekkes ikke). En ny budsjetthandling må ta stilling her.
    const directional = GROWTH_WRITE_PROVIDERS.flatMap((p) => specs[p].ops.filter((o) => o.spend === "directional").map((o) => `${p}.${o.action}`));
    expect(directional.filter((id) => !declared.includes(id)).filter((id) => !/_bid$/.test(id)).sort()).toEqual(["google_ads.add_keywords"]);
  });

  it("verktøy-id og målstreng passer til reservasjonen: samme verktøy som handlingen, kun id-tegn (databasens mønster)", () => {
    const params: Record<string, Record<string, JsonValue>> = {
      "google_ads.set_campaign_budget": gParams(1),
      "meta_ads.set_ad_set_budget": { ad_account_id: `act_${ACCT}`, ad_set_id: "60010" },
      "linkedin.set_campaign_daily_budget": { account_id: "555555", campaign_id: "123456" },
      "tiktok.set_campaign_budget": { advertiser_id: "1234567890123", campaign_id: "7001234567890" }
    };
    for (const id of BUDGET_OPS) {
      const [provider, action] = id.split(".") as [keyof typeof specs, string];
      const spec: ProviderToolSpec = specs[provider];
      const op = spec.ops.find((o) => o.action === action)!;
      expect(op.spendBudget?.toolId, id).toBe(spec.toolId);
      expect(op.target?.(params[id]!), id).toMatch(/^[A-Za-z0-9:_.-]{1,200}$/);
    }
  });
});

describe("økning holdes FØR mutasjonen, senking og uendret går utenom", () => {
  it("Google Ads: reservasjon med gammelt/nytt dagsbudsjett, valuta, mål og identitet - før skrivingen - og bekreftet etter verifisering", async () => {
    const { v, t } = await google();
    expect(await setGoogle(t, 60_000)).toMatchObject({ external_id: expect.any(String) });
    expect(cap.requests).toEqual([{
      tenantId: "tenant-sf34", memorySpaceId: "business", toolId: "growth_googleads", action: "set_campaign_budget", subjectId: `googleads:${CID}:campaign:101:budget`,
      currency: "NOK", before: { dayOre: 50_000n }, after: { dayOre: 60_000n }, actorPersonId: "person-sf34", sessionId: "sess-sf34", deviceId: "dev-sf34"
    }]);
    expect(cap.seenAtReserve).toEqual([0]);
    expect(cap.outcomes).toEqual(["confirm"]);
    expect(v.budgets.get("11")?.micros).toBe(600_000_000);
  });

  it("gammelt beløp rundes NED (økningen regnes aldri for lavt)", async () => {
    const { v, t } = await google();
    v.budgets.get("11")!.micros = 500_009_999;
    await setGoogle(t, 60_000);
    expect(cap.requests[0]?.before).toEqual({ dayOre: 50_000n });
  });

  it("senking og samme verdi spør ikke porten (og krever ingen grense)", async () => {
    const { v, t } = await google();
    await setGoogle(t, 40_000);
    expect(await setGoogle(t, 40_000)).toEqual({ data: { unchanged: true } });
    expect(cap.requests).toEqual([]);
    expect(v.budgets.get("11")?.micros).toBe(400_000_000);
  });

  it("uten porten: en økning nektes før leverandøren (fail closed); en senking går", async () => {
    const { v, t } = await google({});
    const err = await setGoogle(t, 60_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyDeniedError);
    expect((err as Error).message).toBe("payout_cap_unreadable: utbetalingsgrensen kan ikke leses - ikke sendt");
    expect(gMutations(v)).toBe(0);
    await setGoogle(t, 30_000);
    expect(v.budgets.get("11")?.micros).toBe(300_000_000);
  });

  it("uten identitet i kallet: en økning når verken porten eller leverandøren (nødbrytertilstanden er ukjent uten tenant)", async () => {
    const { v, t } = await google();
    await expect(t.invoke("set_campaign_budget", gParams(60_000), "fake-refresh-token-for-test", undefined as unknown as ToolInvocationContext)).rejects.toThrow("finance_kill_switch_active_or_unknown");
    expect(cap.requests).toEqual([]);
    expect(gMutations(v)).toBe(0);
  });

  it("portens avslag går videre (samme klasse og tekst, merket som «ingenting skrevet») og ingenting skrives", async () => {
    const { v, t } = await google();
    cap.deny = new PolicyDeniedError("payout_cap_exceeded: utbetalingsgrensen i NOK er brukt opp - endringen er ikke sendt");
    const err = await setGoogle(t, 60_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyDeniedError);
    expect(isPolicyDenied(err)).toBe(true);
    expect(isFromNonMutatingCall(err)).toBe(true);
    expect((err as Error).message).toBe(cap.deny.message);
    expect(gMutations(v)).toBe(0);
    expect(cap.outcomes).toEqual([]);
  });

  it("nødbryteren stopper økningen før porten spørres", async () => {
    const v = new FakeGoogleAds();
    await v.start();
    vendors.push(v);
    const t = new GoogleAdsWriteTransport({ financeKillSwitch: async () => true, spec: specs.google_ads, baseUrl: v.baseUrl, developerToken: async () => "fake-developer-token", accessToken: async () => "fake-access-token", spendCap: cap });
    await expect(setGoogle(t, 60_000)).rejects.toThrow("finance_kill_switch_active_or_unknown");
    expect(cap.requests).toEqual([]);
  });
});

describe("utfallet: sikkert avslag frigir, alt annet beholder reservasjonen", () => {
  const cases: Array<[string, (v: FakeGoogleAds) => void, string]> = [
    ["400 (entydig avslag)", (v) => { v.mutateStatus = 400; }, "release"],
    ["429 (avslått før behandling)", (v) => { v.mutateStatus = 429; }, "release"],
    ["408", (v) => { v.mutateStatus = 408; }, "unknown"],
    ["409", (v) => { v.mutateStatus = 409; }, "unknown"],
    ["503", (v) => { v.mutateStatus = 503; }, "unknown"],
    ["uleselig 200-svar", (v) => { v.mutateGarbage = true; }, "unknown"],
    ["socketen revet etter utført", (v) => { v.mutateDestroyAfterApply = true; }, "unknown"],
    ["redirect etter utført", (v) => { v.mutateRedirectAfterApply = 303; }, "unknown"]
  ];
  it.each(cases)("%s -> %s", async (_name, arrange, outcome) => {
    const { v, t } = await google();
    arrange(v);
    await expect(setGoogle(t, 60_000)).rejects.toThrow();
    expect(cap.outcomes).toEqual([outcome]);
  });

  it("bevist ikke sendt (tilkoblingen avvist før forespørselen) frigir", async () => {
    const { v, t } = await google();
    const real = fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith(":mutate")) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      return real(url, init);
    });
    await expect(setGoogle(t, 60_000)).rejects.toThrow("fetch failed");
    expect(gMutations(v)).toBe(0);
    expect(cap.outcomes).toEqual(["release"]);
  });

  it("leverandøren sier ja men tilstanden er uendret: utfallet er ukjent (aldri bekreftet)", async () => {
    const { v, t } = await google();
    v.ignoreWrites = true;
    await expect(setGoogle(t, 60_000)).rejects.toThrow("outcome_unknown:google_ads_postcondition_mismatch");
    expect(cap.outcomes).toEqual(["unknown"]);
  });

  it("tilbakelesingen feiler etter akseptert skriving: ukjent, ikke bekreftet og ikke frigitt", async () => {
    const { v, t } = await google();
    const route = v.handler;
    let written = false;
    v.handler = async (r) => {
      if (written && r.path.endsWith("googleAds:search")) return { status: 500, json: { error: { status: "INTERNAL", message: "x" } } };
      if (v.isMutation(r)) written = true;
      return route(r);
    };
    await expect(setGoogle(t, 60_000)).rejects.toThrow("outcome_unknown:");
    expect(cap.outcomes).toEqual(["unknown"]);
  });

  it("skrivingen av utfallet feiler: leverandørens svar står (reservasjonen blir liggende og teller)", async () => {
    const { t } = await google();
    cap.settleError = new Error("database borte");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(setGoogle(t, 60_000)).resolves.toMatchObject({ external_id: expect.any(String) });
    expect(cap.outcomes).toEqual(["confirm"]);
    expect(log.mock.calls.flat().join(" ")).toContain("growth_spend_reservation_settle_failed");
  });
});

describe("de andre plattformene: beløpet leses fra deres ferske tilstand", () => {
  it("Meta: dagsbudsjett i kontovalutaens minste enhet", async () => {
    const { v, t } = await meta();
    await setMeta(t, 60_000);
    expect(cap.requests[0]).toMatchObject({ toolId: "growth_metaads", action: "set_ad_set_budget", currency: "NOK", before: { dayOre: 50_000n }, after: { dayOre: 60_000n } });
    expect(cap.outcomes).toEqual(["confirm"]);
    await setMeta(t, 30_000);
    expect(cap.requests).toHaveLength(1);
    expect(v.adSets.get("60010")?.daily_budget).toBe(30_000);
  });

  it("LinkedIn: desimalbudsjettet omregnes til øre", async () => {
    const { t, campaign } = await linkedin();
    await setLinkedin(t, 60_050);
    expect(cap.requests[0]).toMatchObject({ toolId: "growth_linkedin", action: "set_campaign_daily_budget", currency: "NOK", before: { dayOre: 50_000n }, after: { dayOre: 60_050n } });
    expect(campaign.dailyBudget).toEqual({ amount: "600.50", currencyCode: "NOK" });
  });

  it("TikTok: dagsbudsjett teller som dag, totalbudsjett som total", async () => {
    const day = await tiktok("BUDGET_MODE_DAY", 500);
    await setTiktok(day.t, 60_000);
    expect(cap.requests.at(-1)).toMatchObject({ toolId: "growth_tiktok", before: { dayOre: 50_000n }, after: { dayOre: 60_000n } });
    const total = await tiktok("BUDGET_MODE_TOTAL", 500);
    await setTiktok(total.t, 60_000);
    expect(cap.requests.at(-1)?.before).toEqual({ totalOre: 50_000n });
    expect(cap.requests.at(-1)?.after).toEqual({ totalOre: 60_000n });
    const dynamic = await tiktok("BUDGET_MODE_DYNAMIC_DAILY_BUDGET", 500);
    await setTiktok(dynamic.t, 60_000);
    expect(cap.requests.at(-1)?.before).toEqual({ dayOre: 50_000n });
  });

  it("TikTok: en modus uten lesbart gammelt budsjett = hele det nye teller (before = null)", async () => {
    const infinite = await tiktok("BUDGET_MODE_INFINITE", 0);
    await setTiktok(infinite.t, 60_000).catch(() => undefined);
    expect(cap.requests.at(-1)).toMatchObject({ before: null, after: { dayOre: 60_000n } });
  });

  it("TikTok: kode != 0 i et 200-svar er et entydig avslag (frigir); en systemfeil er ukjent", async () => {
    const rejected = await tiktok("BUDGET_MODE_DAY", 500, () => ({ json: { code: 40002, message: "param error" } }));
    await expect(setTiktok(rejected.t, 60_000)).rejects.toThrow("tiktok_error_40002");
    expect(cap.outcomes).toEqual(["release"]);
    cap.outcomes = [];
    const system = await tiktok("BUDGET_MODE_DAY", 500, () => ({ json: { code: 50000, message: "System error" } }));
    await expect(setTiktok(system.t, 60_000)).rejects.toThrow("outcome_unknown:");
    expect(cap.outcomes).toEqual(["unknown"]);
  });
});

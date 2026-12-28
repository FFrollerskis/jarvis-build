import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OWNER_DEFAULT_POLICY, type AuthorityPolicy, type IdentityContext } from "@jarvis/contracts";
import { AuthorityPolicyService, ConfirmationStore } from "@jarvis/core";
import { FinanceReconciliationService, FinanceService, FinanceTransport, StripeFinanceTransport, type StripePaymentWriter } from "@jarvis/finance";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, firstWaveTools, type ClassDNotification, type ClassDNotifier, type ToolTransport } from "@jarvis/tool-gateway";
import { ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { FikenFake } from "../../../modules/finance/test/wpf1-fakes.ts";
import { seedPayoutCaps } from "../../../modules/finance/test/payout-cap-fixture.ts";
import { authorityV2ForProcess } from "../src/authority-v2-wiring.ts";
import { connectorCatalogFromRegistry } from "../src/connections-catalog.ts";
import { runConnectionsCli } from "../src/connections-cli.ts";
import { connectionsOrExit, type ConnectionsRuntime } from "../src/connections-wiring.ts";
import { runFinanceBudgetCli } from "../src/finance-budget-cli.ts";
import { financeOrgOrExit } from "../src/finance-org-wiring.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC10 del a: FLYTTESTEN (hele kjeden i ett løp). Ekte: embedded Postgres med alle migrasjoner (runtime-rollen er et NOSUPERUSER-medlem av `jarvis_app`), den ekte oppstarten `financeOrgOrExit` (samme inngang som `main.ts`/`worker-main.ts`) og dens
 * `serviceOptions` inn i en ekte `FinanceService` (15. argument, som i prosessene), ekte `ToolGateway` med klasse D-pipelinen og produksjonsdefinisjonene, ekte `PolicyGateway`, den ekte API-serveren (`/finance/actions` preview/request og
 * `/confirmations` approve), de ekte eier-CLI-ene (budsjett, tilkoblinger) og de ekte oppstartene for tilkoblinger (MC-6a) og authority v2 (MC-7). Falskt: KUN leverandørtransporten (`StripeFake`) og identitetsoppløsningen (grant -> identitet).
 *
 *  A. enforce: innenfor budsjett utføres nøyaktig én gang med null avslagsrader; over budsjett nekter forhåndsvisning, forespørsel OG utførelse (også etter at bekreftelsen alt finnes og når preflighten er hoppet over).
 *  B. observe: SAMME utfall som AV, `finance_org.would_deny` skrives. AV: ingen rader, ingen signaler, ingen blokk.
 *  C. forrang: nødbryteren, MC-6a-tilbakekallingen og MC-7-avslaget vinner over budsjettet (budsjettet evalueres ikke engang).
 * Forbruket her er Fiken-posteringer (utgående). En Stripe-innsending er innkreving fra kunde og berøres ikke av budsjettet (egen test i A).
 * Koblingen i `main.ts`/`worker-main.ts` selv er dekket av `wpmc10-finance-org-wiring.test.ts`. IKKE bevist her: en ekte leverandør (BLOCKED_EXTERNAL) eller en kjørende compose-stack.
 */
const OWNER = "person-mc10flow-owner";
const TENANTS = Array.from({ length: 16 }, (_, i) => `tenant-mc10flow-${i + 1}`);
let kit: ConnectionsKit;
let tenantIdx = 0;
const tenant = async (): Promise<string> => {
  const id = TENANTS[tenantIdx++] as string;
  await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, 'owner', 'active') ON CONFLICT DO NOTHING", [OWNER, id]);
  return id;
};
const closers: Array<() => Promise<void>> = [];
const runtimes: ConnectionsRuntime[] = [];
/** ALT som de ekte loggerne skriver (wiring og signalmottaker bruker `console.log`), samlet for hele filen; testene filtrerer på tenant. */
const printed: Array<Record<string, unknown>> = [];
let consoleSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeAll(async () => {
  consoleSpy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    try {
      printed.push(JSON.parse(String(line)) as Record<string, unknown>);
    } catch {
      /* ikke en JSON-linje */
    }
  });
  kit = await ConnectionsKit.start("mc10flow", TENANTS);
  await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [OWNER]);
  // WP-SECFIX28: utbetalinger krever en dagsgrense uansett org-budsjett-flagget. Romslig her: flyten prøver org-budsjettet, ikke utbetalingsgrensen.
  await seedPayoutCaps(kit.db.admin, TENANTS);
}, 300_000);

afterAll(async () => {
  consoleSpy?.mockRestore();
  for (const close of closers.splice(0)) await close();
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  await kit?.stop();
}, 120_000);

class StripeFake implements StripePaymentWriter {
  created: string[] = [];
  async createPaymentIntent(input: { amountOre: number; currency: string; metadata: Record<string, string>; idempotencyKey: string }) {
    this.created.push(input.idempotencyKey);
    return { id: `pi_${randomUUID().slice(0, 8)}`, object: "payment_intent" as const, amount: input.amountOre, currency: input.currency.toLowerCase(), status: "requires_payment_method", metadata: input.metadata };
  }
  async getPaymentIntent(id: string) { return { id, object: "payment_intent" as const, amount: 10_000, currency: "nok", status: "requires_payment_method", metadata: {} }; }
  async createRefund(input: { stripePaymentIntentId: string; amountOre: number; idempotencyKey: string }) {
    return { id: `re_${randomUUID().slice(0, 8)}`, object: "refund" as const, amount: input.amountOre, currency: "nok", status: "succeeded", payment_intent: input.stripePaymentIntentId, reason: null };
  }
  async getRefund(id: string) { return { id, object: "refund" as const, amount: 1, currency: "nok", status: "succeeded", payment_intent: "x", reason: null }; }
  async getBalance() { return { object: "balance" as const, available: [], pending: [] }; }
}
const notifier: ClassDNotifier = { ready: () => true, notify: async (_n: ClassDNotification) => undefined };

interface Process {
  readonly url: string;
  readonly stripe: StripeFake;
  readonly fiken: FikenFake;
  readonly finance: FinanceService;
  readonly gateway: ToolGateway;
  readonly killSwitch: KillSwitch;
  /** Linjene oppstarten skrev, og hver senere linje for denne tenanten. */
  readonly startupLines: Array<Record<string, unknown>>;
  readonly logs: () => Array<Record<string, unknown>>;
  readonly identity: IdentityContext;
  /** Neste utførelse går forbi budsjett-blokken i forhåndslesingen (en utdatert eller omgått preflight). */
  blindPreflight: boolean;
}

/** Én «prosess» for én tenant: de ekte oppstartene, en ekte gateway med produksjonsdefinisjonene, og den ekte API-serveren. */
async function startProcess(tenantId: string, env: Record<string, string>): Promise<Process> {
  const pool = kit.db.app;
  const before = printed.length;
  const financeOrg = await financeOrgOrExit(pool, env, "api");
  const startupLines = printed.slice(before);
  const connections = await connectionsOrExit(pool, "api", env, { log: () => undefined });
  runtimes.push(connections);
  const authorityV2 = await authorityV2ForProcess(pool, { owner_person_id: OWNER, tenants: [tenantId] }, env);
  const stripe = new StripeFake();
  const fiken = new FikenFake();
  const finance = new FinanceService(
    pool, () => fiken, { getCredentials: async () => ({ secretKey: "sk_test_fixture_not_real" }) }, () => stripe, () => "whsec-fixture", () => tenantId,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    financeOrg.serviceOptions
  );
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch,
    authority: { owner_person_id: OWNER, owner_tenants: [tenantId] }, ...authorityV2.policy
  });
  const secrets = { name: "mc10-flow", get: async (ref: string) => (ref === "JARVIS_NEONOMICS_CLIENT_SECRET" ? null : `fixture-${ref}`) };
  const gateway = new ToolGateway(pool, policy, secrets, undefined, undefined, {
    classDPipeline: { enforce: true, notifier },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [tenantId], internalRefs: new Set(["JARVIS_BUSINESS_INTERNAL_TOKEN"]) },
    ...connections.gateway
  });
  const state: { blind: boolean } = { blind: false };
  const real = new FinanceTransport(finance, { getCredentials: async () => ({ refreshToken: "t", companySlug: "firma" }) }, new FinanceReconciliationService(pool));
  const transport: ToolTransport = {
    invoke: async (action, parameters, credential, context, signal) => {
      const out = await (real.invoke as (...a: unknown[]) => ReturnType<FinanceTransport["invoke"]>)(action, parameters, credential, context, signal);
      if (state.blind && action === "check_submit_payment_intent") {
        const data = out.data as { checks?: Record<string, unknown> } | null;
        if (data?.checks !== undefined) delete data.checks["org_finance"];
      }
      return out;
    }
  };
  for (const tool of firstWaveTools({ finance: transport, finance_stripe: new StripeFinanceTransport(finance) })) gateway.register(tool);
  const identity: IdentityContext = {
    person_id: OWNER, tenant_id: tenantId, memory_space_id: "business", session_id: `s-${tenantId}`, device_id: "dev-mc10", channel: "web", auth_strength: "signed"
  };
  const deps = {
    grants: { verify: async (token: string) => (token === "owner" ? { ok: true, grant: { ...identity, memory_space: "business" } } : { ok: false, reason: "grant_invalid" }) },
    identity: {
      resolveIdentity: async (i: Record<string, string>) => ({
        ok: true,
        identity: { person_id: i["person_id"], tenant_id: i["tenant_id"], memory_space_id: i["memory_space"], session_id: i["session_id"], device_id: i["device_id"], channel: i["channel"], auth_strength: i["auth_strength"] }
      })
    },
    executive: { gateway }, confirmations: new ConfirmationStore(pool), owner: { tenant_id: tenantId, person_id: OWNER }
  } as unknown as ApiDeps;
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const process_: Process = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stripe, fiken, finance, gateway, killSwitch, startupLines, identity,
    logs: () => printed.filter((line) => line["tenant_id"] === tenantId),
    get blindPreflight() { return state.blind; },
    set blindPreflight(value: boolean) { state.blind = value; }
  };
  return process_;
}

type Json = Record<string, unknown>;
const post = async (p: Process, path: string, body: unknown): Promise<{ status: number; body: Json }> => {
  const res = await fetch(`${p.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Json };
};
const data = (r: { body: Json }) => r.body["data"] as Json;
const preview = (p: Process, id: string) => post(p, "/finance/actions", { grant_token: "owner", action: "preview", parameters: { tool: "finance.submit_payment_intent", payment_intent_id: id } });
const request = (p: Process, id: string) => post(p, "/finance/actions", { grant_token: "owner", action: "request", parameters: { tool: "finance.submit_payment_intent", payment_intent_id: id } });
const approve = (p: Process, confirmationId: string) => post(p, "/confirmations", { grant_token: "owner", action: "decide", parameters: { confirmation_id: confirmationId, decision: "approve" } });

async function intent(p: Process, amountOre: number, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await p.finance.createPaymentIntent(p.identity.tenant_id, "business", {
    idempotency_key: `idem-${randomUUID()}`, purpose: "WPMC10 flyt", amount_ore: amountOre, vendor_name: `Motpart ${randomUUID().slice(0, 8)} AS`, account_code: "6540", provider: "fiken",
    counter_account_code: "1920", vendor_provider_ref: "kontakt-1", ...extra
  } as never);
  return created.payment_intent_id;
}
const stateOf = async (id: string) => ((await kit.db.admin.query("SELECT state FROM payment_intents WHERE payment_intent_id = $1", [id])).rows[0] as { state: string }).state;
const orgAudit = async (tenantId: string) =>
  (await kit.db.admin.query("SELECT type, person_id, reason, payload FROM audit_events WHERE tenant_id = $1 AND type IN ('finance_org.denied', 'finance_org.would_deny') ORDER BY audit_id", [tenantId])).rows as Array<{ type: string; person_id: string; reason: string; payload: Json }>;
async function budget(p: Process, hard: string): Promise<void> {
  const out: string[] = [];
  const code = await runFinanceBudgetCli(["publish", "--tenant", p.identity.tenant_id, "--budget", "drift", "--period", "month", "--currency", "NOK", "--hard", hard, "--confirm", p.identity.tenant_id],
    { owner: { owner_person_id: OWNER }, pool: kit.db.admin, io: { out: (l) => out.push(l), err: (l) => out.push(l) } });
  expect(code, out.join("\n")).toBe(0);
}
const confirmationOf = (r: { body: Json }): string => String(data(r)["confirmation_id"]);
const ENFORCE = { JARVIS_MC_FINANCE_ORG: "enforce" };

describe("A: enforce - eierens vei fra CLI-budsjett til utført eller nektet betaling", () => {
  it("innenfor budsjettet utføres nøyaktig én gang uten avslag; over budsjettet nektes forhåndsvisning, forespørsel og utførelse", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "25000");

    const first = await intent(p, 10_000);
    const seen = await preview(p, first);
    expect(data(seen)).toMatchObject({ allowed: true, reason: null });
    expect((data(seen)["state"] as { checks: Json }).checks["org_finance"]).toEqual({ v: 1, mode: "enforce", verdict: "allow", code: null });
    const req = await request(p, first);
    expect(req.status, JSON.stringify(req.body)).toBe(200);
    const done = await approve(p, confirmationOf(req));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(data(done)).toMatchObject({ executed: true, result: { ok: true } });
    expect(p.fiken.calls).toBe(1);
    expect(await stateOf(first)).toBe("provider_acknowledged");
    expect(await orgAudit(t)).toEqual([]);
    // utført ÉN gang og revidert som all annen klasse D (ledgeren og revisjonsraden), uten noe budsjettavslag
    expect((await kit.db.admin.query("SELECT status FROM tool_executions WHERE idempotency_key = $1", [`confirmation:${confirmationOf(req)}`])).rows).toEqual([{ status: "succeeded" }]);
    expect(Number((await kit.db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND tool_id = 'finance' AND action = 'submit_payment_intent'", [t])).rows[0].n)).toBeGreaterThan(0);

    // 10 000 er bundet; 20 000 til gir 30 000 > 25 000: nektet i alle trinn, ingen bekreftelse, ingen leverandørkall
    const over = await intent(p, 20_000);
    const denied = await preview(p, over);
    expect(data(denied)).toMatchObject({ allowed: false, reason: "finance_budget_exceeded" });
    expect(JSON.stringify(denied.body)).not.toContain("25000");
    const refused = await request(p, over);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "not_submittable", reason: "finance_budget_exceeded" });
    expect(p.fiken.calls).toBe(1);
    expect(await stateOf(over)).toBe("draft");
    // forhåndsvisningen er ikke autoritativ: den skriver ingen revisjon, kun signal (preflight)
    expect(await orgAudit(t)).toEqual([]);
    expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal").map((l) => [l["type"], l["stage"], l["code"]])).toEqual([["budget_denied", "preflight", "budget_exceeded"], ["budget_denied", "preflight", "budget_exceeded"]]);
    expect(JSON.stringify(printed)).not.toContain("Motpart");
    expect(p.startupLines).toEqual([{ msg: "mc_finance_org_enabled", mode: "enforce", role: "api" }]);
  });

  it("budsjettet senkes mellom forespørsel og godkjenning: nektet av preflighten; omgått preflight nektes av reservasjonen (revisjon med eieren som aktør)", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "100000");
    const one = await intent(p, 10_000);
    const two = await intent(p, 10_001);
    const reqOne = await request(p, one);
    const reqTwo = await request(p, two);
    expect([reqOne.status, reqTwo.status]).toEqual([200, 200]);
    await budget(p, "5000");

    const blocked = await approve(p, confirmationOf(reqOne));
    expect(blocked.status).toBe(409);
    expect(data(blocked)).toMatchObject({ executed: true, result: { ok: false, reason: "preflight_invalid:finance_budget_exceeded" } });
    expect(await orgAudit(t)).toEqual([]);

    p.blindPreflight = true;
    const reserved = await approve(p, confirmationOf(reqTwo));
    expect(reserved.status).toBe(409);
    expect((data(reserved)["result"] as Json)["ok"]).toBe(false);
    expect(String((data(reserved)["result"] as Json)["reason"])).toContain("finance_budget_exceeded");
    expect(p.fiken.calls).toBe(0);
    expect(await stateOf(one)).toBe("draft");
    expect(await stateOf(two)).toBe("draft");
    expect(await orgAudit(t)).toEqual([expect.objectContaining({ type: "finance_org.denied", person_id: OWNER, reason: "budget_exceeded", payload: expect.objectContaining({ payment_intent_id: two, budget_id: "drift" }) })]);
  });

  it("direkte verktøykall (uten bekreftelsesflyten) nektes likt over budsjett", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "1");
    const id = await intent(p, 10_000);
    const result = await p.gateway.execute({ identity: p.identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: t, payment_intent_id: id }, idempotency_key: `direct-${randomUUID()}` });
    expect(result).toMatchObject({ ok: false, reason: "preflight_invalid:finance_budget_exceeded" });
    expect(p.fiken.calls).toBe(0);
  });

  it("Stripe-innsending er innkreving fra kunde: over budsjettet går den gjennom uten budsjettblokk, revisjon eller signal (presiserer L4)", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "1");
    const id = await intent(p, 10_000, { provider: "stripe", account_code: "kategori" });
    const seen = await preview(p, id);
    expect(data(seen)).toMatchObject({ allowed: true, reason: null });
    expect("org_finance" in (data(seen)["state"] as { checks: Json }).checks).toBe(false);
    const req = await request(p, id);
    const done = await approve(p, confirmationOf(req));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(p.stripe.created).toHaveLength(1);
    expect(p.fiken.calls).toBe(0);
    expect(await stateOf(id)).toBe("provider_acknowledged");
    expect(await orgAudit(t)).toEqual([]);
    expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal")).toEqual([]);
  });
});

describe("B: observe og AV - ingen atferdsendring", () => {
  it.each([["off", {}], ["observe", { JARVIS_MC_FINANCE_ORG: "observe" }]] as const)("%s: betaling over budsjettet går gjennom som før", async (mode, env) => {
    const t = await tenant();
    const p = await startProcess(t, env);
    await budget(p, "1");
    const id = await intent(p, 10_000);
    const seen = await preview(p, id);
    expect(data(seen)).toMatchObject({ allowed: true, reason: null });
    const checks = (data(seen)["state"] as { checks: Json }).checks;
    expect("org_finance" in checks).toBe(mode === "observe");
    const req = await request(p, id);
    const done = await approve(p, confirmationOf(req));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(p.fiken.calls).toBe(1);
    expect(await stateOf(id)).toBe("provider_acknowledged");
    const rows = await orgAudit(t);
    if (mode === "off") {
      expect(rows).toEqual([]);
      expect(p.startupLines).toEqual([]);
      expect(p.logs()).toEqual([]);
    } else {
      expect(rows).toEqual([expect.objectContaining({ type: "finance_org.would_deny", person_id: OWNER, reason: "budget_exceeded" })]);
      expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal").map((l) => l["mode"])).toContain("observe");
    }
  });
});

describe("C: forrang - de andre portene vinner over budsjettet", () => {
  const submit = (p: Process, id: string) =>
    p.gateway.execute({ identity: p.identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: p.identity.tenant_id, payment_intent_id: id }, idempotency_key: `direct-${randomUUID()}` });

  it("finansnødbryteren (finance_kill_switch): grunnen er nødbryteren, aldri budsjettet, og ingen budsjettrevisjon", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "1");
    const id = await intent(p, 10_000);
    await p.finance.enableKillSwitch(t, OWNER, "flyt");
    const result = await submit(p, id);
    expect(result).toMatchObject({ ok: false, reason: "preflight_invalid:finance_kill_switch_active" });
    expect(await orgAudit(t)).toEqual([]);
    expect(p.fiken.calls).toBe(0);
    expect(await stateOf(id)).toBe("draft");
  });

  it("org A sin identitet, parameter eller bekreftelse kan aldri utføre på org B sin intent (D-MC-07), og org A sitt budsjett belastes aldri av det", async () => {
    const a = await tenant();
    const b = await tenant();
    const pa = await startProcess(a, ENFORCE);
    const pb = await startProcess(b, ENFORCE);
    await budget(pa, "1000000");
    await budget(pb, "1000000");
    const foreign = await intent(pb, 10_000);
    const byId = await pa.gateway.execute({ identity: pa.identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: a, payment_intent_id: foreign }, idempotency_key: `direct-${randomUUID()}` });
    expect(byId).toMatchObject({ ok: false, reason: "credential_ref_unresolved" });
    const byTenant = await pa.gateway.execute({ identity: pa.identity, tool_id: "finance", action: "submit_payment_intent", parameters: { tenant_id: b, payment_intent_id: foreign }, idempotency_key: `direct-${randomUUID()}` });
    expect(byTenant).toMatchObject({ ok: false, reason: "scope_mismatch:tenant_id" });
    const reqB = await request(pb, foreign);
    expect(reqB.status, JSON.stringify(reqB.body)).toBe(200);
    expect((await approve(pa, confirmationOf(reqB))).status).toBe(404);
    expect(pa.fiken.calls).toBe(0);
    expect(pb.fiken.calls).toBe(0);
    expect(await stateOf(foreign)).toBe("draft");
    expect(await orgAudit(a)).toEqual([]);
    expect((await approve(pb, confirmationOf(reqB))).status).toBe(200);
    expect(pb.fiken.calls).toBe(1);
  });

  it("mottakerpolicy: org A sin leverandørbinding godkjenner aldri org B sin betaling (§21: feil orgs mottakerpolicy kan aldri brukes), også med budsjettet PÅ", async () => {
    const a = await tenant();
    const b = await tenant();
    const pa = await startProcess(a, ENFORCE);
    const pb = await startProcess(b, ENFORCE);
    await budget(pa, "1000000");
    await budget(pb, "1000000");
    const ref = "cus_mc10_shared";
    const vendorA = (await pa.finance.createVendor(a, "business", "Felles leverandør", OWNER)).vendor_id;
    await pa.finance.bindVendorProvider(a, "business", vendorA, "fiken", ref, OWNER);
    const vendorB = (await pb.finance.createVendor(b, "business", "Felles leverandør", OWNER)).vendor_id;
    const create = async (p: Process, vendorId: string) => (await p.finance.createPaymentIntent(p.identity.tenant_id, "business", {
      idempotency_key: `idem-${randomUUID()}`, purpose: "WPMC10 flyt", amount_ore: 10_000, vendor_name: "Felles leverandør", vendor_id: vendorId, vendor_provider_ref: ref, account_code: "6540", counter_account_code: "1920", provider: "fiken"
    } as never)).payment_intent_id;

    // org A sin leverandør finnes ikke for org B
    await expect(create(pb, vendorA)).rejects.toThrow(/vendor/i);
    // org B sin egen leverandør med org A sin bundne referanse er ubundet for org B: nektet, ingen leverandørkall
    const foreignRef = await create(pb, vendorB);
    const denied = await submit(pb, foreignRef);
    expect(denied.ok).toBe(false);
    expect((denied as { reason: string }).reason).toBe("preflight_invalid:vendor_binding_invalid:binding_mismatch");
    expect(pb.fiken.calls).toBe(0);
    expect(await stateOf(foreignRef)).toBe("draft");
    // KONTROLL: hos org A, som har bundet referansen, går den samme betalingen gjennom
    expect(await submit(pa, await create(pa, vendorA))).toMatchObject({ ok: true });
    expect(pa.fiken.calls).toBe(1);
  });

  it("nødbryteren i policy (PolicyGateway): grunnen er nødbryteren, ikke budsjettet, og budsjettet leses ikke", async () => {
    const t = await tenant();
    const p = await startProcess(t, ENFORCE);
    await budget(p, "1");
    const id = await intent(p, 10_000);
    // KONTROLL: uten nødbryteren er det budsjettet som nekter
    expect(await submit(p, id)).toMatchObject({ ok: false, reason: "preflight_invalid:finance_budget_exceeded" });
    const signalsBefore = p.logs().filter((l) => l["msg"] === "mc_finance_org_signal").length;
    p.killSwitch.activate("flyt");
    const result = await submit(p, id);
    expect(result.ok).toBe(false);
    expect(String((result as { reason: string }).reason)).toContain("kill_switch");
    expect(String((result as { reason: string }).reason)).not.toContain("budget");
    expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal")).toHaveLength(signalsBefore);
    expect(await orgAudit(t)).toEqual([]);
    expect(p.fiken.calls).toBe(0);
  });

  it("MC-6a: en tilbakekalt Fiken-tilkobling gir connection_unavailable (budsjettet vurderes ikke)", async () => {
    const t = await tenant();
    const env = { ...ENFORCE, JARVIS_MC_CONNECTIONS: "enforce", JARVIS_ENV: "prod" };
    const p = await startProcess(t, env);
    await budget(p, "1");
    const run = async (argv: string[]): Promise<string> => {
      const out: string[] = [];
      const code = await runConnectionsCli(argv, { owner: { owner_person_id: OWNER }, pool: kit.db.admin, env: { JARVIS_MC_CONNECTIONS: "enforce", JARVIS_ENV: "prod" }, catalog: connectorCatalogFromRegistry(), signals: { emit: () => undefined }, io: { out: (l) => out.push(l), err: (l) => out.push(l) } });
      expect(code, out.join("\n")).toBe(0);
      return out.join("\n");
    };
    const registered = await run(["register", "--tenant", t, "--environment", "prod", "--mode", "restricted_finance", "--connector", "fiken", "--label", "acct_mc10", "--data-class", "SECRET_RESTRICTED", "--confirm", t]);
    const connectionId = (/registrert (conn_[a-z2-7]{26})/.exec(registered) as RegExpExecArray)[1] as string;
    await run(["link", "--tenant", t, "--connection", connectionId, "--secret-ref", await kit.secretRef(t, "prod", "fiken"), "--confirm", connectionId]);
    await run(["verify", "--tenant", t, "--connection", connectionId, "--outcome", "verified", "--expires", new Date(Date.now() + 30 * 86_400_000).toISOString(), "--confirm", connectionId]);
    await run(["activate", "--tenant", t, "--connection", connectionId, "--confirm", connectionId]);
    const id = await intent(p, 10_000);
    // KONTROLL: med en aktiv tilkobling er det budsjettet som nekter
    expect(await submit(p, id)).toMatchObject({ ok: false, reason: "preflight_invalid:finance_budget_exceeded" });
    const signalsBefore = p.logs().filter((l) => l["msg"] === "mc_finance_org_signal").length;
    await run(["revoke", "--tenant", t, "--connection", connectionId, "--reason", "leak", "--confirm", connectionId]);
    expect(await submit(p, id)).toMatchObject({ ok: false, reason: "connection_unavailable" });
    expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal")).toHaveLength(signalsBefore);
    expect(await orgAudit(t)).toEqual([]);
    expect(p.fiken.calls).toBe(0);
  });

  it("MC-7: policyen nekter klasse D - authority-avslaget vinner over budsjettet", async () => {
    const t = await tenant();
    const env = { ...ENFORCE, JARVIS_MC_AUTHORITY_V2: "enforce" };
    const policy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as AuthorityPolicy;
    (policy.classes.D as { authority: string }).authority = "deny";
    const published = await new AuthorityPolicyService(kit.db.admin).publish({ tenant_id: t, policy, reason: "flyttest", actor_person_id: OWNER });
    expect(published.ok).toBe(true);
    const p = await startProcess(t, env);
    await budget(p, "1");
    const id = await intent(p, 10_000);
    // KONTROLL: uten policyen (en ellers lik tenant) er det budsjettet som nekter
    const other = await tenant();
    const po = await startProcess(other, ENFORCE);
    await budget(po, "1");
    expect(await submit(po, await intent(po, 10_000))).toMatchObject({ ok: false, reason: "preflight_invalid:finance_budget_exceeded" });
    const result = await submit(p, id);
    expect(result.ok).toBe(false);
    // authority v2 sin klientkode (ingen orakel for hvorfor); budsjettet vurderes aldri
    expect((result as { reason: string }).reason).toBe("action_not_permitted");
    expect(p.logs().filter((l) => l["msg"] === "mc_finance_org_signal")).toEqual([]);
    expect(await orgAudit(t)).toEqual([]);
    expect(p.fiken.calls).toBe(0);
  });
});

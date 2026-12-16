import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROVIDER_VERIFICATION_STATUSES, PROVIDER_VERIFICATION_TRANSITIONS, type ProviderVerificationRow, type ProviderVerificationStatus } from "@jarvis/contracts";
import { ProviderVerificationError, ProviderVerificationService, seedProviderOnClient, withTenantTransaction } from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a (K6): `ProviderVerificationService` mot ekte Postgres: seeding ved organisasjonens opprettelse (idempotent), hele tilstandsmaskinen (inkl. ulovlige overganger og eierens fritak), re-kjøring ved endring, evaluatoren (`blocks`), hendelser og revisjon uten evidens/verdi,
 * tenant-isolasjon, tolerant lesing og samtidighet. Alt sammensatt; evidensreferanser er ugjennomsiktige id-er.
 */
const A = "tenant-a";
const B = "tenant-b";
let kit: ConnectionsKit;

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return e instanceof ProviderVerificationError ? `${e.code}${e.problems.length > 0 ? `:${e.problems.join(",")}` : ""}` : `?:${(e as Error).message}`;
  }
};

let providerSeq = 0;
const nextProvider = (): string => `prov_${++providerSeq}`;

async function seeded(tenant = A, provider = nextProvider()): Promise<{ provider: string; legal: ProviderVerificationRow; technical: ProviderVerificationRow }> {
  await kit.providers.seedForOrganization(tenant, [provider], ACTOR);
  const rows = await kit.providers.list(tenant, { provider });
  return { provider, legal: rows.find((r) => r.kind === "legal")!, technical: rows.find((r) => r.kind === "technical")! };
}

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-prov", [A, B]);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("A: seeding ved organisasjonens opprettelse", () => {
  it("seeder en juridisk og en teknisk rad per provider (not_started, begge funksjoner sperret), med seeded-hendelse og revisjon; en ny kjøring er idempotent", async () => {
    const p1 = nextProvider();
    const p2 = nextProvider();
    const res = await kit.providers.seedForOrganization(A, [p1, p2], ACTOR, "corr-1");
    expect(res).toEqual({ seeded: 4 });
    const rows = await kit.providers.list(A, { provider: p1 });
    expect(rows.map((r) => [r.kind, r.status, [...r.blocks]])).toEqual([["legal", "not_started", ["ai_data_egress", "delegated_person_data"]], ["technical", "not_started", ["ai_data_egress", "delegated_person_data"]]]);
    expect(rows[0]).toMatchObject({ tenant_id: A, provider: p1, evidence_ref: null, verified_at: null, expires_at: null, created_by: ACTOR });
    const events = await kit.providers.events(A, rows[0]!.verification_id);
    expect(events).toEqual([expect.objectContaining({ event_type: "seeded", from_status: null, to_status: "not_started", reason_code: "seeded", actor: ACTOR, correlation: "corr-1" })]);
    const audit = (await kit.auditRows(A, "provider_verification.seeded")).filter((r) => r.payload["provider"] === p1);
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ decision: "ALLOW", person_id: "owner-1" });
    // idempotent: ingen nye rader, hendelser eller revisjon
    const again = await kit.providers.seedForOrganization(A, [p1, p2], ACTOR);
    expect(again).toEqual({ seeded: 0 });
    expect(await kit.providers.events(A, rows[0]!.verification_id)).toHaveLength(1);
    expect((await kit.auditRows(A, "provider_verification.seeded")).filter((r) => r.payload["provider"] === p1)).toHaveLength(2);
    // en delvis seeding (kun én ny provider) gir kun de nye
    expect(await kit.providers.seedForOrganization(A, [p1, nextProvider()], ACTOR)).toEqual({ seeded: 2 });
  });

  it("avvisning med faste koder: ugyldig slug, duplikat, aktør, korrelasjon, ukjent tenant; ingen provider = ingenting", async () => {
    expect(await code(kit.providers.seedForOrganization(A, ["Bad-Slug"], ACTOR))).toBe("input_invalid:provider_invalid");
    expect(await code(kit.providers.seedForOrganization(A, ["x"], ACTOR))).toBe("input_invalid:provider_invalid");
    expect(await code(kit.providers.seedForOrganization(A, ["dup_one", "dup_one"], ACTOR))).toBe("input_invalid:provider_duplicate");
    expect(await code(kit.providers.seedForOrganization(A, ["ok_one"], "Eier"))).toBe("actor_invalid");
    expect(await code(kit.providers.seedForOrganization(A, ["ok_one"], ACTOR, "bad corr"))).toBe("correlation_invalid");
    expect(await code(kit.providers.seedForOrganization("tenant-finnes-ikke", ["ok_one"], ACTOR))).toBe("tenant_not_found");
    expect(await kit.providers.seedForOrganization(A, [], ACTOR)).toEqual({ seeded: 0 });
    expect(await kit.providers.list(A, { provider: "ok_one" })).toHaveLength(0);
  });

  it("tenanter er isolert: B ser aldri A sine rader, og en id fra A gir verification_not_found i B", async () => {
    const { legal } = await seeded(A);
    expect(await kit.providers.get(B, legal.verification_id)).toBeNull();
    expect((await kit.providers.list(B)).every((r) => r.tenant_id === B)).toBe(true);
    expect(await code(kit.providers.start(B, legal.verification_id, ACTOR, null))).toBe("verification_not_found");
    expect(await code(kit.providers.waive(B, legal.verification_id, ACTOR, "decision:1", null))).toBe("verification_not_found");
    expect((await kit.providers.get(A, legal.verification_id))!.status).toBe("not_started");
  });
});

describe("B: tilstandsmaskinen", () => {
  it("start -> pass -> expire, hver med ÉN hendelse og en revisjonsrad uten evidens; verified_at og expires_at er satt av databasen/tjenesten", async () => {
    const { legal } = await seeded();
    const started = await kit.providers.start(A, legal.verification_id, ACTOR, "case:1001");
    expect(started).toMatchObject({ changed: true, row: { status: "pending", evidence_ref: "case:1001" } });
    const future = new Date(kit.clock.getTime() + 30 * 86_400_000);
    const passed = await kit.providers.pass(A, legal.verification_id, ACTOR, "doc:legal-1", future);
    expect(passed.row).toMatchObject({ status: "passed", evidence_ref: "doc:legal-1", expires_at: future.toISOString() });
    expect(passed.row.verified_at).not.toBeNull();
    const expired = await kit.providers.expire(A, legal.verification_id, ACTOR);
    expect(expired.row.status).toBe("expired");
    const events = (await kit.providers.events(A, legal.verification_id)).map((e) => `${e.from_status ?? ""}>${e.to_status}:${e.event_type}:${e.reason_code}`);
    expect(events).toEqual([">not_started:seeded:seeded", "not_started>pending:started:evidence_registered", "pending>passed:passed:evidence_registered", "passed>expired:expired:expired"]);
    const changed = (await kit.auditRows(A, "provider_verification.changed")).filter((r) => r.payload["verification_id"] === legal.verification_id);
    expect(changed).toHaveLength(3);
    for (const r of changed) {
      expect(r.decision).toBe("ALLOW");
      expect(Object.keys(r.payload).sort()).toEqual(["actor", "event_type", "from_status", "kind", "provider", "to_status", "verification_id"]);
      expect(JSON.stringify(r.payload)).not.toMatch(/doc:|case:/);
    }
  });

  it("pass krever evidens og en gyldig frist (fremtid, høyst ti år), evidensen må være en ugjennomsiktig referanse (ikke verdi-lignende), og start uten evidens bruker årsaken started", async () => {
    const { legal } = await seeded();
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    expect((await kit.providers.events(A, legal.verification_id)).at(-1)!.reason_code).toBe("started");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, undefined as unknown as string, null))).toBe("evidence_required");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "has space", null))).toBe("input_invalid:evidence_ref_invalid");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "a".repeat(40), null))).toBe("input_invalid:evidence_ref_invalid");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:" + "x".repeat(300), null))).toBe("input_invalid:evidence_ref_invalid");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", new Date(kit.clock.getTime() - 1000)))).toBe("expiry_invalid");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", new Date(kit.clock.getTime() + 11 * 366 * 86_400_000)))).toBe("expiry_invalid");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", new Date("invalid")))).toBe("expiry_invalid");
    expect((await kit.providers.get(A, legal.verification_id))!.status).toBe("pending");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", new Date(kit.clock.getTime() + 10 * 365 * 86_400_000)))).toBe("OK");
  });

  it("verdi-grensen er EKSAKT 32 tegn (B97): en løper på 31 bokstaver/sifre er en referanse, 32 og 33 er verdi-lignende, for evidens, aktør og korrelasjon; tegn som deler løpen gjør lengre referanser lovlige", async () => {
    const run = (n: number): string => "a1".repeat(Math.ceil(n / 2)).slice(0, n);
    expect([run(31).length, run(32).length, run(33).length]).toEqual([31, 32, 33]);
    // evidens: 32 og 33 nektes før noe skrives; 31 godtas
    const ev = await seeded();
    await kit.providers.start(A, ev.legal.verification_id, ACTOR, null);
    expect(await code(kit.providers.pass(A, ev.legal.verification_id, ACTOR, run(32), null))).toBe("input_invalid:evidence_ref_invalid");
    expect(await code(kit.providers.pass(A, ev.legal.verification_id, ACTOR, run(33), null))).toBe("input_invalid:evidence_ref_invalid");
    expect((await kit.providers.get(A, ev.legal.verification_id))!.status).toBe("pending");
    expect(await code(kit.providers.pass(A, ev.legal.verification_id, ACTOR, run(31), null))).toBe("OK");
    expect((await kit.providers.get(A, ev.legal.verification_id))!).toMatchObject({ status: "passed", evidence_ref: run(31) });
    // tegn som deler løpen: 16 + ":" + 16 (33 tegn) og to løper på 31 skilt av "." er referanser, ikke verdier
    for (const ref of [`${run(16)}:${run(16)}`, `${run(31)}.${run(31)}`]) {
      const split = await seeded();
      await kit.providers.start(A, split.technical.verification_id, ACTOR, null);
      expect(await code(kit.providers.pass(A, split.technical.verification_id, ACTOR, ref, null)), ref).toBe("OK");
    }
    // aktør (etter «person:»): 31 godtas, 32 og 33 nektes
    const actorRow = await seeded();
    expect(await code(kit.providers.start(A, actorRow.legal.verification_id, `person:${run(32)}`, null))).toBe("actor_invalid");
    expect(await code(kit.providers.start(A, actorRow.legal.verification_id, `person:${run(33)}`, null))).toBe("actor_invalid");
    expect((await kit.providers.get(A, actorRow.legal.verification_id))!.status).toBe("not_started");
    expect(await code(kit.providers.start(A, actorRow.legal.verification_id, `person:${run(31)}`, null))).toBe("OK");
    // korrelasjon: 31 godtas, 32 og 33 nektes
    const corrRow = await seeded();
    expect(await code(kit.providers.start(A, corrRow.legal.verification_id, ACTOR, null, run(32)))).toBe("correlation_invalid");
    expect(await code(kit.providers.start(A, corrRow.legal.verification_id, ACTOR, null, run(33)))).toBe("correlation_invalid");
    expect((await kit.providers.get(A, corrRow.legal.verification_id))!.status).toBe("not_started");
    expect(await code(kit.providers.start(A, corrRow.legal.verification_id, ACTOR, null, run(31)))).toBe("OK");
  });

  it("fristen valideres mot tjenestens EGEN klokke (ikke databasens): nøyaktig klokken er ugyldig, ett millisekund frem er gyldig, og taket er 10 x 366 dager frem fra klokken (inklusiv)", async () => {
    const year = 366 * 86_400_000;
    const ahead = new Date(Date.now() + 5 * year);
    const behind = new Date(Date.now() - 5 * year);
    const svcAhead = new ProviderVerificationService(kit.db.admin, { now: () => ahead });
    const svcBehind = new ProviderVerificationService(kit.db.admin, { now: () => behind });
    const { legal, technical } = await seeded();
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    await kit.providers.start(A, technical.verification_id, ACTOR, null);
    // klokken ligger FORAN databasen: en frist lik klokken er ugyldig (ms <= nå), selv om databasen alene ville godtatt den
    expect(await code(svcAhead.pass(A, legal.verification_id, ACTOR, "doc:1", new Date(ahead.getTime())))).toBe("expiry_invalid");
    expect((await kit.providers.get(A, legal.verification_id))!.status).toBe("pending");
    expect(await code(svcAhead.pass(A, legal.verification_id, ACTOR, "doc:1", new Date(ahead.getTime() + 1)))).toBe("OK");
    // klokken ligger BAK databasen: taket er klokken + 10 x 366 dager (inklusiv), og ett millisekund over er ugyldig, selv om databasen alene ville godtatt begge
    expect(await code(svcBehind.pass(A, technical.verification_id, ACTOR, "doc:2", new Date(behind.getTime() + 10 * year + 1)))).toBe("expiry_invalid");
    expect((await kit.providers.get(A, technical.verification_id))!.status).toBe("pending");
    expect(await code(svcBehind.pass(A, technical.verification_id, ACTOR, "doc:2", new Date(behind.getTime() + 10 * year)))).toBe("OK");
    expect((await kit.providers.get(A, technical.verification_id))!.expires_at).toBe(new Date(behind.getTime() + 10 * year).toISOString());
  });

  it("start åpner kun en verifisering som ikke er startet: på en godkjent rad er årsaken «started» ikke en re-kjøringsårsak (reason_invalid), og raden røres ikke (kun rerun åpner den igjen)", async () => {
    const { legal } = await seeded();
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    await kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", null);
    expect(await code(kit.providers.start(A, legal.verification_id, ACTOR, null))).toBe("reason_invalid");
    expect(await code(kit.providers.start(A, legal.verification_id, ACTOR, "doc:2"))).toBe("reason_invalid");
    expect((await kit.providers.get(A, legal.verification_id))!.status).toBe("passed");
    expect((await kit.providers.events(A, legal.verification_id)).map((e) => e.event_type)).toEqual(["seeded", "started", "passed"]);
  });

  it("ulovlige overganger gir transition_illegal (ikke_startet -> godkjent, feilet -> godkjent, utløpt -> godkjent, godkjent -> fritatt), og samme status er en no-op uten ny hendelse", async () => {
    const { legal } = await seeded();
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", null))).toBe("transition_illegal:not_started>passed");
    expect(await code(kit.providers.fail(A, legal.verification_id, ACTOR, null))).toBe("transition_illegal:not_started>failed");
    expect(await code(kit.providers.expire(A, legal.verification_id, ACTOR))).toBe("transition_illegal:not_started>expired");
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    const noop = await kit.providers.start(A, legal.verification_id, ACTOR, null);
    expect(noop.changed).toBe(false);
    await kit.providers.fail(A, legal.verification_id, ACTOR, "case:9");
    expect(await code(kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", null))).toBe("transition_illegal:failed>passed");
    expect(await code(kit.providers.expire(A, legal.verification_id, ACTOR))).toBe("transition_illegal:failed>expired");
    expect((await kit.providers.events(A, legal.verification_id)).map((e) => e.event_type)).toEqual(["seeded", "started", "failed"]);
    const second = await seeded();
    await kit.providers.start(A, second.legal.verification_id, ACTOR, null);
    await kit.providers.pass(A, second.legal.verification_id, ACTOR, "doc:2", null);
    expect(await code(kit.providers.waive(A, second.legal.verification_id, ACTOR, "decision:1", null))).toBe("transition_illegal:passed>waived");
    expect(await code(kit.providers.start(A, "pver_" + "a".repeat(26), ACTOR, null))).toBe("verification_not_found");
    expect(await code(kit.providers.start(A, "", ACTOR, null))).toBe("verification_not_found");
  });

  it("tilstandsmaskinen i tjenesten dekker nøyaktig kontraktens overgangstabell: hver lovlig overgang er mulig via en offentlig operasjon, og alle andre avvises", async () => {
    const allowed = new Set<string>();
    for (const from of PROVIDER_VERIFICATION_STATUSES) for (const to of PROVIDER_VERIFICATION_TRANSITIONS[from]) allowed.add(`${from}>${to}`);
    // bygg en rad i hver startstatus og prøv hver målstatus via riktig operasjon
    const reach = async (target: ProviderVerificationStatus): Promise<string> => {
      const { legal } = await seeded();
      const id = legal.verification_id;
      const exp = new Date(kit.clock.getTime() + 86_400_000);
      if (target === "pending") await kit.providers.start(A, id, ACTOR, null);
      if (target === "passed") {
        await kit.providers.start(A, id, ACTOR, null);
        await kit.providers.pass(A, id, ACTOR, "doc:1", exp);
      }
      if (target === "failed") {
        await kit.providers.start(A, id, ACTOR, null);
        await kit.providers.fail(A, id, ACTOR, null);
      }
      if (target === "expired") {
        await kit.providers.start(A, id, ACTOR, null);
        await kit.providers.pass(A, id, ACTOR, "doc:1", exp);
        await kit.providers.expire(A, id, ACTOR);
      }
      if (target === "waived") await kit.providers.waive(A, id, ACTOR, "decision:1", exp);
      return id;
    };
    const attempt = async (id: string, to: ProviderVerificationStatus): Promise<string> => {
      const exp = new Date(kit.clock.getTime() + 86_400_000);
      switch (to) {
        case "pending": return code(kit.providers.rerun(A, (await kit.providers.get(A, id))!.provider, "owner_decision", ACTOR).then(() => undefined));
        case "passed": return code(kit.providers.pass(A, id, ACTOR, "doc:2", exp));
        case "failed": return code(kit.providers.fail(A, id, ACTOR, null));
        case "expired": return code(kit.providers.expire(A, id, ACTOR));
        case "waived": return code(kit.providers.waive(A, id, ACTOR, "decision:2", exp));
        case "not_started": return "n/a";
      }
    };
    for (const from of PROVIDER_VERIFICATION_STATUSES) {
      for (const to of PROVIDER_VERIFICATION_STATUSES) {
        if (to === "not_started" || from === to) continue;
        const id = await reach(from);
        const result = await attempt(id, to);
        // `pending` via rerun er en no-op fra not_started/pending (ingen overgang å gjøre), ellers lovlig fra passed/failed/expired/waived
        const legal = allowed.has(`${from}>${to}`);
        if (to === "pending") expect(result, `${from}>${to}`).toBe("OK");
        else if (legal) expect(result, `${from}>${to}`).toBe("OK");
        else expect(result, `${from}>${to}`).toMatch(/^transition_illegal/);
      }
    }
  }, 120_000);

  it("eierens fritak (waived) krever evidens til beslutningen, sperrer ikke, kan ha en frist, og kan angres ved re-kjøring (D-41: ingen kunstig sperre, men heller ingen skjult)", async () => {
    const { provider, legal } = await seeded();
    expect(await code(kit.providers.waive(A, legal.verification_id, ACTOR, undefined as unknown as string, null))).toBe("evidence_required");
    const w = await kit.providers.waive(A, legal.verification_id, ACTOR, "decision:owner-1", new Date(kit.clock.getTime() + 86_400_000));
    expect(w.row.status).toBe("waived");
    expect((await kit.providers.events(A, legal.verification_id)).at(-1)).toMatchObject({ event_type: "waived", reason_code: "waived_by_owner" });
    // den tekniske raden er fortsatt ikke startet: funksjonen er sperret til også den er godkjent/fritatt
    expect((await kit.providers.blocks(A, provider, "ai_data_egress")).blocked).toBe(true);
    const technical = (await kit.providers.list(A, { provider })).find((r) => r.kind === "technical")!;
    await kit.providers.waive(A, technical.verification_id, ACTOR, "decision:owner-2", null);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: false });
    expect(await kit.providers.blocks(A, provider, "delegated_person_data")).toEqual({ blocked: false });
    await kit.providers.rerun(A, provider, "owner_decision", ACTOR);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "pending" });
  });
});

describe("C: re-kjøring ved endring (D-MC-18)", () => {
  it("rerun sender passed/failed/expired/waived tilbake til pending, nullstiller evidens og frist, sperrer igjen, og er en no-op for pending/not_started; kind avgrenser", async () => {
    const { provider, legal, technical } = await seeded();
    await kit.passProvider(A, provider, new Date(kit.clock.getTime() + 86_400_000));
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: false });
    const onlyLegal = await kit.providers.rerun(A, provider, "terms_changed", ACTOR, "legal");
    expect(onlyLegal).toEqual({ matched: 1, changed: 1 });
    const rows = await kit.providers.list(A, { provider });
    expect(rows.find((r) => r.kind === "legal")).toMatchObject({ status: "pending", evidence_ref: null, expires_at: null });
    expect(rows.find((r) => r.kind === "technical")!.status).toBe("passed");
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "pending" });
    // allerede pending: no-op
    expect(await kit.providers.rerun(A, provider, "terms_changed", ACTOR, "legal")).toEqual({ matched: 1, changed: 0 });
    const all = await kit.providers.rerun(A, provider, "region_changed", ACTOR);
    expect(all).toEqual({ matched: 2, changed: 1 });
    const events = (await kit.providers.events(A, technical.verification_id)).map((e) => `${e.event_type}:${e.reason_code}`);
    expect(events.at(-1)).toBe("rerun:region_changed");
    expect((await kit.providers.events(A, legal.verification_id)).at(-1)).toMatchObject({ event_type: "rerun", reason_code: "terms_changed" });
    // ukjent provider: ingenting å kjøre på nytt
    expect(await kit.providers.rerun(A, "no_such_provider", "terms_changed", ACTOR)).toEqual({ matched: 0, changed: 0 });
  });

  it("rerun på en provider som ikke er startet (not_started) er en no-op: ingen overgang, ingen hendelse, ingen revisjon (ikke en feil)", async () => {
    const { provider, legal, technical } = await seeded();
    const auditBefore = (await kit.auditRows(A, "provider_verification.changed")).length;
    expect(await kit.providers.rerun(A, provider, "terms_changed", ACTOR)).toEqual({ matched: 2, changed: 0 });
    expect(await kit.providers.rerun(A, provider, "terms_changed", ACTOR, "technical")).toEqual({ matched: 1, changed: 0 });
    expect((await kit.providers.list(A, { provider })).map((r) => r.status)).toEqual(["not_started", "not_started"]);
    expect((await kit.providers.events(A, legal.verification_id)).map((e) => e.event_type)).toEqual(["seeded"]);
    expect((await kit.providers.events(A, technical.verification_id)).map((e) => e.event_type)).toEqual(["seeded"]);
    expect((await kit.auditRows(A, "provider_verification.changed")).length).toBe(auditBefore);
  });

  it("rerun avviser en årsak som ikke er en re-kjøringsårsak, og en ugyldig provider/aktør", async () => {
    const { provider } = await seeded();
    expect(await code(kit.providers.rerun(A, provider, "verified" as never, ACTOR))).toBe("reason_invalid");
    expect(await code(kit.providers.rerun(A, provider, "seeded" as never, ACTOR))).toBe("reason_invalid");
    expect(await code(kit.providers.rerun(A, "Bad Provider", "terms_changed", ACTOR))).toBe("input_invalid:provider_invalid");
    expect(await code(kit.providers.rerun(A, provider, "terms_changed", "nobody"))).toBe("actor_invalid");
  });
});

describe("D: evaluatoren over tenantens rader", () => {
  it("blocks() følger statusene: ingen rader, ikke startet, pending, failed, expired, godkjent (frist passert = utløpt) og godkjent (frist frem)", async () => {
    const provider = nextProvider();
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "no_verification" });
    await kit.providers.seedForOrganization(A, [provider], ACTOR);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "not_started" });
    const [legal, technical] = [(await kit.providers.list(A, { provider })).find((r) => r.kind === "legal")!, (await kit.providers.list(A, { provider })).find((r) => r.kind === "technical")!];
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "pending" });
    await kit.providers.fail(A, legal.verification_id, ACTOR, null);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "failed" });
    await kit.providers.rerun(A, provider, "owner_decision", ACTOR, "legal");
    await kit.providers.pass(A, legal.verification_id, ACTOR, "doc:l", new Date(kit.clock.getTime() + 3600_000));
    await kit.providers.start(A, technical.verification_id, ACTOR, null);
    await kit.providers.pass(A, technical.verification_id, ACTOR, "doc:t", null);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: false });
    expect(await kit.providers.blocks(A, provider, "ai_data_egress", new Date(kit.clock.getTime() + 2 * 3600_000))).toEqual({ blocked: true, reason: "expired" });
    // en annen tenant og en annen provider er uberørt
    expect(await kit.providers.blocks(B, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "no_verification" });
    expect(await kit.providers.blocks(A, "other_prov", "ai_data_egress")).toEqual({ blocked: true, reason: "no_verification" });
  });

  it("en seeding med snevrere blocks sperrer kun det den oppgir (en verifisering sperrer bare det den sier)", async () => {
    const provider = nextProvider();
    // tjenesten seeder begge funksjonene som standard; en bevisst snevrere seeding går via den delte seeding-funksjonen
    expect(await withTenantTransaction(kit.db.admin, A, (client) => seedProviderOnClient(client, { tenant_id: A, provider, actor: ACTOR, blocks: ["delegated_person_data"] }))).toBe(2);
    expect((await kit.providers.list(A, { provider })).map((r) => [...r.blocks])).toEqual([["delegated_person_data"], ["delegated_person_data"]]);
    expect(await kit.providers.blocks(A, provider, "delegated_person_data")).toEqual({ blocked: true, reason: "not_started" });
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: false });
  });
});

describe("E: tolerant lesing og samtidighet", () => {
  it("en rad som ikke lar seg tolke hoppes over av list (aldri velter den hele listen) men er en SPERRE for evaluatoren, selv om den andre raden er godkjent (fail closed, ikke fail open); get gir en feil for den", async () => {
    const { provider, legal, technical } = await seeded();
    await kit.passProvider(A, provider);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: false });
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE verification_id = $1", [legal.verification_id]), true);
    const rows = await kit.providers.list(A, { provider });
    expect(rows.map((r) => r.verification_id)).toEqual([technical.verification_id]);
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "failed" });
    expect(await kit.providers.blocks(A, provider, "delegated_person_data")).toEqual({ blocked: true, reason: "failed" });
    // en annen provider er uberørt av den ødelagte raden
    const other = await seeded();
    await kit.passProvider(A, other.provider);
    expect(await kit.providers.blocks(A, other.provider, "ai_data_egress")).toEqual({ blocked: false });
    await expect(kit.providers.get(A, legal.verification_id)).rejects.toThrow();
  });

  it("rowsForEvaluation gir de SAMME radene som evaluatoren ser (en rad som ikke lar seg tolke er en sperrende syntetisk rad og telles), og list melder hver rad den hoppet over (kun id, aldri en verdi); en mottaker som kaster velter ingenting", async () => {
    const { provider, legal, technical } = await seeded();
    await kit.passProvider(A, provider);
    const clean = await kit.providers.rowsForEvaluation(A, provider);
    expect(clean.unreadable).toBe(0);
    expect(clean.rows.map((r) => r.verification_id).sort()).toEqual([legal.verification_id, technical.verification_id].sort());
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE verification_id = $1", [legal.verification_id]), true);
    const reports: Array<{ verification_id: string | null }> = [];
    const reporting = new ProviderVerificationService(kit.db.admin, { now: () => kit.clock, onInvalid: (r) => void reports.push(r) });
    expect((await reporting.list(A, { provider })).map((r) => r.verification_id)).toEqual([technical.verification_id]);
    // list leser hele tenantens rader (provider-filteret gjelder etter tolkingen): en rad som ikke lar seg tolke kan ikke avgjøres å høre til en bestemt provider, så ALLE slike rader i tenanten meldes (også fra tidligere tester i samme tenant)
    expect(reports.map((r) => r.verification_id)).toContain(legal.verification_id);
    expect(reports.every((r) => r.verification_id === null || /^pver_[a-z2-7]{26}$/.test(r.verification_id))).toBe(true);
    const broken = await kit.providers.rowsForEvaluation(A, provider);
    expect(broken.unreadable).toBe(1);
    expect(broken.rows).toHaveLength(2);
    expect(broken.rows.filter((r) => r.status === "failed" && r.created_by === "system:unreadable")).toHaveLength(1);
    // en mottaker som kaster velter aldri en lesing
    const throwing = new ProviderVerificationService(kit.db.admin, { now: () => kit.clock, onInvalid: () => { throw new Error("sink_down"); } });
    expect((await throwing.list(A, { provider })).map((r) => r.verification_id)).toEqual([technical.verification_id]);
    // uten mottaker skjer ingenting ekstra
    expect((await kit.providers.list(A, { provider })).map((r) => r.verification_id)).toEqual([technical.verification_id]);
  });

  it("en rad som ikke lar seg tolke meldes uten verdi: kun en GYLDIG verifiserings-id følger med, aldri en vilkårlig tekst eller et annet datatypefelt (rader fra en etterlignet pool)", async () => {
    const validId = `pver_${"a".repeat(26)}`;
    const raws: Array<Record<string, unknown>> = [
      { verification_id: validId, status: "approved" },
      { verification_id: "ikke-en-id med mellomrom", status: "approved" },
      { verification_id: `PVER_${"a".repeat(26)}`, status: "approved" },
      { verification_id: 42, status: "approved" },
      { status: "approved" }
    ];
    const fakePool = {
      connect: async () => ({
        query: async (sql: string) => (/FROM provider_verifications/.test(sql) ? { rows: raws, rowCount: raws.length } : { rows: [], rowCount: 0 }),
        release: () => undefined
      })
    } as unknown as import("pg").Pool;
    const reports: Array<{ verification_id: string | null }> = [];
    const svc = new ProviderVerificationService(fakePool, { onInvalid: (r) => void reports.push(r) });
    expect(await svc.list("tenant-fake")).toEqual([]);
    expect(reports).toEqual([{ verification_id: validId }, { verification_id: null }, { verification_id: null }, { verification_id: null }, { verification_id: null }]);
    expect(JSON.stringify(reports)).not.toContain("mellomrom");
  });

  it("en forgiftet frist leses som utløpt (fail closed)", async () => {
    const { provider, legal, technical } = await seeded();
    await kit.passProvider(A, provider, new Date(kit.clock.getTime() + 86_400_000));
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET expires_at = 'infinity' WHERE verification_id = $1", [legal.verification_id]), true);
    const row = await kit.providers.get(A, legal.verification_id);
    expect(row!.expires_at).toBe("1970-01-01T00:00:00.000Z");
    expect(await kit.providers.blocks(A, provider, "ai_data_egress")).toEqual({ blocked: true, reason: "expired" });
    expect((await kit.providers.get(A, technical.verification_id))!.status).toBe("passed");
  });

  it("to samtidige pass på samme rad: ÉN endrer, den andre er en no-op eller en ulovlig overgang (FOR UPDATE), og det finnes nøyaktig ÉN passed-hendelse", async () => {
    const { legal } = await seeded();
    await kit.providers.start(A, legal.verification_id, ACTOR, null);
    const results = await Promise.allSettled([
      kit.providers.pass(A, legal.verification_id, ACTOR, "doc:1", null), kit.providers.pass(A, legal.verification_id, ACTOR, "doc:2", null), kit.providers.pass(A, legal.verification_id, ACTOR, "doc:3", null)
    ]);
    const changed = results.filter((r) => r.status === "fulfilled" && r.value.changed).length;
    expect(changed).toBe(1);
    expect((await kit.providers.events(A, legal.verification_id)).filter((e) => e.event_type === "passed")).toHaveLength(1);
  });

  it("databasevakten gjelder også uten tjenesten: en direkte statusendring uten hendelse avvises ved commit", async () => {
    const { legal } = await seeded();
    await expect(kit.txn((cl) => cl.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [legal.verification_id]))).rejects.toThrow();
    expect((await kit.providers.get(A, legal.verification_id))!.status).toBe("not_started");
  });
});

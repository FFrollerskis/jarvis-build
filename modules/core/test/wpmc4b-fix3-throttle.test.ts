import type pg from "pg";
import { describe, expect, it } from "vitest";
import { COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS, CompanyLockService, TrustAuditDedupe } from "@jarvis/core";
import { RecordingCompanyLockSignalSink } from "@jarvis/core/testing";

/**
 * WP-MC4b FIKSRUNDE 3 (delta-review B2): strupingen av helsesignalet `policy_unreadable` i Company Lock (B-INFO), uten database. Permanente tester for mutantene N43 og N44 som overlevde fiksrunde 2.
 *  A. (N44) en klokke som gir `NaN`, `Infinity` eller `-Infinity` (en ødelagt injisert klokke) gir ETT signal, ikke et signal per kall; en klokke som hopper 10 minutter bakover gir nøyaktig ETT ekstra signal og strupes så igjen
 *  B. fristen er 60 s, med grensen prøvd ±1 ms (en struping som er for kort eller for lang er begge feil)
 *  C. (N43) kartet er AVGRENSET (FIFO, 2048 nøkler): 6000 ulike tenanter vokser det ikke, de nyeste huskes (strupes), de eldste glemmes (signaleres på nytt); grensen er prøvd på nøyaktig 2048 og 2049
 *  D. `TrustAuditDedupe` direkte: en oppfrisket nøkkel flyttes bakerst (FIFO), og nøkler fra ulike tenanter strupes uavhengig av hverandre
 * `readContextOn` er en offentlig lesing som tar en klient: den prøves her med en stubbet klient hvis ENE policyrad er uleselig (feil kontrollsum), så ingen database er med.
 */

/** Klienten svarer på den ene setningen `readContextOn` kjører: en tier og én policyrad (for tenanten) som er uleselig. */
const unreadablePolicyClient = (tenant: string): pg.PoolClient =>
  ({ query: async () => ({ rows: [{ security_tier: "elevated", policy_rows: [{ tenant_id: tenant, version: 1, policy: {}, policy_digest: "ikke-en-kontrollsum" }] }] }) }) as unknown as pg.PoolClient;

function scene(clock: () => number): { lock: CompanyLockService; sink: RecordingCompanyLockSignalSink; read: (tenant: string) => Promise<unknown> } {
  const sink = new RecordingCompanyLockSignalSink();
  const lock = new CompanyLockService({ mode: "enforce", signals: sink, clock });
  return { lock, sink, read: (tenant) => lock.readContextOn(unreadablePolicyClient(tenant), tenant) };
}
const unreadable = (sink: RecordingCompanyLockSignalSink): number => sink.signals.filter((s) => s.kind === "policy_unreadable" && s.code === "org_lock_policy_unreadable").length;

describe("A: en ødelagt eller bakoverhoppende klokke gir ikke et signal per kall (N44)", () => {
  it("kontroll: en uleselig policy gir signalet `policy_unreadable`, og ikke noe annet signal", async () => {
    const { sink, read } = scene(() => 1_000_000);
    const context = (await read("t-fix3-ctl")) as { policy: unknown; policy_unreadable: boolean };
    expect(context).toMatchObject({ policy: null, policy_unreadable: true });
    expect(sink.signals.map((s) => `${s.kind}|${s.code}|${s.tenant_id}`)).toEqual(["policy_unreadable|org_lock_policy_unreadable|t-fix3-ctl"]);
  });

  it.each([["NaN", Number.NaN], ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY]])("(N44) klokke som gir %s: fem lesinger gir ÉN signalering (veggklokken brukes i stedet), ikke fem", async (_name, value) => {
    const { sink, read } = scene(() => value);
    for (let i = 0; i < 5; i += 1) await read("t-fix3-nan");
    expect(unreadable(sink)).toBe(1);
  });

  it("(N44) en klokke som HOPPER 10 minutter bakover gir nøyaktig ETT ekstra signal (fristen regnes aldri negativ), og strupes så igjen", async () => {
    let now = 1_700_000_000_000;
    const { sink, read } = scene(() => now);
    await read("t-fix3-back");
    expect(unreadable(sink)).toBe(1);
    now += 1_000;
    await read("t-fix3-back");
    expect(unreadable(sink)).toBe(1);
    now = 1_700_000_000_000 - 600_000;
    await read("t-fix3-back");
    expect(unreadable(sink)).toBe(2);
    now += 1_000;
    await read("t-fix3-back");
    await read("t-fix3-back");
    expect(unreadable(sink)).toBe(2);
  });
});

describe("B: fristen er 60 s (grensen prøvd ±1 ms)", () => {
  it("konstanten er 60 000 ms, og samme (tenant, kode) signaleres ikke igjen før 60 s er gått: +59 999 ms er strupet, +60 000 ms signaleres", async () => {
    expect(COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS).toBe(60_000);
    let now = 5_000_000;
    const { sink, read } = scene(() => now);
    await read("t-fix3-edge");
    now += 59_999;
    await read("t-fix3-edge");
    expect(unreadable(sink)).toBe(1);
    now += 1;
    await read("t-fix3-edge");
    expect(unreadable(sink)).toBe(2);
  });

  it("struping er per tenant: to tenanter som veksler (A, B, A, B) gir to signaler, ikke fire", async () => {
    const { sink, read } = scene(() => 9_000_000);
    for (const tenant of ["t-fix3-a", "t-fix3-b", "t-fix3-a", "t-fix3-b"]) await read(tenant);
    expect(unreadable(sink)).toBe(2);
    expect(sink.signals.map((s) => s.tenant_id).sort()).toEqual(["t-fix3-a", "t-fix3-b"]);
  });
});

describe("C: kartet er AVGRENSET til 2048 nøkler (FIFO) (N43)", () => {
  const tenants = Array.from({ length: 6_000 }, (_, i) => `t-fix3-fifo-${i}`);

  it("(N43) 6000 ulike tenanter gir 6000 signaler; de 2048 siste huskes (strupes), den eldste som er glemt signaleres på nytt, og de eldste 100 likeså", async () => {
    const { sink, read } = scene(() => 42_000_000);
    for (const tenant of tenants) await read(tenant);
    expect(unreadable(sink)).toBe(6_000);
    // de 2000 siste er fortsatt innenfor taket: strupet
    for (const tenant of tenants.slice(-2_000)) await read(tenant);
    expect(unreadable(sink)).toBe(6_000);
    // grensen NØYAKTIG: den eldste nøkkelen som fortsatt huskes (nr. 2048 fra slutten) er strupet...
    await read(tenants[tenants.length - 2_048] as string);
    expect(unreadable(sink)).toBe(6_000);
    // ...og nøkkelen rett før (nr. 2049 fra slutten) er glemt og signaleres på nytt
    await read(tenants[tenants.length - 2_049] as string);
    expect(unreadable(sink)).toBe(6_001);
    // de eldste er glemt for lengst: hvert av dem signaleres på nytt (kartet vokser ikke uten grense)
    for (const tenant of tenants.slice(0, 100)) await read(tenant);
    expect(unreadable(sink)).toBe(6_101);
  }, 60_000);
});

describe("D: `TrustAuditDedupe` direkte: FIFO og oppfriskning", () => {
  it("en nøkkel hvis frist er utløpt og som skrives på nytt flyttes BAKERST (nyeste): den er ikke den neste som byttes ut", () => {
    const dedupe = new TrustAuditDedupe(1_000, 3);
    expect(dedupe.shouldWrite("a", 0)).toBe(true);
    expect(dedupe.shouldWrite("b", 10)).toBe(true);
    expect(dedupe.shouldWrite("c", 20)).toBe(true);
    // a er utløpt og oppfriskes: rekkefølgen er nå b, c, a
    expect(dedupe.shouldWrite("a", 1_500)).toBe(true);
    // d fyller kartet over taket: den ELDSTE (b) byttes ut, ikke a
    expect(dedupe.shouldWrite("d", 1_600)).toBe(true);
    expect(dedupe.shouldWrite("a", 1_700)).toBe(false);
    expect(dedupe.shouldWrite("b", 1_700)).toBe(true);
  });

  it("standardtaket er 2048: nøyaktig 2048 nøkler er alle strupet, den 2049. bytter ut den ELDSTE", () => {
    const dedupe = new TrustAuditDedupe(60_000);
    for (let i = 0; i < 2_048; i += 1) expect(dedupe.shouldWrite(`k${i}`, 1_000)).toBe(true);
    for (let i = 0; i < 2_048; i += 1) expect(dedupe.shouldWrite(`k${i}`, 1_001), `k${i}`).toBe(false);
    expect(dedupe.shouldWrite("k2048", 1_002)).toBe(true);
    expect(dedupe.shouldWrite("k1", 1_003)).toBe(false);
    expect(dedupe.shouldWrite("k0", 1_004)).toBe(true);
  });
});

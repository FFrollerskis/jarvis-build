import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { ORG_SWITCH_DENIAL_CODES, type AuthStrength, type IdentityContext } from "@jarvis/contracts";
import { OrgSwitchRequestInconsistent, authorizeProvenDevice, type VerifiedSessionGrant } from "@jarvis/core";
import { mc3Fixtures, startMc3Db, type Cast, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC3 fiks-runde 1: org-switch (service-nivå, EKTE Postgres som runtime-rolle, RLS).
 *  A. revisjonen kan ikke brukes til å bekrefte en motparts identitet: ÉN tilfeldig, delt `switch_ref` i begge radene (ingenting avledet av motpartens tenant-id).
 *  B. ugyldig måltenant-streng (NUL, kontrolltegn, ugyldig Unicode, feil form, ikke-strenger): alltid et avslag med fast kode og én revisjonsrad, aldri et unntak.
 *  C. observe-modus: en switch til en enhetstype som ikke tillater kanalen skriver `identity.channel_binding_would_deny` (som autorisasjonskjernen); kun `enforce` nekter.
 *  D. forespørselen er selvkonsistent (identitet og kilde-grant), ellers feiler switchen lukket FØR noe skrives.
 *  E. policykilden: utilgjengelig eller ugyldig versjon gir en egen, fast avslagskode.
 */
let db: Mc3Db;
let admin: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("wpmc3fix1a");
  admin = db.admin;
  fx = mc3Fixtures(db, "fix1a");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const HEX16 = /^[0-9a-f]{16}$/;
const digests = (value: string): string[] => {
  const out: string[] = [];
  for (const algo of ["sha256", "sha1", "md5", "sha512"]) {
    const hex = createHash(algo).update(value, "utf8").digest("hex");
    out.push(hex, hex.slice(0, 16), hex.slice(0, 8), hex.slice(-16));
    out.push(createHash(algo).update(value, "utf8").digest("base64"));
  }
  return out;
};
const valuesOf = (payload: unknown): string[] => {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") found.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === "object") Object.entries(node).forEach(([k, v]) => { found.push(k); walk(v); });
  };
  walk(payload);
  return found;
};
const allAuditPayloads = async (tenant: string): Promise<Array<{ type: string; reason: string | null; payload: Record<string, unknown> }>> =>
  (await admin.query("SELECT type, reason, payload FROM audit_events WHERE tenant_id = $1 ORDER BY audit_id", [tenant])).rows;

describe("A: switch_ref (ingen revisjonsrad kan bekrefte motpartens identitet)", () => {
  it("begge `session.org_switch`-radene har samme tilfeldige switch_ref (16 hex) og verken counterpart_ref eller target_ref", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { tenantId: "tenant-kilde-fix1a-1" });
    const b = await fx.addOrg(cast, { tenantId: "tenant-mal-fix1a-1" });
    const src = await fx.sourceGrant(svc, cast, a);
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
    const inRow = (await fx.auditRows(b.tenant, "session.org_switch"))[0];
    const outRow = (await fx.auditRows(a.tenant, "session.org_switch")).at(-1);
    expect(inRow?.payload["direction"]).toBe("in");
    expect(outRow?.payload["direction"]).toBe("out");
    expect(String(inRow?.payload["switch_ref"])).toMatch(HEX16);
    expect(inRow?.payload["switch_ref"]).toBe(outRow?.payload["switch_ref"]);
    for (const row of [inRow, outRow]) {
      expect(Object.keys(row?.payload ?? {}).sort()).toEqual(["channel", "direction", "expires_at_ms", "memory_space", "new_segment", "step_up_required", "switch_ref"]);
    }
  });

  it("switch_ref er IKKE en funksjon av tenant-id-ene: ingen hash/prefiks/koding av kilde- eller mål-id (eller person-id) i noen rad i noen av organisasjonene", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { tenantId: "tenant-kilde-fix1a-2" });
    const b = await fx.addOrg(cast, { tenantId: "tenant-mal-fix1a-2" });
    const src = await fx.sourceGrant(svc, cast, a);
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
    await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: "tenant-finnes-ikke-fix1a" }); // et avslag i kilden
    const forbidden = new Set([a.tenant, b.tenant, "tenant-finnes-ikke-fix1a", ...digests(a.tenant), ...digests(b.tenant), ...digests("tenant-finnes-ikke-fix1a")]);
    for (const tenant of [a.tenant, b.tenant]) {
      for (const row of await allAuditPayloads(tenant)) {
        if (!["session.org_switch", "session.org_switch_denied", "session.org_grant_issued"].includes(row.type)) continue;
        for (const value of valuesOf(row.payload)) {
          expect(forbidden.has(value), `${row.type}: ${value}`).toBe(false);
          expect(value.includes(a.tenant) || value.includes(b.tenant), `${row.type}: ${value}`).toBe(false);
        }
      }
    }
  });

  it("en gjetter kan ikke bekrefte «personen byttet til/fra org X»: switch_ref er forskjellig for to like switcher (A->B to ganger) og for ulike par, og lik hverandre aldri", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { tenantId: "tenant-kilde-fix1a-3" });
    const b = await fx.addOrg(cast, { tenantId: "tenant-mal-fix1a-3" });
    const c = await fx.addOrg(cast, { tenantId: "tenant-tre-fix1a-3" });
    const src = await fx.sourceGrant(svc, cast, a);
    const refs: string[] = [];
    for (const target of [b, b, b, c, c, b]) {
      expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: target.tenant })).ok).toBe(true);
      const row = (await fx.auditRows(a.tenant, "session.org_switch")).at(-1);
      refs.push(String(row?.payload["switch_ref"]));
    }
    expect(refs.every((r) => HEX16.test(r))).toBe(true);
    expect(new Set(refs).size).toBe(refs.length);
    // ingen av dem er et av de vanlige «gjette-og-sjekk»-resultatene for noen av id-ene
    const guesses = new Set([...digests(a.tenant), ...digests(b.tenant), ...digests(c.tenant)]);
    for (const ref of refs) expect(guesses.has(ref)).toBe(false);
  });

  it("avslagsraden (kun i kilden) har samme form: switch_ref (16 hex) og ingenting avledet av den oppgitte måltenanten; ingen target_ref", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a);
    const claimed = "tenant-gjettet-fix1a-4";
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: claimed })).toEqual({ ok: false, code: "target_membership_missing" });
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: claimed })).toEqual({ ok: false, code: "target_membership_missing" });
    const rows = (await fx.auditRows(a.tenant, "session.org_switch_denied")).slice(-2);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row.payload)).toEqual(["switch_ref"]);
      expect(String(row.payload["switch_ref"])).toMatch(HEX16);
      expect(digests(claimed)).not.toContain(row.payload["switch_ref"]);
    }
    expect(rows[0]?.payload["switch_ref"]).not.toBe(rows[1]?.payload["switch_ref"]);
  });

  it("de to radene i en bestått switch kan likevel korreleres (samme switch_ref), og ulike switcher har ulike refs", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a);
    for (let i = 0; i < 3; i += 1) await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    const ins = (await fx.auditRows(b.tenant, "session.org_switch")).map((r) => r.payload["switch_ref"]);
    const outs = (await fx.auditRows(a.tenant, "session.org_switch")).map((r) => r.payload["switch_ref"]);
    expect(ins).toHaveLength(3);
    expect(outs).toEqual(ins);
    expect(new Set(ins).size).toBe(3);
  });
});

describe("B: ugyldig måltenant-streng gir alltid et avslag, aldri et unntak", () => {
  const text = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);
  const variants = (b: Org): Array<[string, unknown]> => [
    ["NUL til slutt", `${b.tenant}${text(0)}`],
    ["NUL midt i", `x${text(0)}${b.tenant}`],
    ["mellomrom til slutt", `${b.tenant} `],
    ["mellomrom først", ` ${b.tenant}`],
    ["store bokstaver", b.tenant.toUpperCase()],
    ["kombinerende tegn (NFD)", `${b.tenant}${text(0x301)}`],
    ["løs surrogat", `${b.tenant}${String.fromCharCode(0xd800)}`],
    ["linjeskift", `${b.tenant}${text(10)}`],
    ["SQL-aktig", `${b.tenant}' OR '1'='1`],
    ["__proto__", "__proto__"],
    ["DEL og C1", `${b.tenant}${text(0x7f)}${text(0x85)}`],
    ["ikke-streng: tall", 42],
    ["ikke-streng: objekt", { tenant_id: b.tenant }],
    ["ikke-streng: liste", [b.tenant]],
    ["ikke-streng: null", null],
    ["ikke-streng: undefined", undefined],
    ["tom", ""],
    ["for lang", "x".repeat(200)]
  ];

  it("alle varianter gir { ok: false, code: target_membership_missing }, ingen kaster, hver gir nøyaktig én avslagsrad i kilden og ingenting skrives i måltenanten", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a);
    const list = variants(b);
    const before = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [a.tenant]);
    const targetBefore = { grants: await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant]), audit: await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant]), sessions: await fx.count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant]) };
    for (const [name, value] of list) {
      const outcome = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: value }).catch((err: unknown) => ({ threw: String(err) }));
      expect(outcome, name).toEqual({ ok: false, code: "target_membership_missing" });
    }
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'session.org_switch_denied'", [a.tenant])).toBe(before + list.length);
    expect({ grants: await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant]), audit: await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant]), sessions: await fx.count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [b.tenant]) }).toEqual(targetBefore);
    // og den gyldige formen virker fortsatt
    expect((await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).ok).toBe(true);
  });

  it("en ugyldig streng når aldri måltenantens databasekontekst (kun avslagsraden i kilden: én transaksjon), mens en gyldig, ukjent tenant gir to", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    let connects = 0;
    const counting = {
      connect: async () => { connects += 1; return db.app.connect(); },
      query: (...args: unknown[]) => (db.app.query as (...x: unknown[]) => unknown)(...args)
    } as unknown as pg.Pool;
    const svc = fx.services({ orgPool: counting });
    const src = await fx.sourceGrant(svc, cast, a);
    connects = 0;
    await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: `abc${text(0)}def` });
    expect(connects).toBe(1);
    connects = 0;
    await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: "tenant-ukjent-fix1a" });
    expect(connects).toBe(2);
  });
});

describe("B2: kilde-grant uten nøkkelavtrykk og tenant-typer", () => {
  it("et kilde-grant uten (eller med ugyldig) nøkkelavtrykk gir target_device_not_enrolled med den faste detaljen source_fingerprint_missing; ingenting skrives i målet", async () => {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a);
    const targetBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant]);
    for (const missing of [undefined, "", 42]) {
      const out = await svc.orgs.switchOrg({ identity: src.identity, grant: { ...src.grant, device_key_fingerprint: missing as never }, target_tenant_id: b.tenant });
      expect(out, String(missing)).toEqual({ ok: false, code: "target_device_not_enrolled" });
      const row = (await fx.auditRows(a.tenant, "session.org_switch_denied")).at(-1);
      expect([row?.reason, row?.payload["detail"]], String(missing)).toEqual(["target_device_not_enrolled", "source_fingerprint_missing"]);
    }
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant])).toBe(targetBefore);
  });

  it("grenen «ingen standard-space» (ukjent tenant-type) er uoppnåelig i drift: tenants.kind har en CHECK (person eller business), så en slik tenant kan ikke finnes", async () => {
    await expect(admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-fix1a-kind-annet', 'x', 'annet')")).rejects.toMatchObject({ code: "23514" });
  });
});

describe("C: observe-modus skriver identity.channel_binding_would_deny (som autorisasjonskjernen)", () => {
  it("watch-enhet i måltenanten, kanal web, observe: switchen lykkes og målet får would_deny-raden med modus, enhetstype og kanal", async () => {
    const svc = fx.services({ binding: "observe" });
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const b = await fx.addOrg(cast, { deviceKind: "watch" });
    const src = await fx.sourceGrant(svc, cast, a);
    const out = await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    expect(out.ok).toBe(true);
    const rows = await fx.auditRows(b.tenant, "identity.channel_binding_would_deny");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "channel_not_allowed_for_device_kind", payload: { mode: "observe", device_kind: "watch", channel: "web" }, person_id: cast.person, device_id: b.device });
    expect(rows[0]?.session_id).toBe(out.ok ? out.session_id : "?");
    // raden står i MÅLET, ikke i kilden
    expect(await fx.auditRows(a.tenant, "identity.channel_binding_would_deny")).toHaveLength(0);
  });

  it("samme radform som autorisasjonskjernen skriver for samme enhetstype og kanal (like nøkler og verdier)", async () => {
    const svc = fx.services({ binding: "observe" });
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const b = await fx.addOrg(cast, { deviceKind: "watch" });
    const c = await fx.addOrg(cast, { deviceKind: "watch" });
    const src = await fx.sourceGrant(svc, cast, a);
    await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant });
    const authz = await authorizeProvenDevice(
      { pool: db.app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices, channelBindingMode: "observe" },
      { person_id: cast.person, tenant_id: c.tenant, device_id: c.device, memory_space: "business", channel: "web", auth_strength: "signed", proven_key_fingerprint: cast.fingerprint }
    );
    expect(authz.ok).toBe(true);
    const viaSwitch = (await fx.auditRows(b.tenant, "identity.channel_binding_would_deny"))[0];
    const viaAuthz = (await fx.auditRows(c.tenant, "identity.channel_binding_would_deny"))[0];
    expect(viaSwitch?.payload).toEqual(viaAuthz?.payload);
    expect([viaSwitch?.decision, viaSwitch?.reason]).toEqual([viaAuthz?.decision, viaAuthz?.reason]);
  });

  it("tillatt enhetstype (nettleser, kanal web): ingen would_deny-rad; uten verdi for modusen er den også observe", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const ok = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const watch = await fx.addOrg(cast, { deviceKind: "watch" });
    const observe = fx.services({ binding: "observe" });
    const src = await fx.sourceGrant(observe, cast, a);
    expect((await observe.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: ok.tenant })).ok).toBe(true);
    expect(await fx.auditRows(ok.tenant, "identity.channel_binding_would_deny")).toHaveLength(0);
    // modusen utelatt
    const unset = fx.services({ orgOpts: { channelBindingMode: undefined } });
    const out = await unset.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: watch.tenant });
    expect(out.ok).toBe(true);
    expect(await fx.auditRows(watch.tenant, "identity.channel_binding_would_deny")).toHaveLength(1);
  });

  it("enforce: switchen nektes (target_authorization_failed) og ingenting skrives i målet, heller ikke would_deny", async () => {
    const svc = fx.services({ binding: "enforce" });
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast, { deviceKind: "web_browser" });
    const b = await fx.addOrg(cast, { deviceKind: "watch" });
    const src = await fx.sourceGrant(svc, cast, a);
    const targetAudit = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant]);
    expect(await svc.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "target_authorization_failed" });
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant])).toBe(targetAudit);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant])).toBe(0);
  });
});

describe("D: forespørselen er selvkonsistent (identitet og kilde-grant), ellers feiler switchen lukket FØR noe skrives", () => {
  async function setup(): Promise<{ svc: ReturnType<Fixtures["services"]>; cast: Cast; a: Org; b: Org; identity: IdentityContext; grant: VerifiedSessionGrant }> {
    const svc = fx.services();
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(svc, cast, a);
    return { svc, cast, a, b, identity: src.identity, grant: src.grant };
  }
  const writes = async (tenants: string[]): Promise<number[]> => {
    const out: number[] = [];
    for (const t of tenants) {
      out.push(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [t]), await fx.count("SELECT count(*)::int AS n FROM sessions WHERE tenant_id = $1", [t]), await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [t]));
    }
    return out;
  };

  const mismatches: Array<[string, (w: { b: Org; identity: IdentityContext }) => Partial<IdentityContext>, string]> = [
    ["tenant_id", (w) => ({ tenant_id: w.b.tenant }), "tenant_id"],
    ["person_id", () => ({ person_id: "p-en-annen-person" }), "person_id"],
    ["device_id", () => ({ device_id: "d-en-annen-enhet" }), "device_id"],
    ["session_id", () => ({ session_id: "sess-en-annen-sesjon" }), "session_id"],
    ["channel", () => ({ channel: "voice" }), "channel"],
    ["auth_strength", (w) => ({ auth_strength: (w.identity.auth_strength === "signed" ? "active" : "signed") as AuthStrength }), "auth_strength"]
  ];
  it.each(mismatches)("avvik i %s: kaster OrgSwitchRequestInconsistent (kun feltnavnet i feilen), ingenting skrives i noen tenant", async (_name, patch, field) => {
    const w = await setup();
    const before = await writes([w.a.tenant, w.b.tenant]);
    const error = await w.svc.orgs.switchOrg({ identity: { ...w.identity, ...patch(w) }, grant: w.grant, target_tenant_id: w.b.tenant }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OrgSwitchRequestInconsistent);
    expect((error as OrgSwitchRequestInconsistent).field).toBe(field);
    expect((error as Error).message).toBe(`org_switch_request_inconsistent: ${field}`);
    expect(await writes([w.a.tenant, w.b.tenant])).toEqual(before);
  });

  it("avvik i kilde-grantets felt (ikke identiteten) gir samme feil, og en konsistent forespørsel lykkes", async () => {
    const w = await setup();
    const error = await w.svc.orgs.switchOrg({ identity: w.identity, grant: { ...w.grant, person_id: "p-en-annen-person" }, target_tenant_id: w.b.tenant }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OrgSwitchRequestInconsistent);
    expect((await w.svc.orgs.switchOrg({ identity: w.identity, grant: w.grant, target_tenant_id: w.b.tenant })).ok).toBe(true);
  });

  it("konsistenssjekken kommer FØR utløpssjekken og før enhver revisjon (selv et utløpt grant gir den, uten avslagsrad)", async () => {
    const w = await setup();
    const before = await writes([w.a.tenant, w.b.tenant]);
    const expired = { ...w.grant, expires_at_ms: 1 };
    const error = await w.svc.orgs.switchOrg({ identity: { ...w.identity, person_id: "p-annen" }, grant: expired, target_tenant_id: w.b.tenant }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OrgSwitchRequestInconsistent);
    expect(await writes([w.a.tenant, w.b.tenant])).toEqual(before);
  });
});

describe("E: policykilden ved switch (egen, fast avslagskode)", () => {
  it("utilgjengelig kilde: { ok: false, code: policy_version_unavailable }; avslagsraden har koden og detaljen; ingenting skrives i målet", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const open = fx.services();
    const src = await fx.sourceGrant(open, cast, a);
    const broken = fx.services({ policy: { current: async () => { throw new Error("nede"); } } });
    const targetBefore = await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant]);
    expect(await broken.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "policy_version_unavailable" });
    const row = (await fx.auditRows(a.tenant, "session.org_switch_denied")).at(-1);
    expect(row).toMatchObject({ decision: "DENY", reason: "policy_version_unavailable" });
    expect(row?.payload["detail"]).toBe("policy_version_unavailable");
    expect(String(row?.payload["switch_ref"])).toMatch(HEX16);
    expect(await fx.count("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [b.tenant])).toBe(targetBefore);
    expect(await fx.count("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [b.tenant])).toBe(0);
  });

  it("ugyldig versjon (over int4) og en kilde som henger gir samme kode; detaljen skiller dem", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(fx.services(), cast, a);
    const tooBig = fx.services({ policy: { current: async () => 2147483648 } });
    expect(await tooBig.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "policy_version_unavailable" });
    const hanging = fx.services({ policy: { current: () => new Promise<number | null>(() => undefined) }, grantOpts: { portTimeoutMs: 40 } });
    expect(await hanging.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "policy_version_unavailable" });
    const details = (await fx.auditRows(a.tenant, "session.org_switch_denied")).slice(-2).map((r) => r.payload["detail"]);
    expect(details).toEqual(["policy_version_invalid", "policy_version_unavailable"]);
  });

  it("alle faste koder er dekket: listen er nøyaktig de elleve (ni gamle + en for policykilden + `company_locked` fra WP-MC4b, dekket i `wpmc4b-company-lock`), og de gamle årsakene er uendret", () => {
    expect([...ORG_SWITCH_DENIAL_CODES].sort()).toEqual([
      "company_locked", "idp_degraded", "policy_version_unavailable", "same_tenant", "source_grant_expired", "step_up_required", "target_authorization_failed", "target_device_not_enrolled", "target_membership_missing", "target_membership_unusable", "target_org_not_active"
    ]);
  });

  it("IdP-nektelse er uendret idp_degraded (ikke target_membership_unusable), med fail_closed i revisjonen når kilden er ukjent", async () => {
    const cast = await fx.newCast();
    const a = await fx.addOrg(cast);
    const b = await fx.addOrg(cast);
    const src = await fx.sourceGrant(fx.services(), cast, a);
    const degraded = fx.services({ idpSource: { current: () => "kanskje" as never } });
    expect(await degraded.orgs.switchOrg({ identity: src.identity, grant: src.grant, target_tenant_id: b.tenant })).toEqual({ ok: false, code: "idp_degraded" });
    const row = (await fx.auditRows(a.tenant, "session.org_switch_denied")).at(-1);
    expect(row).toMatchObject({ reason: "idp_degraded", payload: { idp_state: "degraded_long", fail_closed: true } });
  });
});

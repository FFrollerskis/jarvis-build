import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { OrgAdminUsageError, parseOrgAdminArgs, runOrgAdminCli } from "../src/org-admin-cli.ts";
import { seedOwner } from "../src/seed.ts";

/**
 * WP-MC2 (HF3 MC-2): eier-CLI-en for organisasjonsmodellen (`org-admin`), mot ekte Postgres med admin-tilkobling (som på NAS).
 *  A. argumentparsing er streng (ukjent kommando/flagg, duplikater, påkrevde flagg, id-mønster, ikke-attesterbar karens).
 *  B. `status` leser og skriver aldri; `backfill` er dry-run som standard og idempotent.
 *  C. `lifecycle`/`member-*`: dry-run uten --confirm viser planen og den rene beslutningen og skriver ALDRI; feil --confirm = exit 2; avvisninger gir exit 3 uten endring; vellykkede endringer går gjennom de samme tjenestene som testene dekker.
 *  D. kildevakt: ingen hemmeligheter/rå miljølesing i CLI-filene.
 */
const OWNER_TENANT = "tenant-wpmc2oa-owner";
const OWNER_PERSON = "person-wpmc2oa-owner";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc2-oa-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await seedOwner(admin, { tenant_id: OWNER_TENANT, owner_person_id: OWNER_PERSON, owner_display_name: "Eier" });
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await admin.query(sql, params)).rows as T[];

/** En business-tenant med organisasjonsprofil (aktiv), en aktiv eier-medlem og et vanlig medlem. */
async function org(state = "active"): Promise<{ tenant: string; ownerP: string; memberP: string }> {
  seq += 1;
  const tenant = `tenant-wpmc2oa-${seq}`;
  const ownerP = `person-oa-owner-${seq}`;
  const memberP = `person-oa-member-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'A'), ($2, 'B')", [ownerP, memberP]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $3, 'owner', ARRAY['owner']::text[]), ($2, $3, 'member', '{}')", [ownerP, memberP, tenant]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, ownerP, state]);
  return { tenant, ownerP, memberP };
}

function run(argv: string[], membershipV2 = true) {
  const out: string[] = [];
  const err: string[] = [];
  return runOrgAdminCli(argv, { owner: { owner_person_id: OWNER_PERSON, owner_tenant_id: OWNER_TENANT }, pool: admin, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, membershipV2 })
    .then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
}
const stateOf = async (tenant: string) => ((await rows<{ lifecycle_state: string }>("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant]))[0] as { lifecycle_state: string }).lifecycle_state;
const memberOf = async (tenant: string, person: string) => (await rows<{ status: string; org_roles: string[]; epoch: string; limits: Record<string, unknown>; valid_from: Date | null; valid_to: Date | null }>("SELECT status, org_roles, membership_epoch::text AS epoch, limits, valid_from, valid_to FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [tenant, person]))[0];
const events = async (tenant: string) => rows("SELECT from_state, to_state, actor_kind, actor_person_id, reason, evidence_ref, facts FROM org_lifecycle_events WHERE tenant_id = $1 ORDER BY occurred_at, event_id", [tenant]);
const auditCount = async (tenant: string) => ((await rows<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1", [tenant]))[0] as { n: number }).n;

describe("A: argumentparsing er streng", () => {
  it("godtar gyldige kommandoer og samler --fact (flere ulike), avviser alt annet", () => {
    expect(parseOrgAdminArgs(["lifecycle", "--tenant", "tenant-x1", "--to", "offboarding", "--reason", "grunn", "--fact", "owner_confirmed", "--fact", "legal_hold_clear"])).toEqual({
      command: "lifecycle", flags: { tenant: "tenant-x1", to: "offboarding", reason: "grunn" }, facts: ["owner_confirmed", "legal_hold_clear"]
    });
    expect(parseOrgAdminArgs(["backfill"])).toEqual({ command: "backfill", flags: {}, facts: [] });
    const bad: string[][] = [
      [], ["slett"], ["status"], ["status", "--tenant"], ["status", "--tenant", "Stor"], ["status", "--tenant", "a"], ["status", "--tenant", "x1", "--tenant", "x2"], ["status", "--tenant", "tenant-x1", "--oops", "1"], ["status", "tenant-x1"],
      ["lifecycle", "--tenant", "tenant-x1", "--to", "active"], ["lifecycle", "--tenant", "tenant-x1", "--to", "suspended", "--reason", "r", "--fact", "cooling_off_elapsed"],
      ["lifecycle", "--tenant", "tenant-x1", "--to", "suspended", "--reason", "r", "--fact", "owner_confirmed", "--fact", "owner_confirmed"], ["lifecycle", "--tenant", "tenant-x1", "--to", "suspended", "--reason", "r", "--fact", "oppdiktet"],
      ["member-roles", "--tenant", "tenant-x1", "--roles", "owner"], ["member-status", "--tenant", "tenant-x1", "--person", "../x", "--to", "active", "--reason", "r"], ["backfill", "--tenant", "tenant-x1"]
    ];
    for (const argv of bad) expect(() => parseOrgAdminArgs(argv), argv.join(" ")).toThrowError(OrgAdminUsageError);
  });

  it("run: bruksfeil gir exit 2 med bruksmelding og skriver ingenting", async () => {
    const r = await run(["lifecycle", "--tenant", "tenant-x1", "--to", "suspended"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--reason er påkrevd");
    expect(r.err).toContain("bruk:");
    expect((await run([])).code).toBe(2);
  });
});

describe("B: status og backfill", () => {
  it("status viser profil, kapabiliteter, medlemmer og hendelser - og skriver ALDRI (ingen nye audit-rader)", async () => {
    const o = await org("suspended");
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, NULL, 'active', 'migration', 'opprettet')", [`ev-${o.tenant}`, o.tenant]);
    const before = await auditCount(o.tenant);
    const r = await run(["status", "--tenant", o.tenant]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`Organisasjon ${o.tenant}:`);
    expect(r.out).toContain("livssyklus:   suspended");
    expect(r.out).toContain("sesjoner tillatt: true   skriving tillatt: false");
    expect(r.out).toContain(`${o.ownerP}: status=active roller=[owner]`);
    expect(r.out).toContain(`${o.memberP}: status=active roller=[]`);
    expect(r.out).toContain("(start) -> active av migration - opprettet");
    expect(await auditCount(o.tenant)).toBe(before);
    expect((await run(["status", "--tenant", "tenant-finnes-ikke"])).code).toBe(3);
  });

  it("backfill: dry-run lister tenants uten profil; feil --confirm = exit 2; --confirm backfill oppretter profil + hendelse og er idempotent", async () => {
    seq += 1;
    const tenant = `tenant-wpmc2oa-bf-${seq}`;
    const person = `person-oa-bf-${seq}`;
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'X')", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [person, tenant]);
    const dry = await run(["backfill"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(tenant);
    expect(dry.out).toContain("DRY-RUN");
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [tenant])).toEqual([]);
    expect((await run(["backfill", "--confirm", "ja"])).code).toBe(2);
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [tenant])).toEqual([]);
    const done = await run(["backfill", "--confirm", "backfill"]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("Bakfylling fullført");
    expect(await rows("SELECT ownership_relation, owner_person_id, lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant])).toEqual([{ ownership_relation: "owner_controlled", owner_person_id: person, lifecycle_state: "active" }]);
    expect(await events(tenant)).toHaveLength(1);
    const again = await run(["backfill", "--confirm", "backfill"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("Ingenting å endre (idempotent)");
    expect(await events(tenant)).toHaveLength(1);
  });
});

describe("C: lifecycle", () => {
  it("dry-run: planen og den rene beslutningen vises, ingenting skrives (ingen tilstandsendring, ingen hendelse, ingen audit)", async () => {
    const o = await org();
    const before = await auditCount(o.tenant);
    const r = await run(["lifecycle", "--tenant", o.tenant, "--to", "suspended", "--reason", "betaling uteblir"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("active -> suspended");
    expect(r.out).toContain("vurdering: lovlig. Etterpå: sesjoner tillatt=true, skriving tillatt=false");
    expect(r.out).toContain(`--confirm ${o.tenant}`);
    expect(await stateOf(o.tenant)).toBe("active");
    expect(await events(o.tenant)).toEqual([]);
    expect(await auditCount(o.tenant)).toBe(before);
  });

  it("feil --confirm gir exit 2 uten endring; riktig --confirm utfører (hendelse med eieren som aktør), og flagg-AV-merknaden vises kun med flagget AV", async () => {
    const o = await org();
    const wrong = await run(["lifecycle", "--tenant", o.tenant, "--to", "suspended", "--reason", "grunn", "--confirm", "tenant-annet"]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain("NØYAKTIG");
    expect(await stateOf(o.tenant)).toBe("active");
    const off = await run(["lifecycle", "--tenant", o.tenant, "--to", "suspended", "--reason", "grunn"], false);
    expect(off.out).toContain("JARVIS_MC_MEMBERSHIP_V2 er AV");
    const on = await run(["lifecycle", "--tenant", o.tenant, "--to", "suspended", "--reason", "grunn", "--confirm", o.tenant]);
    expect(on.code, on.err).toBe(0);
    expect(on.out).toContain("Utført: active -> suspended");
    expect(on.out).not.toContain("JARVIS_MC_MEMBERSHIP_V2 er AV");
    expect(await stateOf(o.tenant)).toBe("suspended");
    expect(await events(o.tenant)).toEqual([{ from_state: "active", to_state: "suspended", actor_kind: "owner", actor_person_id: OWNER_PERSON, reason: "grunn", evidence_ref: null, facts: {} }]);
  });

  it("regler: ulovlig overgang og manglende fakta gir exit 3 (også i dry-run) og endrer ingenting; attesterte fakta slipper gjennom; evidens lagres", async () => {
    const o = await org();
    const illegal = await run(["lifecycle", "--tenant", o.tenant, "--to", "archived", "--reason", "x", "--confirm", o.tenant]);
    expect(illegal.code).toBe(3);
    expect(illegal.out + illegal.err).toContain("illegal_transition");
    const dryMissing = await run(["lifecycle", "--tenant", o.tenant, "--to", "offboarding", "--reason", "avvikling"]);
    expect(dryMissing.code).toBe(3);
    expect(dryMissing.out).toContain("facts_missing (mangler fakta: owner_confirmed)");
    const missing = await run(["lifecycle", "--tenant", o.tenant, "--to", "offboarding", "--reason", "avvikling", "--confirm", o.tenant]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("mangler: owner_confirmed");
    expect(await stateOf(o.tenant)).toBe("active");
    const ok = await run(["lifecycle", "--tenant", o.tenant, "--to", "offboarding", "--reason", "avvikling", "--fact", "owner_confirmed", "--evidence-ref", "bekreftelse-1", "--confirm", o.tenant]);
    expect(ok.code, ok.err).toBe(0);
    expect(await stateOf(o.tenant)).toBe("offboarding");
    expect(await events(o.tenant)).toEqual([{ from_state: "active", to_state: "offboarding", actor_kind: "owner", actor_person_id: OWNER_PERSON, reason: "avvikling", evidence_ref: "bekreftelse-1", facts: { owner_confirmed: true } }]);
  });

  it("ukjent tilstand = exit 2; ukjent organisasjon = exit 3; ingen sletteutførelse: deleted nås kun med karens og evidens, og meldingen sier at ingenting slettes", async () => {
    const o = await org();
    expect((await run(["lifecycle", "--tenant", o.tenant, "--to", "slettet", "--reason", "x"])).code).toBe(2);
    expect((await run(["lifecycle", "--tenant", "tenant-finnes-ikke", "--to", "suspended", "--reason", "x"])).code).toBe(3);
    const d = await org("delete_pending");
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, 'archived', 'delete_pending', 'owner', $3, 'karens startet')", [`ev-${d.tenant}`, d.tenant, d.ownerP]);
    const dry = await run(["lifecycle", "--tenant", d.tenant, "--to", "deleted", "--reason", "slutt", "--fact", "owner_confirmed", "--fact", "legal_hold_clear", "--fact", "retention_evaluated", "--evidence-ref", "kvittering-1"]);
    expect(dry.out).toContain("karensen beregnes fra databasens tidspunkt");
    const real = await run(["lifecycle", "--tenant", d.tenant, "--to", "deleted", "--reason", "slutt", "--fact", "owner_confirmed", "--fact", "legal_hold_clear", "--fact", "retention_evaluated", "--evidence-ref", "kvittering-1", "--confirm", d.tenant]);
    expect(real.code).toBe(3);
    expect(real.err).toContain("facts_missing");
    expect(await stateOf(d.tenant)).toBe("delete_pending");
  });
});

describe("C: member-*", () => {
  it("member-status: dry-run skriver ikke; suspendering øker epoken; ulovlig/samme status og feil bekreftelse endrer ingenting", async () => {
    const o = await org();
    const dry = await run(["member-status", "--tenant", o.tenant, "--person", o.memberP, "--to", "suspended", "--reason", "ferie"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("status active -> suspended");
    expect((await memberOf(o.tenant, o.memberP))?.status).toBe("active");
    expect((await run(["member-status", "--tenant", o.tenant, "--person", o.memberP, "--to", "suspended", "--reason", "ferie", "--confirm", "tenant-annet"])).code).toBe(2);
    const ok = await run(["member-status", "--tenant", o.tenant, "--person", o.memberP, "--to", "suspended", "--reason", "ferie", "--confirm", o.tenant]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain("epoke 1 -> 2");
    expect(await memberOf(o.tenant, o.memberP)).toMatchObject({ status: "suspended", epoch: "2" });
    for (const to of ["suspended", "invited", "bogus"]) {
      const bad = await run(["member-status", "--tenant", o.tenant, "--person", o.memberP, "--to", to, "--reason", "x", "--confirm", o.tenant]);
      expect(bad.code, to).toBe(3);
    }
    expect((await memberOf(o.tenant, o.memberP))?.epoch).toBe("2");
  });

  it("siste aktive eier kan ikke fjernes (last_active_owner), og et ukjent medlem gir exit 3", async () => {
    const o = await org();
    const r = await run(["member-status", "--tenant", o.tenant, "--person", o.ownerP, "--to", "suspended", "--reason", "x", "--confirm", o.tenant]);
    expect(r.code).toBe(3);
    expect(r.err).toContain("last_active_owner");
    expect((await memberOf(o.tenant, o.ownerP))?.status).toBe("active");
    expect((await run(["member-status", "--tenant", o.tenant, "--person", "person-finnes-ikke", "--to", "suspended", "--reason", "x"])).code).toBe(3);
  });

  it("member-roles: Day-1-roller i kanonisk rekkefølge; ikke-aktiverte/ukjente/duplikate roller avvises; samme sett er ingen endring", async () => {
    const o = await org();
    const ok = await run(["member-roles", "--tenant", o.tenant, "--person", o.memberP, "--roles", "viewer_auditor,owner", "--confirm", o.tenant]);
    expect(ok.code, ok.err).toBe(0);
    expect((await memberOf(o.tenant, o.memberP))?.org_roles).toEqual(["owner", "viewer_auditor"]);
    const same = await run(["member-roles", "--tenant", o.tenant, "--person", o.memberP, "--roles", "owner,viewer_auditor", "--confirm", o.tenant]);
    expect(same.out).toContain("Ingen endring (samme verdi)");
    // regelfeil (tjenesten avgjør, med audit) = exit 3; formatfeil (tomme ledd) = bruksfeil, exit 2, FØR databasen røres
    for (const roles of ["admin", "finance,owner", "oppdiktet", "owner,owner"]) {
      const bad = await run(["member-roles", "--tenant", o.tenant, "--person", o.memberP, "--roles", roles, "--confirm", o.tenant]);
      expect(bad.code, roles).toBe(3);
    }
    for (const roles of ["", ",owner", "owner,", "owner,,viewer_auditor"]) {
      const bad = await run(["member-roles", "--tenant", o.tenant, "--person", o.memberP, "--roles", roles, "--confirm", o.tenant]);
      expect(bad.code, JSON.stringify(roles)).toBe(2);
    }
    expect((await memberOf(o.tenant, o.memberP))?.org_roles).toEqual(["owner", "viewer_auditor"]);
  });

  it("member-limits: <minor>:<VALUTA> og none; ugyldig format avvises; dry-run skriver ikke", async () => {
    const o = await org();
    expect((await run(["member-limits", "--tenant", o.tenant, "--person", o.memberP, "--limit", "100000:NOK"])).code).toBe(0);
    expect((await memberOf(o.tenant, o.memberP))?.limits).toEqual({});
    expect((await run(["member-limits", "--tenant", o.tenant, "--person", o.memberP, "--limit", "100000:NOK", "--confirm", o.tenant])).code).toBe(0);
    expect((await memberOf(o.tenant, o.memberP))?.limits).toEqual({ approval_limit_minor: 100000, approval_currency: "NOK" });
    // formatfeil = bruksfeil (exit 2), og ingenting skrives
    for (const limit of ["100000", "abc:NOK", "100:nok", "-5:NOK", "1:NORGE", "", "none:NOK"]) expect((await run(["member-limits", "--tenant", o.tenant, "--person", o.memberP, "--limit", limit, "--confirm", o.tenant])).code, JSON.stringify(limit)).toBe(2);
    expect((await memberOf(o.tenant, o.memberP))?.limits).toEqual({ approval_limit_minor: 100000, approval_currency: "NOK" });
    expect((await run(["member-limits", "--tenant", o.tenant, "--person", o.memberP, "--limit", "none", "--confirm", o.tenant])).code).toBe(0);
    expect((await memberOf(o.tenant, o.memberP))?.limits).toEqual({});
  });

  it("member-validity: vindu settes og fjernes; omvendt/ugyldig vindu avvises", async () => {
    const o = await org();
    const set = await run(["member-validity", "--tenant", o.tenant, "--person", o.memberP, "--valid-from", "2030-01-01", "--valid-to", "2031-01-01T00:00:00Z", "--confirm", o.tenant]);
    expect(set.code, set.err).toBe(0);
    const m = await memberOf(o.tenant, o.memberP);
    expect(m?.valid_from?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
    expect(m?.valid_to?.toISOString()).toBe("2031-01-01T00:00:00.000Z");
    // regelfeil (omvendt/tomt vindu) = exit 3 fra tjenesten; formatfeil = bruksfeil (exit 2) - og en ugyldig verdi blir ALDRI stille til «ubegrenset»
    for (const [from, to] of [["2031-01-01", "2030-01-01"], ["2030-01-01", "2030-01-01"]]) {
      expect((await run(["member-validity", "--tenant", o.tenant, "--person", o.memberP, "--valid-from", from as string, "--valid-to", to as string, "--confirm", o.tenant])).code, `${from}..${to}`).toBe(3);
    }
    for (const [from, to] of [["i går", "none"], ["2030-13-45", "none"], ["2030-01-01", "imorgen"], ["", "none"], ["2030-01-01 10:00", "none"]]) {
      expect((await run(["member-validity", "--tenant", o.tenant, "--person", o.memberP, "--valid-from", from as string, "--valid-to", to as string, "--confirm", o.tenant])).code, `${from}..${to}`).toBe(2);
    }
    const kept = await memberOf(o.tenant, o.memberP);
    expect([kept?.valid_from?.toISOString(), kept?.valid_to?.toISOString()]).toEqual(["2030-01-01T00:00:00.000Z", "2031-01-01T00:00:00.000Z"]);
    expect((await run(["member-validity", "--tenant", o.tenant, "--person", o.memberP, "--valid-from", "none", "--valid-to", "none", "--confirm", o.tenant])).code).toBe(0);
    const cleared = await memberOf(o.tenant, o.memberP);
    expect([cleared?.valid_from, cleared?.valid_to]).toEqual([null, null]);
  });
});

describe("D: kildevakt", () => {
  it("CLI-filene leser ingen hemmeligheter eller rå miljø, skriver ikke til disk og er ikke koblet til oppstart", () => {
    for (const f of ["org-admin-cli.ts", "org-admin-main.ts"]) {
      const src = readFileSync(resolve(import.meta.dirname, "../src", f), "utf8");
      const code = src.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n");
      expect(code, f).not.toMatch(/PASSWORD|SECRET|TOKEN|process\.env\[|writeFile|appendFile/);
    }
    const main = readFileSync(resolve(import.meta.dirname, "../src/org-admin-main.ts"), "utf8");
    expect(main).toContain("adminConfigFromEnv");
    for (const f of ["main.ts", "worker-main.ts", "seed.ts", "migrate-main.ts"]) expect(readFileSync(resolve(import.meta.dirname, "../src", f), "utf8"), f).not.toMatch(/org-admin|runOrgAdminCli/);
  });
});

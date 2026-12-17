import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrgLifecycleService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { parseProvisionCliArgs, ProvisionCliUsageError, runProvisionBusinessTenantCli } from "../src/provision-business-tenant-cli.ts";
import { seedOwner } from "../src/seed.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC2 (HF3 MC-2, OS10/PC-2): rute og CLI for provisjonering med eksplisitt eierperson og juridisk identitet, mot ekte Postgres som app-rolle.
 *  A. flagg AV (uten `orgMembershipV2`/`membershipV2`): ruten og CLI-en er som før - MC-feltene avvises som ukjente, ingen profil skrives.
 *  B. flagg PÅ, rute: planen viser relasjonen FØR noe skrives, profil + hendelse skrives i samme transaksjon, EKSTERN eier gjør IKKE initiatoren til medlem, strenge valideringsfeil, 409 ved mismatch/ikke-aktiv, vakten mot en ekstern tenant i owner_tenants.
 *  C. flagg PÅ, CLI: dry-run som standard, typet bekreftelse, tydelig advarsel for EKSTERN, vakten (exit 3), bruksfeil (exit 2).
 */
const OWNER_TENANT = "tenant-wpmc2rc-owner";
const OWNER_PERSON = "person-wpmc2rc-owner";
const EXT_PERSON = "person-wpmc2rc-ext";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let urlOff = "";
let urlOn = "";
let urlGuard = "";
let urlNoTenants = "";
const closers: Array<() => Promise<void>> = [];

const GRANTS: Record<string, { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string }> = {
  "owner-signed": { person_id: OWNER_PERSON, tenant_id: OWNER_TENANT, channel: "web", auth_strength: "signed", session_id: "s-owner" },
  "other-person": { person_id: "person-annen", tenant_id: OWNER_TENANT, channel: "web", auth_strength: "signed", session_id: "s-other" },
  "owner-active": { person_id: OWNER_PERSON, tenant_id: OWNER_TENANT, channel: "web", auth_strength: "active", session_id: "s-active" }
};

function makeDeps(extra: Partial<ApiDeps>): ApiDeps {
  return {
    grants: {
      verify: async (token: string) => (GRANTS[token] ? { ok: true, grant: { ...GRANTS[token], memory_space: "personal", device_id: "d1" } } : { ok: false, reason: "grant_invalid" })
    },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: OWNER_TENANT, person_id: OWNER_PERSON },
    // WP-SECFIX4: `provision` kalles gjennom nødbremsen (fail closed uten kobling); bryteren er AV her, så ruten oppfører seg som før.
    emergencyBrake: { killSwitch: { isActiveDurable: async () => false } },
    ...extra
  } as unknown as ApiDeps;
}

async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc2-rc-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await seedOwner(admin, { tenant_id: OWNER_TENANT, owner_person_id: OWNER_PERSON, owner_display_name: "Eier" });
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Ekstern eier')", [EXT_PERSON]);
  await admin.query("CREATE ROLE jarvis_wpmc2_rc LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_rc");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_rc", password: "pw2" });
  urlOff = await listen(makeDeps({ businessTenants: { pool: app } }));
  urlOn = await listen(makeDeps({ businessTenants: { pool: app }, orgMembershipV2: { ownerTenants: [OWNER_TENANT] } }));
  urlGuard = await listen(makeDeps({ businessTenants: { pool: app }, orgMembershipV2: { ownerTenants: [OWNER_TENANT, "tenant-ext-guard"] } }));
  urlNoTenants = await listen(makeDeps({ orgMembershipV2: { ownerTenants: [OWNER_TENANT] } }));
}, 240_000);

afterAll(async () => {
  for (const c of closers) await c();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const post = (base: string, body: unknown) => fetch(`${base}/owner/business-tenants`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
interface RouteData { org?: Record<string, unknown>; owner_actions: string[]; plan: { org?: Record<string, unknown> }; [key: string]: unknown }
interface RouteBody { error?: string; reason?: string; data: RouteData; [key: string]: unknown }
const json = async (res: Response) => (await res.json()) as RouteBody;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await admin.query(sql, params)).rows as T[];
const tenantRows = async (id: string) => (await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [id])).length;
const NAME = "Eksempel Kunde AS";
const provision = (base: string, slug: string, extra: Record<string, unknown> = {}, name: string = NAME) =>
  post(base, { grant_token: "owner-signed", action: "provision", name, slug, confirm: true, confirm_tenant_id: `tenant-${slug}`, ...extra });

describe("A: flagg AV - ruten er som før", () => {
  it("MC-feltene avvises som ukjente kroppsfelt (400 unknown_field) FØR noe skrives", async () => {
    for (const extra of [{ tenant_owner: { person_id: EXT_PERSON } }, { legal: { legal_name: "X AS" } }]) {
      const res = await provision(urlOff, "off-mc", extra);
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(await json(res)).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    }
    expect(await tenantRows("tenant-off-mc")).toBe(0);
  });

  it("provisjonering uten MC: ingen organisasjonsprofil, ingen hendelse, ingen typet rolle - og rapporten har ingen org-del", async () => {
    const res = await provision(urlOff, "off-plain");
    expect(res.status).toBe(200);
    const data = (await json(res))["data"];
    expect(data.org).toBeUndefined();
    expect(Object.keys(data).sort()).toEqual(["already_present", "created", "idempotent_replay", "kind", "memory_spaces", "name", "owner_actions", "owner_role", "rls_probe", "slug", "tenant_id", "visible_to_business_sweeps"]);
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = 'tenant-off-plain'")).toEqual([]);
    expect(await rows("SELECT 1 FROM org_lifecycle_events WHERE tenant_id = 'tenant-off-plain'")).toEqual([]);
    expect(await rows("SELECT role, org_roles FROM person_tenants WHERE tenant_id = 'tenant-off-plain'")).toEqual([{ role: "owner", org_roles: [] }]);
    // preview er også uendret: ingen org-del i planen
    const preview = await json(await post(urlOff, { grant_token: "owner-signed", action: "preview", name: NAME, slug: "off-plan" }));
    expect(preview["data"].plan.org).toBeUndefined();
  });

  it("orgMembershipV2 alene åpner ikke ruten (businessTenants må også være satt): 404", async () => {
    const res = await provision(urlNoTenants, "no-route");
    expect(res.status).toBe(404);
  });
});

describe("B: flagg PÅ - ruten", () => {
  it("preview viser relasjonen FØR noe skrives: uten MC-felt = eier-kontrollert (innlogget eier), med en annen eier = EKSTERN; ingenting skrives", async () => {
    const own = await json(await post(urlOn, { grant_token: "owner-signed", action: "preview", name: NAME, slug: "on-prev-own" }));
    expect(own["data"]).toMatchObject({ writes: false, confirm_tenant_id_required: "tenant-on-prev-own", plan: { org: { relation: "owner_controlled", tenant_owner_person_id: OWNER_PERSON, legal: {} } } });
    const ext = await json(await post(urlOn, { grant_token: "owner-signed", action: "preview", name: NAME, slug: "on-prev-ext", tenant_owner: { person_id: EXT_PERSON, display_name: "Ekstern  Eier" }, legal: { legal_name: "Eksempel Kunde AS", registration_id: "999 888 777", jurisdiction: "NO" } }));
    expect(ext["data"].plan.org).toEqual({ relation: "external", tenant_owner_person_id: EXT_PERSON, tenant_owner_display_name: "Ekstern Eier", legal: { legal_name: "Eksempel Kunde AS", registration_id: "999 888 777", jurisdiction: "NO" } });
    expect(await tenantRows("tenant-on-prev-own")).toBe(0);
    expect(await tenantRows("tenant-on-prev-ext")).toBe(0);
  });

  it("provision uten MC-felt: eier-kontrollert profil + opprettelseshendelse + typet eierrolle, og planen/rapporten viser det", async () => {
    const res = await provision(urlOn, "on-own");
    expect(res.status).toBe(200);
    const data = (await json(res))["data"];
    expect(data.org).toEqual({ profile_created: true, relation: "owner_controlled", owner_person_id: OWNER_PERSON, lifecycle_state: "active" });
    expect(await rows("SELECT ownership_relation, owner_person_id, lifecycle_state FROM organizations WHERE tenant_id = 'tenant-on-own'")).toEqual([{ ownership_relation: "owner_controlled", owner_person_id: OWNER_PERSON, lifecycle_state: "active" }]);
    expect(await rows("SELECT person_id, org_roles, membership_epoch FROM person_tenants WHERE tenant_id = 'tenant-on-own'")).toEqual([{ person_id: OWNER_PERSON, org_roles: ["owner"], membership_epoch: "1" }]);
    expect(await rows("SELECT to_state, actor_person_id, reason FROM org_lifecycle_events WHERE tenant_id = 'tenant-on-own'")).toEqual([{ to_state: "active", actor_person_id: OWNER_PERSON, reason: "opprettet via provisjonering (dashboard)" }]);
    expect(await rows("SELECT payload->>'via' AS via, payload->>'relation' AS relation, session_id, device_id FROM audit_events WHERE tenant_id = 'tenant-on-own' AND type = 'tenant.business_provisioned'")).toEqual([{ via: "dashboard", relation: "owner_controlled", session_id: "s-owner", device_id: "d1" }]);
    const again = await json(await provision(urlOn, "on-own"));
    expect(again["data"]).toMatchObject({ idempotent_replay: true, org: { profile_created: false } });
  });

  it("provision med en ANNEN eier = EKSTERN: kun eksternt medlem (typet eier), initiatoren blir ALDRI medlem, eierhandlingene forbyr owner_tenants, personen opprettes ved behov", async () => {
    const res = await provision(urlOn, "on-ext", { tenant_owner: { person_id: "person-wpmc2rc-ny", display_name: "Ny Ekstern Eier" }, legal: { legal_name: "Eksempel Kunde AS", jurisdiction: "NO" } });
    expect(res.status).toBe(200);
    const data = (await json(res))["data"];
    expect(data.org).toEqual({ profile_created: true, relation: "external", owner_person_id: "person-wpmc2rc-ny", lifecycle_state: "active" });
    expect(data.owner_actions.join("\n")).toContain("EKSTERN");
    expect(data.owner_actions.join("\n")).not.toContain("JARVIS_OWNER_EXTRA_TENANTS=tenant-on-ext");
    expect(await rows("SELECT person_id, org_roles FROM person_tenants WHERE tenant_id = 'tenant-on-ext'")).toEqual([{ person_id: "person-wpmc2rc-ny", org_roles: ["owner"] }]);
    expect(await rows("SELECT display_name FROM people WHERE person_id = 'person-wpmc2rc-ny'")).toEqual([{ display_name: "Ny Ekstern Eier" }]);
    expect(await rows("SELECT ownership_relation, legal_name, jurisdiction, registration_id FROM organizations WHERE tenant_id = 'tenant-on-ext'")).toEqual([{ ownership_relation: "external", legal_name: "Eksempel Kunde AS", jurisdiction: "NO", registration_id: null }]);
    // revisjon: begge radene (ny tenant + eierens tenant) bærer relasjonen og initiatoren, ikke den eksterne eieren
    const audit = await rows<{ person_id: string; relation: string }>("SELECT person_id, payload->>'relation' AS relation FROM audit_events WHERE type = 'tenant.business_provisioned' AND payload->>'tenant_id' = 'tenant-on-ext'");
    expect(audit).toHaveLength(2);
    for (const a of audit) expect(a).toEqual({ person_id: OWNER_PERSON, relation: "external" });
  });

  it("strenge valideringsfeil (400) FØR noe skrives: tenant_owner (ikke objekt, ukjent felt, ugyldig id/navn) og legal (ukjent felt, ugyldig verdier, nummer uten land)", async () => {
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ tenant_owner: "person-x" }, "tenant_owner_invalid"],
      [{ tenant_owner: null }, "tenant_owner_invalid"],
      [{ tenant_owner: { person_id: "Stor" } }, "tenant_owner_invalid"],
      [{ tenant_owner: { person_id: EXT_PERSON, role: "owner" } }, "tenant_owner_invalid"],
      [{ tenant_owner: { person_id: EXT_PERSON, display_name: "a<b" } }, "tenant_owner_invalid"],
      [{ legal: "NO" }, "legal_identity_invalid"],
      [{ legal: { registration_id: "123" } }, "legal_identity_invalid"],
      [{ legal: { jurisdiction: "norge" } }, "legal_identity_invalid"],
      [{ legal: { legal_name: "x", org_nr: "1" } }, "legal_identity_invalid"]
    ];
    for (const [extra, code] of bad) {
      for (const action of ["preview", "provision"]) {
        const res = await post(urlOn, { grant_token: "owner-signed", action, name: NAME, slug: "on-bad", confirm: true, confirm_tenant_id: "tenant-on-bad", ...extra });
        expect(res.status, `${action} ${JSON.stringify(extra)}`).toBe(400);
        expect((await json(res))["error"], JSON.stringify(extra)).toBe(code);
      }
    }
    expect(await tenantRows("tenant-on-bad")).toBe(0);
  });

  it("autoriteten er UENDRET med flagget på: identitetsfelt i kroppen, manglende grant, annen person og svakere enhet avvises som før", async () => {
    expect((await json(await post(urlOn, { grant_token: "owner-signed", action: "preview", name: NAME, owner_person_id: EXT_PERSON }))).error).toBe("identity_field_forbidden");
    expect((await json(await post(urlOn, { grant_token: "owner-signed", action: "preview", name: NAME, person_id: EXT_PERSON }))).error).toBe("identity_field_forbidden");
    expect((await post(urlOn, { action: "preview", name: NAME, tenant_owner: { person_id: EXT_PERSON } })).status).toBe(401);
    // kontroll: riktig token virker (så vi vet at avvisningene under skyldes autoriteten og ikke kroppen)
    expect((await provision(urlOn, "on-auth", { tenant_owner: { person_id: EXT_PERSON } })).status).toBe(200);
    for (const [token, status, error] of [["other-person", 403, "owner_only"], ["owner-active", 403, "step_up_required"]] as const) {
      const denied = await post(urlOn, { grant_token: token, action: "provision", name: NAME, slug: "on-auth-x", confirm: true, confirm_tenant_id: "tenant-on-auth-x", tenant_owner: { person_id: EXT_PERSON } });
      expect(denied.status, token).toBe(status);
      expect((await json(denied))["error"], token).toBe(error);
    }
    expect(await tenantRows("tenant-on-auth-x")).toBe(0);
  });

  it("409 ved mismatch (annen eier mot eksisterende profil, eier-kontrollert mot ekstern) og når organisasjonen ikke er aktiv; ingenting endres", async () => {
    expect((await provision(urlOn, "on-mm", { tenant_owner: { person_id: EXT_PERSON } })).status).toBe(200);
    const other = await provision(urlOn, "on-mm", { tenant_owner: { person_id: OWNER_PERSON } });
    expect(other.status).toBe(409);
    expect((await json(other))["error"]).toBe("org_profile_mismatch");
    const noOwner = await provision(urlOn, "on-mm");
    expect(noOwner.status).toBe(409);
    expect((await json(noOwner))["error"]).toBe("org_profile_mismatch");
    expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = 'tenant-on-mm'")).toEqual([{ person_id: EXT_PERSON }]);

    expect((await provision(urlOn, "on-sus")).status).toBe(200);
    expect((await new OrgLifecycleService(admin).transition({ tenant_id: "tenant-on-sus", to: "suspended", reason: "test", actor_person_id: OWNER_PERSON })).ok).toBe(true);
    const notActive = await provision(urlOn, "on-sus");
    expect(notActive.status).toBe(409);
    expect((await json(notActive))["error"]).toBe("org_not_active");
  });

  it("VAKTEN: en ekstern tenant som står i owner_tenants gir 409 external_tenant_in_owner_tenants FØR noe skrives; en eier-kontrollert tenant i samme liste er lov", async () => {
    const res = await provision(urlGuard, "ext-guard", { tenant_owner: { person_id: EXT_PERSON } });
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ error: "external_tenant_in_owner_tenants" });
    expect(await tenantRows("tenant-ext-guard")).toBe(0);
    const own = await provision(urlGuard, "ext-guard", {});
    expect(own.status).toBe(200);
    expect((await json(own)).data.org?.["relation"]).toBe("owner_controlled");
  });
});

describe("C: CLI med flagg", () => {
  const cliOwner = { owner_person_id: OWNER_PERSON, owner_tenant_id: OWNER_TENANT };
  function io() {
    const lines: string[] = [];
    const errs: string[] = [];
    return { lines, errs, io: { out: (l: string) => lines.push(l), err: (l: string) => errs.push(l) } };
  }
  const cli = (argv: string[], options: Parameters<typeof runProvisionBusinessTenantCli>[4] = { membershipV2: true, ownerTenants: [OWNER_TENANT] }) => {
    const c = io();
    return runProvisionBusinessTenantCli(argv, cliOwner, admin, c.io, options).then((code) => ({ code, out: c.lines.join("\n"), err: c.errs.join("\n") }));
  };

  it("flagg AV: MC-flaggene avvises (exit 2) med en tydelig melding, og ingenting skrives; vanlig bruk er uendret", async () => {
    for (const flags of [["--tenant-owner", EXT_PERSON], ["--legal-name", "X AS"], ["--registration-id", "123", "--jurisdiction", "NO"]]) {
      const r = await cli(["--name", NAME, "--slug", "cli-off", ...flags, "--confirm", "tenant-cli-off"], {});
      expect(r.code, flags.join(" ")).toBe(2);
      expect(r.err).toContain("JARVIS_MC_MEMBERSHIP_V2");
    }
    expect(await tenantRows("tenant-cli-off")).toBe(0);
    const plain = await cli(["--name", NAME, "--slug", "cli-off", "--confirm", "tenant-cli-off"], {});
    expect(plain.code).toBe(0);
    expect(plain.out).not.toContain("organisasjon:");
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = 'tenant-cli-off'")).toEqual([]);
  });

  it("flagg PÅ: dry-run viser relasjon og en tydelig ADVARSEL for EKSTERN og skriver ingenting; feil --confirm gir exit 2", async () => {
    const r = await cli(["--name", NAME, "--slug", "cli-ext", "--tenant-owner", EXT_PERSON, "--legal-name", "Eksempel Kunde AS"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("relasjon=EKSTERN");
    expect(r.out).toContain(`eier=${EXT_PERSON}`);
    expect(r.out).toContain("ADVARSEL: EKSTERN organisasjon");
    expect(r.out).toContain("DRY-RUN");
    expect(await tenantRows("tenant-cli-ext")).toBe(0);
    const wrong = await cli(["--name", NAME, "--slug", "cli-ext", "--tenant-owner", EXT_PERSON, "--confirm", "tenant-annet"]);
    expect(wrong.code).toBe(2);
    expect(await tenantRows("tenant-cli-ext")).toBe(0);
  });

  it("flagg PÅ: riktig --confirm oppretter den EKSTERNE organisasjonen (initiatoren ikke medlem), rapporten viser organisasjonen, og gjentakelse er idempotent", async () => {
    const argv = ["--name", NAME, "--slug", "cli-ext", "--tenant-owner", EXT_PERSON, "--legal-name", "Eksempel Kunde AS", "--jurisdiction", "NO", "--registration-id", "999 888 777", "--confirm", "tenant-cli-ext"];
    const ok = await cli(argv);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain(`organisasjon: profil=opprettet relasjon=EKSTERN eier=${EXT_PERSON} livssyklus=active`);
    expect(ok.out).toContain("EKSTERN organisasjon");
    expect(await rows("SELECT person_id, org_roles FROM person_tenants WHERE tenant_id = 'tenant-cli-ext'")).toEqual([{ person_id: EXT_PERSON, org_roles: ["owner"] }]);
    expect(await rows("SELECT ownership_relation, legal_name, registration_id, jurisdiction FROM organizations WHERE tenant_id = 'tenant-cli-ext'")).toEqual([{ ownership_relation: "external", legal_name: "Eksempel Kunde AS", registration_id: "999 888 777", jurisdiction: "NO" }]);
    const again = await cli(argv);
    expect(again.code).toBe(0);
    expect(again.out).toContain("fantes allerede - ingenting ble endret (idempotent)");
    expect(again.out).toContain("profil=fantes fra før");
  });

  it("flagg PÅ: uten MC-flagg opprettes en eier-kontrollert organisasjon (initiatoren er eier); en annen eier mot den gir exit 3", async () => {
    const ok = await cli(["--name", NAME, "--slug", "cli-own", "--confirm", "tenant-cli-own"]);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain(`organisasjon: profil=opprettet relasjon=eier-kontrollert eier=${OWNER_PERSON}`);
    const clash = await cli(["--name", NAME, "--slug", "cli-own", "--tenant-owner", EXT_PERSON, "--confirm", "tenant-cli-own"]);
    expect(clash.code).toBe(3);
    expect(clash.err).toContain("ingenting er endret");
    expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = 'tenant-cli-own'")).toEqual([{ person_id: OWNER_PERSON }]);
  });

  it("VAKTEN i CLI-en: en ekstern tenant som står i owner_tenants gir exit 3 med tydelig melding og skriver ingenting", async () => {
    const r = await cli(["--name", NAME, "--slug", "cli-guard", "--tenant-owner", EXT_PERSON, "--confirm", "tenant-cli-guard"], { membershipV2: true, ownerTenants: [OWNER_TENANT, "tenant-cli-guard"] });
    expect(r.code).toBe(3);
    expect(r.err).toContain("external_tenant_in_owner_tenants");
    expect(r.err).toContain("JARVIS_OWNER_EXTRA_TENANTS");
    expect(await tenantRows("tenant-cli-guard")).toBe(0);
  });

  it("bruksfeil gir exit 2: visningsnavn uten eier, nummer uten jurisdiksjon, ugyldig eier-id, ukjent person uten visningsnavn gir exit 3 uten halv tenant", async () => {
    expect((await cli(["--name", NAME, "--tenant-owner-name", "Navn"])).code).toBe(2);
    expect((await cli(["--name", NAME, "--registration-id", "123", "--confirm", "tenant-eksempel-kunde-as"])).code).toBe(2);
    expect((await cli(["--name", NAME, "--tenant-owner", "Stor"])).code).toBe(2);
    const unknown = await cli(["--name", NAME, "--slug", "cli-unknown", "--tenant-owner", "person-finnes-ikke", "--confirm", "tenant-cli-unknown"]);
    expect(unknown.code).toBe(3);
    expect(await tenantRows("tenant-cli-unknown")).toBe(0);
  });

  it("argumentparsing: MC-flagg kun med flagget; duplikater og manglende verdier avvises; uten flagg er feilteksten som før", () => {
    expect(parseProvisionCliArgs(["--name", "Navn Her", "--tenant-owner", "person-x", "--tenant-owner-name", "X Y", "--legal-name", "Z AS", "--registration-id", "1 2", "--jurisdiction", "NO"], { membershipV2: true })).toEqual({
      name: "Navn Her", "tenant-owner": "person-x", "tenant-owner-name": "X Y", "legal-name": "Z AS", "registration-id": "1 2", jurisdiction: "NO"
    });
    expect(() => parseProvisionCliArgs(["--tenant-owner", "x"])).toThrowError(ProvisionCliUsageError);
    expect(() => parseProvisionCliArgs(["--tenant-owner", "x"])).toThrow(/JARVIS_MC_MEMBERSHIP_V2/);
    expect(() => parseProvisionCliArgs(["--oops", "x"])).toThrow("ukjent flagg --oops (gyldige: --name, --slug, --confirm)");
    expect(() => parseProvisionCliArgs(["--oops", "x"], { membershipV2: true })).toThrow(/--tenant-owner/);
    for (const bad of [["--tenant-owner", "a", "--tenant-owner", "b"], ["--legal-name"], ["--tenant-owner-name", "x"], ["--jurisdiction", "--name"]]) {
      expect(() => parseProvisionCliArgs(bad, { membershipV2: true }), bad.join(" ")).toThrowError(ProvisionCliUsageError);
    }
  });
});

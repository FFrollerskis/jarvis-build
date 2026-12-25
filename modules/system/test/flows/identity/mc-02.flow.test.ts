import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, type ApiHandle, type HttpResult, type ManagedProcess, type Row, type TenantSeed } from "../../../src/index.ts";

/**
 * MC-02: org-bytte. Organisasjonene provisjoneres med den ekte CLI-en, den SAMME enhetsnøkkelen innrulleres i hver tenant, og `/session/switch-org` gir et NYTT grant
 * per organisasjon. Medlemskap og livssyklus endres kun med eier-CLI-en (org-admin) mot admin-databasen og skal virke straks. Ekte api- OG worker-prosess med radens to
 * flagg mot embedded Postgres. Det finnes ingen CLI for å LEGGE TIL et medlem ennå: den ene medlemsraden seedes med admin-SQL (samme mønster som `addTenant`).
 */
const flow = defineFlow("MC-02");

const ORG_A = "tenant-sys-org-alpha";
const ORG_B = "tenant-sys-org-beta";
const ORG_X = "tenant-sys-org-ekstern";
const EXTERNAL_OWNER = "person-sys-ekstern";
const MEMBERSHIP_KEYS = ["current", "display_name", "org_state", "relation", "requires_step_up", "roles", "tenant_id"];

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

interface SwitchBody {
  readonly session_id: string;
  readonly grant: { readonly grant_token: string; readonly tenant_id: string; readonly device_id: string; readonly expires_at_ms: number };
}

interface Membership {
  readonly tenant_id: string;
  readonly roles: readonly string[];
  readonly current: boolean;
  readonly org_state: string | null;
}

describe(`${flow.id} org-bytte: medlemskap, switch-org, grant per organisasjon og nektelsene`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let member: TenantSeed;
  /** Eierens enhet i egen tenant, og SAMME nøkkel innrullert i A (B kommer senere). */
  let main: OwnerDevice;
  let inA: OwnerDevice;
  let inB: OwnerDevice;
  /** Medlemmet: egen personlig tenant, og samme nøkkel i A. */
  let memberDevice: OwnerDevice;
  let memberInA: OwnerDevice;
  let sourceGrant = "";
  let memberSource = "";
  let grantA = "";
  let grantB = "";
  let switched = 0;

  const provision = (args: readonly string[]): Promise<string> =>
    system.db.runAdminCli({ entry: "provision-business-tenant-main.ts", args, flags: { JARVIS_MC_MEMBERSHIP_V2: "true" } });
  const orgAdmin = (args: readonly string[]): Promise<string> =>
    system.db.runAdminCli({ entry: "org-admin-main.ts", args, flags: { JARVIS_MC_MEMBERSHIP_V2: "true" } });
  const memberStatus = (tenant: string, person: string, to: string): Promise<string> =>
    orgAdmin(["member-status", "--tenant", tenant, "--person", person, "--to", to, "--reason", "sys flyt", "--confirm", tenant]);
  const lifecycle = (tenant: string, to: string, facts: readonly string[] = []): Promise<string> =>
    orgAdmin(["lifecycle", "--tenant", tenant, "--to", to, "--reason", "sys flyt", ...facts.flatMap((fact) => ["--fact", fact]), "--confirm", tenant]);

  const orgSeed = (tenantId: string, personId: string): TenantSeed => ({ tenantId, personId, memorySpaceId: "business", name: tenantId });
  /** Innrulling av en (eksisterende eller ny) nøkkel i en organisasjon: billett fra den ekte CLI-en + `/devices/register`. */
  const enrollIn = async (tenantId: string, personId: string, deviceId: string, key?: OwnerDevice["key"]): Promise<OwnerDevice> => {
    const device = OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: orgSeed(tenantId, personId), deviceId, ...(key !== undefined ? { key } : {}) });
    const ticket = await system.db.issueEnrollmentTicket({ tenantId, personId, deviceId, kind: "api_client" });
    const registered = await device.registerWithTicket(ticket);
    expect(registered.status, registered.text).toBe(200);
    return device;
  };

  /** `/session/switch-org`. Et utstedt token meldes som kanari i samme øyeblikk (det skal aldri stå i noen prosesslogg). */
  const switchOrg = async (device: OwnerDevice, grant: string, target: string): Promise<HttpResult> => {
    const res = await device.post("/session/switch-org", { grant_token: grant, target_tenant_id: target });
    const token = (res.body as { grant?: { grant_token?: unknown } } | undefined)?.grant?.grant_token;
    if (typeof token === "string") system.db.secrets.addCanary(`grant:switch:${(switched += 1)}`, token);
    return res;
  };
  const switched200 = async (device: OwnerDevice, grant: string, target: string): Promise<SwitchBody> => {
    const res = await switchOrg(device, grant, target);
    expect(res.status, `switch til ${target}: ${res.status} ${res.status === 200 ? "" : res.text}`).toBe(200);
    return res.body as SwitchBody;
  };
  const expectSwitchDenied = (res: HttpResult): void => {
    expect(res.status, res.text).toBe(403);
    expect(res.body).toMatchObject({ error: "switch_denied" });
    expect(Object.keys(res.body as object).sort()).toEqual(["error", "request_id"]);
  };

  const audit = async (tenant: string, type: string): Promise<Row[]> => (await system.rows.audit(tenant)).filter((r) => r["type"] === type);
  const denialReasons = async (tenant: string): Promise<unknown[]> => (await audit(tenant, "session.org_switch_denied")).map((r) => r["reason"]);
  const grantRow = async (tenant: string, token: string): Promise<Row> => {
    const row = (await system.rows.of("session_grants", tenant)).find((r) => r["grant_id"] === sha256(token));
    if (row === undefined) throw new Error(`grant_row_missing:${tenant}`);
    return row;
  };
  const membership = async (tenant: string, person: string): Promise<Row> => {
    const row = (await system.rows.of("person_tenants", tenant)).find((r) => r["person_id"] === person);
    if (row === undefined) throw new Error(`membership_row_missing:${tenant}:${person}`);
    return row;
  };
  const memberships = async (device: OwnerDevice, grant: string): Promise<Membership[]> => {
    const res = await device.get("/me/memberships", { authorization: `Bearer ${grant}` });
    expect(res.status, res.text).toBe(200);
    const list = (res.body as { data: { memberships: Membership[] } }).data.memberships;
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(MEMBERSHIP_KEYS);
    return list;
  };
  const chatStatus = (device: OwnerDevice, grant: string) => device.chat("status", { grant });
  /** `/session/authorize` rett mot organisasjonen avslås med NØYAKTIG denne koden (en 429 eller en annen feil skal aldri telle som avslag). */
  const expectAuthorizeRefused = async (device: OwnerDevice, reason: string): Promise<void> => {
    const res = await device.tryAuthorize({ memorySpace: "business" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status, res.text).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ ok: false, reason });
    }
  };
  /** Et grant som ikke lenger gjelder: 403 med den grove koden klienten får (aldri hvorfor). */
  const expectGrantDead = async (device: OwnerDevice, grant: string): Promise<void> => {
    const res = await chatStatus(device, grant);
    expect(res.status, res.text).toBe(403);
    expect(res.body).toMatchObject({ error: "identity_denied", reason: "reauthorization_required" });
  };

  beforeAll(async () => {
    system = await System.create({ label: "mc02" });
    owner = system.db.owner;
    await provision(["--name", "Sys Org Alpha", "--slug", "sys-org-alpha", "--confirm", ORG_A]);
    await provision(["--name", "Sys Org Beta", "--slug", "sys-org-beta", "--confirm", ORG_B]);
    await provision(["--name", "Sys Org Ekstern", "--slug", "sys-org-ekstern", "--tenant-owner", EXTERNAL_OWNER, "--tenant-owner-name", "Sys Ekstern", "--confirm", ORG_X]);
    member = await system.db.addTenant("member");
    await system.db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'member', ARRAY['viewer_auditor']::text[])", [member.personId, ORG_A]);

    api = await system.startApi({ flags: { JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_ORG_SESSIONS: "true" } });
    worker = await system.startWorker({ flags: { JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_ORG_SESSIONS: "true" } });

    main = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-mc02-owner" });
    inA = await enrollIn(ORG_A, owner.personId, "dev-mc02-owner-a", main.key);
    memberDevice = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: member, deviceId: "dev-mc02-member" });
    memberInA = await enrollIn(ORG_A, member.personId, "dev-mc02-member-a", memberDevice.key);
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("CLI-en har skrevet organisasjonene slik flyten forventer, og api og worker kjører organisasjonsmodellen", async () => {
    const profile = async (tenant: string): Promise<Row> => (await system.rows.of("organizations", tenant))[0] as Row;
    expect(await profile(ORG_A)).toMatchObject({ ownership_relation: "owner_controlled", owner_person_id: owner.personId, lifecycle_state: "active" });
    expect(await profile(ORG_X)).toMatchObject({ ownership_relation: "external", owner_person_id: EXTERNAL_OWNER, lifecycle_state: "active" });
    // Plattformeieren er IKKE medlem av den eksterne organisasjonen.
    expect((await system.rows.of("person_tenants", ORG_X)).map((r) => r["person_id"])).toEqual([EXTERNAL_OWNER]);
    expect((await system.rows.of("person_tenants", ORG_A)).map((r) => r["person_id"]).sort()).toEqual([member.personId, owner.personId].sort());
    expect(await audit(ORG_A, "tenant.business_provisioned")).toHaveLength(1);
    // Vakten mot en ekstern tenant i owner_tenants har passert og organisasjonsmodellen er påslått i BEGGE prosessene (samme flagg, samme database).
    for (const proc of [api.proc, worker]) expect(proc.output()).toContain("mc_membership_v2_enabled");
  });

  flow.step("/me/memberships viser nåværende organisasjon først og kun egne aktive medlemskap, uten interne felt", async () => {
    sourceGrant = await main.authorize();
    const list = await memberships(main, sourceGrant);
    expect(list.map((m) => m.tenant_id)).toEqual([owner.tenantId, ORG_A, ORG_B]);
    expect(list.map((m) => m.current)).toEqual([true, false, false]);
    expect(list[1]).toEqual({ tenant_id: ORG_A, display_name: "Sys Org Alpha", relation: "owner_controlled", roles: ["owner"], requires_step_up: false, org_state: "active", current: false });

    memberSource = await memberDevice.authorize();
    const own = await memberships(memberDevice, memberSource);
    expect(own.map((m) => m.tenant_id)).toEqual([member.tenantId, ORG_A]);
    expect(own[1]?.roles).toEqual(["viewer_auditor"]);
  });

  flow.step("switch-org gir et nytt, org-bundet grant: utløpet kappes til kildens, begge sider revideres, /chat lagrer kun der, og eier-autoriteten følger ikke med", async () => {
    const source = await grantRow(owner.tenantId, sourceGrant);
    const body = await switched200(main, sourceGrant, ORG_A);
    grantA = body.grant.grant_token;
    expect(grantA).not.toBe(sourceGrant);
    expect(body.grant).toMatchObject({ tenant_id: ORG_A, person_id: owner.personId, device_id: inA.deviceId, memory_space: "business", channel: "api", auth_strength: "signed" });
    const row = await grantRow(ORG_A, grantA);
    expect(row).toMatchObject({ person_id: owner.personId, device_id: inA.deviceId, session_id: body.session_id, revoked_at: null });
    expect(String(row["membership_epoch"])).toBe(String((await membership(ORG_A, owner.personId))["membership_epoch"]));
    expect(row["expires_at"]).toEqual(source["expires_at"]);

    // Samme tilfeldige `switch_ref` på begge sider; kilde-tenantens rad navngir aldri måltenanten.
    const inRow = (await audit(ORG_A, "session.org_switch")).at(-1) as Row;
    const outRow = (await audit(owner.tenantId, "session.org_switch")).at(-1) as Row;
    const inPayload = inRow["payload"] as Record<string, unknown>;
    expect(inPayload).toMatchObject({ direction: "in", memory_space: "business", new_segment: true });
    expect(outRow["payload"]).toMatchObject({ direction: "out", switch_ref: inPayload["switch_ref"] });
    expect(String(inPayload["switch_ref"])).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(outRow)).not.toContain(ORG_A);

    const chat = await chatStatus(inA, grantA);
    expect(chat.status, chat.text).toBe(200);
    expect(chat.body).toMatchObject({ routed: "fast", session_id: body.session_id });
    const stored = await system.rows.messages(ORG_A);
    expect(stored.map((r) => r["role"])).toEqual(["user", "assistant"]);
    expect(stored.every((r) => r["session_id"] === body.session_id)).toBe(true);
    // Eierens enhet i den nye organisasjonen er ikke suveren der: det eier-bare verktøyet bak status-svaret nektes og revideres.
    expect((await audit(ORG_A, "tool.denied")).at(-1)).toMatchObject({ decision: "DENY", reason: "owner_only", device_id: inA.deviceId });
    // Kildegrantet er ikke tilbakekalt: i eierens egen tenant svarer status-ruten med en ekte rapport.
    const ownStatus = await chatStatus(main, sourceGrant);
    expect((ownStatus.body as { reply?: string }).reply).toMatch(/^Status:/);
    expect(await system.rows.messages(ORG_A)).toHaveLength(2);
  });

  flow.negative("en organisasjon der enhetsnøkkelen ikke er innrullert nektes, og en annen nøkkel for samme person hjelper ikke", async () => {
    expectSwitchDenied(await switchOrg(main, sourceGrant, ORG_B));
    await enrollIn(ORG_B, owner.personId, "dev-mc02-owner-other-key");
    expectSwitchDenied(await switchOrg(main, sourceGrant, ORG_B));
    expect((await denialReasons(owner.tenantId)).slice(-2)).toEqual(["target_device_not_enrolled", "target_device_not_enrolled"]);
    expect(await system.rows.of("session_grants", ORG_B)).toHaveLength(0);
    expect(await system.rows.of("sessions", ORG_B)).toHaveLength(0);
  });

  flow.step("grant per organisasjon: med samme nøkkel i B byttes det videre fra A-grantet, utløpet forlenges aldri, og hvert grant gjelder kun sin tenant", async () => {
    inB = await enrollIn(ORG_B, owner.personId, "dev-mc02-owner-b", main.key);
    const body = await switched200(inA, grantA, ORG_B);
    grantB = body.grant.grant_token;
    expect(body.grant).toMatchObject({ tenant_id: ORG_B, device_id: inB.deviceId, memory_space: "business" });
    const a = await grantRow(ORG_A, grantA);
    const b = await grantRow(ORG_B, grantB);
    expect((b["expires_at"] as Date).getTime()).toBeLessThanOrEqual((a["expires_at"] as Date).getTime());
    expect((await chatStatus(inB, grantB)).status).toBe(200);
    expect((await system.rows.messages(ORG_B)).map((r) => r["session_id"])).toEqual([body.session_id, body.session_id]);
    expect(await system.rows.messages(ORG_A)).toHaveLength(2);
    // Begge organisasjonenes grants virker side om side (switchen tilbakekaller aldri kilden).
    expect((await chatStatus(inA, grantA)).status).toBe(200);
  });

  flow.negative("uten medlemskap nektes byttet likt for en ekstern og en ukjent organisasjon, ingenting skrives der, og klienten velger aldri identitet", async () => {
    const externalAudit = (await system.rows.audit(ORG_X)).length;
    expectSwitchDenied(await switchOrg(main, sourceGrant, ORG_X));
    expectSwitchDenied(await switchOrg(main, sourceGrant, "tenant-sys-finnes-ikke"));
    expect((await denialReasons(owner.tenantId)).slice(-2)).toEqual(["target_membership_missing", "target_membership_missing"]);
    expect(await system.rows.of("session_grants", ORG_X)).toHaveLength(0);
    expect(await system.rows.of("sessions", ORG_X)).toHaveLength(0);
    expect((await system.rows.audit(ORG_X)).length).toBe(externalAudit);
    // Medlemmet har kun A: verken eierens B, den eksterne organisasjonen eller eierens egen tenant.
    for (const target of [ORG_B, ORG_X, owner.tenantId]) expectSwitchDenied(await switchOrg(memberDevice, memberSource, target));
    expect(await denialReasons(member.tenantId)).toEqual(["target_membership_missing", "target_membership_missing", "target_membership_missing"]);
    // Å bytte til den organisasjonen man allerede er i er også et avslag (samme svar), aldri et nytt grant.
    expectSwitchDenied(await switchOrg(main, sourceGrant, owner.tenantId));
    expect((await denialReasons(owner.tenantId)).at(-1)).toBe("same_tenant");

    const grantsBefore = (await system.rows.of("session_grants", ORG_A)).length;
    const forged = await main.post("/session/switch-org", { grant_token: sourceGrant, target_tenant_id: ORG_A, person_id: EXTERNAL_OWNER });
    expect(forged.status).toBe(400);
    expect(forged.body).toMatchObject({ error: "identity_field_forbidden", field: "person_id" });
    const inQuery = await main.post(`/session/switch-org?tenant_id=${ORG_X}`, { grant_token: sourceGrant, target_tenant_id: ORG_A });
    expect(inQuery.status, inQuery.text).toBe(400);
    expect(inQuery.body).toMatchObject({ error: "identity_field_forbidden", field: "tenant_id" });
    const listQuery = await main.get(`/me/memberships?tenant_id=${ORG_X}`, { authorization: `Bearer ${sourceGrant}` });
    expect(listQuery.status, listQuery.text).toBe(400);
    expect(listQuery.body).toMatchObject({ error: "identity_field_forbidden", field: "tenant_id" });
    const unknownGrant = await main.post("/session/switch-org", { grant_token: `ukjent-${"g".repeat(40)}`, target_tenant_id: ORG_A });
    expect(unknownGrant.status).toBe(403);
    expect(unknownGrant.body).toMatchObject({ error: "identity_denied" });
    expect((await system.rows.of("session_grants", ORG_A)).length).toBe(grantsBefore);
  });

  flow.negative("suspendert eller tilbakekalt medlemskap dreper grantet straks, og gjenaktivering gjenoppliver ikke et gammelt grant", async () => {
    const first = (await switched200(memberDevice, memberSource, ORG_A)).grant.grant_token;
    expect((await chatStatus(memberInA, first)).status).toBe(200);
    // Den andre veien til et org-grant (enhetsbevis rett mot organisasjonen) virker mens medlemskapet er aktivt.
    expect((await memberInA.tryAuthorize({ memorySpace: "business" })).ok).toBe(true);
    const epoch = Number((await membership(ORG_A, member.personId))["membership_epoch"]);

    await memberStatus(ORG_A, member.personId, "suspended");
    await expectGrantDead(memberInA, first);
    await expectAuthorizeRefused(memberInA, "unknown_membership");
    expect((await memberships(memberDevice, memberSource)).map((m) => m.tenant_id)).toEqual([member.tenantId]);
    expectSwitchDenied(await switchOrg(memberDevice, memberSource, ORG_A));
    expect((await denialReasons(member.tenantId)).at(-1)).toBe("target_membership_unusable");

    await memberStatus(ORG_A, member.personId, "active");
    await expectGrantDead(memberInA, first);
    const second = (await switched200(memberDevice, memberSource, ORG_A)).grant.grant_token;
    expect((await chatStatus(memberInA, second)).status).toBe(200);

    await memberStatus(ORG_A, member.personId, "revoked");
    await expectGrantDead(memberInA, second);
    await expectAuthorizeRefused(memberInA, "unknown_membership");
    expect((await memberships(memberDevice, memberSource)).map((m) => m.tenant_id)).toEqual([member.tenantId]);
    expectSwitchDenied(await switchOrg(memberDevice, memberSource, ORG_A));
    // Medlemmets egen tenant og eierens grant i A er urørt.
    expect((await chatStatus(memberDevice, memberSource)).status).toBe(200);
    expect((await chatStatus(inA, grantA)).status).toBe(200);

    const changes = await audit(ORG_A, "membership.status_changed");
    expect(changes.map((r) => r["reason"])).toEqual(["active>suspended", "suspended>active", "active>revoked"]);
    expect(changes.every((r) => r["person_id"] === owner.personId)).toBe(true);
    expect(Number((await membership(ORG_A, member.personId))["membership_epoch"])).toBe(epoch + 3);
  });

  flow.negative("en suspendert organisasjon tar ikke imot nye oppgaver eller skrivende verktøy, og en arkivert organisasjon har ingen sesjoner", async () => {
    const submit = (taskId: string) =>
      inB.post("/tasks/submit", {
        grant_token: grantB,
        contract: {
          task_id: taskId,
          owner_person_id: owner.personId,
          tenant_id: ORG_B,
          goal: "sys analyse",
          acceptance_criteria: ["svar finnes"],
          input: { data: { prompt: "oppsummer" }, trust_level: "trusted", provenance: "sys-mc02" },
          allowed_tools: [],
          allowed_memory_spaces: ["business"],
          allowed_network_targets: [],
          agent_profile: "research",
          model_budget_ore: 0,
          retry_policy: { max_attempts: 1, backoff_seconds: 0 },
          max_steps: 1
        }
      });
    // Skriveporten i verktøylaget (api-prosessen): den samme skrivende handlingen slipper forbi porten mens organisasjonen er aktiv og nektes i porten når den er suspendert.
    const write = () => inB.post("/executive/mutate", { grant_token: grantB, action: "resolve_situation", parameters: { situation_id: "sit-sys-mc02-finnes-ikke" } });
    const gateDenials = async (): Promise<number> => (await audit(ORG_B, "tool.denied")).filter((r) => r["reason"] === "org_write_denied:suspended").length;
    // Aktiv: handlingen kommer helt fram til transporten (den finnes bare ikke noen slik situasjon), altså forbi porten.
    const open = await write();
    expect(open.body).toMatchObject({ error: "tool_denied", reason: expect.stringContaining("situation_not_found") });
    expect(await gateDenials()).toBe(0);
    const accepted = await submit("task-sys-mc02-active");
    expect(accepted.status, accepted.text).toBe(200);
    await lifecycle(ORG_B, "suspended");
    const closed = await write();
    expect(closed.status, closed.text).toBe(403);
    expect(closed.body).toEqual({ error: "tool_denied", reason: "org_write_denied:suspended" });
    expect(await gateDenials()).toBe(1);
    const refused = await submit("task-sys-mc02-suspended");
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: "task_rejected", reason: "org_write_denied:suspended" });
    expect((await system.rows.of("tasks", ORG_B)).map((r) => r["task_id"])).toEqual(["task-sys-mc02-active"]);
    // Suspendert: sesjoner er fortsatt tillatt (grantet verifiseres, organisasjonen listes med sin tilstand).
    expect((await memberships(main, sourceGrant)).find((m) => m.tenant_id === ORG_B)?.org_state).toBe("suspended");

    await lifecycle(ORG_B, "offboarding", ["owner_confirmed"]);
    await lifecycle(ORG_B, "archived", ["connections_revoked", "export_handled", "retention_evaluated"]);
    await expectGrantDead(inB, grantB);
    expectSwitchDenied(await switchOrg(main, sourceGrant, ORG_B));
    expect((await denialReasons(owner.tenantId)).at(-1)).toBe("target_org_not_active");
    expect((await memberships(main, sourceGrant)).map((m) => m.tenant_id)).toEqual([owner.tenantId, ORG_A]);
    expect((await system.rows.of("org_lifecycle_events", ORG_B)).map((r) => r["to_state"]).sort()).toEqual(["active", "archived", "offboarding", "suspended"]);
    // En annen organisasjon og eierens egen tenant er uberørt av at B stenges.
    expect((await chatStatus(inA, grantA)).status).toBe(200);
    expect((await chatStatus(main, sourceGrant)).status).toBe(200);
  });

  flow.tenantProbe("organisasjonene og de personlige tenantene ser aldri hverandres data", async () => {
    const report = await system.rows.isolationReport([owner.tenantId, ORG_A, member.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "messages", "sessions", "session_grants", "devices"]) expect(report.proven, table).toContain(table);
    // RLS som runtime-rollen: i A ses kun A sine rader, i B kun B sine.
    for (const tenant of [ORG_A, ORG_B]) {
      for (const table of ["messages", "session_grants", "devices"]) {
        const rows = await system.rows.visibleTo(tenant, table);
        expect(rows.length, `${tenant} ${table}`).toBeGreaterThan(0);
        expect(rows.every((r) => r["tenant_id"] === tenant), `${tenant} ${table}`).toBe(true);
      }
    }
    // Den eksterne organisasjonen har ingenting av eierens eller medlemmets data.
    for (const table of ["messages", "session_grants", "devices", "sessions"]) expect(await system.rows.of(table, ORG_X), table).toHaveLength(0);
  });

  flow.step("ingen feil, lekkasje eller utgående trafikk i noen av prosessene", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});

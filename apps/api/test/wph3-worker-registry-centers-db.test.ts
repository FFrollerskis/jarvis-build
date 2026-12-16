import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { PgWorkerRegistry, WorkerCounters, type DiskReading, type WorkerRegistryReader } from "@jarvis/core";
import { ControlCenterRegistry, composeInfraStatus, type ControlCenterReport, type InfraStatusReport } from "@jarvis/executive";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import type { BackupStatusRead } from "../src/backup-status.ts";
import { createAgentCenter } from "../src/control-center/agent.ts";
import { createOperationsCenter } from "../src/control-center/operations.ts";
import { registerControlCenters } from "../src/control-center/register.ts";
import { createSecurityCenter } from "../src/control-center/security.ts";
import { startWorkerRegistry } from "../src/worker-registry-wiring.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-H3: kontrollsentrene over EKTE Postgres som EKTE app-rolle med det EKTE `PgWorkerRegistry` (migrasjon 300) og en INJISERT klokke. Beviser at:
 *  - Drift viser «Workere (hjerteslag)» (helse per rolle fra alder mot intervall, eldre instans som informasjon), tilgjengelighet MÅLT fra hjerteslag-bøtter (eller IKKE målt: for ny / ingen hjerteslag) og diskmålinger (etikett og tall);
 *  - Agenter viser worker-rollens hjerteslag, og «bevis på at en worker lever» godtar et ferskt hjerteslag; Sikkerhet viser skanner-/skyskjerm-tellerne MÅLT (metode og «siden») eller IKKE målt (en null uten måling er ikke «0»);
 *  - tenant-isolasjon: A ser aldri B sine prosesser eller tellere;
 *  - tellerne er prosess-globale (fiksrunde 1, D7): med to eier-tenanter skrives de til ÉN (den første sortert), summen i sentrene er delta (ikke 2x delta), og den andre viser 0 uten kryss-tenant-lekkasje;
 *  - UTEN registeret (avhengigheten utelatt, eller flagget ikke eksakt `on`) er elementene og ordlyden de gamle «IKKE målt»-ene (flagg AV = main);
 *  - et uleselig register gir UKJENT (kun feilkategori, aldri meldingen) og velter ikke senteret; senterne skriver ingenting.
 */
let db: H0Db;
const TENANT_A = "tenant-w3-a";
const TENANT_B = "tenant-w3-b";
const TENANT_C = "tenant-w3-c";
// D7: to eier-tenanter for ÉN prosess (tellerne er prosess-globale). Sortert er D først, så D er primær-tenanten selv om E står først i lista.
const TENANT_D = "tenant-w3-d";
const TENANT_E = "tenant-w3-e";
const at = (h: number, m: number, s = 0): Date => new Date(Date.UTC(2026, 11, 16, h, m, s));
const NOW = at(12, 7, 30);
const idFor = (tenant: string): IdentityContext => ({ person_id: `person-${tenant}`, tenant_id: tenant, memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" });
const idA = idFor(TENANT_A);
const idB = idFor(TENANT_B);
const idC = idFor(TENANT_C);
const idD = idFor(TENANT_D);
const idE = idFor(TENANT_E);
const GB = 1_000_000_000;

let clock = NOW;
let registry: PgWorkerRegistry;
let killSwitch: KillSwitch;
let ownerControls: OwnerControls;

const infra = (): InfraStatusReport => composeInfraStatus({
  as_of: NOW,
  measurements: { incidents: { active: [], active_total: 0, by_phase: {}, resolved_last_7d: 0 }, last_changes: {}, producer_runs: [], errors: [] },
  producers_enabled: true, producers_interval_ms: 300_000, producer_names: ["scheduler"], infra_mode: "NORMAL", targets: []
});
const noBackup = async (): Promise<BackupStatusRead> => ({ kind: "missing" });
const gatewayStub = { get: () => undefined } as never;

async function beat(tenant: string, input: { id: string; role: string; at: Date; startedAt: Date; disk?: DiskReading[]; intervalMs?: number }): Promise<void> {
  clock = input.at;
  await registry.beat(tenant, {
    worker_id: input.id, role: input.role, build: "abc1234", status: "running", interval_ms: input.intervalMs ?? 30_000, started_at: input.startedAt, ...(input.disk ? { disk: input.disk } : {})
  });
}

const tableCounts = async (): Promise<number[]> => (await Promise.all(["worker_registry", "worker_measurements"].map(async (t) => Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n))));

beforeAll(async () => {
  db = await startH0Db("wph3c");
  await seedTenants(db.adminPool, [TENANT_A, TENANT_B, TENANT_C, TENANT_D, TENANT_E].map((t) => ({ tenant_id: t, person_id: `person-${t}` })));
  registry = new PgWorkerRegistry(db.appPool, { now: () => clock });
  const authority = { owner_person_id: idA.person_id };
  killSwitch = new KillSwitch(db.appPool, authority);
  await killSwitch.restore();
  ownerControls = new OwnerControls(killSwitch, db.appPool, authority);
  await ownerControls.restore();

  // ---- A: api med et hull i bøttene (24 av 25 fullførte 5-minutters bøtter), en eldre api-instans (degradert), og en worker som har gått stille (stale).
  const apiDisk: DiskReading[] = [
    { label: "data", free_bytes: 50 * GB, total_bytes: 100 * GB, measured_at: at(12, 6).toISOString() },
    { label: "backup", free_bytes: 4 * GB, total_bytes: 100 * GB, measured_at: at(12, 6).toISOString() }
  ];
  for (let k = 0; k <= 24; k += 1) {
    const when = new Date(at(10, 2).getTime() + k * 300_000);
    if (when.getTime() === at(11, 2).getTime()) continue; // hullet: bøtten 11:00 har ingen hjerteslag
    await beat(TENANT_A, { id: "api-bbbb0002", role: "api", at: when, startedAt: at(10, 0) });
  }
  await beat(TENANT_A, { id: "api-aaaa0001", role: "api", at: at(12, 3), startedAt: at(11, 0) });
  await beat(TENANT_A, { id: "api-bbbb0002", role: "api", at: at(12, 7), startedAt: at(10, 0), disk: apiDisk });
  await beat(TENANT_A, { id: "worker-cccc0003", role: "worker", at: at(12, 1), startedAt: at(12, 0, 30), disk: [{ label: "root", free_bytes: null, total_bytes: null, measured_at: at(12, 1).toISOString(), error: "probe_failed" }] });
  clock = at(12, 3);
  await registry.addCounters(TENANT_A, "api", [{ kind: "secret_scan_redactions", count: 7 }, { kind: "cloud_screen_withheld", count: 2 }]);
  await registry.addCounters(TENANT_A, "worker", [{ kind: "secret_scan_redactions", count: 3 }]);

  // ---- B: begge rollene i orden, men målingen er ny (første bøtte er den løpende): tilgjengelighet er IKKE målt ennå; ingen tellinger (men målt: 0).
  await beat(TENANT_B, { id: "api-dddd0004", role: "api", at: at(12, 6, 30), startedAt: at(12, 6) });
  await beat(TENANT_B, { id: "worker-eeee0005", role: "worker", at: at(12, 7), startedAt: at(12, 6, 30) });
  // C: ingen hjerteslag i det hele tatt.
}, 300_000);

afterAll(async () => { await db?.stop(); }, 120_000);

const item = (r: ControlCenterReport, s: string, i: string) => r.sections.find((x) => x.id === s)!.items.find((x) => x.id === i)!;
const has = (r: ControlCenterReport, s: string, i: string): boolean => r.sections.find((x) => x.id === s)?.items.some((x) => x.id === i) ?? false;

async function operations(identity: IdentityContext, reader?: WorkerRegistryReader): Promise<ControlCenterReport> {
  const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  reg.register(createOperationsCenter({ pool: db.appPool, infraStatus: async () => infra(), backupStatus: noBackup, processStartedAt: () => new Date(NOW.getTime() - 3_600_000), ...(reader ? { workerRegistry: reader } : {}) }));
  return (await reg.report("operations", identity)) as ControlCenterReport;
}
async function agent(identity: IdentityContext, reader?: WorkerRegistryReader): Promise<ControlCenterReport> {
  const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  reg.register(createAgentCenter({ pool: db.appPool, toolGateway: gatewayStub, ...(reader ? { workerRegistry: reader } : {}) }));
  return (await reg.report("agent", identity)) as ControlCenterReport;
}
async function security(identity: IdentityContext, reader?: WorkerRegistryReader): Promise<ControlCenterReport> {
  const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
  reg.register(createSecurityCenter({ pool: db.appPool, toolGateway: gatewayStub, ownerControls, killSwitch, ...(reader ? { workerRegistry: reader } : {}) }));
  return (await reg.report("security", identity)) as ControlCenterReport;
}

describe("Drift med worker-registeret (A: hull, eldre instans, stille worker)", () => {
  it("«Workere (hjerteslag)»: api i orden (nyeste instans), worker STALE (feil), den eldre api-instansen er kun informasjon", async () => {
    const r = await operations(idA, registry);
    const section = r.sections.find((s) => s.id === "worker_heartbeats")!;
    expect(section.measured).toBe(true);
    expect(section.status).toBe("FAIL");
    expect(item(r, "worker_heartbeats", "role:api")).toMatchObject({ status: "OK", facts: { role: "api", health: "ok", worker_id: "api-bbbb0002", build: "abc1234", age_s: 30, instances_total: 2 } });
    expect(item(r, "worker_heartbeats", "role:worker")).toMatchObject({ status: "FAIL", facts: { role: "worker", health: "stale", worker_id: "worker-cccc0003" } });
    expect(item(r, "worker_heartbeats", "lingering:api:1")).toMatchObject({ status: "WARN", facts: { health: "degraded", worker_id: "api-aaaa0001" } });
    expect(section.summary_no).toContain("2 av 2 forventede roller");
    expect(r.status).toBe("FAIL");
  });

  it("tilgjengelighet er MÅLT per rolle fra hjerteslag-bøtter: api 24 av 25 = 96,0 % (advarsel), worker 1 av 1; det gamle «IKKE målt»-elementet er borte", async () => {
    const r = await operations(idA, registry);
    expect(has(r, "uptime", "availability")).toBe(false);
    expect(item(r, "uptime", "availability:api")).toMatchObject({ status: "WARN", facts: { measured: true, percent: 96, ok_buckets: 24, total_buckets: 25, method: "heartbeat_buckets_5min", since: at(10, 0).toISOString() } });
    expect(item(r, "uptime", "availability:api").detail_no).toContain("96,0 %");
    expect(item(r, "uptime", "availability:api").detail_no).toContain("ikke en ekstern sondering");
    expect(item(r, "uptime", "availability:worker")).toMatchObject({ status: "OK", facts: { measured: true, percent: 100, ok_buckets: 1, total_buckets: 1 } });
    expect(r.sections.find((s) => s.id === "uptime")!.summary_no).toContain("målt fra prosess-hjerteslag");
  });

  it("ledig disk: etikett og tall med alder; 4 % ledig er FEIL, 50 % er i orden, en måling som feilet er IKKE målt (lukket feilkode); «Ledig diskplass (NAS)» er borte", async () => {
    const r = await operations(idA, registry);
    expect(has(r, "capacity", "disk_free")).toBe(false);
    expect(item(r, "capacity", "disk:api:data")).toMatchObject({ status: "OK", facts: { measured: true, free_bytes: 50 * GB, total_bytes: 100 * GB, free_percent: 50, method: "statfs" } });
    expect(item(r, "capacity", "disk:api:backup")).toMatchObject({ status: "FAIL", facts: { free_percent: 4 } });
    expect(item(r, "capacity", "disk:worker:root")).toMatchObject({ status: "UNKNOWN", facts: { measured: false, error: "probe_failed" } });
    expect(r.sections.find((s) => s.id === "capacity")!.summary_no).toContain("ikke nødvendigvis NAS-volumene");
  });

  it("en gammel diskmåling (over 15 minutter) er en advarsel selv om plassen er stor (prosessen har sluttet å måle)", async () => {
    // 12:07:30 + 20 min: samme rader, senere klokke.
    const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date(NOW.getTime() + 20 * 60_000) });
    reg.register(createOperationsCenter({ pool: db.appPool, infraStatus: async () => infra(), backupStatus: noBackup, workerRegistry: registry }));
    const r = (await reg.report("operations", idA)) as ControlCenterReport;
    const data = item(r, "capacity", "disk:api:data");
    expect(data.status).toBe("WARN");
    expect(data.detail_no).toContain("eldre enn 15 min");
  });

  it("B: begge rollene i orden; tilgjengelighet er IKKE målt ennå (første bøtte er den løpende) - aldri 100 %; ingen diskmåling = det gamle «IKKE målt»-elementet", async () => {
    const r = await operations(idB, registry);
    expect(item(r, "worker_heartbeats", "role:api").status).toBe("OK");
    expect(item(r, "worker_heartbeats", "role:worker").status).toBe("OK");
    expect(item(r, "uptime", "availability:api")).toMatchObject({ status: "UNKNOWN", facts: { measured: false, reason: "too_short" } });
    expect(item(r, "uptime", "availability:worker")).toMatchObject({ status: "UNKNOWN", facts: { measured: false, reason: "too_short" } });
    expect(item(r, "capacity", "disk_free")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(r, "capacity", "disk_free").detail_no).toContain("API-containeren har ikke tilgang til vertens volumer");
  });

  it("C (ingen hjerteslag): begge forventede roller er «IKKE SETT» (advarsel, aldri i orden), tilgjengelighet er IKKE målt per rolle", async () => {
    const r = await operations(idC, registry);
    expect(item(r, "worker_heartbeats", "role:api")).toMatchObject({ status: "WARN", facts: { health: "missing", measured: false } });
    expect(item(r, "worker_heartbeats", "role:worker")).toMatchObject({ status: "WARN", facts: { health: "missing" } });
    expect(item(r, "uptime", "availability:api")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(r, "uptime", "availability:worker").status).toBe("UNKNOWN");
    expect(r.sections.find((s) => s.id === "worker_heartbeats")!.summary_no).toContain("0 av 2 forventede roller");
  });

  it("tenant-isolasjon: B sin rapport inneholder ingen av A sine prosess-id-er, disketiketter (som element-id) eller tellinger", async () => {
    const text = JSON.stringify([await operations(idB, registry), await agent(idB, registry), await security(idB, registry)]);
    // «backup» som bart ord forekommer i helt andre seksjoner (backup-status); derfor sjekkes element-idene og de målte tallene.
    for (const secret of ["api-bbbb0002", "api-aaaa0001", "worker-cccc0003", "disk:api:data", "disk:api:backup", "disk:worker:root", "probe_failed", "\"total\":10", "\"total\":2,"]) expect(text, secret).not.toContain(secret);
    // ...og B sine egne prosesser er der (testen er ikke tom fordi B er blank).
    expect(text).toContain("api-dddd0004");
    expect(text).toContain("worker-eeee0005");
  });
});

describe("Agenter med worker-registeret", () => {
  it("A: worker-hjerteslaget er STALE (feil); «bevis på at en worker lever» er IKKE målt, og «det finnes ikke worker-hjerteslag» er borte fra ordlyden", async () => {
    const r = await agent(idA, registry);
    expect(item(r, "workers", "worker_heartbeat")).toMatchObject({ status: "FAIL", facts: { role: "worker", health: "stale", worker_id: "worker-cccc0003" } });
    const evidence = item(r, "workers", "worker_evidence");
    expect(evidence.status).toBe("UNKNOWN");
    expect(evidence.detail_no).toContain("worker-hjerteslaget er ikke i orden");
    expect(JSON.stringify(r)).not.toContain("det finnes ikke worker-hjerteslag");
    expect(JSON.stringify(r)).not.toContain("det finnes ingen worker-hjerteslag");
    expect(r.sections.find((s) => s.id === "workers")!.source).toContain("worker_registry");
  });

  it("B: et ferskt hjerteslag er et bevis - en ledig worker kan skilles fra en stoppet (bevis OK uten noen claim)", async () => {
    const r = await agent(idB, registry);
    expect(item(r, "workers", "worker_heartbeat").status).toBe("OK");
    const evidence = item(r, "workers", "worker_evidence");
    expect(evidence.status).toBe("OK");
    expect(evidence.detail_no).toContain("den lever og er ledig");
    expect(evidence.facts).toMatchObject({ heartbeat_health: "ok" });
  });

  it("C: worker-rollen er IKKE SETT (advarsel); beviset er IKKE målt (aldri «i orden» uten kilde)", async () => {
    const r = await agent(idC, registry);
    expect(item(r, "workers", "worker_heartbeat")).toMatchObject({ status: "WARN", facts: { health: "missing" } });
    expect(item(r, "workers", "worker_evidence").status).toBe("UNKNOWN");
  });
});

describe("Sikkerhet med worker-registeret", () => {
  it("A: skanner og skyskjerm er MÅLT (10 og 2 siste døgn, fordelt på rolle, med metode og «siden»); radar-karantene er fortsatt IKKE målt", async () => {
    const r = await security(idA, registry);
    const scan = item(r, "suspicious", "secret_scan");
    expect(scan).toMatchObject({ status: "OK", facts: { measured: true, total: 10, by_role_api: 7, by_role_worker: 3, since: at(10, 0).toISOString(), method: "process_counter_flushed_by_heartbeat" } });
    expect(scan.detail_no).toContain("fjerninger utført av hemmelighetsskanneren");
    expect(item(r, "suspicious", "cloud_screen")).toMatchObject({ status: "OK", facts: { measured: true, total: 2, by_role_api: 2 } });
    expect(item(r, "suspicious", "radar_quarantine")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(r.sections.find((s) => s.id === "suspicious")!.summary_no).toContain("telles fra worker-registeret");
  });

  it("B (hjerteslag, ingen tellinger): målt 0 - en ekte måling. C (ingen hjerteslag): IKKE målt - en null uten måling er ikke «0»", async () => {
    const b = await security(idB, registry);
    expect(item(b, "suspicious", "secret_scan")).toMatchObject({ status: "OK", facts: { measured: true, total: 0 } });
    const c = await security(idC, registry);
    expect(item(c, "suspicious", "secret_scan")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(c, "suspicious", "cloud_screen")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(c, "suspicious", "secret_scan").detail_no).toContain("ikke «0»");
  });
});

describe("uten registeret er sentrene som på main (flagg AV)", () => {
  it("Drift: ingen ny seksjon; de gamle elementene `availability` og `disk_free` med sin ordlyd", async () => {
    const r = await operations(idA);
    expect(r.sections.find((s) => s.id === "worker_heartbeats")).toBeUndefined();
    expect(item(r, "uptime", "availability")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(r, "uptime", "availability").detail_no).toContain("IKKE målt: ingen ekstern oppetidsovervåking er koblet inn.");
    expect(has(r, "uptime", "availability:api")).toBe(false);
    expect(item(r, "capacity", "disk_free").detail_no).toContain("IKKE målt: API-containeren har ikke tilgang til vertens volumer.");
    expect(r.sections.find((s) => s.id === "uptime")!.summary_no).toContain("Oppetid-prosent er ikke målt (ingen ekstern overvåking).");
    expect(r.sections.find((s) => s.id === "capacity")!.summary_no).toContain("Ledig diskplass på NAS-en er ikke målt.");
  });

  it("Agenter: bare `worker_evidence` med den gamle ordlyden (det finnes ikke worker-hjerteslag); Sikkerhet: de gamle «IKKE målt herfra»-elementene", async () => {
    const a = await agent(idA);
    expect(has(a, "workers", "worker_heartbeat")).toBe(false);
    expect(item(a, "workers", "worker_evidence").detail_no).toContain("(det finnes ikke worker-hjerteslag)");
    expect(a.sections.find((s) => s.id === "workers")!.source).toContain("det finnes ingen worker-hjerteslag");
    const s = await security(idA);
    expect(item(s, "suspicious", "secret_scan").detail_no).toBe("IKKE målt herfra: antall fjernede hemmeligheter lagres ikke (kun fjerningen selv skjer).");
    expect(item(s, "suspicious", "cloud_screen").detail_no).toBe("IKKE målt herfra: antallet holdt tilbake logges ikke i databasen.");
    expect(s.sections.find((x) => x.id === "suspicious")!.summary_no).toContain("Tre forsvar kan ikke telles herfra (ikke målt).");
  });

  it("registerControlCenters: registeret når sentrene KUN med flagget eksakt `on` (ikke `true`/`ON`/`1`), selv om en lesekilde er gitt", async () => {
    const wiring = (flag: string | undefined): Parameters<typeof registerControlCenters>[1] => ({
      pool: db.appPool, env: { JARVIS_CONTROL_CENTER_OPERATIONS: "on", ...(flag === undefined ? {} : { JARVIS_WORKER_REGISTRY: flag }) }, infraStatus: async () => infra(), backupStatus: noBackup, workerRegistry: registry
    });
    const build = async (flag: string | undefined): Promise<ControlCenterReport> => {
      const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
      registerControlCenters(reg, wiring(flag));
      return (await reg.report("operations", idA)) as ControlCenterReport;
    };
    expect((await build("on")).sections.some((s) => s.id === "worker_heartbeats")).toBe(true);
    for (const flag of [undefined, "", "true", "ON", "1", "off"]) expect((await build(flag)).sections.some((s) => s.id === "worker_heartbeats"), String(flag)).toBe(false);
    // flagget PÅ uten en lesekilde: heller ingen seksjon
    const reg = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registerControlCenters(reg, { pool: db.appPool, env: { JARVIS_CONTROL_CENTER_OPERATIONS: "on", JARVIS_WORKER_REGISTRY: "on" }, infraStatus: async () => infra() });
    expect(((await reg.report("operations", idA)) as ControlCenterReport).sections.some((s) => s.id === "worker_heartbeats")).toBe(false);
  });
});

describe("et uleselig register velter ikke sentrene", () => {
  const broken: WorkerRegistryReader = { read: async () => { throw Object.assign(new Error("intern feil med hemmelig-tekst-12345"), { code: "XX000" }); } };

  it("Drift: seksjonen er UKJENT (kun kategori), tilgjengelighet er IKKE målt med forklaring; ingen feilmelding lekker", async () => {
    const r = await operations(idA, broken);
    expect(r.sections.find((s) => s.id === "worker_heartbeats")).toMatchObject({ status: "UNKNOWN", measured: false });
    expect(item(r, "uptime", "availability")).toMatchObject({ status: "UNKNOWN" });
    expect(item(r, "uptime", "availability").detail_no).toContain("worker-registeret (hjerteslag) kunne ikke leses");
    expect(has(r, "capacity", "disk_free")).toBe(true);
    expect(JSON.stringify(r)).not.toContain("hemmelig-tekst-12345");
  });

  it("Agenter og Sikkerhet: UKJENT med kategori; beviset faller tilbake til claim-aktivitet; ingen feilmelding lekker", async () => {
    const a = await agent(idA, broken);
    expect(item(a, "workers", "worker_heartbeat")).toMatchObject({ status: "UNKNOWN", facts: { measured: false } });
    expect(item(a, "workers", "worker_evidence").status).toBe("UNKNOWN");
    const s = await security(idA, broken);
    expect(item(s, "suspicious", "secret_scan")).toMatchObject({ status: "UNKNOWN" });
    expect(item(s, "suspicious", "secret_scan").detail_no).toContain("kunne ikke leses");
    expect(JSON.stringify([a, s])).not.toContain("hemmelig-tekst-12345");
  });
});

describe("sentrene skriver ingenting", () => {
  it("radtallene i registeret og målingene er uendret etter at alle tre sentrene er bygget for alle tre tenantene", async () => {
    const before = await tableCounts();
    for (const id of [idA, idB, idC]) await Promise.all([operations(id, registry), agent(id, registry), security(id, registry)]);
    expect(await tableCounts()).toEqual(before);
    expect(before[0]).toBe(5); // A: tre prosesser (to api-instanser og én worker), B: to, C: ingen
  });
});

describe("tellerne er prosess-globale: med to eier-tenanter skrives de til ÉN, og summen er delta (fiksrunde 1, D7)", () => {
  // Skal stå SIST i filen: testen skriver rader for D og E og forstyrrer ellers radtellingen i «sentrene skriver ingenting».
  it("én prosess (api) med eier-tenantene [E, D]: 5 skanner-fjerninger og 3 skyskjerm-tilbakeholdelser havner KUN i D (første sortert); begge tenantene får hjerteslag; D viser delta, E viser 0, summen er delta - ikke 2x", async () => {
    clock = at(12, 5);
    const counters = new WorkerCounters();
    counters.add("secret_scan_redactions", 5);
    counters.add("cloud_screen_withheld", 3);
    const handle = startWorkerRegistry({
      registry, role: "api", workerId: "api-ffff0006", tenants: [TENANT_E, TENANT_D], config: { intervalMs: 30_000, diskTargets: [], build: "abc1234" },
      now: () => clock, startedAt: at(12, 4), counters, observeCounters: false, log: () => undefined, stopTimeoutMs: 20_000,
      timers: { setInterval: () => ({ unref: () => undefined }), clearInterval: () => undefined }
    });
    expect(await handle.stop()).toBe(true); // venter ut det første slaget (som flusher tellerne) og sender det siste (`stopping`)
    const stored = (await db.adminPool.query(
      `SELECT tenant_id, kind, role, value::int AS value FROM worker_measurements WHERE tenant_id = ANY($1::text[]) AND kind <> 'beat' ORDER BY tenant_id, kind`, [[TENANT_D, TENANT_E]]
    )).rows;
    expect(stored).toEqual([
      { tenant_id: TENANT_D, kind: "cloud_screen_withheld", role: "api", value: 3 },
      { tenant_id: TENANT_D, kind: "secret_scan_redactions", role: "api", value: 5 }
    ]);
    const beaten = (await db.adminPool.query(`SELECT tenant_id FROM worker_registry WHERE tenant_id = ANY($1::text[]) AND worker_id = 'api-ffff0006' ORDER BY tenant_id`, [[TENANT_D, TENANT_E]])).rows;
    expect(beaten).toEqual([{ tenant_id: TENANT_D }, { tenant_id: TENANT_E }]); // hjerteslaget går fortsatt til BEGGE eier-tenantene

    const d = await security(idD, registry);
    const e = await security(idE, registry);
    const scanD = item(d, "suspicious", "secret_scan");
    const scanE = item(e, "suspicious", "secret_scan");
    expect(scanD).toMatchObject({ status: "OK", facts: { measured: true, total: 5, by_role_api: 5, scope: "process_global_primary_owner_tenant" } });
    expect(scanE).toMatchObject({ status: "OK", facts: { measured: true, total: 0, scope: "process_global_primary_owner_tenant" } });
    expect(item(d, "suspicious", "cloud_screen")).toMatchObject({ facts: { measured: true, total: 3 } });
    expect(item(e, "suspicious", "cloud_screen")).toMatchObject({ facts: { measured: true, total: 0 } });
    // summen over eier-tenantene er delta (5), ikke 2x delta (10)
    expect(Number(scanD.facts?.["total"]) + Number(scanE.facts?.["total"])).toBe(5);
    // elementteksten sier det, uavkortet (detalj-teksten klippes ved 400 tegn): prosess-global og vist i primær-eiertenanten
    for (const text of [scanD.detail_no ?? "", scanE.detail_no ?? "", item(d, "suspicious", "cloud_screen").detail_no ?? ""]) {
      expect(text).toContain("prosess-global, vist i primær-eiertenanten (andre eier-tenanter viser 0)");
      expect(text).toContain("en krasj mister de siste sekundene");
      expect(text).not.toContain("…");
      expect(text.length).toBeLessThanOrEqual(400);
    }
    // ingen kryss-tenant-lekkasje: E sin rapport inneholder ikke D sine tall
    expect(JSON.stringify(e)).not.toContain("\"total\":5");
    expect(JSON.stringify(e)).not.toContain("\"total\":3");
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, failErasureRequest, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ERASURE_PLAN_CHANGED, ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * WP-H3 fiksrunde 2 (delta-review A-F2): en kvittering som FEILET og senere LYKTES med samme nøkkel mistet aktøren (`actor_person_id`/`actor_device_id` = NULL), fordi `insertPendingErasureRequest` hoppes over når raden finnes og
 * verken `failErasureRequest` eller `completeErasureRequest` satte aktøren. Fiksen: (a) `failErasureRequest` har en valgfri SISTE parameter `actor` som skrives i INSERT og bevares per kolonne med `COALESCE(eksisterende, ny)` i ON CONFLICT;
 * (b) `executeErasure` fyller manglende aktør (`fillMissingErasureActor`, `COALESCE`, aldri overskriving) på en `failed` rad i samme transaksjon som `completeErasureRequest`.
 *
 * Alt mot en ekte database med runtime-rollen (`jarvis_app`, tenant-RLS), via ekte `ErasureService` og `PolicyGateway` (suveren eier = den som ber om slettingen). To identiteter (X og Y) viser at en aktør som allerede står der aldri overskrives.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svcX: ErasureService;
let svcY: ErasureService;

const TENANT = "tenant-act";
const X = "person-act-x";
const Y = "person-act-y";
const DEV_X = "dev-act-x";
const DEV_Y = "dev-act-y";
const SCOPE: ErasureScope = { type: "memory_space", tenant_id: TENANT, memory_space_id: "personal" };
const SUMMARY = { memory_space_id: "personal" };

const identity = (person: string, device: string): IdentityContext => ({ person_id: person, tenant_id: TENANT, memory_space_id: "personal", session_id: `sess-act-${randomUUID()}`, device_id: device, channel: "api", auth_strength: "active" });
const idX = identity(X, DEV_X);
const idY = identity(Y, DEV_Y);

/** En bekreftelse som alltid avviker fra det som faktisk slettes (tomt omfang: 0 rader overalt): tvinger det kontrollerte `plan_changed`-avviket, uten at noe er slettet. */
const WRONG_COUNTS = { memory_items: 99 };

interface Receipt {
  status: string;
  error: string | null;
  actor_person_id: string | null;
  actor_device_id: string | null;
}

async function receipt(requestId: string): Promise<Receipt | undefined> {
  return (await admin.query(`SELECT status, error, actor_person_id, actor_device_id FROM erasure_requests WHERE request_id = $1`, [requestId])).rows[0] as Receipt | undefined;
}

const newId = (): string => `req-act-${randomUUID()}`;

/** En ledger-rad slik en ELDRE kodeversjon skrev den: `failed` uten aktør (eller med en delvis aktør). */
async function seedFailedRow(requestId: string, actor: { person?: string; device?: string } = {}): Promise<void> {
  await admin.query(
    `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, error, completed_at, actor_person_id, actor_device_id) VALUES ($1, $2, 'memory_space', $3, 'failed', 'gammel feil', now(), $4, $5)`,
    [requestId, TENANT, JSON.stringify(SUMMARY), actor.person ?? null, actor.device ?? null]
  );
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wph3-erasure-actor-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wph3_actor LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wph3_actor");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Actor test', 'person')", [TENANT]);
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-act-personal', $1, 'personal'), ('ms-act-guest', $1, 'guest')", [TENANT]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wph3_actor", password: "pw2" });
  const policyFor = (owner: string): PolicyGateway => new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: owner, owner_tenants: [TENANT] } });
  svcX = new ErasureService(app, policyFor(X), new LocalHashEmbedding());
  svcY = new ErasureService(app, policyFor(Y), new LocalHashEmbedding());
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("ErasureService: aktøren i kvitteringen (executeErasure mot ekte database)", () => {
  it("et feilet første forsøk skriver aktøren (person og enhet) i kvitteringen", async () => {
    const requestId = newId();
    const result = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX, expectedCounts: WRONG_COUNTS });
    expect(result).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: ERASURE_PLAN_CHANGED, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("feilet -> vellykket nytt forsøk med samme nøkkel: kvitteringen er fullført MED aktøren, og feilkoden er nullstilt (A-F2)", async () => {
    const requestId = newId();
    const first = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX, expectedCounts: WRONG_COUNTS });
    expect(first.status).toBe("failed");
    const second = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX });
    expect(second).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(await receipt(requestId)).toEqual({ status: "completed", error: null, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("en `failed` kvittering UTEN aktør (skrevet før fiksen) får aktøren når et nytt forsøk med samme nøkkel lykkes", async () => {
    const requestId = newId();
    await seedFailedRow(requestId);
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "gammel feil", actor_person_id: null, actor_device_id: null });
    const result = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX });
    expect(result).toMatchObject({ status: "completed", idempotent_replay: false });
    expect(await receipt(requestId)).toEqual({ status: "completed", error: null, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("en delvis aktør fylles per kolonne: personen som står der beholdes, den manglende enheten fylles", async () => {
    const requestId = newId();
    await seedFailedRow(requestId, { person: "person-act-old" });
    const result = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX });
    expect(result.status).toBe("completed");
    expect(await receipt(requestId)).toEqual({ status: "completed", error: null, actor_person_id: "person-act-old", actor_device_id: DEV_X });
  }, 120_000);

  it("en aktør som allerede står der overskrives ALDRI: X sitt feilede forsøk, Y sitt vellykkede nye forsøk -> aktøren er fortsatt X", async () => {
    const requestId = newId();
    const first = await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX, expectedCounts: WRONG_COUNTS });
    expect(first.status).toBe("failed");
    const second = await svcY.executeErasure({ scope: SCOPE, requestId, identity: idY });
    expect(second.status).toBe("completed");
    expect(await receipt(requestId)).toEqual({ status: "completed", error: null, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("... også når det nye forsøket FEILER igjen: Y sitt feilede forsøk etter X sitt gir fortsatt aktør X (ON CONFLICT bevarer per kolonne)", async () => {
    const requestId = newId();
    expect((await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX, expectedCounts: WRONG_COUNTS })).status).toBe("failed");
    const second = await svcY.executeErasure({ scope: SCOPE, requestId, identity: idY, expectedCounts: WRONG_COUNTS });
    expect(second).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: ERASURE_PLAN_CHANGED, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("en gammel `failed` rad uten aktør som feiler igjen får aktøren til den som forsøkte sist (ingen eldre aktør å bevare)", async () => {
    const requestId = newId();
    await seedFailedRow(requestId);
    const result = await svcY.executeErasure({ scope: SCOPE, requestId, identity: idY, expectedCounts: WRONG_COUNTS });
    expect(result.status).toBe("failed");
    expect(await receipt(requestId)).toEqual({ status: "failed", error: ERASURE_PLAN_CHANGED, actor_person_id: Y, actor_device_id: DEV_Y });
  }, 120_000);

  it("kun raden som forsøkes på nytt får aktøren: en annen `failed` rad uten aktør i samme tenant røres ikke", async () => {
    const target = newId();
    const bystander = newId();
    await seedFailedRow(target);
    await seedFailedRow(bystander);
    expect((await svcX.executeErasure({ scope: SCOPE, requestId: target, identity: idX })).status).toBe("completed");
    expect(await receipt(target)).toMatchObject({ status: "completed", actor_person_id: X });
    expect(await receipt(bystander)).toEqual({ status: "failed", error: "gammel feil", actor_person_id: null, actor_device_id: null });
  }, 120_000);

  it("en FULLFØRT kvittering gjentas uendret (ingen ny sletting, aktøren røres ikke) selv om en annen identitet ber om det samme", async () => {
    const requestId = newId();
    expect((await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX })).status).toBe("completed");
    const before = await receipt(requestId);
    const replay = await svcY.executeErasure({ scope: SCOPE, requestId, identity: idY });
    expect(replay).toMatchObject({ status: "completed", idempotent_replay: true });
    expect(await receipt(requestId)).toEqual(before);
    expect(before).toMatchObject({ actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);

  it("et første forsøk som lykkes har aktøren fra før (uendret oppførsel, ingen regresjon i INSERT-veien)", async () => {
    const requestId = newId();
    expect((await svcX.executeErasure({ scope: SCOPE, requestId, identity: idX })).status).toBe("completed");
    expect(await receipt(requestId)).toEqual({ status: "completed", error: null, actor_person_id: X, actor_device_id: DEV_X });
  }, 120_000);
});

describe("failErasureRequest: valgfri aktør som siste parameter (direkte mot databasen)", () => {
  it("uten aktør (det gamle 6-argumentskallet, uendret signatur): en NY failed-rad får ingen aktør, som før", async () => {
    const requestId = newId();
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "feil uten aktør");
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "feil uten aktør", actor_person_id: null, actor_device_id: null });
  });

  it("med aktør: en NY failed-rad får personen og enheten", async () => {
    const requestId = newId();
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "feil med aktør", { personId: X, deviceId: DEV_X });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "feil med aktør", actor_person_id: X, actor_device_id: DEV_X });
  });

  it("med bare personen (ingen enhet): enheten blir NULL, ikke tekststrengen 'undefined'", async () => {
    const requestId = newId();
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "feil", { personId: X });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "feil", actor_person_id: X, actor_device_id: null });
  });

  it("ON CONFLICT: en eksisterende rad uten aktør fylles, og en aktør som står der beholdes (per kolonne, aldri overskrevet)", async () => {
    const requestId = newId();
    await seedFailedRow(requestId);
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "ny feil", { personId: X, deviceId: DEV_X });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "ny feil", actor_person_id: X, actor_device_id: DEV_X });
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "enda en feil", { personId: Y, deviceId: DEV_Y });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "enda en feil", actor_person_id: X, actor_device_id: DEV_X });
  });

  it("ON CONFLICT uten aktør i kallet lar en eksisterende aktør stå (statusen og feilen oppdateres som før)", async () => {
    const requestId = newId();
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "første", { personId: X, deviceId: DEV_X });
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "andre");
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "andre", actor_person_id: X, actor_device_id: DEV_X });
  });

  it("ON CONFLICT med en delvis eksisterende aktør: kun den manglende kolonnen fylles", async () => {
    const requestId = newId();
    await seedFailedRow(requestId, { device: "dev-act-old" });
    await failErasureRequest(app, TENANT, requestId, "memory_space", SUMMARY, "feil", { personId: X, deviceId: DEV_X });
    expect(await receipt(requestId)).toEqual({ status: "failed", error: "feil", actor_person_id: X, actor_device_id: "dev-act-old" });
  });
});

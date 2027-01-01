import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { knowledgeSourceSubjectDigest } from "@jarvis/knowledge-gap";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import type { ErasureScope } from "../src/scope.ts";

/**
 * WP-JX7a: kunnskapshullene (`knowledge_gap_requests`, migrasjon 224) følger slettingen. Person, minneområde, kunnskapskilde og tenant fjerner dem (også avviste og utløpte rader, og også aktive: databasens slettevern
 * slipper bare erasure gjennom). Andre personers, andre roms og andre tenanters rader står. Syntetiske data.
 */
const T = "tenant-jx7a-erase";
const OTHER = "tenant-jx7a-other";
const P = "person-jx7a-p";
const Q = "person-jx7a-q";
const SOURCE = { type: "file", instance: "/synthetic/erase-me" };
/** Fast, injisert tidspunkt for de sådde radene (aldri databasens klokke). */
const NOW = Date.UTC(2031, 4, 20, 12);

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: ErasureService;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx7a-erase-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_jx7a_erase LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_jx7a_erase");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'person'), ($2, 'B', 'person')", [T, OTHER]);
  for (const space of ["personal", "home", "business"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${T}-${space}`, T, space]);
  }
  await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${OTHER}-personal`, OTHER]);
  for (const person of [P, Q]) {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, T]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${person}`, T, person]);
  }
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [P, OTHER]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('dev-jx7a-b', $1, $2, 'pc')", [OTHER, P]);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_jx7a_erase", password: "pw2" });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: P, owner_tenants: [T, OTHER] } });
  svc = new ErasureService(app, policy, new LocalHashEmbedding());
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const hex = (text: string): string => createHash("sha256").update(text).digest("hex");

interface GapSeed {
  tenant?: string;
  person?: string;
  space?: string;
  kind?: string;
  subject?: string;
  status?: "open" | "routed" | "dismissed" | "expired";
  session?: string;
}

/** En rad skrevet av admin (triggerne krever «åpen ved innsetting»; andre statuser settes med gyldige overganger). Returnerer gap-id-en. */
async function gap(seed: GapSeed = {}): Promise<string> {
  const id = `gap_${hex(randomUUID()).slice(0, 32)}`;
  const tenant = seed.tenant ?? T;
  const kind = seed.kind ?? "repeated_task_failure";
  await admin.query(
    `INSERT INTO knowledge_gap_requests (tenant_id, gap_id, memory_space_id, person_id, source_kind, source_digest, subject_digest, dedupe_key, session_id, trigger_kind, impact, urgency, scope, sensitivity, signal_at, created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $11, 'task_failure', 'low', 'routine', 'private', 'PRIVATE', $9, $9, $9, $10)`,
    [tenant, id, seed.space ?? "personal", seed.person ?? P, kind, hex(`${id}:source`), seed.subject ?? hex(`${id}:subject`), hex(`${id}:dedupe`), new Date(NOW), new Date(NOW + 30 * 86_400_000), seed.session ?? "session-seed"]
  );
  if (seed.status === "routed") await admin.query("UPDATE knowledge_gap_requests SET status = 'routed', ex_ref = 'expert:seed' WHERE tenant_id = $1 AND gap_id = $2", [tenant, id]);
  if (seed.status === "dismissed" || seed.status === "expired") await admin.query("UPDATE knowledge_gap_requests SET status = $3 WHERE tenant_id = $1 AND gap_id = $2", [tenant, id, seed.status]);
  return id;
}

const ids = async (tenant = T): Promise<string[]> => (await admin.query<{ gap_id: string }>("SELECT gap_id FROM knowledge_gap_requests WHERE tenant_id = $1 ORDER BY gap_id", [tenant])).rows.map((r) => r.gap_id);
const sorted = (...list: string[]): string[] => [...list].sort();

const identity = (tenant: string): IdentityContext => ({
  person_id: P, tenant_id: tenant, memory_space_id: "personal", session_id: `ses-erase-${randomUUID()}`, device_id: tenant === T ? `dev-${P}` : "dev-jx7a-b", channel: "api", auth_strength: "active"
});
const erase = async (scope: ErasureScope) => svc.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(scope.tenant_id) });
const clean = async (): Promise<void> => {
  await admin.query("BEGIN");
  await admin.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
  await admin.query("DELETE FROM knowledge_gap_requests");
  await admin.query("COMMIT");
};

describe("WP-JX7a: kunnskapshull følger slettingen", () => {
  it("personsletting fjerner personens rader i alle statuser; andre personers og tenanters står", async () => {
    await clean();
    const mine = [await gap(), await gap({ status: "routed" }), await gap({ status: "dismissed", space: "home" }), await gap({ status: "expired", space: "business" })];
    const others = [await gap({ person: Q }), await gap({ person: Q, status: "dismissed" })];
    const foreign = await gap({ tenant: OTHER });
    const preview = await svc.previewErasure({ type: "person", tenant_id: T, person_id: P });
    expect(preview.affected["knowledge_gap_requests"]).toBe(4);
    const result = await erase({ type: "person", tenant_id: T, person_id: P });
    expect(result).toBeDefined();
    expect(await ids()).toEqual(sorted(...others));
    expect(await ids(OTHER)).toEqual([foreign]);
    expect(mine).toHaveLength(4);
  });

  it("minneområdesletting fjerner kun det rommet", async () => {
    await clean();
    await gap({ space: "home" });
    await gap({ space: "home", person: Q, status: "routed" });
    const kept = [await gap({ space: "personal" }), await gap({ space: "business", person: Q })];
    const preview = await svc.previewErasure({ type: "memory_space", tenant_id: T, memory_space_id: "home" });
    expect(preview.affected["knowledge_gap_requests"]).toBe(2);
    await erase({ type: "memory_space", tenant_id: T, memory_space_id: "home" });
    expect(await ids()).toEqual(sorted(...kept));
  });

  it("kunnskapskilde-sletting fjerner hullene om DEN kilden (samme digest som detektoren regner), ikke andre", async () => {
    await clean();
    const subject = knowledgeSourceSubjectDigest(SOURCE.type, SOURCE.instance);
    await gap({ kind: "knowledge_source_invalidated", subject });
    await gap({ kind: "knowledge_source_stale", subject, space: "business", status: "dismissed" });
    const kept = [
      await gap({ kind: "knowledge_source_invalidated", subject: knowledgeSourceSubjectDigest("file", "/synthetic/keep-me") }),
      await gap({ kind: "knowledge_source_invalidated", subject: knowledgeSourceSubjectDigest("mail", SOURCE.instance) }),
      // Et annet slag signal med tilfeldigvis samme gjenstands-digest er ikke denne kildens hull.
      await gap({ kind: "repeated_task_failure", subject })
    ];
    const scope: ErasureScope = { type: "knowledge_source", tenant_id: T, source_type: SOURCE.type, source_instance_id: SOURCE.instance };
    const preview = await svc.previewErasure(scope);
    expect(preview.affected["knowledge_gap_requests"]).toBe(2);
    await erase(scope);
    expect(await ids()).toEqual(sorted(...kept));
  });

  it("samtalesletting fjerner hull avledet av samtalen, i alle rom og statuser; andre samtaler og tenanter står", async () => {
    await clean();
    const session = "ses-conversation-erase";
    await gap({ session });
    await gap({ session, space: "home", status: "routed" });
    await gap({ session, space: "business", status: "dismissed", person: Q });
    const kept = [await gap({ session: "ses-another" }), await gap()];
    const foreign = await gap({ tenant: OTHER, session });
    const scope: ErasureScope = { type: "conversation", tenant_id: T, session_id: session };
    const preview = await svc.previewErasure(scope);
    expect(preview.affected["knowledge_gap_requests"]).toBe(3);
    await erase(scope);
    expect(await ids()).toEqual(sorted(...kept));
    expect(await ids(OTHER)).toEqual([foreign]);
  });

  it("tenantsletting fjerner alt i tenanten, inkludert aktive hull, og rører ikke den andre", async () => {
    await clean();
    await gap();
    await gap({ person: Q, space: "home", status: "routed" });
    await gap({ space: "business", status: "dismissed" });
    const foreign = await gap({ tenant: OTHER });
    const preview = await svc.previewErasure({ type: "tenant", tenant_id: T });
    expect(preview.affected["knowledge_gap_requests"]).toBe(3);
    await erase({ type: "tenant", tenant_id: T });
    expect(await ids()).toEqual([]);
    expect(await ids(OTHER)).toEqual([foreign]);
  });
});

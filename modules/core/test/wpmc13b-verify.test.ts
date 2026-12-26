import { generateKeyPairSync, sign as edSign, verify as edVerify } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FileCheckpointSink, SINK_MARKER, VERIFY_LOCK_TIMEOUT, acknowledgeCheckpointSink, acknowledgementNotices, checkpointMessage, createCheckpoints, runAuditChainCycle, verifyAuditTenant, withTenantTransaction,
  type CheckpointSigner, type CheckpointSink
} from "@jarvis/core";
import { chainRows, startMc13bDb, writeRows, type Mc13bDb } from "./support/mc13b-db.ts";

/**
 * WP-MC13b (TA2): manipulering som superbruker (UPDATE/DELETE/gjenorden/omskriving) mot EKTE Postgres, sjekkpunkter, filsinken og signaturkontraktet. Triggerne slås av av en admin (angriperen) for å vise at verifiseringen
 * oppdager inngrepet. Testene viser også ærlig hva den IKKE oppdager (avkorting/omskriving uten ekstern forankring).
 */
let db: Mc13bDb;
const dirs: string[] = [];
let next = 0;

const TRIGGERS: Record<string, string> = {
  audit_events: "audit_events_append_only",
  audit_event_chain: "audit_event_chain_no_update_delete",
  audit_checkpoints: "audit_checkpoints_no_update_delete",
  audit_chain_genesis: "audit_chain_genesis_no_update_delete"
};

beforeAll(async () => {
  db = await startMc13bDb("mc13b-verify");
}, 300_000);
afterAll(async () => {
  await db?.stop();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Fersk tenant med `n` rader (egne sekvenser per scenario). */
async function tenantWith(n = 5): Promise<string> {
  next += 1;
  const tenant = `t-mc13b-v${next}`;
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  await writeRows(db, tenant, Array.from({ length: n }, () => "memory.add"));
  return tenant;
}

async function attack(sql: string, values: unknown[] = []): Promise<void> {
  for (const [table, trigger] of Object.entries(TRIGGERS)) await db.admin.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  try {
    await db.admin.query(sql, values);
  } finally {
    for (const [table, trigger] of Object.entries(TRIGGERS)) await db.admin.query(`ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${trigger}`);
  }
}

const idAt = async (tenant: string, seq: number): Promise<string> => (await chainRows(db.admin, tenant)).find((r) => r.chain_seq === String(seq))!.audit_id;
const codes = async (tenant: string, options: Parameters<typeof verifyAuditTenant>[2] = {}): Promise<string[]> => {
  const v = await verifyAuditTenant(db.app, tenant, options);
  return v.violations.map((x) => `${x.code}${x.chain_seq ? `@${x.chain_seq}` : ""}`);
};

async function sinkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mc13b-sink-"));
  dirs.push(dir);
  return dir;
}

/** En sink som videresender til filsinken, med enkelte metoder byttet ut. */
function delegating(inner: FileCheckpointSink, over: Partial<CheckpointSink>): CheckpointSink {
  return {
    sinkId: inner.sinkId,
    append: (records) => inner.append(records),
    list: (tenantId, domain) => inner.list(tenantId, domain),
    scopes: () => inner.scopes(),
    isAcknowledged: () => inner.isAcknowledged(),
    acknowledge: () => inner.acknowledge(),
    revokeAcknowledgement: () => inner.revokeAcknowledgement(),
    checkWritable: () => inner.checkWritable(),
    ...over
  };
}

/** Omskriver kjeden fra `fromSeq` slik den ville sett ut hvis radene alltid hadde hatt dagens innhold (angriperen har databaseadmin). */
async function rewriteChain(tenant: string, fromSeq: number): Promise<void> {
  await attack(
    `DO $$
     DECLARE r record; prev text; BEGIN
       SELECT coalesce((SELECT event_hash FROM audit_event_chain WHERE tenant_id = '${tenant}' AND audit_domain = 'tenant' AND chain_seq = ${fromSeq - 1}), repeat('0', 64)) INTO prev;
       FOR r IN SELECT c.audit_id, c.chain_seq, c.audit_domain, e FROM audit_event_chain c JOIN audit_events e USING (audit_id) WHERE c.tenant_id = '${tenant}' AND c.audit_domain = 'tenant' AND c.chain_seq >= ${fromSeq} ORDER BY c.chain_seq LOOP
         UPDATE audit_event_chain SET prev_hash = prev, event_hash = jarvis_audit_event_hash(prev, r.chain_seq, r.audit_domain, r.e) WHERE audit_id = r.audit_id;
         SELECT event_hash INTO prev FROM audit_event_chain WHERE audit_id = r.audit_id;
       END LOOP;
     END $$`
  );
}

describe("A: inngrep i radene og i kjeden oppdages", () => {
  it("en urørt tenant er ren, og ett inngrep gir ett funn (ikke et skred)", async () => {
    const tenant = await tenantWith();
    expect(await verifyAuditTenant(db.app, tenant)).toMatchObject({ violation_count: 0, checked: 5, legacy_rows: 0, warnings: [] });
    for (const column of ["payload = '{\"x\": 1}'::jsonb", "reason = 'x'", "decision = 'ALLOW'", "person_id = 'annen'", "at = at - interval '1 microsecond'", "action = 'x'"]) {
      const other = await tenantWith();
      await attack(`UPDATE audit_events SET ${column} WHERE audit_id = $1`, [await idAt(other, 3)]);
      expect(await codes(other), column).toEqual(["event_hash_mismatch@3"]);
    }
  });

  it("endret type (domene) oppdages: raden står fortsatt i sin opprinnelige lenke", async () => {
    const tenant = await tenantWith();
    await attack("UPDATE audit_events SET type = 'security.quiet' WHERE audit_id = $1", [await idAt(tenant, 2)]);
    expect(await codes(tenant)).toEqual(["event_hash_mismatch@2"]);
  });

  it("slettet revisjonsrad (kjeden beholdt), slettet rad og kjedeledd (hull), og byttet rekkefølge", async () => {
    const onlyEvent = await tenantWith();
    await attack("DELETE FROM audit_events WHERE audit_id = $1", [await idAt(onlyEvent, 2)]);
    expect(await codes(onlyEvent)).toEqual(["event_missing@2"]);

    const both = await tenantWith();
    const gone = await idAt(both, 3);
    await attack("DELETE FROM audit_event_chain WHERE audit_id = $1", [gone]);
    await attack("DELETE FROM audit_events WHERE audit_id = $1", [gone]);
    expect(await codes(both)).toEqual(["sequence_gap@4"]);

    const swapped = await tenantWith();
    const [second, third] = [await idAt(swapped, 2), await idAt(swapped, 3)];
    for (const [id, seq] of [[second, 100], [third, 2], [second, 3]] as const) await attack("UPDATE audit_event_chain SET chain_seq = $2 WHERE audit_id = $1", [id, seq]);
    expect((await codes(swapped)).sort()).toEqual(["event_hash_mismatch@2", "event_hash_mismatch@3", "prev_hash_mismatch@2", "prev_hash_mismatch@3", "prev_hash_mismatch@4"].sort());
  });

  it("endret kjedehash eller forrige-hash oppdages", async () => {
    const tenant = await tenantWith();
    await attack("UPDATE audit_event_chain SET event_hash = repeat('a', 64) WHERE audit_id = $1", [await idAt(tenant, 2)]);
    expect((await codes(tenant)).sort()).toEqual(["event_hash_mismatch@2", "prev_hash_mismatch@3"]);
    const prev = await tenantWith();
    await attack("UPDATE audit_event_chain SET prev_hash = repeat('b', 64) WHERE audit_id = $1", [await idAt(prev, 4)]);
    expect((await codes(prev)).sort()).toEqual(["event_hash_mismatch@4", "prev_hash_mismatch@4"]);
  });

  it("rader uten kjede (trigger slått av) meldes, og tellingen er uten tak selv om listen har tak", async () => {
    const tenant = await tenantWith(2);
    await db.admin.query("ALTER TABLE audit_events DISABLE TRIGGER audit_events_chain_trg");
    try {
      await writeRows(db, tenant, Array.from({ length: 25 }, () => "memory.add"));
    } finally {
      await db.admin.query("ALTER TABLE audit_events ENABLE TRIGGER audit_events_chain_trg");
    }
    const verified = await verifyAuditTenant(db.app, tenant);
    expect(verified.violation_count).toBe(25);
    expect(verified.violations).toHaveLength(20);
    expect(new Set(verified.violations.map((v) => v.code))).toEqual(new Set(["unchained_event"]));
  });

  it("en gjennomgang i små porsjoner gir samme svar (porsjonsgrensen skjuler verken rader eller funn)", async () => {
    const tenant = await tenantWith(7);
    expect((await verifyAuditTenant(db.app, tenant, { batchSize: 2 })).checked).toBe(7);
    await attack("UPDATE audit_events SET reason = 'x' WHERE audit_id = $1", [await idAt(tenant, 5)]);
    expect(await codes(tenant, { batchSize: 2 })).toEqual(["event_hash_mismatch@5"]);
  });

  it("rader satt inn utenom identitetskolonnen (audit_id <= 0): runtime nektes, og en rad lagt inn med triggerne slått av meldes", async () => {
    const tenant = await tenantWith(2);
    const forge = "INSERT INTO audit_events (audit_id, tenant_id, person_id, type) OVERRIDING SYSTEM VALUE VALUES (-7, $1, 'p', 'memory.add')";
    await expect(withTenantTransaction(db.app, tenant, (client) => client.query(forge, [tenant]))).rejects.toThrow(/audit_chain_legacy_row/);
    const admin = await db.admin.connect();
    try {
      await admin.query("SET session_replication_role = replica");
      await admin.query(forge, [tenant]);
    } finally {
      await admin.query("RESET session_replication_role");
      admin.release();
    }
    expect(await codes(tenant)).toEqual(expect.arrayContaining(["invalid_audit_id", "legacy_mismatch"]));
  });

  it("id 0 meldes som ugyldig id (identitetskolonnen starter på 1)", async () => {
    const tenant = await tenantWith(2);
    const admin = await db.admin.connect();
    try {
      await admin.query("SET session_replication_role = replica");
      await admin.query("INSERT INTO audit_events (audit_id, tenant_id, person_id, type) OVERRIDING SYSTEM VALUE VALUES (0, $1, 'p', 'memory.add')", [tenant]);
    } finally {
      await admin.query("RESET session_replication_role");
      admin.release();
    }
    const verified = await verifyAuditTenant(db.app, tenant);
    expect(verified.violations).toContainEqual({ code: "invalid_audit_id", domain: null, chain_seq: null, audit_id: "0" });
  });

  it("en flyttet genesisgrense (skjuler rader) oppdages, og en grense under de kjedede radene gir sjekkpunkt-avvik", async () => {
    const tenant = await tenantWith(3);
    await createCheckpoints(db.app, tenant);
    await db.admin.query(
      `INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, legacy_count, legacy_digest, source)
       SELECT $1, $2::bigint, count(*), encode(sha256(convert_to(string_agg(jarvis_audit_event_hash(repeat('0', 64), 0, 'legacy', e), '' ORDER BY e.audit_id), 'UTF8')), 'hex'), 'restore'
         FROM audit_events e WHERE e.tenant_id = $1 AND e.audit_id <= $2::bigint`,
      [tenant, await idAt(tenant, 2)]
    );
    const found = await codes(tenant);
    expect(found.filter((c) => c === "genesis_inconsistent")).toHaveLength(2);
    expect(found).toContain("genesis_inconsistent@3");
    expect(found).not.toContain("legacy_mismatch");
  });
});

describe("B: avkorting og omskriving (hva kjeden alene IKKE beviser, og hva sjekkpunkt og sink legger til)", () => {
  it("avkorting av halen oppdages ikke uten forankring (ærlig grense), men med sjekkpunkt, og med sink selv om sjekkpunktet også slettes", async () => {
    const bare = await tenantWith();
    const tailOnly = await idAt(bare, 5);
    await attack("DELETE FROM audit_event_chain WHERE audit_id = $1", [tailOnly]);
    await attack("DELETE FROM audit_events WHERE audit_id = $1", [tailOnly]);
    expect(await codes(bare)).toEqual([]);

    const anchored = await tenantWith();
    await createCheckpoints(db.app, anchored);
    const tail = await idAt(anchored, 5);
    await attack("DELETE FROM audit_event_chain WHERE audit_id = $1", [tail]);
    await attack("DELETE FROM audit_events WHERE audit_id = $1", [tail]);
    expect(await codes(anchored)).toEqual(["checkpoint_beyond_head@5"]);

    const external = await tenantWith();
    const sink = new FileCheckpointSink(await sinkDir());
    await createCheckpoints(db.app, external, { sink });
    const cut = await idAt(external, 5);
    await attack("DELETE FROM audit_event_chain WHERE audit_id = $1", [cut]);
    await attack("DELETE FROM audit_events WHERE audit_id = $1", [cut]);
    await attack("DELETE FROM audit_checkpoints WHERE tenant_id = $1", [external]);
    expect(await codes(external)).toEqual([]);
    expect(await codes(external, { sink })).toEqual(["sink_beyond_head@5"]);
  });

  it("omskriving av hele kjeden med riktige hasher: oppdages av sjekkpunktet, og av sinken når også sjekkpunktene skrives om", async () => {
    const tenant = await tenantWith();
    const sink = new FileCheckpointSink(await sinkDir());
    await createCheckpoints(db.app, tenant, { sink });
    await attack("UPDATE audit_events SET reason = 'omskrevet' WHERE audit_id = $1", [await idAt(tenant, 2)]);
    await rewriteChain(tenant, 2);
    // kjeden er internt konsistent igjen ...
    expect((await verifyAuditTenant(db.app, tenant)).violations.map((v) => v.code)).toEqual(["checkpoint_mismatch"]);
    // ... og om sjekkpunktet også skrives om, avslører sinken det
    const head = (await chainRows(db.admin, tenant)).at(-1)!.event_hash;
    await attack("UPDATE audit_checkpoints SET root_hash = $2 WHERE tenant_id = $1", [tenant, head]);
    expect(await codes(tenant)).toEqual([]);
    expect(await codes(tenant, { sink })).toEqual(["sink_mismatch@5"]);
  });

  it("et slettet sjekkpunkt midt i rekken er et hull, og et sjekkpunkt sinken har men databasen ikke har, meldes", async () => {
    const tenant = await tenantWith(2);
    const sink = new FileCheckpointSink(await sinkDir());
    for (let round = 0; round < 3; round += 1) {
      await createCheckpoints(db.app, tenant, { sink });
      await writeRows(db, tenant, ["memory.add", "memory.add"]);
    }
    await createCheckpoints(db.app, tenant, { sink });
    expect(await codes(tenant, { sink })).toEqual([]);
    await attack("DELETE FROM audit_checkpoints WHERE tenant_id = $1 AND to_seq = 4", [tenant]);
    expect((await codes(tenant)).sort()).toEqual(["checkpoint_gap@5"]);
    expect((await codes(tenant, { sink })).sort()).toEqual(["checkpoint_gap@4", "checkpoint_gap@5"]);
  });
});

describe("C: sjekkpunkter", () => {
  it("lages pr. domene for nye rader, kun én gang, og aldri over et ødelagt segment", async () => {
    const tenant = await tenantWith(0);
    await writeRows(db, tenant, ["memory.add", "security.x", "deploy.y", "memory.add"]);
    const first = await createCheckpoints(db.app, tenant);
    expect(first.created.map((c) => `${c.audit_domain}:${c.from_seq}-${c.to_seq}`).sort()).toEqual(["platform:1-1", "security:1-1", "tenant:1-2"]);
    expect((await createCheckpoints(db.app, tenant)).created).toEqual([]);
    await writeRows(db, tenant, ["memory.add"]);
    await attack("UPDATE audit_events SET reason = 'x' WHERE audit_id = $1", [(await chainRows(db.admin, tenant)).filter((r) => r.audit_domain === "tenant").at(-1)!.audit_id]);
    const broken = await createCheckpoints(db.app, tenant);
    expect(broken.created).toEqual([]);
    expect(broken.violations.map((v) => v.code)).toEqual(["event_hash_mismatch"]);
  });

  it("to samtidige kjøringer lager ikke to sjekkpunkter for samme rekkevidde (kappløpet telles, ingen feil)", async () => {
    const tenant = await tenantWith(20);
    const [a, b] = await Promise.all([createCheckpoints(db.app, tenant), createCheckpoints(db.app, tenant)]);
    expect(a.created.length + b.created.length).toBe(1);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM audit_checkpoints WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(1);
    expect((await verifyAuditTenant(db.app, tenant)).violation_count).toBe(0);
  });

  it("en feil fra databasen ved innsetting går videre til kalleren (kun kappløp telles)", async () => {
    const tenant = await tenantWith(2);
    await db.admin.query("REVOKE INSERT ON audit_checkpoints FROM jarvis_app");
    try {
      await expect(createCheckpoints(db.app, tenant)).rejects.toThrow(/permission denied/);
    } finally {
      await db.admin.query("GRANT INSERT ON audit_checkpoints TO jarvis_app");
    }
    expect((await createCheckpoints(db.app, tenant)).created).toHaveLength(1);
  });

  it("en lås som holdes av andre gir en synlig feil i stedet for evig venting", async () => {
    expect(VERIFY_LOCK_TIMEOUT).toBe("30s");
    const tenant = await tenantWith(2);
    const holder = await db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE audit_checkpoints IN ACCESS EXCLUSIVE MODE");
      await expect(verifyAuditTenant(db.app, tenant, { lockTimeout: "300ms" })).rejects.toThrow(/lock timeout/);
      await expect(createCheckpoints(db.app, tenant, { lockTimeout: "300ms" })).rejects.toThrow(/lock timeout/);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await verifyAuditTenant(db.app, tenant)).violation_count).toBe(0);
  });

  it("endret forrige sjekkpunkt stopper nye sjekkpunkter for scopet", async () => {
    const tenant = await tenantWith(2);
    await createCheckpoints(db.app, tenant);
    await writeRows(db, tenant, ["memory.add"]);
    await attack("UPDATE audit_checkpoints SET root_hash = repeat('c', 64) WHERE tenant_id = $1", [tenant]);
    const result = await createCheckpoints(db.app, tenant);
    expect(result.created).toEqual([]);
    expect(result.violations.map((v) => v.code)).toEqual(["checkpoint_mismatch"]);
  });
});

/** Ed25519-signerer KUN for testen: nøkkelen lages ved kjøring og finnes aldri i Jarvis. */
function testSigner(id = "test-signer"): CheckpointSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    signerId: id,
    algorithm: "ed25519",
    sign: async (message) => edSign(null, message, privateKey).toString("base64"),
    verify: async (message, signature) => edVerify(null, message, publicKey, Buffer.from(signature, "base64"))
  };
}

describe("D: signaturkontraktet (dvale)", () => {
  it("med signerer meldes usignerte poster nyere enn den nyeste gyldig signerte; en nyere signatur dekker eldre usignerte", async () => {
    const tenant = await tenantWith(2);
    const signer = testSigner();
    await createCheckpoints(db.app, tenant);
    expect(await verifyAuditTenant(db.app, tenant, { signer })).toMatchObject({ violation_count: 0, warnings: [{ code: "signature_missing", domain: "tenant" }] });
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant, { signer });
    expect((await verifyAuditTenant(db.app, tenant, { signer })).warnings).toEqual([]);
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant);
    expect((await verifyAuditTenant(db.app, tenant, { signer })).warnings).toEqual([{ code: "signature_missing", domain: "tenant" }]);
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant, { signer: testSigner("fremmed") });
    expect((await verifyAuditTenant(db.app, tenant, { signer })).warnings.map((w) => w.code).sort()).toEqual(["signature_missing", "signature_unverifiable"]);
  });

  it("signaturen lagres og etterprøves; uten signerer kun advarsel; endret innhold gir signature_invalid; feil hos signereren gir ingen usignert erstatning", async () => {
    const tenant = await tenantWith(3);
    const signer = testSigner();
    const made = await createCheckpoints(db.app, tenant, { signer });
    expect(made.created[0]).toMatchObject({ signer_id: "test-signer", signature_alg: "ed25519" });
    expect(await signer.verify(checkpointMessage(made.created[0]!), made.created[0]!.signature!)).toBe(true);
    expect(await verifyAuditTenant(db.app, tenant, { signer })).toMatchObject({ violation_count: 0, warnings: [] });
    expect((await verifyAuditTenant(db.app, tenant)).warnings).toEqual([{ code: "signature_unverifiable", domain: "tenant" }]);
    expect((await verifyAuditTenant(db.app, tenant, { signer: testSigner("annen") })).warnings).toEqual([{ code: "signature_unverifiable", domain: "tenant" }]);
    await attack("UPDATE audit_checkpoints SET from_seq = 2 WHERE tenant_id = $1", [tenant]);
    expect(await codes(tenant, { signer })).toEqual(expect.arrayContaining(["signature_invalid@3", "checkpoint_gap@2"]));
    expect(await codes(tenant, { signer: testSigner() })).toEqual(expect.arrayContaining(["signature_invalid@3"]));

    const other = await tenantWith(2);
    const failing: CheckpointSigner = { ...signer, sign: async () => { throw new Error("hsm_unavailable"); } };
    await expect(createCheckpoints(db.app, other, { signer: failing })).rejects.toThrow("hsm_unavailable");
    expect((await db.admin.query("SELECT count(*)::int AS n FROM audit_checkpoints WHERE tenant_id = $1", [other])).rows[0].n).toBe(0);
  });
});

describe("E: filsinken", () => {
  it("kun tilføyelser, idempotent per grense, 0600, aldri fylling av hull, og uleselige linjer telles (med reparert linjeskift)", async () => {
    const tenant = await tenantWith(2);
    const dir = await sinkDir();
    const sink = new FileCheckpointSink(join(dir, "inner"));
    await createCheckpoints(db.app, tenant, { sink });
    const files = await readdir(join(dir, "inner"));
    expect(files).toHaveLength(1);
    const file = join(dir, "inner", files[0]!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "inner"))).mode & 0o777).toBe(0o700);
    expect(await sink.scopes()).toEqual({ scopes: [{ tenant_id: tenant, audit_domain: "tenant" }], rejected: 0 });

    // samme grense skrives ikke om igjen, heller ikke med en annen rot
    const [record] = (await sink.list(tenant, "tenant")).records;
    expect(await sink.append([record!, { ...record!, root_hash: "d".repeat(64) }])).toBe(0);
    expect((await sink.list(tenant, "tenant")).records).toEqual([record]);

    // en halv linje (avbrutt skriving) telles som uleselig, neste post får sitt eget linjeskift
    await appendFile(file, '{"tenant_id":"', "utf8");
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant, { sink });
    const listed = await sink.list(tenant, "tenant");
    expect(listed.unreadable).toBe(1);
    expect(listed.records.map((r) => r.to_seq)).toEqual(["2", "3"]);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_unreadable", domain: "tenant" }]);

    // poster som hører til en annen tenant/domene i filen godtas ikke
    await writeFile(file, `${JSON.stringify({ ...record, tenant_id: "annen" })}\n${JSON.stringify({ ...record, audit_domain: "security" })}\n${JSON.stringify({ ...record, root_hash: "x" })}\n${JSON.stringify({ ...record, genesis_digest: "x" })}\n`, "utf8");
    expect((await sink.list(tenant, "tenant"))).toEqual({ records: [], unreadable: 4 });
  });

  it("en ukvittert sink gir ingen «mangler»-varsler; en kvittert sink varsler ALT som mangler og fylles aldri stille igjen", async () => {
    const tenant = await tenantWith(2);
    const dir = await sinkDir();
    const sink = new FileCheckpointSink(dir);
    await createCheckpoints(db.app, tenant);
    await writeRows(db, tenant, ["memory.add"]);
    expect((await createCheckpoints(db.app, tenant, { sink })).created).toHaveLength(1);
    expect(await sink.isAcknowledged()).toBe(false);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([]);
    await sink.acknowledge();
    expect(await sink.isAcknowledged()).toBe(true);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_missing", domain: "tenant" }]);
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant, { sink });
    expect((await sink.list(tenant, "tenant")).records.map((r) => r.to_seq)).toEqual(["3", "4"]);
    // hele filen borte: postene fylles ikke tilbake, de varsles
    for (const name of await readdir(dir)) if (name.endsWith(".jsonl")) await unlink(join(dir, name));
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_missing", domain: "tenant" }]);
    expect((await sink.list(tenant, "tenant")).records).toEqual([]);
    // en kvitteringsfil med annet innhold teller ikke
    await writeFile(join(dir, SINK_MARKER), "{}");
    expect(await sink.isAcknowledged()).toBe(false);
    await writeFile(join(dir, SINK_MARKER), "ikke json");
    expect(await sink.isAcknowledged()).toBe(false);
  });

  it("eierens kvittering: viser først, stopper ved brudd og feil, fyller alt som mangler og etterlater et spor", async () => {
    const tenant = await tenantWith(2);
    const dir = await sinkDir();
    const sink = new FileCheckpointSink(dir);
    await createCheckpoints(db.app, tenant);
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant);
    const rows = async (): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_sink_acknowledgement_started'", [tenant])).rows[0].n;

    const dry = await acknowledgeCheckpointSink(db.app, sink, { apply: false });
    expect(dry).toMatchObject({ errors: [], written: 0, was_acknowledged: false, acknowledged: false });
    expect(dry.missing).toBeGreaterThanOrEqual(2);
    expect(await sink.isAcknowledged()).toBe(false);
    expect((await sink.list(tenant, "tenant")).records).toEqual([]);

    // et brudd stopper skriving, også for andre tenanter
    await attack("UPDATE audit_events SET reason = 'x' WHERE audit_id = $1", [await idAt(tenant, 1)]);
    const refused = await acknowledgeCheckpointSink(db.app, sink, { apply: true });
    expect(refused.violations.map((v) => v.tenant_id)).toContain(tenant);
    expect(refused).toMatchObject({ written: 0, acknowledged: false, blocked: true, applied: false });
    expect(await sink.isAcknowledged()).toBe(false);
    expect((await sink.list(tenant, "tenant")).records).toEqual([]);
    expect(await rows()).toBe(0);

    // eksplisitt godtatt: skrives, og sporet bærer kodene
    const accepted = await acknowledgeCheckpointSink(db.app, sink, { apply: true, acceptViolations: true, personId: "p-eier" });
    expect(accepted).toMatchObject({ errors: [], acknowledged: true, blocked: false, applied: true });
    expect(accepted.written).toBeGreaterThanOrEqual(2);
    expect((await sink.list(tenant, "tenant")).records.map((r) => r.to_seq)).toEqual(["2", "3"]);
    const trace = (await db.admin.query("SELECT person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_sink_acknowledgement_started'", [tenant])).rows;
    expect(trace).toHaveLength(1);
    expect(trace[0]).toMatchObject({ person_id: "p-eier", payload: { checkpoints_to_write: 2, accepted_violation_codes: ["event_hash_mismatch"] } });

    // på nytt: ingenting å skrive; godtar eieren bruddet igjen, spores det
    const again = await acknowledgeCheckpointSink(db.app, sink, { apply: true, acceptViolations: true });
    expect(again).toMatchObject({ was_acknowledged: true, missing: 0, written: 0, acknowledged: true, blocked: false, applied: true });
    expect(await rows()).toBe(2);
  });

  it("eierens kvittering viser sinkadvarsler og kvitterer dem ikke usett; «applied» er kun sant når noe faktisk skrives", async () => {
    const own = await startMc13bDb("mc13b-ack");
    try {
      const tenant = "t-mc13b-ack";
      await own.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'K', 'person')", [tenant]);
      await writeRows(own, tenant, ["memory.add"]);
      await createCheckpoints(own.app, tenant);
      const dir = await sinkDir();
      const sink = new FileCheckpointSink(dir);
      const file = join(dir, `${Buffer.from(tenant).toString("base64url")}.tenant.jsonl`);
      const traces = async (): Promise<unknown[]> =>
        (await own.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'security.audit_sink_acknowledgement_started' ORDER BY audit_id", [tenant])).rows.map((r) => r.payload);

      expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true })).toMatchObject({ blocked: false, applied: true, written: 1, warnings: [] });
      // alt på plass: ingenting skrives, og det meldes ærlig
      expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true })).toMatchObject({ blocked: false, applied: false, written: 0, acknowledged: true });

      // halv linje og fremmed filnavn: vises, og stopper til de er eksplisitt godtatt
      await appendFile(file, "{kuttet\n");
      await writeFile(join(dir, "notat.jsonl"), "");
      for (const apply of [false, true]) {
        const refused = await acknowledgeCheckpointSink(own.app, sink, { apply });
        expect(refused).toMatchObject({ blocked: true, applied: false, written: 0, violations: [] });
        expect(refused.warnings).toEqual([{ tenant_id: null, codes: ["sink_unreadable"] }, { tenant_id: tenant, codes: ["sink_unreadable"] }]);
      }
      expect(await traces()).toHaveLength(1);
      expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true, acceptViolations: true })).toMatchObject({ blocked: false, applied: true });
      expect((await traces()).at(-1)).toEqual({ checkpoints_to_write: 0, accepted_warning_codes: ["sink_unreadable"] });

      // tapt fil på en kvittert sink: varsles, og fylles kun etter eksplisitt godtakelse
      await unlink(join(dir, "notat.jsonl"));
      await unlink(file);
      const lost = await acknowledgeCheckpointSink(own.app, sink, { apply: true });
      expect(lost).toMatchObject({ blocked: true, applied: false, written: 0 });
      expect(lost.warnings).toEqual([{ tenant_id: tenant, codes: ["sink_missing"] }]);
      expect((await sink.list(tenant, "tenant")).records).toEqual([]);
      expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true, acceptViolations: true })).toMatchObject({ blocked: false, applied: true, written: 1 });

      // kun et fremmed filnavn igjen: ingenting å skrive, men sinken kalles ikke komplett
      await writeFile(join(dir, "notat.jsonl"), "");
      const onlyName = await acknowledgeCheckpointSink(own.app, sink, { apply: true, acceptViolations: true });
      expect(onlyName).toMatchObject({ blocked: false, applied: false, written: 0, warnings: [{ tenant_id: null, codes: ["sink_unreadable"] }] });
      expect(acknowledgementNotices(onlyName, true).join("\n")).not.toContain("komplett");
    } finally {
      await own.stop();
    }
  }, 120_000);

  it("en tilføying som feiler etterlater sinken ukvittert: neste kjøring lykkes uten --accept-violations", async () => {
    const own = await startMc13bDb("mc13b-ack-retry");
    try {
      const tenants = ["t-mc13b-r1", "t-mc13b-r2"];
      for (const tenant of tenants) {
        await own.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'K', 'person')", [tenant]);
        await writeRows(own, tenant, ["memory.add"]);
        await createCheckpoints(own.app, tenant);
      }
      // første tilføying feiler (ingenting skrevet), deretter den andre (delvis skrevet)
      for (const failAt of [1, 2]) {
        const inner = new FileCheckpointSink(await sinkDir());
        let appends = 0;
        const failing = delegating(inner, {
          append: async (records) => {
            if (records.length > 0 && ++appends === failAt) throw Object.assign(new Error("x"), { code: "EIO" });
            return inner.append(records);
          }
        });
        await expect(acknowledgeCheckpointSink(own.app, failing, { apply: true })).rejects.toMatchObject({ code: "EIO" });
        expect(await inner.isAcknowledged()).toBe(false);
        const retry = await acknowledgeCheckpointSink(own.app, inner, { apply: true });
        expect(retry).toMatchObject({ blocked: false, applied: true, acknowledged: true, violations: [], warnings: [] });
        expect(await inner.isAcknowledged()).toBe(true);
        for (const tenant of tenants) expect((await verifyAuditTenant(own.app, tenant, { sink: inner })).warnings).toEqual([]);
      }
    } finally {
      await own.stop();
    }
  }, 120_000);

  /** Egen database med kvitteringstenantene, hver med ett sjekkpunkt. */
  async function ackDb(tenants: readonly string[], run: (own: Mc13bDb) => Promise<void>): Promise<void> {
    const own = await startMc13bDb("mc13b-ack-run");
    try {
      for (const tenant of tenants) {
        await own.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'K', 'person')", [tenant]);
        await writeRows(own, tenant, ["memory.add"]);
        await createCheckpoints(own.app, tenant);
      }
      await run(own);
    } finally {
      await own.stop();
    }
  }

  const sinkRows = async (own: Mc13bDb, tenant: string): Promise<string[]> =>
    (await own.admin.query("SELECT type FROM audit_events WHERE tenant_id = $1 AND type LIKE 'security.audit_sink%' ORDER BY audit_id", [tenant])).rows.map((r) => r.type as string);

  it("sjekkpunkter worker lagrer mens eieren kvitterer, etterfylles av kvitteringen", async () => {
    const tenant = "t-mc13b-late";
    await ackDb([tenant], async (own) => {
      const inner = new FileCheckpointSink(await sinkDir());
      let ran = false;
      // en hel worker-runde midt i tilføyingen: merket finnes ikke ennå, så worker skriver ingenting selv
      const busy = delegating(inner, {
        append: async (records) => {
          if (!ran && records.length > 0) {
            ran = true;
            await writeRows(own, tenant, ["memory.add"]);
            expect((await runAuditChainCycle(own.app, { full: false, sink: inner })).checkpoints_created).toBeGreaterThan(0);
          }
          return inner.append(records);
        }
      });
      expect(await acknowledgeCheckpointSink(own.app, busy, { apply: true })).toMatchObject({ blocked: false, acknowledged: true });
      expect((await verifyAuditTenant(own.app, tenant, { sink: inner })).warnings).toEqual([]);
      for (const domain of ["tenant", "security"] as const) {
        const stored = (await own.admin.query("SELECT to_seq::text AS to_seq FROM audit_checkpoints WHERE tenant_id = $1 AND audit_domain = $2 ORDER BY audit_checkpoints.to_seq", [tenant, domain])).rows.map((r) => r.to_seq);
        expect(stored.length, domain).toBeGreaterThan(0);
        expect((await inner.list(tenant, domain)).records.map((r) => r.to_seq), domain).toEqual(stored);
      }
    });
  }, 120_000);

  it("worker-runden spør om kvitteringen ved hver tilføying, ikke bare ved starten", async () => {
    const tenant = "t-mc13b-gate";
    await ackDb([tenant], async (own) => {
      const sink = new FileCheckpointSink(await sinkDir());
      const signer = testSigner();
      /** Signereren kalles mellom verifisering og innsetting: her endrer kvitteringen seg mens runden går. */
      const during = (change: () => Promise<void>): CheckpointSigner => ({ ...signer, sign: async (message) => { await change(); return signer.sign(message); } });
      const written = async (): Promise<string[]> => (await sink.list(tenant, "tenant")).records.map((r) => r.to_seq);
      // kvitteringen kommer etter at runden startet: det nye sjekkpunktet skrives
      await writeRows(own, tenant, ["memory.add"]);
      expect(await runAuditChainCycle(own.app, { full: false, sink, signer: during(() => sink.acknowledge()) })).toMatchObject({ errors: [], checkpoints_created: 1 });
      expect(await written()).toEqual(["2"]);
      // merket forsvinner etter at runden startet: ingenting skrives
      await writeRows(own, tenant, ["memory.add"]);
      expect(await runAuditChainCycle(own.app, { full: false, sink, signer: during(() => sink.revokeAcknowledgement()) })).toMatchObject({ errors: [], checkpoints_created: 1 });
      expect(await written()).toEqual(["2"]);
    });
  }, 120_000);

  it("feiler noe etter at merket er satt, fjernes det igjen: kjøringen kan gjentas uten --accept-violations", async () => {
    const tenant = "t-mc13b-undo";
    await ackDb([tenant], async (own) => {
      // tenantlisten kan ikke leses til etterfyllingen
      const unlistedInner = new FileCheckpointSink(await sinkDir());
      let listable = true;
      const unlisted = delegating(unlistedInner, {
        acknowledge: async () => { await unlistedInner.acknowledge(); listable = false; },
        scopes: async () => { if (!listable) throw Object.assign(new Error("x"), { code: "EIO" }); return unlistedInner.scopes(); }
      });
      await expect(acknowledgeCheckpointSink(own.app, unlisted, { apply: true })).rejects.toMatchObject({ code: "tenant_list_incomplete" });
      expect(await unlistedInner.isAcknowledged()).toBe(false);

      // etterfyllingen av et sjekkpunkt worker lagret underveis feiler
      const inner = new FileCheckpointSink(await sinkDir());
      let marked = false;
      let ran = false;
      const failing = delegating(inner, {
        acknowledge: async () => { await inner.acknowledge(); marked = true; },
        append: async (records) => {
          if (records.length > 0 && marked) throw Object.assign(new Error("x"), { code: "EIO" });
          if (records.length > 0 && !ran) {
            ran = true;
            await writeRows(own, tenant, ["memory.add"]);
            await runAuditChainCycle(own.app, { full: false, sink: inner });
          }
          return inner.append(records);
        }
      });
      await expect(acknowledgeCheckpointSink(own.app, failing, { apply: true })).rejects.toMatchObject({ code: "EIO" });
      expect(marked).toBe(true);
      expect(await inner.isAcknowledged()).toBe(false);

      // merket skrives, men skrivingen meldes mislykket (som når synk til disk feiler)
      const unsyncedInner = new FileCheckpointSink(await sinkDir());
      const unsynced = delegating(unsyncedInner, { acknowledge: async () => { await unsyncedInner.acknowledge(); throw Object.assign(new Error("x"), { code: "EIO" }); } });
      await expect(acknowledgeCheckpointSink(own.app, unsynced, { apply: true })).rejects.toMatchObject({ code: "EIO" });
      expect(await unsyncedInner.isAcknowledged()).toBe(false);

      for (const sink of [unlistedInner, inner, unsyncedInner]) {
        expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true })).toMatchObject({ blocked: false, acknowledged: true, warnings: [] });
        expect((await verifyAuditTenant(own.app, tenant, { sink })).warnings).toEqual([]);
      }
    });
  }, 120_000);

  it("en alt kvittert sink som kvitteres på nytt mister aldri merket, heller ikke når noe feiler", async () => {
    const tenant = "t-mc13b-keep";
    await ackDb([tenant], async (own) => {
      const dir = await sinkDir();
      const inner = new FileCheckpointSink(dir);
      await acknowledgeCheckpointSink(own.app, inner, { apply: true });
      await unlink(join(dir, `${Buffer.from(tenant).toString("base64url")}.tenant.jsonl`));
      let listings = 0;
      const touched: string[] = [];
      // merket skal verken skrives på nytt eller fjernes, og en andre tenantliste (som ville feilet) skal aldri leses
      const watched = (append: CheckpointSink["append"]): CheckpointSink => delegating(inner, {
        append,
        scopes: async () => { if (++listings > 1) throw Object.assign(new Error("x"), { code: "EIO" }); return inner.scopes(); },
        acknowledge: async () => { touched.push("acknowledge"); await inner.acknowledge(); },
        revokeAcknowledgement: async () => { touched.push("revoke"); await inner.revokeAcknowledgement(); }
      });
      const failing = watched(async () => { throw Object.assign(new Error("x"), { code: "EIO" }); });
      await expect(acknowledgeCheckpointSink(own.app, failing, { apply: true, acceptViolations: true })).rejects.toMatchObject({ code: "EIO" });
      expect(await inner.isAcknowledged()).toBe(true);
      listings = 0;
      expect(await acknowledgeCheckpointSink(own.app, watched((records) => inner.append(records)), { apply: true, acceptViolations: true })).toMatchObject({ blocked: false, acknowledged: true, written: 1 });
      expect(touched).toEqual([]);
      expect(await inner.isAcknowledged()).toBe(true);
    });
  }, 120_000);

  it("feiler også fjerningen av merket, meldes den opprinnelige feilen, og neste kjøring må godta det som mangler", async () => {
    const tenant = "t-mc13b-stuck";
    await ackDb([tenant], async (own) => {
      const inner = new FileCheckpointSink(await sinkDir());
      let marked = false;
      let ran = false;
      const stuck = delegating(inner, {
        acknowledge: async () => { await inner.acknowledge(); marked = true; },
        append: async (records) => {
          if (records.length > 0 && marked) throw Object.assign(new Error("x"), { code: "EIO" });
          if (records.length > 0 && !ran) {
            ran = true;
            await writeRows(own, tenant, ["memory.add"]);
            await runAuditChainCycle(own.app, { full: false, sink: inner });
          }
          return inner.append(records);
        },
        revokeAcknowledgement: async () => { throw Object.assign(new Error("x"), { code: "EROFS" }); }
      });
      await expect(acknowledgeCheckpointSink(own.app, stuck, { apply: true })).rejects.toMatchObject({ code: "EIO" });
      expect(await inner.isAcknowledged()).toBe(true);
      const next = await acknowledgeCheckpointSink(own.app, inner, { apply: true });
      expect(next).toMatchObject({ blocked: true, written: 0 });
      expect(next.warnings).toContainEqual({ tenant_id: tenant, codes: ["sink_missing"] });
      expect(await acknowledgeCheckpointSink(own.app, inner, { apply: true, acceptViolations: true })).toMatchObject({ blocked: false, acknowledged: true });
      expect((await verifyAuditTenant(own.app, tenant, { sink: inner })).warnings).toEqual([]);
    });
  }, 120_000);

  it("sporet skrives før tilføyingen og sier aldri at sinken er kvittert: feiler merket eller et spor, kan alt gjentas", async () => {
    const tenants = ["t-mc13b-w1", "t-mc13b-w2"];
    await ackDb(tenants, async (own) => {
      const started = "security.audit_sink_acknowledgement_started";
      const unmarkableInner = new FileCheckpointSink(await sinkDir());
      const unmarkable = delegating(unmarkableInner, { acknowledge: async () => { throw Object.assign(new Error("x"), { code: "ENOSPC" }); } });
      await expect(acknowledgeCheckpointSink(own.app, unmarkable, { apply: true })).rejects.toMatchObject({ code: "ENOSPC" });
      expect(await unmarkableInner.isAcknowledged()).toBe(false);
      for (const tenant of tenants) expect(await sinkRows(own, tenant)).toEqual([started]);

      // sporet feiler for én tenant (først den første, så den siste i rekken): intet merke, og intet er tilføyd uten spor
      await own.admin.query(`CREATE FUNCTION public.mc13b_fail_trace() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.type = '${started}' AND NEW.tenant_id = TG_ARGV[0] THEN RAISE EXCEPTION 'mc13b_trace_fail'; END IF; RETURN NEW; END $f$`);
      for (const broken of tenants) {
        const sink = new FileCheckpointSink(await sinkDir());
        const before = (await sinkRows(own, broken)).length;
        await own.admin.query(`CREATE TRIGGER mc13b_fail_trace BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION public.mc13b_fail_trace('${broken}')`);
        try {
          await expect(acknowledgeCheckpointSink(own.app, sink, { apply: true })).rejects.toThrow(/mc13b_trace_fail/);
        } finally {
          await own.admin.query("DROP TRIGGER mc13b_fail_trace ON audit_events");
        }
        expect(await sink.isAcknowledged()).toBe(false);
        expect((await sink.list(broken, "tenant")).records).toEqual([]);
        expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true })).toMatchObject({ blocked: false, acknowledged: true, warnings: [] });
        expect(await sinkRows(own, broken)).toHaveLength(before + 1);
        for (const tenant of tenants) expect((await verifyAuditTenant(own.app, tenant, { sink })).warnings).toEqual([]);
      }

      // merket borte, filene urørt: ingenting å skrive, men den nye kvitteringen spores i alle tenanter
      const kept = new FileCheckpointSink(await sinkDir());
      await acknowledgeCheckpointSink(own.app, kept, { apply: true });
      await kept.revokeAcknowledgement();
      const before = await Promise.all(tenants.map(async (tenant) => (await sinkRows(own, tenant)).length));
      expect(await acknowledgeCheckpointSink(own.app, kept, { apply: true })).toMatchObject({ was_acknowledged: false, missing: 0, written: 0, applied: true, acknowledged: true });
      expect(await Promise.all(tenants.map(async (tenant) => (await sinkRows(own, tenant)).length))).toEqual(before.map((n) => n + 1));
    });
  }, 120_000);

  it("en tom installasjon (ingen tenanter) kan kvitteres, og kjøringen melder at noe ble skrevet", async () => {
    const own = await startMc13bDb("mc13b-ack-empty", { seed: false });
    try {
      const sink = new FileCheckpointSink(await sinkDir());
      expect(await acknowledgeCheckpointSink(own.app, sink, { apply: true })).toMatchObject({ tenants: 0, written: 0, applied: true, acknowledged: true });
      expect(await sink.isAcknowledged()).toBe(true);
    } finally {
      await own.stop();
    }
  }, 120_000);

  it("sluttmeldingen sier «kvittert og komplett» bare når det heller ikke finnes sinkadvarsler", () => {
    const clean = { blocked: false, applied: false, warnings: [] };
    expect(acknowledgementNotices(clean, true)).toEqual([expect.stringContaining("kvittert og komplett")]);
    const warned = acknowledgementNotices({ ...clean, warnings: [{ tenant_id: null, codes: ["sink_unreadable"] }] }, true);
    expect(warned).toEqual([expect.stringContaining("advarsler")]);
    expect(warned.join()).not.toContain("komplett");
    expect(acknowledgementNotices({ ...clean, applied: true }, true)).toEqual([]);
    expect(acknowledgementNotices(clean, false)).toEqual([expect.stringContaining("Ingenting er skrevet")]);
    expect(acknowledgementNotices({ ...clean, blocked: true }, true)).toEqual([expect.stringContaining("Stoppet")]);
    expect(acknowledgementNotices({ ...clean, blocked: true }, false)).toEqual([expect.stringContaining("Ingenting er skrevet"), expect.stringContaining("Stoppet")]);
  });

  it("en tenantliste som ikke kan leses stopper kvitteringen, også når brudd er godtatt", async () => {
    const dir = await sinkDir();
    const inner = new FileCheckpointSink(dir);
    const failing = delegating(inner, { scopes: async () => { throw Object.assign(new Error("x"), { code: "EACCES" }); } });
    const result = await acknowledgeCheckpointSink(db.app, failing, { apply: true, acceptViolations: true });
    expect(result.errors).toEqual([{ tenant_id: null, code: "EACCES" }]);
    expect(result).toMatchObject({ blocked: true, applied: false, written: 0, acknowledged: false });
    expect(await inner.isAcknowledged()).toBe(false);
    expect(await readdir(dir)).toEqual([]);
  });

  it("et sjekkpunkt som skrives til sinken mens verifiseringen pågår varsles ikke: sinken leses en gang til", async () => {
    const tenant = await tenantWith(2);
    const inner = new FileCheckpointSink(await sinkDir());
    await inner.acknowledge();
    await createCheckpoints(db.app, tenant, { sink: inner });
    // første lesing (før øyeblikksbildet) ser ingenting, andre lesing ser postene
    const seen = new Set<string>();
    const late = delegating(inner, {
      list: async (tenantId, domain) => {
        if (seen.has(domain)) return inner.list(tenantId, domain);
        seen.add(domain);
        return { records: [], unreadable: 0 };
      }
    });
    expect((await verifyAuditTenant(db.app, tenant, { sink: late })).warnings).toEqual([]);
    const never = delegating(inner, { list: async () => ({ records: [], unreadable: 0 }) });
    expect((await verifyAuditTenant(db.app, tenant, { sink: never })).warnings).toEqual([{ code: "sink_missing", domain: "tenant" }]);
  });

  it("et sjekkpunkt med annen genesis-digest meldes, både i databasen og i sinken", async () => {
    const tenant = await tenantWith(2);
    const dir = await sinkDir();
    const sink = new FileCheckpointSink(dir);
    await sink.acknowledge();
    await createCheckpoints(db.app, tenant, { sink });
    expect(await codes(tenant, { sink })).toEqual([]);
    await attack("UPDATE audit_checkpoints SET genesis_digest = repeat('f', 64) WHERE tenant_id = $1", [tenant]);
    expect(await codes(tenant)).toEqual(["genesis_inconsistent@2"]);
    await attack("UPDATE audit_checkpoints SET genesis_digest = repeat('0', 64) WHERE tenant_id = $1", [tenant]);
    expect(await codes(tenant, { sink })).toEqual([]);
    const file = join(dir, `${Buffer.from(tenant).toString("base64url")}.tenant.jsonl`);
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace(/"genesis_digest":"0{64}"/, `"genesis_digest":"${"e".repeat(64)}"`));
    expect(await codes(tenant, { sink })).toEqual(["genesis_inconsistent@2"]);
  });

  it("kun navn Jarvis kan ha skrevet leses, og symlenker og mapper andre kan skrive i avvises", async () => {
    const tenant = await tenantWith(2);
    const dir = await sinkDir();
    const sink = new FileCheckpointSink(dir);
    await createCheckpoints(db.app, tenant, { sink });
    const own = (await readdir(dir)).find((n) => n.endsWith(".jsonl"))!;
    // linjeskift i id-en, ikke-kanonisk koding og fremmede navn telles, men gir aldri et scope
    await writeFile(join(dir, `${Buffer.from("x\ny").toString("base64url")}.tenant.jsonl`), "");
    await writeFile(join(dir, `${Buffer.from("ab").toString("base64url")}=.tenant.jsonl`), "");
    await writeFile(join(dir, "notat.jsonl"), "");
    expect(await sink.scopes()).toEqual({ scopes: [{ tenant_id: tenant, audit_domain: "tenant" }], rejected: 3 });

    const outside = await sinkDir();
    const target = join(outside, "maal.jsonl");
    await writeFile(target, await readFile(join(dir, own), "utf8"));
    await unlink(join(dir, own));
    await symlink(target, join(dir, own));
    await expect(sink.list(tenant, "tenant")).rejects.toThrow(/ELOOP/);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_unreadable", domain: "tenant" }]);
    await writeRows(db, tenant, ["memory.add"]);
    await expect(createCheckpoints(db.app, tenant, { sink })).rejects.toThrow(/ELOOP/);
    expect((await readFile(target, "utf8")).split("\n").filter(Boolean)).toHaveLength(1);

    const link = join(outside, "mappe-lenke");
    await symlink(dir, link);
    await expect(new FileCheckpointSink(link).checkWritable()).rejects.toThrow("sink_dir_unsafe");
    await chmod(dir, 0o770);
    try {
      await expect(sink.checkWritable()).rejects.toThrow("sink_dir_unsafe");
      await expect(sink.scopes()).rejects.toThrow("sink_dir_unsafe");
    } finally {
      await chmod(dir, 0o700);
    }
    await sink.checkWritable();
  });

  it("checkWritable feiler lukket når mappen ikke kan skrives til eller ikke er en mappe", async () => {
    const dir = await sinkDir();
    await new FileCheckpointSink(dir).checkWritable();
    expect(await readdir(dir)).toEqual([]);
    await writeFile(join(dir, "en-fil"), "x");
    await expect(new FileCheckpointSink(join(dir, "en-fil")).checkWritable()).rejects.toThrow();
    await chmod(dir, 0o500);
    try {
      await expect(new FileCheckpointSink(dir).checkWritable()).rejects.toThrow(/EACCES|EPERM/);
    } finally {
      await chmod(dir, 0o700);
    }
    expect((await readFile(join(dir, "en-fil"), "utf8"))).toBe("x");
  });
});

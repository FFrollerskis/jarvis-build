import { generateKeyPairSync, sign as edSign, verify as edVerify } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FileCheckpointSink, checkpointMessage, createCheckpoints, syncCheckpointsToSink, verifyAuditTenant, type CheckpointSigner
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

  it("en flyttet genesisgrense (skjuler rader) oppdages, og en grense under de kjedede radene gir sjekkpunkt-avvik", async () => {
    const tenant = await tenantWith(3);
    await createCheckpoints(db.app, tenant);
    await db.admin.query("INSERT INTO audit_chain_genesis (tenant_id, legacy_max_audit_id, source) VALUES ($1, $2, 'restore')", [tenant, await idAt(tenant, 2)]);
    const found = await codes(tenant);
    expect(found.filter((c) => c === "genesis_inconsistent")).toHaveLength(2);
    expect(found).toContain("genesis_inconsistent@3");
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
    await createCheckpoints(db.app, external);
    await syncCheckpointsToSink(db.app, external, sink);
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
    await createCheckpoints(db.app, tenant);
    await syncCheckpointsToSink(db.app, tenant, sink);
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
      await createCheckpoints(db.app, tenant);
      await syncCheckpointsToSink(db.app, tenant, sink);
      await writeRows(db, tenant, ["memory.add", "memory.add"]);
    }
    await createCheckpoints(db.app, tenant);
    await syncCheckpointsToSink(db.app, tenant, sink);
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
    await createCheckpoints(db.app, tenant);
    expect(await syncCheckpointsToSink(db.app, tenant, sink)).toBe(1);
    expect(await syncCheckpointsToSink(db.app, tenant, sink)).toBe(0);
    const files = await readdir(join(dir, "inner"));
    expect(files).toHaveLength(1);
    const file = join(dir, "inner", files[0]!);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await sink.scopes()).toEqual([{ tenant_id: tenant, audit_domain: "tenant" }]);

    // samme grense med en annen rot skrives ikke over
    const [record] = (await sink.list(tenant, "tenant")).records;
    await sink.append({ ...record!, root_hash: "d".repeat(64) });
    expect((await sink.list(tenant, "tenant")).records).toEqual([record]);

    // en halv linje (avbrutt skriving) telles som uleselig, neste post får sitt eget linjeskift
    await appendFile(file, '{"tenant_id":"', "utf8");
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant);
    expect(await syncCheckpointsToSink(db.app, tenant, sink)).toBe(1);
    const listed = await sink.list(tenant, "tenant");
    expect(listed.unreadable).toBe(1);
    expect(listed.records.map((r) => r.to_seq)).toEqual(["2", "3"]);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_unreadable", domain: "tenant" }]);

    // poster som hører til en annen tenant/domene i filen godtas ikke
    await writeFile(file, `${JSON.stringify({ ...record, tenant_id: "annen" })}\n${JSON.stringify({ ...record, audit_domain: "security" })}\n${JSON.stringify({ ...record, root_hash: "x" })}\n`, "utf8");
    expect((await sink.list(tenant, "tenant"))).toEqual({ records: [], unreadable: 3 });
  });

  it("en sink som mangler gamle poster gir advarsel, ikke stille reparasjon", async () => {
    const tenant = await tenantWith(2);
    const sink = new FileCheckpointSink(await sinkDir());
    await createCheckpoints(db.app, tenant);
    await writeRows(db, tenant, ["memory.add"]);
    await createCheckpoints(db.app, tenant);
    // sinken startes midt i historikken: kun den nyeste posten finnes
    const newest = (await db.admin.query("SELECT * FROM audit_checkpoints WHERE tenant_id = $1 ORDER BY to_seq DESC LIMIT 1", [tenant])).rows[0];
    await sink.append({ tenant_id: tenant, audit_domain: "tenant", from_seq: String(newest.from_seq), to_seq: String(newest.to_seq), root_hash: newest.root_hash, genesis_legacy_max: "0", created_at: "2026-01-01T00:00:00.000000Z", signer_id: null, signature_alg: null, signature: null });
    expect(await syncCheckpointsToSink(db.app, tenant, sink)).toBe(0);
    expect((await verifyAuditTenant(db.app, tenant, { sink })).warnings).toEqual([{ code: "sink_missing", domain: "tenant" }]);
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

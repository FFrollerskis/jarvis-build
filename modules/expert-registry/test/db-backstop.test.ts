import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { firstBrokenSeq, stateOf, type StoredChainRow } from "../src/chain.ts";
import { chainRows, inRegistryTx } from "../src/store.ts";
import { verifyRegistry } from "../src/reader.ts";
import { compiled } from "./support/compile.ts";
import { draftPack, companyScope, privateScope, type Raw } from "./support/fixtures.ts";
import { T_A, T_B, P_A, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { inTenantTx, tryQuery, type DbFailure } from "./support/db.ts";
import {
  asApp, insertApproval, insertDossier, insertFreshness, insertPublished, insertRecall, insertRecalled, insertUsage, publishViaGate, sha256, tamper, uid, type PublishProof, type VersionRef
} from "./support/seed.ts";

/**
 * WP-EX0b: DATABASEN SOM SISTE SKANSE (migrasjon 190), alltid som `jarvis_app` (NOSUPERUSER/NOBYPASSRLS) mot ekte Postgres 16. Her testes triggerne, CHECK-ene og rettighetene direkte med rå SQL, uten tjenestelaget: en feil i koden skal ikke kunne
 * gi en rad databasen selv nekter. Ingen mocking. Administrator-tukling simuleres med `session_replication_role = replica` (kun for å vise at `verify` oppdager det).
 */
const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;
const CHILD_FIRST = ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions", "experts"] as const;

let h: Harness;
beforeAll(async () => {
  h = await startHarness("ex0b-backstop");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

/** Registrerer en frisk ekspert (selskapsscope) og gir en referanse til versjonen. */
async function fresh(tenant: string, prefix: string, over: { person?: string; scope?: Raw; variant?: string } = {}): Promise<VersionRef> {
  const expert_id = uid(prefix);
  const r = await registerOk(h, tenant, draftPack({ expert_id, scope: over.scope ?? companyScope(tenant), variant: over.variant ?? expert_id }));
  return { tenant, expert_id, version_id: r.plan.version_id, space: r.plan.memory_space_id };
}

const failureOf = async (tenant: string, fn: (c: import("pg").PoolClient) => Promise<unknown>): Promise<DbFailure | null> =>
  asApp(h.db, tenant, async (c) => {
    await c.query("SAVEPOINT attempt");
    try {
      await fn(c);
      await c.query("RELEASE SAVEPOINT attempt");
      return null;
    } catch (e) {
      await c.query("ROLLBACK TO SAVEPOINT attempt");
      const err = e as { code?: string; message: string; constraint?: string };
      return { code: err.code, message: `${err.message}${err.constraint === undefined ? "" : ` [${err.constraint}]`}` };
    }
  });

const expectCode = (f: DbFailure | null, text: string): void => {
  expect(f, `forventet avvisning med ${text}`).not.toBeNull();
  expect(f?.message).toContain(text);
};

describe("rettigheter og append-only (alle åtte tabeller)", () => {
  it.each(TABLES)("%s: jarvis_app har SELECT, INSERT og DELETE, aldri UPDATE/TRUNCATE/REFERENCES/TRIGGER", async (table) => {
    const r = await h.db.adminPool.query<{ priv: string; has: boolean }>("SELECT p AS priv, has_table_privilege('jarvis_ex0b', $1, p) AS has FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p", [table]);
    expect(Object.fromEntries(r.rows.map((x) => [x.priv, x.has]))).toEqual({ SELECT: true, INSERT: true, UPDATE: false, DELETE: true, TRUNCATE: false, REFERENCES: false, TRIGGER: false });
  });

  it.each(TABLES)("%s: UPDATE og TRUNCATE nektes for jarvis_app (permission denied)", async (table) => {
    const client = await h.db.connect("app");
    try {
      await inTenantTx(client, T_A, async () => {
        expect((await tryQuery(client, `UPDATE ${table} SET tenant_id = tenant_id WHERE false`))?.code).toBe("42501");
        expect((await tryQuery(client, `TRUNCATE ${table}`))?.code).toBe("42501");
      });
    } finally {
      await client.end();
    }
  });

  it.each(TABLES)("%s: også eieren/administratoren stoppes av triggeren (TRUNCATE er append-only)", async (table) => {
    const admin = await h.db.connect("admin");
    try {
      await admin.query("BEGIN");
      const t = await tryQuery(admin, `TRUNCATE ${table} CASCADE`);
      await admin.query("ROLLBACK");
      expect(t?.message).toContain("append_only");
    } finally {
      await admin.end();
    }
  });

  it("en UPDATE som treffer en rad stoppes av triggeren også for administratoren (alle tabeller med rader)", async () => {
    const ref = await fresh(T_A, "append-only");
    await asApp(h.db, T_A, async (c) => {
      await insertDossier(c, ref);
      await insertRecall(c, ref);
      await insertUsage(c, ref);
    });
    const admin = await h.db.connect("admin");
    try {
      for (const table of TABLES) {
        await admin.query("BEGIN");
        const f = await tryQuery(admin, `UPDATE ${table} SET tenant_id = tenant_id WHERE tenant_id = $1 AND expert_id = $2`, [ref.tenant, ref.expert_id]);
        await admin.query("ROLLBACK");
        expect(f?.message, table).toContain("append_only");
      }
    } finally {
      await admin.end();
    }
  });

  it("DELETE nektes utenom en erasure-transaksjon for alle åtte tabeller (også med rader til stede)", async () => {
    const ref = await fresh(T_A, "delete-guard");
    await asApp(h.db, T_A, async (c) => {
      await insertDossier(c, ref);
      await insertRecall(c, ref);
      await insertUsage(c, ref);
    });
    for (const table of TABLES) {
      const f = await failureOf(T_A, (c) => c.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T_A]));
      expectCode(f, "expert_registry:delete_forbidden");
      expect(f?.code).toBe("23514");
    }
    const left = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_versions WHERE tenant_id = $1 AND expert_id = $2", [T_A, ref.expert_id]);
    expect(left.rows[0]?.n).toBe("1");
  });

  it("DELETE er tillatt kun med erasure-GUC-en 'true' (verdien 'on' eller '1' er ikke nok), og GUC-en er transaksjonslokal", async () => {
    const ref = await fresh(T_B, "erasure-guc");
    await asApp(h.db, T_B, async (c) => {
      await insertDossier(c, ref);
      await insertRecall(c, ref);
      await insertUsage(c, ref);
    });
    for (const value of ["on", "1", "TRUE ", ""]) {
      const f = await failureOf(T_B, async (c) => {
        await c.query("SELECT set_config('jarvis.erasure_in_progress', $1, true)", [value]);
        await c.query("DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2", [T_B, ref.expert_id]);
      });
      expectCode(f, "delete_forbidden");
    }
    await asApp(h.db, T_B, async (c) => {
      await c.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      for (const table of CHILD_FIRST) {
        const r = await c.query(`DELETE FROM ${table} WHERE tenant_id = $1 AND expert_id = $2`, [T_B, ref.expert_id]);
        expect(r.rowCount, table).toBeGreaterThanOrEqual(1);
      }
    });
    // GUC-en forsvant ved COMMIT: en ny ekspert kan ikke slettes uten et nytt flagg
    const again = await fresh(T_B, "erasure-guc-2");
    expectCode(await failureOf(T_B, (c) => c.query("DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2", [T_B, again.expert_id])), "delete_forbidden");
    expect((await h.db.adminPool.query("SELECT 1 FROM experts WHERE tenant_id = $1 AND expert_id = $2", [T_B, ref.expert_id])).rowCount).toBe(0);
  });
});

describe("publiseringssperren (`published` krever dossier, godkjenning og bevisfelt)", () => {
  const request = (ref: VersionRef, label: string): { nonce: string; request_digest: string } => ({ nonce: `${uid("nonce")}-${label}0000`.replace(/-/g, ""), request_digest: sha256(`request:${ref.version_id}:${label}`) });

  it("uten et eval-dossier: dossier_missing", async () => {
    const ref = await fresh(T_A, "lock-nodossier");
    const p = request(ref, "a");
    await insertApproval(h.db.adminPool, T_A, p);
    const f = await failureOf(T_A, (c) => insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: sha256("nothing") }));
    expectCode(f, "expert_registry:dossier_missing");
  });

  it("med et dossier som IKKE er akseptert (gate_ok = false): dossier_missing", async () => {
    const ref = await fresh(T_A, "lock-rejected");
    const p = request(ref, "b");
    await insertApproval(h.db.adminPool, T_A, p);
    const f = await failureOf(T_A, async (c) => {
      const d = await insertDossier(c, ref, { gate_ok: false });
      await insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: d.digest });
    });
    expectCode(f, "expert_registry:dossier_missing");
  });

  it("med et akseptert dossier for en ANNEN versjon eller en annen digest: dossier_missing", async () => {
    const ref = await fresh(T_A, "lock-other-dossier");
    const other = await fresh(T_A, "lock-other-version");
    const p = request(ref, "c");
    await insertApproval(h.db.adminPool, T_A, p);
    const f = await failureOf(T_A, async (c) => {
      const d = await insertDossier(c, other);
      await insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: d.digest });
    });
    expectCode(f, "expert_registry:dossier_missing");
    const g = await failureOf(T_A, async (c) => {
      await insertDossier(c, ref);
      await insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: sha256("annen digest") });
    });
    expectCode(g, "expert_registry:dossier_missing");
  });

  it("med et akseptert dossier men uten godkjenningsrad: approval_missing", async () => {
    const ref = await fresh(T_A, "lock-noapproval");
    const p = request(ref, "d");
    const f = await failureOf(T_A, async (c) => {
      const d = await insertDossier(c, ref);
      await insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: d.digest });
    });
    expectCode(f, "expert_registry:approval_missing");
  });

  const WRONG: ReadonlyArray<{ name: string; approval: Record<string, unknown>; row?: Record<string, unknown> }> = [
    { name: "feil verktøy", approval: { tool_id: "email" } },
    { name: "feil handling", approval: { action: "recall_version" } },
    { name: "en v1-godkjenning (ingen kontraktsversjon 2)", approval: { contract_version: null } },
    { name: "en annen request_digest", approval: {}, row: { request_digest: sha256("annen forespørsel") } },
    { name: "en annen godkjenner-enhet", approval: { device: "device-2" } },
    { name: "en annen policyversjon", approval: { policy_version: 8 } }
  ];
  it.each(WRONG)("godkjenningen har $name: approval_missing", async ({ approval, row }) => {
    const ref = await fresh(T_A, "lock-wrong");
    const p = request(ref, "w");
    await insertApproval(h.db.adminPool, T_A, { ...p, ...approval } as Parameters<typeof insertApproval>[2]);
    const f = await failureOf(T_A, async (c) => {
      const d = await insertDossier(c, ref);
      await insertPublished(c, ref, { ...p, ...row, device: "device-1", policy_version: 7, dossier_digest: d.digest } as PublishProof);
    });
    expectCode(f, "expert_registry:approval_missing");
  });

  it("en godkjenning i en ANNEN tenant er usynlig under invoker-RLS (samme engangs-ID): approval_missing", async () => {
    const ref = await fresh(T_A, "lock-foreign-approval");
    const p = request(ref, "f");
    await insertApproval(h.db.adminPool, T_B, p);
    const f = await failureOf(T_A, async (c) => {
      const d = await insertDossier(c, ref);
      await insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: d.digest });
    });
    expectCode(f, "expert_registry:approval_missing");
  });

  it("med dossier og en gyldig v2-godkjenning går publiseringen gjennom; samme versjon kan ikke publiseres to ganger; samme engangs-ID kan ikke brukes for en annen versjon", async () => {
    const ref = await fresh(T_A, "lock-ok");
    const proof = await publishViaGate(h.db, ref);
    const rows = await h.db.adminPool.query<{ kind: string; seq: string }>("SELECT kind, seq FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY seq", [T_A, ref.expert_id]);
    expect(rows.rows.map((r) => r.kind)).toEqual(["registered", "published"]);
    const second = request(ref, "g");
    await insertApproval(h.db.adminPool, T_A, second);
    expectCode(await failureOf(T_A, (c) => insertPublished(c, ref, { ...second, device: "device-1", policy_version: 7, dossier_digest: proof.dossier_digest })), "expert_registry:already_published");
    const other = await fresh(T_A, "lock-ok-2");
    const dossier = await asApp(h.db, T_A, (c) => insertDossier(c, other));
    const reuse = await failureOf(T_A, (c) => insertPublished(c, other, { ...proof, dossier_digest: dossier.digest, key: "publish:reuse" }));
    expect(reuse?.code).toBe("23505");
    expect(reuse?.message).toContain("expert_version_transitions_approval_once");
  });

  it("to samtidige publiseringer av samme versjon: nøyaktig én lykkes (ekspertlåsen serialiserer)", async () => {
    const ref = await fresh(T_A, "lock-race");
    const dossier = await asApp(h.db, T_A, (c) => insertDossier(c, ref));
    const proofs = ["x", "y"].map((l) => request(ref, l));
    for (const p of proofs) await insertApproval(h.db.adminPool, T_A, p);
    const attempts = await Promise.allSettled(proofs.map((p) => asApp(h.db, T_A, (c) => insertPublished(c, ref, { ...p, device: "device-1", policy_version: 7, dossier_digest: dossier.digest }))));
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((a) => a.status === "rejected") as PromiseRejectedResult;
    expect(String((rejected.reason as Error).message)).toContain("already_published");
    const n = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND kind = 'published'", [T_A, ref.expert_id]);
    expect(n.rows[0]?.n).toBe("1");
  });
});

describe("overgangsvakten (lovlige overganger, rom, tilbakekall, hash-kjede)", () => {
  it("`registered` to ganger for samme versjon: already_registered", async () => {
    const ref = await fresh(T_A, "tr-twice");
    const f = await failureOf(T_A, (c) =>
      c.query(
        `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, actor_ref, source, idempotency_key) VALUES ($1, $2, $3, $4, 'registered', 'user:person-a', 'test', 'second-registration')`,
        [ref.tenant, ref.expert_id, ref.version_id, ref.space]
      )
    );
    expectCode(f, "expert_registry:already_registered");
  });

  it("en overgang for en ukjent versjon: version_unknown; for en versjon i feil minnerom: space_mismatch", async () => {
    const ref = await fresh(T_A, "tr-unknown");
    expectCode(await failureOf(T_A, (c) => insertFreshness(c, { ...ref, version_id: `exv1_${"0".repeat(64)}` }, "verified")), "expert_registry:version_unknown");
    expectCode(await failureOf(T_A, (c) => insertFreshness(c, { ...ref, space: "personal" }, "verified")), "expert_registry:space_mismatch");
  });

  it("en `freshness_checked` med tilbakekallsfelt (feil form for arten): CHECK-en stopper den", async () => {
    const ref = await fresh(T_A, "tr-shape");
    const f = await failureOf(T_A, (c) =>
      c.query(
        `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, freshness_outcome, recall_reason, actor_ref, source, idempotency_key)
         VALUES ($1, $2, $3, $4, 'freshness_checked', 'verified', 'factual_defect', 'user:person-a', 'test', 'shape-1')`,
        [ref.tenant, ref.expert_id, ref.version_id, ref.space]
      )
    );
    expect(f?.code).toBe("23514");
    expect(f?.message).toContain("expert_version_transitions_shape_ck");
  });

  it("samme idempotensnøkkel to ganger i en tenant: unik-brudd; samme nøkkel i en annen tenant er uavhengig", async () => {
    const ref = await fresh(T_A, "tr-key");
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified", `shared-key-${ref.expert_id}`));
    const dup = await failureOf(T_A, (c) => insertFreshness(c, ref, "failed", `shared-key-${ref.expert_id}`));
    expect(dup?.code).toBe("23505");
    expect(dup?.message).toContain("expert_version_transitions_idempotency_key");
    const other = await fresh(T_B, "tr-key-b");
    await asApp(h.db, T_B, (c) => insertFreshness(c, other, "verified", `shared-key-${ref.expert_id}`));
  });

  it("tilbakekall: uten tilbakekallsinnslag, eller med en annen årsak, avvises; med riktig innslag går den gjennom og er endelig", async () => {
    const ref = await fresh(T_A, "tr-recall");
    expectCode(await failureOf(T_A, (c) => insertRecalled(c, ref, "recall-unknown")), "expert_registry:recall_event_missing");
    const id = await asApp(h.db, T_A, (c) => insertRecall(c, ref, { reason: "factual_defect" }));
    expectCode(await failureOf(T_A, (c) => insertRecalled(c, ref, id, "rights_breach")), "expert_registry:recall_event_missing");
    await asApp(h.db, T_A, (c) => insertRecalled(c, ref, id, "factual_defect"));
    expectCode(await failureOf(T_A, (c) => insertFreshness(c, ref, "verified")), "expert_registry:recalled_is_final");
    const rows = await h.db.adminPool.query<{ kind: string }>("SELECT kind FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY seq", [T_A, ref.expert_id]);
    expect(stateOf(rows.rows.map((r) => r.kind as "registered"))).toBe("recalled");
  });

  it("et tilbakekallsinnslag for en annen versjon kan ikke brukes (sammensatt fremmednøkkel)", async () => {
    const a = await fresh(T_A, "tr-recall-a");
    const b = await fresh(T_A, "tr-recall-b");
    const id = await asApp(h.db, T_A, (c) => insertRecall(c, b));
    const f = await failureOf(T_A, (c) => insertRecalled(c, a, id));
    expect(f).not.toBeNull();
  });

  it("kalleren kan ikke velge seq, prev_hash, entry_hash eller tid: triggeren overstyrer, og kjeden verifiserer", async () => {
    const ref = await fresh(T_A, "tr-forged");
    await asApp(h.db, T_A, async (c) => {
      await c.query(
        `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, freshness_outcome, actor_ref, source, idempotency_key, seq, prev_hash, entry_hash, at)
         VALUES ($1, $2, $3, $4, 'freshness_checked', 'verified', 'user:person-a', 'test', $5, 999, $6, $7, '2000-01-01T00:00:00Z')`,
        [ref.tenant, ref.expert_id, ref.version_id, ref.space, `forged-${ref.expert_id}`, "a".repeat(64), "b".repeat(64)]
      );
    });
    const rows = await h.db.adminPool.query<{ seq: string; prev_hash: string; at: Date }>("SELECT seq, prev_hash, at FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY seq", [T_A, ref.expert_id]);
    expect(rows.rows.map((r) => r.seq)).toEqual(["1", "2"]);
    expect(rows.rows[1]?.prev_hash).not.toBe("a".repeat(64));
    expect(rows.rows[1]?.at.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    const verdict = await verifyRegistry(h.read, T_A, { expert_id: ref.expert_id });
    expect(verdict.ok).toBe(true);
  });

  it("kjeder er uavhengige per (tenant, ekspert): seq starter på 1 for hver ekspert og hver tenant", async () => {
    const a = await fresh(T_A, "tr-indep-a");
    const b = await fresh(T_B, "tr-indep-b");
    const rows = await h.db.adminPool.query<{ tenant_id: string; expert_id: string; seq: string }>("SELECT tenant_id, expert_id, seq FROM expert_version_transitions WHERE expert_id = ANY($1) ORDER BY expert_id, seq", [[a.expert_id, b.expert_id]]);
    expect(rows.rows.map((r) => `${r.tenant_id}:${r.seq}`).sort()).toEqual([`${T_A}:1`, `${T_B}:1`]);
  });
});

/** Bygger en komplett versjonsrad for hånd (rå SQL): tekst, id og tellere kan overstyres for å bryte akkurat én regel. */
interface RawVersion {
  readonly expert_id: string;
  readonly canonical: string;
  readonly version_id?: string;
  readonly space?: string;
  readonly claim_count?: number;
  readonly source_count?: number;
  readonly previous?: string | null;
}

async function insertRawVersion(client: import("pg").ClientBase, tenant: string, v: RawVersion): Promise<string> {
  const versionId = v.version_id ?? `exv1_${sha256(`jarvis.expertise.pack-content/v1\n${v.canonical}`)}`;
  await client.query(
    `INSERT INTO expert_versions (tenant_id, version_id, expert_id, memory_space_id, previous_version_id, canonical_json, pack_schema_version, risk_class, freshness_window_days, claim_count, source_count, compile_report_digest, actor_ref, source)
     VALUES ($1, $2, $3, $4, $5, $6, 'expert-pack/1', 'low', 180, $7, $8, $9, 'user:person-a', 'test')`,
    [tenant, versionId, v.expert_id, v.space ?? "business", v.previous ?? null, v.canonical, v.claim_count ?? 3, v.source_count ?? 2, sha256("report")]
  );
  return versionId;
}

describe("versjonsvakten og de utsatte kontrollene ved commit", () => {
  it("en versjon for en ukjent ekspert: expert_unknown", async () => {
    const c = compiled(draftPack({ expert_id: uid("ghost"), scope: companyScope(T_A) }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: c.pack.expert.expert_id, canonical: c.canonical })), "expert_registry:expert_unknown");
  });

  it("tellerne må stemme med innholdet (content_binding_mismatch), teksten må være JSON av riktig form, og id-en må være innholdsavtrykket", async () => {
    const ref = await fresh(T_A, "vg-binding");
    const c = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), variant: "ny", previous_version_id: ref.version_id }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: c.canonical, claim_count: 4, previous: ref.version_id })), "expert_registry:content_binding_mismatch");
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: "dette er ikke json", previous: ref.version_id })), "expert_registry:pack_not_json");
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: JSON.stringify({ a: 1 }), previous: ref.version_id })), "expert_registry:pack_shape");
    const forged = await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: c.canonical, version_id: `exv1_${"f".repeat(64)}`, previous: ref.version_id }));
    expect(forged?.code).toBe("23514");
    expect(forged?.message).toContain("expert_versions_id_content_ck");
  });

  it("en ny versjon kan ikke endre ekspertens domene, jurisdiksjoner, scope eller minnerom (expert_identity_mismatch)", async () => {
    const ref = await fresh(T_A, "vg-identity");
    const domain = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), domain: "other_domain", variant: "d", previous_version_id: ref.version_id }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: domain.canonical, previous: ref.version_id })), "expert_registry:expert_identity_mismatch");
    const jur = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), jurisdictions: ["GLOBAL", "NO"], variant: "j", previous_version_id: ref.version_id }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: jur.canonical, previous: ref.version_id })), "expert_registry:expert_identity_mismatch");
    const scope = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope("annen-tenant"), variant: "s", previous_version_id: ref.version_id }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: scope.canonical, previous: ref.version_id })), "expert_registry:expert_identity_mismatch");
    const same = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), variant: "rom", previous_version_id: ref.version_id }));
    expectCode(await failureOf(T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: same.canonical, previous: ref.version_id, space: "personal" })), "expert_registry:expert_identity_mismatch");
  });

  it("en ekspert uten versjon kan ikke committes (expert_without_version)", async () => {
    await expect(
      asApp(h.db, T_A, async (c) => {
        await c.query(
          `INSERT INTO experts (tenant_id, expert_id, memory_space_id, domain, jurisdictions, scope_kind, scope_owner_ref, scope_company_ref, acquisition_mode, actor_ref, source)
           VALUES ($1, $2, 'business', 'saas_pricing', '{GLOBAL}', 'company', $3, $3, 'manual_curated', 'user:person-a', 'test')`,
          [T_A, uid("orphan"), `company:${T_A}`]
        );
      })
    ).rejects.toThrow(/expert_without_version/);
  });

  it("en versjon uten `registered`-overgang kan ikke committes (version_without_registration)", async () => {
    const ref = await fresh(T_A, "vg-noreg");
    const c = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), variant: "ny", previous_version_id: ref.version_id }));
    await expect(asApp(h.db, T_A, (cl) => insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: c.canonical, previous: ref.version_id }))).rejects.toThrow(/version_without_registration|projection_incomplete/);
  });

  it("en versjon med ufullstendige projeksjoner kan ikke committes (projection_incomplete)", async () => {
    const ref = await fresh(T_A, "vg-proj");
    const c = compiled(draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), variant: "ny", previous_version_id: ref.version_id }));
    await expect(
      asApp(h.db, T_A, async (cl) => {
        const versionId = await insertRawVersion(cl, T_A, { expert_id: ref.expert_id, canonical: c.canonical, previous: ref.version_id });
        await cl.query(
          `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, actor_ref, source, idempotency_key) VALUES ($1, $2, $3, 'business', 'registered', 'user:person-a', 'test', $4)`,
          [T_A, ref.expert_id, versionId, `reg-${versionId}`]
        );
      })
    ).rejects.toThrow(/projection_incomplete/);
  });

  it("de utsatte kontrollene gjelder også en gyldig tjenestevei: en ekte registrering committer (positiv kontroll)", async () => {
    const ref = await fresh(T_A, "vg-positive");
    expect((await h.db.adminPool.query("SELECT 1 FROM expert_claims WHERE tenant_id = $1 AND version_id = $2", [T_A, ref.version_id])).rowCount).toBe(3);
  });
});

describe("hash-kjeden: paritet mellom SQL og TypeScript, og påvisning av tukling", () => {
  async function chainOf(tenant: string, expert: string): Promise<StoredChainRow[]> {
    return inRegistryTx(h.db.appPool, tenant, ["personal", "business"], (c) => chainRows(c, tenant, expert)) as Promise<StoredChainRow[]>;
  }
  const dbVerdict = async (tenant: string, expert: string): Promise<string | null> =>
    asApp(h.db, tenant, async (c) => (await c.query<{ v: string | null }>("SELECT expert_version_transitions_verify($1, $2) AS v", [tenant, expert])).rows[0]?.v ?? null);

  it("alle valgfrie felt (godkjenning, dossier, konstitusjon, tilbakekall) er med i begge hash-implementasjonene", async () => {
    const ref = await fresh(T_A, "ch-parity");
    await publishViaGate(h.db, ref);
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified"));
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "failed"));
    const id = await asApp(h.db, T_A, (c) => insertRecall(c, ref, { reason: "poisoned_source" }));
    await asApp(h.db, T_A, (c) => insertRecalled(c, ref, id, "poisoned_source"));
    const rows = await chainOf(T_A, ref.expert_id);
    expect(rows.map((r) => r.kind)).toEqual(["registered", "published", "freshness_checked", "freshness_checked", "recalled"]);
    expect(rows[1]?.approval_nonce).not.toBeNull();
    expect(rows[1]?.constitution_digest).not.toBeNull();
    expect(firstBrokenSeq(rows)).toBeNull();
    expect(await dbVerdict(T_A, ref.expert_id)).toBeNull();
  });

  it("ASCII-bare og korrekt tidsformat: `at_text` har mikrosekunder og Z (databasen formaterer, TypeScript leser teksten)", async () => {
    const ref = await fresh(T_A, "ch-attext");
    const rows = await chainOf(T_A, ref.expert_id);
    expect(rows[0]?.at_text).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });

  it("endret felt i en mellomliggende rad (actor_ref) oppdages av BEGGE implementasjonene, og påvirker ikke andre eksperter", async () => {
    const ref = await fresh(T_A, "ch-tamper");
    const bystander = await fresh(T_A, "ch-bystander");
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified"));
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "failed"));
    expect(await tamper(h.db, "UPDATE expert_version_transitions SET actor_ref = 'user:intruder' WHERE tenant_id = $1 AND expert_id = $2 AND seq = 2", [T_A, ref.expert_id])).toBe(1);
    expect(firstBrokenSeq(await chainOf(T_A, ref.expert_id))).toBe("2");
    expect(await dbVerdict(T_A, ref.expert_id)).toBe("2");
    const verdict = await verifyRegistry(h.read, T_A);
    const mine = verdict.experts.find((e) => e.expert_id === ref.expert_id);
    expect(mine?.ok).toBe(false);
    expect(mine?.problems).toEqual(expect.arrayContaining(["chain_broken_ts:2", "chain_broken_db:2"]));
    expect(verdict.experts.find((e) => e.expert_id === bystander.expert_id)?.ok).toBe(true);
    expect(verdict.ok).toBe(false);
  });

  it("en slettet mellomrad (hull i seq) og en omskrevet versjonstekst oppdages; en kuttet hale oppdages IKKE (kjent begrensning uten eksternt sjekkpunkt)", async () => {
    const gap = await fresh(T_A, "ch-gap");
    for (let i = 0; i < 3; i += 1) await asApp(h.db, T_A, (c) => insertFreshness(c, gap, "verified"));
    await tamper(h.db, "DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND seq = 2", [T_A, gap.expert_id]);
    expect(await dbVerdict(T_A, gap.expert_id)).toBe("3");
    expect(firstBrokenSeq(await chainOf(T_A, gap.expert_id))).toBe("3");

    // en administrator bytter versjonsteksten og regner id-en på nytt (CHECK-en består), men kjeden peker fortsatt på den gamle id-en
    const text = await fresh(T_A, "ch-text");
    const swapped = compiled(draftPack({ expert_id: text.expert_id, scope: companyScope(T_A), variant: "swapped" }));
    expect(await tamper(h.db, "UPDATE expert_versions SET canonical_json = $3, version_id = $4 WHERE tenant_id = $1 AND version_id = $2", [T_A, text.version_id, swapped.canonical, swapped.version_id])).toBe(1);
    expect(await dbVerdict(T_A, text.expert_id)).toBe("1");
    const verdict = await verifyRegistry(h.read, T_A, { expert_id: text.expert_id });
    expect(verdict.ok).toBe(false);
    expect(verdict.experts[0]?.problems).toEqual(expect.arrayContaining(["chain_broken_db:1"]));

    const tail = await fresh(T_A, "ch-tail");
    await asApp(h.db, T_A, (c) => insertFreshness(c, tail, "verified"));
    await tamper(h.db, "DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND seq = 2", [T_A, tail.expert_id]);
    expect(await dbVerdict(T_A, tail.expert_id)).toBeNull();
    expect(firstBrokenSeq(await chainOf(T_A, tail.expert_id))).toBeNull();
  });

  it("verify under feil tenant-kontekst eller uten ekspertens rom feiler høylytt (aldri et vakuøst «intakt»)", async () => {
    const ref = await fresh(T_A, "ch-ctx");
    const wrongTenant = await failureOf(T_B, (c) => c.query("SELECT expert_version_transitions_verify($1, $2)", [T_A, ref.expert_id]));
    expectCode(wrongTenant, "expert_registry:tenant_context_mismatch");
    const noSpace = await asApp(h.db, T_A, (c) => c.query("SELECT expert_version_transitions_verify($1, $2)", [T_A, ref.expert_id]).then(() => null, (e: Error) => e.message), ["personal"]);
    expect(noSpace).toContain("expert_registry:expert_not_visible");
  });
});

describe("tegnkoding: UTF-8 og NFC (TypeScript og databasen regner samme id)", () => {
  it("databasen koder UTF-8", async () => {
    const r = await h.db.adminPool.query<{ enc: string }>("SELECT current_setting('server_encoding') AS enc");
    expect(r.rows[0]?.enc).toBe("UTF8");
  });

  it("en pakke med norske tegn, emoji og en dekomponert aksent registreres (CHECK-en regner id-en på nytt), og kjeden og innholdet verifiserer", async () => {
    const decomposed = `cafe${String.fromCharCode(0x301)}`;
    const variant = `${decomposed} blåbærsyltetøy ${String.fromCodePoint(0x1f642)} ${String.fromCharCode(0x65e5, 0x672c)}`;
    const ref = await fresh(T_A, "enc-parity", { variant });
    const stored = await h.db.adminPool.query<{ canonical_json: string; version_id: string }>("SELECT canonical_json, version_id FROM expert_versions WHERE tenant_id = $1 AND version_id = $2", [T_A, ref.version_id]);
    expect(stored.rows[0]?.canonical_json.includes(decomposed)).toBe(false);
    expect(stored.rows[0]?.canonical_json.includes(`caf${String.fromCharCode(0xe9)}`)).toBe(true);
    const dbId = await h.db.adminPool.query<{ id: string }>("SELECT 'exv1_' || encode(sha256(convert_to(E'jarvis.expertise.pack-content/v1\\n' || canonical_json, 'UTF8')), 'hex') AS id FROM expert_versions WHERE tenant_id = $1 AND version_id = $2", [T_A, ref.version_id]);
    expect(dbId.rows[0]?.id).toBe(ref.version_id);
    const verdict = await verifyRegistry(h.read, T_A, { expert_id: ref.expert_id });
    expect(verdict).toMatchObject({ ok: true });
  });

  it("en privat pakke ligger i minnerommet `personal` og kan ikke leses uten det rommet i konteksten", async () => {
    const expert_id = uid("private-space");
    const r = await registerOk(h, T_A, draftPack({ expert_id, scope: privateScope(P_A, T_A), variant: expert_id }));
    expect(r.plan.memory_space_id).toBe("personal");
    const visible = await asApp(h.db, T_A, async (c) => (await c.query("SELECT 1 FROM experts WHERE tenant_id = $1 AND expert_id = $2", [T_A, expert_id])).rowCount, ["personal"]);
    const hidden = await asApp(h.db, T_A, async (c) => (await c.query("SELECT 1 FROM experts WHERE tenant_id = $1 AND expert_id = $2", [T_A, expert_id])).rowCount, ["business"]);
    expect({ visible, hidden }).toEqual({ visible: 1, hidden: 0 });
  });
});

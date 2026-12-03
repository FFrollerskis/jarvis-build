import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LoginAttemptSecrets } from "@jarvis/contracts";
import { OIDC_ATTEMPT_MAX_TTL_SECONDS, OidcAttemptStore } from "@jarvis/core";
import { T_BIZ, T_LOGIN, T_OWNER, startMc1aDb, type Mc1aDb } from "./support/mc1a-db.ts";

/**
 * WP-MC1a K5: `OidcAttemptStore` mot ekte Postgres: ENKELTBRUK (varig, atomisk, også under samtidighet), BINDING til nettleseren (feil/manglende cookie avvises uten å brenne forsøket), KORT TTL (databasens klokke),
 * ingen hemmeligheter i klartekst (kun SHA-256), tak på åpne forsøk og opprydding av utløpte - og tenant-isolasjon.
 */
let db: Mc1aDb;
let store: OidcAttemptStore;
const ISSUER = "https://idp.example.test";
let counter = 0;

const secrets = (over: Partial<LoginAttemptSecrets> = {}): LoginAttemptSecrets => {
  counter += 1;
  return { state: `state-${String(counter).padStart(6, "0")}-${"s".repeat(40)}`, nonce: `nonce-${counter}-${"n".repeat(40)}`, codeVerifier: `verifier-${counter}-${"v".repeat(50)}`, redirectUri: "https://jarvis.example.test/auth/oidc/callback", createdAtMs: Date.now(), ...over };
};

beforeAll(async () => {
  db = await startMc1aDb("mc1a-attempts");
  store = new OidcAttemptStore(db.app, { tenantId: T_LOGIN, ttlSeconds: 300, maxPending: 50 });
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

describe("opprettelse og forbruk", () => {
  it("create + consume med riktig binding gir tilbake NØYAKTIG forsøkets hemmeligheter; databasen har kun hasher", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    expect(created.bindingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.ttlSeconds).toBe(300);
    const consumed = await store.consume(attempt.state, created.bindingSecret);
    expect(consumed).toEqual({ ok: true, attemptId: created.attemptId, issuer: ISSUER, attempt: { ...attempt, createdAtMs: expect.any(Number) } });
    if (consumed.ok) expect(Math.abs(consumed.attempt.createdAtMs - attempt.createdAtMs)).toBeLessThan(1000);
    const row = (await db.admin.query("SELECT * FROM oidc_login_attempts WHERE attempt_id = $1", [created.attemptId])).rows[0] as Record<string, unknown>;
    expect(row["state_hash"]).toBe(createHash("sha256").update(attempt.state).digest("hex"));
    expect(row["binding_hash"]).toBe(createHash("sha256").update(created.bindingSecret).digest("hex"));
    for (const value of Object.values(row)) {
      expect(value, "state og binding lagres aldri i klartekst").not.toBe(attempt.state);
      expect(value).not.toBe(created.bindingSecret);
    }
    expect(row["consumed_at"]).toBeInstanceOf(Date);
    expect(row["tenant_id"]).toBe(T_LOGIN);
  });

  it("A-LOW-2: ved forbruk OVERSKRIVES nonce og code_verifier i raden med en fast plassholder (forbruket returnerer likevel de ekte verdiene); et uforbrukt forsøk og et avvist forbruk beholder verdiene, og replay gir aldri plassholderen som hemmelighet", async () => {
    const row = async (id: string): Promise<{ nonce: string; code_verifier: string; consumed_at: Date | null }> =>
      (await db.admin.query("SELECT nonce, code_verifier, consumed_at FROM oidc_login_attempts WHERE attempt_id = $1", [id])).rows[0] as { nonce: string; code_verifier: string; consumed_at: Date | null };
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    // uforbrukt: verdiene ligger der (de trengs ved callback)
    expect(await row(created.attemptId)).toMatchObject({ nonce: attempt.nonce, code_verifier: attempt.codeVerifier, consumed_at: null });
    // feil binding forbruker ikke forsøket og rører ikke verdiene (offeret kan fullføre sitt eget)
    expect(await store.consume(attempt.state, "x".repeat(43))).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(await row(created.attemptId)).toMatchObject({ nonce: attempt.nonce, code_verifier: attempt.codeVerifier, consumed_at: null });
    // forbruk: de ekte verdiene returneres, raden bærer kun plassholderen (CHECK-grensene 16 og 43 holder)
    const consumed = await store.consume(attempt.state, created.bindingSecret);
    expect(consumed.ok).toBe(true);
    if (consumed.ok) {
      expect(consumed.attempt.nonce).toBe(attempt.nonce);
      expect(consumed.attempt.codeVerifier).toBe(attempt.codeVerifier);
    }
    const after = await row(created.attemptId);
    expect(after.consumed_at).toBeInstanceOf(Date);
    expect(after.nonce).toBe("x".repeat(16));
    expect(after.code_verifier).toBe("x".repeat(43));
    expect(after.nonce).not.toBe(attempt.nonce);
    expect(after.code_verifier).not.toBe(attempt.codeVerifier);
    // replay: avvist, og plassholderen kan aldri leveres som om den var en hemmelighet
    expect(await store.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "already_used" });
    expect(await row(created.attemptId)).toEqual(after);
  });

  it("A-LOW-2: INGEN forbrukt rad i tabellen bærer en ekte nonce/code_verifier (etter mange forbruk, også under samtidighet)", async () => {
    const batch = await Promise.all(Array.from({ length: 8 }, async () => {
      const attempt = secrets();
      const created = await store.create(attempt, ISSUER);
      if (!created.ok) throw new Error("create failed");
      return { attempt, bindingSecret: created.bindingSecret };
    }));
    const results = await Promise.all(batch.map((b) => store.consume(b.attempt.state, b.bindingSecret)));
    expect(results.every((r) => r.ok)).toBe(true);
    const leaked = (await db.admin.query("SELECT count(*)::int AS n FROM oidc_login_attempts WHERE consumed_at IS NOT NULL AND (nonce <> repeat('x', 16) OR code_verifier <> repeat('x', 43))")).rows[0] as { n: number };
    expect(leaked.n).toBe(0);
  });

  it("ENKELTBRUK: et andre forbruk av samme state avvises (replay), også med riktig binding", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    expect((await store.consume(attempt.state, created.bindingSecret)).ok).toBe(true);
    expect(await store.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "already_used" });
    expect(await store.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "already_used" });
  });

  it("ENKELTBRUK under samtidighet: seks parallelle forbruk gir nøyaktig ett treff", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    const results = await Promise.all(Array.from({ length: 6 }, () => store.consume(attempt.state, created.bindingSecret)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "already_used")).toBe(true);
  });

  it("ENKELTBRUK overlever en ny butikkinstans (omstart): forbruket ligger i databasen, ikke i minnet", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    expect((await store.consume(attempt.state, created.bindingSecret)).ok).toBe(true);
    const restarted = new OidcAttemptStore(db.app, { tenantId: T_LOGIN, ttlSeconds: 300, maxPending: 50 });
    expect(await restarted.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "already_used" });
  });
});

describe("binding til nettleseren (innloggings-CSRF)", () => {
  it("feil eller manglende binding avvises - og forsøket FORBLIR uforbrukt (offeret kan fullføre sitt eget)", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    for (const wrong of [undefined, "", "wrong-binding-secret-value-0000000000000", `${created.bindingSecret}x`, created.bindingSecret.slice(1), "a".repeat(300)]) {
      expect(await store.consume(attempt.state, wrong), String(wrong).slice(0, 20)).toEqual({ ok: false, reason: "binding_mismatch" });
    }
    expect((await store.consume(attempt.state, created.bindingSecret)).ok).toBe(true);
  });

  it("bindingen til et ANNET forsøk virker ikke (to samtidige innlogginger i hver sin nettleser)", async () => {
    const a = secrets();
    const b = secrets();
    const ca = await store.create(a, ISSUER);
    const cb = await store.create(b, ISSUER);
    if (!ca.ok || !cb.ok) throw new Error("create failed");
    expect(await store.consume(a.state, cb.bindingSecret)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect((await store.consume(a.state, ca.bindingSecret)).ok).toBe(true);
    expect((await store.consume(b.state, cb.bindingSecret)).ok).toBe(true);
  });

  it("ukjent og ugyldig state avvises som unknown_state (tom, kort, for lang, ikke-streng) uten databasetreff som lekker noe", async () => {
    for (const state of ["", "short", "x".repeat(257), undefined as unknown as string, 7 as unknown as string, "no-such-state-0123456789abcdef"]) {
      expect(await store.consume(state, "irrelevant-binding-secret-000000000000"), String(state).slice(0, 20)).toEqual({ ok: false, reason: "unknown_state" });
    }
  });
});

describe("TTL (databasens klokke), tak og opprydding", () => {
  it("et utløpt forsøk kan ikke forbrukes (expired) og kan ikke gjenopplives", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    await db.admin.query("UPDATE oidc_login_attempts SET created_at = now() - interval '10 minutes', expires_at = now() - interval '5 minutes' WHERE attempt_id = $1", [created.attemptId]);
    expect(await store.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "expired" });
    expect(await store.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "expired" });
  });

  it("konfigurasjon: ttl utenfor 30..900 og maxPending utenfor 1..100000 avvises ved konstruksjon", () => {
    expect(OIDC_ATTEMPT_MAX_TTL_SECONDS).toBe(900);
    for (const ttlSeconds of [0, 29, 901, 1.5, -1, Number.NaN]) expect(() => new OidcAttemptStore(db.app, { tenantId: T_LOGIN, ttlSeconds, maxPending: 10 })).toThrow("oidc_attempt_ttl_invalid");
    for (const maxPending of [0, -1, 100_001, 2.5]) expect(() => new OidcAttemptStore(db.app, { tenantId: T_LOGIN, ttlSeconds: 300, maxPending })).toThrow("oidc_attempt_max_pending_invalid");
  });

  it("taket på åpne forsøk: forbrukte og utløpte telles ikke, og det (maxPending+1)-te åpne avvises (too_many_pending)", async () => {
    const capped = new OidcAttemptStore(db.app, { tenantId: T_BIZ, ttlSeconds: 300, maxPending: 3 });
    const made = [];
    for (let i = 0; i < 3; i += 1) {
      const attempt = secrets();
      const created = await capped.create(attempt, ISSUER);
      if (!created.ok) throw new Error(`create ${i} failed`);
      made.push({ attempt, created });
    }
    expect(await capped.create(secrets(), ISSUER)).toEqual({ ok: false, reason: "too_many_pending" });
    // et forbrukt forsøk frigjør plass
    expect((await capped.consume(made[0]!.attempt.state, made[0]!.created.bindingSecret)).ok).toBe(true);
    expect((await capped.create(secrets(), ISSUER)).ok).toBe(true);
    // et utløpt forsøk frigjør også plass
    await db.admin.query("UPDATE oidc_login_attempts SET created_at = now() - interval '10 minutes', expires_at = now() - interval '5 minutes' WHERE attempt_id = $1", [made[1]!.created.attemptId]);
    expect((await capped.create(secrets(), ISSUER)).ok).toBe(true);
    expect(await capped.create(secrets(), ISSUER)).toEqual({ ok: false, reason: "too_many_pending" });
  });

  it("A-LOW-4 / B-L4: taket er HARDT under samtidighet: 60 parallelle create mot tak 5 gir NØYAKTIG 5 åpne rader (og 55 too_many_pending); telling og innsetting serialiseres per tenant", async () => {
    const capped = new OidcAttemptStore(db.app, { tenantId: T_OWNER, ttlSeconds: 300, maxPending: 5 });
    const results = await Promise.all(Array.from({ length: 60 }, () => capped.create(secrets(), ISSUER)));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.reason === "too_many_pending")).toHaveLength(55);
    const open = (await db.admin.query("SELECT count(*)::int AS n FROM oidc_login_attempts WHERE tenant_id = $1 AND consumed_at IS NULL AND expires_at > now()", [T_OWNER])).rows[0] as { n: number };
    expect(open.n).toBe(5);
    // et forbruk frigjør nøyaktig én plass, også under samtidighet (ikke to)
    const first = results.find((r) => r.ok);
    expect(first?.ok).toBe(true);
    const again = await Promise.all(Array.from({ length: 10 }, () => capped.create(secrets(), ISSUER)));
    expect(again.every((r) => !r.ok)).toBe(true);
  });

  it("opprydding: utløpte rader eldre enn en time slettes ved neste create; nyere utløpte og åpne rader består", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    await db.admin.query("UPDATE oidc_login_attempts SET created_at = now() - interval '3 hours', started_at = now() - interval '3 hours', expires_at = now() - interval '2 hours 55 minutes' WHERE attempt_id = $1", [created.attemptId]);
    const recent = secrets();
    const createdRecent = await store.create(recent, ISSUER);
    if (!createdRecent.ok) throw new Error("create failed");
    await db.admin.query("UPDATE oidc_login_attempts SET created_at = now() - interval '20 minutes', expires_at = now() - interval '15 minutes' WHERE attempt_id = $1", [createdRecent.attemptId]);
    await store.create(secrets(), ISSUER); // trigger opprydding
    const left = (await db.admin.query("SELECT attempt_id FROM oidc_login_attempts WHERE attempt_id = ANY($1)", [[created.attemptId, createdRecent.attemptId]])).rows.map((r) => r.attempt_id);
    expect(left).toEqual([createdRecent.attemptId]);
  });
});

describe("tenant-isolasjon", () => {
  it("en butikk for en annen tenant ser aldri login-tenantens forsøk (og omvendt)", async () => {
    const attempt = secrets();
    const created = await store.create(attempt, ISSUER);
    if (!created.ok) throw new Error("create failed");
    const other = new OidcAttemptStore(db.app, { tenantId: T_BIZ, ttlSeconds: 300, maxPending: 50 });
    expect(await other.consume(attempt.state, created.bindingSecret)).toEqual({ ok: false, reason: "unknown_state" });
    expect((await store.consume(attempt.state, created.bindingSecret)).ok).toBe(true);
  });
});

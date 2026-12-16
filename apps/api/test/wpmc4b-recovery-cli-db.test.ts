import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recoveryContactSecretKey } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { runRecoveryCli, type RecoveryCliContext } from "../src/recovery-cli.ts";

/**
 * WP-MC4b K5/K7: lese-kommandoene til eier-CLI-en (`status`, `succession-status`) kjører RÅ SQL mot admin-poolen, og stub-testene i `wpmc4b-recovery-cli` kan ikke se en skrivefeil der (en kolonne som ikke finnes). Denne testen kjører dem mot EKTE Postgres med ekte
 * migrasjoner og seedede rader: riktig utvalg per tenant, filter på recovery-id, ingen tokens eller kilder i utskriften, og at lesekommandoene aldri skriver (ingen DRY-RUN-grein og ingen skriving).
 */
const T_A = "tenant-mc4b-cli-a";
const T_B = "tenant-mc4b-cli-b";
const T_C = "tenant-mc4b-cli-c";
const REC_A = "rec-11111111-1111-4111-8111-111111111111";
const REC_B = "rec-22222222-2222-4222-8222-222222222222";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  for (const tenant of [T_A, T_B, T_C]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  const insert = "INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, $2, $3, $4, 'operator_cli', 86400, now() + interval '8 days', 'corr-12345678')";
  await admin.query(insert, [T_A, REC_A, "person-cli-a", "lost_device"]);
  await admin.query(insert, [T_B, REC_B, "person-cli-b", "account_recovery"]);
  await admin.query("INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'person:eier-1')", [T_A]);
  await admin.query("INSERT INTO succession_custodians (tenant_id, person_id, added_by) VALUES ($1, 'person-cust-1', 'person:eier-1'), ($1, 'person-cust-2', 'person:eier-1')", [T_A]);
}, 300_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

function run(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    adminPool: admin,
    recovery: {},
    admin: {},
    succession: {},
    contacts: {},
    io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    readStdin: () => Promise.resolve(""),
    readFile: () => "",
    actor_ref: "person:eier-1"
  } as unknown as RecoveryCliContext;
  return runRecoveryCli(argv, ctx).then((code) => ({ code, out, err }));
}
const countRows = async (): Promise<number> => Number((await admin.query("SELECT (SELECT count(*) FROM recovery_requests) + (SELECT count(*) FROM audit_events) + (SELECT count(*) FROM succession_capabilities) AS n")).rows[0].n);

describe("status (rå SQL mot ekte skjema)", () => {
  it("viser kun den valgte tenantens forløp med tilstand, kind, kanal og nedkjøling; aldri token, kontakt eller kilde", async () => {
    const before = await countRows();
    const result = await run(["status", "--tenant", T_A]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out[0]).toMatch(/^1 recovery-forløp/);
    const text = result.out.join("\n");
    expect(text).toContain(REC_A);
    expect(text).toContain("lost_device");
    expect(text).toContain("requested");
    expect(text).toContain("via=operator_cli");
    expect(text).toContain("person=person-cli-a");
    expect(text).not.toContain(REC_B);
    expect(text).not.toContain("person-cli-b");
    expect(text).not.toMatch(/rct_|cancel_token|source_ref|secret_/);
    expect(await countRows()).toBe(before);
  });

  it("uten --tenant vises begge, og --recovery filtrerer til ett forløp; en ukjent recovery gir 0 rader", async () => {
    const all = await run(["status"]);
    expect(all.code).toBe(0);
    expect(all.out[0]).toMatch(/^2 recovery-forløp/);
    const one = await run(["status", "--tenant", T_B, "--recovery", REC_B]);
    expect(one.out[0]).toMatch(/^1 recovery-forløp/);
    expect(one.out.join("\n")).toContain("account_recovery");
    const none = await run(["status", "--tenant", T_A, "--recovery", REC_B]);
    expect(none.out[0]).toMatch(/^0 recovery-forløp/);
  });

  it("en tenant uten forløp og en ugyldig tenant-id: 0 rader respektive bruksfeil (exit 2), ingen SQL-feil", async () => {
    const empty = await run(["status", "--tenant", "tenant-finnes-ikke"]);
    expect(empty.code).toBe(0);
    expect(empty.out[0]).toMatch(/^0 recovery-forløp/);
    const bad = await run(["status", "--tenant", "T UGYLDIG"]);
    expect(bad.code).toBe(2);
  });
});

describe("succession-status (rå SQL mot ekte skjema)", () => {
  it("viser aktivering og custodians for den aktiverte tenanten, og «ikke aktivert» for en annen; capabilities-spørringen kjører uten feil", async () => {
    const a = await run(["succession-status", "--tenant", T_A]);
    expect(a.code).toBe(0);
    const textA = a.out.join("\n");
    expect(textA).toMatch(/Succession: aktivert .* av person:eier-1/);
    expect(textA).toContain("Custodians (2): person-cust-1=active, person-cust-2=active");
    expect(textA).toContain("Capabilities (0;");
    const b = await run(["succession-status", "--tenant", T_B]);
    const textB = b.out.join("\n");
    expect(textB).toContain("Succession: ikke aktivert");
    expect(textB).toContain("Custodians (0): -");
  });

  it("viser en gitt capability med utløp og status (aktiv, tilbakekalt, utløpt), lest direkte fra tabellen", async () => {
    // Capabilities kan kun settes inn av vaktene mot en godkjent succession; her utelates triggeren (kun admin) for å bevise lesingen, og gjenopprettes umiddelbart.
    await admin.query("ALTER TABLE succession_capabilities DISABLE TRIGGER USER");
    try {
      await admin.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation, succession_trigger, proof_kind, proof_ref) VALUES ($1, 'rec-33333333-3333-4333-8333-333333333333', 'person-owner', 'succession', 'operator_cli', 86400, now() + interval '20 days', 'corr-12345678', 'continuity_drill', 'custodian_attestation', 'ref-1')", [T_A]);
      await admin.query(
        `INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at, revoked_at)
         VALUES ($1, 'rec-33333333-3333-4333-8333-333333333333', 'person-cust-1', 'audit_read', now() + interval '5 days', NULL),
                ($1, 'rec-33333333-3333-4333-8333-333333333333', 'person-cust-1', 'backup_verify', now() + interval '5 days', now()),
                ($1, 'rec-33333333-3333-4333-8333-333333333333', 'person-cust-2', 'tenant_data_export', now() + interval '1 second', NULL)`,
        [T_A]
      );
    } finally {
      await admin.query("ALTER TABLE succession_capabilities ENABLE TRIGGER USER");
    }
    const result = await run(["succession-status", "--tenant", T_A]);
    const text = result.out.join("\n");
    expect(text).toContain("Capabilities (3;");
    expect(text).toMatch(/person-cust-1 audit_read utløper=\S+ aktiv/);
    expect(text).toMatch(/person-cust-1 backup_verify utløper=\S+ TILBAKEKALT/);
    expect(text).toMatch(/person-cust-2 tenant_data_export utløper=\S+ (aktiv|utløpt)/);
  });
});

describe("contact-add: valg av plass (fiks-runde 2, B-L2 og CLI03; rå SQL mot ekte skjema)", () => {
  const CONTACT_PATH = "/recovery/contacts";
  let seq = 0;
  /** En kontakt under plass `slot` for personen i en gitt tilstand (innsatt som admin; databasevaktene gjelder). `removedHoursAgo` og `removedSecondsAgo` flytter fjerningstidspunktet bakover (vakten er av kun mens det gjøres; sekunder gir presise grenser rundt de 24 timene). */
  async function seed(person: string, slot: number, state: "pending_test" | "active" | "pending_change" | "removed", opts: { activate?: boolean; supersedes?: string; removedHoursAgo?: number; removedSecondsAgo?: number } = {}): Promise<string> {
    seq += 1;
    const id = `rcn-${String(seq).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const key = recoveryContactSecretKey(T_C, person, slot);
    if (state === "pending_change") {
      await admin.query(
        "INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, state, supersedes_contact_id, change_token_hash, activate_after, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'pending_change', $6, $7, now() + interval '24 hours', 'system:test')",
        [T_C, id, person, CONTACT_PATH, key, opts.supersedes, "a".repeat(64)]
      );
      return id;
    }
    await admin.query("INSERT INTO recovery_contacts (tenant_id, contact_id, person_id, channel_kind, secret_path, secret_key, created_by) VALUES ($1, $2, $3, 'telegram', $4, $5, 'system:test')", [T_C, id, person, CONTACT_PATH, key]);
    if (state === "active" || opts.activate === true) await admin.query("UPDATE recovery_contacts SET state = 'active', test_confirmed_at = now() WHERE tenant_id = $1 AND contact_id = $2", [T_C, id]);
    if (state === "removed") {
      await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND contact_id = $2", [T_C, id]);
      const removedSecondsAgo = opts.removedSecondsAgo ?? (opts.removedHoursAgo === undefined ? undefined : opts.removedHoursAgo * 3600);
      if (removedSecondsAgo !== undefined) {
        const client = await admin.connect();
        try {
          await client.query("BEGIN");
          await client.query("ALTER TABLE recovery_contacts DISABLE TRIGGER recovery_contacts_guard");
          await client.query("UPDATE recovery_contacts SET removed_at = clock_timestamp() - make_interval(secs => $3::int) WHERE tenant_id = $1 AND contact_id = $2", [T_C, id, removedSecondsAgo]);
          await client.query("ALTER TABLE recovery_contacts ENABLE TRIGGER recovery_contacts_guard");
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      }
    }
    return id;
  }
  /** Plassen (0 til 9) `contact-add` (dry-run) velger for personen, eller `null` når kommandoen avviser. */
  async function chosenSlot(person: string): Promise<number | null> {
    const result = await run(["contact-add", "--tenant", T_C, "--person", person, "--kind", "telegram"]);
    const printed = /Kontaktnavn: (RECOVERY_CONTACT_[0-9A-F]{16})/.exec(result.out.join("\n"))?.[1];
    if (printed === undefined) return null;
    for (let slot = 0; slot < 10; slot += 1) if (recoveryContactSecretKey(T_C, person, slot) === printed) return slot;
    return null;
  }

  it("første ledige plass: ingen kontakter gir plass 0; en ventende (`pending_test`) og en aktiv kontakt opptar sin plass", async () => {
    expect(await chosenSlot("person-slot-none")).toBe(0);
    await seed("person-slot-test", 0, "pending_test");
    expect(await chosenSlot("person-slot-test")).toBe(1);
    await seed("person-slot-active", 0, "active");
    expect(await chosenSlot("person-slot-active")).toBe(1);
  });

  it("(CLI03) en kontakt under BYTTE (`pending_change`) opptar sin plass: aktiv på plass 0 og et ventende bytte på plass 1 gir plass 2", async () => {
    const active = await seed("person-slot-change", 0, "active");
    await seed("person-slot-change", 1, "pending_change", { supersedes: active });
    expect(await chosenSlot("person-slot-change")).toBe(2);
  });

  it("(B-L2) en kontakt som var aktiv og er FJERNET siste 24 timer opptar plassen sin (en ny registrering er da et bytte, og tjenesten avviser samme plass); etter 24 timer er plassen fri, og en fjernet kontakt som aldri var aktiv opptar ingenting", async () => {
    await seed("person-slot-removed", 0, "removed", { activate: true });
    expect(await chosenSlot("person-slot-removed")).toBe(1);
    await seed("person-slot-old", 0, "removed", { activate: true, removedHoursAgo: 25 });
    expect(await chosenSlot("person-slot-old")).toBe(0);
    await seed("person-slot-never", 0, "removed");
    expect(await chosenSlot("person-slot-never")).toBe(0);
  });

  it("(fiks-runde 3, N30) grensen er NØYAKTIG 24 timer: en aktiv kontakt fjernet for 23 timer og 59 minutter siden opptar fortsatt plassen sin, og én fjernet for 24 timer og 1 minutt siden gjør det ikke (de eksisterende testene prøver bare 0 og 25 timer)", async () => {
    await seed("person-slot-edge-in", 0, "removed", { activate: true, removedSecondsAgo: 24 * 3600 - 60 });
    expect(await chosenSlot("person-slot-edge-in")).toBe(1);
    await seed("person-slot-edge-out", 0, "removed", { activate: true, removedSecondsAgo: 24 * 3600 + 60 });
    expect(await chosenSlot("person-slot-edge-out")).toBe(0);
  });

  it("(fiks-runde 3, N30) grensen gjelder per plass for samme person: plass 0 fjernet for 23 timer og 59 minutter siden er opptatt, plass 1 fjernet for 24 timer og 1 minutt siden er fri (den gamle fjerningen settes inn først fordi databasevakten avviser en ny kontakt mens en nylig fjernet finnes)", async () => {
    await seed("person-slot-mix", 1, "removed", { activate: true, removedSecondsAgo: 24 * 3600 + 60 });
    await seed("person-slot-mix", 0, "removed", { activate: true, removedSecondsAgo: 24 * 3600 - 60 });
    expect(await chosenSlot("person-slot-mix")).toBe(1);
  });

  it("dry-run skriver ingenting: ingen kontaktrad opprettes av å velge en plass", async () => {
    const before = Number((await admin.query("SELECT count(*) AS n FROM recovery_contacts WHERE tenant_id = $1", [T_C])).rows[0].n);
    expect(await chosenSlot("person-slot-dry")).toBe(0);
    expect(Number((await admin.query("SELECT count(*) AS n FROM recovery_contacts WHERE tenant_id = $1", [T_C])).rows[0].n)).toBe(before);
  });
});

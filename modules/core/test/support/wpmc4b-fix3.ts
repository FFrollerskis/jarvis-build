import type { Mc3Db } from "./wpmc3-fix1-db.ts";

/**
 * WP-MC4b fiksrunde 3: små testhjelpere for lås-, klokke- og rolletestene (kun testhjelper). Ingen fast søvn avgjør om en test er riktig: testene ser på DATABASEN (hvem som står i kø på en lås, databasens klokke) og venter på det de observerer, med en frist så en test aldri henger.
 */

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poller `check` til den er sann. Kaster ved fristen (en test skal feile høyt, aldri henge). */
export async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 15_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`tidsfrist: ${what}`);
    await sleep(stepMs);
  }
}

/** Holder radlåsen (`FOR UPDATE`) på en recovery i en åpen admin-transaksjon: en fullføring eller godkjenning av raden MÅ vente til `release()` (COMMIT). Slipp alltid låsen (`finally`). */
export async function holdRecoveryRowLock(db: Mc3Db, tenant: string, recoveryId: string): Promise<{ release: () => Promise<void> }> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT 1 FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2 FOR UPDATE", [tenant, recoveryId]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    throw err;
  }
  let released = false;
  return {
    release: async (): Promise<void> => {
      if (released) return;
      released = true;
      try {
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    }
  };
}

/** Venter til minst `n` forbindelser i databasen står i kø på en LÅS (observert i `pg_stat_activity`, ikke gjettet med en fast søvn). */
export async function waitForLockWaiters(db: Mc3Db, n = 1): Promise<void> {
  await waitFor(`${n} forbindelse(r) i kø på en lås`, async () => {
    const out = await db.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()");
    return (out.rows[0].n as number) >= n;
  });
}

/**
 * Setter en recoverys levetid (`expires_at`) til `ms` millisekunder frem i tid på DATABASENS klokke (som admin, med databasevakten midlertidig av; vakten settes alltid på igjen). `requested_at` ligger før (CHECK: `expires_at > requested_at`), så raden er gyldig.
 * Brukes til å la levetiden gå ut MIDT i en transaksjon (IdP-kallet, en lang transaksjon) uten å vente på en reell levetid.
 */
export async function setExpiryAhead(db: Mc3Db, tenant: string, recoveryId: string, ms: number): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await client.query("UPDATE recovery_requests SET expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000.0) WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId, ms]);
    await client.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Har databasens (veggklokke-)tid passert recoveryens levetid? En ren lesing: blokkerer aldri på en radlås. */
export async function clockPastExpiry(db: Mc3Db, tenant: string, recoveryId: string): Promise<boolean> {
  return (await db.admin.query("SELECT clock_timestamp() >= expires_at AS past FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId])).rows[0].past === true;
}

/** Medlemskapsvinduer en testperson kan få (`open` = ingen grenser). */
export const MEMBER_WINDOWS = {
  open: ["NULL", "NULL"],
  expired: ["now() - interval '10 days'", "now() - interval '1 day'"],
  not_started: ["now() + interval '1 day'", "now() + interval '30 days'"]
} as const;

export interface MemberOptions {
  role?: string;
  /** Typede org-roller (`org_roles`). */
  roles?: readonly string[];
  status?: "active" | "suspended";
  window?: keyof typeof MEMBER_WINDOWS;
}

let personSeq = 0;
/** Oppretter en person og et medlemskap (som admin) i en tenant, uten enhet og uten nøkkel: kun raden rolle-SQL-en leser. Returnerer person-id-en. */
export async function addMember(db: Mc3Db, tenant: string, opts: MemberOptions = {}, person?: string): Promise<string> {
  personSeq += 1;
  const id = person ?? `p-mc4bfx3-m${personSeq}-${Math.random().toString(36).slice(2, 8)}`;
  if (person === undefined) await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [id]);
  const [from, to] = MEMBER_WINDOWS[opts.window ?? "open"];
  const status = opts.status ?? "active";
  await db.admin.query(
    `INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason, org_roles, valid_from, valid_to)
     VALUES ($1, $2, $3, $4, $5, $6::text[], ${from}, ${to})`,
    [id, tenant, opts.role ?? "member", status, status === "active" ? null : "zz", [...(opts.roles ?? [])]]
  );
  return id;
}

/** Legger en person inn som custodian (rad i `succession_custodians`, som admin). `removed` gir en fjernet rad (databasen krever `removed_at`). */
export async function addCustodianRow(db: Mc3Db, tenant: string, person: string, status: "active" | "removed" = "active"): Promise<void> {
  await db.admin.query(
    "INSERT INTO succession_custodians (tenant_id, person_id, status, added_by, removed_at) VALUES ($1, $2, $3, 'person:test', CASE WHEN $3 = 'removed' THEN now() ELSE NULL END)",
    [tenant, person, status]
  );
}

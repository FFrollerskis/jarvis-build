import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { publishFinanceBudgetVersion } from "@jarvis/finance";
import { FinanceBudgetUsageError, parseFinanceBudgetArgs, payoutCapWarnings, runFinanceBudgetCli } from "../src/finance-budget-cli.ts";

/**
 * WP-MC10 del a: eier-CLI-en for org-budsjetter (`show`, `publish`, `retire`) mot EKTE Postgres med en ADMIN-pool (som `migrate`-tjenesten på NAS): bruksfeil før databasen, dry-run som ikke skriver, typet bekreftelse, streng validering,
 * versjonskjede, revisjon og konflikt ved samtidig publisering. Syntetiske verdier.
 */
const OWNER = "person-mc10cli-owner";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc10-cli-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [OWNER]);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

let n = 0;
async function tenant(): Promise<string> {
  n += 1;
  const id = `t-cli10-${n}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [id]);
  return id;
}

interface Run { code: number; out: string; err: string }
async function cli(argv: string[]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFinanceBudgetCli(argv, { owner: { owner_person_id: OWNER }, pool: admin, io: { out: (line) => out.push(line), err: (line) => err.push(line) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const rows = async (id: string): Promise<Array<Record<string, unknown>>> =>
  (await admin.query("SELECT budget_id, version, provider, category, period, currency, hard_limit_minor::text AS hard, soft_limit_minor::text AS soft, status, created_by, business_unit_id FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id, version", [id])).rows as Array<Record<string, unknown>>;
const audits = async (id: string): Promise<Array<{ type: string; person_id: string; action: string; payload: Record<string, unknown> }>> =>
  (await admin.query("SELECT type, person_id, action, payload FROM audit_events WHERE tenant_id = $1 AND type LIKE 'finance_org.%' ORDER BY audit_id", [id])).rows as Array<{ type: string; person_id: string; action: string; payload: Record<string, unknown> }>;
const publish = (id: string, extra: string[] = []): string[] => ["publish", "--tenant", id, "--budget", "drift", "--period", "month", "--currency", "NOK", "--hard", "100000", ...extra];

describe("A: bruksfeil før databasen (exit 2)", () => {
  const bad: Array<[string[], RegExp]> = [
    [[], /kommando mangler/], [["slett"], /ukjent kommando/], [["constructor"], /ukjent kommando/], [["show"], /--tenant er påkrevd/], [["show", "--tenant"], /mangler verdi/], [["show", "tenant"], /uventet argument/],
    [["show", "--tenant", "t-x", "--tenant", "t-y"], /flere ganger/], [["show", "--tenant", "t-x", "--budget", "b"], /ukjent flagg/], [["show", "--tenant", "A B"], /--tenant må være/],
    [["publish", "--tenant", "t-xx"], /--budget er påkrevd/], [publish("t-xx", ["--business-unit", "salg"]), /BU-attributt/], [publish("t-xx", ["--x", "1"]), /ukjent flagg/], [publish("t-xx", ["--hard", "5"]), /flere ganger/],
    [["publish", "--tenant", "t-xx", "--budget", "Stor", "--period", "month", "--currency", "NOK", "--hard", "1"], /--budget må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "day", "--currency", "NOK", "--hard", "1"], /--period må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "month", "--currency", "nok", "--hard", "1"], /--currency må være/],
    [publish("t-xx", ["--provider", "annet"]), /--provider må være fiken, neonomics/], [publish("t-xx", ["--provider", "stripe"]), /innkreving fra kunde/], [publish("t-xx", ["--provider", "vipps"]), /innkreving fra kunde/], [publish("t-xx", ["--category", "60:1"]), /--category må være/], [publish("t-xx", ["--category", "6000:1"]), /--category må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "month", "--currency", "NOK", "--hard", "-1"], /--hard må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "month", "--currency", "NOK", "--hard", "1.5"], /--hard må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "month", "--currency", "NOK", "--hard", "007"], /--hard må være/],
    [["publish", "--tenant", "t-xx", "--budget", "b", "--period", "month", "--currency", "NOK", "--hard", "1000000000000001"], /--hard må være/],
    [publish("t-xx", ["--soft", "100001"]), /--soft kan ikke/], [["retire", "--tenant", "t-xx"], /--budget er påkrevd/], [["retire", "--tenant", "t-xx", "--budget", "b", "--hard", "1"], /ukjent flagg/]
  ];
  for (const [argv, pattern] of bad) {
    it(`${JSON.stringify(argv)} avvises`, async () => {
      expect(() => parseFinanceBudgetArgs(argv)).toThrow(FinanceBudgetUsageError);
      const r = await cli(argv);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(pattern);
    });
  }
  it("et argument med styretegn vises escapet (aldri rå til terminalen)", async () => {
    const r = await cli(["slett\u001b[2J\u202e"]);
    expect(r.code).toBe(2);
    expect(r.err.includes("\u001b") || r.err.includes("\u202e")).toBe(false);
    expect(r.err).toContain("\\u{1b}");
  });
  it("ingen av dem har skrevet noe", async () => {
    expect((await admin.query("SELECT count(*)::int AS c FROM finance_budgets")).rows[0]).toEqual({ c: 0 });
  });
});

describe("B: publish, retire og show", () => {
  it("en ukjent tenant: exit 3, ingenting skrevet", async () => {
    const r = await cli([...publish("t-finnes-ikke"), "--confirm", "t-finnes-ikke"]);
    expect(r).toMatchObject({ code: 3 });
    expect(r.err).toContain("finnes ikke");
  });

  it("uten --confirm er publish en dry-run; feil --confirm gir exit 2", async () => {
    const id = await tenant();
    const dry = await cli(publish(id));
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect(dry.out).toContain("modus");
    const wrong = await cli(publish(id, ["--confirm", "t-annen"]));
    expect(wrong.code).toBe(2);
    expect(await rows(id)).toEqual([]);
    expect(await audits(id)).toEqual([]);
  });

  it("med --confirm: versjon 1, eier-aktør i created_by og revisjonen; neste publisering er versjon 2", async () => {
    const id = await tenant();
    const first = await cli(publish(id, ["--soft", "80000", "--provider", "neonomics", "--confirm", id]));
    expect(first).toMatchObject({ code: 0 });
    expect(first.out).toContain("versjon 1");
    expect((await cli(publish(id, ["--confirm", id]))).code).toBe(0);
    expect(await rows(id)).toEqual([
      expect.objectContaining({ budget_id: "drift", version: 1, provider: "neonomics", category: null, period: "month", currency: "NOK", hard: "100000", soft: "80000", status: "active", created_by: `person:${OWNER}`, business_unit_id: null }),
      expect.objectContaining({ version: 2, provider: null, soft: null, status: "active" })
    ]);
    const log = await audits(id);
    expect(log.map((a) => [a.type, a.person_id, a.action])).toEqual([["finance_org.budget_published", OWNER, "publish_budget"], ["finance_org.budget_published", OWNER, "publish_budget"]]);
    expect(log[0]!.payload).toMatchObject({ budget_id: "drift", version: 1, period: "month", currency: "NOK", provider: "neonomics", status: "active" });
    expect(JSON.stringify(log)).not.toContain("100000");
  });

  it("retire: dry-run, så en ny versjon med status retired; deretter avvist, også for et ukjent budsjett", async () => {
    const id = await tenant();
    await cli(publish(id, ["--category", "6300", "--provider", "fiken", "--confirm", id]));
    const dry = await cli(["retire", "--tenant", id, "--budget", "drift"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("DRY-RUN");
    expect((await rows(id)).length).toBe(1);
    expect((await cli(["retire", "--tenant", id, "--budget", "drift", "--confirm", id])).code).toBe(0);
    expect(await rows(id)).toEqual([expect.anything(), expect.objectContaining({ version: 2, status: "retired", provider: "fiken", category: "6300", hard: "100000" })]);
    expect((await audits(id)).map((a) => a.type)).toEqual(["finance_org.budget_published", "finance_org.budget_retired"]);
    expect((await cli(["retire", "--tenant", id, "--budget", "drift"])).err).toContain("allerede pensjonert");
    const unknown = await cli(["retire", "--tenant", id, "--budget", "annet", "--confirm", id]);
    expect(unknown.code).toBe(3);
    const shown = await cli(["show", "--tenant", id]);
    expect(shown.out).toContain("drift v2 [pensjonert]");
    expect(shown.out).not.toContain("drift v1");
  });

  it("show uten budsjett og med flere: siste versjon av hvert", async () => {
    const id = await tenant();
    expect((await cli(["show", "--tenant", id])).out).toContain("ingen budsjett");
    await cli(publish(id, ["--confirm", id]));
    await cli(["publish", "--tenant", id, "--budget", "annet", "--period", "year", "--currency", "NOK", "--hard", "5", "--confirm", id]);
    await cli(publish(id, ["--hard", "7", "--confirm", id].slice(2)));
    const shown = await cli(["show", "--tenant", id]);
    expect(shown.code).toBe(0);
    expect(shown.out.indexOf("annet v1")).toBeGreaterThan(-1);
    expect(shown.out.indexOf("annet v1")).toBeLessThan(shown.out.indexOf("drift v"));
  });

  it("advarsler: overlappende annen valuta, hardt tak 0, uten leverandør og kategori uten fiken", async () => {
    const id = await tenant();
    await cli(["publish", "--tenant", id, "--budget", "eur", "--period", "month", "--currency", "EUR", "--hard", "5", "--provider", "neonomics", "--confirm", id]);
    const overlap = await cli(publish(id));
    expect(overlap.out).toContain("ADVARSEL: budsjettet eur har valutaen EUR");
    expect(overlap.out).toContain("uten --provider telles alle utbetalingsleverandører (fiken, neonomics)");
    const disjoint = await cli(publish(id, ["--provider", "fiken"]));
    expect(disjoint.out).not.toContain("budsjettet eur");
    const zero = await cli(["publish", "--tenant", id, "--budget", "stopp", "--period", "month", "--currency", "EUR", "--hard", "0"]);
    expect(zero.out).toContain("ADVARSEL: hardt tak 0");
    expect((await cli(publish(id, ["--category", "6300"]))).out).toContain("budget_category_unreadable");
    expect((await cli(publish(id, ["--category", "6300", "--provider", "fiken"]))).out).not.toContain("budget_category_unreadable");
    expect((await rows(id)).length).toBe(1);
  });

  it("utbetalingsgrense (--kind payout-cap): bruksfeil før databasen", async () => {
    const cap = (extra: string[] = [], period = "day") => ["publish", "--tenant", "t-xx", "--budget", "utbetaling-dag", "--kind", "payout-cap", "--period", period, "--currency", "NOK", "--hard", "1", ...extra];
    const bad: Array<[string[], RegExp]> = [
      [["publish", "--tenant", "t-xx", "--budget", "b", "--kind", "payout_cap", "--period", "day", "--currency", "NOK", "--hard", "1"], /--kind må være budget eller payout-cap/],
      [["publish", "--tenant", "t-xx", "--budget", "b", "--kind", "constructor", "--period", "day", "--currency", "NOK", "--hard", "1"], /--kind må være/],
      [cap([], "quarter"), /--period må være day, month$/m], [cap([], "year"), /--period må være day, month$/m],
      [cap(["--provider", "fiken"]), /--provider støttes ikke/], [cap(["--category", "6300"]), /--category støttes ikke/], [cap(["--soft", "1"]), /--soft støttes ikke/]
    ];
    for (const [argv, pattern] of bad) {
      const r = await cli(argv);
      expect([argv, r.code]).toEqual([argv, 2]);
      expect(r.err).toMatch(pattern);
    }
    expect(() => parseFinanceBudgetArgs(cap())).not.toThrow();
  });

  it("utbetalingsgrense: dry-run skriver ikke; publisering, show, pensjonering og advarsler; et budsjett-id bytter aldri type", async () => {
    const id = await tenant();
    const capArgs = (budget: string, period: string, hard: string, extra: string[] = []) => ["publish", "--tenant", id, "--budget", budget, "--kind", "payout-cap", "--period", period, "--currency", "NOK", "--hard", hard, ...extra];
    const monthOnly = await cli(capArgs("utbetaling-maned", "month", "5000"));
    expect(monthOnly.code).toBe(0);
    expect(monthOnly.out).toContain("utbetalingsgrense utbetaling-maned");
    expect(monthOnly.out).toContain("uten en dagsgrense");
    expect(monthOnly.out).toContain("håndheves ALLTID");
    expect(monthOnly.out).toContain("DRY-RUN");
    expect(await rows(id)).toEqual([]);

    expect((await cli(capArgs("utbetaling-maned", "month", "5000", ["--confirm", id]))).code).toBe(0);
    expect((await cli(["show", "--tenant", id])).out).toContain("ingen aktiv dagsgrense");
    expect((await cli(capArgs("utbetaling-dag", "day", "0"))).out).toContain("hardt tak 0 stopper ALLE utbetalinger i NOK");
    expect((await cli(capArgs("utbetaling-dag", "day", "1000", ["--confirm", id]))).code).toBe(0);
    const shown = (await cli(["show", "--tenant", id])).out;
    expect(shown).toContain("utbetaling-dag v1 [aktiv] UTBETALINGSGRENSE periode=day valuta=NOK hardt=1000");
    expect(shown).not.toContain("ingen aktiv dagsgrense");
    expect((await cli(capArgs("utbetaling-dag-2", "day", "2000"))).out).toContain("den strengeste gjelder");
    // Ny valuta på samme budsjett-id fjerner NOK-dagsgrensen: varsles (dry-run skriver ingenting). Uendret valuta, eller en annen NOK-dagsgrense, varsler ikke.
    const toEur = ["publish", "--tenant", id, "--kind", "payout-cap", "--budget", "utbetaling-dag", "--period", "day", "--currency", "EUR", "--hard", "1000"];
    expect((await cli(toEur)).out).toContain("utbetaling-dag var eneste dagsgrense i NOK; etter endringen nektes ALLE utbetalinger i NOK");
    expect((await cli(capArgs("utbetaling-dag", "day", "1000"))).out).not.toContain("var eneste dagsgrense");
    const nok = (budget_id: string) => ({ budget_id, kind: "payout_cap", status: "active", period: "day", currency: "NOK" });
    const two = [nok("a"), nok("b")] as unknown as Parameters<typeof payoutCapWarnings>[1];
    expect(payoutCapWarnings({ budget_id: "a", period: "day", currency: "EUR", hard_limit_minor: 1n, status: "active" }, two).join(" ")).not.toContain("var eneste dagsgrense");

    const rowsAfter = await admin.query("SELECT budget_id, kind, period, version, provider, category, soft_limit_minor, status FROM finance_budgets WHERE tenant_id = $1 ORDER BY budget_id", [id]);
    expect(rowsAfter.rows).toEqual([
      { budget_id: "utbetaling-dag", kind: "payout_cap", period: "day", version: 1, provider: null, category: null, soft_limit_minor: null, status: "active" },
      { budget_id: "utbetaling-maned", kind: "payout_cap", period: "month", version: 1, provider: null, category: null, soft_limit_minor: null, status: "active" }
    ]);
    expect((await audits(id)).map((a) => [a.type, a.payload["kind"], a.payload["period"]])).toEqual([["finance_org.budget_published", "payout_cap", "month"], ["finance_org.budget_published", "payout_cap", "day"]]);

    // Samme budsjett-id kan ikke bli et org-budsjett (det ville stille fjernet grensen), og omvendt.
    const swap = await cli(["publish", "--tenant", id, "--budget", "utbetaling-dag", "--period", "month", "--currency", "NOK", "--hard", "1", "--confirm", id]);
    expect(swap).toMatchObject({ code: 3 });
    expect(swap.err).toContain("av en annen type (payout-cap)");
    expect((await cli(publish(id, ["--confirm", id]))).code).toBe(0);
    expect((await cli(capArgs("drift", "month", "1", ["--confirm", id]))).err).toContain("av en annen type (budget)");
    // Også publiseringsfunksjonen selv avviser typebytte (ikke bare CLI-en): ellers kunne en senere publisering stille fjerne en grense.
    expect(await publishFinanceBudgetVersion(admin, {
      tenant_id: id, budget_id: "utbetaling-dag", provider: null, category: null, period: "month", currency: "NOK", hard_limit_minor: 1n, soft_limit_minor: null, status: "active", actor_person_id: OWNER
    })).toEqual({ ok: false, code: "kind_conflict" });

    const retireDry = await cli(["retire", "--tenant", id, "--budget", "utbetaling-dag"]);
    expect(retireDry.out).toContain("uten dagsgrense nektes ALLE utbetalinger i NOK");
    expect((await cli(["retire", "--tenant", id, "--budget", "utbetaling-dag", "--confirm", id])).code).toBe(0);
    const last = await admin.query("SELECT kind, period, status, version FROM finance_budgets WHERE tenant_id = $1 AND budget_id = 'utbetaling-dag' ORDER BY version DESC LIMIT 1", [id]);
    expect(last.rows[0]).toEqual({ kind: "payout_cap", period: "day", status: "retired", version: 2 });
    expect((await cli(["show", "--tenant", id])).out).toContain("ingen aktiv dagsgrense");
  });

  it("WP-SYSFIX1: show varsler pr valuta når en av valutaene mangler aktiv dagsgrense (også en pensjonert dagsgrense og et vanlig budsjett)", async () => {
    const id = await tenant();
    const cap = (budget: string, period: string, currency: string) => cli(["publish", "--tenant", id, "--budget", budget, "--kind", "payout-cap", "--period", period, "--currency", currency, "--hard", "1000", "--confirm", id]);
    const notes = async () => (await cli(["show", "--tenant", id])).out.split("\n").filter((line) => line.includes("ingen aktiv dagsgrense"));
    await cap("nok-dag", "day", "NOK");
    expect(await notes()).toEqual([]);
    await cap("eur-maned", "month", "EUR");
    await cap("sek-dag", "day", "SEK");
    expect((await cli(["retire", "--tenant", id, "--budget", "sek-dag", "--confirm", id])).code).toBe(0);
    expect((await cli(["publish", "--tenant", id, "--budget", "drift-dkk", "--period", "month", "--currency", "DKK", "--hard", "1000", "--confirm", id])).code).toBe(0);
    expect(await notes()).toEqual(["DKK", "EUR", "SEK"].map((c) => `  MERK: ingen aktiv dagsgrense i ${c} (--kind payout-cap --period day): utgående betalinger i ${c} nektes (fail closed).`));
    // Uten en eneste aktiv dagsgrense: den samlede meldingen, som før.
    expect((await cli(["retire", "--tenant", id, "--budget", "nok-dag", "--confirm", id])).code).toBe(0);
    expect(await notes()).toEqual(["  MERK: ingen aktiv dagsgrense (--kind payout-cap --period day): utgående betalinger nektes (fail closed)."]);
  });

  it("samtidig publisering: en versjon vinner, den andre får version_conflict (aldri et hull eller en overskriving)", async () => {
    const id = await tenant();
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "INSERT INTO finance_budgets (tenant_id, budget_id, version, period, currency, hard_limit_minor, status, created_by) VALUES ($1, 'drift', 1, 'month', 'NOK', 1, 'active', 'system:test')", [id]
      );
      const pending = publishFinanceBudgetVersion(admin, {
        tenant_id: id, budget_id: "drift", provider: null, category: null, period: "month", currency: "NOK", hard_limit_minor: 2n, soft_limit_minor: null, status: "active", actor_person_id: OWNER
      });
      for (let i = 0; i < 200; i += 1) {
        const waiting = await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO finance_budgets%'");
        if (waiting.rowCount !== 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await holder.query("COMMIT");
      expect(await pending).toEqual({ ok: false, code: "version_conflict" });
    } finally {
      holder.release();
    }
    expect((await rows(id)).map((r) => [r["version"], r["created_by"]])).toEqual([[1, "system:test"]]);
    expect(await audits(id)).toEqual([]);
  });
});

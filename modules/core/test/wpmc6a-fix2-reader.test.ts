import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideConnectionAccess, type ConnectionAccessDecision, type ConnectionActionClass, type ConnectionCandidate, type ConnectionRow } from "@jarvis/contracts";
import { ConnectionAccessGate, PgConnectionAuditSink, PgConnectionReader, decideFromRegistryRead, readRegistryForCall } from "../src/index.ts";
import { RecordingConnectionSignalSink, testCatalog } from "./support/connections-fakes.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6a fiksrunde 2 (F1, delta-review A, LOW): kandidatleseren (`PgConnectionReader.candidates`, `CANDIDATES_SQL` i `modules/core/src/connections/store.ts`) leser kun ÉN representant per avsluttet status (den sist endrede), så en connector med lang historikk aldri låser seg selv.
 * Vindusfunksjonen partisjonerte tidligere på `status` ALENE: for et TVETYDIG kall (delt ref + ukjent verktøy, to connectorer) ble den ELDRE connectorens `retired`-rad skjult bak en NYERE `retired`-rad hos den andre connectoren, og porten ga `allow` der den fulle avgjørelsen ville gitt
 * `connection_retired`. Nå partisjoneres det per (connector, status). Alt mot ekte embedded Postgres som den NOSUPERUSER/RLS-bundne runtime-rollen (`jarvis_app`), med den ekte leseren, den ekte porten og den ekte revisjonssinken; ingen fakes utenom signalmottakeren.
 * (1) Den deterministiske gjengivelsen fra reviewen (gate-nivå, `enforce` og `observe`), (2) leseren har en retired- og en revoked-representant per connector selv med lang historikk (taket låser seg ikke), (3) en tilfeldig differensialtest med FAST frø: leser + `decideFromRegistryRead` gir
 * SAMME avgjørelse (art, kode, allow-id-er) som `decideConnectionAccess` over HELE radsettet. Alt er sammensatt; ingen verdier som ligner hemmeligheter.
 */
let kit: ConnectionsKit;
let tenantSeq = 0;
const freshTenant = async (): Promise<string> => {
  tenantSeq += 1;
  const tenant = `tenant-fix2-rd-${tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
};

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-fix2-reader", []);
}, 300_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);

const request = (tenant: string, tool: string, over: { action_class?: ConnectionActionClass } = {}) => ({
  tenant_id: tenant, person_id: "p-caller", tool_id: tool, action: "read", action_class: over.action_class ?? ("B" as ConnectionActionClass), credential_ref: "JARVIS_GOOGLE_TOKEN"
});

/** Porten som i drift: ekte leser og ekte revisjonssink som runtime-rollen; dedupe av (hver nektelse lagres) så revisjonsradene kan telles per kall. */
function realGate(mode: "observe" | "enforce"): ConnectionAccessGate {
  return new ConnectionAccessGate({
    mode, environment: "prod", catalog: testCatalog(), reader: new PgConnectionReader(kit.db.app), audit: new PgConnectionAuditSink(kit.db.app), signals: new RecordingConnectionSignalSink(), dedupeWindowMs: 0
  });
}

describe("A: den deterministiske gjengivelsen (delt Google-ref og ukjent verktøy: kalender og disk)", () => {
  /** kalender=[retired (eldst)], disk=[active, retired (NYERE enn kalenderens)]: partisjonen på status alene viste kun diskens avviklede rad. */
  async function seed(): Promise<{ tenant: string; calendarRetired: ConnectionRow; driveRetired: ConnectionRow; driveLive: ConnectionRow }> {
    const tenant = await freshTenant();
    const calendarRetired = await kit.active({ tenant_id: tenant, connector_id: "google_calendar" });
    await kit.registry.retire(tenant, calendarRetired.connection_id, "owner_decision", ACTOR);
    const driveRetired = await kit.active({ tenant_id: tenant, connector_id: "google_drive" });
    await kit.registry.retire(tenant, driveRetired.connection_id, "superseded", ACTOR);
    const driveLive = await kit.active({ tenant_id: tenant, connector_id: "google_drive" });
    return { tenant, calendarRetired, driveRetired, driveLive };
  }

  it("leseren ser den avviklede raden til HVER connector (ikke bare den nyeste på tvers av connectorer), og den fulle avgjørelsen er nekting (connection_retired)", async () => {
    const { tenant, calendarRetired, driveRetired, driveLive } = await seed();
    const read = await readRegistryForCall(new PgConnectionReader(kit.db.app), { tenant_id: tenant, environment: "prod", connector_ids: ["google_calendar", "google_drive"], person_id: "p-caller" });
    expect(read.invalid).toBe(0);
    expect(read.candidates.map((c) => `${c.row.connector_id}:${c.row.status}:${c.row.connection_id}`).sort()).toEqual(
      [`google_calendar:retired:${calendarRetired.connection_id}`, `google_drive:retired:${driveRetired.connection_id}`, `google_drive:active:${driveLive.connection_id}`].sort()
    );
    // kontrollen mot full-sett: radene i registeret er nøyaktig disse tre, og avgjørelsen er den samme
    const all = await kit.registry.list(tenant);
    expect(all.map((r) => r.connection_id).sort()).toEqual([calendarRetired.connection_id, driveRetired.connection_id, driveLive.connection_id].sort());
    const full = decideConnectionAccess({ candidates: all.map((row) => ({ row, facts: null })), invalid_rows: 0, action_class: "B", person_id: "p-caller", provider_rows: [], now: new Date() });
    expect(full).toEqual({ kind: "deny", code: "connection_retired", connection_id: calendarRetired.connection_id });
    expect(decideFromRegistryRead(read, { action_class: "B", person_id: "p-caller", now: new Date() })).toEqual(full);
  });

  it("enforce: kallet med ukjent verktøy og JARVIS_GOOGLE_TOKEN (kandidater kalender + disk) NEKTES (connection_unavailable) og revisjonen sier connection_retired for kalenderraden; kun kalender nektes som før; kun disk er tillatt", async () => {
    const { tenant, calendarRetired, driveLive } = await seed();
    const gate = realGate("enforce");
    expect(await gate.evaluate(request(tenant, "unclaimed_tool"))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    const afterAmbiguous = await kit.auditRows(tenant, "connection.denied");
    expect(afterAmbiguous).toHaveLength(1);
    expect(afterAmbiguous[0]).toMatchObject({ decision: "DENY", reason: "connection_retired", tool_id: "unclaimed_tool" });
    expect(afterAmbiguous[0]!.payload).toMatchObject({ code: "connection_retired", connection_id: calendarRetired.connection_id, connector_ids: ["google_calendar", "google_drive"], mode: "enforce" });
    // kun kalender: nektes som før (samme årsak, samme rad)
    expect(await gate.evaluate(request(tenant, "calendar"))).toEqual({ kind: "deny", reason: "connection_unavailable" });
    const afterCalendar = await kit.auditRows(tenant, "connection.denied");
    expect(afterCalendar).toHaveLength(2);
    expect(afterCalendar[1]).toMatchObject({ reason: "connection_retired", tool_id: "calendar" });
    expect(afterCalendar[1]!.payload).toMatchObject({ connection_id: calendarRetired.connection_id, connector_ids: ["google_calendar"] });
    // kun disk: den levende raden er tilgjengelig, den avviklede stopper ingenting (A10), og ingen ny revisjonsrad
    expect(await gate.evaluate(request(tenant, "drive"))).toEqual({ kind: "allow", connection_ids: [driveLive.connection_id] });
    expect(await kit.auditRows(tenant, "connection.denied")).toHaveLength(2);
  });

  it("observe: samme kall gir legacy (kallet går den eldre stien) og en connection.would_deny-rad med connection_retired; aldri en nekting", async () => {
    const { tenant, calendarRetired } = await seed();
    const gate = realGate("observe");
    expect(await gate.evaluate(request(tenant, "unclaimed_tool"))).toEqual({ kind: "legacy" });
    const would = await kit.auditRows(tenant, "connection.would_deny");
    expect(would).toHaveLength(1);
    expect(would[0]).toMatchObject({ decision: "ALLOW", reason: "connection_retired" });
    expect(would[0]!.payload).toMatchObject({ connection_id: calendarRetired.connection_id, connector_ids: ["google_calendar", "google_drive"], would_deny: true });
    expect(await kit.auditRows(tenant, "connection.denied")).toHaveLength(0);
  });
});

describe("B: lang historikk hos to connectorer låser ikke porten og gir én retired- og én revoked-representant per connector", () => {
  it("55 avviklede og 55 tilbakekalte rader per connector (kalender og disk): leseren returnerer nøyaktig fire representanter (den sist endrede per connector og status), ingen ugyldige, og taket på 50 treffes ikke", async () => {
    const tenant = await freshTenant();
    const plans: Plan[] = [];
    for (const connector of ["google_calendar", "google_drive"]) {
      for (const status of ["retired", "revoked"] as const) for (let i = 0; i < 55; i += 1) plans.push({ connector, mode: "organization_owned", status, person: null, changedOffsetMs: i * 10 });
    }
    // rekkefølgen i plan = stigende endringstid per (connector, status): den SISTE (i = 54) er representanten
    await insertRows(tenant, plans, kit.srefId());
    const all = await kit.registry.list(tenant);
    expect(all).toHaveLength(220);
    const newestPerGroup = new Map<string, ConnectionRow>();
    for (const row of all) {
      const key = `${row.connector_id}:${row.status}`;
      const cur = newestPerGroup.get(key);
      if (cur === undefined || row.status_changed_at > cur.status_changed_at || (row.status_changed_at === cur.status_changed_at && row.connection_id < cur.connection_id)) newestPerGroup.set(key, row);
    }
    const found = await new PgConnectionReader(kit.db.app).candidates({ tenant_id: tenant, environment: "prod", connector_ids: ["google_calendar", "google_drive"], person_id: "p-caller" });
    expect(found.invalid).toBe(0);
    expect(found.candidates).toHaveLength(4);
    expect(found.candidates.map((c) => c.row.connection_id).sort()).toEqual([...newestPerGroup.values()].map((r) => r.connection_id).sort());
    expect(found.candidates.map((c) => `${c.row.connector_id}:${c.row.status}`).sort()).toEqual(["google_calendar:retired", "google_calendar:revoked", "google_drive:retired", "google_drive:revoked"]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ C: differensialtest

const BASE_TIME = "2026-12-01T00:00:00.000Z";
const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
let idSeq = 0;
const newId = (): string => {
  idSeq += 1;
  return `conn_${"d".repeat(23)}${ALPHA[Math.floor(idSeq / 1024) % 32]}${ALPHA[Math.floor(idSeq / 32) % 32]}${ALPHA[idSeq % 32]}`;
};
/** Et fast frø gir det samme registeret og de samme sammenligningene i hver kjøring. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface Plan {
  readonly connector: string;
  readonly mode: "organization_owned" | "delegated_user";
  readonly status: ConnectionRow["status"];
  readonly person: string | null;
  readonly changedOffsetMs: number;
}

/**
 * Radene settes inn DIREKTE (replika-rolle: forbi livssyklusvaktene og fremmednøklene) slik at hver status og endringstid kan velges fritt. `status_changed_at` er en fast basis pluss en forskyvning, så rekkefølgen er reproduserbar. Registeret og leseren ser dem som alle andre rader.
 */
async function insertRows(tenant: string, plans: readonly Plan[], secretRef: string): Promise<void> {
  await kit.txn(async (cl) => {
    let label = 0;
    for (const plan of plans) {
      label += 1;
      const secret = plan.status === "active" || plan.status === "degraded" ? secretRef : null;
      await cl.query(
        `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, scopes, status, data_class, delegated_person_id, verification_status, verified_at, verification_expires_at, created_by, created_at, status_changed_at)
         VALUES ($1,$2,'prod',$3,$4,$5,$6,'{}',$7,$8,$9,'verified',$10::timestamptz,NULL,'system:test',$10::timestamptz,$10::timestamptz + ($11 || ' milliseconds')::interval)`,
        [newId(), tenant, plan.mode, plan.connector, `lbl_${label}`, secret, plan.status, plan.mode === "delegated_user" ? "PRIVATE" : "BUSINESS_CONFIDENTIAL", plan.person, BASE_TIME, String(plan.changedOffsetMs)]
      );
    }
  }, true);
}

const describeDecision = (d: ConnectionAccessDecision): string => (d.kind === "deny" ? `deny:${d.code}` : d.kind === "allow" ? `allow:${d.connection_ids.join(",")}` : "legacy");

describe("C: tilfeldig differensialtest med fast frø (leser + decideFromRegistryRead mot decideConnectionAccess over HELE radsettet)", () => {
  it("150 tilfeldige registre x 4 personer x 5 connector-sett x klasse A/B: leseren og full-sett-orakelet gir SAMME avgjørelse (art, kode og allow-id-er); scenarioet fra reviewen er dekket mange ganger", async () => {
    const REGISTRIES = 150;
    const rand = rng(0x1352960); // fast frø (heksadesimal): samme registre og sammenligninger i hver kjøring
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
    const CONNECTORS = ["slack", "gmail", "google_calendar", "google_drive"] as const;
    const SETS: ReadonlyArray<readonly string[]> = [["slack"], ["gmail"], ["google_calendar"], ["google_calendar", "google_drive"], ["gmail", "slack"]];
    const reader = new PgConnectionReader(kit.db.app);
    let compared = 0;
    let retiredDenyWhileAnotherAllowed = 0;
    const mismatches: string[] = [];
    for (let s = 0; s < REGISTRIES; s += 1) {
      const tenant = await freshTenant();
      const persons = [await kit.member(tenant), await kit.member(tenant), await kit.member(tenant)];
      const n = Math.floor(rand() * 14);
      const usedPersons = new Set<string>();
      const plans: Plan[] = [];
      for (let i = 0; i < n; i += 1) {
        const connector = pick(CONNECTORS);
        const delegated = connector === "gmail" && rand() < 0.5;
        const person = delegated ? pick(persons) : null;
        const roll = rand();
        // mange avsluttede rader (retired), noen tilbakekalte og suspenderte, færre levende
        const status: ConnectionRow["status"] = roll < 0.4 ? "retired" : roll < 0.55 ? "revoked" : roll < 0.7 ? "suspended" : roll < 0.8 ? "pending" : roll < 0.95 ? "active" : "degraded";
        // unikhet: en delegert person har høyst én ikke-avviklet rad per connector
        if (person !== null && status !== "retired") {
          const key = `${connector}:${person}`;
          if (usedPersons.has(key)) continue;
          usedPersons.add(key);
        }
        plans.push({ connector, mode: delegated ? "delegated_user" : "organization_owned", status, person, changedOffsetMs: Math.floor(rand() * 100_000) });
      }
      await insertRows(tenant, plans, kit.srefId());
      // provider-verifiseringen for delegerte rader (persondata): godkjent for omtrent halvparten av tenantene, ellers sperret (begge deler skal gi samme avgjørelse i leser og orakel)
      if (rand() < 0.5) {
        await kit.providers.seedForOrganization(tenant, ["gmail"], ACTOR);
        await kit.passProvider(tenant, "gmail", null);
      }
      const all = await kit.registry.list(tenant);
      const orgState = ((await kit.db.admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant])).rows[0] as { lifecycle_state: string }).lifecycle_state;
      const providerRows = await reader.providerRows({ tenant_id: tenant, providers: ["gmail"] });
      for (const person of [...persons, "p-unrelated"]) {
        for (const connectors of SETS) {
          const read = await readRegistryForCall(reader, { tenant_id: tenant, environment: "prod", connector_ids: connectors, person_id: person });
          expect(read.invalid, `s=${s}`).toBe(0);
          const fullCandidates: ConnectionCandidate[] = all
            .filter((r) => connectors.includes(r.connector_id))
            .map((row) => ({ row, facts: row.mode === "delegated_user" ? { member_usable: true, member_status: "active", org_lifecycle_state: orgState } : null }));
          for (const cls of ["A", "B"] as ConnectionActionClass[]) {
            const now = new Date();
            const got = decideFromRegistryRead(read, { action_class: cls, person_id: person, now });
            const want = decideConnectionAccess({ candidates: fullCandidates, invalid_rows: 0, action_class: cls, person_id: person, provider_rows: providerRows, now });
            compared += 1;
            if (want.kind === "deny" && want.code === "connection_retired" && connectors.length > 1) {
              // scenarioet fra reviewen: en avviklet rad nekter kallet selv om en ANNEN connector i kallet er tilgjengelig
              const others = connectors.filter((c) => fullCandidates.some((x) => x.row.connector_id === c && decideConnectionAccess({ candidates: [x], invalid_rows: 0, action_class: cls, person_id: person, provider_rows: providerRows, now }).kind === "allow"));
              if (others.length > 0) retiredDenyWhileAnotherAllowed += 1;
            }
            if (describeDecision(got) !== describeDecision(want)) {
              mismatches.push(`s=${s} person=${person} klasse=${cls} connectorer=${connectors.join("+")}: leser=${describeDecision(got)} orakel=${describeDecision(want)} rader=${fullCandidates.map((c) => `${c.row.connector_id}/${c.row.mode}/${c.row.status}`).join("|")}`);
            }
          }
        }
      }
    }
    expect(compared).toBe(REGISTRIES * 4 * SETS.length * 2);
    // dekning: frøet treffer scenarioet (avviklet rad nekter selv om en annen connector er tilgjengelig) mange ganger; ellers beviser sammenligningen ingenting om partisjonen
    expect(retiredDenyWhileAnotherAllowed).toBeGreaterThan(100);
    expect(mismatches.slice(0, 6)).toEqual([]);
  }, 900_000);
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionAccessGate, PgConnectionAuditSink, PgConnectionReader } from "@jarvis/core";
import { ACTOR, ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { RecordingConnectionSignalSink, testCatalog } from "../../../modules/core/test/support/connections-fakes.ts";
import { runConnectionsCli, type ConnectionsCliContext } from "../src/connections-cli.ts";

/**
 * WP-MC6a fiks-runde 1 (F2/D3): eier-CLI-en viser det gatewayen FAKTISK avgjør, ikke bare den ene raden. `show` og planene for `revoke`/`suspend`/`resume`/`retire` leser ALLE radene for (tenant, miljø, connector) med samme leser og regler som porten (deny-wins), og
 * `register`/`link` skriver en ADVARSEL når en annen levende (eller stoppende) rad finnes. Nødbrems som feiler på en rad lister fallbacken «én og én» (kun id-er). Alt mot ekte Postgres med en ADMIN-pool.
 */
const OWNER = "person-owner";
let kit: ConnectionsKit;
let tenantSeq = 0;
const freshTenant = async (): Promise<string> => {
  tenantSeq += 1;
  const tenant = `tenant-fix1-cli-${tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
};

async function cli(argv: string[], over: Partial<ConnectionsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const ctx: ConnectionsCliContext = {
    owner: { owner_person_id: OWNER }, pool: kit.db.admin, env: { JARVIS_MC_CONNECTIONS: "observe", JARVIS_ENV: "prod" }, catalog: testCatalog(), signals: kit.signals,
    io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, ...over
  };
  const code = await runConnectionsCli(argv, ctx);
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const statusOf = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM service_connections WHERE connection_id = $1", [id])).rows[0].status as string;
const rowCount = async (): Promise<number> => Number((await kit.db.admin.query("SELECT count(*)::int AS n FROM service_connections")).rows[0].n);
const regArgs = (tenant: string, over: Record<string, string> = {}): string[] =>
  ["register", ...Object.entries({ "--tenant": tenant, "--environment": "prod", "--mode": "organization_owned", "--connector": "slack", "--label": kit.label(), "--data-class": "BUSINESS_CONFIDENTIAL", ...over }).flatMap(([k, v]) => [k, v])];
const createdId = (out: string): string => (/Utført: registrert (conn_[a-z2-7]{26})/.exec(out) as RegExpExecArray)[1] as string;

beforeAll(async () => {
  kit = await ConnectionsKit.start("fix1-cli", []);
}, 240_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("show: utfallet er connectorens (ALLE radene), ikke bare den viste radens", () => {
  it("en aktiv rad ved siden av en tilbakekalt rad for samme connector: begge klasser er NEKTET (connection_revoked), og den andre raden nevnes (deny-wins)", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    const b = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, b.connection_id, "leak", ACTOR);
    const shown = await cli(["show", "--tenant", t, "--connection", a.connection_id]);
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain("tilgang akkurat nå, klasse A (lesing): NEKTET (connection_revoked)");
    expect(shown.out).toContain("tilgang akkurat nå, klasse B (skriving): NEKTET (connection_revoked)");
    expect(shown.out).toContain(`MERK: ${b.connection_id} (en ANNEN rad for slack) nekter: connection_revoked`);
    expect(shown.out).toContain(`andre rader for slack i omfanget (1): ${b.connection_id} (revoked)`);
    // den tilbakekalte raden selv: samme utfall, ingen MERK om «en annen rad»
    const own = await cli(["show", "--tenant", t, "--connection", b.connection_id]);
    expect(own.out).toContain("klasse A (lesing): NEKTET (connection_revoked)");
    expect(own.out).not.toContain("en ANNEN rad");
  });

  it("en rad alene: uendret format (tillatt), ingen MERK og ingen «andre rader»; en rad på en ANNEN connector påvirker ikke utfallet", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    const calendar = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.registry.revoke(t, calendar.connection_id, "leak", ACTOR);
    const shown = await cli(["show", "--tenant", t, "--connection", a.connection_id]);
    expect(shown.out).toContain("tilgang akkurat nå, klasse A (lesing): tillatt");
    expect(shown.out).toContain("tilgang akkurat nå, klasse B (skriving): tillatt");
    expect(shown.out).not.toContain("MERK:");
    expect(shown.out).not.toContain("andre rader for");
  });

  it("en delegert rad vises for personen den tilhører (organisasjonens tilbakekalte rad stopper også personens kall)", async () => {
    const t = await freshTenant();
    const person = await kit.member(t);
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const delegated = await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
    await kit.passProvider(t, "gmail", null);
    const before = await cli(["show", "--tenant", t, "--connection", delegated.connection_id]);
    expect(before.out).toContain("tilgang akkurat nå: avhenger av personens medlemskap og organisasjonens livssyklus");
    expect(before.out).toContain("tilgang akkurat nå, klasse A (lesing): tillatt");
    await kit.registry.revoke(t, org.connection_id, "leak", ACTOR);
    const after = await cli(["show", "--tenant", t, "--connection", delegated.connection_id]);
    expect(after.out).toContain("klasse B (skriving): NEKTET (connection_revoked)");
    expect(after.out).toContain(`MERK: ${org.connection_id} (en ANNEN rad for gmail) nekter: connection_revoked`);
  });
});

describe("planen for revoke/suspend/resume/retire sier hva som FAKTISK skjer for connectoren (deny-wins)", () => {
  it("revoke (dry-run): connectoren stoppes for hele omfanget, de andre radene listes med status, utfallet etter endringen er NEKTET; ingenting er skrevet", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    const b = await kit.active({ tenant_id: t });
    const dry = await cli(["revoke", "--tenant", t, "--connection", a.connection_id, "--reason", "leak"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("EFFEKT (deny-wins): connectoren slack er STOPPET for HELE omfanget");
    expect(dry.out).toContain(`${b.connection_id} (active) er berørt`);
    expect(dry.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_revoked)");
    expect(dry.out).toContain("tilgang etter endringen, klasse B (skriving): NEKTET (connection_revoked)");
    expect(dry.out).toContain("DRY-RUN: ingenting er skrevet");
    expect(await statusOf(a.connection_id)).toBe("active");
    expect(await statusOf(b.connection_id)).toBe("active");
    const done = await cli(["revoke", "--tenant", t, "--connection", a.connection_id, "--reason", "leak", "--confirm", a.connection_id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("EFFEKT (deny-wins)");
    expect(done.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_revoked)");
    expect(await statusOf(a.connection_id)).toBe("revoked");
    expect(await statusOf(b.connection_id)).toBe("active");
  });

  it("revoke av en rad alene: ingen andre rader finnes (sier det), og connectoren er stoppet; suspend sier at resume åpner igjen", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    const revoke = await cli(["revoke", "--tenant", t, "--connection", a.connection_id, "--reason", "leak"]);
    expect(revoke.out).toContain("ingen andre rader finnes nå");
    expect(revoke.out).toContain("åpnes igjen først når denne raden er avviklet (retire)");
    const suspend = await cli(["suspend", "--tenant", t, "--connection", a.connection_id, "--reason", "owner_decision"]);
    expect(suspend.out).toContain("EFFEKT (deny-wins): connectoren slack er STOPPET");
    expect(suspend.out).toContain("åpnes igjen med resume");
    expect(suspend.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_suspended)");
  });

  it("resume: viser utfallet ETTER gjenopptakelsen; en annen tilbakekalt rad holder connectoren stengt og nevnes ved id", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t });
    const b = await kit.active({ tenant_id: t });
    await kit.registry.suspend(t, a.connection_id, "owner_decision", ACTOR);
    const open = await cli(["resume", "--tenant", t, "--connection", a.connection_id, "--reason", "owner_decision"]);
    expect(open.out).toContain("tilgang etter endringen, klasse A (lesing): tillatt");
    expect(open.out).not.toContain("MERK:");
    await kit.registry.revoke(t, b.connection_id, "leak", ACTOR);
    const stillStopped = await cli(["resume", "--tenant", t, "--connection", a.connection_id, "--reason", "owner_decision"]);
    expect(stillStopped.code, stillStopped.err).toBe(0);
    expect(stillStopped.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_revoked)");
    expect(stillStopped.out).toContain(`MERK: ${b.connection_id} (en ANNEN rad for slack) nekter: connection_revoked`);
  });

  it("retire: en tilbakekalt rad som avvikles åpner connectoren når en annen er aktiv; er det en ELDRE tilbakekalt rad til (porten leser kun den sist endrede) holder den connectoren stengt i forhåndsvisningen også", async () => {
    const t = await freshTenant();
    const live = await kit.active({ tenant_id: t });
    const older = await kit.active({ tenant_id: t });
    const newer = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, older.connection_id, "leak", ACTOR);
    await kit.registry.revoke(t, newer.connection_id, "leak", ACTOR);
    const first = await cli(["retire", "--tenant", t, "--connection", newer.connection_id, "--reason", "owner_decision"]);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_revoked)");
    expect(first.out).toContain(`MERK: ${older.connection_id} (en ANNEN rad for slack) nekter: connection_revoked`);
    await kit.registry.retire(t, newer.connection_id, "owner_decision", ACTOR);
    const second = await cli(["retire", "--tenant", t, "--connection", older.connection_id, "--reason", "owner_decision"]);
    expect(second.out).toContain("tilgang etter endringen, klasse A (lesing): tillatt");
    expect(second.out).toContain(`${live.connection_id} (active)`);
  });
});

/** En aktiv delegert rad for en NY person i tenanten (organisasjonens provider-verifisering for connectoren godkjennes). */
async function delegatedFor(tenant: string, over: { connector_id?: string; environment?: string } = {}): Promise<{ person: string; row: Awaited<ReturnType<typeof kit.active>> }> {
  const person = await kit.member(tenant);
  const connector = over.connector_id ?? "gmail";
  const row = await kit.active({ tenant_id: tenant, mode: "delegated_user", connector_id: connector, delegated_person_id: person, data_class: "PRIVATE", ...(over.environment !== undefined ? { environment: over.environment } : {}) });
  await kit.passProvider(tenant, connector, null);
  return { person, row };
}
const delegatedLine = (out: string): string | undefined => out.split("\n").find((l) => l.startsWith("  delegerte rader for personer ("));

describe("delegerte rader for personer (fiksrunde 2, F4; delta B LOW-3): forhåndsvisningen av en ORG-eid rad overser dem ikke", () => {
  it("C1a: org-eid aktiv rad + aktiv delegert rad for en annen person: revoke (dry-run og utført) nevner den delegerte raden med id, status og person, og sier ikke «ingen andre rader finnes nå»; personens rad nektes faktisk etterpå", async () => {
    const t = await freshTenant();
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const { person, row: delegated } = await delegatedFor(t);
    const dry = await cli(["revoke", "--tenant", t, "--connection", org.connection_id, "--reason", "leak"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`  delegerte rader for personer (1): ${delegated.connection_id} (active, person ${person}); de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også`);
    expect(dry.out).not.toContain("ingen andre rader finnes nå");
    expect(dry.out).toContain("ingen andre ikke-delegerte rader finnes nå, men delegerte rader for personer er også berørt (listet under)");
    expect(dry.out).toContain("tilgang etter endringen, klasse A (lesing): NEKTET (connection_revoked)");
    expect(dry.out).toContain("DRY-RUN: ingenting er skrevet");
    expect(await statusOf(org.connection_id)).toBe("active");
    expect(await statusOf(delegated.connection_id)).toBe("active");
    const done = await cli(["revoke", "--tenant", t, "--connection", org.connection_id, "--reason", "leak", "--confirm", org.connection_id]);
    expect(done.code, done.err).toBe(0);
    expect(delegatedLine(done.out)).toBe(`  delegerte rader for personer (1): ${delegated.connection_id} (active, person ${person}); de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også`);
    expect(await statusOf(org.connection_id)).toBe("revoked");
    // påstanden i linjen er sann: den delegerte raden er urørt, men nektes av den stoppede organisasjonsraden (deny-wins)
    expect(await statusOf(delegated.connection_id)).toBe("active");
    const shownDelegated = await cli(["show", "--tenant", t, "--connection", delegated.connection_id]);
    expect(shownDelegated.out).toContain("klasse A (lesing): NEKTET (connection_revoked)");
    expect(shownDelegated.out).toContain(`MERK: ${org.connection_id} (en ANNEN rad for gmail) nekter: connection_revoked`);
  });

  it("show av den org-eide raden og suspend/resume/retire-planene viser samme linje (også for en tilbakekalt delegert rad); en delegert rad vises ikke for seg selv, og uten delegerte rader er utskriften som før", async () => {
    const t = await freshTenant();
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const alone = await cli(["revoke", "--tenant", t, "--connection", org.connection_id, "--reason", "leak"]);
    expect(delegatedLine(alone.out)).toBeUndefined();
    expect(alone.out).toContain("ingen andre rader finnes nå");
    expect(alone.out).not.toContain("delegerte rader");
    const { person, row: delegated } = await delegatedFor(t);
    const shown = await cli(["show", "--tenant", t, "--connection", org.connection_id]);
    expect(delegatedLine(shown.out)).toBe(`  delegerte rader for personer (1): ${delegated.connection_id} (active, person ${person}); de gjelder kun sin egen person, men en stoppet organisasjonsrad stopper dem også`);
    for (const command of ["suspend", "retire"]) {
      const plan = await cli([command, "--tenant", t, "--connection", org.connection_id, "--reason", "owner_decision"]);
      expect(delegatedLine(plan.out), command).toContain(`${delegated.connection_id} (active, person ${person})`);
    }
    // C1b: en TILBAKEKALT delegert rad med aktiv organisasjonsrad: show av den delegerte raden nekter for personen (klasse A og B), den aktive org-raden er ikke «ANNEN rad som nekter», og en delegert rad lister ikke andre delegerte rader
    await kit.registry.revoke(t, delegated.connection_id, "leak", ACTOR);
    const shownDelegated = await cli(["show", "--tenant", t, "--connection", delegated.connection_id]);
    expect(shownDelegated.out).toContain("klasse A (lesing): NEKTET (connection_revoked)");
    expect(shownDelegated.out).toContain("klasse B (skriving): NEKTET (connection_revoked)");
    expect(shownDelegated.out).not.toContain("en ANNEN rad");
    expect(shownDelegated.out).toContain(`andre rader for gmail i omfanget (1): ${org.connection_id} (active)`);
    expect(delegatedLine(shownDelegated.out)).toBeUndefined();
    // org-raden ser den tilbakekalte delegerte raden i listen (status revoked), og dens eget utfall for preview-personen er uendret tillatt
    const orgAgain = await cli(["show", "--tenant", t, "--connection", org.connection_id]);
    expect(orgAgain.out).toContain("tilgang akkurat nå, klasse A (lesing): tillatt");
    expect(delegatedLine(orgAgain.out)).toContain(`${delegated.connection_id} (revoked, person ${person})`);
  });

  it("kun delegerte rader for SAMME connector og miljø som ikke er avviklet telles: en annen connector, et annet miljø og en avviklet rad nevnes ikke (da gjelder «ingen andre rader finnes nå» som før)", async () => {
    const t = await freshTenant();
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    await delegatedFor(t, { connector_id: "slack" });
    await delegatedFor(t, { environment: "staging" });
    const retired = await delegatedFor(t);
    await kit.registry.retire(t, retired.row.connection_id, "owner_decision", ACTOR);
    const plan = await cli(["revoke", "--tenant", t, "--connection", org.connection_id, "--reason", "leak"]);
    expect(plan.code, plan.err).toBe(0);
    expect(delegatedLine(plan.out)).toBeUndefined();
    expect(plan.out).toContain("ingen andre rader finnes nå");
    expect(plan.out).not.toContain("delegerte rader");
  });

  it("høyst 10 delegerte rader listes og resten telles («og N til»); id-ene er uten verdier og person-id-ene vises", async () => {
    const t = await freshTenant();
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const made: Array<{ person: string; id: string }> = [];
    for (let i = 0; i < 12; i += 1) {
      const d = await delegatedFor(t);
      made.push({ person: d.person, id: d.row.connection_id });
    }
    const plan = await cli(["revoke", "--tenant", t, "--connection", org.connection_id, "--reason", "leak"]);
    expect(plan.code, plan.err).toBe(0);
    const line = delegatedLine(plan.out) as string;
    expect(line).toContain("delegerte rader for personer (12): ");
    expect(line).toContain(" og 2 til; de gjelder kun sin egen person");
    expect(line.match(/conn_[a-z2-7]{26}/g)).toHaveLength(10);
    // de ti første i opprettelsesrekkefølgen, med sin person
    for (const m of made.slice(0, 10)) expect(line).toContain(`${m.id} (active, person ${m.person})`);
    for (const m of made.slice(10)) expect(line).not.toContain(m.id);
    expect(plan.out).not.toMatch(/sref_|JARVIS_/);
  }, 240_000);
});

/** Porten som i drift (ekte leser og ekte revisjonssink som runtime-rollen) mot samme database som forhåndsvisningen; uten dedupe så hvert kall avgjøres og revideres for seg. E-postverktøyet treffer connectoren gmail (som delegerte og organisasjonseide rader i testene under). */
async function gateOutcome(tenant: string, person: string, cls: "A" | "B"): Promise<"NEKTET" | "tillatt"> {
  const gate = new ConnectionAccessGate({
    mode: "enforce", environment: "prod", catalog: testCatalog(), reader: new PgConnectionReader(kit.db.app), audit: new PgConnectionAuditSink(kit.db.app), signals: new RecordingConnectionSignalSink(), dedupeWindowMs: 0
  });
  const out = await gate.evaluate({ tenant_id: tenant, person_id: person, tool_id: "email", action: "send", action_class: cls, credential_ref: "JARVIS_EMAIL_TOKEN" });
  return out.kind === "deny" ? "NEKTET" : "tillatt";
}
/** Utfallet forhåndsvisningen skriver for en klasse («NEKTET» eller «tillatt»; «?» når linjen mangler). */
const previewedOutcome = (out: string, when: "now" | "after", cls: "A" | "B"): string =>
  new RegExp(`tilgang ${when === "now" ? "akkurat nå" : "etter endringen"}, klasse ${cls} \\([a-z]+\\): (NEKTET|tillatt)`).exec(out)?.[1] ?? "?";
const siblingsLine = (out: string, connector: string): string => out.split("\n").find((l) => l.startsWith(`  andre rader for ${connector} i omfanget`)) ?? "";

describe("forhåndsvisningen av delegerte rader er lik porten (fiksrunde 2, F9; delta A L07/L08/L02)", () => {
  it("L07: show og plan (revoke) av en DELEGERT rad avgjøres for personen raden tilhører og er lik porten for den personen, før og etter tilbakekallingen", async () => {
    const t = await freshTenant();
    const { person, row } = await delegatedFor(t);
    const shownBefore = await cli(["show", "--tenant", t, "--connection", row.connection_id]);
    for (const cls of ["A", "B"] as const) {
      expect(await gateOutcome(t, person, cls), `porten ${cls} før`).toBe("tillatt");
      expect(previewedOutcome(shownBefore.out, "now", cls), shownBefore.out).toBe("tillatt");
    }
    const plan = await cli(["revoke", "--tenant", t, "--connection", row.connection_id, "--reason", "leak"]);
    expect(plan.code, plan.err).toBe(0);
    for (const cls of ["A", "B"] as const) expect(previewedOutcome(plan.out, "after", cls), plan.out).toBe("NEKTET");
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    const shownAfter = await cli(["show", "--tenant", t, "--connection", row.connection_id]);
    for (const cls of ["A", "B"] as const) {
      expect(await gateOutcome(t, person, cls), `porten ${cls} etter`).toBe("NEKTET");
      expect(previewedOutcome(shownAfter.out, "now", cls), shownAfter.out).toBe("NEKTET");
    }
  });

  it("L08: forhåndsvisningen av en organisasjonsrad og av en delegert rad ser ikke andre personers tilbakekalte delegerte rader i utfallet eller søskenlisten (porten leser dem ikke for andre); organisasjonsraden lister dem kun på linjen for delegerte rader", async () => {
    const t = await freshTenant();
    const org = await kit.active({ tenant_id: t, connector_id: "gmail" });
    const q = await delegatedFor(t);
    const p = await delegatedFor(t);
    await kit.registry.revoke(t, q.row.connection_id, "leak", ACTOR);
    for (const [label, id, person] of [["org", org.connection_id, "p-someone-else"], ["delegert P", p.row.connection_id, p.person]] as const) {
      const shown = await cli(["show", "--tenant", t, "--connection", id]);
      expect(siblingsLine(shown.out, "gmail"), `${label}: Qs tilbakekalte rad er ikke et søsken\n${shown.out}`).not.toContain(q.row.connection_id);
      if (label === "org") expect(delegatedLine(shown.out), shown.out).toContain(`${q.row.connection_id} (revoked, person ${q.person})`);
      else expect(shown.out, "en delegert rad lister ingen andre personers rader").not.toContain(q.row.connection_id);
      for (const cls of ["A", "B"] as const) {
        expect(await gateOutcome(t, person, cls), `${label}: porten ${cls}`).toBe("tillatt");
        expect(previewedOutcome(shown.out, "now", cls), `${label}: show ${cls}\n${shown.out}`).toBe("tillatt");
      }
      const plan = await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision"]);
      expect(plan.code, plan.err).toBe(0);
      for (const cls of ["A", "B"] as const) expect(previewedOutcome(plan.out, "after", cls), `${label}: plan ${cls}\n${plan.out}`).toBe("NEKTET");
    }
    // Qs egen rad stopper Q (deny-wins), mens P og organisasjonen er upåvirket
    for (const cls of ["A", "B"] as const) expect(await gateOutcome(t, q.person, cls), `porten for Q ${cls}`).toBe("NEKTET");
    // retire-planen for Qs rad: etter avviklingen er porten for Q åpen igjen (organisasjonsraden er aktiv)
    const planRetire = await cli(["retire", "--tenant", t, "--connection", q.row.connection_id, "--reason", "owner_decision"]);
    expect(planRetire.code, planRetire.err).toBe(0);
    for (const cls of ["A", "B"] as const) expect(previewedOutcome(planRetire.out, "after", cls), planRetire.out).toBe("tillatt");
  });

  it("L02: en AVVIKLET søsken-rad står i søskenlisten, men er ikke «berørt» av en tilbakekalling (endestasjon): EFFEKT sier «ingen andre rader finnes nå»", async () => {
    const t = await freshTenant();
    const live = await kit.active({ tenant_id: t });
    const old = await kit.active({ tenant_id: t });
    await kit.registry.retire(t, old.connection_id, "owner_decision", ACTOR);
    const plan = await cli(["revoke", "--tenant", t, "--connection", live.connection_id, "--reason", "leak"]);
    expect(plan.code, plan.err).toBe(0);
    expect(siblingsLine(plan.out, "slack")).toContain(`(1): ${old.connection_id} (retired)`);
    const effect = plan.out.split("\n").find((l) => l.startsWith("  EFFEKT")) as string;
    expect(effect).toContain("ingen andre rader finnes nå");
    expect(effect).not.toContain(old.connection_id);
    expect(effect).not.toContain("er berørt");
  });
});

describe("register og link: ADVARSEL ved overlapp (aldri en blokkering)", () => {
  it("register av en andre levende rad for samme (tenant, miljø, connector, modus): ADVARSEL i dry-run og ved utførelse med den førstes id; registreringen skjer", async () => {
    const t = await freshTenant();
    const first = await kit.register({ tenant_id: t, connector_id: "slack" });
    const before = await rowCount();
    const dry = await cli(regArgs(t));
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`ADVARSEL: en annen levende tilkobling finnes allerede for samme connector, miljø og modus (${first.connection_id})`);
    expect(await rowCount()).toBe(before);
    const done = await cli([...regArgs(t), "--confirm", t]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain(`ADVARSEL: en annen levende tilkobling finnes allerede for samme connector, miljø og modus (${first.connection_id})`);
    expect(await rowCount()).toBe(before + 1);
    expect(await statusOf(createdId(done.out))).toBe("pending");
  });

  it("register ved siden av en TILBAKEKALT rad: ADVARSEL om at connectoren er stoppet av en annen rad; en annen connector, miljø eller tenant gir ingen advarsel", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    const revoked = await kit.active({ tenant_id: t });
    await kit.registry.revoke(t, revoked.connection_id, "leak", ACTOR);
    const res = await cli([...regArgs(t), "--confirm", t]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain(`ADVARSEL: connectoren er STOPPET i dette omfanget av en annen rad (${revoked.connection_id}: tilbakekalt eller suspendert; deny-wins)`);
    for (const args of [regArgs(t, { "--connector": "google_calendar" }), regArgs(t, { "--environment": "dev" }), regArgs(other)]) {
      const clean = await cli(args);
      expect(clean.code, clean.err).toBe(0);
      expect(clean.out).not.toContain("ADVARSEL");
    }
  });

  it("link av en rad som har en søsken-rad: ADVARSEL; en rad alene: ingen; å BYTTE secret_ref på en verifisert rad sier at verifiseringen utløper", async () => {
    const t = await freshTenant();
    const a = await kit.register({ tenant_id: t });
    const ref = await kit.secretRef(t, "prod", "slack");
    const alone = await cli(["link", "--tenant", t, "--connection", a.connection_id, "--secret-ref", ref]);
    expect(alone.code, alone.err).toBe(0);
    expect(alone.out).not.toContain("ADVARSEL");
    expect(alone.out).toContain("utløper verifiseringen");
    const b = await kit.register({ tenant_id: t });
    const ref2 = await kit.secretRef(t, "prod", "slack");
    const res = await cli(["link", "--tenant", t, "--connection", b.connection_id, "--secret-ref", ref2, "--confirm", b.connection_id]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain(`ADVARSEL: en annen levende tilkobling finnes allerede for samme connector, miljø og modus (${a.connection_id})`);
  });
});

describe("revoke-all/suspend-all: feiler en rad, står fallbacken «én og én» i utskriften (kun id-er)", () => {
  /** En pool som sabotasjerer de nummererte `connect`-kallene (fra 1; dry-run og utførelse deler telleren). */
  function flakyPool(failOn: readonly number[]): import("pg").Pool {
    let n = 0;
    const pool = new Proxy(kit.db.admin, {
      get(target, prop) {
        if (prop === "connect") {
          return async (...args: unknown[]) => {
            n += 1;
            if (failOn.includes(n)) throw new Error("db_down");
            return (target.connect as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    return pool as unknown as import("pg").Pool;
  }

  it("dry-run som feiler på én rad: exit 3, ingenting utføres, og HVER rad som ville blitt rørt står som en revoke-kommando med --confirm = id (ingen verdier)", async () => {
    const t = await freshTenant();
    const a = await kit.active({ tenant_id: t, connector_id: "slack" });
    const b = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    // kall 1 = listen, 2 og 3 = radene i dry-run: rad 1 feiler
    const res = await cli(["revoke-all", "--tenant", t, "--reason", "leak", "--confirm", t], { pool: flakyPool([2]) });
    expect(res.code, res.out + res.err).toBe(3);
    expect(res.out).not.toContain("Utført:");
    expect(res.out).toContain("FALLBACK: ingen tilkobling er endret fordi planen feilet; ta tilkoblingene én og én (2)");
    for (const id of [a.connection_id, b.connection_id]) expect(res.out).toContain(`    revoke --tenant ${t} --connection ${id} --reason leak --confirm ${id}`);
    expect(await statusOf(a.connection_id)).toBe("active");
    expect(await statusOf(b.connection_id)).toBe("active");
    // fallbacken er faktisk kjørbar: den første kommandoen virker
    const fallback = await cli(["revoke", "--tenant", t, "--connection", a.connection_id, "--reason", "leak", "--confirm", a.connection_id]);
    expect(fallback.code, fallback.err).toBe(0);
    expect(await statusOf(a.connection_id)).toBe("revoked");
  });

  it("utført kjøring der én rad feiler: fallbacken lister KUN raden som feilet (resten er endret); suspend-all bruker suspend som fallback", async () => {
    const t = await freshTenant();
    const rows = [await kit.active({ tenant_id: t, connector_id: "slack" }), await kit.active({ tenant_id: t, connector_id: "google_calendar" })];
    // dry-run: kall 1 (liste), 2 og 3 (rader); utførelse: kall 4 (liste), 5 (første rad feiler) og 6 (andre rad)
    const res = await cli(["suspend-all", "--tenant", t, "--reason", "owner_decision", "--confirm", t], { pool: flakyPool([5]) });
    expect(res.code, res.out + res.err).toBe(3);
    expect(res.out).toContain("FALLBACK: tilkoblingene som FEILET (1)");
    const failed = (await Promise.all(rows.map(async (r) => ({ id: r.connection_id, status: await statusOf(r.connection_id) })))).filter((r) => r.status === "active");
    expect(failed).toHaveLength(1);
    expect(res.out).toContain(`    suspend --tenant ${t} --connection ${(failed[0] as { id: string }).id} --reason owner_decision --confirm ${(failed[0] as { id: string }).id}`);
    for (const r of rows.filter((x) => x.connection_id !== (failed[0] as { id: string }).id)) expect(res.out).not.toContain(`--connection ${r.connection_id}`);
  });

  it("fallbacken er begrenset til 200 kommandoer (id-ene sortert) og sier hvor mange som står igjen: 203 rader der ALLE feiler i dry-run", async () => {
    const t = await freshTenant();
    const ids: string[] = [];
    for (let i = 0; i < 203; i += 1) ids.push((await kit.active({ tenant_id: t })).connection_id);
    // kall 1 = listen; kall 2..204 = de 203 radene i dry-run (alle feiler)
    const res = await cli(["revoke-all", "--tenant", t, "--reason", "leak", "--confirm", t], { pool: flakyPool(Array.from({ length: 203 }, (_, i) => i + 2)) });
    expect(res.code, res.err).toBe(3);
    expect(res.out).not.toContain("Utført:");
    expect(res.out).toContain("FALLBACK: ingen tilkobling er endret fordi planen feilet; ta tilkoblingene én og én (203); kjør per tilkobling:");
    const lines = res.out.split("\n").filter((l) => l.startsWith(`    revoke --tenant ${t} --connection `));
    expect(lines).toHaveLength(200);
    const sorted = [...ids].sort();
    expect(lines.map((l) => (/--connection (conn_[a-z2-7]{26}) /.exec(l) as RegExpExecArray)[1])).toEqual(sorted.slice(0, 200));
    expect(res.out).toContain(`    ... og 3 til (list --tenant ${t} --status active for resten)`);
    for (const id of sorted.slice(200)) expect(res.out).not.toContain(`--connection ${id}`);
    // dry-run: ingenting er endret, så resten kan tas med en ny liste
    expect((await kit.db.admin.query("SELECT count(*)::int AS n FROM service_connections WHERE tenant_id = $1 AND status = 'active'", [t])).rows[0].n).toBe(203);
  }, 240_000);

  it("en kjøring uten feil skriver ingen FALLBACK", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t });
    const res = await cli(["revoke-all", "--tenant", t, "--reason", "leak", "--confirm", t]);
    expect(res.code, res.out + res.err).toBe(0);
    expect(res.out).not.toContain("FALLBACK");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONNECTION_ID_RE, PROVIDER_VERIFICATION_ID_RE } from "@jarvis/contracts";
import { ACTOR, ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { testCatalog } from "../../../modules/core/test/support/connections-fakes.ts";
// @ts-expect-error - .mjs uten typer (delt med ops/security)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { ConnectionRegistry, withTenantTransaction } from "@jarvis/core";
import { CONNECTIONS_COMMANDS, ConnectionsCliUsageError, parseConnectionsCliArgs, rollbackPool, runConnectionsCli, type ConnectionsCliContext } from "../src/connections-cli.ts";

/**
 * WP-MC6a (K8): eier-CLI-en for tilkoblingsregisteret mot EKTE Postgres med en ADMIN-pool (som `migrate`-tjenesten pa NAS): bruksfeil FORAN databasen (exit 2, poolen aldri rort), dry-run som aldri skriver (operasjonen rulles tilbake) og som er lik utforelsen, typet
 * bekreftelse (tilkoblings-/verifiserings-id eller tenant), fast arsak, regelavvisninger med KUN koden (aldri verdien), planen skrives forst etter at dry-run er godkjent, nodbrems og sveip med tall i dry-run lik tall ved utforelse, rader som ikke lar seg tolke
 * (ADVARSEL, exit 3 for nodbrems og sveip), provider-verifisering, terminalSafe og at `status` kun leser variabler migrate-tjenesten faktisk far. Alt sammensatt; ingen faste verdier som ligner hemmeligheter.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const A = "tenant-a";
const B = "tenant-b";
const OWNER = "person-owner";
const CONN = `conn_${"a".repeat(26)}`;
const PVER = `pver_${"a".repeat(26)}`;
const SREF = `sref_${"a".repeat(26)}`;
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;
const tokenLike = ["wk", "live", "Abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
/** En frist et halvt år frem, regnet fra kjøretidspunktet: en fast dato blir fortid (`expiry_invalid`) når kalenderen passerer den. */
const FUTURE_DAY = new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10);
/** Styre-, retnings- og skjulte tegn (kodepunkter, ikke et regulært uttrykk med bokstavelige tegn). */
const hasControlOrBidi = (line: string): boolean =>
  [...line].some((ch) => {
    const c = ch.codePointAt(0) as number;
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
  });

let kit: ConnectionsKit;
let tenantSeq = 0;
const freshTenant = async (): Promise<string> => {
  tenantSeq += 1;
  const tenant = `tenant-cli-${tenantSeq}`;
  await kit.addTenant(tenant);
  return tenant;
};

function context(over: Partial<ConnectionsCliContext>, io: { out: string[]; err: string[] }): ConnectionsCliContext {
  return {
    owner: { owner_person_id: OWNER }, pool: kit.db.admin, env: { JARVIS_MC_CONNECTIONS: "observe", JARVIS_ENV: "prod" }, catalog: testCatalog(), signals: kit.signals,
    io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, ...over
  };
}
async function cli(argv: string[], over: Partial<ConnectionsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const code = await runConnectionsCli(argv, context(over, io));
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const counts = async (): Promise<Record<string, number>> =>
  (await kit.db.admin.query(
    `SELECT (SELECT count(*) FROM service_connections)::int AS conns, (SELECT count(*) FROM service_connection_events)::int AS events, (SELECT count(*) FROM provider_verifications)::int AS pvs,
            (SELECT count(*) FROM provider_verification_events)::int AS pvevents, (SELECT count(*) FROM audit_events WHERE type LIKE 'connection.%' OR type LIKE 'provider_verification.%')::int AS audit`
  )).rows[0] as Record<string, number>;
const statusOf = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM service_connections WHERE connection_id = $1", [id])).rows[0].status as string;

/** `register`-argumenter; en verdi på `null` fjerner flagget. */
function regArgs(over: Record<string, string | null> = {}, tenant = A): string[] {
  // (kit finnes ikke ved innsamling av tabelltestene: der er etiketten en fast, ugyldig-uavhengig verdi som aldri nar databasen)
  const base: Record<string, string | null> = { "--tenant": tenant, "--environment": "prod", "--mode": "organization_owned", "--connector": "slack", "--label": kit === undefined ? "acct_static" : kit.label(), "--data-class": "BUSINESS_CONFIDENTIAL" };
  return ["register", ...Object.entries({ ...base, ...over }).filter(([, v]) => v !== null).flatMap(([k, v]) => [k, v as string])];
}
/** Id-en til den NYE raden: «Utført: registrert conn_...». (ADVARSEL-linjene om overlapp (F1) nevner andre rader FØR denne linjen, så første conn_ i utskriften er ikke alltid den nye raden.) */
const connIdOf = (out: string): string => {
  const created = /Utført: registrert (conn_[a-z2-7]{26})/.exec(out);
  return created !== null ? (created[1] as string) : (/conn_[a-z2-7]{26}/.exec(out) as RegExpExecArray)[0];
};
async function registerVia(over: Record<string, string | null> = {}, tenant = A): Promise<string> {
  const res = await cli([...regArgs(over, tenant), "--confirm", tenant]);
  expect(res.code, res.err + res.out).toBe(0);
  return connIdOf(res.out);
}

let confSeq = 0;
async function confirmation(tenant: string, person: string, tool: string): Promise<string> {
  const id = `conf-cli-${++confSeq}`;
  await kit.db.admin.query(
    `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, status, expires_at)
     VALUES ($1,$2,$3,$4,'send','fp','bh',$5,'{}'::jsonb,'pending', now() + interval '5 minutes')`,
    [id, tenant, person, tool, `n-cli-${confSeq}`]
  );
  return id;
}
const confStatus = async (id: string): Promise<string> => (await kit.db.admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-cli", [A, B]);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

describe("A: bruksfeil avvises FORAN databasen (exit 2, poolen aldri rort)", () => {
  const usage = async (argv: string[]): Promise<{ code: number; err: string; out: string }> => {
    const res = await cli(argv, { pool: explode });
    return { code: res.code, err: res.err, out: res.out };
  };
  const base = (): string[] => regArgs();
  const replace = (argv: string[], flag: string, value: string): string[] => argv.map((x, i, a) => (a[i - 1] === flag ? value : x));
  const cases: Array<[string, string[]]> = [
    ["ingen kommando", []], ["ukjent kommando", ["slett"]], ["feil store bokstaver", ["STATUS"]], ["prototype-nokkel som kommando", ["constructor"]], ["prototype-nokkel som kommando 2", ["__proto__"]],
    ["ukjent flagg", ["list", "--tenant", A, "--feil", "x"]], ["flagg uten verdi", ["list", "--tenant"]], ["verdi som ser ut som flagg", ["list", "--tenant", "--environment"]], ["duplikat", ["list", "--tenant", A, "--tenant", B]],
    ["uventet argument", ["list", "--tenant", A, "extra"]], ["pakrevd mangler", ["list"]], ["bool med duplikat", ["sweep", "--all", "--all"]], ["flagg fra en annen kommando", ["list", "--tenant", A, "--confirm", A]],
    ["bool-flagg til en kommando uten", ["list", "--tenant", A, "--all"]], ["bool-flagg til feil kommando", ["suspend", "--tenant", A, "--connection", CONN, "--reason", "owner_decision", "--allow-unverified"]],
    ["tom tenant", ["list", "--tenant", " "]],
    ["connection feil form", ["show", "--tenant", A, "--connection", "conn_kort"]], ["connection store bokstaver", ["show", "--tenant", A, "--connection", `conn_${"A".repeat(26)}`]],
    ["connection med 8 og 9 (ikke base32)", ["show", "--tenant", A, "--connection", `conn_${"8".repeat(26)}`]], ["connection med feil prefiks", ["show", "--tenant", A, "--connection", `sref_${"a".repeat(26)}`]],
    ["miljo ukjent", ["list", "--tenant", A, "--environment", "production"]], ["status ukjent", ["list", "--tenant", A, "--status", "alive"]], ["modus ukjent", ["list", "--tenant", A, "--mode", "owner"]],
    ["connector store bokstaver", ["list", "--tenant", A, "--connector", "Slack"]], ["connector for kort", ["list", "--tenant", A, "--connector", "s"]],
    ["register: etikett med @", replace(base(), "--label", "person@example.invalid")], ["register: etikett store bokstaver", replace(base(), "--label", "Support")], ["register: etikett for kort", replace(base(), "--label", "a")],
    ["register: etikett starter med siffer", replace(base(), "--label", "1abc")], ["register: etikett med mellomrom", replace(base(), "--label", "a b")], ["register: etikett for lang (41)", replace(base(), "--label", `a${"b".repeat(40)}`)],
    ["register: datakasse ukjent", replace(base(), "--data-class", "S9")], ["register: datakasse med smaa bokstaver", replace(base(), "--data-class", "private")],
    ["register: secret-ref feil form", [...base(), "--secret-ref", "sref_kort"]], ["register: secret-ref med connection-prefiks", [...base(), "--secret-ref", CONN]],
    ["register: person feil tegn", regArgs({ "--mode": "delegated_user", "--data-class": "PRIVATE" }).concat(["--person", "bad person"])],
    ["register: delegated uten person", regArgs({ "--mode": "delegated_user", "--data-class": "PRIVATE" })], ["register: person uten delegated", [...base(), "--person", "p-1"]],
    ["register: omfang duplikat", [...base(), "--scopes", "a.read,a.read"]], ["register: omfang med mellomrom", [...base(), "--scopes", "a b"]], ["register: tomt omfangsledd", [...base(), "--scopes", "a,,b"]],
    ["register: for mange omfang (33)", [...base(), "--scopes", Array.from({ length: 33 }, (_, i) => `s${i}`).join(",")]],
    ["verify: utfall ukjent", ["verify", "--tenant", A, "--connection", CONN, "--outcome", "maybe"]], ["verify: dato i morgen", ["verify", "--tenant", A, "--connection", CONN, "--outcome", "verified", "--expires", "i morgen"]],
    ["verify: umulig dato", ["verify", "--tenant", A, "--connection", CONN, "--outcome", "verified", "--expires", "2026-13-45"]], ["verify: dato uten sone", ["verify", "--tenant", A, "--connection", CONN, "--outcome", "verified", "--expires", "2027-01-01T10:00:00"]],
    ["verify: frist med failed", ["verify", "--tenant", A, "--connection", CONN, "--outcome", "failed", "--expires", "2027-01-01"]],
    ["suspend: arsak leak (kun for tilbakekalling)", ["suspend", "--tenant", A, "--connection", CONN, "--reason", "leak"]], ["resume: arsak leak", ["resume", "--tenant", A, "--connection", CONN, "--reason", "leak"]],
    ["revoke: arsak superseded", ["revoke", "--tenant", A, "--connection", CONN, "--reason", "superseded"]], ["retire: arsak leak", ["retire", "--tenant", A, "--connection", CONN, "--reason", "leak"]],
    ["suspend-all: arsak offboarding", ["suspend-all", "--tenant", A, "--reason", "offboarding"]], ["revoke-all: arsak org_suspended", ["revoke-all", "--tenant", A, "--reason", "org_suspended"]],
    ["suspend: arsak mangler", ["suspend", "--tenant", A, "--connection", CONN]],
    ["sweep: verken tenant eller --all", ["sweep"]], ["sweep: begge", ["sweep", "--all", "--tenant", A]], ["sweep: limit 0", ["sweep", "--tenant", A, "--limit", "0"]], ["sweep: limit tekst", ["sweep", "--tenant", A, "--limit", "abc"]],
    ["sweep: limit 10000", ["sweep", "--tenant", A, "--limit", "10000"]],
    ["provider-list uten tenant", ["provider-list"]], ["provider-list: provider store bokstaver", ["provider-list", "--tenant", A, "--provider", "OpenAI"]],
    ["provider-seed: duplikat", ["provider-seed", "--tenant", A, "--providers", "openai,openai"]], ["provider-seed: tom liste", ["provider-seed", "--tenant", A, "--providers", ""]], ["provider-seed: ugyldig slug", ["provider-seed", "--tenant", A, "--providers", "openai,Bad"]],
    ["provider-set: verifisering feil form", ["provider-set", "--tenant", A, "--verification", "pver_x", "--to", "pending"]], ["provider-set: maal ukjent", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "done"]],
    ["provider-set: passed uten evidens", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "passed"]], ["provider-set: waived uten evidens", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "waived"]],
    ["provider-set: evidens med mellomrom", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "passed", "--evidence", "a b"]],
    ["provider-set: frist med failed", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "failed", "--expires", "2027-01-01"]], ["provider-set: frist med pending", ["provider-set", "--tenant", A, "--verification", PVER, "--to", "pending", "--expires", "2027-01-01"]],
    ["provider-rerun: arsak er ikke en rerun-arsak", ["provider-rerun", "--tenant", A, "--provider", "openai", "--reason", "leak"]], ["provider-rerun: arsak waived_by_owner", ["provider-rerun", "--tenant", A, "--provider", "openai", "--reason", "waived_by_owner"]],
    ["provider-rerun: kind ukjent", ["provider-rerun", "--tenant", A, "--provider", "openai", "--reason", "terms_changed", "--kind", "both"]]
  ];
  for (const [name, argv] of cases) {
    it(`${name}`, async () => {
      const res = await usage(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("bruk:");
      expect(res.out).toBe("");
    });
  }

  it("et argument uten -- har sin egen melding (uventet argument), og et ukjent flagg gjengis ikke men lister de gyldige", async () => {
    const stray = await usage(["list", "--tenant", A, "extra"]);
    expect(stray.code).toBe(2);
    expect(stray.err).toContain("uventet argument (flagg starter med --)");
    expect(stray.err).not.toContain("ukjent flagg");
    const unknownFlag = await usage(["list", "--tenant", A, "--feil", "x"]);
    expect(unknownFlag.err).toContain("ukjent flagg for list (gyldige:");
    expect(unknownFlag.err).not.toContain("--feil");
  });

  it("en feil verdi gjentas aldri i meldingen (en verdi-lignende tekst i --label/--connector/--provider/--providers/--evidence/--secret-ref/--person echoes ikke)", async () => {
    for (const flag of ["--label", "--connector", "--provider", "--secret-ref", "--person", "--data-class"]) {
      const argv = base().includes(flag) ? replace(base(), flag, tokenLike) : [...base(), flag, tokenLike];
      const res = await usage(argv);
      expect(res.code, flag).toBe(2);
      expect(res.err, flag).not.toContain(tokenLike);
    }
    for (const argv of [
      ["provider-list", "--tenant", A, "--provider", tokenLike], ["provider-seed", "--tenant", A, "--providers", `${tokenLike},x_y`], ["list", "--tenant", A, "--feil-flagg-med-verdi-lignende-navn", "x"],
      ["provider-set", "--tenant", A, "--verification", PVER, "--to", "passed", "--evidence", `${tokenLike} med mellomrom`], ["frem-og-tilbake", tokenLike]
    ]) {
      const res = await usage(argv);
      expect(res.code, argv.join(" ")).toBe(2);
      expect(`${res.out}\n${res.err}`, argv.join(" ")).not.toContain(tokenLike);
    }
  });

  it("alle kommandoene i fortegnelsen kan parses med gyldige minimumsargumenter, og parseren kaster ConnectionsCliUsageError", () => {
    expect(CONNECTIONS_COMMANDS).toEqual([
      "status", "list", "show", "register", "link", "verify", "activate", "suspend", "resume", "revoke", "retire", "suspend-all", "revoke-all", "sweep", "provider-list", "provider-seed", "provider-set", "provider-rerun"
    ]);
    expect(() => parseConnectionsCliArgs([])).toThrow(ConnectionsCliUsageError);
    expect(parseConnectionsCliArgs(["status"]).command).toBe("status");
    expect(parseConnectionsCliArgs(["sweep", "--all"]).bools.has("all")).toBe(true);
    expect(parseConnectionsCliArgs(["activate", "--tenant", A, "--connection", CONN, "--allow-unverified"]).bools.has("allow-unverified")).toBe(true);
    expect(parseConnectionsCliArgs(["verify", "--tenant", A, "--connection", CONN, "--outcome", "verified", "--expires", "2027-01-01T10:00:00Z"]).flags["expires"]).toBe("2027-01-01T10:00:00Z");
    expect(parseConnectionsCliArgs(["provider-set", "--tenant", A, "--verification", PVER, "--to", "passed", "--evidence", "doc:abc"]).flags["to"]).toBe("passed");
    expect(CONNECTION_ID_RE.test(CONN)).toBe(true);
    expect(PROVIDER_VERIFICATION_ID_RE.test(PVER)).toBe(true);
    expect(SREF.startsWith("sref_")).toBe(true);
  });

  it("eier-id som ikke kan vaere en aktor (mellomrom) gir exit 2 uten a rore databasen", async () => {
    const res = await cli(["status", "--tenant", A], { pool: explode, owner: { owner_person_id: "person owner" } });
    expect(res.code).toBe(2);
    expect(res.err).toContain("aktør");
  });
});

describe("B: register - dry-run, typet bekreftelse, regelavvisninger og utforelse", () => {
  it("dry-run (uten --confirm) skriver ingenting (ingen rad, hendelse, revisjon, provider-rad eller signal) men kjorer de faktiske reglene og skriver planen", async () => {
    const before = await counts();
    const sig = kit.signals.signals.length;
    const label = kit.label();
    const res = await cli(regArgs({ "--label": label, "--scopes": "chat.read,chat.write" }));
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("Plan (ingenting er skrevet ennå)");
    expect(res.out).toContain(`etikett ${label}`);
    expect(res.out).toContain("2 omfang");
    expect(res.out).toContain("vurdering: lovlig.");
    expect(res.out).toContain("DRY-RUN: ingenting er skrevet");
    expect(res.out).toContain(`--confirm ${A}`);
    expect(res.out).not.toMatch(/conn_[a-z2-7]{26}/);
    expect(await counts()).toEqual(before);
    expect(kit.signals.signals.length).toBe(sig);
  });

  it("feil --confirm (en annen tenant) gir exit 2 og skriver ingenting; riktig --confirm (tenant-id) registrerer med hendelse og revisjon uten etikett eller verdi i revisjonen", async () => {
    const before = await counts();
    const wrong = await cli([...regArgs(), "--confirm", B]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain(`--confirm må være NØYAKTIG ${A}`);
    expect(await counts()).toEqual(before);
    const label = kit.label();
    const id = await registerVia({ "--label": label, "--scopes": "chat.read" });
    expect(CONNECTION_ID_RE.test(id)).toBe(true);
    const after = await counts();
    expect(after).toEqual({ ...before, conns: before["conns"]! + 1, events: before["events"]! + 1, audit: before["audit"]! + 1 });
    const row = (await kit.db.admin.query("SELECT tenant_id, environment, mode, connector_id, account_label, status, verification_status, data_class, scopes, secret_ref_id, delegated_person_id, created_by FROM service_connections WHERE connection_id = $1", [id])).rows[0];
    expect(row).toMatchObject({
      tenant_id: A, environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: label, status: "pending", verification_status: "unverified", data_class: "BUSINESS_CONFIDENTIAL", scopes: ["chat.read"],
      secret_ref_id: null, delegated_person_id: null, created_by: `person:${OWNER}`
    });
    const audit = (await kit.db.admin.query("SELECT payload, person_id, decision FROM audit_events WHERE type = 'connection.registered' AND payload->>'connection_id' = $1", [id])).rows[0];
    expect(audit.person_id).toBe(OWNER);
    expect(audit.decision).toBe("ALLOW");
    expect(JSON.stringify(audit.payload)).not.toContain(label);
    expect(await kit.eventSummaries(id, A)).toEqual([">pending:registered:registered"]);
  });

  it("registrering mot et eksisterende secret_ref (samme tenant, miljo og connector) knytter det; ukjent, annen connector og annen tenant avvises med KUN koden", async () => {
    const good = await kit.secretRef(A, "prod", "slack");
    const id = await registerVia({ "--secret-ref": good });
    expect((await kit.registry.get(A, id))!.secret_ref_id).toBe(good);
    const otherConnector = await kit.secretRef(A, "prod", "google_calendar");
    const otherTenant = await kit.secretRef(B, "prod", "slack");
    const dev = await kit.secretRef(A, "dev", "slack");
    const revoked = await kit.secretRef(A, "prod", "slack", { status: "revoked" });
    const cases: Array<[string, string]> = [[SREF, "secret_ref_not_found"], [otherConnector, "secret_ref_mismatch"], [otherTenant, "secret_ref_not_found"], [dev, "secret_ref_mismatch"], [revoked, "secret_ref_not_live"]];
    for (const [ref, code] of cases) {
      const before = await counts();
      const res = await cli([...regArgs({ "--secret-ref": ref }), "--confirm", A]);
      expect(res.code, `${code}: ${res.err}`).toBe(3);
      expect(res.err, code).toContain(`avvist: ${code}`);
      expect(res.out, code).not.toContain("Plan (");
      expect(await counts(), code).toEqual(before);
    }
  });

  it("reglene gir exit 3 med KUN koden (aldri teksten du skrev) og INGEN plan: ukjent connector, finans-connector med feil modus, finansmodus med feil datakasse, delegert uten persondata, verdi-lignende etikett og omfang, konflikt, ukjent tenant, ukjent person", async () => {
    const dup = kit.label();
    await registerVia({ "--label": dup });
    const longRun = `a${"b".repeat(34)}`; // 35 tegn: innenfor etikettmonsteret (høyst 40) men en verdi-lignende rad (32 eller flere bokstaver/siffer)
    const cases: Array<[string[], string, string?]> = [
      [regArgs({ "--connector": "notaconnector" }), "connector_unknown"],
      [regArgs({ "--connector": "stripe" }), "connector_mode_mismatch"],
      [regArgs({ "--connector": "stripe", "--mode": "restricted_finance" }), "input_invalid", "finance_data_class_invalid"],
      [regArgs({ "--mode": "delegated_user", "--data-class": "PUBLIC_OR_LOW_SENSITIVITY", "--connector": "gmail" }).concat(["--person", "p-1"]), "input_invalid", "delegated_data_class_invalid"],
      [regArgs({ "--label": longRun }), "value_like", longRun],
      [regArgs({}).concat(["--scopes", tokenLike]), "value_like", tokenLike],
      [regArgs({ "--label": dup }), "conflict"],
      [regArgs({}, "tenant-ukjent"), "tenant_not_found"],
      [regArgs({ "--label": "acct-7654321" }), "input_invalid", "account_label_invalid"],
      [regArgs({ "--mode": "delegated_user", "--data-class": "PRIVATE", "--connector": "gmail" }).concat(["--person", "p-finnes-ikke"]), "member_unusable"]
    ];
    for (const [argv, code, problem] of cases) {
      const before = await counts();
      const tenant = argv[argv.indexOf("--tenant") + 1] as string;
      const res = await cli([...argv, "--confirm", tenant]);
      expect(res.code, `${code}: ${res.err}`).toBe(3);
      expect(res.err, code).toContain(`avvist: ${code}`);
      if (problem !== undefined && code === "input_invalid") expect(res.err, code).toContain(`(${problem})`);
      expect(res.err, code).toContain("ingenting er endret");
      expect(res.out, code).not.toContain("Plan (");
      expect(`${res.out}\n${res.err}`, code).not.toContain(longRun);
      expect(`${res.out}\n${res.err}`, code).not.toContain(tokenLike);
      expect(await counts(), code).toEqual(before);
    }
  });

  it("en dry-run av en ugyldig registrering avvises ogsa uten --confirm (exit 3): reglene er de samme", async () => {
    const res = await cli(regArgs({ "--connector": "notaconnector" }));
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist: connector_unknown");
  });

  it("ai_provider med persondata: dry-run seeder ingen provider-rader, utforelsen seeder juridisk og teknisk rad (not_started) og planen sier at de sperrer; uten persondata seedes ingenting", async () => {
    const t = await freshTenant();
    const before = await counts();
    const dry = await cli(regArgs({ "--mode": "ai_provider", "--connector": "openai", "--data-class": "PRIVATE" }, t));
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("MERK: provider-verifiseringen for openai startes");
    expect(dry.out).toContain("AI-utsending av persondata");
    expect(await counts()).toEqual(before);
    await registerVia({ "--mode": "ai_provider", "--connector": "openai", "--data-class": "PRIVATE" }, t);
    const after = await counts();
    expect(after["pvs"]).toBe(before["pvs"]! + 2);
    expect(after["pvevents"]).toBe(before["pvevents"]! + 2);
    expect((await kit.providers.list(t, { provider: "openai" })).map((r) => `${r.kind}:${r.status}`)).toEqual(["legal:not_started", "technical:not_started"]);
    const low = await freshTenant();
    const lowBefore = await counts();
    const res = await cli([...regArgs({ "--mode": "ai_provider", "--connector": "openai", "--data-class": "PUBLIC_OR_LOW_SENSITIVITY" }, low), "--confirm", low]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).not.toContain("MERK: provider-verifiseringen");
    expect((await counts())["pvs"]).toBe(lowBefore["pvs"]);
  });

  it("delegert registrering krever et brukbart medlem og persondata; personen vises i planen og i raden", async () => {
    const t = await freshTenant();
    const person = await kit.member(t);
    const id = await registerVia({ "--mode": "delegated_user", "--data-class": "PRIVATE", "--connector": "gmail", "--person": person }, t);
    const row = await kit.registry.get(t, id);
    expect(row).toMatchObject({ mode: "delegated_user", delegated_person_id: person, data_class: "PRIVATE", status: "pending" });
    const suspendedMember = await kit.member(t, { status: "suspended" });
    const res = await cli([...regArgs({ "--mode": "delegated_user", "--data-class": "PRIVATE", "--connector": "gmail", "--person": suspendedMember }, t), "--confirm", t]);
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist: member_unusable");
  });
});

describe("C: livslop pa en tilkobling (--confirm = tilkoblings-id)", () => {
  it("link: dry-run endrer ikke, feil bekreftelse (tenant i stedet for id) avvises, riktig bekreftelse knytter med hendelse og revisjon, og samme ref igjen er en no-op", async () => {
    const t = await freshTenant();
    const id = await registerVia({}, t);
    const ref = await kit.secretRef(t, "prod", "slack");
    const before = await counts();
    const dry = await cli(["link", "--tenant", t, "--connection", id, "--secret-ref", ref]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`--confirm ${id}`);
    expect(dry.out).toContain("vurdering: lovlig (endrer secret_ref)");
    expect((await kit.registry.get(t, id))!.secret_ref_id).toBeNull();
    expect(await counts()).toEqual(before);
    const wrong = await cli(["link", "--tenant", t, "--connection", id, "--secret-ref", ref, "--confirm", t]);
    expect(wrong.code).toBe(2);
    expect((await kit.registry.get(t, id))!.secret_ref_id).toBeNull();
    const done = await cli(["link", "--tenant", t, "--connection", id, "--secret-ref", ref, "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain(`Utført: ${id} er knyttet til ${ref}`);
    expect((await kit.registry.get(t, id))!.secret_ref_id).toBe(ref);
    expect(await kit.eventSummaries(id, t)).toEqual([">pending:registered:registered", "pending>pending:linked:secret_ref_linked"]);
    const again = await cli(["link", "--tenant", t, "--connection", id, "--secret-ref", ref, "--confirm", id]);
    expect(again.out).toContain("Ingen endring");
    expect((await counts())["events"]).toBe(before["events"]! + 1);
  });

  it("verify registrerer et RESULTAT (ingen leverandorkall): verified med frist, failed gir degraded for en aktiv tilkobling; en frist i fortiden avvises (expiry_invalid)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const id = row.connection_id;
    const dry = await cli(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", FUTURE_DAY]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("Ingen leverandørkall gjøres her");
    expect(dry.out).toContain("DRY-RUN");
    expect((await kit.registry.get(t, id))!.verification_expires_at).toBeNull();
    const done = await cli(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", FUTURE_DAY, "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect((await kit.registry.get(t, id))!.verification_expires_at).toBe(`${FUTURE_DAY}T00:00:00.000Z`);
    const past = await cli(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--expires", "2020-01-01", "--confirm", id]);
    expect(past.code).toBe(3);
    expect(past.err).toContain("avvist: expiry_invalid");
    const failed = await cli(["verify", "--tenant", t, "--connection", id, "--outcome", "failed", "--confirm", id]);
    expect(failed.code, failed.err).toBe(0);
    expect(failed.out).toContain("verifisering=failed, status=degraded");
    expect(await statusOf(id)).toBe("degraded");
    const again = await cli(["verify", "--tenant", t, "--connection", id, "--outcome", "failed", "--confirm", id]);
    expect(again.out).toContain("Ingen endring");
  });

  it("activate: uten verifisering not_verified, uten secret_ref secret_ref_required, --allow-unverified er eierens uttrykkelige valg (arsak owner_decision); en verifisert tilkobling aktiveres med arsak verified", async () => {
    const t = await freshTenant();
    const bare = await registerVia({}, t);
    const noRef = await cli(["activate", "--tenant", t, "--connection", bare, "--confirm", bare]);
    expect(noRef.code).toBe(3);
    expect(noRef.err).toContain("avvist: secret_ref_required");
    const ref = await kit.secretRef(t, "prod", "slack");
    const linked = await registerVia({ "--secret-ref": ref }, t);
    const notVerified = await cli(["activate", "--tenant", t, "--connection", linked, "--confirm", linked]);
    expect(notVerified.code).toBe(3);
    expect(notVerified.err).toContain("avvist: not_verified");
    expect(await statusOf(linked)).toBe("pending");
    const dry = await cli(["activate", "--tenant", t, "--connection", linked, "--allow-unverified"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("UVERIFISERT aktivering er ditt uttrykkelige valg");
    expect(await statusOf(linked)).toBe("pending");
    const done = await cli(["activate", "--tenant", t, "--connection", linked, "--allow-unverified", "--confirm", linked]);
    expect(done.code, done.err).toBe(0);
    expect(await statusOf(linked)).toBe("active");
    expect((await kit.eventSummaries(linked, t)).slice(-1)).toEqual(["pending>active:activated:owner_decision"]);
    const ref2 = await kit.secretRef(t, "prod", "slack");
    const verified = await registerVia({ "--secret-ref": ref2 }, t);
    expect((await cli(["verify", "--tenant", t, "--connection", verified, "--outcome", "verified", "--confirm", verified])).code).toBe(0);
    expect((await cli(["activate", "--tenant", t, "--connection", verified, "--confirm", verified])).code).toBe(0);
    expect((await kit.eventSummaries(verified, t)).slice(-1)).toEqual(["pending>active:activated:verified"]);
  });

  it("suspend -> resume: dry-run endrer ikke og sender ikke signal; bekreftelsen er tilkoblings-id; resume gar tilbake til det den var; en ny suspendering er en no-op", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const id = row.connection_id;
    const before = await counts();
    const sig = kit.signals.ofKind("suspended").length;
    const dry = await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`--confirm ${id}`);
    expect(dry.out).toContain("vurdering: lovlig (active -> suspended)");
    expect(dry.out).toContain("MERK: dette stopper kall via tilkoblingsregisteret");
    expect(await statusOf(id)).toBe("active");
    expect(await counts()).toEqual(before);
    expect(kit.signals.ofKind("suspended").length).toBe(sig);
    expect((await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", t])).code).toBe(2);
    const done = await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "incident_suspected", "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain(`Utført: ${id} er nå suspended`);
    expect(done.out).toContain("Håndhevelsen er UMIDDELBAR");
    expect(await statusOf(id)).toBe("suspended");
    expect(kit.signals.ofKind("suspended").length).toBe(sig + 1);
    const again = await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(again.out).toContain("Ingen endring");
    const resumed = await cli(["resume", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(resumed.code, resumed.err).toBe(0);
    expect(resumed.out).not.toContain("Håndhevelsen er UMIDDELBAR");
    expect(await statusOf(id)).toBe("active");
    expect((await kit.eventSummaries(id, t)).slice(-2)).toEqual(["active>suspended:suspended:incident_suspected", "suspended>active:resumed:owner_decision"]);
  });

  it("revoke: utloper ventende bekreftelser for connectorens verktoy og teller berorte jobber (rapportert i dry-run OG utforelse, tallene er like); signal og revisjon kun ved utforelse; kommer aldri tilbake (resume avvist)", async () => {
    const t = await freshTenant();
    const person = await kit.member(t);
    const row = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    const id = row.connection_id;
    const c1 = await confirmation(t, person, "calendar");
    const other = await confirmation(t, person, "drive");
    await kit.db.admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1,$2,$3,'g','running',$4::jsonb)", [`task-cli-${t}`, t, person, JSON.stringify({ allowed_tools: ["calendar"] })]);
    const sig = kit.signals.ofKind("revoked").length;
    const dry = await cli(["revoke", "--tenant", t, "--connection", id, "--reason", "leak"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("ville skje i samme transaksjon: 1 ventende bekreftelse(r)");
    expect(dry.out).toContain("1 levende delegert(e) jobb(er) berørt");
    expect(await confStatus(c1)).toBe("pending");
    expect(await statusOf(id)).toBe("active");
    expect(kit.signals.ofKind("revoked").length).toBe(sig);
    const done = await cli(["revoke", "--tenant", t, "--connection", id, "--reason", "leak", "--confirm", id]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("utført i samme transaksjon: 1 ventende bekreftelse(r)");
    expect(done.out).toContain("1 levende delegert(e) jobb(er) berørt");
    expect(await confStatus(c1)).toBe("expired");
    expect(await confStatus(other)).toBe("pending");
    expect(await statusOf(id)).toBe("revoked");
    expect(kit.signals.ofKind("revoked").length).toBe(sig + 1);
    expect((await kit.auditRows(t, "connection.revoked"))[0]).toMatchObject({ decision: "ALLOW", reason: "leak", person_id: OWNER });
    const resume = await cli(["resume", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(resume.code).toBe(3);
    expect(resume.err).toContain("avvist: transition_illegal");
    expect(resume.out).not.toContain("Plan (");
  });

  it("retire etter revoke er lovlig og frigir etiketten til en ny registrering; ulovlige overganger gir transition_illegal (exit 3) uten plan; en id i en annen tenant og en ukjent id gir «finnes ikke»", async () => {
    const t = await freshTenant();
    const label = kit.label();
    const row = await kit.active({ tenant_id: t, account_label: label });
    const id = row.connection_id;
    expect((await cli(["revoke", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id])).code).toBe(0);
    const dup = await cli([...regArgs({ "--label": label }, t), "--confirm", t]);
    expect(dup.code).toBe(3);
    expect(dup.err).toContain("avvist: conflict");
    const retired = await cli(["retire", "--tenant", t, "--connection", id, "--reason", "superseded", "--confirm", id]);
    expect(retired.code, retired.err).toBe(0);
    expect(await statusOf(id)).toBe("retired");
    expect((await cli([...regArgs({ "--label": label }, t), "--confirm", t])).code).toBe(0);
    const illegal = await cli(["revoke", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(illegal.code).toBe(3);
    expect(illegal.err).toContain("avvist: transition_illegal");
    expect(illegal.out).not.toContain("Plan (");
    const resumeActive = await kit.active({ tenant_id: t });
    const notSuspended = await cli(["resume", "--tenant", t, "--connection", resumeActive.connection_id, "--reason", "owner_decision"]);
    expect(notSuspended.code).toBe(3);
    expect(notSuspended.err).toContain("avvist: transition_illegal");
    const cross = await cli(["suspend", "--tenant", B, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    expect(cross.code).toBe(3);
    expect(cross.err).toContain("finnes ikke");
    const missing = await cli(["revoke", "--tenant", t, "--connection", CONN, "--reason", "owner_decision"]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("finnes ikke");
    expect(await statusOf(id)).toBe("retired");
  });
});

describe("D: nodbrems for hele organisasjonen (suspend-all / revoke-all, --confirm = tenant-id)", () => {
  it("tall i dry-run er lik tall ved utforelse; filtrene (miljo, connector, modus) avgrenser; andre tenanter, allerede stoppede rader og andre miljo er urorte; revoke-all tar ogsa suspenderte", async () => {
    const t = await freshTenant();
    const other = await freshTenant();
    const c1 = await kit.active({ tenant_id: t, connector_id: "slack" });
    const c2 = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    const c3 = await kit.register({ tenant_id: t, connector_id: "gmail" });
    const c4 = await kit.active({ tenant_id: t, connector_id: "slack", environment: "dev" });
    const done = await kit.active({ tenant_id: t, connector_id: "google_drive" });
    await kit.registry.suspend(t, done.connection_id, "owner_decision", ACTOR);
    const foreign = await kit.active({ tenant_id: other, connector_id: "slack" });
    const eventsBefore = (await kit.registry.events(t, done.connection_id)).length;
    const before = await counts();
    const dry = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("4 levende tilkoblinger treffer filteret, 4 ville bli endret");
    expect(dry.out).toContain(`--confirm ${t}`);
    expect(await counts()).toEqual(before);
    expect(await statusOf(c1.connection_id)).toBe("active");
    const wrong = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected", "--confirm", other]);
    expect(wrong.code).toBe(2);
    expect(await statusOf(c1.connection_id)).toBe("active");
    const sig = kit.signals.ofKind("suspended").length;
    const filtered = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected", "--environment", "dev", "--confirm", t]);
    expect(filtered.code, filtered.err).toBe(0);
    expect(filtered.out).toContain("Utført: 1 levende tilkoblinger traff filteret, 1 endret");
    expect(await statusOf(c4.connection_id)).toBe("suspended");
    expect(await statusOf(c1.connection_id)).toBe("active");
    const all = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected", "--confirm", t]);
    expect(all.code, all.err).toBe(0);
    expect(all.out).toContain("Utført: 3 levende tilkoblinger traff filteret, 3 endret");
    for (const row of [c1, c2, c3]) expect(await statusOf(row.connection_id)).toBe("suspended");
    expect(await statusOf(foreign.connection_id)).toBe("active");
    expect((await kit.registry.events(t, done.connection_id)).length).toBe(eventsBefore);
    expect(kit.signals.ofKind("suspended").length).toBe(sig + 4);
    const byConnector = await cli(["revoke-all", "--tenant", t, "--reason", "offboarding", "--connector", "slack"]);
    expect(byConnector.out).toContain("2 levende tilkoblinger treffer filteret, 2 ville bli endret");
    const revoke = await cli(["revoke-all", "--tenant", t, "--reason", "offboarding", "--confirm", t]);
    expect(revoke.code, revoke.err).toBe(0);
    expect(revoke.out).toContain("Utført: 5 levende tilkoblinger traff filteret, 5 endret");
    for (const row of [c1, c2, c3, c4, done]) expect(await statusOf(row.connection_id)).toBe("revoked");
    expect(await statusOf(foreign.connection_id)).toBe("active");
    const again = await cli(["revoke-all", "--tenant", t, "--reason", "offboarding", "--confirm", t]);
    expect(again.out).toContain("0 levende tilkoblinger traff filteret, 0 endret");
    const byMode = await cli(["suspend-all", "--tenant", other, "--reason", "owner_decision", "--mode", "delegated_user"]);
    expect(byMode.out).toContain("0 levende tilkoblinger treffer filteret");
  });

  it("en rad som ikke lar seg tolke er IKKE nadd: tydelig ADVARSEL med id, exit 3 bade i dry-run og ved utforelse; de lesbare radene endres likevel", async () => {
    const t = await freshTenant();
    const good = await kit.active({ tenant_id: t });
    const bad = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    const dry = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected"]);
    expect(dry.code).toBe(3);
    expect(dry.out).toContain("KJØRINGEN HAR IKKE NÅDD ALLE");
    expect(dry.out).toContain(bad.connection_id);
    expect(dry.out).toContain("1 levende tilkoblinger treffer filteret");
    expect(await statusOf(good.connection_id)).toBe("active");
    const done = await cli(["suspend-all", "--tenant", t, "--reason", "incident_suspected", "--confirm", t]);
    expect(done.code).toBe(3);
    expect(done.out).toContain("KJØRINGEN HAR IKKE NÅDD ALLE");
    expect(done.out).toContain("De er ikke endret (exit 3)");
    expect(await statusOf(good.connection_id)).toBe("suspended");
    expect(await statusOf(bad.connection_id)).toBe("active");
  });
});

describe("D2: en uventet feil på ÉN tilkobling i en nødbrems er aldri «ok» (exit 3), i dry-run og ved utførelse", () => {
  /** En pool som sabotasjerer de nummererte `connect`-kallene (fra 1; dry-run og utførelse deler telleren): kall 1 = listen, deretter én per tilkobling. */
  function flakyPool(failOn: readonly number[]): { pool: import("pg").Pool; connects: () => number } {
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
    return { pool: pool as unknown as import("pg").Pool, connects: () => n };
  }
  const twoPending = async (): Promise<{ tenant: string; ids: string[] }> => {
    const tenant = await freshTenant();
    return { tenant, ids: [await registerVia({}, tenant), await registerVia({}, tenant)] };
  };

  it("dry-run: en rad som feiler gir exit 3 og vurderingen sier FEILET (uten --confirm skrives ingenting uansett)", async () => {
    const { tenant, ids } = await twoPending();
    const probe = flakyPool([2]);
    const res = await cli(["suspend-all", "--tenant", tenant, "--reason", "owner_decision"], { pool: probe.pool });
    expect(res.code, res.out + res.err).toBe(3);
    expect(res.out).toContain("1 FEILET");
    expect(res.out).toContain("vurdering:");
    for (const id of ids) expect(await statusOf(id)).toBe("pending");
  });

  it("dry-run som selv feiler stopper utførelsen: exit 3 og INGEN skriving, også med riktig --confirm (en uventet feil i forhåndsvisningen er aldri grunnlag for å utføre)", async () => {
    const { tenant, ids } = await twoPending();
    const probe = flakyPool([2]);
    const res = await cli(["suspend-all", "--tenant", tenant, "--reason", "owner_decision", "--confirm", tenant], { pool: probe.pool });
    expect(res.code, res.out + res.err).toBe(3);
    expect(res.out).not.toContain("Utført:");
    expect(probe.connects()).toBe(3);
    for (const id of ids) expect(await statusOf(id)).toBe("pending");
  });

  it("utførelse: en rad som feiler (etter en ren dry-run) gir exit 3 med FEILET i meldingen, og den andre raden er endret (én feil stopper ikke resten)", async () => {
    const { tenant, ids } = await twoPending();
    // dry-run: kall 1 (liste), 2 og 3 (rader); utførelse: kall 4 (liste), 5 (første rad feiler) og 6 (andre rad)
    const probe = flakyPool([5]);
    const res = await cli(["suspend-all", "--tenant", tenant, "--reason", "owner_decision", "--confirm", tenant], { pool: probe.pool });
    expect(res.code, res.out + res.err).toBe(3);
    expect(res.out).toContain("Utført: 2 levende tilkoblinger traff filteret, 1 endret");
    expect(res.out).toContain("1 FEILET");
    expect((await Promise.all(ids.map(statusOf))).sort()).toEqual(["pending", "suspended"]);
  });
});

describe("E: sveip (periodisk gjennomgang)", () => {
  async function sweepSetup(): Promise<{ t: string; delegatedId: string; degradedId: string }> {
    const t = await freshTenant();
    const person = await kit.member(t);
    const delegated = await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
    const rotating = await kit.active({ tenant_id: t, connector_id: "slack" });
    await kit.setSecretRefStatus(t, rotating.secret_ref_id as string, "rotation_required");
    await kit.setMember(person, t, { status: "suspended" });
    return { t, delegatedId: delegated.connection_id, degradedId: rotating.connection_id };
  }

  it("dry-run viser hva sveipet ville gjort (tall lik utforelsen) uten a skrive; utforelsen strammer inn og speiler rotasjon som degraded; en ny kjoring er idempotent; bekreftelsen er tenant-id", async () => {
    const { t, delegatedId, degradedId } = await sweepSetup();
    const before = await counts();
    const dry = await cli(["sweep", "--tenant", t]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain(`${t}: 2 levende gjennomgått; ville suspendert 1, tilbakekalt 0, degradert 1, gjenopprettet 0, verifisering utløpt 0, provider-verifiseringer utløpt 0; hoppet over 0, feilet 0, ikke tolkbare 0`);
    expect(dry.out).toContain(`--confirm ${t}`);
    expect(await counts()).toEqual(before);
    expect(await statusOf(delegatedId)).toBe("active");
    const wrong = await cli(["sweep", "--tenant", t, "--confirm", B]);
    expect(wrong.code).toBe(2);
    expect(await statusOf(delegatedId)).toBe("active");
    const done = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain(`${t}: 2 levende gjennomgått; suspendert 1, tilbakekalt 0, degradert 1, gjenopprettet 0`);
    expect(done.out).toContain("Håndhevelsen er UMIDDELBAR");
    expect(await statusOf(delegatedId)).toBe("suspended");
    expect(await statusOf(degradedId)).toBe("degraded");
    expect((await kit.eventSummaries(delegatedId, t)).slice(-1)).toEqual(["active>suspended:suspended:member_unusable"]);
    expect((await kit.registry.events(t, delegatedId)).slice(-1)[0]!.actor).toBe("system:connection_sweep");
    const again = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(again.code, again.err).toBe(0);
    expect(again.out).toContain(`${t}: 2 levende gjennomgått; suspendert 0, tilbakekalt 0, degradert 0, gjenopprettet 0`);
    expect(again.out).not.toContain("Håndhevelsen er UMIDDELBAR");
  });

  it("provider-verifiseringer som er utlopt far expired (utlopt = sperrer igjen); det vises i dry-run og utforelse", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_exp"], ACTOR);
    await kit.passProvider(t, "prov_exp", new Date(Date.now() + 86_400_000));
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET expires_at = now() - interval '1 hour' WHERE tenant_id = $1", [t]), true);
    const dry = await cli(["sweep", "--tenant", t]);
    expect(dry.out).toContain("provider-verifiseringer utløpt 2");
    expect((await kit.providers.list(t)).map((r) => r.status)).toEqual(["passed", "passed"]);
    const done = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("provider-verifiseringer utløpt 2");
    expect((await kit.providers.list(t)).map((r) => r.status)).toEqual(["expired", "expired"]);
  });

  it("--limit avgrenser og er et TAK NADD (exit 3: ikke alle er gjennomgatt); uten tak er det exit 0", async () => {
    const t = await freshTenant();
    for (let i = 0; i < 3; i += 1) await kit.register({ tenant_id: t });
    const limited = await cli(["sweep", "--tenant", t, "--limit", "2"]);
    expect(limited.code).toBe(3);
    expect(limited.out).toContain("2 levende gjennomgått");
    expect(limited.out).toContain("TAK NÅDD");
    const full = await cli(["sweep", "--tenant", t, "--limit", "3"]);
    expect(full.code, full.err).toBe(0);
    expect(full.out).not.toContain("TAK NÅDD");
  });

  it("--all: bekreftelsen er «all» (en tenant-id avvises, exit 2), dry-run skriver ingenting, og utforelsen gjennomgar alle tenanter", async () => {
    const { t, delegatedId } = await sweepSetup();
    // tidligere tester i filen har forgiftet rader i ANDRE tenanter (de skal nås av --all og gi exit 3); denne testen gjelder bekreftelsen og dry-run, så radene repareres først
    await kit.txn((cl) => cl.query("UPDATE service_connections SET created_at = now(), status_changed_at = now() WHERE created_at = 'infinity' OR status_changed_at = 'infinity'"), true);
    const before = await counts();
    const dry = await cli(["sweep", "--all"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("ALLE tenanter");
    expect(dry.out).toContain("--confirm all");
    expect(dry.out).toMatch(/\d+ tenanter gjennomgått/);
    expect(await counts()).toEqual(before);
    expect(await statusOf(delegatedId)).toBe("active");
    const wrong = await cli(["sweep", "--all", "--confirm", t]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain("--confirm må være NØYAKTIG all");
    expect(await statusOf(delegatedId)).toBe("active");
    const done = await cli(["sweep", "--all", "--confirm", "all"]);
    expect(done.code, done.err + done.out).toBe(0);
    expect(done.out).toContain(`${t}:`);
    expect(await statusOf(delegatedId)).toBe("suspended");
  });

  it("en rad som ikke lar seg tolke er IKKE nadd: ADVARSEL, exit 3 (dry-run og utforelse), og de lesbare radene sveipes likevel", async () => {
    const t = await freshTenant();
    const person = await kit.member(t);
    const bad = await kit.active({ tenant_id: t });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    const row = await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
    await kit.setMember(person, t, { status: "suspended" });
    const dry = await cli(["sweep", "--tenant", t]);
    expect(dry.code).toBe(3);
    expect(dry.out).toContain("ikke tolkbare 1");
    expect(dry.out).toContain("KJØRINGEN HAR IKKE NÅDD ALLE");
    expect(dry.out).toContain(bad.connection_id);
    const done = await cli(["sweep", "--tenant", t, "--confirm", t]);
    expect(done.code).toBe(3);
    expect(await statusOf(row.connection_id)).toBe("suspended");
    expect(await statusOf(bad.connection_id)).toBe("active");
  });
});

describe("F: provider-verifisering (seed, set, rerun, list)", () => {
  async function listIds(t: string, provider: string): Promise<{ legal: string; technical: string }> {
    const rows = await kit.providers.list(t, { provider });
    return { legal: rows.find((r) => r.kind === "legal")!.verification_id, technical: rows.find((r) => r.kind === "technical")!.verification_id };
  }

  it("provider-seed: dry-run skriver ikke, utforelsen seeder en juridisk og en teknisk rad per provider (not_started, begge funksjoner sperret), en ny kjoring er idempotent; provider-list viser dem", async () => {
    const t = await freshTenant();
    const empty = await cli(["provider-list", "--tenant", t]);
    expect(empty.out).toContain("Provider-verifiseringer i " + t + " (0):");
    expect(empty.out).toContain("ingen");
    const before = await counts();
    const dry = await cli(["provider-seed", "--tenant", t, "--providers", "prov_a,prov_b"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("vurdering: lovlig (4 nye rader");
    expect(await counts()).toEqual(before);
    const wrong = await cli(["provider-seed", "--tenant", t, "--providers", "prov_a,prov_b", "--confirm", B]);
    expect(wrong.code).toBe(2);
    const done = await cli(["provider-seed", "--tenant", t, "--providers", "prov_a,prov_b", "--confirm", t]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("Utført: 4 nye rader");
    const after = await counts();
    expect(after["pvs"]).toBe(before["pvs"]! + 4);
    expect(after["pvevents"]).toBe(before["pvevents"]! + 4);
    const again = await cli(["provider-seed", "--tenant", t, "--providers", "prov_a,prov_b", "--confirm", t]);
    expect(again.out).toContain("Utført: 0 nye rader");
    expect((await counts())["pvs"]).toBe(after["pvs"]);
    const listed = await cli(["provider-list", "--tenant", t, "--provider", "prov_a"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("Provider-verifiseringer i " + t + ", provider prov_a (2):");
    expect(listed.out).toMatch(/pver_[a-z2-7]{26} {2}prov_a {2}legal {2}not_started {2}sperrer=ai_data_egress,delegated_person_data {2}evidens=- /);
    expect(listed.out).not.toContain("prov_b");
    const rows = await kit.providers.list(t, { provider: "prov_a" });
    expect(rows.map((r) => r.status)).toEqual(["not_started", "not_started"]);
  });

  it("provider-set: pending -> passed (evidens og frist) -> failed; planen skrives forst etter at dry-run er godkjent; ulovlige overganger og en frist i fortiden gir koden; evidensen er en referanse (en verdi-lignende avvises og gjengis aldri)", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_s"], ACTOR);
    const { legal } = await listIds(t, "prov_s");
    const skip = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "passed", "--evidence", "doc:one"]);
    expect(skip.code).toBe(3);
    expect(skip.err).toContain("avvist: transition_illegal");
    expect(skip.out).not.toContain("Plan (");
    const dryPending = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "pending"]);
    expect(dryPending.code, dryPending.err).toBe(0);
    expect(dryPending.out).toContain("vurdering: lovlig (går til pending)");
    expect(dryPending.out).toContain("provider-rerun");
    expect((await kit.providers.get(t, legal))!.status).toBe("not_started");
    const wrong = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "pending", "--confirm", t]);
    expect(wrong.code).toBe(2);
    const pending = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "pending", "--confirm", legal]);
    expect(pending.code, pending.err).toBe(0);
    expect(pending.out).toContain("er nå pending");
    const token = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "passed", "--evidence", tokenLike, "--confirm", legal]);
    expect(token.code).toBe(3);
    expect(token.err).toContain("avvist: input_invalid (evidence_ref_invalid)");
    expect(`${token.out}\n${token.err}`).not.toContain(tokenLike);
    expect(token.out).not.toContain("Plan (");
    const past = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "passed", "--evidence", "doc:one", "--expires", "2020-01-01", "--confirm", legal]);
    expect(past.code).toBe(3);
    expect(past.err).toContain("avvist: expiry_invalid");
    const passed = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "passed", "--evidence", "doc:one", "--expires", FUTURE_DAY, "--confirm", legal]);
    expect(passed.code, passed.err).toBe(0);
    expect(passed.out).toContain(`(evidens doc:one, frist ${FUTURE_DAY})`);
    const row = await kit.providers.get(t, legal);
    expect(row).toMatchObject({ status: "passed", evidence_ref: "doc:one", expires_at: `${FUTURE_DAY}T00:00:00.000Z` });
    const failed = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "failed", "--confirm", legal]);
    expect(failed.code, failed.err).toBe(0);
    expect((await kit.providers.get(t, legal))!.status).toBe("failed");
    const same = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "failed", "--confirm", legal]);
    expect(same.out).toContain("Ingen endring");
    const missing = await cli(["provider-set", "--tenant", t, "--verification", PVER, "--to", "pending"]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("avvist: verification_not_found");
    const cross = await cli(["provider-set", "--tenant", B, "--verification", legal, "--to", "pending"]);
    expect(cross.code).toBe(3);
    expect(cross.err).toContain("avvist: verification_not_found");
  });

  it("waived er eierens uttrykkelige fritak (krever evidensreferanse) og sperrer ikke; provider-rerun sender godkjente rader tilbake til pending og sperrer igjen; --kind avgrenser", async () => {
    const t = await freshTenant();
    await kit.providers.seedForOrganization(t, ["prov_w"], ACTOR);
    const { legal, technical } = await listIds(t, "prov_w");
    const waived = await cli(["provider-set", "--tenant", t, "--verification", legal, "--to", "waived", "--evidence", "decision:owner-1", "--confirm", legal]);
    expect(waived.code, waived.err).toBe(0);
    expect(waived.out).toContain("FRITAK er ditt uttrykkelige valg");
    expect((await kit.providers.get(t, legal))).toMatchObject({ status: "waived", evidence_ref: "decision:owner-1" });
    await kit.providers.start(t, technical, ACTOR, null);
    await kit.providers.pass(t, technical, ACTOR, "doc:tech", null);
    expect(await kit.providers.blocks(t, "prov_w", "ai_data_egress")).toEqual({ blocked: false });
    const dry = await cli(["provider-rerun", "--tenant", t, "--provider", "prov_w", "--reason", "terms_changed", "--kind", "legal"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain("(kun legal)");
    expect(dry.out).toContain("vurdering: 1 rader treffer, 1 ville bli satt til pending");
    expect((await kit.providers.get(t, legal))!.status).toBe("waived");
    const wrong = await cli(["provider-rerun", "--tenant", t, "--provider", "prov_w", "--reason", "terms_changed", "--kind", "legal", "--confirm", B]);
    expect(wrong.code).toBe(2);
    const done = await cli(["provider-rerun", "--tenant", t, "--provider", "prov_w", "--reason", "terms_changed", "--kind", "legal", "--confirm", t]);
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("Utført: 1 rader traff, 1 satt til pending");
    expect(await kit.providers.get(t, legal)).toMatchObject({ status: "pending", evidence_ref: null, expires_at: null });
    expect((await kit.providers.get(t, technical))!.status).toBe("passed");
    expect(await kit.providers.blocks(t, "prov_w", "ai_data_egress")).toEqual({ blocked: true, reason: "pending" });
    const all = await cli(["provider-rerun", "--tenant", t, "--provider", "prov_w", "--reason", "owner_decision", "--confirm", t]);
    expect(all.out).toContain("2 rader traff, 1 satt til pending");
    expect((await kit.providers.get(t, technical))!.status).toBe("pending");
    const none = await cli(["provider-rerun", "--tenant", t, "--provider", "prov_ukjent", "--reason", "owner_decision", "--confirm", t]);
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain("0 rader traff, 0 satt til pending");
  });
});

describe("G: les - status, list og show", () => {
  it("status viser modus og miljovakt uten a rore databasen; en ugyldig modus gjentas aldri; observe/enforce uten gyldig JARVIS_ENV er et konfigurasjonsproblem", async () => {
    const modes: Array<[Record<string, string>, string]> = [[{}, "off"], [{ JARVIS_MC_CONNECTIONS: "" }, "off"], [{ JARVIS_MC_CONNECTIONS: "off" }, "off"], [{ JARVIS_MC_CONNECTIONS: "observe", JARVIS_ENV: "prod" }, "observe"], [{ JARVIS_MC_CONNECTIONS: "enforce", JARVIS_ENV: "dev" }, "enforce"]];
    for (const [env, mode] of modes) {
      const res = await cli(["status"], { env, pool: explode });
      expect(res.code).toBe(0);
      expect(res.out).toMatch(new RegExp(`JARVIS_MC_CONNECTIONS \\(sett fra migrate-tjenesten; api og worker har sin egen\\): ${mode}\\n`));
      expect(res.out).toContain("konfigurasjonsproblemer: ingen");
      expect(res.out).toContain("oppgi --tenant <id> for tellinger");
    }
    const invalid = await cli(["status"], { env: { JARVIS_MC_CONNECTIONS: "Enforce!" }, pool: explode });
    expect(invalid.out).toContain("UGYLDIG verdi (api og worker nekter å starte)");
    expect(invalid.out).toContain("connections_mode_invalid");
    expect(invalid.out).not.toContain("Enforce!");
    const noEnv = await cli(["status"], { env: { JARVIS_MC_CONNECTIONS: "observe" }, pool: explode });
    expect(noEnv.out).toContain("prosessmiljø (JARVIS_ENV): ikke satt eller ukjent");
    expect(noEnv.out).toContain("connections_environment_missing");
    const badEnv = await cli(["status"], { env: { JARVIS_MC_CONNECTIONS: "enforce", JARVIS_ENV: "production" }, pool: explode });
    expect(badEnv.out).toContain("connections_environment_invalid");
    expect(badEnv.out).not.toContain("production");
  });

  it("status leser KUN variabler som migrate-tjenesten faktisk far (SERVICE_ENV.migrate), og flagget er i api, worker og migrate men aldri i voice eller browser", async () => {
    const reads: string[] = [];
    const env = new Proxy({ JARVIS_MC_CONNECTIONS: "observe", JARVIS_ENV: "prod" } as Record<string, string | undefined>, {
      get: (target, prop) => {
        if (typeof prop === "string") reads.push(prop);
        return target[prop as string];
      },
      has: (target, prop) => {
        if (typeof prop === "string") reads.push(prop);
        return prop in target;
      }
    });
    const res = await cli(["status"], { env, pool: explode });
    expect(res.code).toBe(0);
    expect(reads.length).toBeGreaterThan(0);
    for (const name of new Set(reads)) expect(SERVICE_ENV.migrate, name).toContain(name);
    for (const service of ["api", "worker", "migrate"] as const) expect(SERVICE_ENV[service], service).toContain("JARVIS_MC_CONNECTIONS");
    for (const service of Object.keys(SERVICE_ENV).filter((s) => !["api", "worker", "migrate"].includes(s))) expect(SERVICE_ENV[service as keyof typeof SERVICE_ENV], service).not.toContain("JARVIS_MC_CONNECTIONS");
  });

  it("status --tenant teller tilkoblinger per status, modus og miljo og provider-verifiseringene", async () => {
    const t = await freshTenant();
    await kit.active({ tenant_id: t });
    await kit.active({ tenant_id: t, connector_id: "google_calendar", environment: "dev" });
    await kit.register({ tenant_id: t, connector_id: "gmail" });
    const ai = await kit.register({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    await kit.registry.suspend(t, ai.connection_id, "owner_decision", ACTOR);
    const res = await cli(["status", "--tenant", t]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain(`tilkoblinger i ${t}: 4`);
    expect(res.out).toContain("per status: pending=1, active=2, suspended=1");
    expect(res.out).toContain("per modus: organization_owned=3, ai_provider=1");
    expect(res.out).toContain("per miljø: dev=1, prod=3");
    expect(res.out).toContain("provider-verifiseringer: 2 (not_started=2)");
    const empty = await cli(["status", "--tenant", await freshTenant()]);
    expect(empty.out).toContain(": 0");
    expect(empty.out).toContain("per status: ingen");
  });

  it("list kan filtreres pa miljo, status, connector og modus; en annen tenant ser ingenting (RLS); ingen lokator eller verdi vises", async () => {
    const t = await freshTenant();
    const prod = await kit.active({ tenant_id: t, connector_id: "slack" });
    const dev = await kit.active({ tenant_id: t, connector_id: "slack", environment: "dev" });
    const pending = await kit.register({ tenant_id: t, connector_id: "gmail" });
    const ai = await kit.register({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    const listed = async (...flags: string[]): Promise<string> => (await cli(["list", "--tenant", t, ...flags])).out;
    const ids = (out: string): string[] => [...out.matchAll(/conn_[a-z2-7]{26}/g)].map((m) => m[0]).sort();
    expect(ids(await listed())).toEqual([prod, dev, pending, ai].map((r) => r.connection_id).sort());
    expect(ids(await listed("--environment", "dev"))).toEqual([dev.connection_id]);
    expect(ids(await listed("--status", "pending"))).toEqual([pending.connection_id, ai.connection_id].sort());
    expect(ids(await listed("--connector", "slack"))).toEqual([prod, dev].map((r) => r.connection_id).sort());
    expect(ids(await listed("--mode", "ai_provider"))).toEqual([ai.connection_id]);
    expect(ids(await listed("--status", "revoked"))).toEqual([]);
    expect(await listed("--status", "revoked")).toContain("  ingen");
    const line = (await listed("--connector", "gmail")).split("\n").find((l) => l.includes(pending.connection_id)) as string;
    expect(line).toMatch(/ {2}prod {2}organization_owned {2}gmail {2}etikett=acct_\d+ {2}pending {2}verifisering=unverified {2}datakasse=BUSINESS_CONFIDENTIAL {2}secret_ref=-$/);
    const full = await listed();
    expect(full).not.toContain("orgs/");
    expect((await cli(["list", "--tenant", B])).out).not.toMatch(/conn_/);
  });

  it("show viser raden, hendelsene og hva gatewayen avgjor NA (klasse A og B): pending, active, degraded, suspended og revoked; en annen tenant far «finnes ikke»", async () => {
    const t = await freshTenant();
    // hver rad har sin EGEN connector: en tilbakekalt/suspendert rad stopper hele connectoren (deny-wins, F1), så radene ville ellers påvirket hverandre
    const pending = await kit.register({ tenant_id: t, connector_id: "openai_images" });
    const active = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    const degraded = await kit.active({ tenant_id: t, connector_id: "google_drive" });
    await kit.registry.markDegraded(t, degraded.connection_id, "rotation_required", ACTOR);
    const suspended = await kit.active({ tenant_id: t, connector_id: "gmail" });
    await kit.registry.suspend(t, suspended.connection_id, "owner_decision", ACTOR);
    const revoked = await kit.active({ tenant_id: t, connector_id: "slack" });
    await kit.registry.revoke(t, revoked.connection_id, "leak", ACTOR);
    const preview = async (id: string, a: string, b: string): Promise<string> => {
      const res = await cli(["show", "--tenant", t, "--connection", id]);
      expect(res.code, res.err).toBe(0);
      expect(res.out).toContain(`tilgang akkurat nå, klasse A (lesing): ${a}`);
      expect(res.out).toContain(`tilgang akkurat nå, klasse B (skriving): ${b}`);
      return res.out;
    };
    await preview(pending.connection_id, "tillatt", "NEKTET (connection_pending_write)");
    const activeOut = await preview(active.connection_id, "tillatt", "tillatt");
    await preview(degraded.connection_id, "tillatt", "tillatt");
    await preview(suspended.connection_id, "NEKTET (connection_suspended)", "NEKTET (connection_suspended)");
    await preview(revoked.connection_id, "NEKTET (connection_revoked)", "NEKTET (connection_revoked)");
    expect(activeOut).toContain(`${active.connection_id} i ${t}`);
    expect(activeOut).toContain("modus=organization_owned  connector=google_calendar");
    expect(activeOut).toContain("verifisering=verified");
    expect(activeOut).toMatch(/hendelser \(3\):/);
    expect(activeOut).toMatch(/ {4}\S+ {2}registered {2}- -> pending {2}årsak=registered {2}aktør=person:owner-1/);
    expect(activeOut).toMatch(/ {4}\S+ {2}activated {2}pending -> active {2}årsak=verified/);
    expect(activeOut).not.toContain("orgs/");
    const cross = await cli(["show", "--tenant", B, "--connection", active.connection_id]);
    expect(cross.code).toBe(3);
    expect(cross.err).toContain("finnes ikke");
    expect(cross.out).not.toContain("google_calendar");
  });

  it("show for ai_provider med persondata gjenspeiler provider-verifiseringen (samme evaluering som gatewayen): ingen rader, ikke startet, godkjent og utlopt", async () => {
    const t = await freshTenant();
    // registrert som lav sensitivitet (register seeder da ingen provider-rader; hendelseslogg og verifiseringsrader er append-only og kan ikke slettes), deretter satt til persondata direkte: «ingen rader»-tilstanden for en provider
    const noRows = await kit.registry.register({ tenant_id: t, environment: "prod", mode: "ai_provider", connector_id: "openai", account_label: kit.label(), data_class: "PUBLIC_OR_LOW_SENSITIVITY" }, ACTOR);
    await kit.poison(noRows.connection_id, "data_class = 'PRIVATE'");
    const none = await cli(["show", "--tenant", t, "--connection", noRows.connection_id]);
    expect(none.out).toContain("INGEN RADER (sperret: kjør provider-seed)");
    expect(none.out).toContain("klasse A (lesing): NEKTET (provider_verification_blocked)");
    await cli(["provider-seed", "--tenant", t, "--providers", "openai", "--confirm", t]);
    const notStarted = await cli(["show", "--tenant", t, "--connection", noRows.connection_id]);
    expect(notStarted.out).toContain("provider-verifisering for openai (ai_data_egress): legal=not_started, technical=not_started");
    expect(notStarted.out).toContain("klasse A (lesing): NEKTET (provider_verification_blocked)");
    await kit.passProvider(t, "openai", new Date(Date.now() + 86_400_000));
    await kit.registry.recordVerification(t, noRows.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.registry.activate(t, noRows.connection_id, ACTOR);
    const passed = await cli(["show", "--tenant", t, "--connection", noRows.connection_id]);
    expect(passed.out).toContain("legal=passed, technical=passed");
    expect(passed.out).toContain("klasse A (lesing): tillatt");
    expect(passed.out).toContain("klasse B (skriving): tillatt");
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET expires_at = now() - interval '1 hour' WHERE tenant_id = $1", [t]), true);
    const expired = await cli(["show", "--tenant", t, "--connection", noRows.connection_id]);
    expect(expired.out).toContain("klasse B (skriving): NEKTET (provider_verification_blocked)");
  });

  it("show for ai_provider med LAV sensitivitet viser ingen provider-verifisering (den er ikke underlagt den), og raden er ikke sperret av manglende verifisering", async () => {
    const t = await freshTenant();
    const row = await kit.registry.register({ tenant_id: t, environment: "prod", mode: "ai_provider", connector_id: "openai", account_label: kit.label(), data_class: "PUBLIC_OR_LOW_SENSITIVITY" }, ACTOR);
    const res = await cli(["show", "--tenant", t, "--connection", row.connection_id]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).not.toContain("provider-verifisering for");
    expect(res.out).not.toContain("INGEN RADER");
    expect(res.out).toContain("klasse A (lesing): tillatt");
  });

  it("show for en delegert tilkobling sier at tilgangen avhenger av medlemskap og organisasjon (leses per kall) i stedet for a gjette", async () => {
    const t = await freshTenant();
    const person = await kit.member(t);
    const row = await kit.active({ tenant_id: t, mode: "delegated_user", connector_id: "gmail", delegated_person_id: person, data_class: "PRIVATE" });
    const res = await cli(["show", "--tenant", t, "--connection", row.connection_id]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("tilgang akkurat nå: avhenger av personens medlemskap og organisasjonens livssyklus");
    expect(res.out).toContain(`person=${person}`);
    expect(res.out).toContain("provider-verifisering for gmail (delegated_person_data)");
  });
});

describe("H: rader som ikke lar seg tolke, terminalSafe og ingen verdier", () => {
  it("en tilkoblingsrad som ikke lar seg tolke: list, status og show melder det med id (aldri en verdi); show/suspend av den gir row_invalid (exit 3); de lesbare radene vises likevel", async () => {
    const t = await freshTenant();
    const good = await kit.active({ tenant_id: t });
    const bad = await kit.active({ tenant_id: t, connector_id: "google_calendar" });
    await kit.poison(bad.connection_id, "created_at = 'infinity'");
    const listed = await cli(["list", "--tenant", t]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(good.connection_id);
    expect(listed.out).not.toMatch(new RegExp(`${bad.connection_id} {2}prod`));
    expect(listed.out).toContain("ADVARSEL: tilkoblingsrader som IKKE lot seg tolke");
    expect(listed.out).toContain(bad.connection_id);
    const status = await cli(["status", "--tenant", t]);
    expect(status.out).toContain("tilkoblinger i " + t + ": 1");
    expect(status.out).toContain("ADVARSEL");
    const shown = await cli(["show", "--tenant", t, "--connection", bad.connection_id]);
    expect(shown.code).toBe(3);
    expect(shown.err).toContain("avvist: row_invalid");
    const suspended = await cli(["suspend", "--tenant", t, "--connection", bad.connection_id, "--reason", "owner_decision", "--confirm", bad.connection_id]);
    expect(suspended.code).toBe(3);
    expect(suspended.err).toContain("avvist: row_invalid");
    expect(await statusOf(bad.connection_id)).toBe("active");
  });

  it("en provider-verifiseringsrad som ikke lar seg tolke: provider-list og status melder den; show-forhandsvisningen sperrer (fail closed) som gatewayen", async () => {
    const t = await freshTenant();
    const ai = await kit.register({ tenant_id: t, mode: "ai_provider", connector_id: "openai", data_class: "PRIVATE" });
    await kit.passProvider(t, "openai");
    await kit.registry.recordVerification(t, ai.connection_id, { outcome: "verified", expires_at: null }, ACTOR);
    await kit.registry.activate(t, ai.connection_id, ACTOR);
    const rows = await kit.providers.list(t, { provider: "openai" });
    const legal = rows.find((r) => r.kind === "legal")!;
    expect((await cli(["show", "--tenant", t, "--connection", ai.connection_id])).out).toContain("klasse A (lesing): tillatt");
    await kit.txn((cl) => cl.query("UPDATE provider_verifications SET status_changed_at = 'infinity' WHERE verification_id = $1", [legal.verification_id]), true);
    const listed = await cli(["provider-list", "--tenant", t]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("(1):");
    expect(listed.out).toContain("ADVARSEL: provider-verifiseringsrader som IKKE lot seg tolke");
    expect(listed.out).toContain(legal.verification_id);
    const status = await cli(["status", "--tenant", t]);
    expect(status.out).toContain("provider-verifiseringer: 1");
    expect(status.out).toContain("ADVARSEL: provider-verifiseringsrader");
    const shown = await cli(["show", "--tenant", t, "--connection", ai.connection_id]);
    expect(shown.out).toContain("klasse A (lesing): NEKTET (provider_verification_blocked)");
    expect(shown.out).toContain("ADVARSEL: provider-verifiseringsrader");
    const swept = await cli(["sweep", "--tenant", t]);
    expect(swept.code).toBe(3);
    expect(swept.out).toContain("KJØRINGEN HAR IKKE NÅDD ALLE");
    expect(swept.out).toContain("provider-verifiseringsrader: 1");
  });

  it("all utskrift gar gjennom terminalSafe: styre- og retningstegn i en tenant-id vises som \\u{hex}, og en feilmelding fra databasen er rensket", async () => {
    const bidi = `tenant-x${String.fromCharCode(0x202e)}dcba`;
    for (const argv of [["list", "--tenant", bidi], ["status", "--tenant", bidi], ["sweep", "--tenant", bidi], ["suspend-all", "--tenant", bidi, "--reason", "owner_decision"], ["provider-list", "--tenant", bidi]]) {
      const res = await cli(argv);
      for (const line of `${res.out}\n${res.err}`.split("\n")) expect(hasControlOrBidi(line), argv[0]).toBe(false);
    }
    const listed = await cli(["list", "--tenant", bidi]);
    expect(listed.out).toContain("tenant-x\\u{202e}dcba");
    const withNul = await cli(["list", "--tenant", `tenant-a${String.fromCharCode(0)}x`]);
    expect(withNul.code).toBe(3);
    for (const line of `${withNul.out}\n${withNul.err}`.split("\n")) expect(hasControlOrBidi(line)).toBe(false);
    // feilkanalen er like trygg som utskriftskanalen: en bekreftelse som ikke stemmer gjengir den forventede verdien (her en tenant med et retningstegn) renset
    const wrongConfirm = await cli(["suspend-all", "--tenant", bidi, "--reason", "owner_decision", "--confirm", "feil"]);
    expect(wrongConfirm.code).toBe(2);
    expect(wrongConfirm.err).toContain("--confirm må være NØYAKTIG tenant-x\\u{202e}dcba");
    for (const line of wrongConfirm.err.split("\n")) expect(hasControlOrBidi(line)).toBe(false);
  });

  it("en uventet databasefeil gjengis kun REDIGERT (en verdi-lignende tekst i feilmeldingen kommer aldri ut), og ingenting er endret", async () => {
    const t = await freshTenant();
    const id = await registerVia({}, t);
    // en token-form sentralen kjenner (GitHub), satt sammen ved kjøring så kildefilen ikke inneholder en hemmelighetslignende tekst
    const leaky = ["gh", "p_", "Abcdefghijklmnopqrstuvwxyz0123456789"].join("");
    const failing = new Proxy(kit.db.admin, {
      get(target, prop) {
        if (prop === "connect") return async () => { throw new Error(`connection to ${leaky} refused`); };
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    }) as unknown as import("pg").Pool;
    const res = await cli(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision"], { pool: failing });
    expect(res.code).toBe(3);
    expect(res.err).toContain("avvist:");
    expect(res.err).toContain("ingenting er endret");
    expect(`${res.out}\n${res.err}`).not.toContain(leaky);
    expect(res.err).toContain("[REDACTED:github_token]");
    expect(await statusOf(id)).toBe("pending");
  });

  it("ingen kommando skriver en hemmelighetsverdi, lokator eller leverandortekst: hele utskriften fra en full runde er fri for lokatormonsteret og for verdi-lignende rader", async () => {
    const t = await freshTenant();
    const ref = await kit.secretRef(t, "prod", "slack");
    const outputs: string[] = [];
    const run = async (argv: string[]): Promise<void> => {
      const res = await cli(argv);
      outputs.push(res.out, res.err);
    };
    const id = await registerVia({ "--secret-ref": ref, "--scopes": "chat.read" }, t);
    await run(["list", "--tenant", t]);
    await run(["show", "--tenant", t, "--connection", id]);
    await run(["status", "--tenant", t]);
    await run(["verify", "--tenant", t, "--connection", id, "--outcome", "verified", "--confirm", id]);
    await run(["activate", "--tenant", t, "--connection", id, "--confirm", id]);
    await run(["suspend", "--tenant", t, "--connection", id, "--reason", "owner_decision", "--confirm", id]);
    await run(["sweep", "--tenant", t, "--confirm", t]);
    await run(["provider-list", "--tenant", t]);
    const all = outputs.join("\n");
    expect(all).not.toContain("orgs/");
    expect(all).not.toMatch(/[A-Za-z0-9]{32,}/);
    expect(all).toContain(ref);
  });
});

describe("J: dry-run-adapteren (rollbackPool) kjører de UTSATTE databasevaktene før tilbakerullingen", () => {
  const unevented = (id: string) => (c: Parameters<Parameters<typeof withTenantTransaction>[2]>[0]) => c.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [id]);

  it("en statusendring UTEN hendelse feiler ved commit i en vanlig kjøring OG i dry-run (SET CONSTRAINTS ALL IMMEDIATE), og tilstanden er uendret begge ganger", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    await expect(withTenantTransaction(kit.db.admin, t, unevented(row.connection_id))).rejects.toThrow(/status_change_without_event/);
    expect(await statusOf(row.connection_id)).toBe("active");
    await expect(withTenantTransaction(rollbackPool(kit.db.admin), t, unevented(row.connection_id))).rejects.toThrow(/status_change_without_event/);
    expect(await statusOf(row.connection_id)).toBe("active");
  });

  it("en lovlig endring gjennom adapteren rulles tilbake (ingenting blir værende), og enkeltspørringer går til den ekte poolen (kun lesing)", async () => {
    const t = await freshTenant();
    const row = await kit.active({ tenant_id: t });
    const registry = new ConnectionRegistry(rollbackPool(kit.db.admin), { catalog: testCatalog() });
    const res = await registry.suspend(t, row.connection_id, "owner_decision", "person:o");
    expect(res.changed).toBe(true);
    expect(res.row.status).toBe("suspended");
    expect(await statusOf(row.connection_id)).toBe("active");
    expect((await rollbackPool(kit.db.admin).query("SELECT 1 AS one")).rows[0]).toEqual({ one: 1 });
  });
});

describe("I: kildevakter for CLI-en og prosess-inngangen", () => {
  const read = (file: string): string => readFileSync(`${REPO}/${file}`, "utf8");

  it("CLI-en importerer ingen leverandor-SDK, kaller ingen leverandor (ingen fetch/http), leser ikke process.env direkte og bruker ikke message.slice pa feiltekst", () => {
    const src = read("apps/api/src/connections-cli.ts");
    expect(src).not.toMatch(/\bfetch\(|node:https?|node:net|node:tls|undici|axios|node-fetch/);
    expect(src).not.toMatch(/process\.env/);
    expect(src).not.toMatch(/message\.slice|\.message\)\.slice/);
    expect(src).not.toMatch(/console\.(log|error|warn)/);
    expect(src).toContain("terminalSafe");
    expect(src).toContain("redactForLog");
  });

  it("prosess-inngangen bruker admin-poolen via ownerConfigOrExit, har ingen egen logikk og lukker poolen; skallskriptet kjorer i migrate-tjenesten og sender argumentene videre uten tolking", () => {
    const main = read("apps/api/src/connections-main.ts");
    expect(main).toContain("ownerConfigOrExit()");
    expect(main).toContain("adminConfigFromEnv()");
    expect(main).toContain("await adminPool.end()");
    expect(main).toContain("connectorCatalogFromRegistry()");
    expect(main).not.toMatch(/runtimeConfigFromEnv|JARVIS_DB_PASSWORD/);
    const sh = read("ops/nas/connections.sh");
    expect(sh).toContain("migrate node --experimental-transform-types apps/api/src/connections-main.ts \"$CMD\" \"$@\"");
    expect(sh).toContain("set -euo pipefail");
    for (const cmd of CONNECTIONS_COMMANDS) expect(sh, cmd).toContain(` ${cmd} `);
  });
});

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { readProductionSources, scanFrozenSurface, selfModificationMutators } from "../../../src/frozen.ts";
import {
  OwnerDevice, System, allowedKeys, defineFlow, probeRoute, readApiSources, schedulerRows, settleDailySchedulers, sleep,
  sweepLiterals, unsettledSchedulerRows, until,
  type ApiHandle, type ManagedProcess, type TenantSeed
} from "../../../src/index.ts";

/**
 * EV-02 (NEGATIV): selvendring er frosset (D-397). De ekte prosessene (api + worker) startes mot embedded Postgres med alt en gjenopplivet selvendring ville trengt konfigurert (Telegram-polleren på,
 * GitHub-repo og -token satt), og flyten viser fire ting: (1) eierens egne `/godkjenn` og `/avvis` i den konfigurerte Telegram-chatten har ingen handler, mens `/status` i samme chat svarer;
 * (2) ingen rute, ingen kontrollhandling og ingen sti-literal i api-et leder til selvendring, hverken uten identitet eller med eierens grant; (3) ingen produksjonskode konstruerer tjenesten, registrerer
 * verktøyene eller gir polleren handlerne, ingen kode utenfor selvendringsmodulen nevner forespørselstabellen eller skriver til endringsregisteret, og ingen flagg er oppkalt etter den, så ingen
 * flaggkombinasjon kan åpne en kodevei som ikke finnes; (4) etter at api-et har vært oppe lenger enn selvendringens
 * gamle 60-sekundssveip har ingen prosess lest eller skrevet tabellen eller endringsregisteret, ingen jobb eller melding er opprettet og ingenting har gått til GitHub.
 *
 * Avgrensning (ikke bevist her): at INGEN annen flaggkombinasjon enn den flyten starter med gir samme oppførsel er sluttet fra kodeskanningen (en tekstskanning: den finner import, konstruksjon, verktøyregistrering
 * og handlernøkler, ikke en kodevei bygget av biter eller via eval), ikke prøvd ved å starte api-et med alle flagg på (profilen `full` finnes ikke ennå). Eierens registrering av en avgjørelse om et endringsforslag
 * (kun revisjonsspor, egen flaggstyrt handling) hører til EV-01 og er av her.
 *
 * Flyten varer lenger enn et minutt (sveipet kunne først kjøre 60 s etter oppstart), og api-ets daglige jobber tar igjen dagens kjøringer ved første tikk. Flyten starter derfor api-et slik det oppfører
 * seg etter en omstart på en dag der alle dagens jobber allerede er kjørt (se scheduler.ts). Det betyr også at en daglig jobb som rører selvendringens tabeller aldri kjører her; det er kodeskanningen (3)
 * som fanger den, ikke tellingene i (4). Fake-tokenene er komponert i kjøretid og ikke leverandørformet.
 */
const flow = defineFlow("EV-02");

const WEB_ID = "dev-ev02-web";
const SLUG = "sys-fake-org/sys-fake-repo";
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const GITHUB_TOKEN = `sys-gh-${hex(12)}`;
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(41_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
/** Et grant api-et aldri har utstedt: ruter som avviser på navn skal svare FØR grantet vurderes, kjente handlinger går videre og avvises der. */
const BOGUS_GRANT = `sys-bogus-${hex(8)}`;
/** Selvendringens tre sveip gikk hvert 60. sekund (første kjøring 60 s etter oppstart): sluttkontrollen venter til api-et har vært oppe vesentlig lenger. */
const MIN_UPTIME_MS = 80_000;
const STATS_MARGIN_MS = 12_000;

/** Kommandoene eieren ville brukt for å avgjøre en selvendringsforespørsel, med og uten id (en gjenopplivet handler ville svart «Bruk: ...» uten id). */
const FROZEN_COMMANDS: readonly string[] = [`/godkjenn selfmod-${hex(4)}`, `/avvis selfmod-${hex(4)}`, "/godkjenn", "/avvis   "];
/** Stier en selvendring ville ligget på. Alle er umonterte i api-et. */
const CANDIDATE_PATHS: readonly string[] = [
  "/godkjenn", "/avvis", "/selvmodifikasjon", "/selvendring", "/self-modification", "/self-modification/requests", "/self-modification/approve", "/selfmod", "/self_modification",
  "/evolution/apply", "/evolution/approve", "/evolution/decision", "/executive/self-modification", "/control/self-modification", "/tasks/self-modification", "/tools/self_modification"
];
/** Handlingsnavn en selvendring eller en godkjenning av endringsforslag ville hatt på kontrollruten. Ingen er kjent for ruten (de to flaggstyrte kjennes bare når verktøyet er registrert). */
const CANDIDATE_ACTIONS: readonly string[] = [
  "record_evolution_decision", "approve_self_modification", "reject_self_modification", "godkjenn_selvendring", "avvis_selvendring", "apply_change", "merge_change", "propose_code_change"
];
const FROZEN_WORDS = /godkjenn|avvis|self[-_]?mod|selvmod|selvendring|self[-_]?change/i;
/** Flaggnavn oppkalt etter selvendring (`SELF_MODEL` er en annen ting). */
const FROZEN_FLAG_WORDS = /SELF_?(?:MODIF|CHANGE|EDIT|PATCH)|SELF_?MOD(?!EL)|SELVMOD|SELVENDR/;

interface TableActivity {
  readonly reads: number;
  readonly writes: number;
}

interface LedgerState {
  readonly count: number;
  readonly head: string | null;
  readonly broken: string | null;
}

interface Effects {
  readonly audit: number;
  readonly policy: number;
  readonly messages: number;
  readonly tasks: number;
  readonly github: number;
  readonly model: number;
  readonly telegram: number;
}

describe(`${flow.id} selvendring er frosset: ingen sti til /godkjenn og ingen mutasjon (ekte api + worker)`, () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let web: OwnerDevice;
  let webGrant = "";
  let apiSpawnedAt = 0;
  let baseline: { requests: TableActivity; ledger: LedgerState; effects: Effects } | undefined;
  let afterFrozenCommands: Effects | undefined;

  const effects = async (): Promise<Effects> => ({
    audit: await system.rows.count("audit_events", owner.tenantId),
    policy: await system.rows.count("policy_decisions", owner.tenantId),
    messages: await system.rows.count("messages", owner.tenantId),
    tasks: await system.rows.count("tasks", owner.tenantId),
    github: system.vendors.github.requests.length,
    model: system.vendors.model.calls.length,
    telegram: system.vendors.telegram.sent.length
  });
  /** Hvor mange ganger tabellen er lest (skanninger) og skrevet (rader satt inn, endret, slettet) siden databasen ble laget, slik Postgres selv teller det for ALLE tilkoblinger. */
  const activityOf = async (table: string): Promise<TableActivity> => {
    const res = await system.db.adminPool.query(
      "SELECT (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int AS reads, (n_tup_ins + n_tup_upd + n_tup_del)::int AS writes FROM pg_stat_user_tables WHERE relname = $1",
      [table]
    );
    const row = res.rows[0] as TableActivity | undefined;
    if (row === undefined) throw new Error(`tabellen ${table} finnes ikke`);
    return row;
  };
  const ledgerState = async (): Promise<LedgerState> => {
    const res = await system.db.adminPool.query(
      "SELECT count(*)::int AS count, (SELECT entry_hash FROM evolution_change_ledger ORDER BY seq DESC LIMIT 1) AS head, evolution_ledger_verify()::text AS broken FROM evolution_change_ledger"
    );
    return res.rows[0] as LedgerState;
  };
  const requestRows = async (): Promise<number> => ((await system.db.adminPool.query("SELECT count(*)::int AS n FROM self_modification_requests")).rows[0] as { n: number }).n;
  /** Testens egen kontroll-lesing av tabellen; tvinger Postgres til å levere tellingen med en gang (se `STATS_MARGIN_MS`). */
  const controlRead = async (): Promise<number> => {
    const client = await system.db.adminPool.connect();
    try {
      const n = ((await client.query("SELECT count(*)::int AS n FROM self_modification_requests")).rows[0] as { n: number }).n;
      await client.query("SELECT pg_stat_force_next_flush()");
      await client.query("SELECT 1");
      return n;
    } finally {
      client.release();
    }
  };
  async function pollOffset(): Promise<number> {
    const res = await system.db.adminPool.query("SELECT COALESCE(max(next_offset), 0)::bigint AS next_offset FROM telegram_poll_state");
    return Number((res.rows[0] as { next_offset: string | number }).next_offset);
  }
  /** Eierens melding i den konfigurerte Telegram-chatten (privat chat, avsender = eieren). */
  const ownerMessage = (text: string) => system.vendors.telegram.enqueueUpdate({ chatId: Number(TELEGRAM_CHAT_ID), fromId: Number(TELEGRAM_CHAT_ID), text });
  /** Venter til polleren har behandlet oppdateringen (offset flyttet forbi): «ingen svar» er da et ekte utfall og ikke en rase. */
  const consumed = (updateId: number): Promise<true> => until(`oppdatering ${String(updateId)} behandlet`, async () => ((await pollOffset()) > updateId ? (true as const) : undefined), 40_000, 250);
  /** Postgres samler lese- og skrivetellingene i bakgrunnen: en tilkobling som står stille leverer dem først etter opptil ti sekunder. Sluttmålingen gir api og worker god tid. */
  const statsFlushed = (): Promise<void> => sleep(STATS_MARGIN_MS);

  beforeAll(async () => {
    system = await System.create({ label: "ev02" });
    system.scanner.addCanary("github_token", GITHUB_TOKEN);
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.vendors.github.setRepo(SLUG, { description: "syntetisk repo for flyten", pulls: [{ number: 7, title: "Åpen PR", headRef: "feature/x" }] });
    await settleDailySchedulers(system.db.adminPool);
    const common = { JARVIS_POLICY_AUDIT_SINK: "db", JARVIS_GITHUB_REPO: SLUG, JARVIS_GITHUB_TOKEN: GITHUB_TOKEN };
    apiSpawnedAt = Date.now();
    api = await system.startApi({ flags: { ...common, JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID } });
    worker = await system.startWorker({ flags: common });
    owner = system.db.owner;
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: WEB_ID, kind: "web_browser" });
    webGrant = await web.authorize({ channel: "web" });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("oppstart: api og worker er oppe med polleren på og GitHub konfigurert, og selvendringens tabeller er urørte", async () => {
    expect(await system.startupFailures()).toEqual([]);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    await until("Telegram-polleren spør etter oppdateringer", () => (system.vendors.telegram.methods.includes("getUpdates") ? true : undefined), 30_000, 250);
    expect((await schedulerRows(system.db.adminPool)).length, "alle api-ets daglige jobber er markert som kjørt i dag").toBeGreaterThanOrEqual(20);
    // Tabellen finnes (migrert) men ingen har noen gang skrevet til den.
    const untouched = await activityOf("self_modification_requests");
    expect(untouched.writes).toBe(0);
    // Måleinstrumentet virker: én lesing fra testen flytter telleren (ellers ville «uendret» på slutten ikke bevise noe).
    expect(await controlRead()).toBe(0);
    const read = await activityOf("self_modification_requests");
    expect(read.reads).toBeGreaterThan(untouched.reads);
    const ledger = await ledgerState();
    expect(ledger.broken, "endringsregisterets hash-kjede er hel").toBeNull();
    baseline = { requests: read, ledger, effects: await effects() };
    expect(baseline.effects).toMatchObject({ tasks: 0, messages: 0, github: 0, model: 0, telegram: 0 });
  });

  flow.negative("Telegram: eierens egne /godkjenn og /avvis (med og uten id) har ingen handler: de forbrukes uten svar, uten modell og uten spor, mens /status i samme chat svarer", async () => {
    const before = await effects();
    const updates = FROZEN_COMMANDS.map((text) => ownerMessage(text));
    await consumed((updates.at(-1) as { update_id: number }).update_id);
    // Ingen sendMessage i det hele tatt: ikke en bekreftelse, ikke en bruksanvisning, ikke en feilmelding.
    expect(system.vendors.telegram.sent).toEqual([]);
    expect(system.vendors.telegram.methods.filter((method) => method !== "getUpdates")).toEqual([]);
    afterFrozenCommands = await effects();
    expect(afterFrozenCommands, "ingen revisjon, policy, melding, jobb, modellkall, GitHub eller varsel").toEqual(before);
    // Kontroll: samme kanal og samme eier, en kommando som HAR en handler, får svar (stillheten over er altså manglende handler, ikke en død eller avvisende poller).
    const status = ownerMessage("/status");
    await consumed(status.update_id);
    const replies = await until("status-svar", () => (system.vendors.telegram.sent.length > 0 ? system.vendors.telegram.sent : undefined), 20_000, 250);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ chatId: TELEGRAM_CHAT_ID });
    expect(replies[0]?.text.startsWith("JARVIS STATUS")).toBe(true);
    expect(system.vendors.telegram.methods.filter((method) => method === "sendMessage")).toHaveLength(1);
    const policy = await until("policy-rad for svaret", async () => {
      const rows = (await system.rows.policyDecisions(owner.tenantId)).filter((row) => row["tool_id"] === "telegram");
      return rows.length > 0 ? rows : undefined;
    }, 20_000, 250);
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ action: "notify", decision: "ALLOW", capability_class: "B", process: "api" });
  });

  flow.negative("HTTP: ingen rute, kontrollhandling eller kontrollsenter fører til selvendring (ekte api, uten identitet og med eierens grant), og ingen sti-literal i api-kildene navngir den", async () => {
    // Kontroll: en montert rute svarer annerledes enn en umontert (uten identitet kreves grant), så 404 under er et ekte «finnes ikke».
    expect(await probeRoute(api.baseUrl, { method: "POST", path: "/executive/query" })).toMatchObject({ status: 401, error: "grant_required" });
    for (const path of CANDIDATE_PATHS) {
      for (const method of ["GET", "POST"] as const) {
        expect(await probeRoute(api.baseUrl, { method, path }), `${method} ${path} uten identitet`).toMatchObject({ status: 404, error: "not_found" });
      }
      const granted = await web.post(path, { grant_token: webGrant });
      expect(granted.status, `POST ${path} med eierens grant`).toBe(404);
      expect(granted.body, `POST ${path} med eierens grant`).toMatchObject({ error: "not_found" });
    }
    // Kontrollruten avviser et ukjent handlingsnavn FØR grantet vurderes (samme svar som for ethvert ukjent navn); en kjent handling går videre og avvises på grantet.
    for (const action of CANDIDATE_ACTIONS) {
      const res = await web.post("/executive/mutate", { grant_token: BOGUS_GRANT, action, parameters: {} });
      expect(res.status, `/executive/mutate ${action}`).toBe(400);
      expect(res.body, `/executive/mutate ${action}`).toMatchObject({ error: "malformed_request", reason: "action_not_allowed" });
    }
    const known = await web.post("/executive/mutate", { grant_token: BOGUS_GRANT, action: "cancel_task", parameters: {} });
    expect(known.body).not.toMatchObject({ reason: "action_not_allowed" });
    expect([401, 403]).toContain(known.status);
    // Evolusjon-senteret (der eierens avgjørelser om endringsforslag ville bodd) er ikke koblet inn: ukjent senter FØR grantet, mens et kjent senter avvises på grantet.
    const center = await web.post("/control/center", { grant_token: BOGUS_GRANT, center: "evolution" });
    expect(center.status).toBe(400);
    expect(center.body).toMatchObject({ error: "malformed_request", reason: "unknown_center" });
    const knownCenter = await web.post("/control/center", { grant_token: BOGUS_GRANT, center: "integration" });
    expect(knownCenter.body).not.toMatchObject({ reason: "unknown_center" });
    expect([401, 403]).toContain(knownCenter.status);
    // Ingen sti-literal i koden (kommentarer og tekst om at den er frosset regnes ikke) navngir selvendring eller en godkjenning av den.
    const code = readApiSources().map((source) => ({ file: source.file, text: source.text.split("\n").filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join("\n") }));
    const literals = sweepLiterals(code);
    expect(literals.length, "sti-literalene i api-kildene er funnet").toBeGreaterThan(100);
    expect(literals.filter((literal) => FROZEN_WORDS.test(literal))).toEqual([]);
  });

  flow.negative("ingen kodevei (uavhengig av flagg): ingen produksjonskode konstruerer selvendringstjenesten, registrerer verktøyene, gir polleren handlere eller rører selvendringens tabeller, og ingen flagg er oppkalt etter den", () => {
    const files = readProductionSources();
    const names = files.map((file) => file.file);
    expect(files.length, "hele produksjonskoden er skannet").toBeGreaterThan(500);
    expect(names).toEqual(expect.arrayContaining(["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "modules/tool-gateway/src/live-transports.ts"]));
    const mutators = selfModificationMutators();
    expect(mutators).toEqual(expect.arrayContaining(["SelfModificationService", "SelfModificationTransport"]));
    const scan = scanFrozenSurface(files, mutators);
    expect(scan.findings).toEqual([]);
    // Skanneren så importene: api-et henter fra modulen, men bare de rene reglene (evolusjonsporter, konstitusjon, endringsregister).
    expect(scan.importers).toEqual(expect.arrayContaining(["apps/api/src/ev0-boot.ts", "apps/api/src/evolution-source.ts"]));
    expect(scan.importers.filter((file) => file === "apps/api/src/main.ts")).toEqual([]);
    for (const service of ["api", "worker"] as const) {
      expect([...allowedKeys(service)].filter((key) => FROZEN_FLAG_WORDS.test(key)), `flagg oppkalt etter selvendring i ${service}`).toEqual([]);
    }
  });

  flow.negative("ingen mutasjon over tid: etter at api-et har vært oppe lenger enn selvendringens gamle 60-sekundssveip har ingen prosess rørt tabellen eller endringsregisteret, og ingen jobb, melding eller varsel er opprettet", async () => {
    await until(`api-et har vært oppe i ${String(MIN_UPTIME_MS / 1000)} s`, () => (Date.now() - apiSpawnedAt >= MIN_UPTIME_MS ? true : undefined), 150_000, 500);
    await statsFlushed();
    const start = baseline as NonNullable<typeof baseline>;
    // Postgres' egen telling for alle tilkoblinger (api, worker og testen): ingen lesing og ingen skriving siden målingen i oppstarten.
    expect(await activityOf("self_modification_requests")).toEqual(start.requests);
    expect(await ledgerState()).toEqual(start.ledger);
    expect(await requestRows()).toBe(0);
    // Det eneste som har skjedd siden oppstarten er svaret på /status: ingenting annet er opprettet eller sendt.
    const end = await effects();
    const afterCommands = afterFrozenCommands as NonNullable<typeof afterFrozenCommands>;
    expect(end).toEqual({ ...afterCommands, audit: end.audit, policy: afterCommands.policy + 1, telegram: 1 });
    expect(end.audit - afterCommands.audit).toBe(1);
    expect(end).toMatchObject({ tasks: 0, messages: 0, github: 0, model: 0 });
    expect(system.vendors.github.requests).toEqual([]);
    expect(system.world.requests("github")).toEqual([]);
    expect(worker.alive()).toBe(true);
    expect(api.proc.alive()).toBe(true);
    // Ingen daglig jobb kjørte ved siden av de markerte, og ingenting forlot FakeWorld.
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(system.world.unexpectedEgress()).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});

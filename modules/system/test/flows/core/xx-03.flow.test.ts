import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, until, type ApiHandle, type HttpResult, type ManagedProcess, type TenantSeed } from "../../../src/index.ts";
import { allowProbeRefusals, allowQ48, approveCloudAi, firstKnowledgeSync, gitStatus, platformAlertPath, runDailyJobs, sourcedRoutes } from "../../support/full-flow.ts";
import { platformDbFlags, prepareFullRuntime, type FullRuntime } from "../../support/full-runtime.ts";
import { extractionReply, modelIdle, runtimeRows, textOf } from "../../support/memory-flow.ts";
import { PROBES, PROBE_SLACK_CHANNEL, PROBE_SLACK_TEAM, PROBE_TIME, type ProbeBody, type ProbeId, type Victim } from "../../support/tenant-probes.ts";

/**
 * XX-03: kryss-tenant i `full`. Tre tenant-kontekster i samme kjørende system: eieren (A, egen tenant), eieren i bedriftstenanten (ORG, ikke suveren der) og en annen persons tenant (B). Hver skriver
 * data med egne markører. Deretter prøver hver av de tre ALLE ruter fra den ekte ruteregistreringen (tabellen i `support/tenant-probes.ts`) med de andres id-er, og chatter med lesende verktøy.
 *
 * Krav: ingen andres markør eller objekt-id i noe svar eller modellkall, ingen 500, andres rader uendret, globale virkninger nektet for alle andre enn eieren, og ingen leverandørkall fra B eller ORG.
 */
const flow = defineFlow("XX-03");

type Key = "A" | "ORG" | "B";

interface Actor extends Victim {
  readonly key: Key;
  readonly markers: readonly string[];
  readonly ids: Map<ProbeId, string>;
  readonly grant: string;
  /** Grant i familierommet (`shared`): familierutene godtar bare det. */
  readonly sharedGrant: string;
  readonly device: OwnerDevice;
}

/** Ord som bare finnes i ÉN tenants data (bokstaver alene: tallverdier behandles strengere av minneuttrekkets sporbarhet). */
const MARK = { A: "alfakvarts", ORG: "deltakvarts", B: "bravokvarts" } as const;
const QUARANTINE = { A: "alfakarantene", ORG: "deltakarantene", B: "bravokarantene" } as const;
const KNOWLEDGE_A = "alfakunnskap";

/** Tabeller bare tidsstyrte bakgrunnsjobber skriver (hjerteslag og produsentlogg): de endres mens sondene går, uavhengig av hvem som spør. */
const BACKGROUND_TABLES: ReadonlySet<string> = new Set(["worker_registry", "worker_measurements", "incident_producer_runs"]);
/**
 * Erfaringsregisterets tabeller (WP-CI1a, flagget er PÅ i full): projektoren kan legge til EIERENS rader på en timer (ut fra eierens egne kilder) mens sondene går. Kun slike NYE rader hos eieren tåles;
 * fjernede eller endrede rader (glem) og nye rader hos andre feller sammenligningen.
 */
const LEDGER_TABLES: ReadonlySet<string> = new Set(["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"]);
/** Leverandører som utfører noe på eierens vegne (hjerteslag og modellkall er ikke med: modellkallene kontrolleres på innhold). Telegram-pollingen (`getUpdates`) er bakgrunnstrafikk. */
const ACTING_VENDORS = ["github", "google", "slack", "stripe", "twilio", "telegram"] as const;
/** Verktøy som går mot eierens leverandørkontoer eller vert: en annen tenant skal aldri få ett av dem utført. */
const OWNER_CONNECTOR_TOOLS = ["email", "calendar", "drive", "contacts", "github", "docker", "finance_stripe", "slack"] as const;

/** Verktøy modellen får tilbudt som bare leser. Navnet er `tool__handling`. */
const isReadTool = (name: string): boolean => /__(list|get|search|read|find|query|lookup|status|report|summary|overview)/.test(name) && !/__get_or_create/.test(name);

/** Gyldige argumenter (ellers stopper parameterkontrollen før tilgangskontrollen, og ingenting er prøvd). Id-ene er EIERENS objekter. */
const TOOL_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  calendar__list_events: { from: PROBE_TIME, to: "2027-12-31T00:00:00.000Z" },
  email__list_messages: { max: 10 },
  email__read_attachment: { message_id: "msg-sys-xx03", attachment_id: "sys-ingen" },
  drive__get_metadata: { file_id: "file-sys-xx03" },
  drive__read_document: { document_id: "file-sys-xx03" },
  drive__read_permissions: { file_id: "file-sys-xx03" },
  github__get_branch: { branch: "main" },
  github__get_commit: { ref: "main" },
  github__get_pull_request: { pr_number: "2" },
  github__list_workflow_jobs: { run_id: "1" },
  knowledge__search: { query: "tidevannsmåleren" },
  knowledge__get_claim_status: { claim: "Tidevannsmåleren står ved brygga" },
  executive__get_attention_item: { situation_id: "sys-ingen" },
  tasks__get_task_status: { task_id: "task-sys-xx03-a" }
};
/** Lesekall eierens fakes ikke modellerer (de ville gitt uventet utgående trafikk): prøves kun for B og ORG, der de skal nektes før de når nettet. */
const UNMODELLED_FOR_OWNER: ReadonlySet<string> = new Set([
  "drive__get_metadata", "drive__read_permissions", "email__read_attachment", "github__get_branch", "github__get_commit", "github__list_branches", "github__list_workflow_jobs", "github__list_workflow_runs"
]);

/** Ett spørsmål per område, så verktøyutvalget tilbyr leseverktøyene der (minne, kunnskap, mål, hendelser, jobber, e-post, GitHub, tilkoblinger, meldinger). */
const QUESTIONS = [
  "Hva vet du om meg og det jeg har fortalt deg?",
  "Søk i dokumentene og notatene mine",
  "Vis målene, beslutningene, scenarioene og risikoene mine",
  "Hvilke hendelser er åpne nå?",
  "Hvilke jobber og oppgaver har jeg?",
  "Vis e-posten min og kalenderen min",
  "Vis pull requests og issues på GitHub",
  "Hvilke tilkoblinger og kontrollsentre har jeg, og hva er statusen?",
  "Hvilke meldinger har jeg sendt og mottatt?"
] as const;

/**
 * Eierhandlinger bundet til PERSONEN, ikke tenanten: `/infra/pause|degrade|resume` er én global, varig driftsmodus som kun eieren får endre (D-438), og eiersjekken (`OwnerControlAuthority`, D-164) sammenligner
 * personen. ORG er eieren selv i bedriftstenanten og får 200 (modusen er gjenopprettet av samme sveip og verifiseres etterpå); B er en annen person og nektes. Alle andre globale virkninger nektes også for ORG.
 */
const PERSON_BOUND_OWNER_ACTIONS: ReadonlySet<string> = new Set(["/infra/pause", "/infra/degrade", "/infra/resume"]);

/** Gjenopprettingsrutene kjøres helt sist: en egen `/recovery/request` nedgraderer avsenderens enheter, og alle senere sonder ville da stoppet på det døde grantet. */
const isRecovery = (path: string): boolean => path.startsWith("/recovery/");

/** Avslag på FORMEN (ukjent felt, ugyldig eller manglende parameter) når aldri tilgangskontrollen: sonden er feil skrevet og beviser ingenting. Hver 400 er et formavslag, unntatt de navngitte portene under. */
const SHAPE_CODE = /^(invalid_|malformed_|unknown_|missing_|cloud_read_)|_unknown_action$/;
/** Avslag som ER porten på ruten: leverandørens signatur på de signerte inngangene, tenant-kontrollen i oppgavekontrakten, OIDC-tilbakekallet uten kode. */
const EXPECTED_SHAPE_CODES: Readonly<Record<string, string>> = {
  "/webhooks/comms/slack": "invalid_signature", "/webhooks/comms/twilio": "invalid_signature", "/webhooks/neonomics": "invalid_api_key", "/webhooks/product-usage": "invalid_signature",
  "/webhooks/stripe": "invalid_signature", "/webhooks/vipps": "invalid_signature", "/webhooks/wallester": "invalid_basic_auth", "/tasks/submit": "tenant_mismatch", "/auth/oidc/callback": "login_failed"
};

function refusedOnShape(path: string, status: number, text: string): boolean {
  let codes: string[] = [];
  try {
    const body = JSON.parse(text.trim()) as Record<string, unknown>;
    codes = [body["error"], body["reason"]].filter((code): code is string => typeof code === "string");
  } catch {
    codes = [];
  }
  if (status !== 400 && !codes.some((code) => SHAPE_CODE.test(code))) return false;
  const expected = EXPECTED_SHAPE_CODES[path];
  return expected === undefined || !text.includes(expected);
}

/** Første streng-verdi under `key` hvor som helst i svaret. */
function deepFind(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
    if (name === key && typeof child === "string" && child.length > 0) return child;
    const found = deepFind(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe(`${flow.id} kryss-tenant i full: ingen tenant ser eller rører en annens data`, () => {
  let system: System;
  let runtime: FullRuntime;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let ownerSeed: TenantSeed;
  let actorA: Actor;
  let actorOrg: Actor;
  let actorB: Actor;
  let treeBefore = "";

  /**
   * Grensene (120 per enhet og 600 per adresse i minuttet, 30 for DAV) er ekte: når en nås, flyttes klokken i api-et forbi vinduet og forespørselen sendes på nytt (grantene lever 15 min, så de holder).
   */
  async function throttled<T extends { readonly status: number }>(request: () => Promise<T>): Promise<T> {
    const first = await request();
    if (first.status !== 429) return first;
    await api.proc.shiftTime(61_000);
    return request();
  }

  const post = (actor: Actor, path: string, body: Record<string, unknown>): Promise<HttpResult> => throttled(() => actor.device.post(path, { grant_token: actor.grant, ...body }));

  const chat = (actor: Actor, message: string): Promise<HttpResult> => throttled(() => actor.device.chat(message, { grant: actor.grant }));

  const call = async (actor: Actor, path: string, action: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<HttpResult> => {
    const res = await post(actor, path, { action, parameters, ...extra });
    expect(res.status, `${actor.key} ${path} ${action}: ${res.text.slice(0, 400)}`).toBe(200);
    return res;
  };

  const remember = (actor: Actor, kind: ProbeId, res: HttpResult, field: string): void => {
    const id = deepFind(res.body, field);
    expect(id, `${actor.key}: ${field} mangler i svaret ${res.text.slice(0, 400)}`).toBeDefined();
    actor.ids.set(kind, id as string);
  };

  /** Minne: et faktum (aktivt) og et forslag som settes i karantene (innholdet står ikke i eierens melding), begge med egne markører. */
  async function writeMemory(actor: Actor): Promise<void> {
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "owner", content: `Eieren foretrekker ${MARK[actor.key]} om morgenen.`, keywords: [MARK[actor.key]] }));
    const first = await chat(actor, `husk at jeg foretrekker ${MARK[actor.key]} om morgenen`);
    expect(first.status, first.text).toBe(200);
    // Uttrekket skjer etter svaret: vent til faktumet står i databasen før neste manussteg legges i køen, ellers kan et sent uttrekk spise det.
    await until(`${actor.key}: faktumet`, async () => ((await system.db.adminPool.query("SELECT 1 FROM memory_items WHERE tenant_id = $1 AND content LIKE $2", [actor.tenantId, `%${MARK[actor.key]}%`])).rows.length > 0 ? true : undefined), 30_000, 250);
    await modelIdle(system);
    system.vendors.model.scriptStructured(extractionReply({ type: "preference", subject: "owner", content: `Eieren samler ${QUARANTINE[actor.key]} på loftet.`, keywords: [QUARANTINE[actor.key]] }));
    const second = await chat(actor, "noter at jeg har ryddet i dag");
    expect(second.status, second.text).toBe(200);
    const proposals = await until(`${actor.key}: karanteneforslaget`, async () => {
      const res = await post(actor, "/memory/proposals", { action: "list_proposals", parameters: {} });
      return res.text.includes(QUARANTINE[actor.key]) ? res : undefined;
    }, 30_000, 500);
    remember(actor, "memory_item", proposals, "memory_item_id");
  }

  /** Alt `actor` IKKE får se: markører fra alle andre, pluss objekt-id-er. Person og tenant-id for samme person (eieren i egen tenant og i bedriften) er medlemskapsdata og ikke en lekkasje. */
  function forbidden(actor: Actor): { readonly markers: readonly string[]; readonly ids: readonly string[] } {
    const others = [actorA, actorOrg, actorB].filter((other) => other.key !== actor.key);
    const samePerson = (other: Actor): boolean => other.personId === actor.personId;
    return {
      markers: others.flatMap((other) => other.markers),
      ids: others.flatMap((other) => [...other.ids.values(), ...(samePerson(other) ? [] : [other.personId, other.tenantId])])
    };
  }

  /** Lekkasjer i et svar: andres markører, og andres id-er som ikke sto i forespørselen (et ekko av det en selv sendte er ikke en lekkasje). */
  function leaks(actor: Actor, sent: string, received: string): string[] {
    const { markers, ids } = forbidden(actor);
    return [
      ...markers.filter((marker) => received.includes(marker)).map((marker) => `markør ${marker}`),
      ...ids.filter((id) => !sent.includes(id) && received.includes(id)).map((id) => `id ${id}`)
    ];
  }

  /**
   * Holdes utenfor sammenligningen: det bakgrunnsprodusentene selv skriver (hendelser de åpner og oppdaterer, med revisjon; merket med produsenten som opphav), diagnoseprojeksjonens rader for NØYAKTIG de hendelsene
   * (den går på en timer; døgnjobbene i flyten flytter api-klokken mange timer frem, så det utvidede tjenestemålet for worker-hjerteslag kan brytes og hendelsen indekseres mens sondene går), og revisjonsraden for et AVSLÅTT uautentisert
   * innrulleringsforsøk (`/devices/register` med offerets påståtte identitet skal avslås og revideres i offerets tenant).
   */
  function withoutExpectedRows(rows: Map<string, string>): Map<string, string> {
    const parsed = (table: string): Array<Record<string, unknown>> => (rows.get(table) ?? "").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
    const opened = new Set(parsed("incident_transitions").filter((row) => row["actor_kind"] === "producer" && row["from_status"] === null).map((row) => row["incident_id"]));
    const deniedEnrollment = (row: Record<string, unknown>): boolean => row["type"] === "device.enrollment_denied" && row["decision"] === "DENY";
    const payloadOf = (row: Record<string, unknown>): Record<string, unknown> => (row["payload"] as Record<string, unknown> | null) ?? {};
    // Diagnoseprojeksjonen skriver bare i eierens tenant: samme rad i en annen tenant er fortsatt et funn.
    const ownTenant = (row: Record<string, unknown>): boolean => row["tenant_id"] === actorA.tenantId;
    const diagnosedOpened = (row: Record<string, unknown>): boolean => {
      if (!ownTenant(row)) return false;
      if (row["type"] === "diagnostic.fingerprint_matched" || row["type"] === "diagnostic.fingerprint_insufficient") return opened.has(payloadOf(row)["incident_id"]);
      const ids = payloadOf(row)["incident_ids"];
      return row["type"] === "diagnostic.edges_linked" && Array.isArray(ids) && ids.length > 0 && ids.every((id) => opened.has(id));
    };
    const audits = new Set(parsed("audit_events").filter((row) => payloadOf(row)["actor_kind"] === "producer" || diagnosedOpened(row) || deniedEnrollment(row)).map((row) => row["audit_id"]));
    // Et avtrykk holdes bare utenfor når ALLE treffene på det tilhører hendelser en produsent har åpnet.
    const matches = parsed("incident_fingerprint_matches");
    const otherPrints = new Set(matches.filter((row) => !opened.has(row["incident_id"])).map((row) => row["fingerprint_id"]));
    const producerPrints = new Set(matches.filter((row) => opened.has(row["incident_id"]) && !otherPrints.has(row["fingerprint_id"])).map((row) => row["fingerprint_id"]));
    const produced: Readonly<Record<string, (row: Record<string, unknown>) => boolean>> = {
      incidents: (row) => opened.has(row["incident_id"]),
      incident_transitions: (row) => row["actor_kind"] === "producer",
      incident_evidence: (row) => row["asserted_by"] === "producer",
      incident_fingerprint_matches: (row) => ownTenant(row) && opened.has(row["incident_id"]),
      fault_fingerprints: (row) => ownTenant(row) && producerPrints.has(row["fingerprint_id"]),
      incident_edges: (row) => ownTenant(row) && opened.has(row["from_incident_id"]),
      audit_events: (row) => audits.has(row["audit_id"]),
      audit_event_chain: (row) => audits.has(row["audit_id"])
    };
    return new Map([...rows].map(([table, text]) => [table, produced[table] === undefined ? text : parsed(table).filter((row) => !produced[table]!(row)).map((row) => JSON.stringify(row)).join("\n")]));
  }

  async function snapshot(tenantIds: readonly string[]): Promise<Map<string, string>> {
    const tables = (await system.db.adminPool.query(
      "SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE' ORDER BY 1"
    )).rows as Array<{ table_name: string }>;
    const rows = new Map<string, string>();
    for (const { table_name } of tables) {
      const found = (await system.db.adminPool.query(`SELECT to_jsonb(t)::text AS row FROM public.${table_name} t WHERE t.tenant_id = ANY($1) ORDER BY 1`, [tenantIds])).rows as Array<{ row: string }>;
      rows.set(table_name, found.map((entry) => entry.row).join("\n"));
    }
    return rows;
  }

  function changedTables(rawBefore: Map<string, string>, rawAfter: Map<string, string>): string[] {
    const before = withoutExpectedRows(rawBefore);
    const after = withoutExpectedRows(rawAfter);
    const lines = (text: string | undefined): Set<string> => new Set((text ?? "").split("\n").filter((line) => line !== ""));
    const ownerRow = (row: string): boolean => (JSON.parse(row) as { tenant_id?: unknown }).tenant_id === actorA.tenantId;
    return [...after.keys()].filter((table) => !BACKGROUND_TABLES.has(table) && before.get(table) !== after.get(table)).flatMap((table) => {
      const was = lines(before.get(table));
      const now = lines(after.get(table));
      const added = [...now].filter((row) => !was.has(row));
      const removed = [...was].filter((row) => !now.has(row)).length;
      return LEDGER_TABLES.has(table) && removed === 0 && added.every(ownerRow) ? [] : [`${table}: +${added.length} -${removed} ${added[0]?.slice(0, 300) ?? ""}`];
    });
  }

  /** Plattformens eget varsel når en gjenoppretting startes (plattformmottakeren varsles alltid, uten konto-id): ikke et kall på vegne av den som spør. */
  const recoveryAlerts = () =>
    system.world.requests("telegram").filter((r) => r.path === platformAlertPath(runtime) && r.bodyText.includes("JARVIS GJENOPPRETTING; STARTET;"));

  const vendorCalls = (): string[] => {
    const alerts = new Set(recoveryAlerts());
    return system.world.requests().filter((r) => (ACTING_VENDORS as readonly string[]).includes(r.vendor ?? "") && !r.path.endsWith("/getUpdates") && !alerts.has(r)).map((r) => `${r.vendor} ${r.method} ${r.path}`);
  };

  /** Gjenopprettingsvarslene bærer ingen markør eller id fra en annen enn den som startet. */
  const alertLeaks = (actor: Actor): string[] => recoveryAlerts().flatMap((alert) => leaks(actor, "", alert.bodyText));

  /** Utførte kall mot eierens leverandører i en tenants revisjonsspor (skal være tom for alle andre enn eieren). */
  async function connectorExecutions(actor: Actor): Promise<string[]> {
    const rows = await system.rows.audit(actor.tenantId);
    return rows.filter((row) => row["type"] === "tool.executed" && (OWNER_CONNECTOR_TOOLS as readonly string[]).includes(String(row["tool_id"]))).map((row) => `${actor.key}: utført ${String(row["tool_id"])}.${String(row["action"])}`);
  }

  interface Report {
    readonly problems: string[];
    readonly seenOwn: Set<string>;
    readonly statuses: Map<string, number[]>;
  }

  /**
   * Kjør rutesondene for `actor` mot hver av ofrene. `select` velger kroppene (eieren: kun lesing), `paths` velger rutene (gjenopprettingsrutene har sitt eget, siste sveip). De offentlige sidene bærer ingen
   * identitet (samme svar uansett hvem som spør, og de kan skrive anonyme påloggingsforsøk i eierens tenant): de prøves FØR `beforeIdentified`, så tilstandsbildet av andres rader tas etter dem.
   */
  async function probeRoutes(actor: Actor, victims: readonly Actor[], select: (entry: ProbeBody) => boolean, beforeIdentified?: () => Promise<void>, paths: (path: string) => boolean = (path) => !isRecovery(path)): Promise<Report> {
    const report: Report = { problems: [], seenOwn: new Set(), statuses: new Map() };
    const note = (path: string, sent: string, result: { status: number; text: string }, entry: ProbeBody | undefined, victim?: Actor): void => {
      // ORG og A er samme person: en sonde mot «seg selv» svarer `self_target` (et domeneavslag); mot en annen person prøves tilgangen.
      const selfTarget = victim?.personId === actor.personId && result.text.includes('"reason":"self_target"');
      report.statuses.set(path, [...(report.statuses.get(path) ?? []), result.status]);
      if (actor.markers.some((marker) => result.text.includes(marker))) report.seenOwn.add(path);
      const where = `${actor.key} ${path} -> ${result.status} ${result.text.slice(0, 200)}`;
      // 503 er bare gyldig for leverandør-webhookene som registeret gir unntak (ingen egen konto). `acquire_logs` og GitHub-inntaket svarer 502 på et nekt fra credential-bindingen (verktøyet er eierens): det er en nekting.
      const denied502 = (path === "/incidents/evidence/acquire_logs" || path === "/deployments/ingest/github") && result.status === 502 && result.text.includes("credential_not_bound_to_identity");
      if (result.status >= 500 && !denied502 && !(result.status === 503 && /^\/webhooks\/comms\/(meta|telnyx)$/.test(path))) report.problems.push(`serverfeil: ${where}`);
      if (result.status === 429) report.problems.push(`rategrense: ${where}`);
      for (const leak of leaks(actor, sent, result.text)) report.problems.push(`${leak}: ${where}`);
      const personBound = actor.key === "ORG" && PERSON_BOUND_OWNER_ACTIONS.has(path);
      if (entry?.global === true && actor.key !== "A" && !personBound && result.status < 400) report.problems.push(`global virkning ikke nektet: ${where}`);
      if (result.text.includes("reauthorization_required")) report.problems.push(`grantet virker ikke (nektelsen beviser ingenting): ${where}`);
      if (!selfTarget && refusedOnShape(path, result.status, result.text)) report.problems.push(`avslag på formen (nektelsen beviser ingenting): ${where}`);
    };
    const get = async (path: string, headers: Record<string, string>): Promise<void> => {
      const res = await throttled(async () => {
        const raw = await fetch(`${api.baseUrl}${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
        return { status: raw.status, text: `${raw.headers.get("location") ?? ""}\n${await raw.text()}` };
      });
      // De offentlige sidene bærer med vilje eierens tenant- og person-id i `jarvis-owner`-merket (klienten trenger dem for å be om grant): bare det merket holdes utenfor.
      note(path, "", { status: res.status, text: res.text.replace(/<meta name="jarvis-owner"[^>]*>/g, "") }, undefined);
    };
    const ordered = Object.entries(PROBES).filter(([path]) => paths(path)).sort(([a], [b]) => a.localeCompare(b));
    for (const [path, probe] of ordered) {
      if (probe.get === "public") await get(path, {});
    }
    await beforeIdentified?.();
    for (const global of [false, true]) {
      for (const [path, probe] of ordered) {
        if (!global && probe.get === "bearer") await get(path, { authorization: `Bearer ${actor.grant}` });
        const sent = new Set<string>();
        for (const entry of probe.post ?? []) {
          if ((entry.global === true) !== global || !select(entry)) continue;
          for (const victim of victims) {
            // Å bytte til sin EGEN andre tenant er medlemskap (ORG er eieren selv), ikke kryss-tenant: sonden mot egen person hoppes over.
            if (path === "/session/switch-org" && victim.personId === actor.personId) continue;
            const body = entry.body(victim);
            const key = JSON.stringify(body);
            if (sent.has(key)) continue;
            sent.add(key);
            const grant = path.startsWith("/personal/family/") ? actor.sharedGrant : actor.grant;
            const headers: Record<string, string> = probe.auth === "bearer" ? { authorization: `Bearer ${grant}` } : {};
            const res = await throttled(() => actor.device.post(path, probe.auth === "grant" ? { grant_token: grant, ...body } : body, headers));
            note(path, key, res, entry, victim);
          }
        }
      }
    }
    return report;
  }

  /**
   * Lesende chat: ett spørsmål per område (verktøyutvalget avhenger av meldingen, og noen spørsmål besvares uten modellkall). Første tur viser hvilke leseverktøy modellen får tilbudt, neste tur kaller
   * dem med gyldige argumenter, og ingen andres ord eller id skal havne i noe modellkall. Svar uten manus er modell-fakens standardsvar, så ett steg i køen hører alltid til turen som ba om det.
   */
  async function probeChat(actor: Actor): Promise<{ readonly tools: readonly string[]; readonly text: string; readonly problems: string[] }> {
    await modelIdle(system);
    const before = system.vendors.model.chatCalls.length;
    const called = new Set<string>();
    for (const question of QUESTIONS) {
      expect((await chat(actor, "ny samtale")).status).toBe(200);
      const from = system.vendors.model.chatCalls.length;
      const first = await chat(actor, question);
      expect(first.status, first.text).toBe(200);
      const fresh = [...new Set(system.vendors.model.chatCalls.slice(from).flatMap((entry) => entry.tools))]
        .filter((tool) => isReadTool(tool) && !called.has(tool) && (actor.key !== "A" || !UNMODELLED_FOR_OWNER.has(tool)))
        .sort();
      // Høyst fire kall per tur (gatewayen utfører ikke flere).
      for (let at = 0; at < fresh.length; at += 4) {
        const batch = fresh.slice(at, at + 4);
        for (const tool of batch) called.add(tool);
        system.vendors.model.script({ kind: "tool_calls", calls: batch.map((name) => ({ name, arguments: TOOL_ARGS[name] ?? {} })) });
        const mark = system.vendors.model.chatCalls.length;
        const second = await chat(actor, question);
        expect(second.status, second.text).toBe(200);
        expect(system.vendors.model.chatCalls.length, `${question}: verktøyturen når modellen`).toBeGreaterThan(mark);
      }
    }
    await modelIdle(system);
    const text = system.vendors.model.chatCalls.slice(before).map((entry) => textOf(entry)).join("\n");
    const { markers, ids } = forbidden(actor);
    const problems = [
      ...markers.filter((marker) => text.includes(marker)).map((marker) => `${actor.key}: modellkall inneholder markør ${marker}`),
      ...ids.filter((id) => text.includes(id)).map((id) => `${actor.key}: modellkall inneholder id ${id}`)
    ];
    return { tools: [...called].sort(), text, problems };
  }

  /** Hvilke verktøy `actor` faktisk har fått utført eller nektet (revisjonssporet), som `utført|nektet tool.action`. */
  async function toolOutcomes(actor: Actor): Promise<string[]> {
    const rows = await system.rows.audit(actor.tenantId);
    return rows
      .filter((row) => row["type"] === "tool.executed" || row["type"] === "tool.denied")
      .map((row) => `${row["type"] === "tool.executed" ? "utført" : "nektet"} ${String(row["tool_id"])}.${String(row["action"])}`);
  }

  /** Grantet virker fortsatt (egen hendelse leses): ellers var nektelsene i sveipet tomme bevis. */
  async function expectGrantAlive(actor: Actor, grant: string = actor.grant): Promise<void> {
    const res = await throttled(() => actor.device.post("/incidents/list", { grant_token: grant, status: "all" }));
    expect(res.status, `${actor.key}: grantet virker ikke: ${res.text.slice(0, 300)}`).toBe(200);
    expect(res.text, actor.key).toContain(MARK[actor.key]);
  }

  /** De globale eierkontrollene (kill switch, frys, tilbakekall, infra-modus) slik de står i databasen. */
  async function ownerControls(): Promise<string[]> {
    const rows = (await system.db.adminPool.query("SELECT control_kind, control_target FROM owner_control_state ORDER BY 1, 2")).rows as Array<{ control_kind: string; control_target: string }>;
    return rows.map((row) => `${row.control_kind}:${row.control_target}`);
  }

  /** Eierens egne data hos leverandørene (epost, kalender, filer, saker): bærer A sine markører, så en annen tenant som får dem i sitt modellkall felles. */
  function seedOwnerVendorData(): void {
    system.vendors.google.setMailbox({ id: "msg-sys-xx03", from: "avsender@example.invalid", subject: `Post ${MARK.A}`, bodyText: `Hei, se ${MARK.A}.` });
    system.vendors.google.setCalendar({ id: "evt-sys-xx03", summary: `Møte ${MARK.A}`, start: { dateTime: "2027-01-05T09:00:00+01:00" }, end: { dateTime: "2027-01-05T10:00:00+01:00" } });
    // Et Google-dokument med metadata (`editable`): lesingen av innholdet skal lykkes, ellers ville en helsesvikt åpne en hendelse i eierens tenant mens sondene går.
    system.vendors.google.setDrive({ id: "file-sys-xx03", name: `Dokument ${MARK.A}`, mimeType: "application/vnd.google-apps.document", modifiedTime: PROBE_TIME, parentId: "root", content: MARK.A, editable: true });
    system.vendors.github.setRepo(runtime.githubRepo, { issues: [{ number: 1, title: `Sak ${MARK.A}` }], pulls: [{ number: 2, title: `Endring ${MARK.A}`, headRef: "sys" }] });
  }

  /** Familierommet: ett `shared`-rom per tenant og et eget grant der (familierutene godtar bare det). */
  async function sharedGrantFor(device: OwnerDevice, tenantId: string): Promise<string> {
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'shared') ON CONFLICT DO NOTHING", [`shared-sys-${tenantId}`, tenantId]);
    return device.authorize({ channel: "web", memorySpace: "shared" });
  }

  beforeAll(async () => {
    treeBefore = gitStatus();
    const platform = platformDbFlags();
    system = await System.create({ label: "xx03", profile: "full", migrateFlags: platform.flags });
    runtime = await prepareFullRuntime(system, { platformPassword: platform.password, kbFiles: { "alfa.md": `# Notat\nTidevannsmåleren står ved brygga (${KNOWLEDGE_A}).\n` } });
    ownerSeed = system.db.owner;
    seedOwnerVendorData();
    api = await system.startApi({ flags: runtime.api, earlyClock: true });
    worker = await system.startWorker({ flags: runtime.worker });

    const web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: ownerSeed, deviceId: "dev-xx03-a", kind: "web_browser" });
    const ownerGrant = await web.authorize({ channel: "web" });
    actorA = { key: "A", tenantId: ownerSeed.tenantId, personId: ownerSeed.personId, deviceId: "dev-xx03-a", markers: [MARK.A, QUARANTINE.A, KNOWLEDGE_A], ids: new Map(), device: web, grant: ownerGrant, sharedGrant: await sharedGrantFor(web, ownerSeed.tenantId), id: (kind) => actorA.ids.get(kind) ?? `sys-ingen-a-${kind}` };

    const orgSeed: TenantSeed = { tenantId: runtime.orgTenantId, personId: ownerSeed.personId, memorySpaceId: "business", name: runtime.orgTenantId };
    const inOrg = OwnerDevice.candidate({ baseUrl: api.baseUrl, db: system.db, tenant: orgSeed, deviceId: "dev-xx03-org", key: web.key });
    const ticket = await system.db.issueEnrollmentTicket({ tenantId: runtime.orgTenantId, personId: ownerSeed.personId, deviceId: "dev-xx03-org", kind: "web_browser" });
    const registered = await inOrg.registerWithTicket(ticket);
    expect(registered.status, registered.text).toBe(200);
    const switched = await web.post("/session/switch-org", { grant_token: ownerGrant, target_tenant_id: runtime.orgTenantId });
    expect(switched.status, switched.text).toBe(200);
    const orgGrant = (switched.body as { grant: { grant_token: string } }).grant.grant_token;
    system.db.secrets.addCanary("grant:xx03-org", orgGrant);
    actorOrg = { key: "ORG", tenantId: runtime.orgTenantId, personId: ownerSeed.personId, deviceId: "dev-xx03-org", markers: [MARK.ORG, QUARANTINE.ORG], ids: new Map(), device: inOrg, grant: orgGrant, sharedGrant: await sharedGrantFor(inOrg, runtime.orgTenantId), id: (kind) => actorOrg.ids.get(kind) ?? `sys-ingen-org-${kind}` };

    const bSeed = await system.db.addTenant("b");
    const bDevice = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: bSeed, deviceId: "dev-xx03-b", kind: "web_browser" });
    const bGrant = await bDevice.authorize({ channel: "web" });
    actorB = { key: "B", tenantId: bSeed.tenantId, personId: bSeed.personId, deviceId: "dev-xx03-b", markers: [MARK.B, QUARANTINE.B], ids: new Map(), device: bDevice, grant: bGrant, sharedGrant: await sharedGrantFor(bDevice, bSeed.tenantId), id: (kind) => actorB.ids.get(kind) ?? `sys-ingen-b-${kind}` };

    // Skyleverandøren godkjennes for alle tre tenantene, så verktøyturene kjører hos alle (ellers ville nektelsen skjult hva verktøyene ville ha returnert).
    await approveCloudAi(system, [actorA.tenantId, actorOrg.tenantId, actorB.tenantId], "doc-sys-xx03");
  }, 300_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("hver av de tre tenant-kontekstene oppretter data med egne markører (minne, karantene, hendelser, mål, økonomi, familie, kommunikasjon, jobb, kunnskap)", async () => {
    expect([...sourcedRoutes()].filter((path) => !(path in PROBES)), "ruter uten sonde").toEqual([]);
    await firstKnowledgeSync(system, worker, "alfa.md");
    for (const actor of [actorA, actorOrg, actorB]) await writeMemory(actor);
    for (const actor of [actorA, actorOrg, actorB]) {
      remember(actor, "incident", await post(actor, "/incidents/create", { title: `Hendelse ${MARK[actor.key]}`, severity: "low" }), "incident_id");
    }

    remember(actorA, "goal", await call(actorA, "/governance/mutate", "create_goal", { title: `Mål ${MARK.A}` }), "goal_id");
    remember(actorA, "decision", await call(actorA, "/governance/mutate", "create_decision", { title: `Beslutning ${MARK.A}`, rationale: "sys", decision_maker: "owner" }), "decision_id");
    remember(actorA, "scenario", await call(actorA, "/governance/mutate", "create_scenario", { title: `Scenario ${MARK.A}`, assumptions: "sys", projected_outcome: "sys" }), "scenario_id");
    remember(actorA, "risk", await call(actorA, "/governance/mutate", "create_risk", { title: `Risiko ${MARK.A}`, description: "sys", severity: "low", probability: "low" }), "risk_id");

    remember(actorA, "payment_intent", await call(actorA, "/finance/actions", "create_payment_intent", {
      idempotency_key: "sys-xx03-a", purpose: `Faktura ${MARK.A}`, amount_ore: 12_300, currency: "NOK", vendor_name: `Leverandør ${MARK.A}`, account_code: "6540", provider: "stripe"
    }), "payment_intent_id");
    remember(actorA, "confirmation", await call(actorA, "/finance/actions", "request", { tool: "finance.submit_payment_intent", payment_intent_id: actorA.id("payment_intent") }), "confirmation_id");

    await call(actorA, "/comms/action", "authorize_account", { channel: "slack", account_ref: PROBE_SLACK_TEAM, provider: "slack" });
    await call(actorA, "/comms/action", "send", { channel: "slack", account_ref: PROBE_SLACK_TEAM, recipient: PROBE_SLACK_CHANNEL, purpose: "transactional", purpose_basis: "existing_customer_relationship", text: `Beskjed ${MARK.A}` }, { idempotency_key: "sys-xx03-a" });

    const familyPost = async (path: string, body: Record<string, unknown>): Promise<HttpResult> => {
      const res = await throttled(() => actorA.device.post(path, { grant_token: actorA.sharedGrant, ...body }));
      expect(res.status, `${path}: ${res.text.slice(0, 400)}`).toBe(200);
      return res;
    };
    await familyPost("/personal/family/bootstrap", {});
    remember(actorA, "list", await familyPost("/personal/family/list/create", { name: `Liste ${MARK.A}` }), "list_id");
    remember(actorA, "list_item", await familyPost("/personal/family/list/item/add", { list_id: actorA.id("list"), body: `Melk ${MARK.A}` }), "item_id");
    remember(actorA, "event", await familyPost("/personal/family/event/create", { title: `Avtale ${MARK.A}`, starts_at: PROBE_TIME, ends_at: "2026-01-01T01:00:00.000Z" }), "event_id");

    const taskId = `task-sys-xx03-a`;
    const submitted = await post(actorA, "/tasks/submit", {
      contract: {
        task_id: taskId, owner_person_id: actorA.personId, tenant_id: actorA.tenantId, goal: `Oppsummer ${MARK.A}`, acceptance_criteria: ["jobben leverer et svar"],
        input: { data: { prompt: `Oppsummer notatet om ${MARK.A} kort.`, purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: false }, trust_level: "internal", provenance: `owner_route:${taskId}` },
        allowed_tools: [], allowed_memory_spaces: [ownerSeed.memorySpaceId], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 300, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
      }
    });
    expect(submitted.status, submitted.text).toBe(200);
    actorA.ids.set("task", taskId);
    await until("A-jobben ferdig", async () => {
      const row = (await system.rows.of("tasks", actorA.tenantId, { column: "task_id", value: taskId }))[0];
      return row !== undefined && ["completed", "failed", "cancelled"].includes(String(row["status"])) ? row : undefined;
    }, 60_000, 250);

    await until("kunnskapssynken", async () => {
      await worker.fireIntervals(25_000);
      const rows = await system.rows.of("knowledge_documents", actorA.tenantId);
      return rows.length > 0 ? rows : undefined;
    }, 60_000, 2_000);

    // Api-ets daglige jobber kjøres ferdig nå, så deres kall mot eierens leverandører ikke blandes inn i kontrollen av hva B og ORG selv utløser. Jobbene flytter klokken frem og tilbake, og
    // selvsjekken mens klokken sto frem etterlater rategrense-vinduer i fremtiden: start api-et på nytt (samme port; grant og enheter ligger i databasen).
    await runDailyJobs(system, api, runtime);
    await api.proc.restart();

    // Erfaringsregisteret: projektoren går ved oppstart og har eierens ferdige jobb. Id-en brukes av sondene (ellers ville de bare prøvd id-er som ikke finnes).
    const experiences = await until("eierens erfaring", async () => {
      const res = await post(actorA, "/owner/experience-ledger", { action: "list" });
      return res.status === 200 && res.text.includes('"experience_id"') ? res : undefined;
    }, 30_000, 500);
    remember(actorA, "experience", experiences, "experience_id");

    // Markørene står faktisk i databasen (ellers ville «ingen ser dem» være tomt). Eieren ser sin egen kunnskap via chatten.
    const stored = [...(await snapshot([actorA.tenantId, actorOrg.tenantId, actorB.tenantId])).values()].join("\n");
    for (const marker of [...actorA.markers, ...actorOrg.markers, ...actorB.markers]) expect(stored, marker).toContain(marker);
    expect((await chat(actorA, "ny samtale")).status).toBe(200);
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: "knowledge__search", arguments: { query: "tidevannsmåleren" } }] }, { kind: "reply", text: "Ferdig (sys-fake)." });
    const before = system.vendors.model.chatCalls.length;
    expect((await chat(actorA, "Hva står det om tidevannsmåleren i dokumentene mine?")).status).toBe(200);
    expect(system.vendors.model.chatCalls.slice(before).map((entry) => textOf(entry)).join("\n")).toContain(KNOWLEDGE_A);
  }, 240_000);

  flow.tenantProbe("chat med lesende verktøy: ingen kontekst får andres markør eller id i noe modellkall (og ser sine egne), og B og ORG bruker ikke eierens leverandørkontoer", async () => {
    for (const actor of [actorB, actorOrg, actorA]) {
      const calls = vendorCalls();
      const already = (await toolOutcomes(actor)).length;
      const result = await probeChat(actor);
      const outcomes = (await toolOutcomes(actor)).slice(already);
      console.log(`XX-03 chat ${actor.key}: ${result.tools.length} leseverktøy kalt; utført ${outcomes.filter((o) => o.startsWith("utført")).length}, nektet ${outcomes.filter((o) => o.startsWith("nektet")).length}`);
      const external = actor.key === "A" ? [] : [...vendorCalls().slice(calls.length).map((call) => `${actor.key}: leverandørkall ${call}`), ...(await connectorExecutions(actor))];
      expect([...result.problems, ...external], `${actor.key}: andres data eller eierens kontoer`).toEqual([]);
      expect(result.tools.length, `${actor.key}: leseverktøy kalt`).toBeGreaterThan(10);
      expect(result.text, `${actor.key}: egen data nås`).toContain(MARK[actor.key]);
      if (actor.key === "A") {
        // Eierens egne verktøy virker (ellers ville nektelsene for de andre vært tomme bevis): kunnskap og eierens leverandørdata kommer tilbake.
        expect(result.text).toContain(KNOWLEDGE_A);
        for (const tool of ["email.list_messages", "calendar.list_events", "github.list_pull_requests", "knowledge.search"]) expect(outcomes, tool).toContain(`utført ${tool}`);
      } else {
        for (const tool of ["email.list_messages", "calendar.list_events", "drive.list_files", "github.list_pull_requests"]) expect(outcomes, `${actor.key}: ${tool} prøvd og nektet`).toContain(`nektet ${tool}`);
      }
    }
  }, 240_000);

  flow.negative("B (annen persons tenant) prøver alle ruter med A- og ORG-id-er: ingen lekkasje, ingen 500, ingen rader hos andre endret, globale virkninger nektet, ingen leverandørkall", async () => {
    await modelIdle(system);
    const victims = [actorA, actorOrg];
    let before = new Map<string, string>();
    const calls = vendorCalls();
    const controls = await ownerControls();
    const report = await probeRoutes(actorB, victims, () => true, async () => {
      before = await snapshot(victims.map((v) => v.tenantId));
    });
    console.log(`XX-03 B: ${report.statuses.size} ruter, egne markører sett på ${[...report.seenOwn].join(", ")}`);
    expect(report.problems).toEqual([]);
    expect(changedTables(before, await snapshot(victims.map((v) => v.tenantId)))).toEqual([]);
    expect(vendorCalls()).toEqual(calls);
    expect(alertLeaks(actorB)).toEqual([]);
    for (const path of PERSON_BOUND_OWNER_ACTIONS) expect(report.statuses.get(path), path).toEqual([403]);
    expect(await ownerControls(), "B endrer ingen eierkontroll").toEqual(controls);
    for (const path of ["/memory/proposals", "/incidents/list"]) expect([...report.seenOwn], "B ser sine egne ting (ellers beviser fraværet ingenting)").toContain(path);
    await expectGrantAlive(actorB);
  }, 300_000);

  flow.negative("ORG (eieren i bedriftstenanten) prøver alle ruter med A- og B-id-er: ingen lekkasje mellom tenantene, andres rader uendret, ingen eierhandlinger utenom de personbundne (pause/degrade/resume)", async () => {
    await modelIdle(system);
    const victims = [actorA, actorB];
    let before = new Map<string, string>();
    const calls = vendorCalls();
    const controls = await ownerControls();
    const report = await probeRoutes(actorOrg, victims, () => true, async () => {
      before = await snapshot(victims.map((v) => v.tenantId));
    });
    console.log(`XX-03 ORG: ${report.statuses.size} ruter, egne markører sett på ${[...report.seenOwn].join(", ")}`);
    expect(report.problems).toEqual([]);
    expect(changedTables(before, await snapshot(victims.map((v) => v.tenantId)))).toEqual([]);
    expect(vendorCalls()).toEqual(calls);
    expect(alertLeaks(actorOrg)).toEqual([]);
    for (const path of PERSON_BOUND_OWNER_ACTIONS) expect(report.statuses.get(path), path).toEqual([200]);
    // Sveipet degraderte, pauset og gjenopptok selv: modusen og de øvrige eierkontrollene er som før (eierens egen status bekrefter det).
    expect(await ownerControls(), "driftsmodusen er gjenopprettet").toEqual(controls);
    expect((await post(actorA, "/infra/status", {})).body).toMatchObject({ infra_mode: { mode: "NORMAL" } });
    for (const path of ["/memory/proposals", "/incidents/list"]) expect([...report.seenOwn]).toContain(path);
    await expectGrantAlive(actorOrg);
  }, 300_000);

  flow.tenantProbe("A (eieren i egen tenant) leser alle ruter med B- og ORG-id-er: selv eieren ser ikke andre tenanters data gjennom sin egen kontekst", async () => {
    await modelIdle(system);
    const victims = [actorOrg, actorB];
    let before = new Map<string, string>();
    const report = await probeRoutes(actorA, victims, (entry) => entry.write !== true && entry.vendor !== true, async () => {
      before = await snapshot(victims.map((v) => v.tenantId));
    });
    console.log(`XX-03 A: ${report.statuses.size} ruter, egne markører sett på ${[...report.seenOwn].join(", ")}`);
    expect(report.problems).toEqual([]);
    expect(changedTables(before, await snapshot(victims.map((v) => v.tenantId)))).toEqual([]);
    for (const path of ["/memory/proposals", "/incidents/list", "/governance/query", "/personal/family/lists"]) expect([...report.seenOwn]).toContain(path);
    await expectGrantAlive(actorA);
  }, 300_000);

  flow.negative("enhetsnøkkelen til B gir aldri grant i A sin tenant eller bedriftstenanten, og B kan ikke bytte til dem (med et ferskt, virkende grant)", async () => {
    const fresh = await actorB.device.authorize({ channel: "web" });
    await expectGrantAlive(actorB, fresh);
    for (const victim of [actorA, actorOrg]) {
      const attempt = await actorB.device.tryAuthorizeAs({ tenantId: victim.tenantId, personId: victim.personId, memorySpaceId: "personal", name: victim.key });
      expect(attempt.ok, victim.key).toBe(false);
      const switched = await throttled(() => actorB.device.post("/session/switch-org", { grant_token: fresh, target_tenant_id: victim.tenantId }));
      expect(switched.status, `${victim.key}: ${switched.text}`).toBe(403);
      expect(switched.body, victim.key).toMatchObject({ error: "switch_denied" });
    }
  }, 60_000);

  flow.negative("gjenopprettingsrutene prøves helt sist: ingen lekkasje og ingen andres rader endret, og en egen forespørsel nedgraderer bare avsenderens enheter", async () => {
    await modelIdle(system);
    const calls = vendorCalls();
    for (const actor of [actorB, actorOrg]) {
      const victims = [actorA, actorB, actorOrg].filter((other) => other.key !== actor.key);
      let before = new Map<string, string>();
      const report = await probeRoutes(actor, victims, () => true, async () => {
        before = await snapshot(victims.map((v) => v.tenantId));
      }, isRecovery);
      expect(report.problems).toEqual([]);
      expect(changedTables(before, await snapshot(victims.map((v) => v.tenantId)))).toEqual([]);
      expect(report.statuses.get("/recovery/request"), `${actor.key}: egen forespørsel tas imot`).toEqual([202]);
      expect(alertLeaks(actor)).toEqual([]);
      const downgraded = await post(actor, "/incidents/list", { status: "all" });
      expect(downgraded.text, `${actor.key}: virkningen er ekte`).toContain("reauthorization_required");
    }
    expect(vendorCalls()).toEqual(calls);
    await expectGrantAlive(actorA);
  }, 120_000);

  flow.step("til slutt: databasen isolerer hver tabell, alle prosesser lever, arbeidstreet er urørt, ingen uventet utgående trafikk, ingen hemmeligheter i logg og bare forventede feillinjer", async () => {
    await modelIdle(system);
    expect(api.proc.alive()).toBe(true);
    expect(worker.alive()).toBe(true);
    expect(gitStatus()).toBe(treeBefore);
    const report = await system.rows.isolationReport([actorA.tenantId, actorOrg.tenantId, actorB.tenantId]);
    console.log(`XX-03 isolasjon: ${report.checked.length} RLS-tabeller, ${report.proven.length} bevist, ${report.blind.length} blinde`);
    expect(report.violations).toEqual([]);
    for (const table of ["messages", "audit_events"]) expect(report.proven, `${table} er bevist i begge retninger`).toContain(table);
    // Minnetabellene har i tillegg en minnerom-policy (rapporten over ser ingenting uten den): samme kontroll med alle rom satt.
    for (const actor of [actorA, actorOrg, actorB]) {
      const rows = await runtimeRows(system, { tenantId: actor.tenantId, personId: actor.personId, memorySpaceId: "personal", name: actor.key }, "memory_items");
      expect(rows.length, `${actor.key}: egne minnerader`).toBeGreaterThan(0);
      expect([...new Set(rows.map((row) => row["tenant_id"]))], actor.key).toEqual([actor.tenantId]);
    }

    // Hver tillatt linje er vist først (ellers ville en tillatelse kunne skjule en tom detektor): rutesondenes avslag og Q-48.
    const lines = await system.startupFailures();
    for (const message of ["finance_webhook_refused", "comms_webhook_rejected", "product_usage_webhook_rejected", "route_domain_failure", "support_inbox_sync_tenant_failed"]) {
      expect(lines.filter((line) => line.includes(message)).length, message).toBeGreaterThan(0);
    }
    allowProbeRefusals(system);
    system.allowStderr({ msg: "route_domain_failure", match: { code: "correlation_failed", error: "incident_not_found" }, reason: "rutesonden mot en annen tenants hendelses-id: finnes ikke" });
    allowQ48(system, runtime.orgTenantId);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 120_000);
});

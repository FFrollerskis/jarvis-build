import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { redactForLog, withTenantTransaction, writeAudit } from "@jarvis/core";
import type { ControlStateReadBound } from "@jarvis/policy";

/**
 * WP-SECFIX4: nødbremsen (kill switch) på RUTENIVÅ og for PLANLAGTE KJØRINGER i api-prosessen.
 *
 * BAKGRUNN. Policy Gateway nekter alt (unntatt selvgjenoppretting) mens den durable bryteren er på - men bare for kall som GÅR gjennom ToolGateway/`policy.authorize`. Noen skrive-ruter og planlagte kjøringer går direkte til
 * domenet (`/vision/capture/*`, leverandørsynkene, svar-sveipet) og så aldri bremsen. `config/security/kill-switch-routes.json` er den ENE fortegnelsen over hver skrive-rute og hver planlagt kjøring med nøyaktig én klasse:
 *   effect   starter jobb/opptak/utsendelse/leverandørkall utenfor databasen. Med bremsen PÅ: avvist FØR noe skrives eller køes (503 `effect_blocked`). Tvil er alltid `effect`.
 *   config   ren konfig/tilstand i Jarvis. Virker, men svaret bærer `kill_switch: "active" | "unreadable"` slik at flater kan kreve typet bekreftelse.
 *   stop     reduserer risiko (fjerne, trekke tilbake, pause). Virker ALLTID.
 *   read     leser kun. Uberørt. guarded: håndheves allerede nedstrøms (gateway.execute / policy.authorize / egen vakt). inbound: signert innkommende (leverandøren eier tidspunktet). exempt: kan ikke bremses uten å
 *            stenge eieren ute (innlogging, gjenoppretting) eller gjøre ingenting utover databasen.
 * En skrive-rute som IKKE står i registeret behandles som `effect` (standard er nekt), og en vakttest feller koden hvis en rute mangler.
 *
 * PRINSIPPER (alle låst av tester):
 *   1. Bremsen leses PER FORESPØRSEL/KJØRING fra den DELTE durable kilden (`KillSwitch.isActiveDurable`, samme som gatewayen) - ALDRI en prosess-cache. Bare `effect`, `config` og uregistrert leser den (minst mulig lesing, og én
 *      avgjørelse per forespørsel selv om hooken kalles to ganger). Samtidige kallere deler ÉN utestående lesing per leser (en hengende lesing kan dermed aldri tømme poolen), men hver får et svar fra en lesing som startet ETTER at den spurte, og
 *      ingenting huskes når lesingen er ferdig. En lesing lever høyst `BRAKE_READ_ABORT_MS` (se `readBrakeState`).
 *   2. FAIL CLOSED: kan bremsen ikke leses (feil, ugyldig svar, manglende kobling, ELLER intet svar innen fristen `BRAKE_READ_TIMEOUT_MS`) nektes `effect` med `kill_switch_unreadable`, og planlagte effekt-kjøringer hoppes over.
 *      Hver kaller har sin egen frist: en henger i den durable lesingen skal aldri la en forespørsel henge for alltid eller en planlagt kjøring stå fast uten logglinje.
 *   3. Nektelsen skjer ETTER autentisering (ingen bremsetilstand lekker til uautentiserte) og FØR noen domeneoperasjon. En avvist forespørsel revideres best-effort (`tool.denied`/DENY); en revisjonsfeil endrer ALDRI avgjørelsen, og avslaget venter høyst `BRAKE_AUDIT_DEADLINE_MS` på revisjonsraden.
 *   4. Uten `emergencyBrake`-kobling nektes effekt-ruter (feilkobling = fail closed) men config-ruter får INGEN markør (markøren er kun et brukergrensesnitt-hint; svarene er byte-like som før uten kobling).
 *   5. En planlagt effekt-kjøring som hoppes over FULLFØRER normalt: dagen avsluttes uten nytt forsøk (samme konvensjon som `sweep_skipped_owner_pause` for en bevisst pause). En DAGLIG sveip (`underBrakeDaily`) bokføres som HOPPET OVER
 *      med en fast markør i `scheduler_state` (bremsen PÅ eller bremsen ulesbar, to markører), ikke som en vanlig fullføring. Kjøringen tas ikke igjen før neste planlagte dag - kjent og dokumentert begrensning (runbooken).
 */
export const ROUTE_CLASSES = ["effect", "config", "stop", "read", "guarded", "inbound", "exempt"] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];
const JOB_KINDS: readonly string[] = ["daily", "interval", "timer", "starter"];
const ROUTE_KEY = /^(POST|PUT|PATCH|DELETE) \/[a-z][a-z0-9_-]*(\/[a-z0-9_-]+)*$/;
const REGISTER_SCHEMA = "jarvis.kill-switch-routes/1";
const REGISTER_FILE = fileURLToPath(new URL("../../../config/security/kill-switch-routes.json", import.meta.url));

/** Det bremsen trenger av kill switchen: den durable lesingen (samme metode som Policy Gateway og ToolGateway bruker). `bound` avgrenser den (se `BRAKE_READ_ABORT_MS`); en leser som ignorerer den blir forlatt ved samme frist. */
export interface BrakeReader {
  isActiveDurable(bound?: ControlStateReadBound): Promise<boolean>;
}
export interface EmergencyBrakeDeps {
  killSwitch: BrakeReader;
  /** Valgfri: brukes kun til å skrive revisjonsraden for en avvist forespørsel (beste innsats). */
  pool?: pg.Pool;
  /** KUN for tester: fristen for lesingen i ms (standard `BRAKE_READ_TIMEOUT_MS`). Aldri en miljøvariabel; en ugyldig verdi (NaN, 0, negativ, uendelig) faller tilbake til standarden. */
  readTimeoutMs?: number;
  /** KUN for tester: fristen for revisjonsskrivingen til et avslag i ms (standard `BRAKE_AUDIT_DEADLINE_MS`). Aldri en miljøvariabel; en ugyldig verdi (NaN, 0, negativ, uendelig) faller tilbake til standarden. */
  auditDeadlineMs?: number;
}
export type BrakeState = "off" | "active" | "unreadable";
export type BrakeRefusalReason = "kill_switch_active" | "kill_switch_unreadable";
export type BrakeDecision =
  | { kind: "proceed" }
  | { kind: "mark"; state: "active" | "unreadable" }
  | { kind: "refuse"; reason: BrakeRefusalReason };
export interface BrakeRefusal {
  status: 503;
  body: { error: "effect_blocked"; reason: BrakeRefusalReason; request_id: string };
}
export interface BrakeRegister {
  routes: ReadonlyMap<string, RouteClass>;
  jobs: ReadonlyMap<string, RouteClass>;
}

function invalid(detail: string): never {
  throw new Error(`kill_switch_register_invalid: ${detail}`);
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function classOf(entry: Record<string, unknown>, label: string, isJob: boolean): RouteClass {
  const cls = entry["class"];
  if (typeof cls !== "string" || !(ROUTE_CLASSES as readonly string[]).includes(cls)) invalid(`${label}: ukjent klasse`);
  const enforcedBy = entry["enforced_by"];
  if (cls === "guarded" && (typeof enforcedBy !== "string" || enforcedBy.trim().length === 0)) invalid(`${label}: guarded uten enforced_by`);
  // En effekt- eller unntaksklassifisering skal alltid være begrunnet, og en effekt-JOBB skal ha porten `underBrake` (kallet selv låses av vakttesten): kravene stilles også her, slik at en feil fil stopper oppstarten.
  const why = entry["why"];
  if ((cls === "effect" || cls === "exempt") && (typeof why !== "string" || why.trim().length === 0)) invalid(`${label}: ${cls} uten why`);
  if (isJob && cls === "effect" && entry["gate"] !== "underBrake") invalid(`${label}: effect-jobb uten gate underBrake`);
  return cls as RouteClass;
}

/** STRENG parser (fail closed ved oppstart): ukjent skjema, klasse, jobbart eller rutenøkkel, duplikater, `guarded` uten `enforced_by`, `effect`/`exempt` uten `why` og en `effect`-jobb uten `gate: "underBrake"` avvises. */
export function parseBrakeRegister(raw: unknown): BrakeRegister {
  if (!isRecord(raw)) return invalid("filen er ikke et objekt");
  if (raw["schema"] !== REGISTER_SCHEMA) invalid("feil skjema");
  const routesRaw = raw["routes"];
  const jobsRaw = raw["jobs"];
  if (!Array.isArray(routesRaw)) return invalid("routes er ikke en liste");
  if (!Array.isArray(jobsRaw)) return invalid("jobs er ikke en liste");
  const routes = new Map<string, RouteClass>();
  for (const entry of routesRaw as unknown[]) {
    if (!isRecord(entry)) return invalid("en rute-oppføring er ikke et objekt");
    const key = entry["route"];
    if (typeof key !== "string" || !ROUTE_KEY.test(key)) return invalid(`ugyldig rutenøkkel ${String(key).slice(0, 80)}`);
    if (routes.has(key)) return invalid(`duplikat rute ${key}`);
    routes.set(key, classOf(entry, key, false));
  }
  const jobs = new Map<string, RouteClass>();
  for (const entry of jobsRaw as unknown[]) {
    if (!isRecord(entry)) return invalid("en jobb-oppføring er ikke et objekt");
    const name = entry["job"];
    if (typeof name !== "string" || name.length === 0) return invalid("jobbnavn mangler");
    if (typeof entry["kind"] !== "string" || !JOB_KINDS.includes(entry["kind"])) return invalid(`${name}: ukjent jobbart`);
    if (jobs.has(name)) return invalid(`duplikat jobb ${name}`);
    jobs.set(name, classOf(entry, name, true));
  }
  return { routes, jobs };
}

let cachedRegister: BrakeRegister | undefined;
/** Registeret er STATISKE data (leses én gang). Bremsetilstanden caches derimot aldri. Kaster `kill_switch_register_invalid` hvis filen mangler eller er ugyldig. */
export function brakeRegister(): BrakeRegister {
  if (cachedRegister === undefined) {
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(REGISTER_FILE, "utf8")) as unknown;
    } catch (err) {
      return invalid(`kan ikke leses (${err instanceof Error ? err.message.slice(0, 80) : "ukjent feil"})`);
    }
    cachedRegister = parseBrakeRegister(doc);
  }
  return cachedRegister;
}

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** Trenger denne klassen/metoden en lesing av bremsen? Kun skrivende metoder, og kun `effect`, `config` og uregistrert. Ukjent eller tom metode regnes som skriving (strengeste). */
export function classNeedsBrake(cls: RouteClass | undefined, method: string): boolean {
  if (READ_METHODS.has(method)) return false;
  return cls === undefined || cls === "effect" || cls === "config";
}

/** REN avgjørelse: klasse x metode x bremsetilstand. `effect` og uregistrert nektes, `config` merkes, alt annet (og alt med bremsen AV) slippes uendret gjennom. */
export function decideBrake(cls: RouteClass | undefined, method: string, state: BrakeState): BrakeDecision {
  if (state === "off" || !classNeedsBrake(cls, method)) return { kind: "proceed" };
  if (cls === "config") return { kind: "mark", state };
  return { kind: "refuse", reason: state === "active" ? "kill_switch_active" : "kill_switch_unreadable" };
}

/**
 * Fristen (ms) for lesingen av den durable bryteren. Svarer ikke lesingen innen fristen, er bryteren `unreadable` (fail closed). En NAVNGITT konstant: den kan IKKE settes med en miljøvariabel (en bremse som kan slås av eller
 * gjøres uendelig med en variabel er ikke en bremse). Tester kan sende en kortere frist som parameter / `EmergencyBrakeDeps.readTimeoutMs` / `underBrake`-valget `readTimeoutMs`.
 */
export const BRAKE_READ_TIMEOUT_MS = 3000;

/**
 * Høyeste levetid (ms) for ÉN lesing av bryteren (SECFIX4b). Er den ikke besvart innen fristen, forlates den: en oppkoblet tilkobling ødelegges, ventende kallere får `unreadable`, og neste spørsmål starter en NY lesing. Uten grensen kunne en lesing
 * som aldri kommer tilbake holde bryteren ulesbar til prosessen ble startet på nytt. Lik kallerens frist: en lesing lever aldri lenger enn fristen til kalleren som startet den.
 */
export const BRAKE_READ_ABORT_MS = BRAKE_READ_TIMEOUT_MS;
/** Serverens egen frist (ms) for lesingen (`statement_timeout`/`lock_timeout`/`idle_in_transaction_session_timeout`): kortere enn `BRAKE_READ_ABORT_MS`, så serveren normalt gir opp først og ingen backend blir stående og vente på en lås. */
export const BRAKE_READ_SERVER_TIMEOUT_MS = 2000;

/** Kun en endelig, positiv frist godtas; alt annet (NaN, 0, negativ, uendelig, manglende) gir standarden, slik at fristen aldri kan skrus av. */
const readDeadlineMs = (timeoutMs: number | undefined): number => (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : BRAKE_READ_TIMEOUT_MS);

/**
 * Fristen (ms) for REVISJONSRADEN til et avslag (SECFIX4b, F-LOW-1). Avslaget (503) venter høyst så lenge på revisjonsskrivingen, uansett om poolen er mettet: total ventetid for et avslag er dermed høyst `BRAKE_READ_TIMEOUT_MS` +
 * denne fristen. En revisjonsrad som ikke er skrevet innen fristen er best-effort-tapt for avslaget (logglinjen `effect_route_audit_deadline_missed`); skrivingen får gå ferdig i bakgrunnen. Som lesefristen er den en NAVNGITT konstant som
 * IKKE kan settes med en miljøvariabel; tester kan sende en kortere frist i `EmergencyBrakeDeps.auditDeadlineMs`.
 */
export const BRAKE_AUDIT_DEADLINE_MS = 2000;

const auditDeadlineMs = (ms: number | undefined): number => (typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : BRAKE_AUDIT_DEADLINE_MS);

/** En kaller som venter på bryterens tilstand. */
type Waiter = (state: BrakeState) => void;
/** Mens en lesing pågår for en leser: hvem den svarer, og hvem som må vente på neste. */
interface Flight {
  /** De som spurte FØR (eller idet) den pågående lesingen startet: dens svar er deres. */
  running: Set<Waiter>;
  /** De som spurte ETTER at den startet: de får svaret fra NESTE lesing, aldri fra en som kan ha sett bryteren før spørsmålet ble stilt. */
  later: Set<Waiter>;
}
const flights = new WeakMap<BrakeReader, Flight>();

/**
 * Starter ÉN lesing for `flight.running`, med levetid `BRAKE_READ_ABORT_MS`. Når den er ferdig (svar, feil eller utløpt), startes neste KUN hvis noen fortsatt venter på den; ellers glemmes alt om lesingen. En utløpt lesing avbrytes
 * (tilkoblingen ødelegges) FØR neste startes, og et sent svar fra den gjelder aldri noen.
 */
function issueRead(reader: BrakeReader, flight: Flight): void {
  const abort = new AbortController();
  let open = true;
  const settle = (state: BrakeState): void => {
    if (!open) return;
    open = false;
    clearTimeout(expiry);
    const served = flight.running;
    if (flight.later.size === 0) flights.delete(reader);
    else {
      flight.running = flight.later;
      flight.later = new Set();
      issueRead(reader, flight);
    }
    for (const waiter of served) waiter(state);
  };
  const expiry = setTimeout(() => {
    abort.abort();
    settle("unreadable");
  }, BRAKE_READ_ABORT_MS);
  expiry.unref();
  // En synkron kast fra leseren blir en avvist lesing (fail closed), ikke en feil ut til kalleren.
  void new Promise<unknown>((resolve) => resolve(reader.isActiveDurable({ signal: abort.signal, serverTimeoutMs: BRAKE_READ_SERVER_TIMEOUT_MS }))).then(
    (active) => settle(active === true ? "active" : active === false ? "off" : "unreadable"),
    () => settle("unreadable")
  );
}

/**
 * Leser den durable bryteren. Fail closed: en lesefeil, et ikke-boolsk svar, en manglende leser eller INTET SVAR innen kallerens frist er `unreadable` (aldri `off`). Et svar som kommer etter fristen ignoreres (avgjørelsen er tatt),
 * tidtakeren ryddes alltid (`clearTimeout`) og holder ikke prosessen i live (`unref`).
 *
 * SINGLE-FLIGHT (SECFIX4b): per leser er det høyst ÉN lesing ute om gangen, slik at en hengende lesing (lås, treg eller død database) aldri fyller poolen med ventende spørringer (tilkoblinger som henger under oppkobling er unntaket, se under). Spørsmål stilt mens den pågår får IKKE dens svar; de venter
 * sammen på én ny lesing som startes når den er ferdig. Et `off` kommer derfor alltid fra en lesing som startet etter at kalleren spurte (som før), og ingen svar huskes. Fristen er kallerens egen: hver venter sin tid og får `unreadable`.
 * Ingen lesing lever lenger enn `BRAKE_READ_ABORT_MS`: en som ikke er besvart da, avbrytes og neste spørsmål leser på nytt (en lesing som aldri kommer tilbake, holder dermed aldri bryteren ulesbar til omstart). Står spørringen på en OPPKOBLET
 * tilkobling, ødelegges den, så en hengende spørring holder høyst én tilkobling. En tilkobling som henger under selve oppkoblingen (`pool.connect()`) avbrytes IKKE av fristen: den begrenses av poolens tilkoblingsfrist og maks antall
 * tilkoblinger. Serveren gir selv opp en ventende spørring etter `BRAKE_READ_SERVER_TIMEOUT_MS`.
 */
export function readBrakeState(reader: BrakeReader | undefined, timeoutMs?: number): Promise<BrakeState> {
  if (reader === undefined) return Promise.resolve("unreadable");
  return new Promise<BrakeState>((resolve) => {
    const pending = flights.get(reader);
    const flight: Flight = pending ?? { running: new Set(), later: new Set() };
    const timer = setTimeout(() => {
      // Fristen er gått: glem denne kalleren (ingen opphopning av ventere bak en hengende lesing). Tidtakeren utløses først etter at `answer` er satt under.
      flight.running.delete(answer);
      flight.later.delete(answer);
      resolve("unreadable");
    }, readDeadlineMs(timeoutMs));
    timer.unref();
    const answer: Waiter = (state) => {
      clearTimeout(timer);
      resolve(state);
    };
    if (pending === undefined) {
      flight.running.add(answer);
      flights.set(reader, flight);
      issueRead(reader, flight);
    } else {
      flight.later.add(answer);
    }
  });
}

interface RequestRoute {
  method: string;
  path: string;
}
const requestRoutes = new WeakMap<ServerResponse, RequestRoute>();
const requestStates = new WeakMap<ServerResponse, Promise<BrakeState>>();
const requestMarkers = new WeakMap<ServerResponse, "active" | "unreadable">();

/** Kalles ÉN gang per forespørsel (i createServer-løkken) med den NORMALISERTE stien rutingen bruker, slik at registeroppslaget og rutingen aldri kan se ulike stier. */
export function registerBrakeRoute(res: ServerResponse, method: string | undefined, path: string): void {
  requestRoutes.set(res, { method: method ?? "", path });
}

function requestIdOf(res: ServerResponse): string {
  const header = res.getHeader("x-request-id");
  return typeof header === "string" && header.length > 0 ? header : "unknown";
}

/** Svaret deles av alle kall for SAMME forespørsel (én lesing, én avgjørelse) og gjenbrukes aldri mellom forespørsler. Samtidige forespørsler kan dele én databaselesing (se `readBrakeState`), men aldri en lesing som startet før de spurte. */
function stateOf(brake: EmergencyBrakeDeps | undefined, res: ServerResponse): Promise<BrakeState> {
  let state = requestStates.get(res);
  if (state === undefined) {
    state = readBrakeState(brake?.killSwitch, brake?.readTimeoutMs);
    requestStates.set(res, state);
  }
  return state;
}

/**
 * Beste innsats: en revisjonsfeil skal aldri endre avslaget, og avslaget venter HØYST `auditDeadlineMs` (standard `BRAKE_AUDIT_DEADLINE_MS`) på revisjonsraden (SECFIX4b, F-LOW-1): en pool der alle tilkoblinger er opptatt (eller en
 * database som ikke svarer) kan ellers holde avslaget helt til poolens tilkoblingsfrist. Utløper fristen, sendes avslaget uten raden og én logglinje (`effect_route_audit_deadline_missed`) forteller det; skrivingen går videre i
 * bakgrunnen og kan fullføre (raden kommer sent) eller feile (den vanlige feillinjen). `write` avviser ALDRI (feilen logges og svelges inni), så en sen fullføring gir ingen ubehandlet avvisning. Tidtakeren ryddes alltid og holder ikke prosessen i live.
 */
async function auditRefusal(brake: EmergencyBrakeDeps | undefined, identity: IdentityContext | undefined, reason: BrakeRefusalReason, action: string): Promise<void> {
  const pool = brake?.pool;
  if (pool === undefined || identity === undefined) return;
  const write = (async (): Promise<"settled"> => {
    try {
      await withTenantTransaction(pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, { type: "tool.denied", decision: "DENY", reason, tool_id: "api_route", action })
      );
    } catch (err) {
      console.error(JSON.stringify({ msg: "effect_route_audit_write_failed", reason, error: err instanceof Error ? redactForLog(err, 80) : "unknown" }));
    }
    return "settled";
  })();
  const limitMs = auditDeadlineMs(brake?.auditDeadlineMs);
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<"deadline">((resolve) => {
      timer = setTimeout(() => resolve("deadline"), limitMs);
      timer.unref();
    });
    if ((await Promise.race([write, deadline])) === "deadline") {
      console.error(JSON.stringify({ msg: "effect_route_audit_deadline_missed", reason, deadline_ms: limitMs }));
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Eier-porten (i drift `ApiDeps.ownerGate`, samme predikat som `owner_required`-portene i `server.ts`): `true` kun for den suverene eieren. */
export type BrakeOwnerGate = (identity: IdentityContext) => boolean;

/** Fail closed: ingen identitet, ingen port, en port som kaster eller et svar som ikke er nøyaktig `true` er «ikke eier». */
function isOwner(identity: IdentityContext | undefined, ownerGate: BrakeOwnerGate | undefined): boolean {
  if (identity === undefined || ownerGate === undefined) return false;
  try {
    return ownerGate(identity) === true;
  } catch {
    return false;
  }
}

/**
 * Hooken som kalles etter vellykket autentisering (og i den grant-løse dev-ruten): `undefined` = fortsett, ellers avslaget som skal sendes (503). `config`-ruter merkes (se `withBrakeMarker`) i stedet for å nektes, men KUN når den autentiserte
 * identiteten er eieren (`ownerGate`): bremsetilstanden skal ikke følge med svar til andre autentiserte (ingen identitet eller ingen port gir ingen markør, og ruten virker likevel). Avslaget på effekt-ruter er det samme for alle.
 * En respons som aldri ble registrert (feilkobling) behandles som en uregistrert POST, dvs. strengeste.
 */
export async function routeBrake(brake: EmergencyBrakeDeps | undefined, res: ServerResponse, identity?: IdentityContext, ownerGate?: BrakeOwnerGate): Promise<BrakeRefusal | undefined> {
  const route = requestRoutes.get(res) ?? { method: "POST", path: "(uregistrert)" };
  const key = `${route.method} ${route.path}`;
  const cls = brakeRegister().routes.get(key);
  if (!classNeedsBrake(cls, route.method)) return undefined;
  if (cls === "config" && brake === undefined) return undefined; // ingen kobling = ingen markør; kun effekt-ruter feiler lukket uten kobling
  const decision = decideBrake(cls, route.method, await stateOf(brake, res));
  if (decision.kind === "proceed") return undefined;
  if (decision.kind === "mark") {
    if (isOwner(identity, ownerGate)) requestMarkers.set(res, decision.state);
    return undefined;
  }
  return refusal(brake, res, identity, key, decision.reason);
}

/** Selve avslaget (felles for rutenivå og håndterer-nivå): logglinje, revisjonsrad (beste innsats) og en klientsikker kropp med KUN error/reason/request_id. */
async function refusal(brake: EmergencyBrakeDeps | undefined, res: ServerResponse, identity: IdentityContext | undefined, key: string, reason: BrakeRefusalReason): Promise<BrakeRefusal> {
  const requestId = requestIdOf(res);
  console.log(JSON.stringify({ msg: "effect_route_refused_kill_switch", route: key.slice(0, 200), reason, request_id: requestId }));
  await auditRefusal(brake, identity, reason, key.slice(0, 200));
  return { status: 503, body: { error: "effect_blocked", reason, request_id: requestId } };
}

/**
 * HÅNDTERER-bremse for en MULTIPLEKSET rute (én sti, flere handlinger): ruten står i klassen `config` (forhåndsvisning, tilbakekall og liste virker under bremsen), men en handling som UTVIDER tilgang eller oppretter noe nytt
 * (`link` på `/owner/identity-links`, `provision` på `/owner/business-tenants`) skal avvises som en `effect`-rute. Håndtereren kaller denne ETTER autentisering, eier og steg-opp og FØR bekreftelsen og FØR noe skrives, slik at en
 * sesjon uten steg-opp får samme 403 med bremsen PÅ og AV. Gjenbruker lesingen `routeBrake` allerede har gjort for forespørselen (én lesing per forespørsel), og det samme avslaget, den samme logglinjen og den samme revisjonsraden;
 * handlingen står i nøkkelen (`POST /sti#handling`). Uten kobling eller ved lesefeil nektes den (fail closed, som en effekt-rute). Markøren fjernes fra et avslått svar: avslaget har nøyaktig error/reason/request_id.
 */
export async function brakeExpandingAction(brake: EmergencyBrakeDeps | undefined, res: ServerResponse, identity: IdentityContext, action: string): Promise<BrakeRefusal | undefined> {
  const route = requestRoutes.get(res) ?? { method: "POST", path: "(uregistrert)" };
  if (!classNeedsBrake("effect", route.method)) return undefined;
  const decision = decideBrake("effect", route.method, await stateOf(brake, res));
  if (decision.kind !== "refuse") return undefined;
  requestMarkers.delete(res);
  return refusal(brake, res, identity, `${route.method} ${route.path}#${action}`, decision.reason);
}

/** Et RENT objekt: en literal eller et objekt uten prototype, uten egen serialisering (`toJSON`). Kun slike kan kopieres med spredning uten å miste noe. */
function isPlainBody(body: object): boolean {
  const proto: unknown = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) return false;
  return typeof (body as { toJSON?: unknown }).toJSON !== "function";
}

/**
 * Legger `kill_switch: "active" | "unreadable"` på et OBJEKTSVAR fra en config-rute mens bremsen er på (eller ikke kan leses), og kun når `routeBrake` har funnet at den autentiserte identiteten er eieren. Alt annet (arrays, tall, avslag,
 * stopp-/lese-ruter, bremsen AV, en ikke-eier) returneres som SAMME verdi, og et svar som allerede har en `kill_switch`-nøkkel overstyres aldri.
 * KUN rene objekter merkes: markøren legges på en KOPI (`{ ...body }`), og en kopi mister prototypen og `toJSON` til en klasseinstans, en `Date`, et `Map` eller et objekt med egen serialisering, så svaret ville blitt serialisert annerledes.
 * Slike verdier returneres derfor uendret (uten markør): markøren er kun et hint til flaten, og et svar skal aldri endre form av at bremsen er på.
 */
export function withBrakeMarker<T>(res: ServerResponse, body: T): T {
  const state = requestMarkers.get(res);
  if (state === undefined || typeof body !== "object" || body === null || Array.isArray(body) || !isPlainBody(body)) return body;
  if (Object.prototype.hasOwnProperty.call(body, "kill_switch")) return body;
  return { ...body, kill_switch: state };
}

const lastSkipLog = new Map<string, number>();

/** Hvorfor en planlagt kjøring ble hoppet over: bremsen var PÅ, eller den kunne ikke leses (fail closed). Samme to årsaker som avslaget på en rute og `reason` i hopp-loggen. */
export type BrakeSkipReason = BrakeRefusalReason;

/** Felles kjerne for `underBrake` og `underBrakeDaily`: `undefined` = jobben KJØRTE, ellers årsaken til hoppet. Loggen og demperen er de samme for begge. */
async function runUnderBrake(brake: BrakeReader | undefined, job: string, run: () => Promise<unknown>, options: { logEveryMs?: number; readTimeoutMs?: number }): Promise<BrakeSkipReason | undefined> {
  const state = await readBrakeState(brake, options.readTimeoutMs);
  if (state === "off") {
    lastSkipLog.delete(job); // en jobb som kjører avslutter pausen: en NY pause innenfor demperens vindu skal logges på nytt, ikke ties
    await run();
    return undefined;
  }
  const reason: BrakeSkipReason = state === "active" ? "kill_switch_active" : "kill_switch_unreadable";
  const now = Date.now();
  const every = options.logEveryMs ?? 0;
  const last = lastSkipLog.get(job);
  if (every > 0 && last !== undefined && now - last < every) return reason;
  lastSkipLog.set(job, now);
  console.log(JSON.stringify({ msg: "sweep_skipped_kill_switch", job, reason }));
  return reason;
}

/**
 * Planlagt KJØRING (daglig sveip, intervall, engangskick) med effekt utenfor databasen: kjører `run` KUN når bremsen er av. På/ulesbar: `run` kalles ikke, kallet fullfører normalt (en bevisst pause er ikke en feil og gir ikke
 * nytt forsøk, jf. `sweep_skipped_owner_pause`), og én logglinje navngir jobben og årsaken. `logEveryMs` demper loggen for hyppige intervaller (første hopp logges alltid; en kjøring som faktisk kjører nullstiller demperen, så en ny pause logges på nytt). Feil fra `run` forplanter seg uendret.
 * Svaret sier om jobben KJØRTE (`true`) eller ble hoppet over (`false`). De daglige sveipene bruker `underBrakeDaily` i stedet, som også sier HVORFOR (en hoppet dag skal ikke se ut som en vanlig fullføring). Intervall- og kick-jobbene ignorerer svaret.
 */
export async function underBrake(brake: BrakeReader | undefined, job: string, run: () => Promise<unknown>, options: { logEveryMs?: number; readTimeoutMs?: number } = {}): Promise<boolean> {
  return (await runUnderBrake(brake, job, run, options)) === undefined;
}

/**
 * Utfallene en daglig sveip som nødbremsen hoppet over gir til `DailyScheduler.start`. Scheduleren bokfører dagen som HOPPET OVER (fast markør i `scheduler_state`), ikke som en vanlig fullføring og ikke som en feil; en jobb som
 * kjørte gir `undefined` som før. `SKIPPED_BY_BRAKE`: bremsen var PÅ (`SKIPPED_KILL_SWITCH_MARKER`). `SKIPPED_BY_UNREADABLE_BRAKE` (WP-SECFIX4b, F-LOW-2): bremsen kunne ikke leses (`SKIPPED_KILL_SWITCH_UNREADABLE_MARKER`).
 * Begge betyr det samme for driften: hoppet over og IKKE innhentet (neste dags sveip kjører som vanlig, og en hoppet dag blir stående som hoppet); forskjellen er kun hva eieren får se.
 */
export const SKIPPED_BY_BRAKE = Object.freeze({ skipped: "kill_switch" as const });
export const SKIPPED_BY_UNREADABLE_BRAKE = Object.freeze({ skipped: "kill_switch_unreadable" as const });

/**
 * Den daglige sveipens utgave av `underBrake`: `DailyScheduler.start(() => underBrakeDaily(killSwitch, "<jobb>", () => ...))`. Samme lesing, samme fail closed, samme logg og samme demper som `underBrake` (felles kjerne), men svaret er
 * utfallet scheduleren forstår: `undefined` når jobben KJØRTE, `SKIPPED_BY_BRAKE` når bremsen var PÅ, `SKIPPED_BY_UNREADABLE_BRAKE` når den ikke kunne leses. Feil fra `run` forplanter seg uendret (da bokfører scheduleren et feilet forsøk som før).
 */
export async function underBrakeDaily(brake: BrakeReader | undefined, job: string, run: () => Promise<unknown>, options: { logEveryMs?: number; readTimeoutMs?: number } = {}): Promise<typeof SKIPPED_BY_BRAKE | typeof SKIPPED_BY_UNREADABLE_BRAKE | undefined> {
  const skipped = await runUnderBrake(brake, job, run, options);
  if (skipped === undefined) return undefined;
  return skipped === "kill_switch_active" ? SKIPPED_BY_BRAKE : SKIPPED_BY_UNREADABLE_BRAKE;
}

/** Dreneringen av oppgavekøen (`setInterval` hvert 2. sekund i `main.ts` kun med `JARVIS_API_DRAINS_EXECUTIVE=true`, og alltid i `worker-main.ts`): jobbnavnet i hopp-loggen og demperen for den (høyst én linje per 15 minutter i stedet for én hvert 2. sekund). Registeret har én oppføring per prosess (`executive-drain` i api, `worker-executive-drain` i worker); loggen bruker samme navn. */
export const EXECUTIVE_DRAIN_JOB = "executive-drain";
export const EXECUTIVE_DRAIN_LOG_EVERY_MS = 900_000;

/**
 * Tikket (`setInterval`-funksjonen) for dreneringen av den utførende oppgavekøen, i api-prosessen (kun med `JARVIS_API_DRAINS_EXECUTIVE=true`) og i worker-containeren (standard-dreneren, `worker-main.ts`): `underBrake` rundt `drain` med den demte
 * hopp-loggen. En feil fra `drain` (eller fra selve bremsen) gis til `onError` i stedet for å bli en uhåndtert avvisning som kan velte prosessen. Trukket ut av `main.ts`/`worker-main.ts` slik at demperen og feilhåndteringen kan testes direkte med falsk klokke.
 *
 * WP-SECFIX4b: `drain` får `mayContinue`, en NY lesing av bremsen (samme jobb og samme demper) som en drenering som tar flere oppgaver i ÉN runde spør før hvert nytt claim (`InProcessWorker.drain(limit, mayContinue)`): en bryter som slås på midt i
 * runden stanser dermed de neste claimene i stedet for først ved neste tikk. Lesingen ved starten av tikket er uendret. Både api-prosessen og worker-containeren gir porten videre til `worker.drain`.
 */
export function executiveDrainTick(brake: BrakeReader | undefined, drain: (mayContinue: () => Promise<boolean>) => Promise<unknown>, onError: (err: unknown) => void): () => void {
  const mayContinue = (): Promise<boolean> => underBrake(brake, EXECUTIVE_DRAIN_JOB, async () => undefined, { logEveryMs: EXECUTIVE_DRAIN_LOG_EVERY_MS });
  return () => {
    void underBrake(brake, EXECUTIVE_DRAIN_JOB, () => drain(mayContinue), { logEveryMs: EXECUTIVE_DRAIN_LOG_EVERY_MS }).catch(onError);
  };
}

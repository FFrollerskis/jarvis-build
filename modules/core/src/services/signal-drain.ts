/**
 * WP-H3 fiksrunde 1 (review A-M1, D1): ÉN delt, prosess-global nedstengingskoordinator for SIGTERM/SIGINT (docker stop).
 *
 * PROBLEMET (før fiksen): `installPolicyAuditDrain` (policy-journalen) og `installWorkerRegistryDrain` (worker-registeret) hadde hver sin lytter, og HVER lytter sendte signalet på nytt (`process.kill(process.pid, signal)`)
 * da DEN ENE draineren var ferdig. Den raskeste draineren drepte dermed prosessen mens den andre fortsatt skrev: journalen mistet køen hvis registeret var raskest, og registeret ble stående som `running` hvis journalen var raskest.
 *
 * LØSNINGEN: hver deltaker REGISTRERER seg her i stedet for å eie sine egne lyttere. Koordinatoren (nøkkel `Symbol.for(...)` på prosessobjektet, så den deles selv om modulen skulle lastes to ganger) eier lytterne - ÉN `once` per
 * signal uansett hvor mange deltakere det er. Ved det første signalet:
 *  1. lytterne fjernes (et ANDRE signal gir standardhandlingen, altså umiddelbar avslutning - som før),
 *  2. ALLE deltakere kjøres samtidig, hver med sin EGEN frist (`Promise.allSettled`: en som kaster, avvises eller henger stopper aldri de andre, og fristen gjør at en hengende deltaker ikke kan holde nedstengingen fanget),
 *  3. deltakernes `finish` kjøres best effort (f.eks. `sink.close()`), i registreringsrekkefølge, først når ALLE er ferdige eller har gitt opp,
 *  4. signalet sendes på nytt NØYAKTIG ÉN gang (`proc.kill(proc.pid, signal)`), slik at standard avslutning (og exit-status) er uendret. Kaster `kill`, loggføres det (deltakernes `onKillFailed`) og prosessen avsluttes direkte med standard
 *     signal-exitkode (128 + signalnummer: 143/130), slik at en mislykket `kill` aldri gjør at prosessen ignorerer SIGTERM for alltid (lytteren er allerede fjernet).
 *  5. (fiksrunde 2, delta-review A-F1) etter en VELLYKKET `kill` settes en `unref`'d reserve: er prosessen fortsatt i live `EXIT_FALLBACK_MS` (1500 ms) etterpå, avsluttes den med samme signal-exitkode (143/130). Er node PID 1 (Docker uten `init`),
 *     leverer kjernen ikke et signal uten behandler til prosessen, så signalet i punkt 4 har INGEN effekt og `docker stop` ventet ut sin frist (10 s) og tok prosessen med SIGKILL (137) mens den fortsatt betjente forespørsler med lukket journal.
 *     Avslutter signalet prosessen (normalt tilfelle), er prosessen borte lenge før reserven og den utløses aldri; den holder heller aldri prosessen i live (`unref`).
 * INGENTING her kaster ut av løftekjeden (en ubehandlet avvisning ved nedstenging). Med KUN én deltaker er oppførselen den samme som før (utskriving, `finish`, ett signal på nytt) - se differensialtesten i `wph3-signal-drain.test.ts`.
 *
 * KOORDINATOREN ER IKKE ET SIGNAL-RAMMEVERK: den kjenner bare to signaler, ingen prioriteter og ingen avhengigheter mellom deltakere. Den som trenger rekkefølge mellom to deltakere må gjøre det inne i én deltaker.
 */
export type SignalDrainProc = Pick<NodeJS.Process, "once" | "off" | "kill" | "pid"> & { exit?: (code?: number) => unknown };

export interface SignalDrainParticipant {
  /** Kort navn for diagnostikk (aldri verdier). */
  name: string;
  /** Ryddig stopp/utskriving. Kaster eller avvises den, regnes den som ferdig - koordinatoren fortsetter med de andre. */
  drain: () => Promise<unknown>;
  /** Denne deltakerens EGEN frist i ms: koordinatoren venter aldri lenger på den, uansett hva `drain` gjør (en hengende deltaker kan ikke holde nedstengingen fanget). */
  deadlineMs: number;
  /** Kjøres én gang etter at ALLE deltakere er ferdige/har gitt opp, rett før signalet sendes på nytt (best effort; kaster aldri ut). */
  finish?: () => void;
  /** Kalles hvis det eneste `kill`-kallet kastet (kun logging; kaster aldri ut). */
  onKillFailed?: (signal: NodeJS.Signals, error: unknown) => void;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
/** Hvor lenge etter et vellykket `kill` koordinatoren venter før den avslutter prosessen selv (A-F1, node som PID 1). Kort nok til å rekke `docker stop` sin standardfrist på 10 s, lang nok til at et signal som virker alltid vinner. */
const EXIT_FALLBACK_MS = 1_500;
/** Standard signal-exitkode (128 + signalnummer): SIGINT 130, SIGTERM 143. */
const exitCodeFor = (signal: NodeJS.Signals): number => (signal === "SIGINT" ? 130 : 143);
/** Nøkkelen koordinatoren ligger under på prosessobjektet. `Symbol.for` = delt selv mellom to innlastede kopier av modulen. Versjonen i navnet skiller mulige fremtidige former. */
const COORDINATOR_KEY = Symbol.for("jarvis.signal-drain.v1");

interface Coordinator {
  participants: Set<SignalDrainParticipant>;
  handlers: Map<NodeJS.Signals, () => void>;
}

/** Reserve hvis prosessobjektet ikke tåler en ekstra egenskap (frosset/forseglet): da holdes koordinatoren her i stedet. Aldri en feil ved oppstart. */
const FALLBACK = new WeakMap<object, Coordinator>();

function lookup(proc: SignalDrainProc): Coordinator | undefined {
  const own = (proc as unknown as Record<symbol, unknown>)[COORDINATOR_KEY];
  return (own as Coordinator | undefined) ?? FALLBACK.get(proc);
}

function attach(proc: SignalDrainProc, coordinator: Coordinator): void {
  try {
    Object.defineProperty(proc, COORDINATOR_KEY, { value: coordinator, configurable: true, enumerable: false, writable: true });
  } catch {
    FALLBACK.set(proc, coordinator);
  }
}

function detach(proc: SignalDrainProc, coordinator: Coordinator): void {
  // Aldri løsne en NYERE koordinator som en gammel registrering ikke eier.
  if (lookup(proc) !== coordinator) return;
  try {
    Object.defineProperty(proc, COORDINATOR_KEY, { value: undefined, configurable: true, enumerable: false, writable: true });
  } catch { /* frosset prosessobjekt: reserveoppslaget under er det som gjelder */ }
  FALLBACK.delete(proc);
}

function removeListeners(proc: SignalDrainProc, coordinator: Coordinator): void {
  for (const [signal, handler] of coordinator.handlers) {
    try {
      proc.off(signal, handler);
    } catch { /* en lytter som ikke lar seg fjerne er ikke noe vi kan gjøre noe med */ }
  }
  coordinator.handlers.clear();
}

/** Starter deltakeren umiddelbart (synkront, som før) og venter høyst `deadlineMs`. Avvisning/kast/frist gir alle et vanlig utfall: aldri et unntak ut. */
async function runParticipant(participant: SignalDrainParticipant): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // `drain()` kalles synkront (som før). Et synkront kast havner i `catch` under; en avvisning som kommer ETTER fristen er allerede behandlet av `race` (som abonnerer på begge løftene).
    await Promise.race([
      Promise.resolve(participant.drain()),
      // Bevisst IKKE `unref`: et løfte som aldri avgjøres skal ikke la prosessen gå ut med exitkode 0 (tom hendelsesløkke) - fristen sørger for at signalet alltid sendes på nytt.
      new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, participant.deadlineMs)); })
    ]);
  } catch {
    /* ferdig, om enn mislykket */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function shutDown(proc: SignalDrainProc, signal: NodeJS.Signals, participants: readonly SignalDrainParticipant[]): Promise<void> {
  try {
    await Promise.allSettled(participants.map((participant) => runParticipant(participant)));
  } catch { /* allSettled kaster ikke; beskyttelse mot at noe likevel gjør det */ }
  for (const participant of participants) {
    try {
      participant.finish?.();
    } catch { /* finish er best-effort */ }
  }
  let killed = false;
  try {
    proc.kill(proc.pid, signal); // standard avslutning (uendret exit-status) nå som alle deltakerne er forsøkt
    killed = true;
  } catch (err) {
    for (const participant of participants) {
      try {
        participant.onKillFailed?.(signal, err);
      } catch { /* logging er best-effort */ }
    }
    try {
      proc.exit?.(exitCodeFor(signal));
    } catch { /* ingenting mer å gjøre */ }
  }
  if (killed) scheduleExitFallback(proc, signal);
}

/** A-F1: reserve for en node-prosess som er PID 1 (signalet over har da ingen effekt). `unref`'d og best effort: kaster aldri, holder aldri prosessen i live, og utløses aldri hvis signalet avsluttet prosessen. */
function scheduleExitFallback(proc: SignalDrainProc, signal: NodeJS.Signals): void {
  try {
    const timer = setTimeout(() => {
      try {
        proc.exit?.(exitCodeFor(signal));
      } catch { /* ingenting mer å gjøre */ }
    }, EXIT_FALLBACK_MS);
    timer.unref?.();
  } catch { /* reserven er best effort */ }
}

function create(proc: SignalDrainProc): Coordinator {
  const coordinator: Coordinator = { participants: new Set(), handlers: new Map() };
  for (const signal of SIGNALS) {
    const handler = (): void => {
      const participants = [...coordinator.participants];
      coordinator.participants.clear();
      removeListeners(proc, coordinator);
      detach(proc, coordinator);
      void shutDown(proc, signal, participants);
    };
    coordinator.handlers.set(signal, handler);
    proc.once(signal, handler);
  }
  attach(proc, coordinator);
  return coordinator;
}

/**
 * Melder en deltaker på nedstengingen. Returnerer en funksjon som melder den av igjen (tester): når den SISTE deltakeren er meldt av, fjernes også lytterne. Funksjonen er idempotent og gjør ingenting etter at signalet har kommet.
 * Eneste installasjonskall som kan kaste er `proc.once` selv (aldri på `process`).
 */
export function registerSignalDrain(participant: SignalDrainParticipant, options: { proc?: SignalDrainProc } = {}): () => void {
  const proc = options.proc ?? process;
  const coordinator = lookup(proc) ?? create(proc);
  coordinator.participants.add(participant);
  return () => {
    coordinator.participants.delete(participant);
    if (coordinator.participants.size === 0 && coordinator.handlers.size > 0) {
      removeListeners(proc, coordinator);
      detach(proc, coordinator);
    }
  };
}

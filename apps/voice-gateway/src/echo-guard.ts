import { normalizeForEcho, normalizeTokens } from "./echo-normalize.ts";

/**
 * WP-SECFIX10 G3 (F9-1, ekko-leddet) + fiksrunde 1: Jarvis hører ikke seg selv.
 *
 * Mikrofonen står åpen mens Jarvis snakker (full duplex, barge-in). Når klienten ikke demper ekko, kommer det Jarvis
 * nettopp leste opp tilbake som STT-tekst, og uten vern blir det en vanlig brukermelding (`/chat`-tur) - også når det
 * som ble lest opp var ubetrodd tekst (e-post, nettside). Vernet er ren TEKSTLIKHET mot det som nettopp ble sagt;
 * det gjør ingen lydbehandling og stoler ikke på klientens ekkodemping.
 *
 * ADVARSEL (PARTIAL): dette er en HEURISTIKK. Tekstlikhet mot gjenkjent tale kan aldri bli en garanti: en som styrer teksten
 * som leses opp kan fortsatt lage ord som gjenkjennes annerledes enn de skrives. Den strukturelle løsningen er at taleturer får
 * egen proveniens (egen, senere pakke). Ekte talegjenkjenning på ekko er NOT VERIFIED.
 *
 * Begge sider (sagt og hørt) normaliseres likt (`echo-normalize.ts`: små bokstaver, æøå til ASCII, tall som `#`, symbolsynonymer).
 * En transkripsjon forkastes når ett av disse slår til:
 *  (a) dekningsregelen: minst `MIN_ECHO_TOKENS` ord, `TOKEN_COVER_MIN` av ordene og `BIGRAM_COVER_MIN` av ordparene finnes i det sagte;
 *  (b) kort ekko (3-6 ord) med ett feil: alt unntatt ett ord står sammenhengende og i riktig rekkefølge i det sagte;
 *  (c) løpsregelen: sammenhengende løp på minst `RUN_MIN_TOKENS` ord som finnes i det sagte dekker minst `RUN_COVER_MIN` av det hørte,
 *      eller det som står igjen etter at løpene er fjernet er kortere enn `MIN_ECHO_TOKENS`.
 * Finnes løp, men ingen av reglene slår til, er det DELVIS ekko: løpene fjernes og bare resten sendes videre som brukerens tur.
 * Kontrollord (fiksrunde 2): FØR en forkasting beregnes løp og rest. Er resten 1 til `MAX_CONTROL_REST` ord og første ord står i den
 * lukkede listen `CONTROL_WORDS` («ja», «nei», «ikke», ...), sendes resten videre som delvis ekko i stedet for at eierens eget svar
 * forkastes stille sammen med ekkoet. Tallverdier bevares ikke (alle tall er likeverdige i normaliseringen); se runbooken.
 * Ekko på 1-2 ord røres aldri (barge-in og korte kommandoer virker som før; «ja»/«godkjenn» fra en opplesning kan altså komme tilbake).
 *
 * Vinduet måles mot når lyden ble HØRT (talestart), ikke når transkripsjonen ble ferdig, og alle biter i én sammenhengende
 * opplesning holdes til `windowMs` etter SISTE bits slutt. Minnet er begrenset i antall tokens.
 */
export const DEFAULT_ECHO_WINDOW_MS = 10_000;
export const MIN_ECHO_TOKENS = 3;
export const TOKEN_COVER_MIN = 0.85;
export const BIGRAM_COVER_MIN = 0.6;
/** Minste lengde (i normaliserte tokens) på et sammenhengende løp som regnes som gjengitt tekst. */
export const RUN_MIN_TOKENS = 4;
/** Andel av det hørte som må dekkes av løp for at hele transkripsjonen forkastes. */
export const RUN_COVER_MIN = 0.6;
/** Kort ekko (tokens): 3 til dette tallet kan forkastes med ETT feil ord. */
export const SHORT_ECHO_MAX_TOKENS = 6;
/** Øvre grense for antall tokens i det sagte vi husker totalt (minnevern; eldste biter kastes først). */
export const MAX_REMEMBERED_TOKENS = 4_000;
/** Øvre grense for antall tokens i det hørte vi sammenligner (resten regnes som uten treff; begrenser kostnaden). */
export const MAX_HEARD_TOKENS = 1_000;
/**
 * Tillegg til vinduet før en ferdig opplesning kastes fra minnet, og anslaget for «tidligste trygge talestart» når talestart
 * mangler: transkripsjonen kan komme sent (utterance-kø, treg talegjenkjenning opptil flere titalls sekunder).
 */
export const STT_LAG_ALLOWANCE_MS = 120_000;
/** Øvre grense for hvor langt fram i tid en beregnet avspillingsslutt (`end(handle, audibleUntil)`) kan flytte vinduet (30 min). */
export const MAX_AUDIBLE_AHEAD_MS = 30 * 60_000;
/**
 * Eierens egne kontrollord. LUKKET liste: ikke utvid uten begrunnelse (hvert ord her kan overleve som tur når resten av en tur var
 * ekko). Brukes bare på FØRSTE ord i resten, og bare når resten er 1 til `MAX_CONTROL_REST` ord.
 */
export const CONTROL_WORDS: ReadonlySet<string> = new Set(["ja", "nei", "ikke", "stopp", "vent", "avbryt", "ok", "greit"]);
/** Lengste rest (i normaliserte ord) som kan overleve på grunn av et kontrollord. */
export const MAX_CONTROL_REST = 3;

/** Små bokstaver, folding og tall som `#` (se `echo-normalize.ts`). Beholdt som navn for kompatibilitet. */
export function tokenizeForEcho(text: string): string[] {
  return normalizeTokens(text);
}

function bigramsOf(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    out.push(`${tokens[i] as string} ${tokens[i + 1] as string}`);
  }
  return out;
}

export interface EchoCover {
  tokenCover: number;
  bigramCover: number;
}

/** Hvor stor del av det hørte som finnes i det sagte (ord og ordpar). Rent og uten sideeffekter. */
export function echoCover(heard: readonly string[], spokenChunks: ReadonlyArray<readonly string[]>): EchoCover {
  const spokenTokens = new Set<string>();
  const spokenBigrams = new Set<string>();
  for (const chunk of spokenChunks) {
    for (const token of chunk) spokenTokens.add(token);
    for (const bigram of bigramsOf(chunk)) spokenBigrams.add(bigram);
  }
  const tokenHits = heard.filter((token) => spokenTokens.has(token)).length;
  const heardBigrams = bigramsOf(heard);
  const bigramHits = heardBigrams.filter((bigram) => spokenBigrams.has(bigram)).length;
  return {
    tokenCover: heard.length === 0 ? 0 : tokenHits / heard.length,
    bigramCover: heardBigrams.length === 0 ? 0 : bigramHits / heardBigrams.length
  };
}

/** Intern id for «ingen treff mulig» og for skille mellom opplesninger. Hørte ukjente tokens får -2, skiller -1: aldri like. */
const UNKNOWN_ID = -2;
const SEPARATOR_ID = -1;

export interface RunAnalysis {
  /** Per hørt token: er det med i et løp på minst `minRun` tokens som også finnes sammenhengende i det sagte? */
  readonly covered: readonly boolean[];
  readonly runs: number;
  readonly coveredTokens: number;
}

/**
 * Finner løp (sammenhengende deler av `heard` på minst `minRun` tokens som også står sammenhengende i `spoken`).
 * Lengste felles delstreng-DP med to rader: O(|heard| x |spoken|) tid, O(|spoken|) minne; begge er begrenset av kallerne.
 */
export function findRuns(heard: readonly number[], spoken: readonly number[], minRun: number = RUN_MIN_TOKENS): RunAnalysis {
  const covered: boolean[] = new Array<boolean>(heard.length).fill(false);
  if (heard.length === 0 || spoken.length === 0) {
    return { covered, runs: 0, coveredTokens: 0 };
  }
  let prev = new Int32Array(spoken.length + 1);
  let cur = new Int32Array(spoken.length + 1);
  for (let i = 0; i < heard.length; i += 1) {
    const h = heard[i] as number;
    let best = 0;
    for (let j = 1; j <= spoken.length; j += 1) {
      if (h !== UNKNOWN_ID && h === spoken[j - 1]) {
        const len = (prev[j - 1] as number) + 1;
        cur[j] = len;
        if (len > best) best = len;
      } else {
        cur[j] = 0;
      }
    }
    if (best >= minRun) {
      for (let k = i - best + 1; k <= i; k += 1) covered[k] = true;
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  let runs = 0;
  let coveredTokens = 0;
  for (let i = 0; i < covered.length; i += 1) {
    if (covered[i] === true) {
      coveredTokens += 1;
      if (i === 0 || covered[i - 1] !== true) runs += 1;
    }
  }
  return { covered, runs, coveredTokens };
}

/** Minste redigeringsavstand (bytte/innsetting/sletting av ETT token teller 1) fra `heard` til en sammenhengende del av `spoken`. */
export function minSubstringEditDistance(heard: readonly number[], spoken: readonly number[]): number {
  const n = heard.length;
  let column: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  let best = n;
  for (let j = 1; j <= spoken.length; j += 1) {
    const next: number[] = new Array<number>(n + 1).fill(0);
    next[0] = 0;
    for (let i = 1; i <= n; i += 1) {
      const h = heard[i - 1] as number;
      const sub = (column[i - 1] as number) + (h !== UNKNOWN_ID && h === spoken[j - 1] ? 0 : 1);
      next[i] = Math.min(sub, (column[i] as number) + 1, (next[i - 1] as number) + 1);
    }
    column = next;
    if ((column[n] as number) < best) best = column[n] as number;
  }
  return best;
}

interface ReadingGroup {
  /** Antall biter i gruppen som spilles nå. */
  active: number;
  /** Når siste bit i gruppen sluttet (`undefined` før noen har sluttet). */
  lastEndAt: number | undefined;
}

interface SpokenChunk {
  readonly tokens: readonly string[];
  readonly group: ReadingGroup;
  ended: boolean;
}

export type SpokenHandle = object;

export type EchoVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "echo"; readonly reason: "cover" | "short" | "runs_cover" | "runs_rest" }
  | {
      readonly kind: "partial";
      /** Det som står igjen av transkripsjonen etter at løpene er fjernet: brukerens tur. */
      readonly rest: string;
      readonly runs: number;
      readonly coveredTokens: number;
      readonly heardTokens: number;
    };

export interface EchoGuardStats {
  droppedTurns: number;
  partialEchoTurns: number;
  evictedChunks: number;
}

export interface EchoGuardHooks {
  /** Kalles med TALL når minnegrensen kaster biter (aldri tekst). */
  onEvict?: (info: { chunks: number; tokens: number }) => void;
}

export class SpokenEchoGuard {
  private chunks: SpokenChunk[] = [];
  private groups: ReadingGroup[] = [];
  readonly stats: EchoGuardStats = { droppedTurns: 0, partialEchoTurns: 0, evictedChunks: 0 };

  /** `windowMs <= 0` (eller ugyldig) slår vernet av (ingen forkasting). */
  constructor(
    private readonly windowMs: number = DEFAULT_ECHO_WINDOW_MS,
    private readonly now: () => number = Date.now,
    private readonly hooks: EchoGuardHooks = {}
  ) {}

  /** En opplesningsbit begynner å spilles. `text` er TEKSTEN SOM FAKTISK SYNTETISERES (etter sanering). */
  begin(text: string): SpokenHandle {
    const at = this.now();
    const tokens = normalizeTokens(text).slice(0, MAX_REMEMBERED_TOKENS);
    const last = this.groups[this.groups.length - 1];
    const joins =
      last !== undefined && (last.active > 0 || (last.lastEndAt !== undefined && at - last.lastEndAt <= this.windowMs));
    const group: ReadingGroup = joins ? (last as ReadingGroup) : { active: 0, lastEndAt: undefined };
    if (!joins) {
      this.groups.push(group);
    }
    const chunk: SpokenChunk = { tokens, group, ended: false };
    group.active += 1;
    if (tokens.length > 0) {
      this.chunks.push(chunk);
    }
    this.prune(at);
    return chunk;
  }

  /**
   * Biten er ferdig, avbrutt eller feilet: vinduet begynner å løpe fra nå (for hele opplesningen), eller fra `audibleUntil` når
   * den er senere (G3: lyden som er sendt til klienten kan spilles lenge etter at syntesen er ferdig). `audibleUntil` kan aldri
   * forkorte vinduet (bakover i tid, `undefined`, `NaN` og ±Infinity gir «nå») og klemmes til `MAX_AUDIBLE_AHEAD_MS` fra nå. Idempotent.
   */
  end(handle: SpokenHandle, audibleUntil?: number): void {
    const chunk = handle as SpokenChunk;
    if (chunk.ended) {
      return;
    }
    chunk.ended = true;
    chunk.group.active = Math.max(0, chunk.group.active - 1);
    const now = this.now();
    const until = typeof audibleUntil === "number" && Number.isFinite(audibleUntil) ? Math.min(audibleUntil, now + MAX_AUDIBLE_AHEAD_MS) : now;
    chunk.group.lastEndAt = Math.max(now, until);
  }

  /** Forkast-beslutning (ren boolsk): `true` når hele transkripsjonen skal forkastes som ekko. Delvis ekko er IKKE «ekko» her. */
  isEcho(transcript: string, speechStartMs?: number): boolean {
    return this.assess(transcript, speechStartMs).kind === "echo";
  }

  /**
   * Vurderer en STT-transkripsjon. `speechStartMs` er når talen STARTET (fra øktens måling); mangler den, brukes det tidligste
   * trygge anslaget (fail-closed). Teller i `stats`.
   */
  assess(transcript: string, speechStartMs?: number): EchoVerdict {
    if (!(this.windowMs > 0)) {
      return { kind: "none" };
    }
    const at = this.now();
    this.prune(at);
    const heardNorm = normalizeForEcho(transcript);
    const n = heardNorm.length;
    if (n < MIN_ECHO_TOKENS) {
      return { kind: "none" };
    }
    const start =
      typeof speechStartMs === "number" && Number.isFinite(speechStartMs) ? Math.min(speechStartMs, at) : at - STT_LAG_ALLOWANCE_MS;
    const relevant = this.chunks.filter((chunk) => chunk.group.active > 0 || (chunk.group.lastEndAt as number) + this.windowMs >= start);
    if (relevant.length === 0) {
      return { kind: "none" };
    }
    const heard = heardNorm.map((t) => t.token);

    // Felles heltalls-ID-er for sagt (med skille mellom opplesninger) og hørt.
    const ids = new Map<string, number>();
    const spokenIds: number[] = [];
    let previousGroup: ReadingGroup | undefined;
    for (const chunk of relevant) {
      if (previousGroup !== undefined && chunk.group !== previousGroup) {
        spokenIds.push(SEPARATOR_ID);
      }
      previousGroup = chunk.group;
      for (const token of chunk.tokens) {
        let id = ids.get(token);
        if (id === undefined) {
          id = ids.size;
          ids.set(token, id);
        }
        spokenIds.push(id);
      }
    }
    const heardIds = heard.slice(0, MAX_HEARD_TOKENS).map((token) => ids.get(token) ?? UNKNOWN_ID);

    // Løpene beregnes høyst én gang (kun når en regel slår til eller løpsregelen nås).
    let analysis: RunAnalysis | undefined;
    const runsOfHeard = (): RunAnalysis => (analysis ??= findRuns(heardIds, spokenIds, RUN_MIN_TOKENS));

    // Før hver forkasting: står det igjen 1 til MAX_CONTROL_REST ord som begynner med et kontrollord, er det eierens eget svar
    // («ja», «nei», «ikke» ...) i tillegg til ekkoet. Da sendes resten videre som delvis ekko i stedet for at alt forkastes stille.
    const drop = (reason: "cover" | "short" | "runs_cover" | "runs_rest"): EchoVerdict => {
      const found = runsOfHeard();
      if (found.runs > 0) {
        const rest = removeCoveredSpans(transcript, heardNorm, found.covered);
        const restTokens = normalizeTokens(rest);
        if (restTokens.length >= 1 && restTokens.length <= MAX_CONTROL_REST && CONTROL_WORDS.has(restTokens[0] as string)) {
          this.stats.partialEchoTurns += 1;
          return { kind: "partial", rest, runs: found.runs, coveredTokens: found.coveredTokens, heardTokens: n };
        }
      }
      return this.dropped(reason);
    };

    // (a) dekningsregelen
    const cover = echoCover(heard, relevant.map((chunk) => chunk.tokens));
    if (cover.tokenCover >= TOKEN_COVER_MIN && cover.bigramCover >= BIGRAM_COVER_MIN) {
      return drop("cover");
    }

    // (b) kort ekko med ett feil ord (sammenhengende, riktig rekkefølge)
    if (n <= SHORT_ECHO_MAX_TOKENS) {
      const distance = minSubstringEditDistance(heardIds, spokenIds);
      if (distance === 0 || (distance === 1 && n - 1 >= MIN_ECHO_TOKENS)) {
        return drop("short");
      }
    }

    // (c) løpsregelen
    if (n < RUN_MIN_TOKENS) {
      return { kind: "none" };
    }
    const runs = runsOfHeard();
    if (runs.runs === 0) {
      return { kind: "none" };
    }
    if (runs.coveredTokens / n >= RUN_COVER_MIN) {
      return drop("runs_cover");
    }
    if (n - runs.coveredTokens < MIN_ECHO_TOKENS) {
      return drop("runs_rest");
    }
    const rest = removeCoveredSpans(transcript, heardNorm, runs.covered);
    if (rest.length === 0) {
      return this.dropped("runs_rest");
    }
    this.stats.partialEchoTurns += 1;
    return { kind: "partial", rest, runs: runs.runs, coveredTokens: runs.coveredTokens, heardTokens: n };
  }

  private dropped(reason: "cover" | "short" | "runs_cover" | "runs_rest"): EchoVerdict {
    this.stats.droppedTurns += 1;
    return { kind: "echo", reason };
  }

  private prune(at: number): void {
    // Ferdige opplesninger kastes først når selv en svært sen transkripsjon ikke lenger kan høre til dem.
    const horizon = this.windowMs + STT_LAG_ALLOWANCE_MS;
    const keep = this.chunks.filter((chunk) => chunk.group.active > 0 || (chunk.group.lastEndAt as number) + horizon >= at);
    if (keep.length !== this.chunks.length) {
      this.chunks = keep;
    }
    this.groups = this.groups.filter(
      (group) => group.active > 0 || group.lastEndAt === undefined || group.lastEndAt + horizon >= at
    );
    // Minnegrense i tokens: kast eldste biter, men aldri den nyeste.
    let total = this.chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0);
    let evictedChunks = 0;
    let evictedTokens = 0;
    while (total > MAX_REMEMBERED_TOKENS && this.chunks.length > 1) {
      const oldest = this.chunks.shift() as SpokenChunk;
      total -= oldest.tokens.length;
      evictedChunks += 1;
      evictedTokens += oldest.tokens.length;
    }
    if (evictedChunks > 0) {
      this.stats.evictedChunks += evictedChunks;
      this.hooks.onEvict?.({ chunks: evictedChunks, tokens: evictedTokens });
    }
  }
}

/** Fjerner tegnområdene til dekkede tokens fra originalteksten og rydder opp i mellomrom/skilletegn i endene. */
function removeCoveredSpans(
  text: string,
  tokens: ReadonlyArray<{ start: number; end: number }>,
  covered: readonly boolean[]
): string {
  let out = "";
  let cursor = 0;
  for (let i = 0; i < covered.length; i += 1) {
    if (covered[i] === true) {
      const token = tokens[i] as { start: number; end: number };
      // Mellom to etterfølgende dekkede tokens ligger bare skilletegn som hører til løpet (f.eks. bindestreken i «e-posten»).
      if (i === 0 || covered[i - 1] !== true) {
        out += text.slice(cursor, token.start);
      }
      cursor = token.end;
    }
  }
  out += text.slice(cursor);
  return out
    .replace(/\s+/gu, " ")
    .replace(/^[\s,.;:!?-]+/u, "")
    .trim();
}

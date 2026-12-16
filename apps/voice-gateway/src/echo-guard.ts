/**
 * WP-SECFIX10 G3 (F9-1, ekko-leddet): Jarvis hører ikke seg selv.
 *
 * Mikrofonen står åpen mens Jarvis snakker (full duplex, barge-in). Når klienten ikke demper ekko, kommer det Jarvis
 * nettopp leste opp tilbake som STT-tekst, og uten vern blir det en vanlig brukermelding (`/chat`-tur) - også når det
 * som ble lest opp var ubetrodd tekst (e-post, nettside). Vernet er ren TEKSTLIKHET mot det som nettopp ble sagt;
 * det gjør ingen lydbehandling og stoler ikke på klientens ekkodemping.
 *
 * Regel: en transkripsjon forkastes når den (a) har minst `MIN_ECHO_TOKENS` ord, (b) nesten bare består av ord som
 * Jarvis sa i vinduet (`TOKEN_COVER_MIN`), OG (c) også gjengir ordrekkefølge (`BIGRAM_COVER_MIN` av ordparene finnes
 * i det som ble sagt). Vinduet er opptil `windowMs` etter at en opplesningsbit ble ferdig (eller avbrutt), og så lenge
 * en bit spilles. Korte svar (1-2 ord, f.eks. «ja», «stopp») røres aldri, så barge-in og korte kommandoer virker som før.
 * Terskelene er bevisst strenge nok til at en eier som gjentar en del av setningen med egne ord ikke blir stoppet.
 */
export const DEFAULT_ECHO_WINDOW_MS = 10_000;
export const MIN_ECHO_TOKENS = 3;
export const TOKEN_COVER_MIN = 0.85;
export const BIGRAM_COVER_MIN = 0.6;
/** Øvre grense for antall opplesningsbiter vi husker (minnevern). */
export const MAX_REMEMBERED_CHUNKS = 32;

/** Små bokstaver, Unicode-normalisert, delt på alt som ikke er bokstav/tall. Tomme biter fjernes. */
export function tokenizeForEcho(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);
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

interface SpokenChunk {
  readonly tokens: readonly string[];
  /** `undefined` mens biten spilles. */
  endedAt: number | undefined;
}

export type SpokenHandle = object;

export class SpokenEchoGuard {
  private chunks: SpokenChunk[] = [];

  /** `windowMs <= 0` slår vernet av (ingen forkasting). */
  constructor(
    private readonly windowMs: number = DEFAULT_ECHO_WINDOW_MS,
    private readonly now: () => number = Date.now
  ) {}

  /** En opplesningsbit begynner å spilles. `text` er TEKSTEN SOM FAKTISK SYNTETISERES (etter sanering). */
  begin(text: string): SpokenHandle {
    const chunk: SpokenChunk = { tokens: tokenizeForEcho(text), endedAt: undefined };
    this.chunks.push(chunk);
    this.prune();
    return chunk;
  }

  /** Biten er ferdig, avbrutt eller feilet: vinduet begynner å løpe fra nå. Idempotent. */
  end(handle: SpokenHandle): void {
    const chunk = handle as SpokenChunk;
    if (chunk.endedAt === undefined) {
      chunk.endedAt = this.now();
    }
  }

  /** Forkast-beslutning for en STT-transkripsjon. `false` for alt som ikke ligner tydelig på det som nettopp ble sagt. */
  isEcho(transcript: string): boolean {
    if (!(this.windowMs > 0)) {
      return false;
    }
    this.prune();
    const heard = tokenizeForEcho(transcript);
    if (heard.length < MIN_ECHO_TOKENS || this.chunks.length === 0) {
      return false;
    }
    const cover = echoCover(heard, this.chunks.map((chunk) => chunk.tokens));
    return cover.tokenCover >= TOKEN_COVER_MIN && cover.bigramCover >= BIGRAM_COVER_MIN;
  }

  private prune(): void {
    const at = this.now();
    this.chunks = this.chunks.filter((chunk) => chunk.endedAt === undefined || at - chunk.endedAt <= this.windowMs);
    if (this.chunks.length > MAX_REMEMBERED_CHUNKS) {
      this.chunks = this.chunks.slice(this.chunks.length - MAX_REMEMBERED_CHUNKS);
    }
  }
}

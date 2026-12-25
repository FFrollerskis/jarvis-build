/**
 * WP-SEC2 fiks-runde 2 (N1): målehjelper for SKALERING av skanneren.
 *
 * Veggklokkegrenser («under 2 s») er skjøre på en delt maskin, og de fanger heller ikke en kvadratisk regel som er rask nok på liten inndata. I stedet måles CPU-tid (`process.cpuUsage`, uavhengig av hvor mye tid
 * prosessen fikk av en travel maskin; minimum av flere kjøringer) for inndata av størrelse N og 4N, og FORHOLDET t(4N)/t(N) sammenlignes med en grense: lineær kjøretid gir ca. 4, kvadratisk ca. 16.
 * Faktoren 4 (i stedet for 2) gir god avstand mellom lineært og grensen, så forholdet ikke vipper over på en travel maskin.
 * Et tilfelle som er flagget ved første måling måles på nytt med flere kjøringer før det regnes som funn (støy fra GC/JIT/cache gir enkeltutslag, ikke et stabilt forhold over grensen).
 *
 * Hva dette beviser og IKKE beviser: forholdet er målt for de gitte inngangene og størrelsene (empiri på V8s backtracking-motor, ikke et bevis for alle innganger). Lineært forhold sier ingenting om KONSTANTEN
 * (ms per MB): den er målt og oppgitt separat i runbooken.
 */

/** Hvor mange ganger større den store inngangen er. */
export const GROWTH = 4;
/** Høyeste godtatte forhold t(4N)/t(N). Lineært ≈ 4; kvadratisk ≈ 16; n^1,5 ≈ 8. */
export const MAX_GROWTH_RATIO = 8;
/** Under dette (CPU-ms for den store inngangen) er forholdet støy: en kvadratisk regel med så liten konstant er uten praktisk betydning på inndata under 8 MiB. */
export const MIN_MEASURABLE_MS = 10;
/** Et tilfelle som bruker mer enn dette på den lille inngangen er flagget uten å måle den store (lineær tid på så liten inndata er størrelsesordener lavere; måleren ville ellers brukt 16x så lang tid på nettopp de verste tilfellene). */
export const SLOW_SMALL_MS = 400;

export function cpuMs(run: () => unknown): number {
  const before = process.cpuUsage();
  run();
  const d = process.cpuUsage(before);
  return (d.user + d.system) / 1000;
}

export function bestCpuMs(run: () => unknown, runs: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i += 1) best = Math.min(best, cpuMs(run));
  return best;
}

export interface Growth {
  small: number;
  large: number;
  ratio: number;
  /** Den lille inngangen alene brukte over `SLOW_SMALL_MS` (store ble ikke målt). */
  slow: boolean;
}

/** CPU-tid for `make(size)` og `make(GROWTH * size)` gjennom `run`, og forholdet mellom dem. */
export function growth(run: (input: string) => unknown, make: (size: number) => string, size: number, runs: number): Growth {
  const a = make(size);
  const b = make(size * GROWTH);
  const small = bestCpuMs(() => run(a), runs);
  if (small > SLOW_SMALL_MS) return { small, large: Number.NaN, ratio: Number.POSITIVE_INFINITY, slow: true };
  const large = bestCpuMs(() => run(b), runs);
  return { small, large, ratio: large / Math.max(small, 0.05), slow: false };
}

export const isSuperLinear = (d: Growth): boolean => d.slow || (d.ratio > MAX_GROWTH_RATIO && d.large >= MIN_MEASURABLE_MS);

/**
 * Måler ett tilfelle og avgjør om det er superlineært. Et flagget tilfelle måles på nytt (flere kjøringer) og regnes først som funn hvis det fortsatt er flagget. Returnerer null når tilfellet er lineært,
 * ellers en beskrivelse (størrelser, tider og forhold) til feilmeldingen.
 */
export function scalingFinding(label: string, run: (input: string) => unknown, make: (size: number) => string, size: number, firstRuns = 1): string | null {
  const first = growth(run, make, size, firstRuns);
  if (!isSuperLinear(first)) return null;
  const again = growth(run, make, size, 7);
  if (!isSuperLinear(again)) return null;
  const d = again;
  return d.slow ? `${label}: ${size} tegn tok ${d.small.toFixed(0)} ms CPU (over ${SLOW_SMALL_MS} ms på den lille inngangen)` : `${label}: ${size} -> ${size * GROWTH} tegn: ${d.small.toFixed(1)} -> ${d.large.toFixed(1)} ms CPU, forhold ${d.ratio.toFixed(1)} (grense ${MAX_GROWTH_RATIO})`;
}

/** `unit` gjentatt til ca. `size` tegn, pluss en hale. */
export function repeatedTo(unit: string, size: number, tail = ""): string {
  return unit.repeat(Math.max(1, Math.floor(size / unit.length))) + tail;
}

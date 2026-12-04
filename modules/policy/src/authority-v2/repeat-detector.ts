/**
 * WP-MC7 K11: tellingen bak signalet «gjentatte klasse D-avslag/replay». Ren og deterministisk (klokken er injisert), kun i prosessens minne og med et tak på antall nøkler (eldste byttes ut): en støydemper og et signalgrunnlag, aldri en
 * sikkerhetsgrense (en tapt telling gir høyst ett signal for lite/mye, aldri en endret avgjørelse). Nøkkelen er id-er og faste koder (ingen verdier fra klienten).
 */
export interface RepeatDetectorOptions {
  /** Antall treff i vinduet som utløser signalet. */
  readonly threshold: number;
  readonly window_ms: number;
  readonly max_keys?: number;
}

export class RepeatDetector {
  private readonly hits = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(private readonly options: RepeatDetectorOptions) {
    this.maxKeys = options.max_keys ?? 1_024;
  }

  /**
   * Registrerer et treff. Returnerer antallet treff i vinduet når grensen NÅ ble nådd (nøyaktig én gang pr vindu: telleren nullstilles ved signalet), ellers `null`. Et tidspunkt som ikke er et endelig tall ignoreres (fail closed: ingen
   * støy fra en ødelagt klokke).
   */
  hit(key: string, nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null;
    const cutoff = nowMs - this.options.window_ms;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    recent.push(nowMs);
    this.hits.delete(key);
    if (recent.length >= this.options.threshold) return recent.length;
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
    return null;
  }

  /** Antall nøkler som telles nå (testhjelper). */
  size(): number {
    return this.hits.size;
  }
}

/**
 * WP-SECFIX10 fiksrunde 2 (G3): beregnet avspillingsklokke for ekkovernet.
 *
 * Syntesen kan levere lyd raskere enn sanntid, så den er ferdig lenge før klienten er ferdig med å SPILLE den. Mikrofonen fanger
 * lyden mens den spilles, og ekkovinduet må derfor telle fra slutten av avspillingen, ikke fra slutten av syntesen. Klokka holder
 * regnskap over lyden som er SENDT til klienten: klienten spiller rammene i rekkefølge, så for hver ramme gjelder
 * `endsAt = max(endsAt, nå) + rammens varighet` (står køen tom, starter rammen nå).
 *
 * Varigheten kommer fra rammens byte-lengde og adapterens ERKLÆRTE samplingsrate (PCM16 mono, samme rate klienten får beskjed om).
 * Ugyldig rate gir en LAV reserverate, altså lengre varighet: feilretningen er lengre vern, aldri kortere. Dette er en beregning,
 * ikke en måling: klientens faktiske bufring og ekte TTS-hastighet er NOT VERIFIED.
 */

/** Reserverate (Hz) når adapterens rate er ugyldig: lav med vilje, slik at beregnet varighet blir lengre og vernet tryggere. */
export const FALLBACK_SAMPLE_RATE = 8_000;

/** Varighet (ms) av `byteLength` byte PCM16 mono ved `sampleRate` Hz. Ugyldig byte-lengde gir 0, ugyldig rate gir reserveraten. */
export function pcm16DurationMs(byteLength: number, sampleRate: number): number {
  const bytes = Number.isFinite(byteLength) && byteLength > 0 ? byteLength : 0;
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : FALLBACK_SAMPLE_RATE;
  // byte / 2 (bytes per sample) / rate (samples per sekund) * 1000 (ms), skrevet slik at heltallsinput gir eksakte svar.
  return (bytes * 500) / rate;
}

export class PlaybackClock {
  private endsAt = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** En ramme er sendt til klienten: den spilles etter alt som allerede står i kø, eller fra nå hvis køen er tom. */
  noteFrame(byteLength: number, sampleRate: number): void {
    this.endsAt = Math.max(this.endsAt, this.now()) + pcm16DurationMs(byteLength, sampleRate);
  }

  /** Tidspunkt (ms, samme klokke som `now`) da alt som er sendt så langt er ferdig spilt; 0 før noen ramme er sendt. */
  audibleUntil(): number {
    return this.endsAt;
  }

  /** Klienten stoppet lyden (barge-in med `tts_cancelled`): det som ikke ble spilt teller ikke lenger. */
  reset(): void {
    this.endsAt = 0;
  }
}

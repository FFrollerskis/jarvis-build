import type { SttAdapter, SttStream } from "./stt.ts";
import type { SpeechCallContext } from "./speech-context.ts";

/**
 * WP-SECFIX20: en bevist talesesjon revalideres mot Core mens lyd flyter, ikke bare ved start. Core eier sannheten om grantet (tilbakekall, utløp, enhet, medlemskap); gatewayen holder ingen egen kopi.
 *  - Mens lyd flyter: bekreftelsen er aldri eldre enn `maxAgeMs` (maks `AUTHORITY_MAX_AGE_CAP_MS`).
 *  - Før lyd sendes til STT: en FERSK bekreftelse (`gateSttByAuthority`).
 *  - Nektet ELLER Core utilgjengelig: fail closed. `onLost` kalles ÉN gang (transporten river sesjonen som ved utløp).
 */
export type VoiceAuthorityStatus = "ok" | "denied" | "unavailable";

export const AUTHORITY_MAX_AGE_CAP_MS = 7_000;

/** STT-strømmen fikk ikke (lenger) lov til å behandle lyd. */
export class VoiceAuthorityLostError extends Error {
  constructor() {
    super("voice_authority_lost");
    this.name = "VoiceAuthorityLostError";
  }
}

export class VoiceAuthorityMonitor {
  private validatedAt: number;
  private inflight: Promise<boolean> | null = null;
  private lost = false;
  private readonly maxAgeMs: number;

  constructor(
    private readonly validate: () => Promise<VoiceAuthorityStatus>,
    private readonly onLost: (status: Exclude<VoiceAuthorityStatus, "ok">) => void,
    maxAgeMs: number = AUTHORITY_MAX_AGE_CAP_MS,
    // Monoton klokke: et hopp i veggklokken (NTP, manuell justering) skal ikke kunne gjøre en gammel bekreftelse «fersk».
    private readonly now: () => number = () => performance.now()
  ) {
    this.maxAgeMs = Math.min(maxAgeMs, AUTHORITY_MAX_AGE_CAP_MS);
    // Grantet ble nettopp utstedt (autorisasjonen ER en bekreftelse).
    this.validatedAt = now();
  }

  /** Periodisk: `true` uten nytt kall så lenge forrige bekreftelse er fersk nok; ellers ett delt kall. */
  ensureFresh(): Promise<boolean> {
    if (this.lost) return Promise.resolve(false);
    if (this.now() - this.validatedAt < this.maxAgeMs) return Promise.resolve(true);
    this.inflight ??= this.check().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Alltid et nytt kall (brukes rett før lyd går til STT). */
  confirm(): Promise<boolean> {
    if (this.lost) return Promise.resolve(false);
    return this.check();
  }

  private async check(): Promise<boolean> {
    // Bekreftelsen gjelder tilstanden da kallet STARTET, så ferskheten måles derfra.
    const startedAt = this.now();
    let status: VoiceAuthorityStatus;
    try {
      status = await this.validate();
    } catch {
      status = "unavailable";
    }
    if (status === "ok") {
      this.validatedAt = Math.max(this.validatedAt, startedAt);
      return !this.lost;
    }
    if (!this.lost) {
      this.lost = true;
      this.onLost(status);
    }
    return false;
  }
}

/**
 * Sperre foran STT-adapteren for en bevist sesjon: adapteren (og dermed en ekstern behandler) får ikke ÉN lydramme før en fersk bekreftelse, og `end()` (der batch-adaptere sender lyden) krever en ny.
 * Rammer som kommer mens bekreftelsen er underveis holdes i minnet (begrenset av sesjonens `maxTurnBytes`, som teller før dette leddet). Uten bekreftelse kastes de, og `end()` avvises.
 * `isCurrent` = sesjonen strømmen tilhører lever fortsatt (en revet eller erstattet sesjon åpner og fullfører ingen STT-strøm).
 */
export function gateSttByAuthority(adapter: SttAdapter, monitor: VoiceAuthorityMonitor, isCurrent: () => boolean = () => true): SttAdapter {
  return {
    name: adapter.name,
    processor: adapter.processor,
    available: () => adapter.available(),
    ...(adapter.status !== undefined ? { status: () => adapter.status?.() ?? {} } : {}),
    startStream: (context?: SpeechCallContext) => gatedStream(adapter, monitor, isCurrent, context)
  };
}

function gatedStream(adapter: SttAdapter, monitor: VoiceAuthorityMonitor, isCurrent: () => boolean, context?: SpeechCallContext): SttStream {
  let held: Buffer[] = [];
  let inner: SttStream | null = null;
  let failure: unknown = null;
  let partial: ((text: string) => void) | undefined;
  const opened = monitor.confirm().then((ok) => {
    if (!ok || !isCurrent()) throw new VoiceAuthorityLostError();
    inner = adapter.startStream(context);
    if (partial !== undefined) inner.onPartial(partial);
    for (const frame of held) inner.pushAudio(frame);
    held = [];
  }).catch((err: unknown) => {
    failure = err;
    held = [];
  });
  return {
    pushAudio(frame: Buffer): void {
      if (failure !== null) return;
      if (inner !== null) inner.pushAudio(frame);
      else held.push(frame);
    },
    onPartial(callback: (text: string) => void): void {
      partial = callback;
      inner?.onPartial(callback);
    },
    async end(): Promise<string> {
      await opened;
      if (failure !== null) throw failure;
      if (inner === null || !isCurrent() || !(await monitor.confirm()) || !isCurrent()) throw new VoiceAuthorityLostError();
      return inner.end();
    }
  };
}

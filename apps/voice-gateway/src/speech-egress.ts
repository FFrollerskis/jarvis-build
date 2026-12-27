import { AI_SPEECH_PROCESSORS, aiSpeechKey, type AiEgressMode, type AiVoiceEgressBlock, type SpeechProcessorDeclaration } from "@jarvis/contracts";
import type { SpeechCallContext } from "./speech-context.ts";
import type { SttAdapter, SttStream } from "./stt.ts";
import type { TtsAdapter, TtsOptions, TtsPlayback } from "./tts.ts";

/**
 * WP-MC6b: AI-grensen for tale. Voice Gateway har ingen database: Core eier avgjørelsen og sender den med autorisasjonen (og med hver revalidering) som `egress: { mode, allowed }`. Gatewayen håndhever den FØR en ekstern
 * adapter får tekst eller lyd. Strengeste vinner mellom Core og gatewayens eget flagg `JARVIS_MC_AI_EGRESS`: `enforce` uten svar fra Core nekter alle eksterne (fail closed). Lokale behandlere berøres ikke.
 * Porten kan bare gjøre noe strengere: `evaluateSpeechRouting` (D-122) står uendret foran. Logg bærer kun koder.
 */
export interface VoiceEgressView {
  current(): AiVoiceEgressBlock | null;
  /** Første gang denne nøkkelen nektes i sesjonen? (brukes til å logge én linje, ikke én per setning). */
  firstNotice(key: string): boolean;
}

export class VoiceEgressHolder implements VoiceEgressView {
  #block: AiVoiceEgressBlock | null;
  readonly #noticed = new Set<string>();

  constructor(initial: AiVoiceEgressBlock | null = null) {
    this.#block = initial;
  }

  current(): AiVoiceEgressBlock | null {
    return this.#block;
  }

  /** Kalles ved hver vellykket revalidering: en nekting hos eieren slår dermed inn i en løpende sesjon. */
  update(block: AiVoiceEgressBlock | null): void {
    this.#block = block;
  }

  firstNotice(key: string): boolean {
    if (this.#noticed.has(key)) return false;
    this.#noticed.add(key);
    return true;
  }
}

/** En policynekting, ikke en leverandørfeil: helsen røres ikke, og failover til lokal reserve skjer uten nedkjøling. */
export class VoiceEgressDeniedError extends Error {
  constructor(readonly key: string) {
    super("voice_egress_denied");
    this.name = "VoiceEgressDeniedError";
  }
}

export type VoiceEgressLog = (line: Record<string, unknown>) => void;

const defaultLog: VoiceEgressLog = (line) => console.warn(JSON.stringify(line));

const MODE_RANK: Readonly<Record<AiEgressMode, number>> = { off: 0, observe: 1, enforce: 2 };

/** Kaster `VoiceEgressDeniedError` når (og bare når) sendingen skal stoppes. */
export function checkVoiceEgress(processor: SpeechProcessorDeclaration, ownMode: AiEgressMode, view: VoiceEgressView | undefined, log: VoiceEgressLog = defaultLog): void {
  if (processor.locality !== "external") return;
  const block = view?.current() ?? null;
  const mode: AiEgressMode = block !== null && MODE_RANK[block.mode] > MODE_RANK[ownMode] ? block.mode : ownMode;
  if (mode === "off") return;
  const entry = Object.hasOwn(AI_SPEECH_PROCESSORS, processor.processor_id) ? AI_SPEECH_PROCESSORS[processor.processor_id] : undefined;
  const key = entry === undefined ? "unknown" : aiSpeechKey(entry);
  if (entry !== undefined && block !== null && block.allowed.includes(key)) return;
  const reason = entry === undefined ? "processor_unknown" : block === null ? "no_core_decision" : "not_allowed";
  if (view?.firstNotice(`${key}:${reason}`) ?? true) {
    log({ msg: mode === "enforce" ? "voice_egress_denied" : "voice_egress_would_deny", processor: key, reason });
  }
  if (mode === "enforce") throw new VoiceEgressDeniedError(key);
}

/** Pakker en EKSTERN STT-adapter: porten sjekkes før en strøm åpnes (ingen lyd til behandleren) og igjen før `end()` (der batch-adaptere laster opp lyden). Lokale adaptere returneres uendret. */
export function guardSttEgress(adapter: SttAdapter, ownMode: AiEgressMode, log: VoiceEgressLog = defaultLog): SttAdapter {
  if (adapter.processor.locality !== "external") return adapter;
  return {
    name: adapter.name,
    processor: adapter.processor,
    available: () => adapter.available(),
    ...(adapter.status !== undefined ? { status: () => adapter.status?.() ?? {} } : {}),
    startStream: (context?: SpeechCallContext): SttStream => {
      checkVoiceEgress(adapter.processor, ownMode, context?.egress, log);
      const stream = adapter.startStream(context);
      return {
        pushAudio: (frame: Buffer): void => stream.pushAudio(frame),
        onPartial: (callback: (text: string) => void): void => stream.onPartial(callback),
        end: async (): Promise<string> => {
          checkVoiceEgress(adapter.processor, ownMode, context?.egress, log);
          return stream.end();
        }
      };
    }
  };
}

/** Pakker en EKSTERN TTS-adapter: porten sjekkes før hver syntese (teksten forlater aldri maskinen ved nekt). Lokale adaptere returneres uendret. */
export function guardTtsEgress(adapter: TtsAdapter, ownMode: AiEgressMode, log: VoiceEgressLog = defaultLog): TtsAdapter {
  if (adapter.processor.locality !== "external") return adapter;
  return {
    name: adapter.name,
    processor: adapter.processor,
    ...(adapter.sampleRate !== undefined ? { sampleRate: adapter.sampleRate } : {}),
    ...(adapter.voiceCapabilities !== undefined ? { voiceCapabilities: adapter.voiceCapabilities } : {}),
    available: () => adapter.available(),
    ...(adapter.status !== undefined ? { status: () => adapter.status?.() ?? {} } : {}),
    synthesize: (text: string, options?: TtsOptions, context?: SpeechCallContext): TtsPlayback => {
      checkVoiceEgress(adapter.processor, ownMode, context?.egress, log);
      return adapter.synthesize(text, options, context);
    }
  };
}

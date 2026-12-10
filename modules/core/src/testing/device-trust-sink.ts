import {
  DeviceTrustSignalSchema,
  type DeviceTrustSignal,
  type DeviceTrustSignalResult,
  type DeviceTrustSignalSink
} from "@jarvis/contracts";

/**
 * WP-MC4a (K4c): testimplementasjonen av `DeviceTrustSignalSink`. Husker signalene som ble levert (i rekkefølge) og svarer med et fast resultat; ingen database, ingen endring av noen enhet.
 * Brukes av tester av avsendere (MC-4b/MC-13a, innloggingsorkestrering) for å bevise at riktig signal ble sendt, uten tillitstjenesten. Et signal som ikke validerer kastes (som i produksjon) og husker ingenting.
 */
export class RecordingDeviceTrustSignalSink implements DeviceTrustSignalSink {
  private readonly seen: DeviceTrustSignal[] = [];

  constructor(private readonly result: DeviceTrustSignalResult = { downgraded: 0, unchanged: 0, skipped_revoked: 0 }) {}

  handle(raw: DeviceTrustSignal): Promise<DeviceTrustSignalResult> {
    const parsed = DeviceTrustSignalSchema.safeParse(raw);
    if (!parsed.success) return Promise.reject(new Error("device_trust_signal_invalid"));
    this.seen.push(parsed.data);
    return Promise.resolve({ ...this.result });
  }

  /** Som `handle` (porten recovery bruker: signalet på kallerens transaksjon). Ingen database: klienten røres ikke. */
  handleOn(_client: unknown, raw: DeviceTrustSignal): Promise<DeviceTrustSignalResult> {
    return this.handle(raw);
  }

  /** Kopi av signalene i leveringsrekkefølge. */
  get signals(): readonly DeviceTrustSignal[] {
    return [...this.seen];
  }

  get count(): number {
    return this.seen.length;
  }
}

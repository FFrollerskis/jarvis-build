import type {
  IdentityRecoveryPort,
  IdentityRecoveryRequest,
  IdentityRecoveryResult,
  RecoveryContactSource,
  RecoveryNotificationRole,
  RecoveryRecipientResult,
  RecoverySignal,
  RecoverySignalSink
} from "@jarvis/contracts";
import type { RecoverySecretReader } from "../services/recovery-notifier.ts";
import type { AlertTransport, AlertTransportRequest, ChannelFailureCode } from "../security-events/channel.ts";

/**
 * WP-MC4b (K5/K6/K8): testmottakere og -falske for recovery. Ingen database, ingen leverandør, ingen avhengighet til MC-13a-kode utover transportporten. Kun testhjelpere (eksportert fra `@jarvis/core/testing`).
 */

/** Husker signalene i rekkefølge; `failWith` gjør mottakeren til en som kaster (en feil i mottakeren kan aldri endre en avgjørelse). */
export class RecordingRecoverySignalSink implements RecoverySignalSink {
  private readonly seen: RecoverySignal[] = [];

  constructor(private readonly failWith?: Error) {}

  emit(signal: RecoverySignal): void {
    this.seen.push({ ...signal });
    if (this.failWith !== undefined) throw this.failWith;
  }

  get signals(): readonly RecoverySignal[] {
    return [...this.seen];
  }

  get count(): number {
    return this.seen.length;
  }

  kinds(): string[] {
    return this.seen.map((s) => s.kind);
  }
}

/** IdP-passnøkkel-porten (EXTERNAL): husker kallene og svarer det testen bestemmer (standard `ok`). Ingen leverandør. */
export class FakeIdentityRecoveryPort implements IdentityRecoveryPort {
  readonly calls: IdentityRecoveryRequest[] = [];

  constructor(private result: IdentityRecoveryResult = { ok: true }) {}

  setResult(result: IdentityRecoveryResult): void {
    this.result = result;
  }

  async resetPasskey(request: IdentityRecoveryRequest): Promise<IdentityRecoveryResult> {
    this.calls.push({ ...request });
    return this.result;
  }
}

/** Transportporten (MC-13a `AlertTransport`): husker hver melding (mottaker og tekst) og kan feile per mottaker. Kaster aldri unntatt når `throwOn` treffer (transporten skal være robust mot det). */
export class FakeRecoveryTransport implements AlertTransport {
  readonly sent: Array<{ recipient: string; text: string; credential: string; sender: string | null; account: string | null }> = [];
  /** mottaker -> kode som feiler utsendelsen (ellers ok). */
  readonly failures = new Map<string, ChannelFailureCode>();
  readonly throwing = new Set<string>();
  /** Antall forsøk per mottaker (inkl. mislykkede). */
  readonly attempts = new Map<string, number>();

  async send(request: AlertTransportRequest, credential: string): Promise<{ ok: true } | { ok: false; code: ChannelFailureCode }> {
    this.attempts.set(request.recipient, (this.attempts.get(request.recipient) ?? 0) + 1);
    if (this.throwing.has(request.recipient)) throw new Error("transport_exploded");
    const failure = this.failures.get(request.recipient);
    if (failure !== undefined) return { ok: false, code: failure };
    this.sent.push({ recipient: request.recipient, text: request.text, credential, sender: request.sender, account: request.account });
    return { ok: true };
  }

  textsTo(recipient: string): string[] {
    return this.sent.filter((s) => s.recipient === recipient).map((s) => s.text);
  }
}

/** Hemmelighetsleseren: `path|key` -> verdi. En manglende nøkkel er `missing`; `unavailableFor` simulerer en leverandør som er nede. */
export class FakeRecoverySecretReader implements RecoverySecretReader {
  readonly values = new Map<string, string>();
  readonly unavailableFor = new Set<string>();
  readonly reads: string[] = [];

  set(path: string, key: string, value: string): void {
    this.values.set(`${path}|${key}`, value);
  }

  async read(path: string, key: string): Promise<{ status: "found"; value: string } | { status: "missing" } | { status: "unavailable" }> {
    const id = `${path}|${key}`;
    this.reads.push(id);
    if (this.unavailableFor.has(id)) return { status: "unavailable" };
    const value = this.values.get(id);
    return value === undefined ? { status: "missing" } : { status: "found", value };
  }
}

/** Kontaktkilden med programmerbare svar (uavhengig av databasen). */
export class FakeRecoveryContactSource implements RecoveryContactSource {
  platformResult: RecoveryRecipientResult = { status: "none" };
  readonly persons = new Map<string, RecoveryRecipientResult>();
  owners: readonly RecoveryRecipientResult[] = [];

  async platform(): Promise<RecoveryRecipientResult> {
    return this.platformResult;
  }

  async forPerson(tenantId: string, personId: string, _role: Exclude<RecoveryNotificationRole, "platform">): Promise<RecoveryRecipientResult> {
    return this.persons.get(`${tenantId}|${personId}`) ?? { status: "none" };
  }

  async orgOwners(): Promise<readonly RecoveryRecipientResult[]> {
    return this.owners;
  }
}

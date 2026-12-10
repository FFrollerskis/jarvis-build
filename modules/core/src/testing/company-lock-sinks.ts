import type { CompanyLockSignal, CompanyLockSignalSink } from "@jarvis/contracts";

/**
 * WP-MC4b (K8): testmottakeren for Company Lock- og prompt-signaler. Husker signalene i rekkefølge; ingen database, ingen avhengighet til MC-13a. `failWith` gjør mottakeren til en som kaster (en feil i mottakeren kan aldri endre en avgjørelse: tjenestene teller og ignorerer den).
 */
export class RecordingCompanyLockSignalSink implements CompanyLockSignalSink {
  private readonly seen: CompanyLockSignal[] = [];

  constructor(private readonly failWith?: Error) {}

  emit(signal: CompanyLockSignal): void {
    this.seen.push({ ...signal });
    if (this.failWith !== undefined) throw this.failWith;
  }

  get signals(): readonly CompanyLockSignal[] {
    return [...this.seen];
  }

  get count(): number {
    return this.seen.length;
  }

  kinds(): string[] {
    return this.seen.map((s) => s.kind);
  }
}

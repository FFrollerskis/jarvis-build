import type {
  ActivationApproval, ActivationBinding, ActivationVerdict, ActivationAuthorityPort, ActivationRejectionReason, CapabilityCatalogPort, CatalogEntry, CatalogGap
} from "@jarvis/contracts";
import type { CapabilityEventDraft, CapabilityEventPublisher, RegistryClock, RegistryIds } from "../../src/ports.ts";

/**
 * WP-EV18: test-fakes (ligger under test/, aldri i src/). INGEN av dem er en tilgangsbeslutning: `FakeActivationAuthority` returnerer det den er bedt om å returnere, uten å sammenligne bindingen selv, slik at testene beviser at
 * REGISTERET sammenligner hvert felt på nytt (en port som er feil eller kompromittert kan ikke smugle en godkjenning forbi).
 */
export class ManualClock implements RegistryClock {
  private current: number;

  constructor(start: string | Date = "2026-12-01T10:00:00.000Z") {
    this.current = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

/** Deterministiske id-er (samme sekvens hver gang): `cap_` + teller som 24 heksadesimale tegn. */
export class SequentialIds implements RegistryIds {
  private cap = 0;
  private req = 0;
  private evt = 0;

  newCapabilityId(): string {
    this.cap += 1;
    return `cap_${this.cap.toString(16).padStart(24, "0")}`;
  }

  newRequestId(): string {
    this.req += 1;
    return `00000000-0000-4000-8000-${this.req.toString(16).padStart(12, "0")}`;
  }

  newEventId(): string {
    this.evt += 1;
    return `11111111-1111-4111-8111-${this.evt.toString(16).padStart(12, "0")}`;
  }
}

export interface IssueOptions {
  readonly approver_ref?: string;
  readonly issued_at?: string;
  readonly expires_at?: string;
}

export class FakeActivationAuthority implements ActivationAuthorityPort {
  readonly calls: Array<{ approvalRef: string; expected: ActivationBinding }> = [];
  private readonly verdicts = new Map<string, unknown>();
  /** Når satt, kaster `verify` (en port som er nede). */
  throwOnVerify = false;

  /** Registrerer en gyldig godkjenning bundet til `binding` (utstedt «nå», levetid 3 min, eier-godkjenner). */
  grant(approvalRef: string, binding: ActivationBinding, now: Date, options: IssueOptions = {}): ActivationApproval {
    const approval: ActivationApproval = {
      approval_ref: approvalRef,
      binding,
      approver_kind: "owner",
      approver_ref: options.approver_ref ?? "user:owner-1",
      issued_at: options.issued_at ?? new Date(now.getTime() - 60_000).toISOString(),
      expires_at: options.expires_at ?? new Date(now.getTime() + 180_000).toISOString()
    };
    this.verdicts.set(approvalRef, { ok: true, approval });
    return approval;
  }

  /** Registrerer et vilkårlig (også ugyldig) svar. */
  set(approvalRef: string, verdict: ActivationVerdict): void {
    this.verdicts.set(approvalRef, verdict);
  }

  /** Registrerer et RÅTT svar av en hvilken som helst form (`undefined`, `null`, `ok: "false"`, et objekt med getter, ...): slik en ondsinnet eller feil port kan svare. Returneres uendret fra `verify`. */
  setRaw(approvalRef: string, raw: unknown): void {
    this.verdicts.set(approvalRef, raw);
  }

  reject(approvalRef: string, reason: ActivationRejectionReason): void {
    this.verdicts.set(approvalRef, { ok: false, reason });
  }

  async verify(approvalRef: string, expected: ActivationBinding): Promise<ActivationVerdict> {
    this.calls.push({ approvalRef, expected });
    if (this.throwOnVerify) throw new Error("authority_down");
    return (this.verdicts.has(approvalRef) ? this.verdicts.get(approvalRef) : { ok: false, reason: "unknown_ref" }) as ActivationVerdict;
  }
}

export class FakeCatalog implements CapabilityCatalogPort {
  constructor(
    public catalogEntries: CatalogEntry[],
    public catalogGaps: CatalogGap[] = []
  ) {}

  async entries(): Promise<readonly CatalogEntry[]> {
    return this.catalogEntries.map((e) => ({ ...e }));
  }

  async gaps(): Promise<readonly CatalogGap[]> {
    return this.catalogGaps.map((g) => ({ ...g }));
  }
}

export class RecordingPublisher implements CapabilityEventPublisher {
  readonly events: CapabilityEventDraft[] = [];
  /** Når satt, kaster `publish` (en utboks som er nede). */
  failWith: Error | null = null;

  async publish(event: CapabilityEventDraft): Promise<void> {
    if (this.failWith !== null) throw this.failWith;
    this.events.push(event);
  }
}

const entry = (tool_id: string, action: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  tool_id, action, risk: "A", effect: "read", network: "none", sensitivity: "business", step_up_required: false, source: "tool_manifest", ...over
});

/**
 * En liten, håndbygd katalog som dekker alle aktiveringsklassene: E1 (`notes.read_notes`), E2 (skriving, utgående nett, privat sensitivitet) og E3 (authority-navnerom). Fakta, aldri en kopi av de ekte registrene
 * (fixture-testen mot de ekte registrene ligger i `wpev18-seed-real.test.ts`).
 */
export function standardCatalogEntries(): CatalogEntry[] {
  return [
    entry("notes", "read_notes"),
    entry("notes", "list_notes"),
    entry("notes", "write_note", { risk: "B", effect: "write" }),
    entry("mail", "send_mail", { risk: "C", effect: "send", network: "vendor", sensitivity: "private" }),
    entry("calendar", "read_events", { network: "vendor", sensitivity: "private", source: "connector_sdk" }),
    entry("owner_controls", "kill_switch", { risk: "D", effect: "control", sensitivity: "restricted", step_up_required: true })
  ];
}

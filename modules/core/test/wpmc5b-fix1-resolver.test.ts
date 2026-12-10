import { describe, expect, it } from "vitest";
import type { SecretRefRow } from "@jarvis/contracts";
import { FakeOrgVaultReader, FakeSecretRefReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import { OrgSecretResolver, type OrgCredentialRequest, type SecretRefReader, type VaultAuditSink, type VaultSignalSink } from "../src/index.ts";

/**
 * WP-MC5b fiksrunde 1 (B-L4, B-M1-grensen i resolveren, testhullene R21 og R31): resolverens awaits (registeroppslag, bruksregistrering, revisjon, signal) er under tidsgrensen (en hengende database er et avslag i `enforce` og `legacy` i `observe`,
 * aldri en hengende credential-lesing); `jobScope` gaar foran `job` og prosessens standardklasse; `would_deny`-raden har decision ALLOW (en observasjon er aldri et avslag) og signalets `at_ms` er resolverens klokke.
 * Rod-forst: mot 4581553a henger `resolve()` for alltid ved en hengende registerlesing/revisjon (testene her timer ut), og `jobScope` finnes ikke.
 */
const VALUE = `pw_${"k9Zr".repeat(4)}_${Date.now().toString(36)}`;
const A = "tenant-a";
const idOf = (n: number): string => `sref_${"a".repeat(24)}${"abcdefghijklmnopqrstuvwxyz"[n % 26]}${"c"}`;
const row = (over: Partial<SecretRefRow> = {}): SecretRefRow => ({
  secret_ref_id: idOf(1), tenant_id: A, environment: "prod", purpose: "payments", connector_id: null, credential_ref: "STRIPE_API_KEY", vault_locator: `orgs/${A}/prod/STRIPE_KEY`, risk_class: "D", rotation_max_age_days: 30,
  status: "active", allowed_job_classes: ["interactive"], created_at: "2026-12-01T00:00:00.000Z", last_rotated_at: "2026-12-01T00:00:00.000Z", last_used_at: null, status_changed_at: "2026-12-01T00:00:00.000Z", ...over
});
const request = (over: Partial<OrgCredentialRequest> = {}): OrgCredentialRequest => ({ credentialRef: idOf(1), identity: { tenant_id: A, person_id: "person-1" }, ...over });
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

interface Parts { registry?: SecretRefReader; audit?: VaultAuditSink; signals?: VaultSignalSink; mode?: "observe" | "enforce"; now?: () => number; timeoutMs?: number; defaultJobClass?: "interactive" | "scheduled"; rows?: SecretRefRow[] }
function build(p: Parts = {}) {
  const reg = new FakeSecretRefReader();
  for (const r of p.rows ?? [row()]) reg.put(r);
  const vault = new FakeOrgVaultReader("prod");
  vault.set(`orgs/${A}/prod/STRIPE_KEY`, VALUE);
  const audit = new MemoryVaultAuditSink();
  const signals = new RecordingVaultSignalSink();
  const resolver = new OrgSecretResolver({
    mode: p.mode ?? "enforce", environment: "prod", defaultJobClass: p.defaultJobClass ?? "interactive", registry: p.registry ?? reg, audit: p.audit ?? audit, signals: p.signals ?? signals, identity: new InMemoryMachineIdentityProvider(), vault,
    ...(p.now !== undefined ? { now: p.now } : {}), timeoutMs: p.timeoutMs ?? 60
  });
  return { resolver, reg, vault, audit, signals };
}
const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> => {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
};

describe("B-L4: resolverens awaits er under tidsgrensen (en hengende database henger aldri en credential-lesing)", () => {
  const hangingRegistry = (rows: FakeSecretRefReader): SecretRefReader => ({ findById: () => never(), findByCredentialRef: () => never(), touchUse: (...a) => rows.touchUse(...a) });

  it("hengende registeroppslag: observe gir legacy (atferdsnoytral), enforce gir avslag med scope_unavailable/registry; innen tidsgrensen", async () => {
    for (const [byId, ref] of [[true, idOf(1)], [false, "STRIPE_API_KEY"]] as const) {
      const observe = build({ mode: "observe" });
      const o = await timed(() => build({ mode: "observe", registry: hangingRegistry(observe.reg) }).resolver.resolve(request({ credentialRef: ref })));
      expect(o.value, String(byId)).toEqual({ kind: "legacy" });
      expect(o.ms).toBeLessThan(1_500);
      const enforce = build({ mode: "enforce" });
      const w = build({ mode: "enforce", registry: hangingRegistry(enforce.reg) });
      const e = await timed(() => w.resolver.resolve(request({ credentialRef: ref })));
      expect(e.value, String(byId)).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(e.ms).toBeLessThan(1_500);
      expect(w.audit.ofType("vault.denied").map((x) => [x.payload["code"], x.payload["stage"]])).toEqual([["scope_unavailable", "registry"]]);
    }
  });

  it("hengende bruksregistrering (touchUse): verdien leveres likevel, etter tidsgrensen, uten en revidert bruk", async () => {
    const base = build();
    const registry: SecretRefReader = { findById: (t, id) => base.reg.findById(t, id), findByCredentialRef: (t, e, c) => base.reg.findByCredentialRef(t, e, c), touchUse: () => never() };
    const w = build({ registry });
    const out = await timed(() => w.resolver.resolve(request()));
    expect(out.value).toEqual({ kind: "value", value: VALUE });
    expect(out.ms).toBeGreaterThanOrEqual(40);
    expect(out.ms).toBeLessThan(1_500);
    expect(w.audit.ofType("vault.resolved").length).toBe(0);
  });

  it("hengende revisjon og hengende signalmottaker: avgjorelsen endres aldri (observe: legacy, enforce: avslag), og den kommer innen tidsgrensen", async () => {
    const hangAudit: VaultAuditSink = { record: () => never() };
    const hangSignals: VaultSignalSink = { emit: () => never() };
    const wrongClass = row({ allowed_job_classes: ["scheduled"] }); // gir et avslag (job_class_not_allowed) som revideres og signaleres
    for (const [label, parts] of [["audit", { audit: hangAudit }], ["signal", { signals: hangSignals }], ["begge", { audit: hangAudit, signals: hangSignals }]] as const) {
      const observe = await timed(() => build({ ...parts, mode: "observe", rows: [wrongClass] }).resolver.resolve(request()));
      expect(observe.value, label).toEqual({ kind: "legacy" });
      expect(observe.ms, label).toBeLessThan(2_500);
      const enforce = await timed(() => build({ ...parts, mode: "enforce", rows: [wrongClass] }).resolver.resolve(request()));
      expect(enforce.value, label).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(enforce.ms, label).toBeLessThan(2_500);
    }
  });

  it("uten hengende deler er forsinkelsen null (tidsgrensen koster ingenting naar alt svarer)", async () => {
    const w = build({ timeoutMs: 5_000 });
    const out = await timed(() => w.resolver.resolve(request()));
    expect(out.value).toEqual({ kind: "value", value: VALUE });
    expect(out.ms).toBeLessThan(1_000);
  });
});

describe("B-M1 i resolveren: jobScope gaar foran job og prosessens standardklasse", () => {
  it("jobScope bestemmer klassen og jobb-id-en (revisjonen viser dem); job (eldre form) er background_job; ingen av dem = prosessens standard", async () => {
    const w = build({ rows: [row({ allowed_job_classes: ["scheduled", "background_job", "ci"] })] });
    // ingen skop: prosessens standard (interactive) er ikke tillatt
    expect(await w.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    // scheduled-skop
    expect(await w.resolver.resolve(request({ jobScope: { job_class: "scheduled", job_id: "daily-sweep" } }))).toEqual({ kind: "value", value: VALUE });
    expect(w.vault.calls[0]!.scope_key).toBe(JSON.stringify([A, "prod", "scheduled", "daily-sweep"]));
    // den eldre formen er background_job
    expect(await w.resolver.resolve(request({ job: { task_id: "task-1" } }))).toEqual({ kind: "value", value: VALUE });
    expect(w.vault.calls[1]!.scope_key).toBe(JSON.stringify([A, "prod", "background_job", "task-1"]));
    // jobScope vinner over job naar begge er satt (gatewayen gir ytterste skop)
    const both = build({ rows: [row({ allowed_job_classes: ["scheduled"] })] });
    expect(await both.resolver.resolve(request({ job: { task_id: "task-2" }, jobScope: { job_class: "scheduled", job_id: "sveip-1" } }))).toEqual({ kind: "value", value: VALUE });
    expect(both.vault.calls[0]!.scope_key).toBe(JSON.stringify([A, "prod", "scheduled", "sveip-1"]));
    const reverse = build({ rows: [row({ allowed_job_classes: ["background_job"] })] });
    expect(await reverse.resolver.resolve(request({ job: { task_id: "task-3" }, jobScope: { job_class: "scheduled", job_id: "sveip-2" } }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    // en klasse uten jobb-id er gyldig (kun klassen)
    const noId = build({ rows: [row({ allowed_job_classes: ["code_job"] })] });
    expect(await noId.resolver.resolve(request({ jobScope: { job_class: "code_job" } }))).toEqual({ kind: "value", value: VALUE });
    expect(noId.vault.calls[0]!.scope_key).toBe(JSON.stringify([A, "prod", "code_job", null]));
  });

  it("revisjonen og signalet bærer jobbklassen fra skopet ogsaa for avslag FOR scopet er gyldig (ugyldig id, ugyldig klasse)", async () => {
    const w = build({ rows: [row({ allowed_job_classes: ["scheduled"] })] });
    expect(await w.resolver.resolve(request({ jobScope: { job_class: "scheduled", job_id: "ugyldig id" } }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(w.audit.ofType("vault.denied").map((e) => [e.payload["code"], e.payload["job_class"]])).toEqual([["scope_unavailable", "scheduled"]]);
    expect(w.signals.signals.map((s) => [s.kind, s.job_class])).toEqual([["denied", "scheduled"]]);
    const bad = build({ rows: [row()] });
    expect(await bad.resolver.resolve(request({ jobScope: { job_class: "root" as never } }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(bad.vault.calls.length).toBe(0);
  });
});

describe("testhull R21 og R31", () => {
  it("R21: would_deny reviderer decision ALLOW (en observasjon er aldri et avslag), denied reviderer DENY, resolved ALLOW", async () => {
    const observe = build({ mode: "observe", rows: [row({ allowed_job_classes: ["scheduled"] })] });
    await observe.resolver.resolve(request());
    const wouldDeny = observe.audit.entries.find((e) => e.entry.type === "vault.would_deny");
    expect(wouldDeny?.entry.decision).toBe("ALLOW");
    expect(wouldDeny?.entry.reason).toBe("job_class_not_allowed");
    const enforce = build({ mode: "enforce", rows: [row({ allowed_job_classes: ["scheduled"] })] });
    await enforce.resolver.resolve(request());
    expect(enforce.audit.entries.find((e) => e.entry.type === "vault.denied")?.entry.decision).toBe("DENY");
    const ok = build({ mode: "enforce" });
    await ok.resolver.resolve(request());
    expect(ok.audit.entries.find((e) => e.entry.type === "vault.resolved")?.entry.decision).toBe("ALLOW");
  });

  it("R31: signalets at_ms er resolverens klokke (ikke 0, ikke en annen kilde)", async () => {
    const fixed = 1_765_000_000_123;
    const w = build({ mode: "enforce", now: () => fixed, rows: [row({ allowed_job_classes: ["scheduled"] })] });
    await w.resolver.resolve(request());
    expect(w.signals.signals.map((s) => s.at_ms)).toEqual([fixed]);
    const o = build({ mode: "observe", now: () => fixed + 7, rows: [row({ allowed_job_classes: ["scheduled"] })] });
    await o.resolver.resolve(request());
    expect(o.signals.signals.map((s) => s.at_ms)).toEqual([fixed + 7]);
  });
});

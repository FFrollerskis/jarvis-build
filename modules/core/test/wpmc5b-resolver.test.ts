import { describe, expect, it } from "vitest";
import { VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, clientSafeVaultReason, resolutionScopeKey, type ResolutionScope, type SecretRefRow, type VaultEnvironment, type VaultJobClass } from "@jarvis/contracts";
import { FakeOrgVaultReader, FakeSecretRefReader, InMemoryMachineIdentityProvider, MemoryVaultAuditSink, RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import { OrgSecretResolver, OrgSecretResolverConfigError, type IdentityAcquireResult, type MachineIdentityProvider, type OrgCredentialRequest } from "../src/index.ts";

/**
 * WP-MC5b (K3 a-g, K4, K5): `OrgSecretResolver` mot portene i minnet (ingen database, ingen leverandor). Hver regel har et eget bevis, alle avslag bevises UTEN hvelvkall der det er poenget (fake-hvelvet teller HVERT kall), verdien lekker aldri til
 * revisjon/signal/feil, og et scope far aldri et annet scopes identitet. Alle verdier er sammensatt ved kjoring.
 */
const SECRET_VALUE = `pw_${"x7Qm".repeat(4)}_${Date.now().toString(36)}`;
const A = "tenant-a";
const B = "tenant-b";
const idOf = (n: number): string => `sref_${"a".repeat(24)}${"abcdefghijklmnopqrstuvwxyz"[n % 26]}${"b"}`;

const row = (over: Partial<SecretRefRow> = {}): SecretRefRow => ({
  secret_ref_id: idOf(1), tenant_id: A, environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: "STRIPE_API_KEY", vault_locator: `orgs/${A}/prod/STRIPE_KEY`, risk_class: "D", rotation_max_age_days: 30,
  status: "active", allowed_job_classes: ["interactive", "background_job"], created_at: "2026-12-01T00:00:00.000Z", last_rotated_at: "2026-12-01T00:00:00.000Z", last_used_at: null, status_changed_at: "2026-12-01T00:00:00.000Z", ...over
});

const request = (over: Partial<OrgCredentialRequest> = {}): OrgCredentialRequest => ({ credentialRef: idOf(1), identity: { tenant_id: A, person_id: "person-1" }, ...over });

interface RigOpts {
  mode?: "observe" | "enforce";
  environment?: VaultEnvironment;
  defaultJobClass?: VaultJobClass;
  rows?: SecretRefRow[];
  leakCrossTenant?: boolean;
  withIdentity?: boolean;
  withVault?: boolean;
  identity?: MachineIdentityProvider;
  timeoutMs?: number;
  signalThrows?: boolean;
  auditThrows?: boolean;
}

function rig(o: RigOpts = {}) {
  const environment = o.environment ?? "prod";
  const reg = new FakeSecretRefReader({ leakCrossTenant: o.leakCrossTenant === true });
  for (const r of o.rows ?? [row()]) reg.put(r);
  const audit = new MemoryVaultAuditSink({ throwOnRecord: o.auditThrows === true });
  const signals = new RecordingVaultSignalSink({ throwOnEmit: o.signalThrows === true });
  const identity = new InMemoryMachineIdentityProvider();
  const vault = new FakeOrgVaultReader(environment);
  for (const env of VAULT_ENVIRONMENTS) vault.set(`orgs/${A}/${env}/STRIPE_KEY`, SECRET_VALUE);
  vault.set(`orgs/${B}/prod/B_KEY`, SECRET_VALUE);
  const resolver = new OrgSecretResolver({
    mode: o.mode ?? "enforce", environment, defaultJobClass: o.defaultJobClass ?? "interactive", registry: reg, audit, signals,
    ...(o.withIdentity === false ? {} : { identity: o.identity ?? identity }), ...(o.withVault === false ? {} : { vault }), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {})
  });
  return { resolver, reg, audit, signals, identity, vault };
}

const codeOf = (r: ReturnType<typeof rig>, type: "vault.denied" | "vault.would_deny"): string[] => r.audit.ofType(type).map((e) => String(e.payload["code"]));

describe("enforce: styrt ref med verdi (f)", () => {
  it("en secret_ref_id loeses via scope-bundet identitet; verdien kun i minnet; bruk registreres grovt", async () => {
    const r = rig();
    const out = await r.resolver.resolve(request());
    expect(out).toEqual({ kind: "value", value: SECRET_VALUE });
    expect(r.vault.calls.length).toBe(1);
    expect(r.vault.calls[0]!.scope_key).toBe(resolutionScopeKey({ tenant_id: A, environment: "prod", job_class: "interactive" }));
    // grov bruksregistrering: registeret far minsteintervallet (standard 1 time), slik at `last_used_at` aldri skrives pa hvert kall
    expect(r.reg.touches).toEqual([{ tenantId: A, secretRefId: idOf(1), minIntervalMs: 3_600_000 }]);
    expect(r.audit.ofType("vault.resolved").length).toBe(1);
    expect(r.signals.signals).toEqual([]);
    // verdien finnes ikke i noe som er revidert eller signalert
    expect(JSON.stringify([r.audit.entries, r.signals.signals])).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(r.audit.entries)).not.toContain("orgs/");
  });

  it("en statisk credential_ref som tenanten har registrert loeses via registeret (g: registrert = styrt)", async () => {
    const r = rig();
    const out = await r.resolver.resolve(request({ credentialRef: "STRIPE_API_KEY" }));
    expect(out).toEqual({ kind: "value", value: SECRET_VALUE });
    expect(r.vault.calls.length).toBe(1);
  });

  it("bruksregistrering feiler eller hoppes over: verdien leveres likevel og ingen revisjon av bruk", async () => {
    const r = rig();
    r.reg.touchResult = false;
    expect(await r.resolver.resolve(request())).toEqual({ kind: "value", value: SECRET_VALUE });
    expect(r.audit.ofType("vault.resolved").length).toBe(0);
    const failing = rig();
    failing.reg.touchUse = () => Promise.reject(new Error("db_down"));
    expect(await failing.resolver.resolve(request())).toEqual({ kind: "value", value: SECRET_VALUE });
  });

  it("verdien lekker aldri heller naar hvelvet feiler, er tomt eller svarer med noe uventet", async () => {
    for (const failWith of ["unreachable", "http_error", "invalid_response", "forbidden", "invalid_value"] as const) {
      const r = rig();
      r.vault.failWith = failWith;
      const out = await r.resolver.resolve(request());
      expect(out).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
      expect(r.audit.ofType("vault.denied")[0]!.payload["reader_code"]).toBe(failWith);
      // kun en 401 (auth_failed) gir ET nytt forsok: enhver annen leverandorfeil er endelig etter ETT kall (ingen retry-storm mot hvelvet)
      expect(r.vault.calls.length).toBe(1);
      expect(JSON.stringify([r.audit.entries, r.signals.signals])).not.toContain(SECRET_VALUE);
    }
    const absent = rig({ rows: [row({ vault_locator: `orgs/${A}/prod/NOT_THERE` })] });
    expect(await absent.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(absent, "vault.denied")).toEqual(["value_unavailable"]);
    const empty = rig();
    empty.vault.set(`orgs/${A}/prod/STRIPE_KEY`, "");
    expect(await empty.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(empty, "vault.denied")).toEqual(["value_unavailable"]);
  });
});

describe("(g) ustyrte refs er legacy UENDRET", () => {
  it("en uregistrert statisk ref og former som aldri kan vaere styrt gir legacy uten hvelv-, identitets- eller revisjonsbruk", async () => {
    const r = rig();
    for (const ref of ["JARVIS_OTHER_KEY", "UNREGISTERED_REF_X", "lower_case_ref", "", "sref_kort", `sref_${"A".repeat(26)}`, "AB", "STRIPE-API-KEY"]) {
      expect(await r.resolver.resolve(request({ credentialRef: ref }))).toEqual({ kind: "legacy" });
    }
    expect(r.vault.calls.length).toBe(0);
    expect(r.identity.acquireCalls).toBe(0);
    expect(r.audit.entries.length).toBe(0);
    // formene som aldri kan vaere en ref gir ikke engang et registeroppslag
    expect(r.reg.lookups).toBe(2);
  });

  it("registreringen i ET ANNET miljo eller for en ANNEN tenant styrer ikke navnet her (legacy)", async () => {
    const other = rig({ rows: [row({ environment: "dev", vault_locator: `orgs/${A}/dev/STRIPE_KEY` })] });
    expect(await other.resolver.resolve(request({ credentialRef: "STRIPE_API_KEY" }))).toEqual({ kind: "legacy" });
    const otherTenant = rig({ rows: [row({ tenant_id: B, vault_locator: `orgs/${B}/prod/STRIPE_KEY` })] });
    expect(await otherTenant.resolver.resolve(request({ credentialRef: "STRIPE_API_KEY" }))).toEqual({ kind: "legacy" });
  });

  it("et styrt navn faller ALDRI tilbake til legacy ved et avslag (tilbakekalt = nektet); avviklet frigir navnet", async () => {
    for (const status of ["revoked", "rotation_required", "rotating"] as const) {
      const r = rig({ rows: [row({ status })] });
      expect(await r.resolver.resolve(request({ credentialRef: "STRIPE_API_KEY" }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    }
    const retired = rig({ rows: [row({ status: "retired" })] });
    expect(await retired.resolver.resolve(request({ credentialRef: "STRIPE_API_KEY" }))).toEqual({ kind: "legacy" });
  });
});

describe("(a) tenant", () => {
  it("en gjettet id for en annen tenants ref gir ref_not_registered (RLS skjuler raden) og ingen hvelvkall; klienten far den ene koden", async () => {
    const r = rig({ rows: [row({ tenant_id: B, vault_locator: `orgs/${B}/prod/B_KEY` })] });
    const out = await r.resolver.resolve(request());
    expect(out).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["ref_not_registered"]);
    expect(r.vault.calls.length).toBe(0);
    expect(r.identity.acquireCalls).toBe(0);
  });

  it("andre lag: kommer en annen tenants rad likevel (RLS feilkonfigurert), er det tenant_mismatch (aldri en verdi)", async () => {
    const r = rig({ leakCrossTenant: true, rows: [row({ tenant_id: B, vault_locator: `orgs/${B}/prod/B_KEY` })] });
    const out = await r.resolver.resolve(request());
    expect(out).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["tenant_mismatch"]);
    expect(r.vault.calls.length).toBe(0);
  });

  it("regelrekkefolgen: tenant avgjores FOR miljo, status og jobbklasse (en kryss-tenant-rad sier alltid tenant_mismatch, aldri en annen kode som avslorer noe)", async () => {
    const variants: Array<Partial<SecretRefRow>> = [{ environment: "dev", vault_locator: `orgs/${B}/dev/B_KEY` }, { status: "revoked" }, { allowed_job_classes: ["ci"] }];
    for (const over of variants) {
      const r = rig({ leakCrossTenant: true, rows: [row({ tenant_id: B, vault_locator: `orgs/${B}/prod/B_KEY`, ...over })] });
      expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(r, "vault.denied")).toEqual(["tenant_mismatch"]);
      expect(r.vault.calls.length).toBe(0);
    }
  });

  it("lokatorens tenant-segment MA vaere radens og identitetens tenant (en rad rort utenom tjenesten)", async () => {
    const r = rig({ rows: [row({ vault_locator: `orgs/${B}/prod/B_KEY` })] });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["tenant_mismatch"]);
    expect(r.vault.calls.length).toBe(0);
  });

  it("tenant-identiteten kommer fra den autentiserte identiteten: en annen tenants identitet ser aldri raden", async () => {
    const r = rig();
    const out = await r.resolver.resolve(request({ identity: { tenant_id: B, person_id: "person-2" } }));
    expect(out).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["ref_not_registered"]);
  });
});

describe("(b) miljo: avgjort FOR noe hvelv- eller identitetskall", () => {
  const matrix: Array<[VaultEnvironment, VaultEnvironment]> = [];
  for (const proc of VAULT_ENVIRONMENTS) for (const rowEnv of VAULT_ENVIRONMENTS) matrix.push([proc, rowEnv]);
  it.each(matrix)("prosess %s mot ref i %s", async (proc, rowEnv) => {
    const r = rig({ environment: proc, rows: [row({ environment: rowEnv, vault_locator: `orgs/${A}/${rowEnv}/STRIPE_KEY` })] });
    const out = await r.resolver.resolve(request());
    if (proc === rowEnv) {
      expect(out.kind).toBe("value");
    } else {
      expect(out).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(r, "vault.denied")).toEqual(["environment_mismatch"]);
      // BEVISET: fake-hvelvet og identitetsleverandoren ser NULL kall
      expect(r.vault.calls.length).toBe(0);
      expect(r.identity.acquireCalls).toBe(0);
    }
  });

  it("en prod-ref i en dev-prosess avvises ogsa nar refet bare er et statisk navn, og lokatorens miljo-segment maa vaere prosessens", async () => {
    const r = rig({ environment: "dev", rows: [row({ environment: "prod" })] });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    // raden sier dev, men lokatoren peker pa prod (en rad rort utenom tjenesten): avvist, ingen hvelvkall
    const corrupt = rig({ environment: "dev", rows: [row({ environment: "dev", vault_locator: `orgs/${A}/prod/STRIPE_KEY` })] });
    expect(await corrupt.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(corrupt, "vault.denied")).toEqual(["environment_mismatch"]);
    expect(corrupt.vault.calls.length).toBe(0);
  });

  it("miljo kommer foer status og jobbklasse (rekkefolgen er fast og tester en prod-ref i dev riktig)", async () => {
    const r = rig({ environment: "dev", rows: [row({ environment: "prod", status: "revoked", allowed_job_classes: ["ci"] })] });
    await r.resolver.resolve(request());
    expect(codeOf(r, "vault.denied")).toEqual(["environment_mismatch"]);
    const s = rig({ rows: [row({ status: "revoked", allowed_job_classes: ["ci"] })] });
    await s.resolver.resolve(request());
    expect(codeOf(s, "vault.denied")).toEqual(["ref_not_active"]);
  });
});

describe("(c) status", () => {
  it.each(["rotation_required", "rotating", "revoked", "retired"] as const)("%s loeses ikke (ref_not_active) og hvelvet ser ingen kall", async (status) => {
    const r = rig({ rows: [row({ status })] });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["ref_not_active"]);
    expect(r.vault.calls.length).toBe(0);
    expect(r.identity.acquireCalls).toBe(0);
  });
});

describe("(d) jobbklasse", () => {
  it("jobbklassen kommer fra jobbkontrakten (background_job + job-id) ellers prosessens standard", async () => {
    const onlyJobs = rig({ rows: [row({ allowed_job_classes: ["background_job"] })] });
    expect(await onlyJobs.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(onlyJobs, "vault.denied")).toEqual(["job_class_not_allowed"]);
    expect(onlyJobs.vault.calls.length).toBe(0);
    const job = await onlyJobs.resolver.resolve(request({ job: { task_id: "task-7" } }));
    expect(job.kind).toBe("value");
    expect(onlyJobs.vault.calls[0]!.scope_key).toBe(resolutionScopeKey({ tenant_id: A, environment: "prod", job_class: "background_job", job_id: "task-7" }));
    const worker = rig({ defaultJobClass: "scheduled", rows: [row({ allowed_job_classes: ["interactive"] })] });
    expect(await worker.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    const workerOk = rig({ defaultJobClass: "scheduled", rows: [row({ allowed_job_classes: ["scheduled"] })] });
    expect((await workerOk.resolver.resolve(request())).kind).toBe("value");
  });

  it.each(VAULT_JOB_CLASSES)("jobbklassen %s: kun en rad som tillater den loeses", async (cls) => {
    const same = rig({ defaultJobClass: cls, rows: [row({ allowed_job_classes: [cls] })] });
    expect((await same.resolver.resolve(request())).kind).toBe("value");
    const others = VAULT_JOB_CLASSES.filter((c) => c !== cls);
    const diff = rig({ defaultJobClass: cls, rows: [row({ allowed_job_classes: others })] });
    expect(await diff.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
  });

  it("en ugyldig jobb-id (utenfor monsteret) gir scope_unavailable, aldri en delvis korrigert scope", async () => {
    const r = rig();
    expect(await r.resolver.resolve(request({ job: { task_id: "a b" } }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
    expect(r.vault.calls.length).toBe(0);
  });
});

describe("(e) lokatoren valideres PA NYTT ved bruk", () => {
  it.each([
    ["dobbel-punktum", `orgs/${A}/prod/a..b`], ["absolutt", `/orgs/${A}/prod/K`], ["prosent", `orgs/${A}/prod/%2e`], ["stort miljo", `orgs/${A}/Prod/K`], ["for mange segmenter", `orgs/${A}/prod/K/x`], ["blank", `orgs/${A}/prod/a b`],
    ["feil prefiks", `org/${A}/prod/K`], ["tom", ""]
  ])("%s -> locator_invalid uten hvelvkall", async (_label, locator) => {
    const r = rig({ rows: [row({ vault_locator: locator })] });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["locator_invalid"]);
    expect(r.vault.calls.length).toBe(0);
  });
});

describe("observe: beregner og reviderer, bruker alltid den eldre stien", () => {
  it("hvert avslag gir vault.would_deny + signal og legacy; hvelvet og identiteten rores aldri (heller ikke for et tillatt ref)", async () => {
    const cases: Array<[Partial<SecretRefRow>, string]> = [
      [{ status: "revoked" }, "ref_not_active"], [{ allowed_job_classes: ["ci"] }, "job_class_not_allowed"], [{ environment: "dev", vault_locator: `orgs/${A}/dev/STRIPE_KEY` }, "environment_mismatch"], [{ vault_locator: "orgs/x" }, "locator_invalid"]
    ];
    for (const [over, code] of cases) {
      const r = rig({ mode: "observe", rows: [row(over)] });
      expect(await r.resolver.resolve(request())).toEqual({ kind: "legacy" });
      expect(codeOf(r, "vault.would_deny")).toEqual([code]);
      expect(r.signals.signals.map((s) => [s.kind, s.code])).toEqual([["would_deny", code]]);
      expect(r.vault.calls.length).toBe(0);
      expect(r.identity.acquireCalls).toBe(0);
      expect(r.audit.ofType("vault.denied").length).toBe(0);
      expect(r.reg.touches.length).toBe(0);
    }
    const allowed = rig({ mode: "observe" });
    expect(await allowed.resolver.resolve(request())).toEqual({ kind: "legacy" });
    expect(allowed.audit.entries.length).toBe(0);
    expect(allowed.vault.calls.length).toBe(0);
    const unknown = rig({ mode: "observe", rows: [] });
    expect(await unknown.resolver.resolve(request())).toEqual({ kind: "legacy" });
    expect(codeOf(unknown, "vault.would_deny")).toEqual(["ref_not_registered"]);
  });

  it("en infrastrukturfeil i observe er legacy uten revisjon (observe endrer aldri atferd)", async () => {
    const r = rig({ mode: "observe" });
    r.reg.failLookups = true;
    expect(await r.resolver.resolve(request())).toEqual({ kind: "legacy" });
    expect(r.audit.entries.length).toBe(0);
  });

  it("observe vs enforce: samme rad gir ALLTID samme interne kode, men ulik utgang", async () => {
    const cases: Array<Partial<SecretRefRow>> = [{ status: "revoked" }, { allowed_job_classes: ["ci"] }, { environment: "dev", vault_locator: `orgs/${A}/dev/STRIPE_KEY` }];
    for (const over of cases) {
      const o = rig({ mode: "observe", rows: [row(over)] });
      const e = rig({ mode: "enforce", rows: [row(over)] });
      const ro = await o.resolver.resolve(request());
      const re = await e.resolver.resolve(request());
      expect(ro).toEqual({ kind: "legacy" });
      expect(re).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(o, "vault.would_deny")).toEqual(codeOf(e, "vault.denied"));
    }
  });
});

describe("enforce: infrastrukturfeil er avslag (en resolver som kaster = avslag)", () => {
  it("registeret nede, identiteten utilgjengelig/utlopt/tilbakekalt og manglende konfigurasjon gir avslag UTEN hvelvkall og uten fallback", async () => {
    const down = rig();
    down.reg.failLookups = true;
    expect(await down.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(down, "vault.denied")).toEqual(["scope_unavailable"]);
    const scope: ResolutionScope = { tenant_id: A, environment: "prod", job_class: "interactive" };
    for (const act of ["unavailable", "revoke", "expire"] as const) {
      const r = rig();
      if (act === "unavailable") r.identity.unavailable = true;
      else r.identity[act](scope);
      expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
      expect(r.vault.calls.length).toBe(0);
    }
    for (const missing of [{ withIdentity: false }, { withVault: false }]) {
      const r = rig(missing);
      expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
      // manglende konfigurasjon er et EGET trinn i revisjonen (ikke et hvelv- eller identitetsavslag): eieren ser hvorfor det nektes
      expect(r.audit.ofType("vault.denied")[0]!.payload["stage"]).toBe("unconfigured");
    }
  });

  it("en ukjent feil UTENFOR registeroppslaget (en rad rort utenom tjenesten, en manglende identitet) er avslag i enforce og legacy i observe: aldri et kast, aldri en apning", async () => {
    const broken: Array<Partial<SecretRefRow>> = [{ allowed_job_classes: undefined as never }, { allowed_job_classes: null as never }];
    for (const over of broken) {
      const enforce = rig({ rows: [row(over)] });
      await expect(enforce.resolver.resolve(request())).resolves.toEqual({ kind: "denied", reason: "credential_unavailable" });
      expect(enforce.vault.calls.length).toBe(0);
      expect(enforce.identity.acquireCalls).toBe(0);
      const observe = rig({ mode: "observe", rows: [row(over)] });
      await expect(observe.resolver.resolve(request())).resolves.toEqual({ kind: "legacy" });
      expect(observe.vault.calls.length).toBe(0);
    }
    // en forespørsel uten identitet kan aldri løse noe (kastet ligger FØR registeret og er fanget av ytterste lag)
    const noIdentity = rig();
    await expect(noIdentity.resolver.resolve({ credentialRef: idOf(1) } as unknown as OrgCredentialRequest)).resolves.toEqual({ kind: "denied", reason: "credential_unavailable" });
    const noIdentityObserve = rig({ mode: "observe" });
    await expect(noIdentityObserve.resolver.resolve({ credentialRef: idOf(1) } as unknown as OrgCredentialRequest)).resolves.toEqual({ kind: "legacy" });
    expect(noIdentity.vault.calls.length).toBe(0);
  });

  it("resolveren kaster aldri: registeret, identiteten, signalet og revisjonen kan alle kaste", async () => {
    const throwing = rig();
    throwing.reg.findById = () => { throw new Error("sync boom"); };
    await expect(throwing.resolver.resolve(request())).resolves.toEqual({ kind: "denied", reason: "credential_unavailable" });
    const identityThrows = rig({ identity: { acquire: () => { throw new Error("boom"); }, invalidate: () => undefined } });
    await expect(identityThrows.resolver.resolve(request())).resolves.toEqual({ kind: "denied", reason: "credential_unavailable" });
    const sink = rig({ signalThrows: true, auditThrows: true, rows: [row({ status: "revoked" })] });
    await expect(sink.resolver.resolve(request())).resolves.toEqual({ kind: "denied", reason: "credential_unavailable" });
    const sinkObserve = rig({ mode: "observe", signalThrows: true, auditThrows: true, rows: [row({ status: "revoked" })] });
    await expect(sinkObserve.resolver.resolve(request())).resolves.toEqual({ kind: "legacy" });
    const obs = rig({ mode: "observe" });
    obs.reg.findById = () => Promise.reject("not an Error");
    await expect(obs.resolver.resolve(request())).resolves.toEqual({ kind: "legacy" });
  });

  it("et hengt identitets- eller hvelvkall er scope_unavailable etter tidsavbruddet", async () => {
    const hang = new Promise<IdentityAcquireResult>(() => undefined);
    const r = rig({ timeoutMs: 20, identity: { acquire: () => hang, invalidate: () => undefined } });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
    const slowVault = rig({ timeoutMs: 20 });
    slowVault.vault.read = () => new Promise(() => undefined);
    expect(await slowVault.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
  });
});

describe("K5: job-scopet identitet", () => {
  it("to samtidige jobber i ulike org/miljo/jobbklasser far aldri hverandres identitet eller token", async () => {
    const identity = new InMemoryMachineIdentityProvider();
    const rowsAB = [
      row({ secret_ref_id: idOf(1), allowed_job_classes: ["background_job", "interactive"] }),
      row({ secret_ref_id: idOf(2), tenant_id: B, vault_locator: `orgs/${B}/prod/B_KEY`, credential_ref: "B_API_KEY", allowed_job_classes: ["background_job", "interactive"] })
    ];
    const r = rig({ identity, rows: rowsAB });
    const [one, two, three] = await Promise.all([
      r.resolver.resolve(request({ job: { task_id: "job-1" } })),
      r.resolver.resolve(request({ credentialRef: idOf(2), identity: { tenant_id: B, person_id: "person-b" }, job: { task_id: "job-2" } })),
      r.resolver.resolve(request({ job: { task_id: "job-3" } }))
    ]);
    expect([one.kind, two.kind, three.kind]).toEqual(["value", "value", "value"]);
    const keys = r.vault.calls.map((c) => c.scope_key);
    expect(new Set(keys).size).toBe(3);
    expect(identity.issuedTokens.length).toBe(3);
    expect(new Set(identity.issuedTokens).size).toBe(3);
    // samme scope paa nytt gjenbruker SITT token (bufret pr scope), aldri et annet
    await r.resolver.resolve(request({ job: { task_id: "job-1" } }));
    expect(identity.issuedTokens.length).toBe(3);
    expect(r.vault.calls[3]!.scope_key).toBe(keys[0]);
  });

  it("en leverandor som gir en grant for et ANNET scope enn det som ble bedt om er avslag (aldri delt mellom scope)", async () => {
    const real = new InMemoryMachineIdentityProvider();
    const mixing: MachineIdentityProvider = {
      acquire: (scope) => real.acquire({ ...scope, job_class: scope.job_class === "interactive" ? "ci" : "interactive" }),
      invalidate: (scope) => real.invalidate(scope)
    };
    const r = rig({ identity: mixing });
    expect(await r.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(codeOf(r, "vault.denied")).toEqual(["scope_unavailable"]);
    expect(r.vault.calls.length).toBe(0);
  });

  it("et utlopt token (401 fra hvelvet): ETT nytt forsok med ny identitet for samme scope; nytt avslag er endelig (ingen bredere identitet)", async () => {
    const once = rig();
    once.vault.authFailuresLeft = 1;
    expect((await once.resolver.resolve(request())).kind).toBe("value");
    expect(once.identity.issuedTokens.length).toBe(2);
    expect(once.vault.calls.length).toBe(2);
    const twice = rig();
    twice.vault.authFailuresLeft = 2;
    expect(await twice.resolver.resolve(request())).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(twice.vault.calls.length).toBe(2);
    expect(codeOf(twice, "vault.denied")).toEqual(["scope_unavailable"]);
    expect(twice.audit.ofType("vault.denied")[0]!.payload["reader_code"]).toBe("auth_failed");
  });

  it("en tilbakekalt identitet midt i en jobb gir avslag, ikke fallback", async () => {
    const r = rig();
    const scope: ResolutionScope = { tenant_id: A, environment: "prod", job_class: "background_job", job_id: "job-9" };
    expect((await r.resolver.resolve(request({ job: { task_id: "job-9" } }))).kind).toBe("value");
    r.identity.revoke(scope);
    expect(await r.resolver.resolve(request({ job: { task_id: "job-9" } }))).toEqual({ kind: "denied", reason: "credential_unavailable" });
    expect(r.vault.calls.length).toBe(1);
  });
});

describe("revisjon og signaler (K8): kun faste koder", () => {
  it("avslag bærer kode, miljo, jobbklasse, id og lokator-hash; aldri lokator, verdi eller leverandortekst", async () => {
    const r = rig({ rows: [row({ status: "revoked" })] });
    await r.resolver.resolve(request({ tool: { tool_id: "payments", action: "charge" }, correlation: { task_id: "task-1", trace_id: "trace-1" } }));
    const denied = r.audit.ofType("vault.denied")[0]!;
    expect(denied.decision).toBe("DENY");
    expect(denied.reason).toBe("ref_not_active");
    expect(denied.payload).toMatchObject({ code: "ref_not_active", mode: "enforce", environment: "prod", job_class: "interactive", secret_ref_id: idOf(1), ref_status: "revoked", ref_environment: "prod", tool_id: "payments", action: "charge" });
    expect(String(denied.payload["locator_hash"])).toMatch(/^[0-9a-f]{12}$/);
    expect(denied.task_id).toBe("task-1");
    expect(denied.trace_id).toBe("trace-1");
    expect(JSON.stringify(r.audit.entries)).not.toContain("orgs/");
    expect(r.signals.signals[0]).toMatchObject({ kind: "denied", tenant_id: A, code: "ref_not_active", secret_ref_id: idOf(1), environment: "prod", job_class: "interactive", correlation: "task-1" });
    expect(JSON.stringify(r.signals.signals)).not.toContain("orgs/");
  });

  it("alle atte interne koder gir klientkoden credential_unavailable (ingen orakel for hvorfor)", () => {
    for (const code of ["environment_mismatch", "tenant_mismatch", "ref_not_registered", "ref_not_active", "job_class_not_allowed", "locator_invalid", "scope_unavailable", "value_unavailable"]) expect(clientSafeVaultReason(code)).toBe("credential_unavailable");
  });

  it("en uregistrert statisk ref bærer navnet (offentlig konstant) i revisjonen; en id-lignende ugyldig tekst aldri", async () => {
    const r = rig({ mode: "observe", rows: [] });
    await r.resolver.resolve(request({ credentialRef: idOf(5) }));
    expect(r.audit.ofType("vault.would_deny")[0]!.payload["secret_ref_id"]).toBe(idOf(5));
    expect(r.audit.ofType("vault.would_deny")[0]!.payload["credential_ref"]).toBeUndefined();
  });
});

describe("konfigurasjon", () => {
  const base = { mode: "enforce" as const, environment: "prod" as const, defaultJobClass: "interactive" as const, registry: new FakeSecretRefReader(), audit: new MemoryVaultAuditSink(), signals: new RecordingVaultSignalSink() };
  it("avviser en ugyldig modus, miljo, jobbklasse og et hvelv bundet til et annet miljo enn prosessen", () => {
    expect(() => new OrgSecretResolver({ ...base, mode: "off" as never })).toThrow(OrgSecretResolverConfigError);
    expect(() => new OrgSecretResolver({ ...base, environment: "production" as never })).toThrow(OrgSecretResolverConfigError);
    expect(() => new OrgSecretResolver({ ...base, defaultJobClass: "cron" as never })).toThrow(OrgSecretResolverConfigError);
    expect(() => new OrgSecretResolver({ ...base, vault: new FakeOrgVaultReader("dev") })).toThrow(OrgSecretResolverConfigError);
    expect(() => new OrgSecretResolver({ ...base, vault: new FakeOrgVaultReader("prod") })).not.toThrow();
    expect(() => new OrgSecretResolver({ ...base })).not.toThrow();
  });
});

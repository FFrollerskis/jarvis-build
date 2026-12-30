import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_SOURCE_KINDS, ERROR_CODES, FAULT_SIGNATURE_VERSION, FaultFeaturesSchema } from "@jarvis/contracts";
import { SOURCE_RULES, computeSignature, deriveFaultFeatures, signatureInput, type IncidentSnapshot } from "../src/fingerprint.ts";

/**
 * WP-DX3a: korpus for det deterministiske avtrykket. SYNTETISKE data. «Samme feil» = identiske stabile trekk med andre id-er, tall, rekkefølge og bygg; «lik men ulik» = en annen feil som
 * ser nesten lik ut. Kravet er >= 90 % samme signatur (målt: 100 %) og NULL falske sammenslåinger.
 */
const sha = (seed: string): string => createHash("sha256").update(seed).digest("hex");

/** Deterministisk «tilfeldig» id (tydelig syntetisk, aldri 25+ sammenhengende tegn). */
const rid = (seed: string): string => `${sha(seed).slice(0, 8)}-${sha(seed).slice(8, 12)}`;

function snap(over: Partial<IncidentSnapshot> & Pick<IncidentSnapshot, "source_kind" | "dedupe_key" | "evidence">): IncidentSnapshot {
  return { deployment: null, execution: null, error_code: null, ...over };
}

const EVIDENCE_OF: Record<string, string> = {
  scheduler: "scheduler_job", watchdog: "health_check", slo: "slo_breach", provider: "health_check",
  deployment: "deployment", sentry: "application_error", infra_execution: "infra_execution"
};

interface Fault {
  name: string;
  build(variant: number): IncidentSnapshot;
}

/** Bevislista i ulike varianter: annen referanse, duplikater, ekstra bevis av andre typer og omvendt rekkefølge. */
function evidenceVariant(kind: string, ref: string, variant: number): Array<{ source_type: string; source_ref: string | null }> {
  const own = { source_type: EVIDENCE_OF[kind]!, source_ref: variant % 2 === 0 ? `${ref}-${rid(`ev-${variant}`)}` : ref };
  const extra = [{ source_type: "owner_note", source_ref: null }, { source_type: "trace", source_ref: rid(`trace-${variant}`) }, { ...own }];
  const list = [own, ...extra.slice(0, variant % 4)];
  return variant % 3 === 2 ? list.reverse() : list;
}

const simple = (kind: "scheduler" | "watchdog" | "slo" | "provider" | "sentry", subject: string): Fault => ({
  name: `${kind}:${subject}`,
  build: (v) => snap({ source_kind: kind, dedupe_key: `${kind}:${subject}`, evidence: evidenceVariant(kind, subject, v) })
});

const deployment = (subject: string): Fault => ({
  name: `deployment:${subject}`,
  build: (v) => snap({
    source_kind: "deployment", dedupe_key: `deployment:${subject}`, evidence: evidenceVariant("deployment", `dep-${rid(`d-${v}`)}`, v),
    deployment: { commit_sha: sha(`commit-${v}`).slice(0, 40), source: v % 2 === 0 ? "github_actions" : "manual" }
  })
});

const infra = (tool_id: string, action: string, outcome: string, provider: string | null): Fault => ({
  name: `infra:${tool_id}.${action}:${outcome}:${provider ?? "-"}`,
  // Ny kjøring = ny kjørings-id (flyktig) i dedupe-nøkkelen og beviset; samme verktøy, handling og utfall.
  build: (v) => snap({
    source_kind: "infra_execution", dedupe_key: `infra_execution:exec-${rid(`x-${tool_id}-${action}-${v}`)}`,
    evidence: evidenceVariant("infra_execution", `exec-${rid(`x2-${v}`)}`, v),
    execution: { tool_id, action, verification_outcome: outcome, provider }
  })
});

const SAME_FAULTS: Fault[] = [
  simple("scheduler", "nightly-backup"),
  simple("watchdog", "database"),
  simple("slo", "chat_success"),
  simple("provider", "google_drive"),
  simple("sentry", "issue-40012345"),
  deployment("acme/api@main"),
  infra("infra.coolify", "deploy_service", "FAILED", "coolify"),
  infra("infra.postgres", "apply_migration", "UNKNOWN", null)
];

/** Nøyaktig én annen feil pr. par: ulikt subjekt, kilde, handling, utfall, avhengighet, gren eller repo. */
const SIMILAR_BUT_DIFFERENT: Array<[string, Fault, Fault]> = [
  ["jobbnavn", simple("scheduler", "nightly-backup"), simple("scheduler", "nightly-backup-2")],
  ["jobbnavn (tegn)", simple("scheduler", "nightly_backup"), simple("scheduler", "nightly-backup")],
  ["sjekknavn", simple("watchdog", "database"), simple("watchdog", "database2")],
  ["SLO", simple("slo", "chat_success"), simple("slo", "background_success")],
  ["tilkobling", simple("provider", "google_drive"), simple("provider", "google_calendar")],
  ["sentry-issue", simple("sentry", "issue-1"), simple("sentry", "issue-10")],
  ["samme navn, jobb mot sjekk", simple("scheduler", "cost_warning"), simple("watchdog", "cost_warning")],
  ["samme navn, sjekk mot SLO", simple("watchdog", "cost_warning"), simple("slo", "cost_warning")],
  ["samme navn, sjekk mot tilkobling", simple("watchdog", "google_drive"), simple("provider", "google_drive")],
  ["gren", deployment("acme/api@main"), deployment("acme/api@release")],
  ["repo", deployment("acme/api@main"), deployment("acme/web@main")],
  ["eier", deployment("acme/api@main"), deployment("other/api@main")],
  ["handling", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.coolify", "restart_service", "FAILED", "coolify")],
  ["verktøy", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.portainer", "deploy_service", "FAILED", "coolify")],
  ["utfall", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.coolify", "deploy_service", "PARTIAL", "coolify")],
  ["utfall ukjent", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.coolify", "deploy_service", "UNKNOWN", "coolify")],
  ["avhengighet", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.coolify", "deploy_service", "FAILED", "portainer")],
  ["avhengighet mot ingen", infra("infra.coolify", "deploy_service", "FAILED", "coolify"), infra("infra.coolify", "deploy_service", "FAILED", null)]
];

const signatureOf = (snapshot: IncidentSnapshot): string => {
  const derived = deriveFaultFeatures(snapshot);
  if (derived.outcome !== "matched") throw new Error(`uventet: ${derived.reason} for ${snapshot.dedupe_key}`);
  return derived.signature;
};

describe("korpus: samme feil gir samme signatur, lik-men-ulik slås aldri sammen", () => {
  const pairs: Array<[IncidentSnapshot, IncidentSnapshot, string]> = [];
  for (const fault of SAME_FAULTS) for (let v = 1; v <= 7; v += 1) pairs.push([fault.build(0), fault.build(v), `${fault.name} v${v}`]);

  it("minst 40 par; minst 90 % (målt 100 %) får samme signatur på tvers av id-er, rekkefølge, ekstra bevis og bygg", () => {
    expect(pairs.length).toBeGreaterThanOrEqual(40);
    const same = pairs.filter(([a, b]) => signatureOf(a) === signatureOf(b));
    expect(same.length / pairs.length).toBeGreaterThanOrEqual(0.9);
    expect(pairs.filter(([a, b]) => signatureOf(a) !== signatureOf(b)).map((p) => p[2])).toEqual([]);
  });

  it("ingen falske sammenslåinger: hvert lik-men-ulikt par får ulik signatur", () => {
    expect(SIMILAR_BUT_DIFFERENT.length).toBeGreaterThanOrEqual(15);
    const merged = SIMILAR_BUT_DIFFERENT.filter(([, a, b]) => signatureOf(a.build(1)) === signatureOf(b.build(2))).map((p) => p[0]);
    expect(merged).toEqual([]);
  });

  it("ingen av alle avtrykkene i korpuset kolliderer (ulike feil har ulike signaturer)", () => {
    const all = new Map<string, string>();
    for (const fault of [...SAME_FAULTS, ...SIMILAR_BUT_DIFFERENT.flatMap(([, a, b]) => [a, b])]) all.set(fault.name, signatureOf(fault.build(3)));
    expect(new Set(all.values()).size).toBe(all.size);
  });
});

describe("gyldne verdier: kodingen er stabil (en endring her krever ny FAULT_SIGNATURE_VERSION)", () => {
  const features = FaultFeaturesSchema.parse({
    source_kind: "scheduler", subject_ref: "nightly-backup", failure_class: "scheduler_job", component_id: "core.api", error_code: null, dependency: null, context: {}
  });

  it("kanonisk, lengdeprefikset inndata med fast feltrekkefølge; konteksten inngår ikke", () => {
    expect(signatureInput(features)).toBe(
      "jarvis.fault-signature\nversion:1\nsource_kind:9:scheduler\nsubject_ref:14:nightly-backup\nfailure_class:13:scheduler_job\ncomponent_id:8:core.api\nerror_code:-1:\ndependency:-1:\n"
    );
    expect(FAULT_SIGNATURE_VERSION).toBe(1);
    expect(computeSignature(features)).toBe(createHash("sha256").update(signatureInput(features), "utf8").digest("hex"));
    expect(computeSignature({ ...features, context: { action: "x" } })).toBe(computeSignature(features));
  });

  it("lengden måles i byte, ikke tegn, og versjonen inngår i signaturen", () => {
    expect(signatureInput({ ...features, subject_ref: "å" })).toContain("subject_ref:2:å\n");
    expect(computeSignature(features, 2)).not.toBe(computeSignature(features, 1));
  });

  it("feilkode og avhengighet inngår (null er forskjellig fra tom eller en annen verdi)", () => {
    const base = computeSignature(features);
    expect(computeSignature({ ...features, error_code: "AUTH_TENANT.WRONG_ORG" })).not.toBe(base);
    expect(computeSignature({ ...features, dependency: "postgres" })).not.toBe(base);
    expect(computeSignature({ ...features, dependency: "postgres" })).not.toBe(computeSignature({ ...features, dependency: "redis" }));
  });
});

describe("feilkoder: kun registrerte koder (formatet) tas inn", () => {
  const scheduler = (code: string | null): IncidentSnapshot => snap({ source_kind: "scheduler", dedupe_key: "scheduler:job-a", evidence: [{ source_type: "scheduler_job", source_ref: "job-a" }], error_code: code });

  it("en registrert kode inngår; fritekst, tall og velformede men uregistrerte koder forkastes (null)", () => {
    const registered = "AUTH_TENANT.WRONG_ORG";
    const ok = deriveFaultFeatures(scheduler(registered));
    expect(ok.outcome === "matched" && ok.features.error_code).toBe(registered);
    for (const bad of ["connection refused at 10.0.0.1", "db.timeout", "DB.TIMEOUT", "constructor", "12345", ""]) {
      const d = deriveFaultFeatures(scheduler(bad));
      expect(d.outcome === "matched" && d.features.error_code, bad).toBe(null);
      expect(signatureOf(scheduler(bad))).toBe(signatureOf(scheduler(null)));
    }
    expect(signatureOf(scheduler(registered))).not.toBe(signatureOf(scheduler(null)));
    expect(signatureOf(scheduler(registered))).not.toBe(signatureOf(scheduler("AUTH_TENANT.DEVICE_REVOKED")));
  });

  it("hver registrerte kode består databasens grenser for kolonnen (ellers ville avtrykket feilet ved lagring)", () => {
    const codes = Object.keys(ERROR_CODES);
    expect(codes.length).toBeGreaterThan(20);
    const bad = codes.filter((c) => c.length > 100 || /[A-Za-z0-9]{25,}/.test(c) || !/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*[.][A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(c));
    expect(bad).toEqual([]);
  });
});

describe("for få trekk gir INTET avtrykk (aldri et svakt avtrykk)", () => {
  const ev = (type: string) => [{ source_type: type, source_ref: "r" }];
  const cases: Array<[string, IncidentSnapshot, string]> = [
    ["manuell hendelse", snap({ source_kind: "manual", dedupe_key: null, evidence: ev("owner_note") }), "unsupported_source"],
    ["ukjent kilde", snap({ source_kind: "mystery", dedupe_key: "mystery:x", evidence: ev("health_check") }), "unsupported_source"],
    ["prototypenøkkel som kilde", snap({ source_kind: "toString", dedupe_key: "toString:x", evidence: ev("health_check") }), "unsupported_source"],
    ["ingen dedupe-nøkkel", snap({ source_kind: "scheduler", dedupe_key: null, evidence: ev("scheduler_job") }), "no_subject"],
    ["nøkkel fra en annen kilde", snap({ source_kind: "scheduler", dedupe_key: "watchdog:db", evidence: ev("scheduler_job") }), "no_subject"],
    ["jobbnavn med mellomrom", snap({ source_kind: "scheduler", dedupe_key: "scheduler:job a", evidence: ev("scheduler_job") }), "unsafe_subject"],
    ["sjekknavn med skråstrek", snap({ source_kind: "watchdog", dedupe_key: "watchdog:a/b", evidence: ev("health_check") }), "unsafe_subject"],
    ["tomt subjekt", snap({ source_kind: "scheduler", dedupe_key: "scheduler:", evidence: ev("scheduler_job") }), "no_subject"],
    ["mangler produsentens bevis", snap({ source_kind: "scheduler", dedupe_key: "scheduler:j", evidence: ev("health_check") }), "missing_evidence"],
    ["ingen bevis", snap({ source_kind: "watchdog", dedupe_key: "watchdog:database", evidence: [] }), "missing_evidence"],
    ["subjekt med token-lignende løp", snap({ source_kind: "scheduler", dedupe_key: `scheduler:job_${"a1b2c3d4e5".repeat(3)}`, evidence: ev("scheduler_job") }), "unsafe_subject"],
    ["utrulling uten gren", snap({ source_kind: "deployment", dedupe_key: "deployment:acme/api", evidence: ev("deployment") }), "unsafe_subject"],
    ["sentry uten issue-form", snap({ source_kind: "sentry", dedupe_key: "sentry:TypeError_in_handler", evidence: ev("application_error") }), "unsafe_subject"],
    ["infra uten eksekusjonsrad", snap({ source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution") }), "missing_source_row"],
    ["infra som lyktes", snap({ source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution"), execution: { tool_id: "infra.x", action: "a", verification_outcome: "SUCCESS", provider: null } }), "no_failure"],
    ["infra med prototypenøkkel som utfall", snap({ source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution"), execution: { tool_id: "infra.x", action: "a", verification_outcome: "constructor", provider: null } }), "no_failure"],
    ["infra med kolon i verktøyet", snap({ source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution"), execution: { tool_id: "infra:x", action: "a", verification_outcome: "FAILED", provider: null } }), "unsafe_subject"],
    ["infra med token-lignende handling", snap({ source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution"), execution: { tool_id: "infra.x", action: "a".repeat(30), verification_outcome: "FAILED", provider: null } }), "unsafe_subject"]
  ];

  it.each(cases)("%s", (_name, snapshot, reason) => {
    expect(deriveFaultFeatures(snapshot)).toEqual({ outcome: "insufficient_features", reason });
  });

  it("et avhengighetsnavn som ikke består formatet utelates, det gjør ikke avtrykket ugyldig", () => {
    const d = deriveFaultFeatures(snap({
      source_kind: "infra_execution", dedupe_key: "infra_execution:exec-1", evidence: ev("infra_execution"),
      execution: { tool_id: "infra.x", action: "a", verification_outcome: "FAILED", provider: "https://vert.example/with spaces" }
    }));
    expect(d.outcome === "matched" && d.features.dependency).toBe(null);
    expect(d.outcome === "matched" && d.features.context.provider).toBeUndefined();
  });
});

describe("trekk og komponenter", () => {
  it("utrulling: bygg-ref er de 12 første tegnene og ligger kun i konteksten", () => {
    const d = deriveFaultFeatures(deployment("acme/api@feature/x-1").build(1));
    expect(d.outcome).toBe("matched");
    if (d.outcome !== "matched") return;
    expect(d.features.context.build_ref).toBe(sha("commit-1").slice(0, 12));
    expect(d.features.subject_ref).toBe("acme/api@feature/x-1");
    expect(d.features.failure_class).toBe("deployment_failed");
  });

  it("infra: subjekt er verktøy:handling:utfall og aldri kjørings-id-en", () => {
    const d = deriveFaultFeatures(infra("infra.coolify", "deploy_service", "PARTIAL", "coolify").build(2));
    expect(d.outcome === "matched" && d.features).toMatchObject({
      subject_ref: "infra.coolify:deploy_service:PARTIAL", failure_class: "infra_partial", dependency: "coolify", component_id: "ua.incidents"
    });
    if (d.outcome !== "matched") return;
    expect(JSON.stringify(d.features)).not.toContain("exec-");
  });

  it("infra: hvert mislykket utfall har sin egen feilklasse", () => {
    const classOf = (outcome: string) => {
      const d = deriveFaultFeatures(infra("infra.coolify", "deploy_service", outcome, "coolify").build(1));
      return d.outcome === "matched" ? d.features.failure_class : d.reason;
    };
    expect([classOf("FAILED"), classOf("PARTIAL"), classOf("UNKNOWN")]).toEqual(["infra_failed", "infra_partial", "infra_unknown"]);
  });

  it("tilkobling: avhengigheten er tilkoblingen selv; jobb og sjekk har ingen", () => {
    const provider = deriveFaultFeatures(simple("provider", "google_drive").build(1));
    const watchdog = deriveFaultFeatures(simple("watchdog", "database").build(1));
    expect(provider.outcome === "matched" && provider.features.dependency).toBe("google_drive");
    expect(watchdog.outcome === "matched" && watchdog.features.dependency).toBe(null);
  });

  it("hver kilde (unntatt manuell) har en regel, og hver komponent-id finnes i programindeksen", () => {
    expect(Object.keys(SOURCE_RULES).sort()).toEqual(DIAGNOSTIC_SOURCE_KINDS.filter((k) => k !== "manual").sort());
    for (const rule of Object.values(SOURCE_RULES)) {
      const file = fileURLToPath(new URL(`../../../config/program/components/${rule.component_id}.json`, import.meta.url));
      expect(existsSync(file), rule.component_id).toBe(true);
    }
  });
});

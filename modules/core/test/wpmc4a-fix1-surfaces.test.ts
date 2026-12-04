import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * WP-MC4a fiks-runde 1 (B-H1/B-I3): REGISTER over alle flater i produktkoden som AUTORISERER på en enhet (verifiserer et enhetsbevis, låser enhetens nøkkelrad, utsteder et grant eller slår opp en godkjenner). Hver flate er enten `COVERED` (vurderer tillit via
 * `DeviceTrustGate`: direkte eller via `SessionGrantService.issueOn`/`verify`) eller `PARTIAL` (bevisst ikke vurdert i denne pakken, oppgitt i runbooken). En NY flate (en ny fil som kaller en av primitivene) feller testen til den er klassifisert og, hvis PARTIAL, nevnt i
 * runbooken: aldri en stille enhetsautorisasjon uten tillitsvurdering. Reviewer B fant to flater som ikke sto i runbooken (`/devices/register` og `modules/vision/src/capture.ts`); begge er nå registrert.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const ROOTS = ["apps", "modules", "packages"];
const PRIMITIVES = /\.(approverFor|verifyChallenge|lockDeviceKeyOn|lockEnrollmentTargetOn|issueOn)\s*\(/g;

/** Kommentarer fjernes naivt (blokk og linje); strengliteraler med `//` forekommer ikke i disse filene. */
const codeOf = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((line) => line.replace(/(^|\s)\/\/.*$/, "$1")).join("\n");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "test" || name === "scripts" || name === "dist") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) sourceFiles(path, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

function callers(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const root of ROOTS) {
    for (const pkg of readdirSync(join(REPO, root))) {
      const src = join(REPO, root, pkg, "src");
      let isDir = false;
      try { isDir = statSync(src).isDirectory(); } catch { isDir = false; }
      if (!isDir) continue;
      for (const file of sourceFiles(src)) {
        const code = codeOf(readFileSync(file, "utf8"));
        for (const m of code.matchAll(PRIMITIVES)) {
          const rel = relative(REPO, file);
          (found.get(rel) ?? found.set(rel, new Set()).get(rel) as Set<string>).add(m[1] as string);
        }
      }
    }
  }
  return found;
}

type Status = "COVERED" | "PARTIAL";
/** (fil) -> status og primitivene filen skal kalle. Definisjonene (`DeviceService`, `PgDeviceRegistry`) er ikke flater: de eier selve primitivene. */
const SURFACES: Readonly<Record<string, { status: Status; calls: readonly string[]; via: string }>> = {
  "modules/core/src/services/device-authority.ts": { status: "COVERED", calls: ["issueOn", "lockDeviceKeyOn"], via: "authorizeProvenDevice -> SessionGrantService.issueOn (checkTrustOnIssue)" },
  "modules/core/src/services/channel-session-authority.ts": { status: "COVERED", calls: ["verifyChallenge"], via: "verifyChallenge -> authorizeProvenDevice" },
  "modules/core/src/services/voice-session-authority.ts": { status: "COVERED", calls: ["verifyChallenge"], via: "verifyChallenge -> authorizeProvenDevice" },
  "modules/core/src/services/org-session-service.ts": { status: "COVERED", calls: ["issueOn", "lockDeviceKeyOn"], via: "switchInTarget -> SessionGrantService.issueOn (surface switch)" },
  "modules/core/src/services/device-enrollment-service.ts": { status: "COVERED", calls: ["lockDeviceKeyOn", "lockEnrollmentTargetOn", "verifyChallenge"], via: "device_proof: trustCheck(signed, enroll) etter lockDeviceKeyOn (B-H1)" },
  "modules/policy/src/approval-verifier.ts": { status: "PARTIAL", calls: ["approverFor"], via: "klasse D-godkjenninger (MC-7)" },
  "modules/vision/src/capture.ts": { status: "PARTIAL", calls: ["approverFor"], via: "signert bildeopplasting (MC-7)" }
};
/** Filene som DEFINERER primitivene (ikke flater). */
const DEFINITIONS = ["modules/core/src/services/device-service.ts", "modules/core/src/services/session-grant-service.ts", "modules/policy/src/device-registry.ts"];

describe("flateregisteret (B-H1, B-I3)", () => {
  const found = callers();
  const surfaceFiles = [...found.keys()].filter((f) => !DEFINITIONS.includes(f)).sort();

  it("nøyaktig de registrerte filene kaller en av primitivene som autoriserer på en enhet; en ny fil må klassifiseres her (COVERED/PARTIAL) og i runbooken", () => {
    expect(surfaceFiles).toEqual(Object.keys(SURFACES).sort());
  });

  it("hver flate kaller nøyaktig de primitivene registeret sier (en fjernet eller tilkommet primitiv endrer klassifiseringen)", () => {
    for (const [file, spec] of Object.entries(SURFACES)) expect([...(found.get(file) ?? [])].sort(), file).toEqual([...spec.calls].sort());
  });

  it("COVERED: innrullingen og utstedelsen vurderer tillit via gaten (kodevakt), og de øvrige COVERED-flatene når utstedelsen via authorizeProvenDevice/issueOn", () => {
    const code = (path: string): string => codeOf(readFileSync(join(REPO, path), "utf8"));
    const enrollment = code("modules/core/src/services/device-enrollment-service.ts");
    expect(enrollment).toMatch(/trustCheck\(trustGate, facts, "signed", nowMs, "enroll"\)/);
    expect(enrollment.indexOf("lockDeviceKeyOn(")).toBeLessThan(enrollment.indexOf('trustCheck(trustGate, facts, "signed"'));
    expect(enrollment.indexOf('trustCheck(trustGate, facts, "signed"')).toBeLessThan(enrollment.indexOf("lockEnrollmentTargetOn("));
    const grants = code("modules/core/src/services/session-grant-service.ts");
    expect(grants).toMatch(/checkTrustOnIssue\(/);
    expect(grants).toMatch(/trustCheck\(trustGate,/);
    expect(code("modules/core/src/services/device-authority.ts")).toMatch(/\.issueOn\(/);
    expect(code("modules/core/src/services/org-session-service.ts")).toMatch(/origin: "org_switch"/);
    for (const path of ["modules/core/src/services/channel-session-authority.ts", "modules/core/src/services/voice-session-authority.ts"]) expect(code(path), path).toMatch(/authorizeProvenDevice\(/);
  });

  it("PARTIAL: hver delvis flate står ved filsti i runbooken (§5 flatetabellen og §12)", () => {
    const runbook = readFileSync(join(REPO, "docs/runbooks/WPMC4A_DEVICE_TRUST.md"), "utf8");
    for (const [file, spec] of Object.entries(SURFACES)) {
      if (spec.status === "PARTIAL") expect(runbook, file).toContain(file);
    }
    // og den dekkede innrullingsflaten står i flatetabellen (B-H1)
    expect(runbook).toMatch(/\/devices\/register/);
  });
});

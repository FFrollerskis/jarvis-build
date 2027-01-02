import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * WP-MC4a fiks-runde 1 (B-H1/B-I3): REGISTER over alle flater i produktkoden som AUTORISERER på en enhet (verifiserer et enhetsbevis, låser enhetens nøkkelrad, utsteder et grant eller slår opp en godkjenner). Hver flate er enten `COVERED` (vurderer tillit via
 * `DeviceTrustGate`: direkte eller via `SessionGrantService.issueOn`/`verify`) eller `PARTIAL` (bevisst ikke vurdert i denne pakken, oppgitt i runbooken). En NY flate (en ny fil som kaller en av primitivene) feller testen til den er klassifisert og, hvis PARTIAL, nevnt i
 * runbooken: aldri en stille enhetsautorisasjon uten tillitsvurdering. Reviewer B fant to flater som ikke sto i runbooken (`/devices/register` og `modules/vision/src/capture.ts`); begge er nå registrert.
 * ÆRLIG GRENSE (fiks-runde 2, N-I2): primitiv-skanningen er en tripwire for `.navn(`-kall i `*.ts` under `src`; den ser ikke `?.(`, `.bind`, destrukturering eller NYE primitiver. Derfor finnes også et register over filene som nevner nøkkelmaterialet (`public_key_pem`) i kode: en flate som leser en enhetsnøkkel
 * selv uten å kalle en av primitivene feller testen til den er klassifisert. Begge er vakter mot en forglemt flate, ikke bevis for fullstendighet (runbook §5/§12).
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

/** Kaller `visit(relativSti, kode)` for hver produktkildefil (kommentarer fjernet). */
function forEachProductSource(visit: (rel: string, code: string) => void): void {
  for (const root of ROOTS) {
    for (const pkg of readdirSync(join(REPO, root))) {
      const src = join(REPO, root, pkg, "src");
      let isDir = false;
      try { isDir = statSync(src).isDirectory(); } catch { isDir = false; }
      if (!isDir) continue;
      for (const file of sourceFiles(src)) visit(relative(REPO, file), codeOf(readFileSync(file, "utf8")));
    }
  }
}

function callers(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  forEachProductSource((rel, code) => {
    for (const m of code.matchAll(PRIMITIVES)) (found.get(rel) ?? found.set(rel, new Set()).get(rel) as Set<string>).add(m[1] as string);
  });
  return found;
}

/** N-I2 (fiks-runde 2): filene som NEVNER nøkkelmaterialet (`public_key_pem`) i kode. Primitiv-skanningen over ser kun `.navn(`-kall (ikke `?.(`, `.bind`, destrukturering eller NYE primitiver); en flate som leser nøkkelen selv ville gli forbi den. */
function keyMaterialFiles(): string[] {
  const found: string[] = [];
  forEachProductSource((rel, code) => { if (code.includes("public_key_pem")) found.push(rel); });
  return found.sort();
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

/**
 * N-I2: hver produktfil som nevner `public_key_pem` i kode, med rollen. En NY fil må klassifiseres her: den er enten en DEFINISJON (eier nøkkelen), en flate som er COVERED (vurderer tillit) eller PARTIAL (oppgitt i runbooken), en BEVISVERIFIKATOR (`PROOF_VERIFIER`: verifiserer et besittelsesbevis mot enhetsnøkkelen og vurderer selv tilbakekall og `DeviceTrustGate`, men kaller ingen primitiv og kan derfor ikke stå i flateregisteret), en EIERHANDLING (leser kun om en nøkkel finnes, autoriserer ikke), et SKJEMA (kun et feltnavn) eller TESTHARNESSEN (`modules/system/src`: sender en testnøkkel til den ekte innrullingsruten, kaller ingen primitiv og er ikke nåbar fra produksjonskode).
 * Merk (ærlig): dette er en tripwire mot en forglemt flate, ikke et bevis for fullstendighet; en flate som slår opp nøkkelen via en annen kolonne eller en annen tjeneste fanges av primitiv-skanningen over, ikke av denne.
 */
const KEY_MATERIAL: Readonly<Record<string, { role: "DEFINITION" | "COVERED" | "OWNER_ACTION" | "SCHEMA" | "APPROVER_V2" | "HARNESS" | "PROOF_VERIFIER"; why: string }>> = {
  "modules/core/src/services/device-service.ts": { role: "DEFINITION", why: "lagrer, leser og tilbakekaller nøkkelen (registerDeviceOn, verifyChallenge, revokeDeviceKeyOn, lockDeviceKeyOn)" },
  "modules/core/src/services/session-grant-service.ts": { role: "DEFINITION", why: "sammenligner nøkkelavtrykket ved utstedelse og verify (gaten sitter her)" },
  "modules/core/src/services/org-session-service.ts": { role: "COVERED", why: "leser nøkkelavtrykket i SQL ved org-switch; utstedelsen går via SessionGrantService.issueOn (surface switch)" },
  "modules/core/src/services/device-enrollment-service.ts": { role: "COVERED", why: "innrullingen: device_proof vurderer den autoriserende enhetens tillit (klasse D, surface enroll)" },
  // Flettrunden MC-7 (HF3 MC-7, authority v2): godkjenner-registeret og forbruket for v2-godkjenninger LESER nøkkelen og nøkkelavtrykket for å verifisere en signatur. Det er en egen rolle fordi filen verken kaller primitivene (derfor ikke COVERED i flateregisteret) eller er en
  // definisjon: tillitsfaktaene (`trust_state`, `device_kind_source`, posture-evidens) leses i SAMME oppslag som nøkkelen og vurderes av verifikatoren (steg 3: `approver_device_*`) og forbruket (`approver_device_changed`); v1-oppslaget `approverFor` er PARTIAL ovenfor.
  "modules/core/src/services/authority-v2-store.ts": { role: "APPROVER_V2", why: "MC-7: godkjenner-registeret og forbruket (v2) leser nøkkelen og avtrykket i samme oppslag som tillitsfaktaene; tilliten vurderes av verifikatoren (approver_device_*) og forbruket (approver_device_changed)" },
  // HF3 MC-4 del b (distinct-device-kilden): den andre enhetens nøkkel og nøkkelavtrykk leses i ÉN setning sammen med tillitsfaktaene, og tilliten vurderes av den rene `evaluateSecondDeviceEvidence` (via `evaluateGrantTrust`, "signed"); filen kaller ingen av primitivene (derfor ikke COVERED i flateregisteret) og eier ikke nøkkelen (derfor ikke DEFINITION).
  "modules/core/src/services/second-device-verifier.ts": { role: "APPROVER_V2", why: "MC-4b: leser den andre enhetens nøkkel og avtrykk i samme oppslag som tillitsfaktaene; tilliten vurderes av evaluateSecondDeviceEvidence (steg c: revokert/tillit) før signaturen sjekkes" },
  // HF3 MC-4 del b (recovery, admin-banen): godkjennerens enhetsnøkkel leses i SAMME transaksjon som tillitsfaktaene for å verifisere en signert recovery-godkjenning; tilliten vurderes av `evaluateRecoveryApproval` (klasse D, `signed`) FØR signaturen telles. Filen kaller ingen primitiv og eier ikke nøkkelen.
  "modules/core/src/services/succession-service.ts": { role: "APPROVER_V2", why: "MC-4b: teller custodianenes betrodde enheter og distinkte nøkkelavtrykk for startkontrollen og tørrkjøringen (kun avtrykket leses; ingen signatur verifiseres her: godkjenningen verifiseres av RecoveryAdminService.recordApproval)" },
  "modules/core/src/services/recovery-admin-service.ts": { role: "APPROVER_V2", why: "MC-4b: godkjennerens nøkkel og avtrykk leses i samme transaksjon som tillitsfaktaene; tilliten vurderes av evaluateRecoveryApproval (device_not_trusted/device_revoked) før signaturen telles" },
  // HF3 MC-4 del b (fiks-runde 1): delt INTERN modul for revurderingen av godkjenneren ved fullføring (admin-tjenesten og succession-tjenesten). Filen kaller ingen primitiv og eier ikke nøkkelen.
  "modules/core/src/services/recovery-approver-facts.ts": { role: "APPROVER_V2", why: "MC-4b (fiks-runde 1): leser godkjennerens enhet (nøkkel og avtrykk, FOR SHARE) og rolle NÅ ved fullføring; tilliten vurderes av recheckRecoveryApprover (device_not_trusted/device_revoked/enhetstype) før godkjenningen teller" },
  "modules/owner-controls/src/revoke-all.ts": { role: "OWNER_ACTION", why: "leser kun om en enhet HAR en nøkkel (`keyed`) og tilbakekaller den; autoriserer ingenting" },
  "apps/api/src/device-trust-cli.ts": { role: "OWNER_ACTION", why: "eier-CLI: viser kun `has_key` (aldri nøkkelen)" },
  "packages/contracts/src/session-grant.ts": { role: "SCHEMA", why: "innrullingsforespørselens felt `public_key_pem` (validert som Ed25519 før noe skrives)" },
  // WP-MCE2 (MC-Empire del b): EmpireGrant-ets besittelsesbevis verifiseres mot enhetsnøkkelen. Enhetens tilbakekall og `trust_state` leses i SAMME transaksjon som nøkkelen og `DeviceTrustGate` vurderes når sammensetningen gir den (del c skal gi samme instans som sesjonsgrantet; negative tester: wpmce2-grant-db). Ingen kjørende sammensetning ennå.
  "modules/empire-runtime/src/grant-presenter.ts": { role: "PROOF_VERIFIER", why: "MC-E2: leser kallerens enhetsnøkkel for avtrykk og besittelsesbevis; tilbakekall og trust_state avgjøres alltid, DeviceTrustGate (trustCheck) når sammensetningen gir den (runbook WPMCE §9)" },
  "modules/empire-runtime/src/grant-ports.ts": { role: "PROOF_VERIFIER", why: "MC-E2: leser nøkkelavtrykket på nytt ved utstedelse og verifikasjon; tilbakekall og trust_state alltid, DeviceTrustGate (trustCheck) i enforce når sammensetningen gir den (runbook WPMCE §9)" },
  // WP-SYS1a: testharnessen `modules/system` melder en eierenhet gjennom den EKTE innrullingsruten (`/devices/register` med en eierbillett) og sender den offentlige delen av en testnøkkel. Den leser, lagrer og autoriserer ingenting selv.
  "modules/system/src/owner-device.ts": { role: "HARNESS", why: "testharness (SYS1a): lager en Ed25519-testnøkkel og SENDER den offentlige delen til den ekte innrullingsruten med en eierbillett; kaller ingen primitiv, leser og lagrer ikke nøkler" }
};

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

  it("N-I2: nøyaktig de registrerte filene nevner nøkkelmaterialet (`public_key_pem`) i kode; en NY fil som leser eller skriver en enhetsnøkkel må klassifiseres (DEFINITION/COVERED/OWNER_ACTION/SCHEMA), og COVERED-filene er også registrert som flater", () => {
    expect(keyMaterialFiles()).toEqual(Object.keys(KEY_MATERIAL).sort());
    for (const [file, spec] of Object.entries(KEY_MATERIAL)) {
      expect(spec.why.length, file).toBeGreaterThan(20);
      if (spec.role === "COVERED") expect(SURFACES[file]?.status, `${file} må også stå i flateregisteret som COVERED`).toBe("COVERED");
      if (spec.role === "DEFINITION") expect(DEFINITIONS, file).toContain(file);
      // en bevisverifikator må selv vurdere tillit og tilbakekall, og stå ved filsti i runbooken med hva sammensetningen må gjøre
      if (spec.role === "PROOF_VERIFIER") {
        const source = codeOf(readFileSync(join(REPO, file), "utf8"));
        expect(source, `${file}: vurderer tillit via gaten`).toMatch(/\btrustCheck\(/);
        expect(source, `${file}: vurderer tilbakekall`).toMatch(/\brevoked_at\b/);
        expect(readFileSync(join(REPO, "docs/runbooks/WPMCE_EMPIRE.md"), "utf8"), file).toContain(file);
      }
      // testharnessen er unntatt kun fordi den ikke er en flate: den ligger i `modules/system/src` og kaller ingen av primitivene (en harness-fil som begynner å kalle en primitiv må klassifiseres som en flate)
      if (spec.role === "HARNESS") {
        expect(file.startsWith("modules/system/src/"), `${file}: HARNESS gjelder kun modules/system/src`).toBe(true);
        expect(found.get(file), `${file}: en harness-fil kaller ingen primitiv`).toBeUndefined();
      }
    }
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

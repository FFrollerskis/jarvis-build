import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  WORKER_BEAT_BUCKET_MS, WORKER_COUNTER_KINDS, WORKER_DEFAULT_INTERVAL_MS, WORKER_DISK_MAX_AGE_MS, WORKER_EXPECTED_ROLES, WORKER_INTERVAL_BOUNDS, deadlinesForInterval, scanForSecrets
} from "@jarvis/core";
import { ORG_LIFECYCLE_FACTS } from "@jarvis/contracts";
import { ERASURE_PLAN_CONTRACT_VERSION, ERASURE_PLAN_KIND, ERASURE_RETAINED } from "@jarvis/erasure";
import {
  MEMORY_EXPORT_CONTRACT_VERSION, MEMORY_EXPORT_DEFAULT_MAX_ROWS, MEMORY_EXPORT_HARD_MAX_ROWS, MEMORY_EXPORT_KIND, MEMORY_EXPORT_MAX_FIELD_CHARS, MEMORY_EXPORT_MAX_TOTAL_CHARS
} from "@jarvis/memory";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS } from "../src/control-center/shared.ts";
import { MEMORY_DATA_WINDOW_DAYS } from "../src/control-center/memory.ts";
import { DOC_MAX_CONCURRENT, DPIA_MAX_DOCS_PER_ROW, DPIA_MAX_ROWS } from "../src/control-center/privacy.ts";
import { AVAILABILITY_FAIL_PERCENT, AVAILABILITY_WARN_PERCENT, DISK_FREE_FAIL_PERCENT, DISK_FREE_WARN_PERCENT } from "../src/control-center/workers.ts";
import { MEMORY_DATA_AUDIT_TYPES, MEMORY_DATA_PATH, MEMORY_DATA_SCOPE_KINDS, MEMORY_DATA_TOOL_ID } from "../src/memory-data.ts";
import { DISK_PROBE_EVERY_MS, DISK_PROBE_TIMEOUT_MS, WORKER_REGISTRY_ENV, WORKER_REGISTRY_FLAG } from "../src/worker-registry-wiring.ts";

/**
 * WP-H3: dokumentvakt for `docs/runbooks/WPH3_MEMORY_CENTER.md`. Runbooken er en del av leveransen (flagg AV -> PÅ, rollback, NAS-trinn, ærlig NOT VERIFIED/DEFERRED/PARTIAL, flyttestens innhold) og skal ikke råtne uten at noe feiler:
 *  A. STRUKTUR OG ÆRLIGHET: seksjonene i fast rekkefølge, statusordene (WIRED/DORMANT/NOT VERIFIED/DEFERRED/PARTIAL/BUILT_UNWIRED), «VERIFIED» kun i nektende sammenhenger, ingen plassholdere, og ingen e-poster/telefon/verter/personnavn/hemmeligheter (offentlig repo).
 *  B. DOKUMENTET FØLGER KODEN: hver sti den nevner finnes; flaggene er kodens konstanter (og står i riktige tjenester); revisjonstyper, rute, verktøy-id, svarkoder, eksportkontrakt, tak, tersklene og fristene er KODENS tall (en endret verdi i koden uten dokumentasjon feller testen);
 *     eksportseksjonene er de kodens eksportør leser; det person-omfanget beholder er nøyaktig katalogoppføringene i slettplanen.
 *  C. FLYTTESTEN: hver flyt F0-F9 i runbooken finnes i `wph3-flow-composition.test.ts`, og antall tester runbooken oppgir er testfilens antall.
 *  D. NAS-STEGENE er nummerert uten hull og begrenser eksport/sletting til en TEST-tenant med syntetiske data.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPH3_MEMORY_CENTER.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

function findFile(name: string): boolean {
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (walk(full)) return true;
      } else if (entry === name) return true;
    }
    return false;
  };
  return ["apps", "modules", "packages", "ops"].map((r) => join(ROOT, r)).some(walk);
}

/** Tekst fra en `## `-overskrift (første treff) til neste `## `-overskrift. */
function section(heading: RegExp): string {
  const start = doc.search(heading);
  expect(start, `fant ikke seksjonen ${String(heading)}`).toBeGreaterThanOrEqual(0);
  const after = doc.indexOf("\n", start) + 1;
  const rest = doc.slice(after);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Et heltall slik runbooken kan skrive det: «2000», «2 000» eller «2 000 000». */
function numberForms(n: number): string[] {
  const plain = String(n);
  const spaced = plain.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return plain === spaced ? [plain] : [plain, spaced, spaced.replace(/ /g, " ")];
}

const mentionsNumber = (text: string, n: number): boolean => numberForms(n).some((f) => text.includes(f));

describe("A: struktur og ærlighet", () => {
  it("har seksjonene i fast rekkefølge", () => {
    const headings = [...doc.matchAll(/^## (.+)$/gm)].map((m) => m[1] as string);
    const expected = [
      /^Funn fra H2-gjennomgangen/, /^Flagg og miljøvariabler/, /^Worker-register \(migrasjon 300\)/, /^Minne-eksport og sletting \(JARVIS-060\): `POST \/owner\/memory-data`$/,
      /^Person-omfanget i sletting: hva som slettes og hva som beholdes$/, /^Flyttest \(hele sammensetningen/, /^Rulle tilbake$/, /^NAS-verifisering \(NOT VERIFIED/, /^Det som IKKE er koblet/
    ];
    expect(headings, headings.join(" | ")).toHaveLength(expected.length);
    expected.forEach((re, i) => expect(headings[i], `seksjon ${i + 1}`).toMatch(re));
  });

  it("har statustabellen med alle delene og de ærlige ordene (WIRED/DORMANT/NOT VERIFIED/DEFERRED/PARTIAL/BUILT_UNWIRED/FIXED)", () => {
    const status = doc.slice(doc.indexOf("**Status"), doc.indexOf("## Funn fra H2-gjennomgangen"));
    for (const row of ["N3, N4, N6, INFO b", "N2, N5", "INFO a", "INFO c", "INFO d", "INFO e", "Worker-register + målinger (migrasjon 300)", "Minne-eksport/slett-rute", "Flyttest av den ekte sammensetningen", "Skannertelleren", "JX-matrisen, rad JX6-10", "P2g kontekstavledning"]) {
      expect(status, row).toContain(`| ${row}`);
    }
    for (const word of ["**FIXED**", "**ALLEREDE RETTET**", "**DEFERRED**", "**PARTIAL**", "**BUILT_UNWIRED**", "**TESTET HERMETISK**", "DORMANT", "NOT VERIFIED"]) expect(status, word).toContain(word);
    // begge rutene er koblet bak hvert sitt flagg, men IKKE verifisert i drift
    expect(status).toMatch(/Worker-register \+ målinger \(migrasjon 300\) \| \*\*WIRED bak `JARVIS_WORKER_REGISTRY=on`, DORMANT som standard, NOT VERIFIED\*\*/);
    expect(status).toMatch(/Minne-eksport\/slett-rute[^|]*\| \*\*WIRED bak `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on`, DORMANT som standard, NOT VERIFIED\*\*/);
    expect(status).toMatch(/P2g kontekstavledning \| \*\*BUILT_UNWIRED\*\*/);
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
  });

  it("«VERIFIED» står kun i nektende sammenhenger (NOT VERIFIED / «ingenting er VERIFIED»), aldri som påstand", () => {
    const stripped = doc.replace(/NOT VERIFIED/g, "").replace(/ingenting er VERIFIED/g, "");
    expect(stripped).not.toMatch(/\bVERIFIED\b/);
    // «verifisert i drift» finnes bare som avgrensning («ikke»/«aldri»)
    for (const m of doc.matchAll(/«verifisert i drift»/g)) {
      const before = doc.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0);
      expect(before, `«${before}»`).toMatch(/(ikke|aldri) $/);
    }
    // DEFERRED og PARTIAL er navngitt med årsak i den siste seksjonen
    const notWired = section(/^## Det som IKKE er koblet/m);
    expect(notWired).toMatch(/\*\*BUILT_UNWIRED\*\*/);
    expect((notWired.match(/DEFERRED/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((notWired.match(/PARTIAL/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(20_000);
  });

  it("har ingen e-postadresser, telefonnumre, URL-er, IP-adresser, hemmeligheter eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(doc).not.toMatch(/\+?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b(?!\d)/);
    expect(doc).not.toMatch(/https?:\/\//);
    expect(doc).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
    expect(scanForSecrets(doc).findings).toEqual([]);
  });
});

describe("B: dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes), og de to navngitte hjerteslagfilene finnes", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(12); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const file of ["heartbeat-sender.ts", "watchdog-heartbeat.ts"]) {
      expect(doc, file).toContain(file);
      expect(findFile(file), file).toBe(true);
    }
    // migrasjonene runbooken kaller 300 og 301 er de som finnes
    expect(existsSync(join(ROOT, "modules/core/src/db/migrations/300_worker_registry.sql"))).toBe(true);
    expect(existsSync(join(ROOT, "modules/core/src/db/migrations/301_governance_provenance_immutable.sql"))).toBe(true);
    expect(doc).toContain("Worker-register (migrasjon 300)");
    expect(doc).toContain("(migrasjon 301)");
  });

  it("hver `wph3-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`((?:apps\/api\/test\/|modules\/[a-z]+\/test\/)?wph3-[a-z0-9-]+)(?:\.test\.ts)?`/g)].map((m) => (m[1] as string).split("/").pop() as string))];
    expect(names.length).toBeGreaterThanOrEqual(6);
    for (const name of names) expect(findFile(`${name}.test.ts`), name).toBe(true);
    for (const must of ["wph3-flow-composition", "wph3-privacy-n3-n4", "wph3-n6-atomic-revoke-db", "wph3-provenance-immutable-db", "wph3-worker-registry-centers-db", "wph3-memory-data-service-db"]) {
      expect(names, must).toContain(must);
    }
  });

  it("flaggene er kodens konstanter og står i riktige tjenester (registeret i api OG worker; eksport/sletting KUN i api)", () => {
    expect(WORKER_REGISTRY_FLAG).toBe("JARVIS_WORKER_REGISTRY");
    expect(CONTROL_FEATURE_FLAGS.memoryErasure).toBe("JARVIS_CONTROL_CENTER_MEMORY_ERASURE");
    expect(doc).toContain(`\`${WORKER_REGISTRY_FLAG}=on\``);
    expect(doc).toContain(`\`${CONTROL_FEATURE_FLAGS.memoryErasure}=on\``);
    for (const name of Object.values(WORKER_REGISTRY_ENV)) expect(doc, name).toContain(`\`${name}\``);
    for (const flag of [CONTROL_CENTER_FLAGS.memory, CONTROL_CENTER_FLAGS.privacy, CONTROL_CENTER_FLAGS.operations, CONTROL_CENTER_FLAGS.agent, CONTROL_CENTER_FLAGS.security]) expect(doc, flag).toContain(`\`${flag}`);
    const api = SERVICE_ENV.api as readonly string[];
    const worker = SERVICE_ENV.worker as readonly string[];
    for (const name of [WORKER_REGISTRY_FLAG, ...Object.values(WORKER_REGISTRY_ENV)]) {
      expect(api, `api: ${name}`).toContain(name);
      expect(worker, `worker: ${name}`).toContain(name);
    }
    expect(api).toContain(CONTROL_FEATURE_FLAGS.memoryErasure);
    expect(worker).not.toContain(CONTROL_FEATURE_FLAGS.memoryErasure);
    const flags = section(/^## Flagg og miljøvariabler/m);
    expect(flags).toMatch(/`JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on` \| KUN api/);
    expect(flags).toMatch(/`JARVIS_WORKER_REGISTRY=on` \| api OG worker/);
    expect(flags).toContain("(også `true`, `1`, `ON`)");
  });

  it("rute, verktøy-id, handlinger, omfang og revisjonstyper er kodens", () => {
    expect(MEMORY_DATA_PATH).toBe("/owner/memory-data");
    expect(doc).toContain(`\`POST ${MEMORY_DATA_PATH}\``);
    expect(doc).toContain(`\`tool_id = ${MEMORY_DATA_TOOL_ID}\``);
    for (const type of Object.values(MEMORY_DATA_AUDIT_TYPES)) expect(doc, type).toContain(`\`${type}\``);
    for (const scope of MEMORY_DATA_SCOPE_KINDS) expect(doc, scope).toContain(`\`${scope}\``);
    for (const action of ["export", "erasure_plan", "erase"]) expect(doc, action).toContain(`\`${action}\``);
    // klasse A (eksport) / D (sletting) står i dokumentet slik koden skriver dem
    const memoryData = read("apps/api/src/memory-data.ts");
    expect(memoryData).toMatch(/MEMORY_DATA_AUDIT_TYPES\.exported, "export", "A"/);
    expect(memoryData).toMatch(/MEMORY_DATA_AUDIT_TYPES\.eraseRequested, "erase", "D"/);
    expect(doc).toMatch(/`memory_data\.erase_requested` \(klasse D\)/);
    expect(doc).toMatch(/`memory_data\.exported` \(klasse A\)/);
    // revisjonsraden som skrives FØR slettingen/eksporten: fail-closed er beskrevet
    expect(doc).toContain("kan den ikke skrives, slettes ingenting: 503");
    expect(doc).toContain("kan den ikke skrives, returneres ingenting (503 `audit_unavailable`)");
  });

  it("hver svarkode runbooken nevner finnes i koden, og hver avslagskode ruten gir finnes i runbooken", () => {
    const code = ["memory-data.ts", "memory-data-routes.ts", "server.ts", "security-request-identity.ts"].map((f) => read(`apps/api/src/${f}`)).join("\n");
    const mentioned = ["confirmation_required", "plan_changed", "idempotency_key_scope_mismatch", "request_in_progress", "export_in_progress", "audit_unavailable", "include_health_required", "policy_denied", "step_up_required", "owner_required", "owner_gate_not_configured", "field_not_allowed_for_action", "space_not_allowed"];
    for (const c of mentioned) {
      expect(doc, c).toContain(`\`${c}\``);
      expect(code, c).toContain(`"${c}"`);
    }
    // alle `reason`-koder ruten og tjenesten gir ved 400 er dokumentert (og det er ikke flere i dokumentet enn i koden)
    const reasons = new Set([
      ...[...read("apps/api/src/memory-data-routes.ts").matchAll(/bad\("([a-z_]+)"\)/g)].map((m) => m[1] as string),
      ...[...read("apps/api/src/memory-data.ts").matchAll(/reason: "([a-z_]+)"/g)].map((m) => m[1] as string)
    ]);
    expect(reasons.size).toBeGreaterThanOrEqual(9);
    for (const r of reasons) expect(doc, `reason ${r}`).toContain(`\`${r}\``);
    const feilsvar = /\*\*Feilsvar\*\*[^\n]+/.exec(doc)?.[0] ?? "";
    expect(feilsvar).toContain("`malformed_request`");
    for (const r of ["action_not_allowed", "scope", "space", "space_not_allowed", "field_not_allowed_for_action", "include_health", "include_health_required", "idempotency_key", "confirm", "confirm_plan_digest"]) {
      expect(reasons.has(r), `kodens reason ${r}`).toBe(true);
      expect(feilsvar, r).toContain(`\`${r}\``);
    }
    // alle feilkoder tjenesten selv returnerer (status + error) er dokumentert
    const returned = [...read("apps/api/src/memory-data.ts").matchAll(/error: "([a-z_]+)"/g)].map((m) => m[1] as string);
    expect(returned.length).toBeGreaterThan(5);
    for (const c of new Set(returned)) {
      if (c === "malformed_request") continue; // generisk kode; årsaken (`reason`) er dokumentert
      expect(doc, c).toContain(`\`${c}\``);
    }
  });

  it("eksportkontrakten, planen og takene er kodens verdier", () => {
    expect(MEMORY_EXPORT_CONTRACT_VERSION).toBe(1);
    expect(doc).toContain(`\`contract_version: ${MEMORY_EXPORT_CONTRACT_VERSION}\``);
    expect(doc).toContain(`\`kind: ${MEMORY_EXPORT_KIND}\``);
    expect(ERASURE_PLAN_CONTRACT_VERSION).toBe(1);
    expect(ERASURE_PLAN_KIND).toBe("jarvis.erasure_plan");
    const exportParagraph = doc.slice(doc.indexOf("**Eksporten (`contract_version"), doc.indexOf("**Slettplanen**"));
    expect(exportParagraph).toMatch(/Tak: /);
    expect(mentionsNumber(exportParagraph, MEMORY_EXPORT_DEFAULT_MAX_ROWS)).toBe(true);
    expect(mentionsNumber(exportParagraph, MEMORY_EXPORT_HARD_MAX_ROWS)).toBe(true);
    expect(mentionsNumber(exportParagraph, MEMORY_EXPORT_MAX_FIELD_CHARS)).toBe(true);
    expect(mentionsNumber(exportParagraph, MEMORY_EXPORT_MAX_TOTAL_CHARS)).toBe(true);
    expect(exportParagraph).toMatch(/\d+ rader per seksjon/);
    expect(exportParagraph).toMatch(/\d+ tegn per felt/);
    expect(exportParagraph).toMatch(/\d+ tegn totalt/);
    // idempotensnøkkelen: 8-80 tegn = regelen i koden
    expect(read("apps/api/src/memory-data.ts")).toContain("[A-Za-z0-9._:-]{7,79}");
    expect(doc).toContain("`idempotency_key` (8-80 tegn)");
    expect(doc).toContain("maks 4 KB");
  });

  it("eksportseksjonene i runbooken er nøyaktig de eksportøren leser (og feltene i sammendraget finnes)", () => {
    const src = read("modules/memory/src/export-json.ts");
    const fromCode = [...src.matchAll(/name: "([a-z_]+)", table: /g)].map((m) => m[1] as string);
    expect(fromCode.length).toBeGreaterThanOrEqual(13);
    const para = doc.slice(doc.indexOf("**Eksporten (`contract_version"), doc.indexOf("Hver rad går gjennom"));
    const listed = [...para.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string);
    for (const name of fromCode) expect(listed, `eksportør-seksjon «${name}» mangler i runbooken`).toContain(name);
    for (const name of ["sources", "erasure_tombstones"]) {
      expect(listed, name).toContain(name);
      expect(src, name).toContain(`"${name}"`);
    }
    for (const field of ["totals", "limits", "excluded", "notes", "tags", "redacted_values", "truncated"]) {
      expect(para + doc.slice(doc.indexOf("Hver rad går gjennom"), doc.indexOf("**Slettplanen**")), field).toContain(field);
      expect(src, field).toContain(field);
    }
    for (const tag of ["person_id", "tenant_id", "memory_space", "source_id", "source_kind", "session_id", "task_id"]) {
      expect(para, tag).toContain(`\`${tag}\``);
      expect(src, tag).toContain(tag);
    }
  });

  it("det person-omfanget beholder er nøyaktig katalogoppføringene i slettplanen, og minnelagene står som slettet", () => {
    const personOnly = ERASURE_RETAINED.filter((r) => r.scopes !== undefined && r.scopes.length === 1 && r.scopes[0] === "person");
    expect(personOnly.map((r) => r.id).sort()).toEqual(["person_scope_business_governance", "person_scope_knowledge", "person_scope_shared_data", "person_scope_tasks", "person_scope_unlinked"]);
    const para = section(/^## Person-omfanget i sletting/m);
    for (const entry of personOnly) expect(para, entry.id).toContain(`\`${entry.id}\``);
    for (const t of ["memory_items", "memory_episodes", "memory_vectors", "summaries", "memory_profiles", "entities", "relations", "decisions", "commitments", "deadlines", "tasks_content", "confirmations_content", "self_modification_requests_content", "memory_items_reactivated", "decision_log"]) expect(para, t).toContain(`\`${t}\``);
    const retainedTables = new Set(ERASURE_RETAINED.filter((r) => r.scopes === undefined || r.scopes.includes("person")).flatMap((r) => r.tables));
    for (const t of ["memory_items", "memory_episodes", "memory_vectors", "summaries", "memory_profiles", "messages", "sessions"]) expect(retainedTables.has(t), t).toBe(false);
  });

  it("N4-takene (DPIA-rader, dokumenter per rad, samtidige lesinger) og N6-avkortingen er kodens tall", () => {
    expect([DPIA_MAX_ROWS, DPIA_MAX_DOCS_PER_ROW, DOC_MAX_CONCURRENT]).toEqual([50, 10, 3]);
    expect(doc).toContain(`høyst ${DPIA_MAX_ROWS} rader og ${DPIA_MAX_DOCS_PER_ROW} dokumenter per rad, høyst ${DOC_MAX_CONCURRENT} samtidige lesinger`);
    expect(doc).toContain("`dpia:truncated`");
    expect(doc).toContain("`[avkortet: N elementer til]`");
    expect(read("apps/api/src/autonomy-audit.ts")).toContain("[avkortet: ${value.length - MAX_ENTRIES} elementer til]");
    expect(read("apps/api/src/autonomy-audit.ts")).toContain("const MAX_ENTRIES = 50;");
  });

  it("worker-registerets tall i runbooken er kodens (intervall, bøtte, frister, tilgjengelighet, disk, tellere, roller)", () => {
    const worker = section(/^## Worker-register \(migrasjon 300\)/m);
    expect(WORKER_INTERVAL_BOUNDS).toEqual({ min: 1_000, max: 120_000 });
    expect(doc).toContain(`${WORKER_INTERVAL_BOUNDS.min}..${WORKER_INTERVAL_BOUNDS.max} ms, standard ${WORKER_DEFAULT_INTERVAL_MS}`);
    expect(WORKER_BEAT_BUCKET_MS).toBe(5 * 60_000);
    expect(worker).toContain("5-minutters bøtter");
    const d = deadlinesForInterval(WORKER_DEFAULT_INTERVAL_MS);
    expect([d.degraded_after_ms, d.stale_after_ms, d.gone_after_ms]).toEqual([90_000, 300_000, 3_600_000]);
    expect(worker).toMatch(/`ok` til 3 intervaller \(90 s ved 30 s\), `degradert` til 10 \(5 min\), `stale` til 120 \(1 time\)/);
    expect(worker).toContain(`advarsel under ${AVAILABILITY_WARN_PERCENT} %, feil under ${AVAILABILITY_FAIL_PERCENT} %`);
    expect(worker).toContain(`advarsel under ${DISK_FREE_WARN_PERCENT} % ledig, feil under ${DISK_FREE_FAIL_PERCENT} %`);
    expect(DISK_PROBE_EVERY_MS).toBe(5 * 60_000);
    expect(DISK_PROBE_TIMEOUT_MS).toBe(2_000);
    expect(worker).toContain("hvert 5. minutt");
    expect(worker).toContain("frist 2 s per mål");
    expect(WORKER_DISK_MAX_AGE_MS).toBe(15 * 60_000);
    expect(worker).toContain("eldre enn 15 minutter");
    for (const kind of WORKER_COUNTER_KINDS) expect(worker, kind).toContain(`\`${kind}\``);
    for (const role of WORKER_EXPECTED_ROLES) expect(worker, role).toContain(`\`${role}\``);
    // intervallet i runbooken er det oppstartskontrollen avviser utenfor (`interval_ms`), og diskmålene er maks 8 (`disk_targets_max`)
    expect(read("apps/api/src/worker-registry-wiring.ts")).toContain("disk_targets_max");
    expect(doc).toContain("(maks 8;");
  });

  it("sentrenes elementer runbooken nevner finnes i kontrollsenterkoden", () => {
    const workers = read("apps/api/src/control-center/workers.ts");
    for (const id of ["worker_heartbeats", "worker_heartbeat", "availability:", "disk:", "lingering:"]) expect(workers + read("apps/api/src/control-center/agent.ts") + read("apps/api/src/control-center/operations.ts"), id).toContain(id);
    const memory = read("apps/api/src/control-center/memory.ts");
    for (const id of ["data_route", "export_activity", "erase_activity"]) expect(memory, id).toContain(`"${id}"`);
    expect(read("apps/api/src/control-center/privacy.ts")).toContain("entry_point");
    const security = read("apps/api/src/control-center/security.ts");
    for (const id of ["secret_scan", "cloud_screen", "radar_quarantine"]) expect(security, id).toContain(`"${id}"`);
    for (const id of ["`data_route`", "`export_activity`", "`erase_activity`", "`entry_point`", "`secret_scan`", "`cloud_screen`", "`radar_quarantine`"]) expect(doc, id).toContain(id);
    // vinduet for eksport-/slettemålingen er kodens (30 døgn) og står slik i runbooken
    expect(MEMORY_DATA_WINDOW_DAYS).toBe(30);
    expect(doc).toContain(`siste ${MEMORY_DATA_WINDOW_DAYS} døgn`);
  });

  it("avgrensningene er sagt eksplisitt som PARTIAL/DEFERRED, og påstandene stemmer med koden (fiksrunde 1: B-I-2, B-I-3, B-I-4, B-I-5, A-I6, JX6-10, D3)", () => {
    const notWired = section(/^## Det som IKKE er koblet/m);
    const bullet = (start: string): string => {
      const line = notWired.split("\n").find((l) => l.startsWith(`- **${start}`));
      expect(line, `punktet «${start}» mangler`).toBeDefined();
      return line as string;
    };
    // (1) det slettingen IKKE fjerner: hver navngitt tabell står også i katalogen over det som beholdes (dokumentet lover ikke mer enn koden)
    const kept = bullet("Det slettingen IKKE fjerner");
    expect(kept).toContain("PARTIAL");
    expect(kept).toContain("DEFERRED");
    const retained = new Set(ERASURE_RETAINED.flatMap((r) => r.tables));
    for (const t of ["audit_events", "events", "approvals", "action_confirmations", "cost_events", "policy_decisions", "people", "tenants", "devices"]) {
      expect(kept, t).toContain(`\`${t}\``);
      expect(retained.has(t), `katalogen beholder ${t}`).toBe(true);
    }
    // (2) tenant-sletting er ikke gated av organisasjonens livssyklus eller legal hold: sletteruten leser ingen av delene, og legal hold er kun en attestert faktaverdi
    const gate = bullet("Tenant-sletting er ikke gated");
    expect(gate).toContain("DEFERRED");
    expect(gate).toContain("legal_hold_clear");
    expect(ORG_LIFECYCLE_FACTS as readonly string[]).toContain("legal_hold_clear");
    expect(gate).toContain("orgWriteGate");
    expect(read("modules/tool-gateway/src/gateway.ts")).toContain("orgWriteGate");
    for (const f of ["memory-data.ts", "memory-data-routes.ts"]) expect(read(`apps/api/src/${f}`), f).not.toMatch(/lifecycle|legal_hold/i);
    // (3) JX6-10: PARTIAL, og selvmodellen leser ikke registeret (kobles det senere, feller dette til runbooken er oppdatert)
    const jx = bullet("JX6-10");
    expect(jx).toContain("PARTIAL");
    expect(jx).toContain("self_state_refresh");
    expect(read("modules/executive/src/self-model/diagnosis.ts")).not.toMatch(/worker[-_]?registry/i);
    expect(read("config/program/components/ev.self-model.json")).toContain("JX6-10");
    // (4) nettverksmonterte stier kan henge (D3): runbooken, .env.example og koden sier det samme
    const worker = section(/^## Worker-register \(migrasjon 300\)/m);
    expect(worker).toContain("Nettverksmonterte stier kan henge");
    expect(worker).toContain("UV_THREADPOOL_SIZE");
    expect(worker).toContain("`probe_timeout`");
    expect(read(".env.example")).toContain("UV_THREADPOOL_SIZE");
    expect(read("apps/api/src/worker-registry-wiring.ts")).toContain("inFlight");
    // (5) eksportens grenser og manglende spørringstimeout (B-I-2, B-I-5, A-I6): PARTIAL, og påstandene følger koden (en endring i koden uten at runbooken følger med feller dette)
    const limits = bullet("Eksportens grenser");
    expect(limits).toContain("PARTIAL");
    for (const id of ["`memory_links`", "`erasure_tombstones`", "`memory_items.content`", "`statement_timeout`", "`export_in_progress`", "`erase_in_progress`"]) expect(limits, id).toContain(id);
    expect(mentionsNumber(limits, MEMORY_EXPORT_MAX_FIELD_CHARS)).toBe(true);
    expect(mentionsNumber(limits, MEMORY_EXPORT_MAX_TOTAL_CHARS)).toBe(true);
    const exporter = read("modules/memory/src/export-json.ts");
    // lenken tas med når EN ende er eget minne (den andre endens id kan følge med), og slettekvitteringene leses tenant-bredt utenfor person-omfanget
    expect(exporter).toContain("from_item_id IN (${OWN_ITEMS}) OR to_item_id IN (${OWN_ITEMS})");
    expect(exporter).toMatch(/personId === null \? TOMBSTONE_SECTION\.where\.all/);
    // tak + 1 leses før feltene kuttes i appen, og ingen del av eksport-/slettebanen setter en spørringstimeout
    expect(exporter).toContain("cap + 1");
    for (const f of ["modules/memory/src/export-json.ts", "apps/api/src/memory-data.ts", "apps/api/src/memory-data-routes.ts", "modules/erasure/src/erasure-service.ts", "modules/erasure/src/memory-data-plan.ts"]) {
      expect(read(f), `${f} setter en spørringstimeout: oppdater runbooken (punktet «Eksportens grenser»)`).not.toMatch(/statement_timeout|query_timeout/);
    }
  });
});

describe("C: flyttesten", () => {
  const flow = read("apps/api/test/wph3-flow-composition.test.ts");

  it("hver flyt F0-F9 i runbooken finnes som `describe(\"F<n>:\")` i flyttesten, og omvendt", () => {
    const table = section(/^## Flyttest/m);
    const inDoc = [...table.matchAll(/^\| (F\d) \|/gm)].map((m) => m[1] as string).sort();
    const inTest = [...flow.matchAll(/^describe\("(F\d):/gm)].map((m) => m[1] as string).sort();
    expect(inDoc).toEqual(["F0", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9"]);
    expect(inTest).toEqual(inDoc);
  });

  it("antall tester runbooken oppgir er flyttestens antall, og den starter de EKTE prosessene bak flaggene", () => {
    const claimed = /`apps\/api\/test\/wph3-flow-composition\.test\.ts` \((\d+) tester/.exec(doc);
    expect(claimed, "oppgitt antall tester mangler").not.toBeNull();
    const actual = [...flow.matchAll(/^ {2}it\(/gm)].length;
    expect(Number(claimed?.[1])).toBe(actual);
    expect(doc).toMatch(new RegExp(`\\(${actual} tester\\)`));
    expect(flow).toContain('"main.ts"');
    expect(flow).toContain('"worker-main.ts"');
    expect(flow).toContain("--experimental-transform-types");
    expect(flow).toContain(CONTROL_FEATURE_FLAGS.memoryErasure);
    expect(flow).toContain(WORKER_REGISTRY_FLAG);
    // «Det flyttesten IKKE beviser» er sagt rett ut, og funnene fra flyten er navngitt
    expect(doc).toContain("**Det flyttesten IKKE beviser:**");
    expect(doc).toContain("notifySecretScanRedactions");
    expect(read("modules/core/src/services/secret-scan-structured.ts")).toContain("notifySecretScanRedactions");
  });
});

describe("D: NAS-stegene", () => {
  const nas = section(/^## NAS-verifisering/m);

  it("er nummerert 1..13 uten hull, og eksport/sletting begrenses til en TEST-tenant med syntetiske data", () => {
    const numbers = [...nas.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    const step9 = /^9\. (.+)$/m.exec(nas)?.[1] ?? "";
    expect(step9).toContain("KUN mot en TEST-tenant");
    expect(step9).toContain("aldri produksjonsdata");
    expect(nas).toContain("**Forventet:**");
    expect(nas).toMatch(/\*\*forventet\*\* 401/);
    expect(nas).toMatch(/\*\*forventet\*\* 409 `confirmation_required`/);
    expect(nas).toMatch(/\*\*forventet\*\* 403/);
    expect(nas).toContain("Slå flagget AV og restart: ruten skal være 404 igjen.");
  });

  it("rollback beskriver begge flaggene, at sletting ikke kan angres, og at tabellene står urørt", () => {
    const rollback = section(/^## Rulle tilbake/m);
    expect(rollback).toContain("`JARVIS_WORKER_REGISTRY`");
    expect(rollback).toContain("`JARVIS_CONTROL_CENTER_MEMORY_ERASURE`");
    expect(rollback).toContain("kan IKKE angres");
    expect(rollback).toContain("forover-only");
    expect(rollback).toContain("DROP TRIGGER");
  });
});

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { GoogleDriveKnowledgeSource } from "../src/drive-source.ts";
import { EmailAttachmentKnowledgeSource } from "../src/email-attachment-source.ts";
import { FilesystemKnowledgeSource } from "../src/filesystem-source.ts";
import { GithubKnowledgeSource } from "../src/github-source.ts";
import { MeetingTranscriptKnowledgeSource } from "../src/meeting-transcript-source.ts";
import type { ImageInput, OcrProvider, VisionDescriptionProvider } from "../src/ocr-provider.ts";
import { ObsidianVaultKnowledgeSource } from "../src/obsidian-source.ts";
import type { KnowledgeRecord, KnowledgeSource, SkippedRecord } from "../src/source.ts";
import { KnowledgeSyncService, type SyncReport } from "../src/sync.ts";

/**
 * WP-UA2a pkt 7 (differensialtest): med synk-tilstanden AV (standard: `sync_state` utelatt) skal en synk være BYTE-LIK det den var før denne pakken - for ALLE seks kildetyper
 * (filesystem, github, google_drive, obsidian, meeting_transcript, email_attachment). Testen kjører samme scenario (opprett -> uendret -> endre + legg til -> slett) mot den ekte
 * `KnowledgeSyncService` og ekte embedded Postgres, og bevisene er av tre slag:
 *  1. HELE `SyncReport` sammenlignes med `toEqual` (ingen nye felt, ingen endrede tall) - forventningene er utledet for hånd og er kjørt mot grunnlinjen (`origin/main` 459a71ba) uten kodeendring.
 *  2. Setningene mot databasen: ingen nevner `knowledge_sync_state`, `source_version` eller en advisory-lås, og REKKEFØLGEN av setningstyper er lik grunnlinjens (gullet under er fanget fra 459a71ba;
 *     en ekstra eller manglende setning per post/runde feller testen). Kilden kalles alltid uten argumenter (`list()`), aldri med `known`.
 *  3. Etter alle rundene: `source_version` er NULL på hvert dokument og tabellen `knowledge_sync_state` har ingen rader.
 * Endres den vanlige synkveien bevisst senere (en annen pakke), oppdateres gullet med begrunnelse; en feil i dette «AV»-sporet er det denne testen finnes for å fange.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
/** Scenarioene bygges ved innlasting av filen, så mappen må finnes da. */
const base = mkdtempSync(join(tmpdir(), "jarvis-ua2a-off-"));

const T = "tenant-ua2a-off";
const identity: IdentityContext = { person_id: "person-ua2a-off", tenant_id: T, memory_space_id: "personal", session_id: "sess-ua2a-off", device_id: "dev-ua2a-off", channel: "api", auth_strength: "active" };
/** Sekunder siden epoch (nov. 2023): langt utenfor «racy»-vinduet. */
const OLD = 1_700_000_000;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-off-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_off LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_off");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','Off','person')`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_off", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Opptak av alle setninger mot databasen                                                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
const normalize = (sql: string): string => sql.replace(/\s+/g, " ").trim();
const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : String((arg as { text?: unknown } | undefined)?.text ?? ""));

/** En pool som logger hver setning (tekst, aldri verdier) før den sendes videre: `connect()`-klienter og `pool.query`. */
function recordingPool(real: pg.Pool, log: string[]): pg.Pool {
  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") return (...args: unknown[]) => { log.push(normalize(textOf(args[0]))); return (target.query as (...a: unknown[]) => unknown)(...args); };
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") return async () => wrapClient(await target.connect());
      if (prop === "query") return (...args: unknown[]) => { log.push(normalize(textOf(args[0]))); return (target.query as (...a: unknown[]) => unknown)(...args); };
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
}

/**
 * Setningstypene i synkveien, som én bokstav hver (prefikset av den normaliserte teksten, små bokstaver; en ukjent setning blir «?» og feller testen):
 * B = BEGIN, C = sett tenant/rom (set_config), S = SAVEPOINT, R = RELEASE SAVEPOINT, E = slå opp eksisterende dokument, F = sjekk slettefingeravtrykk (erasure_fingerprints), I = sett inn dokument, M = sett inn embedding,
 * N = «uendret»: oppdater synketidspunkt, P = endret innhold: oppdater dokumentet, T = tombstone-setningen, K = COMMIT, X = skjemasonde (én gang per tjenesteinstans ved første embedding-skriving).
 */
const STATEMENT_CODES: ReadonlyArray<readonly [string, string]> = [
  ["begin", "B"], ["select set_config(", "C"], ["savepoint knowledge_record", "S"], ["release savepoint knowledge_record", "R"], ["select knowledge_document_id,", "E"], ["select 1 from erasure_fingerprints", "F"],
  ["insert into knowledge_documents", "I"], ["insert into knowledge_embeddings", "M"], ["update knowledge_documents set title =", "N"], ["update knowledge_documents set content =", "P"],
  ["update knowledge_documents set deleted = true", "T"], ["commit", "K"], ["select exists (select 1 from information_schema", "X"]
];
const codeOf = (sql: string): string => STATEMENT_CODES.find(([prefix]) => sql.toLowerCase().startsWith(prefix))?.[1] ?? "?";

/**
 * Formen på en runde: `<før>|<én blokk per post, sortert>|<etter>#<antall skjemasonder>`. Postene sorteres fordi rekkefølgen kommer fra katalogvandringen (filsystemets egen rekkefølge, ikke sortert) og dermed varierer mellom maskiner;
 * innen hver post er rekkefølgen fast. Skjemasonden (X) står på ulik plass avhengig av hvilken post som skriver først, og telles derfor separat.
 */
function shapeOf(log: string[]): string {
  const letters = log.map(codeOf);
  const probes = letters.filter((l) => l === "X").length;
  const body = letters.filter((l) => l !== "X").join("");
  const first = body.indexOf("S");
  const last = body.lastIndexOf("R");
  const blocks = (body.slice(first, last + 1).match(/S[^SR]*R/g) ?? []).sort();
  return `${body.slice(0, first)}|${blocks.join("|")}|${body.slice(last + 1)}#${probes}`;
}

/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
/* Scenarioene                                                                                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ */
const R = (over: Partial<SyncReport>): SyncReport => ({ scanned: 0, created: 0, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0, ...over });

interface Round {
  /** Endrer kilden (filer, falsk leverandør) FØR runden. */
  mutate: () => Promise<void>;
  expected: SyncReport;
}
interface Scenario {
  name: string;
  source_type: string;
  instance: string;
  build: () => KnowledgeSource;
  rounds: Round[];
}

async function put(root: string, rel: string, text: string): Promise<void> {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await utimes(path, OLD, OLD);
}
const noop = async (): Promise<void> => undefined;

/** Filsystem og Obsidian: tre filer; runde 3 endrer én og legger til én; runde 4 sletter én. */
function fileScenario(kind: "filesystem" | "obsidian"): Scenario {
  const root = join(base, `${kind}-root`);
  const ext = "md";
  const instance = `off-${kind}`;
  return {
    name: kind, source_type: kind, instance,
    build: () => (kind === "filesystem" ? new FilesystemKnowledgeSource(root, instance) : new ObsidianVaultKnowledgeSource(root, instance)),
    rounds: [
      { mutate: async () => { await put(root, `a.${ext}`, "alfa notat om kaffe"); await put(root, `b.${ext}`, "bravo notat om te"); await put(root, `mappe/c.${ext}`, "charlie notat om melk"); }, expected: R({ scanned: 3, created: 3 }) },
      { mutate: noop, expected: R({ scanned: 3, unchanged: 3 }) },
      { mutate: async () => { await put(root, `b.${ext}`, "bravo notat om te og sukker"); await put(root, `d.${ext}`, "delta notat om honning"); }, expected: R({ scanned: 4, created: 1, updated: 1, unchanged: 2 }) },
      { mutate: async () => { await rm(join(root, `mappe/c.${ext}`)); }, expected: R({ scanned: 3, unchanged: 3, tombstoned: 1 }) }
    ]
  };
}

function transcriptScenario(): Scenario {
  const root = join(base, "transcripts");
  const instance = "off-transcript";
  return {
    name: "meeting_transcript", source_type: "meeting_transcript", instance,
    build: () => new MeetingTranscriptKnowledgeSource(root, instance),
    rounds: [
      { mutate: async () => { await put(root, "mote-en.txt", "Kari: Vi starter.\nOla: Budsjettet er godkjent."); await put(root, "mote-to.txt", "Kari: Neste uke.\nOla: Greit."); await put(root, "mote-tre.txt", "Ida: Ingen saker."); }, expected: R({ scanned: 3, created: 3 }) },
      { mutate: noop, expected: R({ scanned: 3, unchanged: 3 }) },
      { mutate: async () => { await put(root, "mote-to.txt", "Kari: Neste uke.\nOla: Greit, men flytt til torsdag."); await put(root, "mote-fire.txt", "Ida: Oppsummering."); }, expected: R({ scanned: 4, created: 1, updated: 1, unchanged: 2 }) },
      { mutate: async () => { await rm(join(root, "mote-tre.txt")); }, expected: R({ scanned: 3, unchanged: 3, tombstoned: 1 }) }
    ]
  };
}

function githubScenario(): Scenario {
  const instance = "off-github";
  const issues: Array<{ id: string; title: string }> = [{ id: "1", title: "Første sak" }, { id: "2", title: "Andre sak" }];
  const gateway = {
    execute: async (request: { tool_id: string; action: string }) => {
      if (request.tool_id !== "github") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "read_repo_meta") return { ok: true as const, data: { full_name: "eier/repo", description: "Et testrepo", updated_at: "2026-12-01T00:00:00Z", default_branch: "main" } as JsonValue };
      if (request.action === "read_issues") return { ok: true as const, data: { issues: issues.map((i) => ({ id: i.id, title: i.title, at: "2026-12-01T00:00:00Z", is_pr: "false", ci_failing: "false" })) } as JsonValue };
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  return {
    name: "github", source_type: "github", instance,
    build: () => new GithubKnowledgeSource(gateway, identity, "eier/repo", instance),
    rounds: [
      { mutate: noop, expected: R({ scanned: 3, created: 3 }) },
      { mutate: noop, expected: R({ scanned: 3, unchanged: 3 }) },
      { mutate: async () => { const first = issues[0]; if (first !== undefined) first.title = "Første sak (endret)"; issues.push({ id: "3", title: "Tredje sak" }); }, expected: R({ scanned: 4, created: 1, updated: 1, unchanged: 2 }) },
      { mutate: async () => { issues.splice(1, 1); }, expected: R({ scanned: 3, unchanged: 3, tombstoned: 1 }) }
    ]
  };
}

const DOC = "application/vnd.google-apps.document";
function driveScenario(): Scenario {
  const instance = "off-drive";
  interface F { id: string; name: string; mime: string; modified: string; size: string | null; content: string }
  const files: F[] = [
    { id: "d1", name: "A.txt", mime: "text/plain", modified: "2026-12-01T10:00:00.000Z", size: "11", content: "alfa tekst1" },
    { id: "d2", name: "B", mime: DOC, modified: "2026-12-01T11:00:00.000Z", size: null, content: "bravo dokument" },
    { id: "d3", name: "C.md", mime: "text/markdown", modified: "2026-12-01T12:00:00.000Z", size: "13", content: "charlie notat" }
  ];
  const gateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
      if (request.tool_id !== "drive") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "list_files") return { ok: true as const, data: { files: files.map((f) => ({ id: f.id, name: f.name, mime_type: f.mime, modified_at: f.modified, size_bytes: f.size })), next_page_token: null } as JsonValue };
      if (request.action === "read_document") {
        const file = files.find((f) => f.id === String(request.parameters["document_id"]));
        if (file === undefined) return { ok: false as const, reason: "tool_failed:drive_not_found" };
        return { ok: true as const, data: { content: file.content, content_type: String(request.parameters["mime_type"]) } as JsonValue };
      }
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  return {
    name: "google_drive", source_type: "google_drive", instance,
    build: () => new GoogleDriveKnowledgeSource(gateway, identity, { kind: "whole_drive" }, instance),
    rounds: [
      { mutate: noop, expected: R({ scanned: 3, created: 3 }) },
      { mutate: noop, expected: R({ scanned: 3, unchanged: 3 }) },
      {
        mutate: async () => {
          const second = files[1];
          if (second !== undefined) { second.modified = "2026-12-02T09:00:00.000Z"; second.content = "bravo dokument, endret"; }
          files.push({ id: "d4", name: "D.txt", mime: "text/plain", modified: "2026-12-02T10:00:00.000Z", size: "10", content: "delta tekst" });
        },
        expected: R({ scanned: 4, created: 1, updated: 1, unchanged: 2 })
      },
      { mutate: async () => { files.splice(2, 1); }, expected: R({ scanned: 3, unchanged: 3, tombstoned: 1 }) }
    ]
  };
}

function emailScenario(): Scenario {
  const instance = "off-email";
  interface A { attachment_id: string; filename: string; mime_type: string; size_bytes: number; text: string }
  interface M { id: string; body_text: string; attachments: A[] }
  const messages: M[] = [
    { id: "m1", body_text: "Hei, se vedlagt.", attachments: [{ attachment_id: "t1", filename: "notat.txt", mime_type: "text/plain", size_bytes: 19, text: "innholdet i notatet" }] },
    { id: "m2", body_text: "Bare tekst her.", attachments: [] }
  ];
  const gateway = {
    execute: async (request: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
      if (request.tool_id !== "email") return { ok: false as const, reason: "unexpected_tool" };
      if (request.action === "list_messages") {
        return {
          ok: true as const,
          data: {
            messages: messages.map((m) => ({
              id: m.id, thread: `thr-${m.id}`, from: "avsender@example.org", subject: `Emne ${m.id}`, at: "2026-12-01T10:00:00Z", body_text: m.body_text, account: "test",
              attachments: m.attachments.map((a) => ({ attachment_id: a.attachment_id, filename: a.filename, mime_type: a.mime_type, size_bytes: a.size_bytes }))
            }))
          } as JsonValue
        };
      }
      if (request.action === "read_attachment") {
        const found = messages.find((m) => m.id === String(request.parameters["message_id"]))?.attachments.find((a) => a.attachment_id === String(request.parameters["attachment_id"]));
        if (found === undefined) return { ok: false as const, reason: "tool_failed:gmail_not_found" };
        return { ok: true as const, data: { content_base64: Buffer.from(found.text).toString("base64"), size_bytes: found.size_bytes } as JsonValue };
      }
      return { ok: false as const, reason: "unexpected_action" };
    }
  } as unknown as ToolGateway;
  const ocr: OcrProvider & VisionDescriptionProvider = { transcribeText: async (_image: ImageInput) => "", describeImage: async (_image: ImageInput) => "" };
  const partial = { listing: "partial" as const };
  return {
    name: "email_attachment", source_type: "email_attachment", instance,
    build: () => new EmailAttachmentKnowledgeSource(gateway, identity, ocr, instance),
    rounds: [
      { mutate: noop, expected: R({ scanned: 3, created: 3, ...partial }) },
      { mutate: noop, expected: R({ scanned: 3, unchanged: 3, ...partial }) },
      {
        mutate: async () => {
          const attachment = messages[0]?.attachments[0];
          if (attachment !== undefined) { attachment.text = "innholdet i notatet er endret"; attachment.size_bytes = 29; }
          messages.push({ id: "m3", body_text: "En tredje melding.", attachments: [] });
        },
        expected: R({ scanned: 4, created: 1, updated: 1, unchanged: 2, ...partial })
      },
      { mutate: async () => { const first = messages[0]; if (first !== undefined) first.attachments = []; }, expected: R({ scanned: 3, unchanged: 3, tombstoned: 1, ...partial }) }
    ]
  };
}

/**
 * Gullet: formen på hver runde (se `shapeOf`), FANGET FRA GRUNNLINJEN `origin/main` 459a71ba ved å kjøre nøyaktig denne testfilen mot grunnlinjens `modules/knowledge/src` (testen besto uendret der, og opptakene fra grunnlinjen og fra denne grenen
 * var byte-like). Alle seks kildetyper går gjennom den samme `upsertOne`-veien og har derfor samme form: 1) tre nye dokumenter, 2) tre uendrede, 3) ett nytt + ett endret + to uendrede, 4) tre uendrede og én tombstone.
 */
const GOLDEN_SHAPES: readonly string[] = [
  "BC|SEFIMR|SEFIMR|SEFIMR|TK#1",
  "BC|SENR|SENR|SENR|TK#0",
  "BC|SEFIMR|SENR|SENR|SEPMR|TK#1",
  "BC|SENR|SENR|SENR|TK#0"
];

const ABSENT = /knowledge_sync_state|source_version|advisory|hashtextextended|pg_try_/i;

const scenarios: Scenario[] = [fileScenario("filesystem"), githubScenario(), driveScenario(), fileScenario("obsidian"), transcriptScenario(), emailScenario()];

describe("synk-tilstand AV: synken er byte-lik grunnlinjen for alle seks kildetyper", () => {
  for (const scenario of scenarios) {
    it(`${scenario.name}: opprett, uendret, endre + legg til, slett - samme rapport og samme setninger som før; ingen tilstand skrives`, async () => {
      const embedding = new LocalHashEmbedding();
      for (const [index, round] of scenario.rounds.entries()) {
        await round.mutate();
        const log: string[] = [];
        const lists: number[] = [];
        const inner = scenario.build();
        const spy: KnowledgeSource = {
          source_type: inner.source_type, source_instance_id: inner.source_instance_id,
          list: async (...args) => { lists.push(args.length); return inner.list(...args); }
        };
        const service = new KnowledgeSyncService(recordingPool(appPool, log), embedding);
        const report = await service.sync(identity, "personal", spy);
        expect(report, `${scenario.name} runde ${index + 1}`).toEqual(round.expected);
        expect(Object.keys(report).sort(), `${scenario.name} runde ${index + 1}: ingen nye felt`).toEqual(Object.keys(round.expected).sort());
        expect(lists, `${scenario.name} runde ${index + 1}: list() kalles uten argumenter`).toEqual([0]);
        expect(log.filter((sql) => ABSENT.test(sql)), `${scenario.name} runde ${index + 1}: ingen setning om tilstand, versjon eller lås`).toEqual([]);
        expect(shapeOf(log), `${scenario.name} runde ${index + 1}: setningene er de samme som på grunnlinjen`).toBe(GOLDEN_SHAPES[index]);
      }
      const stored = await adminPool.query("SELECT count(*)::int AS total, count(source_version)::int AS versions FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2", [T, scenario.instance]);
      expect(stored.rows[0]).toMatchObject({ versions: 0 });
      expect((stored.rows[0] as { total: number }).total).toBeGreaterThan(0);
      const stateRows = await adminPool.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1", [T]);
      expect((stateRows.rows[0] as { n: number }).n).toBe(0);
    }, 120_000);
  }

  it("selvtest: opptaket og formen feller en ekstra setning, en manglende setning og en ukjent setning (testen er ikke blind)", () => {
    const create = ["BEGIN", "SELECT set_config('jarvis.tenant_id', $1, true), set_config('x', $2, true)", "SAVEPOINT knowledge_record", "SELECT knowledge_document_id, content_hash FROM knowledge_documents", "SELECT 1 FROM erasure_fingerprints WHERE x",
      "INSERT INTO knowledge_documents (a)", "INSERT INTO knowledge_embeddings (a)", "SELECT EXISTS (SELECT 1 FROM information_schema.columns)", "RELEASE SAVEPOINT knowledge_record", "UPDATE knowledge_documents SET deleted = true", "COMMIT"];
    expect(shapeOf(create)).toBe("BC|SEFIMR|TK#1");
    expect(shapeOf([...create.slice(0, 5), "SELECT * FROM knowledge_sync_state", ...create.slice(5)])).toContain("?");
    expect(shapeOf([...create.slice(0, 5), "SELECT pg_try_advisory_xact_lock(1)", ...create.slice(5)])).toContain("?");
    expect(shapeOf(create.filter((sql) => !sql.startsWith("SELECT 1 FROM erasure")))).not.toBe(shapeOf(create));
    expect(ABSENT.test("SELECT source_version FROM knowledge_documents")).toBe(true);
    expect(ABSENT.test("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 8300310))")).toBe(true);
    expect(ABSENT.test("INSERT INTO knowledge_sync_state (tenant_id)")).toBe(true);
    expect(ABSENT.test("SELECT knowledge_document_id, content_hash FROM knowledge_documents")).toBe(false);
  });
});

/**
 * Poster kilden hopper over (`skipped`). De seks kildene over hopper aldri over noe i scenarioene sine, så differensialen dekket ikke skip-håndteringen i den vanlige veien: med tilstanden AV er en hoppet-over post beskyttet mot tombstone og telt i rapporten
 * PRESIS som før pakken, uansett årsak. Årsaken (forbigående eller deterministisk) avgjør bare om en markør eller et målepunkt får flyttes, og slike finnes ikke med tilstanden AV.
 * Samme form som over, mot en liten skriptet kilde (ingen filer, ingen leverandør). Runde 1 oppretter a, b og c; runde 2 hopper over c med en forbigående årsak (RATE_LIMIT); runde 3 hopper over c med en deterministisk årsak (UNSUPPORTED_CONTENT);
 * runde 4 lar c mangle (ekte sletting). Forventningene og setningsformene er kjørt mot grunnlinjen (a35a6223, før fiksrunde 1) uten kodeendring.
 */
const SKIP_TYPE = "ua2a_off_skip";
const SKIP_INSTANCE = "off-skip";
const SKIP_ITEMS: ReadonlyArray<readonly [string, string]> = [["a", "alfa notat om kaffe"], ["b", "bravo notat om te"], ["c", "charlie notat om melk"]];

interface SkipRound {
  /** Postene kilden lister (med innhold) denne runden. */
  present: readonly string[];
  /** Postene kilden hopper over denne runden (de listes ikke som poster). */
  skipped: SkippedRecord[];
  expected: SyncReport;
  /** Skal c være tombstonet etter runden? */
  c_deleted: boolean;
  /** Formen på setningene (se `shapeOf`), fanget fra grunnlinjen. */
  golden: string;
}
const SKIP_ROUNDS: readonly SkipRound[] = [
  { present: ["a", "b", "c"], skipped: [], expected: R({ scanned: 3, created: 3 }), c_deleted: false, golden: "BC|SEFIMR|SEFIMR|SEFIMR|TK#1" },
  { present: ["a", "b"], skipped: [{ external_id: "c", reason: "RATE_LIMIT" }], expected: R({ scanned: 2, unchanged: 2, skipped: 1 }), c_deleted: false, golden: "BC|SENR|SENR|TK#0" },
  { present: ["a", "b"], skipped: [{ external_id: "c", reason: "UNSUPPORTED_CONTENT" }], expected: R({ scanned: 2, unchanged: 2, skipped: 1 }), c_deleted: false, golden: "BC|SENR|SENR|TK#0" },
  { present: ["a", "b"], skipped: [], expected: R({ scanned: 2, unchanged: 2, tombstoned: 1 }), c_deleted: true, golden: "BC|SENR|SENR|TK#0" }
];

describe("synk-tilstand AV: poster kilden hopper over er beskyttet mot tombstone og telles som før", () => {
  it("opprett, hopp over (forbigående), hopp over (deterministisk), mangler: samme rapport og samme setninger som før, og c tombstones kun når den faktisk mangler", async () => {
    const embedding = new LocalHashEmbedding();
    const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
    for (const [index, round] of SKIP_ROUNDS.entries()) {
      const log: string[] = [];
      const lists: number[] = [];
      const source: KnowledgeSource = {
        source_type: SKIP_TYPE, source_instance_id: SKIP_INSTANCE,
        list: async (...args) => {
          lists.push(args.length);
          const records: KnowledgeRecord[] = SKIP_ITEMS.filter(([id]) => round.present.includes(id)).map(([id, content]) => ({
            source_type: SKIP_TYPE, source_instance_id: SKIP_INSTANCE, external_id: id, canonical_uri: `test://${SKIP_INSTANCE}/${id}`, title: id, content, content_type: "text/plain", content_hash: sha(content), modified_at: null, metadata: {}
          }));
          return { records, skipped: round.skipped };
        }
      };
      const service = new KnowledgeSyncService(recordingPool(appPool, log), embedding);
      const report = await service.sync(identity, "personal", source);
      expect(report, `runde ${index + 1}`).toEqual(round.expected);
      expect(Object.keys(report).sort(), `runde ${index + 1}: ingen nye felt`).toEqual(Object.keys(round.expected).sort());
      expect(lists, `runde ${index + 1}: list() kalles uten argumenter`).toEqual([0]);
      expect(log.filter((sql) => ABSENT.test(sql)), `runde ${index + 1}: ingen setning om tilstand, versjon eller lås`).toEqual([]);
      expect(shapeOf(log), `runde ${index + 1}: setningene er de samme som på grunnlinjen`).toBe(round.golden);
      const stored = await adminPool.query("SELECT deleted FROM knowledge_documents WHERE tenant_id = $1 AND source_type = $2 AND source_instance_id = $3 AND external_id = 'c'", [T, SKIP_TYPE, SKIP_INSTANCE]);
      expect(stored.rows, `runde ${index + 1}: c er ${round.c_deleted ? "tombstonet" : "i live"}`).toEqual([{ deleted: round.c_deleted }]);
    }
    const versions = await adminPool.query("SELECT count(*)::int AS total, count(source_version)::int AS versions FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2", [T, SKIP_INSTANCE]);
    expect(versions.rows[0]).toEqual({ total: 3, versions: 0 });
    const stateRows = await adminPool.query("SELECT count(*)::int AS n FROM knowledge_sync_state WHERE tenant_id = $1", [T]);
    expect((stateRows.rows[0] as { n: number }).n).toBe(0);
  }, 120_000);
});

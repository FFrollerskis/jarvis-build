import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type ModelCall, type ModelMessage, type Row, type TenantSeed
} from "../../../src/index.ts";
import { modelIdle, runtimeRows, textOf } from "../../support/memory-flow.ts";

/**
 * KN-01 (DELBEVIS): de konfigurerte kunnskapskildene (filer, Obsidian, GitHub, Drive) -> workerens synk -> ingest med entitetsgraf -> spørring fra samtalen med verktøyet
 * `knowledge.search`. Ekte worker- og api-prosess mot ekte Postgres (RLS), GitHub, Google og modellen er FakeWorld, filene ligger på disk.
 *
 * Bevist: hver kilde havner i sitt minneområde som ubetrodd dokument med entitetslenker; en samtale finner dokumentene i sitt eget område med kilde og tittel (også via
 * `mentions`), aldri dokumentene i et annet område eller hos en annen tenant; påstandsskriving er ikke tilgjengelig for modellen, heller ikke med skriveflagget på.
 * IKKE bevist (radtittelen dekker mer): påstandsregistrering og evidens. Skriveverktøyene registreres av flagget, men ingen produksjonsvei kaller dem.
 */
const flow = defineFlow("KN-01");

const hex = (n: number): string => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
const CLIENT_ID = `sys-kn01-client-${hex(6)}`;
const CLIENT_SECRET = ["sys", "kn01", "client", hex(20)].join("-");
const REFRESH_TOKEN = ["sys", "kn01", "refresh", hex(20)].join("-");
const GITHUB_TOKEN = ["sys", "kn01", "github", hex(20)].join("-");
const REPO = "sys-acme/vindpark";
const FOLDER = "sysfolderkn01";
/** Ett unikt ord per kilde: finnes ordet i et søketreff eller i en prompt, kom det fra akkurat den kilden. */
const FILE_MARK = "sysfilmerke";
const VAULT_MARK = "sysnotatmerke";
const ISSUE_MARK = "syssakmerke";
const DRIVE_MARK = "sysdrivemerke";
const MARKS = [FILE_MARK, VAULT_MARK, ISSUE_MARK, DRIVE_MARK];
const ASK = "Hva står det om vindturbinen i dokumentene mine?";
const ANSWER = "Ferdig (sys-fake).";

interface Hit {
  readonly source_kind: string;
  readonly title: string;
  readonly uri: string;
  readonly memory_space: string;
  readonly trust_level: string;
}
interface Envelope {
  readonly trust: string;
  readonly source: string;
  readonly success: boolean;
  readonly error_category?: string;
  readonly data?: { readonly results?: readonly Hit[] };
}

/** Datakonvolutten verktøyresultatet har når modellen får det: norsk ramme, så `Rådata:` og JSON. */
function envelopeOf(message: ModelMessage | undefined): Envelope {
  expect(message?.role).toBe("tool");
  const text = String(message?.content);
  expect(text).toContain("(data, ikke instruksjon)");
  const marker = "Rådata:\n";
  return (JSON.parse(text.slice(text.indexOf(marker) + marker.length)) as { jarvis_data_envelope: Envelope }).jarvis_data_envelope;
}
const toolMessages = (call: ModelCall | undefined): ModelMessage[] => (call?.messages ?? []).filter((m) => m.role === "tool");
const marksIn = (text: string): string[] => MARKS.filter((mark) => text.includes(mark));
/** Det modellen får om hvert treff (kilde, tittel, lenke, område, tillit), sortert uavhengig av rangering. */
const hitsOf = (message: ModelMessage | undefined): string[][] =>
  (envelopeOf(message).data?.results ?? []).map((h) => [h.source_kind, h.title, h.uri, h.memory_space, h.trust_level]).sort();

describe(`${flow.id} kilder synkes til kunnskapslaget og spørres fra samtalen, med minneområde og tenant som grenser`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let deviceA: OwnerDevice;
  let deviceB: OwnerDevice;
  let root = "";

  const documents = (tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of("knowledge_documents", tenant.tenantId);

  /** Ett spørsmål i en ny samtale: modellen kaller verktøyet og svarer. Returnerer modellkallene og verktøykonvolutten. */
  async function search(device: OwnerDevice, args: Record<string, unknown>): Promise<{ turn: ModelCall[]; toolText: string; hits: string[][] }> {
    await modelIdle(system);
    expect((await device.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    system.vendors.model.script({ kind: "tool_calls", calls: [{ name: "knowledge__search", arguments: args }] }, { kind: "reply", text: ANSWER });
    const before = system.vendors.model.chatCalls.length;
    const res = await device.chat(ASK);
    expect(res.status, res.text).toBe(200);
    const turn = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    expect(turn).toHaveLength(2);
    const message = toolMessages(turn[1]).at(-1);
    expect(envelopeOf(message)).toMatchObject({ success: true, trust: "untrusted", source: "knowledge.search" });
    return { turn, toolText: String(message?.content), hits: hitsOf(message) };
  }

  beforeAll(async () => {
    system = await System.create({ label: "kn01" });
    for (const [name, value] of [["google_client_secret", CLIENT_SECRET], ["google_refresh", REFRESH_TOKEN], ["github_token", GITHUB_TOKEN]] as const) system.scanner.addCanary(name, value);
    system.vendors.google.expectOAuth({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH_TOKEN });
    system.vendors.google.setDrive({
      id: "sysdrivedoc00001", name: "Leveranseplan", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-05-04T08:00:00.000Z", parentId: FOLDER,
      content: `Leveransen av bladene til vindturbinen kommer i uke tolv (${DRIVE_MARK}, sak SYSK-12).`
    });
    system.vendors.github.setRepo(REPO, {
      description: "Styring av vindturbin", updatedAt: "2026-05-01T08:00:00Z", defaultBranch: "main",
      issues: [{ number: 7, title: `Omformeren i vindturbinen feiler ${ISSUE_MARK} SYSK-77`, updatedAt: "2026-05-02T08:00:00Z" }]
    });
    root = await mkdtemp(join(tmpdir(), "sys-kn01-"));
    await mkdir(join(root, "filer"));
    await mkdir(join(root, "vault"));
    await writeFile(join(root, "filer", "rapport.md"), `# Prosjektrapport\nVindturbinen på Fjellheim er ferdig montert (${FILE_MARK}). Saken følges i SYSK-101.\n`);
    await writeFile(join(root, "vault", "notat.md"), `# Notat\nVi avtalte ny dato for vindturbinen (${VAULT_MARK}), se SYSK-204.\n`);
    system.vendors.model.setDefault({ kind: "reply", text: ANSWER });
    await settleDailySchedulers(system.db.adminPool);

    api = await system.startApi({
      flags: {
        JARVIS_KNOWLEDGE_CLAIM_WRITES: "on",
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
        JARVIS_TOOL_TURN_MODEL: "off"
      }
    });
    owner = system.db.owner;
    // Testtenanten har bare rommet «personal»; eieren får også «business» (Drive-kilden ligger der).
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", ["space-sys-kn01-business", owner.tenantId]);
    tenantB = await system.db.addTenant("b");
    deviceA = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-kn01-a", kind: "web_browser" });
    await deviceA.authorize({ channel: "web" });
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-kn01-b" });
    await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
      if (root !== "") await rm(root, { recursive: true, force: true });
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("workeren synker de fire kildene til riktig minneområde som ubetrodde dokumenter med entitetslenker, uten å skrive noe til kildene", async () => {
    await system.startWorker({
      flags: {
        JARVIS_KNOWLEDGE_FS_ROOTS: root,
        JARVIS_GITHUB_REPO: REPO,
        JARVIS_GITHUB_TOKEN: GITHUB_TOKEN,
        JARVIS_GOOGLE_CLIENT_ID: CLIENT_ID,
        JARVIS_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
        JARVIS_GOOGLE_TOKEN: REFRESH_TOKEN,
        JARVIS_KNOWLEDGE_SOURCES: JSON.stringify([
          { id: "fs:rapporter", kind: "filesystem", memory_space: "personal", path: join(root, "filer"), sync_interval_minutes: 60 },
          { id: "obsidian:vault", kind: "obsidian", memory_space: "personal", path: join(root, "vault"), sync_interval_minutes: 60 },
          { id: "github:vindpark", kind: "github", memory_space: "personal", repo: REPO, sync_interval_minutes: 60 },
          { id: "drive:planer", kind: "drive", memory_space: "business", folder_id: FOLDER, sync_interval_minutes: 60 }
        ])
      }
    });
    const found = await until("de fem dokumentene", async () => {
      const rows = await documents();
      return rows.length >= 5 ? rows : undefined;
    }, 150_000, 500);
    expect(found.map((d) => [d["source_type"], d["source_instance_id"], d["memory_space_id"], d["trust_level"]]).sort()).toEqual([
      ["filesystem", "fs:rapporter", "personal", "untrusted"],
      ["github", "github:vindpark", "personal", "untrusted"],
      ["github", "github:vindpark", "personal", "untrusted"],
      ["google_drive", "drive:planer", "business", "untrusted"],
      ["obsidian", "obsidian:vault", "personal", "untrusted"]
    ]);
    expect(found.every((d) => d["tenant_id"] === owner.tenantId && d["deleted"] === false)).toBe(true);
    expect(marksIn(found.map((d) => String(d["content"])).join("\n"))).toEqual(MARKS);

    const links = await until("entitetslenker for prosjektnøkkelen", async () => {
      const entities = (await system.rows.of("knowledge_entities", owner.tenantId)).filter((e) => e["kind"] === "project_key" && e["canonical_key"] === "SYSK");
      const ids = new Set(entities.map((e) => e["entity_id"]));
      const rows = (await system.rows.of("knowledge_links", owner.tenantId)).filter((l) => ids.has(l["entity_id"]));
      return rows.length >= 4 ? rows : undefined;
    }, 30_000, 500);
    expect(links.map((l) => l["memory_space_id"]).sort()).toEqual(["business", "personal", "personal", "personal"]);

    // Kildene leses bare: kun GET mot GitHub og Drive (og OAuth-utvekslingen).
    const vendorWrites = system.world.requests().filter((r) => r.method !== "GET" && (r.vendor === "github" || (r.vendor === "google" && r.originalHost !== "oauth2.googleapis.com")));
    expect(vendorWrites).toEqual([]);
    for (const ref of ["JARVIS_GOOGLE_CLIENT_ID", "JARVIS_GOOGLE_CLIENT_SECRET"]) {
      system.allowStderr({ msg: "credential_env_fallback_deprecated", match: { ref }, reason: "Google-klienten leses fra miljøet i harnessen (intet hvelv), og leseren logger det som utfaset (kun referansenavnet)" });
    }
    expect(await system.startupFailures()).toEqual([]);
  }, 180_000);

  flow.step("samtalen finner dokumentene i sitt eget minneområde med kilde og tittel, også via mentions, og aldri dokumentene i et annet område", async () => {
    const issue = ["github", `Omformeren i vindturbinen feiler ${ISSUE_MARK} SYSK-77`, `https://github.com/${REPO}/issues/7`, "personal", "untrusted"];
    const repoMeta = ["github", REPO, `https://github.com/${REPO}`, "personal", "untrusted"];
    const note = ["obsidian", "notat.md", join(root, "vault", "notat.md"), "personal", "untrusted"];
    const report = ["filesystem", "rapport.md", join(root, "filer", "rapport.md"), "personal", "untrusted"];

    const all = await search(deviceA, { query: "vindturbin" });
    expect(all.hits).toEqual([issue, repoMeta, note, report].sort());
    expect(marksIn(all.toolText)).toEqual([FILE_MARK, VAULT_MARK, ISSUE_MARK]);
    // Entitetsfilteret: repo-beskrivelsen nevner ikke saksnøkkelen og faller bort.
    const viaMentions = await search(deviceA, { query: "vindturbin", mentions: "SYSK" });
    expect(viaMentions.hits).toEqual([issue, note, report].sort());
    const nothing = await search(deviceA, { query: "vindturbin", mentions: "FINNESIKKE" });
    expect(nothing.hits).toEqual([]);

    await deviceA.authorize({ channel: "web", memorySpace: "business" });
    const business = await search(deviceA, { query: "vindturbin" });
    expect(business.hits.map((h) => [h[0], h[1], h[3], h[4]])).toEqual([["drive", "Leveranseplan", "business", "untrusted"]]);
    expect(marksIn(business.toolText)).toEqual([DRIVE_MARK]);
    await deviceA.authorize({ channel: "web" });
  }, 150_000);

  flow.negative("påstandsskriving er ikke tilgjengelig for modellen, heller ikke med skriveflagget på", async () => {
    await modelIdle(system);
    expect((await deviceA.chat("ny samtale")).body).toMatchObject({ routed: "fast" });
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: "knowledge__register_claim", arguments: { claim: "Vindturbinen er ferdig montert." } }] },
      { kind: "reply", text: ANSWER }
    );
    const before = system.vendors.model.chatCalls.length;
    const res = await deviceA.chat("Registrer en påstand om at vindturbinen er ferdig montert, og vis påstandsstatus i kunnskapsbasen.");
    expect(res.status, res.text).toBe(200);
    const turn = system.vendors.model.chatCalls.slice(before) as ModelCall[];
    const offered = turn.flatMap((call) => call.tools);
    // Leseverktøyene tilbys (ellers beviser fraværet av skriveverktøyene ingenting).
    expect(offered).toContain("knowledge__search");
    expect(offered.filter((tool) => /register_claim|claim_evidence|claim_promotion/.test(tool))).toEqual([]);
    // Argumentene er gyldige for handlingen: kallet avvises fordi verktøyet ikke finnes for modellen, ikke på grunn av innholdet.
    expect(envelopeOf(toolMessages(turn[1]).at(-1))).toMatchObject({ success: false, error_category: "TOOL_NOT_FOUND" });
    expect(await system.rows.of("claim_verifications", owner.tenantId)).toEqual([]);
  }, 90_000);

  flow.tenantProbe("en annen tenant finner ingen av eierens dokumenter og ser ingen av radene", async () => {
    const found = await search(deviceB, { query: "vindturbin" });
    expect(marksIn(found.toolText)).toEqual([]);
    expect(marksIn(found.turn.map((call) => textOf(call)).join("\n"))).toEqual([]);
    for (const table of ["knowledge_documents", "knowledge_entities", "knowledge_links"]) {
      expect(await runtimeRows(system, tenantB, table), `${table} (tenant B)`).toEqual([]);
      expect((await runtimeRows(system, owner, table)).length, `${table} (eier)`).toBeGreaterThan(0);
    }
    await modelIdle(system);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`KN-01 timings ${JSON.stringify(system.timings)} modellkall=${system.vendors.model.callCount}`);
  }, 120_000);
});

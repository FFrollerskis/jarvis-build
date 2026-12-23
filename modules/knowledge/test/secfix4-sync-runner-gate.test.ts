import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { LocalHashEmbedding } from "@jarvis/memory";
import { parseKnowledgeSources, type ConfiguredKnowledgeSource } from "../src/source-config.ts";
import { KnowledgeSyncRunner } from "../src/sync-runner.ts";

/**
 * WP-SECFIX4b: den valgfrie porten `shouldRun` på synk-løperen (worker-main kobler den til nødbremsen). Ingen database: poolen i testen kaster ved enhver bruk, og kilden hoppes over av `preflight` (som teller). Det som vises:
 *  - utelatt port = uendret atferd; stengt port (`false`, annet svar enn `true`, feil, synkron kast) = INGEN kilde starter, ingen databasetilgang, tidsplanen er urørt (fail closed);
 *  - porten spørres ÉN gang per tikk (ikke per kilde), og en kilde som er forfalt når porten åpner, startes på FØRSTE tikk etter åpningen (tar igjen uten omstart);
 *  - `runNow` følger samme port; modulen kjenner ikke bremsen (ingen import fra apps/api).
 */
let base = "";
let root = "";
const TENANT = "tenant-gate";
const identityFor = (source: ConfiguredKnowledgeSource): IdentityContext => ({
  person_id: "person-gate", tenant_id: TENANT, memory_space_id: source.memory_space, session_id: `sess-gate-${source.id}`, device_id: "dev-gate", channel: "api", auth_strength: "active"
});

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "jarvis-sfx4b-gate-")));
  root = join(base, "notater");
  await mkdir(root);
});

const configure = (ids: string[]): ConfiguredKnowledgeSource[] =>
  parseKnowledgeSources(JSON.stringify(ids.map((id) => ({ id, kind: "filesystem", memory_space: "personal", path: root }))), {
    tenant_id: TENANT, fs_roots: [base], google_account: "konto@example.invalid", github_repo: "eier/repo", github_unlocked: false
  });

/** En pool som aldri skal brukes av en lukket port: enhver tilgang telles (og kaster, som en utilgjengelig database). */
function countingPool(): { pool: pg.Pool; touched: { n: number } } {
  const touched = { n: 0 };
  const pool = new Proxy({}, { get: () => { touched.n += 1; throw new Error("pool_not_available"); } }) as unknown as pg.Pool;
  return { pool, touched };
}

function make(ids: string[], shouldRun?: () => Promise<boolean>) {
  const { pool, touched } = countingPool();
  const preflightCalls: string[] = [];
  const clock = { now: new Date("2026-12-01T12:00:00Z") };
  const sources = configure(ids);
  const runner = new KnowledgeSyncRunner({
    pool, embeddings: new LocalHashEmbedding(), sources, identityFor,
    buildSource: () => { throw new Error("buildSource skal ikke nås i denne testen"); },
    preflight: async (source) => { preflightCalls.push(source.id); return "test_hold"; },
    now: () => clock.now, log: () => undefined, tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0,
    ...(shouldRun !== undefined ? { shouldRun } : {})
  });
  runner.start(); // seeder tidsplanen (alle kilder forfalt nå); selve tidtakeren stoppes: testene kaller tick() direkte
  runner.stop();
  return { runner, preflightCalls, touched, clock };
}

describe("synk-løperen: valgfri port shouldRun", () => {
  it("utelatt port: uendret atferd (kilden startes på tikket)", async () => {
    const { runner, preflightCalls } = make(["kilde-a"]);
    await runner.tick();
    await runner.idle();
    expect(preflightCalls).toEqual(["kilde-a"]);
  });

  it("åpen port (true): kilden startes, og porten spørres én gang per tikk, ikke per kilde", async () => {
    let asked = 0;
    const { runner, preflightCalls } = make(["kilde-a", "kilde-b"], async () => { asked += 1; return true; });
    await runner.tick();
    await runner.idle();
    expect(preflightCalls.sort()).toEqual(["kilde-a", "kilde-b"]);
    expect(asked).toBe(1);
  });

  it("stengt port (false): ingen kilde starter, ingen databasetilgang, og tidsplanen er urørt", async () => {
    let asked = 0;
    const { runner, preflightCalls, touched } = make(["kilde-a", "kilde-b"], async () => { asked += 1; return false; });
    const before = JSON.stringify(runner.status());
    await runner.tick();
    await runner.tick();
    await runner.idle();
    expect(asked).toBe(2);
    expect(preflightCalls).toEqual([]);
    expect(touched.n).toBe(0);
    expect(JSON.stringify(runner.status())).toBe(before);
  });

  for (const [navn, gate] of [
    ["et svar som ikke er nøyaktig true (undefined)", async () => undefined as unknown as boolean],
    ["et svar som ikke er nøyaktig true (strengen «true»)", async () => "true" as unknown as boolean],
    ["et svar som ikke er nøyaktig true (1)", async () => 1 as unknown as boolean],
    ["et svar som ikke er nøyaktig true (null)", async () => null as unknown as boolean],
    ["en avvist port", async () => { throw new Error("gate_down"); }],
    ["en port som kaster synkront", () => { throw new Error("gate_sync_throw"); }]
  ] as const) {
    it(`fail closed: ${navn} starter ingen kilde og gir ingen ubehandlet avvisning`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        const { runner, preflightCalls, touched } = make(["kilde-a"], gate as () => Promise<boolean>);
        await runner.tick();
        await runner.idle();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(preflightCalls).toEqual([]);
        expect(touched.n).toBe(0);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }

  it("tar igjen uten omstart: en kilde som ble forfalt mens porten var stengt, startes på FØRSTE tikk etter at porten åpner", async () => {
    let open = false;
    const { runner, preflightCalls, clock } = make(["kilde-a"], async () => open);
    const dueBefore = runner.status()[0]?.next_due_at;
    for (let i = 0; i < 3; i += 1) {
      clock.now = new Date(clock.now.getTime() + 10 * 60_000); // 10 minutter per tikk, kilden er hele tiden forfalt
      await runner.tick();
    }
    await runner.idle();
    expect(preflightCalls).toEqual([]);
    expect(runner.status()[0]?.next_due_at).toBe(dueBefore); // tidsplanen ble ikke skjøvet mens porten var stengt
    open = true;
    await runner.tick();
    await runner.idle();
    expect(preflightCalls).toEqual(["kilde-a"]);
  });

  it("runNow følger samme port: stengt gir et hoppet utfall uten at kilden røres; åpen kjører", async () => {
    let open = false;
    const { runner, preflightCalls } = make(["kilde-a"], async () => open);
    expect(await runner.runNow("kilde-a")).toEqual({ status: "skipped", reason: "held_back" });
    expect(preflightCalls).toEqual([]);
    open = true;
    expect(await runner.runNow("kilde-a")).toEqual({ status: "skipped", reason: "test_hold" });
    expect(preflightCalls).toEqual(["kilde-a"]);
    expect(await runner.runNow("finnes-ikke")).toEqual({ status: "skipped", reason: "unknown_source" });
  });

  it("modulen kjenner ikke bremsen: ingen import fra apps/api eller bremsemodulen", async () => {
    const src = await readFile(new URL("../src/sync-runner.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+"[^"]*(apps\/api|kill-switch-brake)[^"]*"/);
    expect(src).not.toMatch(/@jarvis\/policy/);
  });
});

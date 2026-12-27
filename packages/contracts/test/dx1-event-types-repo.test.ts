import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EVENT_TYPE_REGISTRY, EventTypeRegistry, type EventTypeDefInput } from "../src/event-types.ts";

/**
 * WP-DX1a K4 (repo-test): hendelsestype-registeret og programindeksen (`config/program/components/*.json`) sier det samme.
 *  1. HVER `events_out` med status ≠ planned er registrert, med SAMME eier og SAMME skjemaversjon, og kontraktreferansen finnes på disk.
 *  2. HVER registrert type har en eier i indeksen (nøyaktig én skjerv deklarerer den som ikke-planlagt, og det er registerets eier).
 *  3. En type som kun er PLANLAGT i indeksen er IKKE registrert (ukjent type = avvist i v2 til en kontrakt finnes).
 *  4. Selvtest: sjekken er ikke vakuøs. Den feller syntetiske brudd (manglende registrering, feil eier, feil versjon, eierløs registrering, planlagt men registrert, to eiere).
 * Registeret leser aldri indeksen selv (det er rent); denne testen er koblingen.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const COMPONENTS_DIR = join(ROOT, "config", "program", "components");

interface EventOut {
  type: string;
  schema_version: string | null;
  status: "planned" | "contract_only" | "active";
  contract_ref: string | null;
}
interface Shard {
  component_id: string;
  events_out: EventOut[];
}

function loadShards(): Shard[] {
  return readdirSync(COMPONENTS_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(COMPONENTS_DIR, f), "utf8")) as Shard);
}

/** Alle avvik mellom registeret og en indeks (tom liste = de er enige). Ren: tar shardene som data, så selvtesten kan mate den med syntetiske brudd. */
function mismatches(shards: readonly Shard[], registry: EventTypeRegistry, fileExists: (path: string) => boolean): string[] {
  const problems: string[] = [];
  const declared = new Map<string, Array<{ owner: string; event: EventOut }>>();
  for (const shard of shards) {
    for (const event of shard.events_out) {
      if (event.status === "planned") continue;
      declared.set(event.type, [...(declared.get(event.type) ?? []), { owner: shard.component_id, event }]);
    }
  }
  for (const [type, entries] of declared) {
    if (entries.length > 1) problems.push(`multi_owner:${type}:${entries.map((e) => e.owner).sort().join(",")}`);
    for (const { owner, event } of entries) {
      const def = registry.get(type);
      if (def === undefined) {
        problems.push(`not_registered:${type}`);
        continue;
      }
      if (def.owner !== owner) problems.push(`owner_mismatch:${type}:${def.owner}!=${owner}`);
      if (def.payload_schema_version !== event.schema_version) problems.push(`version_mismatch:${type}:${def.payload_schema_version}!=${String(event.schema_version)}`);
      if (event.contract_ref === null || !fileExists(event.contract_ref)) problems.push(`contract_ref_missing:${type}`);
    }
  }
  for (const type of registry.types()) {
    if (!declared.has(type)) problems.push(`registered_without_index_owner:${type}`);
  }
  for (const shard of shards) {
    for (const event of shard.events_out) if (event.status === "planned" && registry.has(event.type)) problems.push(`planned_but_registered:${event.type}`);
  }
  return problems.sort();
}

describe("hendelsestype-registeret stemmer med programindeksen (config/program/components)", () => {
  const shards = loadShards();
  const fileExists = (p: string): boolean => existsSync(join(ROOT, p));

  it("selve indeksen er lest: skjerver finnes, og de fjorten ikke-planlagte hendelsestypene (de åtte eksisterende, de to DX1-eide App B-typene, OperationalGateChanged, CapabilityStateChanged, CommitmentClosed og ReminderMissed) er med", () => {
    expect(shards.length).toBeGreaterThan(50);
    const nonPlanned = shards.flatMap((s) => s.events_out.filter((e) => e.status !== "planned").map((e) => e.type)).sort();
    expect(nonPlanned).toEqual(
      [
        "CapabilityStateChanged",
        "CommitmentClosed",
        "CorrectionReceived",
        "OperationalGateChanged",
        "ReminderMissed",
        "TaskCompleted",
        "collaboration_contributions",
        "collaboration_result",
        "collaboration_role_assignment",
        "council_incomplete",
        "council_result",
        "council_round_1",
        "council_round_2",
        "council_round_3"
      ].sort()
    );
  });

  it("hver ikke-planlagt events_out er registrert med samme eier og samme skjemaversjon, hver registrert type har en eier i indeksen, og ingen planlagt type er registrert", () => {
    expect(mismatches(shards, EVENT_TYPE_REGISTRY, fileExists)).toEqual([]);
  });

  it("DX1-eide App B-typer: TaskCompleted og CorrectionReceived er eid av core.event-transport og står som contract_only med kontraktfilen som referanse", () => {
    const owner = shards.find((s) => s.component_id === "core.event-transport");
    expect(owner).toBeDefined();
    const events = Object.fromEntries((owner?.events_out ?? []).map((e) => [e.type, e]));
    for (const type of ["TaskCompleted", "CorrectionReceived"]) {
      expect(events[type], type).toMatchObject({ status: "contract_only", schema_version: "1.0.0", contract_ref: "packages/contracts/src/event-types.ts" });
      expect(EVENT_TYPE_REGISTRY.ownerOf(type), type).toBe("core.event-transport");
    }
  });

  it("alle åtte eksisterende typer er eid av core.model-gateway i både register og indeks, og typene er `legacy` (eldre rader leses som v2-visning)", () => {
    const gateway = shards.find((s) => s.component_id === "core.model-gateway");
    const types = (gateway?.events_out ?? []).filter((e) => /^(council|collaboration)_/.test(e.type)).map((e) => e.type);
    expect(types).toHaveLength(8);
    for (const type of types) {
      expect(EVENT_TYPE_REGISTRY.ownerOf(type), type).toBe("core.model-gateway");
      expect(EVENT_TYPE_REGISTRY.get(type)?.kind, type).toBe("legacy");
    }
  });

  it("SELVTEST (sjekken er ikke vakuøs): den feller syntetiske brudd mellom register og indeks", () => {
    const base = (): Shard[] => structuredClone(shards);
    const owned = (s: Shard[], id: string): Shard => s.find((x) => x.component_id === id) as Shard;

    // (a) en ikke-planlagt hendelse uten registrering
    const a = base();
    owned(a, "core.event-transport").events_out.push({ type: "BrandNewEvent", schema_version: "1.0.0", status: "contract_only", contract_ref: "packages/contracts/src/event-types.ts" });
    expect(mismatches(a, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["not_registered:BrandNewEvent"]);

    // (b) feil eier i indeksen
    const b = base();
    owned(b, "core.event-transport").events_out = owned(b, "core.event-transport").events_out.filter((e) => e.type !== "TaskCompleted");
    owned(b, "core.watchdog").events_out.push({ type: "TaskCompleted", schema_version: "1.0.0", status: "contract_only", contract_ref: "packages/contracts/src/event-types.ts" });
    expect(mismatches(b, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["owner_mismatch:TaskCompleted:core.event-transport!=core.watchdog"]);

    // (c) feil skjemaversjon i indeksen
    const c = base();
    (owned(c, "core.event-transport").events_out.find((e) => e.type === "TaskCompleted") as EventOut).schema_version = "9.9.9";
    expect(mismatches(c, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["version_mismatch:TaskCompleted:1.0.0!=9.9.9"]);

    // (d) en registrert type uten eier i indeksen (hendelsen er fjernet fra skjerven)
    const d = base();
    owned(d, "core.event-transport").events_out = owned(d, "core.event-transport").events_out.filter((e) => e.type !== "CorrectionReceived");
    expect(mismatches(d, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["registered_without_index_owner:CorrectionReceived"]);

    // (e) en type som er planlagt i indeksen, men registrert
    const e = base();
    owned(e, "core.event-transport").events_out = owned(e, "core.event-transport").events_out.filter((x) => x.type !== "TaskCompleted");
    owned(e, "jx.commitments").events_out.push({ type: "TaskCompleted", schema_version: null, status: "planned", contract_ref: null });
    expect(mismatches(e, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["planned_but_registered:TaskCompleted", "registered_without_index_owner:TaskCompleted"]);

    // (f) to eiere av samme ikke-planlagte type (skannerens event_multi_owner, her også fanget mot registeret)
    const f = base();
    owned(f, "core.watchdog").events_out.push({ type: "TaskCompleted", schema_version: "1.0.0", status: "contract_only", contract_ref: "packages/contracts/src/event-types.ts" });
    expect(mismatches(f, EVENT_TYPE_REGISTRY, fileExists).sort()).toEqual(["multi_owner:TaskCompleted:core.event-transport,core.watchdog", "owner_mismatch:TaskCompleted:core.event-transport!=core.watchdog"]);

    // (g) en kontraktreferanse som ikke finnes på disk
    const g = base();
    (owned(g, "core.event-transport").events_out.find((x) => x.type === "TaskCompleted") as EventOut).contract_ref = "packages/contracts/src/does-not-exist.ts";
    expect(mismatches(g, EVENT_TYPE_REGISTRY, fileExists)).toEqual(["contract_ref_missing:TaskCompleted"]);

    // (h) et annet register enn standard (en eksplisitt tom) feller ALT som er deklarert
    const empty = new EventTypeRegistry([] as EventTypeDefInput[]);
    expect(mismatches(shards, empty, fileExists).length).toBe(14);
  });

  // K4 er lukket: CI0 (`packages/contracts/src/learning-events.ts`, `CI_EVENT_CATALOG`) er flettet, og konformiteten TaskCompleted/CorrectionReceived mot konsument-minimum bevises i `packages/contracts/test/wpci0-conformance.test.ts`
  // (en utsatt `it.todo` her var ingen assertion og ble fjernet, L1).
});

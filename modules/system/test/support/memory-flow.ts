import { sleep, type ModelCall, type Row, type System, type TenantSeed } from "../../src/index.ts";

/**
 * Delte hjelpere for minne- og kunnskapsflytene (test/flows/memory). Ingen produksjonskode: kun lesing av databasen (som runtime-rollen der det gjelder
 * isolasjon) og av det FakeWorld faktisk mottok.
 */

export const ALL_MEMORY_SPACES = "personal,business,project,health,home,guest,shared";

const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

/** Rader slik runtime-rollen (NOBYPASSRLS) ser dem for én tenant, med alle minnerom: minnetabellene har også en minnerom-policy, så uten den ser rollen ingenting (en tom, falsk grønn kontroll). */
export function runtimeRows(system: System, tenant: TenantSeed, table: string): Promise<Row[]> {
  if (!TABLE.test(table)) throw new Error(`ugyldig_tabellnavn:${table}`);
  return system.db.asTenant(tenant.tenantId, async (client) => {
    await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [ALL_MEMORY_SPACES]);
    return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
  });
}

/** Modellkallene har vært uendret i `quietMs` (minneuttrekket kjører fire-and-forget etter svaret). Returnerer antallet. */
export async function modelIdle(system: System, quietMs = 1_500): Promise<number> {
  let last = -1;
  let stableSince = Date.now();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const now = system.vendors.model.callCount;
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= quietMs) {
      return now;
    }
    await sleep(100);
  }
  throw new Error(`modellkallene ble aldri stabile (siste: ${last})`);
}

export interface ScriptedCandidate {
  readonly type: string;
  readonly subject: string;
  readonly content: string;
  readonly confidence?: number;
  readonly keywords?: readonly string[];
  readonly importance?: number;
  /** Entiteter til grafen (kind: person, organisasjon, sted, prosjekt eller ting). */
  readonly entities?: ReadonlyArray<{ readonly kind: string; readonly name: string }>;
}

/** Modellsvaret uttrekket får (`response_format`): samme form som produksjonsskjemaet (alle felt satt). */
export function extractionReply(...candidates: readonly ScriptedCandidate[]): { kind: "reply"; text: string } {
  return {
    kind: "reply",
    text: JSON.stringify({
      candidates: candidates.map((c) => ({
        type: c.type, subject: c.subject, content: c.content, confidence: c.confidence ?? 0.9, keywords: [...(c.keywords ?? [])], importance: c.importance ?? 6,
        event_time: "", event_time_raw: "", op: "ADD", contradicts: false, entities: [...(c.entities ?? [])]
      }))
    })
  };
}

export const textOf = (call: ModelCall | undefined, role?: string): string =>
  (call?.messages ?? []).filter((m) => role === undefined || m.role === role).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

/** Minneblokken chatten la i systemprompten (fra overskriften «Relevant minne (med kilde):» og ut), tom streng når den ikke finnes. */
export function memoryBlock(call: ModelCall | undefined): string {
  const system = textOf(call, "system");
  const at = system.indexOf("Relevant minne (med kilde):");
  return at === -1 ? "" : system.slice(at);
}

/** Alt som faktisk gikk over tråden til en skyleverandør (kropp og sti), uansett modellkallets form. */
export function cloudWire(system: System): string {
  return system.world.requests("model").filter((r) => r.originalHost !== null).map((r) => `${String(r.originalHost)} ${r.path}\n${r.bodyText}`).join("\n");
}

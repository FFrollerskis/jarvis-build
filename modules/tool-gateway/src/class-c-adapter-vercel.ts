/**
 * WP-AUTH2b (D-41): klasse C-adapter for Vercel `upsert_env`. Bruker KUN den eksisterende lesehandlingen `vercel.list_env` (klasse A i samme verktøy) og feltene `VercelTransport` allerede returnerer
 * (`envs[]`: `id`, `key`, `type`, `target[]`, `updated_at`). Ingen ny leverandørantakelse utover de som D-388 allerede bygger på (endepunktene `GET /v9/projects/{id}/env` og `POST /v10/projects/{id}/env?upsert=true`).
 *
 * `vercel.upsert_env` (klasse C, idempotent hos leverandøren: `upsert=true`):
 *   - mål-/kapabilitetsbevis: prosjekt og nøkkel uten blanke/kontrolltegn, `value` er en streng, `target` (om oppgitt) er en ikke-tom delmengde av production/preview/development, `sensitive` (om oppgitt) er en boolsk;
 *   - preflight: miljøvariabellisten for prosjektet kan leses (et ukjent prosjekt gir `target_not_found`/lesefeil fra lesingen); at nøkkelen finnes fra før er kun en advarsel (`key_exists`: upsert overskriver);
 *   - etterkontroll: samme liste leses på nytt. Nøkkelen finnes, og dens samlede mål dekker de ønskede målene (`key.covers_requested`); ALLE ANDRE nøkler er uendret (antall og et avtrykk over sorterte `nøkkel|type|mål`-linjer:
 *     navnene på andre nøkler lagres ikke i bevis, kun avtrykket). Målmengden til selve nøkkelen er `tolerated`: leverandørens upsert-semantikk for en nøkkel med flere mål er ikke verifisert (flettes eller erstattes), og det
 *     relevante er dekningen, ikke en bestemt rest.
 *   - VERDIEN kan ikke leses tilbake (Vercel returnerer aldri verdier, ikke engang for `plain`): `unobservable: ["value"]`. Verdiktet `verified` betyr derfor «nøkkelen finnes med de ønskede målene og ingen annen nøkkel endret seg»,
 *     ALDRI «verdien er riktig» (`class_c.coverage.complete` er `false` i audit). Verdien lagres aldri i bevis.
 *   - rollback: MANUELL (forrige verdi kan ikke leses; en slett-handling for miljøvariabler er ikke registrert: DEFERRED). Planen sier om nøkkelen fantes fra før.
 * IKKE VERIFISERT mot ekte Vercel (kun mot fake-leverandør som følger de eksisterende svarformene): at `list_env` viser nøkkelen rett etter skrivingen (read-after-write; ett avgrenset readback-forsøk dekker kort forsinkelse), og at
 * `target` i listen er den samme mengden som ble sendt.
 */
import type { JsonValue } from "@jarvis/contracts";
import { textFingerprint, type ClassCAdapter, type ClassCReads, type ClassCSnapshot } from "./class-c-pipeline.ts";

type Obj = Record<string, JsonValue>;

const VERCEL_TARGETS: readonly string[] = ["production", "preview", "development"];

function asObject(value: JsonValue | null | undefined): Obj | null {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
}

/** Ikke-tom streng uten blanke og kontrolltegn, begrenset lengde. */
function isPlainToken(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  return true;
}

interface EnvEntry {
  key: string;
  type: string | null;
  target: string[];
  updated_at: string | null;
}

/** Tolker `list_env`-svaret strengt (samme form som transporten normaliserer); alt annet er `null` (ulesbart). */
function entriesOf(reads: ClassCReads, id: string): EnvEntry[] | null {
  const result = reads[id];
  if (result === undefined || !result.ok) return null;
  const envs = asObject(result.data)?.["envs"];
  if (!Array.isArray(envs)) return null;
  const entries: EnvEntry[] = [];
  for (const raw of envs) {
    const e = asObject(raw);
    if (e === null || typeof e["key"] !== "string" || !Array.isArray(e["target"]) || !e["target"].every((t) => typeof t === "string")) return null;
    entries.push({
      key: e["key"], type: typeof e["type"] === "string" ? e["type"] : null, target: e["target"] as string[], updated_at: typeof e["updated_at"] === "string" ? e["updated_at"] : null
    });
  }
  return entries;
}

/** Ønskede mål slik transporten tolker dem: utelatt = alle tre. */
function requestedTargets(p: Record<string, JsonValue>): string[] {
  return Array.isArray(p["target"]) ? ([...new Set(p["target"] as string[])].sort()) : [...VERCEL_TARGETS].sort();
}

const keyOf = (p: Record<string, JsonValue>): string => String(p["key"]);

function snapshotOf(p: Record<string, JsonValue>, reads: ClassCReads): ClassCSnapshot {
  const entries = entriesOf(reads, "env");
  if (entries === null) throw new Error("class_c_vercel_env_unreadable");
  const key = keyOf(p);
  const own = entries.filter((e) => e.key === key);
  const others = entries.filter((e) => e.key !== key);
  const targets = [...new Set(own.flatMap((e) => e.target))].sort();
  const wanted = requestedTargets(p);
  // Avtrykk over de ANDRE nøklene (navn, type, mål; aldri `updated_at`): navnene lagres ikke i bevis, men en endring av en annen nøkkel fanges.
  const lines = others.map((e) => `${e.key}|${e.type ?? ""}|${[...e.target].sort().join(",")}`).sort();
  return {
    state: {
      key: { present: own.length > 0, targets, covers_requested: wanted.every((t) => targets.includes(t)) },
      others: { count: others.length, digest: textFingerprint(lines.join("\n")) as unknown as Obj }
    },
    context: {
      key_name: key, requested_targets: wanted, entries_for_key: own.length,
      types: [...new Set(own.map((e) => e.type ?? "unknown"))].sort(),
      updated_at: own.map((e) => e.updated_at ?? "").filter((t) => t !== "").sort().pop() ?? null
    }
  };
}

const envRead = (p: Record<string, JsonValue>) => [{ id: "env", action: "list_env", parameters: { project: p["project"] ?? null } }];

export const vercelUpsertEnvAdapter: ClassCAdapter = {
  key: "vercel.upsert_env",
  unobservable: ["value"],
  // Selve målmengden til nøkkelen kan endre seg på leverandørens premisser (flett/erstatt); dekningen (`key.covers_requested`) er det som kreves.
  tolerated: ["key.targets"],

  validate(p) {
    if (!isPlainToken(p["project"], 200)) return "project_invalid";
    if (!isPlainToken(p["key"], 128)) return "key_invalid";
    if (typeof p["value"] !== "string") return "value_missing";
    if (p["target"] !== undefined && (!Array.isArray(p["target"]) || p["target"].length === 0 || !p["target"].every((t) => typeof t === "string" && VERCEL_TARGETS.includes(t)))) return "target_invalid";
    if (p["sensitive"] !== undefined && typeof p["sensitive"] !== "boolean") return "sensitive_invalid";
    return null;
  },

  before: {
    reads: envRead,
    judge(p, reads) {
      const entries = entriesOf(reads, "env");
      if (entries === null) return { block: "env_list_unreadable" };
      return { block: null, warnings: entries.some((e) => e.key === keyOf(p)) ? ["key_exists"] : [] };
    },
    snapshot: (p, reads) => snapshotOf(p, reads)
  },

  after: {
    reads: envRead,
    snapshot: (p, _mutation, reads) => snapshotOf(p, reads)
  },

  expect() {
    return [
      { path: "key.present", op: "equals", value: true },
      { path: "key.covers_requested", op: "equals", value: true },
      { path: "others.count", op: "unchanged" },
      { path: "others.digest", op: "unchanged" }
    ];
  },

  rollback(p, _mutation, before) {
    const key = keyOf(p);
    const own = asObject(before.state["key"]);
    if (own?.["present"] === true) {
      return {
        kind: "manual",
        steps: [],
        note: `Verdien til ${key} før endringen kan ikke leses (Vercel returnerer aldri verdier): gjenopprett den fra den opprinnelige kilden og kjør vercel.upsert_env på nytt.`
      };
    }
    return {
      kind: "manual",
      steps: [],
      note: `${key} fantes ikke før kallet: fjern den for målene ${requestedTargets(p).join(", ")} i Vercel-prosjektet (Jarvis har ingen handling for å slette miljøvariabler: DEFERRED).`
    };
  }
};

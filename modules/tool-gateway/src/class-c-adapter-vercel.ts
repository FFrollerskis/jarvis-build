/**
 * WP-AUTH2b (D-41): klasse C-adapter for Vercel `upsert_env`. Bruker KUN den eksisterende lesehandlingen `vercel.list_env` (klasse A i samme verktøy) og feltene `VercelTransport` allerede returnerer
 * (`envs[]`: `id`, `key`, `type`, `target[]`, `updated_at`). Ingen ny leverandørantakelse utover de som D-388 allerede bygger på (endepunktene `GET /v9/projects/{id}/env` og `POST /v10/projects/{id}/env?upsert=true`).
 *
 * `vercel.upsert_env` (klasse C, idempotent hos leverandøren: `upsert=true`):
 *   - mål-/kapabilitetsbevis: prosjekt og nøkkel kun `A-Z a-z 0-9 _ . -` (aldri `.`/`..`: F6), `value` er en streng, `target` (om oppgitt) er en ikke-tom delmengde av production/preview/development, `sensitive` (om oppgitt) er en boolsk;
 *   - preflight: miljøvariabellisten for prosjektet kan leses (et ukjent prosjekt gir `target_not_found`/lesefeil fra lesingen); at nøkkelen finnes fra før er kun en advarsel (`key_exists`: upsert overskriver);
 *   - etterkontroll: samme liste leses på nytt. Nøkkelen finnes, og dens samlede mål dekker de ønskede målene (`key.covers_requested`); ALLE ANDRE nøkler er uendret (antall og et avtrykk over sorterte `nøkkel|type|mål`-linjer:
 *     navnene på andre nøkler lagres ikke i bevis, kun avtrykket). Målmengden til selve nøkkelen er `tolerated`: leverandørens upsert-semantikk for en nøkkel med flere mål er ikke verifisert (flettes eller erstattes), og det
 *     relevante er dekningen, ikke en bestemt rest.
 *   - VERDIEN kan ikke leses tilbake (Vercel returnerer aldri verdier, ikke engang for `plain`): `unobservable: ["value"]`. Verdiktet `verified` betyr derfor «nøkkelen finnes med de ønskede målene og ingen annen nøkkel endret seg»,
 *     ALDRI «verdien er riktig» (`class_c.coverage.complete` er `false` i audit). Verdien lagres aldri i bevis.
 *   - rollback: MANUELL (forrige verdi kan ikke leses; en slett-handling for miljøvariabler er ikke registrert: DEFERRED). Planen sier om nøkkelen fantes fra før.
 *   - fiksrunde 1 (F3 = B-F3 + A-I1): to nye bevisbare forhold, begge fra feltene listen allerede gir. (1) LAGRINGSTYPEN: `key.type_class` (`plain`/`protected`/`unknown`/`none` over oppføringene som gjelder de ønskede målene; verste tilfelle
 *     vinner) skal være `protected` når verdien ikke ble bedt `plain` (standard), og `plain` ved `sensitive: false`: en hemmelighet kan ikke stå igjen som lesbar `plain` uten at verdiktet feller det. (2) EFFEKTEN på en EKSISTERENDE nøkkel:
 *     `key.updated_at` (seneste endringstidspunkt blant nøkkelens oppføringer) må ha endret seg, ellers er skrivingen ikke bevist (verdien kan ikke leses, og mål/type kan være like fra før: en uendret no-op er ikke lenger vakuøst `verified`);
 *     mangler tidspunktet FØR, er effekten `unobservable` (`updated_at_missing`: verdiktet `unverified`, aldri en stille suksess). En NY nøkkel trenger ikke tidspunktet (at nøkkelen finnes er beviset).
 * IKKE VERIFISERT mot ekte Vercel (kun mot fake-leverandør som følger de eksisterende svarformene): at `list_env` viser nøkkelen rett etter skrivingen (read-after-write; ett avgrenset readback-forsøk dekker kort forsinkelse), at
 * `target` i listen er den samme mengden som ble sendt, at lagringstypene i listen er `plain`/`encrypted`/`sensitive`/`secret` (og at `encrypted` er riktig type for en beskyttet verdi: transporten sender `encrypted` for `sensitive` ikke `false`),
 * og at leverandøren flytter `updatedAt` ved HVER upsert av en eksisterende nøkkel (også ved uendret verdi): flyttes det ikke, gir en vellykket no-op `mismatch` i `enforce`. Alle fire er Q-forslag i runbooken (verifiseres mot et sandbox-prosjekt).
 */
import type { JsonValue } from "@jarvis/contracts";
import { fitNote } from "./class-c-note.ts";
import { textFingerprint, type ClassCAdapter, type ClassCExpectation, type ClassCReads, type ClassCSnapshot } from "./class-c-pipeline.ts";

type Obj = Record<string, JsonValue>;

const VERCEL_TARGETS: readonly string[] = ["production", "preview", "development"];

function asObject(value: JsonValue | null | undefined): Obj | null {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null;
}

/** Vercel-prosjekt (id eller navn) og miljøvariabelnavn: kun `A-Z a-z 0-9 _ . -` (aldri skråstrek, prosent, spørsmålstegn, blanke, kontroll- eller DEL-tegn, bidi-/fullbreddetegn). */
const SAFE_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** F6 (B-F6 + A-I4): lukket tegnsett, begrenset lengde og aldri et dot-segment (`.`/`..`), som ville endret stien `/projects/{id}/env`. Transporten URL-koder i tillegg (dybdeforsvar). */
function isSafeName(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value !== "." && value !== ".." && SAFE_NAME_PATTERN.test(value);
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

/**
 * Lagringstypen slik listen viser den, i tre klasser: `plain` (lesbar i klartekst hos leverandøren), `protected` (`encrypted`/`sensitive`/`secret`) og `unknown` (alt annet: påstås aldri). IKKE VERIFISERT mot leverandørens
 * dokumentasjon at disse tre navnene er hele settet eller at `encrypted` er det en «sensitiv» verdi lagres som (se runbooken); kun at en verdi som ble bedt beskyttet ikke kan stå igjen som `plain`.
 */
type TypeClass = "plain" | "protected" | "unknown";

function typeClassOf(type: string | null): TypeClass {
  if (type === "plain") return "plain";
  return type === "encrypted" || type === "sensitive" || type === "secret" ? "protected" : "unknown";
}

/** Samlet klasse for oppføringene som gjelder de ønskede målene: ingen = `none`; én `plain` gjør det hele `plain` (verste tilfelle vinner), deretter `unknown`; ellers `protected`. */
function combinedTypeClass(entries: readonly EnvEntry[]): TypeClass | "none" {
  if (entries.length === 0) return "none";
  const classes = new Set(entries.map((e) => typeClassOf(e.type)));
  return classes.has("plain") ? "plain" : classes.has("unknown") ? "unknown" : "protected";
}

function snapshotOf(p: Record<string, JsonValue>, reads: ClassCReads): ClassCSnapshot {
  const entries = entriesOf(reads, "env");
  if (entries === null) throw new Error("class_c_vercel_env_unreadable");
  const key = keyOf(p);
  const own = entries.filter((e) => e.key === key);
  const others = entries.filter((e) => e.key !== key);
  const targets = [...new Set(own.flatMap((e) => e.target))].sort();
  const wanted = requestedTargets(p);
  const relevant = own.filter((e) => e.target.some((t) => wanted.includes(t)));
  // Avtrykk over de ANDRE nøklene (navn, type, mål; aldri `updated_at`): navnene lagres ikke i bevis, men en endring av en annen nøkkel fanges.
  const lines = others.map((e) => `${e.key}|${e.type ?? ""}|${[...e.target].sort().join(",")}`).sort();
  return {
    state: {
      key: {
        present: own.length > 0, targets, covers_requested: wanted.every((t) => targets.includes(t)),
        // F3: lagringstypen til oppføringene som gjelder de ønskede målene, og det seneste endringstidspunktet blant nøkkelens oppføringer (ISO-strenger sorterer kronologisk).
        type_class: combinedTypeClass(relevant),
        updated_at: own.map((e) => e.updated_at ?? "").filter((t) => t !== "").sort().pop() ?? null
      },
      others: { count: others.length, digest: textFingerprint(lines.join("\n")) as unknown as Obj }
    },
    context: {
      key_name: key, requested_targets: wanted, entries_for_key: own.length,
      types: [...new Set(own.map((e) => e.type ?? "unknown"))].sort()
    }
  };
}

const envRead = (p: Record<string, JsonValue>) => [{ id: "env", action: "list_env", parameters: { project: p["project"] ?? null } }];

export const vercelUpsertEnvAdapter: ClassCAdapter = {
  key: "vercel.upsert_env",
  unobservable: ["value"],
  // Selve målmengden til nøkkelen kan endre seg på leverandørens premisser (flett/erstatt); dekningen (`key.covers_requested`) er det som kreves. `key.updated_at` er tolerert for en NY nøkkel (fra ingen til et tidspunkt);
  // for en eksisterende nøkkel stiller `expect` kravet `changed`.
  tolerated: ["key.targets", "key.updated_at"],

  validate(p) {
    if (!isSafeName(p["project"], 200)) return "project_invalid";
    if (!isSafeName(p["key"], 128)) return "key_invalid";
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

  expect(p, _mutation, before) {
    const was = asObject(before.state["key"]);
    const expectations: ClassCExpectation[] = [
      { path: "key.present", op: "equals", value: true },
      { path: "key.covers_requested", op: "equals", value: true },
      // F3: en verdi som ikke ble bedt `plain` (standard) skal ikke kunne stå igjen som `plain`; en uttrykkelig `sensitive: false` skal være `plain`.
      { path: "key.type_class", op: "equals", value: p["sensitive"] === false ? "plain" : "protected" },
      { path: "others.count", op: "unchanged" },
      { path: "others.digest", op: "unchanged" }
    ];
    // F3: en nøkkel som fantes fra før er kun bevist skrevet hvis endringstidspunktet flyttet seg (verdien kan ikke leses, og mål/type kan være like fra før); uten et tidspunkt FØR kan det ikke observeres.
    if (was?.["present"] === true) expectations.push(typeof was["updated_at"] === "string" ? { path: "key.updated_at", op: "changed" } : { path: "key.updated_at", op: "unobservable", reason: "updated_at_missing" });
    return expectations;
  },

  rollback(p, _mutation, before) {
    const key = keyOf(p);
    const own = asObject(before.state["key"]);
    // F-5: anvisningen står først og er lik i begge utgavene; nøkkelnavnet (inntil 128 tegn) tas bare med når notatet fortsatt er under sladdegrensen (`fitNote`), ellers kuttes anvisningen. Navnet står uansett i `context.key_name`.
    if (own?.["present"] === true) {
      const note = (name: string): string => `Gjenopprett verdien${name} fra den opprinnelige kilden og kjør vercel.upsert_env på nytt (forrige verdi kan ikke leses fra Vercel).`;
      return { kind: "manual", steps: [], note: fitNote(note(` til ${key}`), note("")) };
    }
    const note = (name: string): string => `Fjern ${name} (${requestedTargets(p).join(", ")}) i Vercel-prosjektet; den fantes ikke før. Jarvis har ingen slett-handling for miljøvariabler (DEFERRED).`;
    return { kind: "manual", steps: [], note: fitNote(note(key), note("nøkkelen")) };
  }
};

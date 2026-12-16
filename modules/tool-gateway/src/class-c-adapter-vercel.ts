/**
 * WP-AUTH2b (D-41): klasse C-adapter for Vercel `upsert_env`. Bruker KUN den eksisterende lesehandlingen `vercel.list_env` (klasse A i samme verktøy) og feltene `VercelTransport` returnerer
 * (`envs[]`: `id`, `key`, `type`, `visibility`, `target[]`, `updated_at`, og `partial`). Endepunktene (fiksrunde 3, dokumentasjonskontroll 2026-12-16): `GET /v10/projects/{idOrName}/env` (`filterProjectEnvs`) og
 * `POST /v10/projects/{idOrName}/env?upsert=true` (`createProjectEnv`).
 *
 * `vercel.upsert_env` (klasse C, idempotent hos leverandøren: `upsert=true`):
 *   - mål-/kapabilitetsbevis: prosjekt og nøkkel kun `A-Z a-z 0-9 _ . -` (aldri `.`/`..`: F6), `value` er en streng, `target` (om oppgitt) er en ikke-tom delmengde av production/preview/development, `sensitive` (om oppgitt) er en boolsk;
 *   - preflight: miljøvariabellisten for prosjektet kan leses og er FULLSTENDIG (et ukjent prosjekt gir `target_not_found`/lesefeil fra lesingen; en delvis liste gir `env_list_partial`, se under); at nøkkelen finnes fra før er kun en
 *     advarsel (`key_exists`: upsert overskriver);
 *   - etterkontroll: samme liste leses på nytt. Nøkkelen finnes, og dens samlede mål dekker de ønskede målene (`key.covers_requested`); ALLE ANDRE nøkler er uendret (antall og et avtrykk over sorterte `nøkkel|type|mål`-linjer:
 *     navnene på andre nøkler lagres ikke i bevis, kun avtrykket). Målmengden til selve nøkkelen er `tolerated`: leverandørens upsert-semantikk for en nøkkel med flere mål er ikke verifisert (flettes eller erstattes), og det
 *     relevante er dekningen, ikke en bestemt rest.
 *   - VERDIEN kan ikke leses tilbake: transporten leser aldri verdier (policy), selv om Vercel selv sender dem i listesvaret (`value` er et påkrevd felt i svaret, og en dekryptert verdi kan hentes med et eget endepunkt som ikke
 *     brukes for hemmeligheter). `unobservable: ["value"]`. Verdiktet `verified` betyr derfor «nøkkelen finnes med de ønskede målene og ingen annen nøkkel endret seg», ALDRI «verdien er riktig» (`class_c.coverage.complete` er `false`
 *     i audit). Verdien lagres aldri i bevis.
 *   - rollback: MANUELL (forrige verdi kan ikke leses; en slett-handling for miljøvariabler er ikke registrert: DEFERRED). Planen sier om nøkkelen fantes fra før.
 *   - fiksrunde 1 (F3 = B-F3 + A-I1): to bevisbare forhold, begge fra feltene listen allerede gir. (1) LAGRINGSTYPEN: `key.type_class` (over oppføringene som gjelder de ønskede målene) skal være `write_only` når verdien ikke ble bedt
 *     lesbar (standard), og `readable` ved `sensitive: false`: en hemmelighet kan ikke stå igjen som lesbar uten at verdiktet feller det. (2) EFFEKTEN på en EKSISTERENDE nøkkel: `key.updated_at` (seneste endringstidspunkt blant
 *     nøkkelens oppføringer) må ha endret seg, ellers er skrivingen ikke bevist (verdien kan ikke leses, og mål/type kan være like fra før: en uendret no-op er ikke lenger vakuøst `verified`); mangler tidspunktet FØR, er effekten
 *     `unobservable` (`updated_at_missing`: verdiktet `unverified`, aldri en stille suksess). En NY nøkkel trenger ikke tidspunktet (at nøkkelen finnes er beviset).
 *   - fiksrunde 3 (M1, dokumentasjonskontroll): `encrypted` er IKKE write-only. Vercels dokumentasjon (config-og-secret-siden, sist oppdatert 2026-08-28) sier at Config-verdier forblir lesbare etter lagring og at Secret-verdier er
 *     write-only, og at en lesbar Config settes med `type: encrypted` (eller `plain`). Typeklassene er derfor `write_only` (`sensitive`/`secret`), `readable` (`encrypted`/`plain`), `unknown` (alt annet, f.eks. `system`), `mixed` (oppføringer
 *     i ulike klasser for de ønskede målene) og `none`. Transporten sender `type: sensitive` for en hemmelighet. Oppgir leverandøren `visibility` (OpenAPI: «authoritative when set», eldre rader mangler feltet), må den SAMSVARE med typen
 *     (`secret` + `sensitive`/`secret` = write-only, `config` + `encrypted`/`plain` = lesbar); en motsigelse eller en ukjent verdi er `unknown`: en «beskyttet»-påstand uten dekning er den farlige retningen, en falsk `mismatch` er det ikke.
 *     En skriving som ga lesbar Config når en hemmelighet ble bedt, er et `mismatch` (aldri `verified`).
 *   - fiksrunde 3 (L2, paginering): listen er `partial` når Vercel antyder flere sider (`pagination.next` ikke eksplisitt `null`) eller skjuler produksjonsvariabler for tokenet (`hiddenProductionEnvCount` ikke eksplisitt `0`).
 *     Endepunktet dokumenterer ingen `limit`/`until`-parametere, så de andre sidene kan ikke leses, og en delvis liste kan ikke bevise at «alle andre nøkler er uendret». FØR skriving blokkerer derfor preflight (`env_list_partial`: ingenting
 *     skrives i `enforce`); ETTER skriving er verdiktet `unverified` (aldri `verified` over en del av listen, aldri `mismatch` fordi nøkkelen kan ligge på en side som ikke ble lest). DEFERRED: å lese flere sider når dokumentasjonen
 *     beskriver parameterne.
 * Kilder (lest 2026-12-16): https://vercel.com/docs/environment-variables/sensitive-environment-variables (Config/Secret, sist oppdatert 2026-08-28),
 * https://vercel.com/docs/rest-api/projects/retrieve-the-environment-variables-of-a-project-by-id-or-name (svarformer, `visibility`, `pagination`) og
 * https://vercel.com/docs/rest-api/projects/create-one-or-more-environment-variables (forespørselsskjema, `failed[]`). «Bekreftet mot dokumentasjonen» er IKKE `VERIFIED` (ingen ekte konto er brukt).
 * IKKE VERIFISERT mot ekte Vercel (kun mot fake-leverandør som følger de dokumenterte svarformene): at `list_env` viser nøkkelen rett etter skrivingen (read-after-write; ett avgrenset readback-forsøk dekker kort forsinkelse), at
 * `target` i listen er den samme mengden som ble sendt, at `type: sensitive` alene (uten `visibility`, som forespørselsskjemaet ikke har) gir en write-only verdi i listen, hva en ekte konto svarer på `sensitive` for et enkelt mål eller
 * for alle tre (team-regelen «Separate Production Secret Values» kan avvise standardmålene), og at leverandøren flytter `updatedAt` ved HVER upsert av en eksisterende nøkkel (også ved uendret verdi): flyttes det ikke, gir en
 * vellykket no-op `mismatch` i `enforce`. Alle er Q-forslag i runbooken (verifiseres mot et sandbox-prosjekt).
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
  /** Leverandørens `visibility` (`config`/`secret`) når den oppgis; eldre rader mangler feltet (`null`). */
  visibility: string | null;
  target: string[];
  updated_at: string | null;
}

interface EnvList {
  entries: EnvEntry[];
  /** `true` når listen er en DEL av variablene (flere sider, skjulte produksjonsvariabler) eller når feltet ikke er et uttrykkelig `false`; et felt som mangler (skriptede lister) regnes som fullstendig. */
  partial: boolean;
}

/** Tolker `list_env`-svaret strengt (samme form som transporten normaliserer); alt annet er `null` (ulesbart). */
function listOf(reads: ClassCReads, id: string): EnvList | null {
  const result = reads[id];
  if (result === undefined || !result.ok) return null;
  const data = asObject(result.data);
  const envs = data?.["envs"];
  if (data === null || !Array.isArray(envs)) return null;
  const entries: EnvEntry[] = [];
  for (const raw of envs) {
    const e = asObject(raw);
    if (e === null || typeof e["key"] !== "string" || !Array.isArray(e["target"]) || !e["target"].every((t) => typeof t === "string")) return null;
    entries.push({
      key: e["key"], type: typeof e["type"] === "string" ? e["type"] : null, visibility: typeof e["visibility"] === "string" ? e["visibility"] : null,
      target: e["target"] as string[], updated_at: typeof e["updated_at"] === "string" ? e["updated_at"] : null
    });
  }
  return { entries, partial: data["partial"] !== undefined && data["partial"] !== false };
}

/** Ønskede mål slik transporten tolker dem: utelatt = alle tre. */
function requestedTargets(p: Record<string, JsonValue>): string[] {
  return Array.isArray(p["target"]) ? ([...new Set(p["target"] as string[])].sort()) : [...VERCEL_TARGETS].sort();
}

const keyOf = (p: Record<string, JsonValue>): string => String(p["key"]);

/**
 * Lagringstypen slik listen viser den, i tre klasser: `write_only` (`sensitive`/`secret`: Secret, verdien kan ikke leses etter lagring), `readable` (`encrypted`/`plain`: Config, verdien forblir lesbar for medlemmer med tilgang)
 * og `unknown` (alt annet, inkludert `system` og en `visibility` som ikke samsvarer med typen: påstås aldri). `visibility` er «authoritative when set» i Vercels OpenAPI; vi krever i tillegg at typen samsvarer (se toppkommentaren).
 * IKKE VERIFISERT mot en ekte konto at disse navnene er hele settet leverandøren bruker.
 */
type TypeClass = "write_only" | "readable" | "unknown";

function typeClassOf(type: string | null, visibility: string | null): TypeClass {
  const byType: TypeClass = type === "sensitive" || type === "secret" ? "write_only" : type === "encrypted" || type === "plain" ? "readable" : "unknown";
  if (visibility === null) return byType;
  const byVisibility: TypeClass = visibility === "secret" ? "write_only" : visibility === "config" ? "readable" : "unknown";
  return byVisibility === byType ? byType : "unknown";
}

/** Samlet klasse for oppføringene som gjelder de ønskede målene: ingen = `none`; samme klasse overalt = den klassen; en blanding av klasser = `mixed` (verken `write_only` eller `readable` kan påstås). */
function combinedTypeClass(entries: readonly EnvEntry[]): TypeClass | "mixed" | "none" {
  if (entries.length === 0) return "none";
  const classes = new Set(entries.map((e) => typeClassOf(e.type, e.visibility)));
  return classes.size === 1 ? [...classes][0]! : "mixed";
}

/** `allowPartial`: kun `before.snapshot` (en delvis liste blokkeres av `judge` med en egen kode); etter skriving kan en delvis liste ikke brukes til noe verdikt og kaster (verdiktet blir `unverified`). */
function snapshotOf(p: Record<string, JsonValue>, reads: ClassCReads, allowPartial: boolean): ClassCSnapshot {
  const list = listOf(reads, "env");
  if (list === null) throw new Error("class_c_vercel_env_unreadable");
  if (list.partial && !allowPartial) throw new Error("class_c_vercel_env_partial");
  const entries = list.entries;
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
      types: [...new Set(own.map((e) => e.type ?? "unknown"))].sort(), visibilities: [...new Set(own.map((e) => e.visibility ?? "none"))].sort()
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
      const list = listOf(reads, "env");
      if (list === null) return { block: "env_list_unreadable" };
      // L2: en delvis liste kan ikke bevise «alle andre nøkler er uendret» (endepunktet kan ikke bla): ingenting skrives i `enforce`.
      if (list.partial) return { block: "env_list_partial" };
      return { block: null, warnings: list.entries.some((e) => e.key === keyOf(p)) ? ["key_exists"] : [] };
    },
    snapshot: (p, reads) => snapshotOf(p, reads, true)
  },

  after: {
    reads: envRead,
    snapshot: (p, _mutation, reads) => snapshotOf(p, reads, false)
  },

  expect(p, _mutation, before) {
    const was = asObject(before.state["key"]);
    const expectations: ClassCExpectation[] = [
      { path: "key.present", op: "equals", value: true },
      { path: "key.covers_requested", op: "equals", value: true },
      // F3 + M1: en verdi som ikke ble bedt lesbar (standard) skal stå igjen som write-only (`sensitive`/`secret`), aldri som lesbar Config (`encrypted`/`plain`); en uttrykkelig `sensitive: false` skal være lesbar.
      { path: "key.type_class", op: "equals", value: p["sensitive"] === false ? "readable" : "write_only" },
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

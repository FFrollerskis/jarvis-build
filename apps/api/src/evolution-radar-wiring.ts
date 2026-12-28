// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { createRadarCounterSink, createRadarReader, storeRadarDocuments } from "@jarvis/evolution-radar";
import type { RadarPersistence } from "./evolution-radar.ts";

/**
 * WP-EV3 punkt 9: KOBLINGEN av radarlageret (HF2 EV-3) i api-prosessen, KUN med `JARVIS_EV_RADAR_PERSIST=on` (eksakt). Flagget leses kun her.
 *
 * AV (usatt, tom streng eller `off`): `null`. Ingen lagring, ingen databasebruk, samme sveip og samme rapporttekst som uten pakken.
 * UKJENT verdi (`On`, `true`, `1`, en skrivefeil): api nekter å starte (kode 1), og meldingen bærer kun en fast kode, aldri verdien. PÅ uten `JARVIS_TENANT_ID`: api nekter å starte.
 *
 * Det som lagres er UBETRODD forskning under installasjonens eier-tenant: aldri instruksjoner, aldri autorisasjon, aldri lest av en modell. Ingen rute, ingen modellverktøy, ingen forslag og ingen endring i Policy Gateway.
 * Se docs/runbooks/WPEV3_RADAR.md.
 */
export const RADAR_PERSIST_FLAG = "JARVIS_EV_RADAR_PERSIST";

export type RadarPersistProblem = "ev3_radar_flag_invalid" | "ev3_radar_tenant_missing";

type Env = Readonly<Record<string, string | undefined>>;

/** Ren kontroll av miljøet. AV gir aldri et problem; kun eksakt `on` er PÅ. */
export function radarPersistProblems(env: Env, tenantId: string | undefined): RadarPersistProblem[] {
  const raw = env[RADAR_PERSIST_FLAG];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "on") return ["ev3_radar_flag_invalid"];
  return tenantId === undefined || tenantId.trim() === "" ? ["ev3_radar_tenant_missing"] : [];
}

export function createRadarPersistence(pool: pg.Pool, tenantId: string): RadarPersistence {
  const sink = createRadarCounterSink();
  const reader = createRadarReader(pool);
  return Object.freeze({
    tenantId,
    store: (documents, now) => storeRadarDocuments({ pool, tenantId, sink, now }, documents),
    counts: () => reader.counts(tenantId)
  } satisfies RadarPersistence);
}

/** Prosess-inngangen: en ugyldig konfigurasjon avslutter prosessen (kode 1) med faste koder - ingen stille delvis oppstart. */
export function radarPersistenceOrExit(env: Env, pool: pg.Pool, tenantId: string | undefined): RadarPersistence | null {
  const problems = radarPersistProblems(env, tenantId);
  if (problems.length > 0) {
    console.error(JSON.stringify({ msg: "ev3_radar_config_invalid_refusing_to_start", problems, hint: "JARVIS_EV_RADAR_PERSIST må være off eller on (on krever JARVIS_TENANT_ID og migrasjon 286, docs/runbooks/WPEV3_RADAR.md)" }));
    process.exit(1);
  }
  return env[RADAR_PERSIST_FLAG] === "on" && tenantId !== undefined ? createRadarPersistence(pool, tenantId) : null;
}

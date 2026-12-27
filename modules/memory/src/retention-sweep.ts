import type pg from "pg";
import { inOrgRuntime, listAllTenantIds, listSweepSpaces, orgRuntimeFailure, readErasureMark, sweepTargets, withTenantTransaction } from "@jarvis/core";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { withMemoryTransaction } from "./spaces.ts";
import type { ItemSensitivity, MemoryWriter } from "./memory-writer.ts";
import { excludedFromSummaries } from "./resensitize-sweep.ts";
import type { SummaryService } from "./summaries.ts";

/** Automatisk, tenant-uavhengig jobb - ALDRI en eierhandling. En dedikert,
 * lett-gjenkjennelig `person_id` unngår at revisjonssporet feilaktig
 * tilskriver en konsolidering til en faktisk person. */
const SYSTEM_PERSON_ID = "system-memory-retention";

function systemIdentity(tenantId: string, space: MemorySpace): IdentityContext {
  return {
    person_id: SYSTEM_PERSON_ID,
    tenant_id: tenantId,
    memory_space_id: space,
    session_id: "sess-memory-retention-sweep",
    device_id: "jarvis-core",
    channel: "api",
    auth_strength: "active"
  };
}

export interface MemoryRetentionSweepFailure {
  tenant_id: string;
  /** `"*"` når selve space-oppslaget for tenanten feilet (ikke ett enkelt space). */
  memory_space_id: string;
  error: string;
}

export interface MemoryRetentionSweepSummary {
  /** Antall (tenant, memory_space)-kombinasjoner der sveipet FULLFØRTE uten feil. */
  succeeded: number;
  /** Antall episodiske minner konsolidert per `"<tenant_id>:<space>"`. */
  consolidatedByTenant: Record<string, number>;
  failed: MemoryRetentionSweepFailure[];
}

interface EpisodicCandidate {
  memory_item_id: string;
  day: string;
}

async function findEpisodicCandidates(
  pool: pg.Pool,
  tenantId: string,
  space: MemorySpace,
  retentionDays: number
): Promise<EpisodicCandidate[]> {
  return withMemoryTransaction(pool, tenantId, [space], async (client) => {
    const result = await client.query<{ memory_item_id: string; day: string; subject: string; content: string; sensitivity: ItemSensitivity; keywords: string[] | null; previous: string[] | null }>(
      `SELECT m.memory_item_id, m.observed_at::date::text AS day, m.subject, m.content, m.sensitivity, m.keywords,
              (SELECT array_agg(p.subject || ' ' || p.content) FROM memory_versions p WHERE p.memory_item_id = m.memory_item_id) AS previous
       FROM memory_items m
       JOIN memory_sources ms ON ms.source_id = m.source_id
       WHERE m.tenant_id = $1 AND m.space = $2 AND m.status = 'active'
         AND m.type = 'episodic' AND ms.kind = 'conversation'
         AND m.observed_at < now() - ($3 || ' days')::interval
       ORDER BY day`,
      [tenantId, space, retentionDays]
    );
    // D-386: special (helse/finans) konsolideres ALDRI inn i et sammendrag (som ikke bærer sensitivitet) - de forblir egne items. WP-SECFIX5b: det gjelder også en eldre rad teksten viser er special, ellers ville den
    // blitt tatt bort uten å stå i sammendraget.
    return result.rows.filter((row) => !excludedFromSummaries(space, row)).map((row) => ({ memory_item_id: row.memory_item_id, day: row.day }));
  });
}

/**
 * D-286 (Tobias direkte i chat, "alle" - alle tre foreslåtte tilnærminger
 * til ubegrenset minnevekst): periodisk KONSOLIDERING av gamle EPISODISKE
 * samtale-minner - SAMME reboot-durable `DailyScheduler`-mekanisme/mønster
 * som `runLocationRetentionSweepForAllTenants`/`runHealthRetentionSweepForAllTenants`/
 * `runVisionRetentionSweepForAllTenants` (multi-space, som vision - bruker
 * derfor `listSweepSpaces` per tenant: rommene med `memory_spaces`-rad og
 * rommene uten rad der det ligger minner, ikke ett hardkodet space).
 *
 * BEVISST SNEVER SCOPE (KUN `type = 'episodic'`, KUN `source.kind =
 * 'conversation'`): `preference`/`decision`/`relation`/`semantic`/
 * `commitment`/`procedure`/`operational`/`project`-typer røres ALDRI av
 * dette sveipet - de representerer VARIGE fakta (identitet, relasjoner,
 * preferanser, beslutninger - PRESIST den typen minne D-283→D-285 beviste
 * faktisk fungerer, f.eks. "pappa heter Henrik") og skal IKKE
 * konsolideres/fjernes bare fordi de er gamle. KUN `episodic` (tidsbundne
 * hendelser, f.eks. "jeg dro til Oslo i går") er naturlig forgjengelig -
 * verdien i én spesifikk gammel hendelse avtar naturlig over tid, mens et
 * dagssammendrag (`SummaryService`, allerede bygget, men ALDRI koblet inn
 * FØR denne posten - se D-286 sitt funn) bevarer det vesentligste.
 *
 * Gjenbruker EKSISTERENDE, allerede testede skriveveier fremfor å finne opp
 * SQL på nytt: `SummaryService.generateDaily()` (kalt FØR originalene
 * fjernes fra 'active'-status - funksjonen leser kun 'active'-rader, så
 * rekkefølgen her er avgjørende for at sammendraget faktisk fanger opp
 * innholdet) og `MemoryWriter.invalidate()` (SAMME bitemporale, MYKE
 * slettevei enhetstestene allerede dekker - raden forblir i
 * `memory_versions`, ALDRI en hard DELETE - se D-286 sin dokumentasjon av
 * `forbid_mutation`-triggeren som uansett ville blokkert en hard DELETE).
 * Bruker en SYNTETISK system-identitet (ALDRI eierens egen) for
 * revisjonssporet - dette er en automatisk, tenant-uavhengig jobb, ikke en
 * eierhandling.
 *
 * Standard 60 dager (`JARVIS_MEMORY_RETENTION_DAYS` i main.ts sin
 * wiring) - bevisst romslig: dette er en engangsveis, myk konsolidering av
 * hverdagslig samtale-småprat forbi episodic-terskelen, ikke en aggressiv
 * sletting.
 */
export async function runMemoryRetentionSweepForAllTenants(
  pool: pg.Pool,
  writer: MemoryWriter,
  summaries: SummaryService,
  retentionDays = 60
): Promise<MemoryRetentionSweepSummary> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). Sveipet er et RETENSJONSSVEIP med modellkall (sammendrag FØR invalidering): en policy-ekskludert org (IKKE en feil)
  // får ingen konsolidering etter policy i dette sveipet - sammendraget kan ikke deles uten å endre semantikken.
  const tenantIds = await sweepTargets("memory-retention-sweep", () => listAllTenantIds(pool, 200));
  let succeeded = 0;
  const consolidatedByTenant: Record<string, number> = {};
  const failed: MemoryRetentionSweepFailure[] = [];

  for (const tenantId of tenantIds) {
    try {
      await inOrgRuntime("memory-retention-sweep", tenantId, async () => {
        let spaces: string[];
        try {
          spaces = await listSweepSpaces(pool, tenantId, ["memory_items"]);
        } catch (err) {
          const failure: MemoryRetentionSweepFailure = {
            tenant_id: tenantId,
            memory_space_id: "*",
            error: (err as Error).message.slice(0, 200)
          };
          failed.push(failure);
          console.error(JSON.stringify({ msg: "memory_retention_sweep_failed", ...failure }));
          return;
        }

        for (const space of spaces) {
          try {
            const identity = systemIdentity(tenantId, space as MemorySpace);
            const candidates = await findEpisodicCandidates(pool, tenantId, space as MemorySpace, retentionDays);
            // D-442: PER DAG - sammendraget for en dag genereres (LLM-kall) og dagens originaler fjernes umiddelbart etter. Feiler en senere dag eller en invalidering, er de
            // tidligere dagene ferdig konsolidert og er ikke lenger kandidater, så et nytt forsøk (DailyScheduler prøver på nytt ved feil) gjentar ikke LLM-kallene for dem.
            // Rekkefølgen sammendrag-FØR-invalidering er bevart innen hver dag (`generateDaily` leser kun 'active'-rader).
            const byDay = new Map<string, EpisodicCandidate[]>();
            for (const candidate of candidates) {
              const dayItems = byDay.get(candidate.day);
              if (dayItems) dayItems.push(candidate);
              else byDay.set(candidate.day, [candidate]);
            }
            for (const [day, dayItems] of byDay) {
              // Merket tas FØR sammendraget: fullføres en sletting underveis, invalideres ingenting (sammendraget kan være slettet, og minnene skal ikke gå tapt med det). Neste kjøring prøver på nytt.
              const erasureMark = await withTenantTransaction(pool, tenantId, (client) => readErasureMark(client, tenantId));
              await summaries.generateDaily(identity, space as MemorySpace, day);
              for (const candidate of dayItems) {
                await writer.invalidate(
                  identity,
                  space as MemorySpace,
                  candidate.memory_item_id,
                  "consolidated_into_daily_summary",
                  { erasureMark }
                );
              }
            }
            consolidatedByTenant[`${tenantId}:${space}`] = candidates.length;
            succeeded += 1;
          } catch (err) {
            // Én tenant/space sin konsolideringsfeil skal ALDRI velte resten av
            // sveipet (samme per-tenant/per-space-isolasjon som location/health/
            // vision) - men skal heller ALDRI forsvinne stille (D-227-disiplin).
            const failure: MemoryRetentionSweepFailure = {
              tenant_id: tenantId,
              memory_space_id: space,
              error: (err as Error).message.slice(0, 200)
            };
            failed.push(failure);
            console.error(JSON.stringify({ msg: "memory_retention_sweep_failed", ...failure }));
          }
        }
      });
    } catch (err) {
      // WP-MC9: kroppen over fanger sine egne feil, så hit kommer kun den typede runtime-feilen (`org_facts_unavailable`): bokføres som en FEIL i sammendraget. Alt annet kastes videre som før.
      const failure: MemoryRetentionSweepFailure = { tenant_id: tenantId, memory_space_id: "*", error: orgRuntimeFailure(err).message.slice(0, 200) };
      failed.push(failure);
      console.error(JSON.stringify({ msg: "memory_retention_sweep_failed", ...failure }));
    }
  }

  return { succeeded, consolidatedByTenant, failed };
}

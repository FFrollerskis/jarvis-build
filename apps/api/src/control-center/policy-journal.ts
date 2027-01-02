// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { clipUtf16Safe, redactForLog } from "@jarvis/core";
import { controlItem, controlSection, unknownControlSection, type ControlItem, type ControlSection } from "@jarvis/executive";
import { outwardDecisionReason, type Decision } from "@jarvis/policy";
import { tenantRead, toIso, type ControlCenterPool } from "./shared.ts";

/**
 * WP-WIRE1a: LESER av den varige policy-journalen (`policy_decisions`, migrasjon 108) til Autoritet-senteret. Journalen ble skrevet (med JARVIS_POLICY_AUDIT_SINK=db), men aldri lest.
 *
 * Kun den innloggede eierens egen tenant (tenant-RLS og eksplisitt filter) og kun LUKKEDE felter: tidspunkt, verktøy, handling, risikoklasse, avgjørelse, grunnkode, aktørtype og prosess. `person_id`, `session_id`, `task_id` og `trace_id`
 * SELEKTERES IKKE og kan derfor aldri nå visningen. All tekst redigeres og klippes her også (i tillegg til sluket og registeret over sentrene). Kobles kun med JARVIS_CONTROL_POLICY_JOURNAL=on OG sluk `db` (`register.ts`); uten begge finnes
 * hverken seksjonen eller spørringene. Lesing alene: journalen er informasjon og påvirker ingen avgjørelse.
 *
 * Journalen går ALDRI inn i et modellsvar: senteret bygger seksjonen kun for eierens signerte HTTP-rute (`ctx.ownerHttpResponse`). Og grunnkodene vises med SAMME grense som Policy Gateway bruker utad (`outwardDecisionReason`):
 * avslag fra authority v2 / klasse D v2 som grove koder, aldri den lagrede detaljkoden; kombinasjoner som da blir like slås sammen med summerte tellere.
 */
export const POLICY_JOURNAL_FLAG = "JARVIS_CONTROL_POLICY_JOURNAL";
export const POLICY_JOURNAL_MAX_DENIES = 20;
export const POLICY_JOURNAL_MAX_GROUPS = 40;
/** Øvre grense for rå kombinasjoner som hentes før sammenslåingen (flere lagrede detaljkoder kan gi én vist kombinasjon). */
const RAW_GROUPS_CAP = 1_000;

const SECTION_ID = "policy_journal";
const SECTION_TITLE = "Policy-journalen";
const SECTION_SOURCE = "policy_decisions (tenant-RLS; kun lukkede felter, aldri person, sesjon eller oppgave)";
const DAY_MS = 86_400_000;
const REASON_MAX = 120;
const NAME_MAX = 120;
const CLASSES: readonly string[] = ["A", "B", "C", "D", "unknown"];
const ACTOR_KINDS: readonly string[] = ["person", "system"];

export interface PolicyJournalCount { decision: Decision; reason: string; capability_class: string; count_24h: number; count_7d: number }
export interface PolicyJournalDeny { decided_at: string | null; tool_id: string; action: string; capability_class: string; reason: string; actor_kind: string; process: string | null }
export interface PolicyJournal {
  totals: { allow_24h: number; deny_24h: number; allow_7d: number; deny_7d: number };
  /** De vanligste kombinasjonene av avgjørelse, vist grunnkode og klasse siste 7 døgn (maks `POLICY_JOURNAL_MAX_GROUPS`). */
  groups: PolicyJournalCount[];
  groups_total: number;
  /** Nyeste avslag først (maks `POLICY_JOURNAL_MAX_DENIES`). */
  denies: PolicyJournalDeny[];
}

const text = (value: unknown, max: number): string => clipUtf16Safe(redactForLog(typeof value === "string" ? value : "", 1_000), max) || "ukjent";
const closed = (value: unknown, allowed: readonly string[]): string => (typeof value === "string" && allowed.includes(value) ? value : "ukjent");
const decisionOf = (value: unknown): Decision => (value === "ALLOW" ? "ALLOW" : "DENY");
const shownReason = (decision: Decision, value: unknown): string => text(outwardDecisionReason(decision, typeof value === "string" ? value : ""), REASON_MAX);

/** Rå databaserader → viste kombinasjoner: like kombinasjoner (etter grensen) slås sammen og tellerne summeres; vanligste først. */
function shownGroups(rows: ReadonlyArray<Record<string, unknown>>): PolicyJournalCount[] {
  const byKey = new Map<string, PolicyJournalCount>();
  for (const r of rows) {
    const decision = decisionOf(r["decision"]);
    const group: PolicyJournalCount = { decision, reason: shownReason(decision, r["reason"]), capability_class: closed(r["capability_class"], CLASSES), count_24h: Number(r["n24"] ?? 0), count_7d: Number(r["n7"] ?? 0) };
    const key = JSON.stringify([group.decision, group.reason, group.capability_class]);
    const seen = byKey.get(key);
    if (seen === undefined) byKey.set(key, group);
    else {
      seen.count_24h += group.count_24h;
      seen.count_7d += group.count_7d;
    }
  }
  return [...byKey.values()].sort((a, b) => b.count_7d - a.count_7d || b.count_24h - a.count_24h || a.decision.localeCompare(b.decision) || a.reason.localeCompare(b.reason) || a.capability_class.localeCompare(b.capability_class));
}

export async function readPolicyJournal(pool: ControlCenterPool, tenantId: string, nowMs: number): Promise<PolicyJournal> {
  const since24h = new Date(nowMs - DAY_MS);
  const since7d = new Date(nowMs - 7 * DAY_MS);
  const read = await tenantRead(pool, tenantId, async (query) => ({
    totals: await query(
      `SELECT decision, (count(*) FILTER (WHERE decided_at >= $2))::int AS n24, (count(*))::int AS n7 FROM policy_decisions WHERE tenant_id = $1 AND decided_at >= $3 GROUP BY decision`,
      [tenantId, since24h, since7d]
    ),
    groups: await query(
      `SELECT decision, reason, capability_class, (count(*) FILTER (WHERE decided_at >= $2))::int AS n24, (count(*))::int AS n7, (count(*) OVER ())::int AS groups_total
         FROM policy_decisions WHERE tenant_id = $1 AND decided_at >= $3
        GROUP BY decision, reason, capability_class ORDER BY n7 DESC, n24 DESC, decision, reason, capability_class LIMIT ${RAW_GROUPS_CAP}`,
      [tenantId, since24h, since7d]
    ),
    denies: await query(
      `SELECT decided_at, tool_id, action, capability_class, reason, actor_kind, process FROM policy_decisions WHERE tenant_id = $1 AND decision = 'DENY' ORDER BY decided_at DESC, decision_id LIMIT ${POLICY_JOURNAL_MAX_DENIES}`,
      [tenantId]
    )
  }));

  const totals = { allow_24h: 0, deny_24h: 0, allow_7d: 0, deny_7d: 0 };
  for (const r of read.totals) {
    const kind = r["decision"] === "ALLOW" ? "allow" : "deny";
    totals[`${kind}_24h`] = Number(r["n24"] ?? 0);
    totals[`${kind}_7d`] = Number(r["n7"] ?? 0);
  }
  const groups = shownGroups(read.groups);
  // Rå kombinasjoner utover taket er ikke hentet og telles med som egne: det riktige tallet kan være lavere, aldri høyere.
  const notFetched = Math.max(0, Number(read.groups[0]?.["groups_total"] ?? 0) - read.groups.length);
  return {
    totals,
    groups: groups.slice(0, POLICY_JOURNAL_MAX_GROUPS),
    groups_total: groups.length + notFetched,
    denies: read.denies.map((r) => ({
      decided_at: toIso(r["decided_at"]), tool_id: text(r["tool_id"], NAME_MAX), action: text(r["action"], NAME_MAX), capability_class: closed(r["capability_class"], CLASSES),
      reason: shownReason("DENY", r["reason"]), actor_kind: closed(r["actor_kind"], ACTOR_KINDS), process: r["process"] === null || r["process"] === undefined ? null : text(r["process"], 40)
    }))
  };
}

/** Seksjonen i Autoritet-senteret. Id-ene er løpenummer (aldri tekst fra databasen: id-er redigeres ikke av rapporten). Avslag er policyens normale virkemåte, så status er `OK`. */
export function policyJournalSection(journal: PolicyJournal, nowIso: string): ControlSection {
  const t = journal.totals;
  const items: ControlItem[] = [
    controlItem({
      id: "journal_totals", label: "Avgjørelser i journalen", status: "OK",
      detail_no: `Siste 24 t: ${t.allow_24h} tillatt og ${t.deny_24h} avslått. Siste 7 d: ${t.allow_7d} tillatt og ${t.deny_7d} avslått.`,
      facts: { allow_24h: t.allow_24h, deny_24h: t.deny_24h, allow_7d: t.allow_7d, deny_7d: t.deny_7d }
    }),
    ...journal.groups.map((g, i) => controlItem({
      id: `journal_group_${i + 1}`, label: `${g.decision === "ALLOW" ? "Tillatt" : "Avslått"}: ${g.reason} (klasse ${g.capability_class})`, status: "OK",
      detail_no: `${g.count_24h} siste 24 t, ${g.count_7d} siste 7 d.`,
      facts: { decision: g.decision, reason: g.reason, capability_class: g.capability_class, count_24h: g.count_24h, count_7d: g.count_7d }
    })),
    ...journal.denies.map((d, i) => controlItem({
      id: `journal_deny_${i + 1}`, label: `Avslag: ${d.tool_id}.${d.action}`, status: "OK", observed_at: d.decided_at,
      detail_no: `${d.decided_at ?? "ukjent tid"} · klasse ${d.capability_class} · ${d.reason} · ${d.actor_kind}${d.process === null ? "" : ` · ${d.process}`}`,
      facts: { decided_at: d.decided_at, tool_id: d.tool_id, action: d.action, capability_class: d.capability_class, reason: d.reason, actor_kind: d.actor_kind, process: d.process }
    }))
  ];
  const hidden = journal.groups_total - journal.groups.length;
  return controlSection({
    id: SECTION_ID, title_no: SECTION_TITLE, source: SECTION_SOURCE, observed_at: nowIso, items,
    summary_no: `Siste 24 t: ${t.allow_24h + t.deny_24h} avgjørelser (${t.deny_24h} avslag). Siste 7 d: ${t.allow_7d + t.deny_7d} (${t.deny_7d} avslag).${hidden > 0 ? ` ${hidden} sjeldnere ${hidden === 1 ? "grunnkombinasjon" : "grunnkombinasjoner"} vises ikke.` : ""} Avslag er normal virkemåte; kun metadata - aldri hvem som spurte eller innholdet. Journalen kan ha hull hvis sluket var under mottrykk.`
  });
}

export function policyJournalUnreadable(category: string): ControlSection {
  return unknownControlSection(SECTION_ID, SECTION_TITLE, SECTION_SOURCE, `journalen kunne ikke leses (${category})`);
}

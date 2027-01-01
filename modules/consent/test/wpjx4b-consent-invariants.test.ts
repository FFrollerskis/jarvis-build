import type pg from "pg";
import { describe, expect, it } from "vitest";
import { recordSplitRestrictions, resolveConsent } from "../src/merge-group.ts";

/**
 * WP-JX4b: invarianter for samtykke over merge-gruppen, over MANGE tilfeldige forløp (beslutninger, sammenslåinger, oppdelinger). Den EKTE `merge-group`-koden kjøres mot en liten, deterministisk etterlikning av
 * de fem spørringene den gjør (ukjent SQL feiler testen). SQL-en selv, RLS og tjenesten rundt dekkes mot ekte Postgres i `wpjx4b-consent-merge.test.ts`.
 *
 * Etter HVERT steg, for hver kontakt:
 *  - en sammenslåing gir aldri nytt samtykke og fjerner aldri en restriksjon,
 *  - et avslag, en tilbaketrekking eller en utløpt beslutning gir aldri samtykke,
 *  - uten aktive sammenslåinger svarer gruppereglene det samme som kontaktens egne rader (eldre kode etter en tilbakerulling).
 */
type State = "granted" | "denied" | "withdrawn" | "expired";
type Outcome = "ALLOWED" | "DENIED" | "UNKNOWN";

interface Row {
  decision_id: string; contact_id: string; purpose: string; state: string; evidence: unknown; expires_at: string | null;
  at: number; seq: number;
}
interface Merge { source: string; target: string; since: number; until: number | null }

class Memory {
  clock = 1_000;
  rows: Row[] = [];
  merges: Merge[] = [];

  /** Nyeste først, som databasen (`recorded_at DESC, seq DESC`). */
  latestFirst(contacts: readonly string[], purpose: string): Row[] {
    return this.rows.filter((r) => contacts.includes(r.contact_id) && r.purpose === purpose).sort((a, b) => b.at - a.at || b.seq - a.seq);
  }

  query = async (sql: string, params: unknown[]): Promise<{ rows: unknown[] }> => {
    if (sql.includes("business_merge_ledger")) {
      // Hele den sammenhengende historikken rundt kontakten.
      const contacts = new Set([params[1] as string]);
      const edges = new Set<Merge>();
      for (let grew = true; grew;) {
        grew = false;
        for (const merge of this.merges) {
          if (edges.has(merge) || !(contacts.has(merge.source) || contacts.has(merge.target))) continue;
          edges.add(merge); contacts.add(merge.source); contacts.add(merge.target); grew = true;
        }
      }
      return { rows: [...edges].map((m) => ({ source_id: m.source, target_id: m.target, since: String(m.since), until: m.until === null ? null : String(m.until) })) };
    }
    if (sql.includes("recorded_us")) return { rows: this.latestFirst(params[1] as string[], params[2] as string).map((r) => ({ ...r, recorded_us: String(r.at) })) };
    if (sql.includes("DISTINCT purpose")) {
      const contacts = params[1] as string[];
      return { rows: [...new Set(this.rows.filter((r) => contacts.includes(r.contact_id)).map((r) => r.purpose))].map((purpose) => ({ purpose })) };
    }
    if (sql.includes("INSERT INTO consent_decisions")) {
      const [decision_id, , , contact_id, purpose, state, , evidence] = params as string[];
      this.push({ decision_id: decision_id!, contact_id: contact_id!, purpose: purpose!, state: state!, evidence: JSON.parse(evidence!), expires_at: null });
      return { rows: [] };
    }
    if (sql.includes("LIMIT 1")) return { rows: this.latestFirst([params[1] as string], params[2] as string).slice(0, 1) };
    throw new Error(`ukjent spørring: ${sql}`);
  };

  get client(): pg.PoolClient { return this as unknown as pg.PoolClient; }

  push(row: Omit<Row, "at" | "seq">): void {
    this.clock += 1;
    this.rows.push({ ...row, at: this.clock, seq: this.rows.length + 1 });
  }
  record(contact: string, state: State): void {
    this.push({ decision_id: `d-${this.rows.length + 1}`, contact_id: contact, purpose: "tracking", state: state === "expired" ? "granted" : state, evidence: {}, expires_at: state === "expired" ? "2020-01-01T00:00:00Z" : null });
  }
  isMergedAway(contact: string): boolean { return this.merges.some((m) => m.source === contact && m.until === null); }
  merge(source: string, target: string): void { this.clock += 1; this.merges.push({ source, target, since: this.clock, until: null }); }
  async split(merge: Merge): Promise<void> {
    this.clock += 1;
    merge.until = this.clock;
    await recordSplitRestrictions(this.client, { tenant_id: "t", memory_space_id: "business", merge_id: "m", split_id: "s", contact_ids: [merge.source, merge.target], actor_person_id: "o" });
  }
}

const outcomeOf = (row: { state: string; expires_at: string | null } | null | undefined): Outcome =>
  row === null || row === undefined ? "UNKNOWN" : row.state === "granted" && (row.expires_at === null || Date.parse(row.expires_at) >= Date.now()) ? "ALLOWED" : "DENIED";

/** Deterministisk generator: samme frø gir samme forløp. */
function random(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

const SEQUENCES = 3_000;

describe("WP-JX4b: samtykkeinvarianter over tilfeldige forløp", () => {
  it.each([2, 3, 4])("%i kontakter", async (size) => {
    const violations: string[] = [];
    let copies = 0;
    for (let seed = 1; seed <= SEQUENCES && violations.length === 0; seed += 1) {
      const pick = random(seed * 31 + size);
      const memory = new Memory();
      const contacts = Array.from({ length: size }, (_, i) => `c${i}`);
      const log: string[] = [];
      const read = async (): Promise<Outcome[]> => {
        const out: Outcome[] = [];
        for (const contact of contacts) out.push(outcomeOf((await resolveConsent(memory.client, "t", contact, "tracking")).latest));
        return out;
      };
      let before = await read();
      for (let step = 6 + pick(13); step > 0; step -= 1) {
        const roots = contacts.filter((c) => !memory.isMergedAway(c));
        // Delbar: sammenslåingen er aktiv og målet er ikke slått sammen videre (da må det leddet deles opp først).
        const splittable = memory.merges.filter((m) => m.until === null && !memory.isMergedAway(m.target));
        const roll = pick(10);
        let kind: "merge" | "split" | "grant" | "refusal";
        if (roll < 4 && roots.length > 1) {
          const source = roots[pick(roots.length)]!;
          const others = roots.filter((c) => c !== source);
          const target = others[pick(others.length)]!;
          memory.merge(source, target);
          kind = "merge";
          log.push(`merge ${source}>${target}`);
        } else if (roll < 7 && splittable.length > 0) {
          const chosen = splittable[pick(splittable.length)]!;
          await memory.split(chosen);
          kind = "split";
          log.push(`split ${chosen.source}>${chosen.target}`);
        } else {
          const contact = contacts[pick(size)]!;
          const state = (["granted", "granted", "withdrawn", "denied", "expired"] as const)[pick(5)]!;
          memory.record(contact, state);
          kind = state === "granted" ? "grant" : "refusal";
          log.push(`${contact}=${state}`);
        }
        const after = await read();
        contacts.forEach((contact, i) => {
          const was = before[i]!;
          const is = after[i]!;
          const where = `frø ${seed}, ${contact}: ${log.join("; ")} (${was} -> ${is})`;
          if (kind === "merge" && is === "ALLOWED" && was !== "ALLOWED") violations.push(`sammenslåing ga samtykke, ${where}`);
          if (kind === "merge" && was === "DENIED" && is !== "DENIED") violations.push(`sammenslåing fjernet en restriksjon, ${where}`);
          if (kind === "refusal" && is === "ALLOWED" && was !== "ALLOWED") violations.push(`et avslag ga samtykke, ${where}`);
          if (memory.merges.every((m) => m.until !== null) && outcomeOf(memory.latestFirst([contact], "tracking")[0]) !== is) {
            violations.push(`uten aktive sammenslåinger: egne rader og gruppereglene er uenige, ${where}`);
          }
        });
        before = after;
      }
      copies += memory.rows.filter((r) => (r.evidence as { origin?: unknown }).origin === "crm_merge_split").length;
    }
    expect(violations.slice(0, 3)).toEqual([]);
    expect(copies, "forløpene må faktisk skrive oppdelingskopier").toBeGreaterThan(100);
  }, 120_000);
});

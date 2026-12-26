import type pg from "pg";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { ClaimVerificationService } from "@jarvis/knowledge";
import { LocalHashEmbedding } from "@jarvis/memory";

/**
 * WP-SECFIX19: en liten, SYNTETISK minne- og kunnskapsverden (ingen ekte personer, verter eller hemmeligheter). Hver rad er enten "åpen" (kan vises på alle kanaler) eller "beskyttet" (helse-rommet, merket `special`
 * eller vurdert slik av teksten), i alle lag som når en modell: minner, tidligere versjoner, lenker, kommende forpliktelser, ytringer, sammendrag, profil, forslag, dokumenter og påstander. Alt har ordet `kolibri`.
 */
export const T19 = "t-secfix19";
export const OWNER19 = "p-secfix19";
export const MARK19 = "kolibri";

export type Channel19 = IdentityContext["channel"];
/** Eierens egne flater (ser alt, uendret). */
export const OWNER_CHANNELS19: readonly Channel19[] = ["web", "desktop", "api", "mobile"];
/** Alle andre kanaler (får aldri beskyttede rader). */
export const OTHER_CHANNELS19: readonly Channel19[] = ["telegram", "voice", "watch", "slack", "discord", "twilio", "system"];

export function identityFor(channel: Channel19, space: MemorySpace = "personal", session = `s19-${channel}`): IdentityContext {
  return { person_id: OWNER19, tenant_id: T19, memory_space_id: space, session_id: session, device_id: "d19", channel, auth_strength: "active" };
}

interface Item {
  id: string;
  space: MemorySpace;
  type: string;
  subject: string;
  content: string;
  sensitivity: "normal" | "sensitive" | "special";
  importance: number;
  daysAgo: number;
  status?: "active" | "quarantined";
  conflict?: boolean;
  inDays?: number;
}

export const ITEMS19: readonly Item[] = [
  { id: "mi19-coffee", space: "personal", type: "preference", subject: "kaffe", content: "Eieren liker svart kaffe, kolibri.", sensitivity: "normal", importance: 9, daysAgo: 1 },
  { id: "mi19-client", space: "personal", type: "semantic", subject: "kunde", content: "Kunden Eksempel AS har kontrakt om kolibri-prosjektet.", sensitivity: "sensitive", importance: 8, daysAgo: 2 },
  { id: "mi19-meds", space: "personal", type: "semantic", subject: "nattvane", content: "Eieren tar medisin for søvnen, kolibri.", sensitivity: "special", importance: 7, daysAgo: 3 },
  // Lagret FØR ordforrådet kjente teksten: merket `normal`, men teksten er helse.
  { id: "mi19-stale", space: "personal", type: "semantic", subject: "vane", content: "Eieren har ADHD og en kolibri-rutine.", sensitivity: "normal", importance: 6, daysAgo: 4 },
  // Nåværende tekst er harmløs; en TIDLIGERE versjon er helse (vises som «tidligere: …»).
  { id: "mi19-history", space: "personal", type: "semantic", subject: "rutine", content: "Eieren trener på tirsdager, kolibri.", sensitivity: "normal", importance: 5, daysAgo: 5, conflict: true },
  { id: "mi19-press", space: "personal", type: "preference", subject: "kanne", content: "Eieren har en presskanne av stål.", sensitivity: "normal", importance: 4, daysAgo: 6 },
  { id: "mi19-linked", space: "personal", type: "semantic", subject: "kontrollnotat", content: "Notat om blodprøve etter kontrollen.", sensitivity: "special", importance: 3, daysAgo: 7 },
  { id: "mi19-health", space: "health", type: "semantic", subject: "time", content: "Time hos legen om søvn, kolibri.", sensitivity: "special", importance: 7, daysAgo: 2 },
  // Helse-rommet alene beskytter, også uten merke.
  { id: "mi19-health-plain", space: "health", type: "semantic", subject: "trening", content: "Generell note om trening, kolibri.", sensitivity: "normal", importance: 6, daysAgo: 3 },
  { id: "mi19-biz", space: "business", type: "semantic", subject: "møte", content: "Prosjektmøte på mandag, kolibri.", sensitivity: "normal", importance: 5, daysAgo: 2 },
  { id: "mi19-up-open", space: "personal", type: "commitment", subject: "planmøte", content: "Møte om prosjektplanen på kontoret.", sensitivity: "normal", importance: 8, daysAgo: 1, inDays: 2 },
  { id: "mi19-up-special", space: "personal", type: "commitment", subject: "samtaletime", content: "Time hos psykolog om kvelden.", sensitivity: "special", importance: 8, daysAgo: 1, inDays: 3 },
  { id: "mi19-up-stale", space: "personal", type: "commitment", subject: "oppfølging", content: "Ny blodprøve på fredag.", sensitivity: "normal", importance: 8, daysAgo: 1, inDays: 4 },
  { id: "mi19-prop-open", space: "personal", type: "preference", subject: "melk", content: "Eieren drikker kaffen uten melk, kolibri.", sensitivity: "normal", importance: 5, daysAgo: 1, status: "quarantined" },
  { id: "mi19-prop-special", space: "personal", type: "semantic", subject: "sparing", content: "Kontonummeret for sparing er notert, kolibri.", sensitivity: "special", importance: 5, daysAgo: 2, status: "quarantined" },
  { id: "mi19-prop-stale", space: "personal", type: "semantic", subject: "kur", content: "Eieren begynte på en ny medisin, kolibri.", sensitivity: "normal", importance: 5, daysAgo: 3, status: "quarantined" }
];

/** Den tidligere versjonen av `mi19-history` (beskyttet innhold) og gyldighetsvinduet i dager bakover. */
export const HISTORY_VERSION19 = { item: "mi19-history", content: "Eieren går til psykolog på tirsdager, kolibri.", fromDaysAgo: 20, toDaysAgo: 10 };

export const EPISODES19 = [
  { id: "ep19-coffee", space: "personal", content: "Jeg kjøpte kaffe til kontoret, kolibri.", sensitivity: "normal" },
  { id: "ep19-special", space: "personal", content: "Jeg har hatt hodepine i dag, kolibri.", sensitivity: "special" },
  { id: "ep19-stale", space: "personal", content: "Jeg tok blodprøve i går, kolibri.", sensitivity: "normal" },
  { id: "ep19-health", space: "health", content: "Jeg gikk en tur i skogen, kolibri.", sensitivity: "normal" }
] as const;

export const SUMMARIES19: ReadonlyArray<{ id: string; space: MemorySpace; key: string; content: string; evidence: string[] }> = [
  { id: "sum19-open", space: "personal", key: "2026-01-01", content: "Dagssammendrag: kaffe og kunde, kolibri.", evidence: ["mi19-coffee", "mi19-client"] },
  // Bygget på et `special`-minne, selv om teksten er harmløs.
  { id: "sum19-special-evidence", space: "personal", key: "2026-01-02", content: "Dagssammendrag: en rolig dag, kolibri.", evidence: ["mi19-meds"] },
  // Opphavet kan ikke utelukkes: ingen eller manglende kilder.
  { id: "sum19-no-evidence", space: "personal", key: "2026-01-03", content: "Dagssammendrag: uten kilder, kolibri.", evidence: [] },
  { id: "sum19-missing", space: "personal", key: "2026-01-04", content: "Dagssammendrag: kilden er borte, kolibri.", evidence: ["mi19-gone"] },
  { id: "sum19-text", space: "personal", key: "2026-01-05", content: "Dagssammendrag: eieren har fått en diagnose, kolibri.", evidence: ["mi19-coffee"] },
  { id: "sum19-health", space: "health", key: "2026-01-06", content: "Dagssammendrag: trening, kolibri.", evidence: ["mi19-health-plain"] }
];

export const PROFILE19 = { space: "personal", content: "- [preferanse] Eieren liker svart kaffe, kolibri.", sources: ["mi19-coffee", "mi19-client"] } as const;
export const HEALTH_PROFILE19 = { space: "health", content: "- [fakta] Generell note om trening, kolibri.", sources: ["mi19-health-plain"] } as const;

interface Doc {
  id: string;
  space: MemorySpace;
  title: string;
  content: string;
  sensitivity: "normal" | "sensitive" | "special";
  uri?: string;
}

export const DOCS19: readonly Doc[] = [
  { id: "kd19-coffee", space: "personal", title: "Kaffenotat", content: "Oppskrift på kaffe, kolibri.", sensitivity: "normal" },
  { id: "kd19-client", space: "personal", title: "Kundeavtale", content: "Kontrakt med kunden om kolibri-prosjektet.", sensitivity: "sensitive" },
  { id: "kd19-marked", space: "personal", title: "Privat notat", content: "Rolig tekst om kolibri.", sensitivity: "special" },
  { id: "kd19-text", space: "personal", title: "Journalutdrag", content: "Legen noterte en diagnose, kolibri.", sensitivity: "sensitive" },
  { id: "kd19-uri", space: "personal", title: "Notat", content: "Nøytral tekst om kolibri.", sensitivity: "sensitive", uri: "file:///dokumenter/psykolog/notat.md" },
  { id: "kd19-entity", space: "personal", title: "Møtenotat", content: "Plan for kolibri til høsten.", sensitivity: "sensitive" },
  { id: "kd19-health", space: "health", title: "Helsedokument", content: "Generell tekst, kolibri.", sensitivity: "normal" }
];

/** Påstandene i kildeverifiseringen (registreres med den ekte tjenesten). */
export const CLAIMS19 = { open: "Kaffe gir bedre konsentrasjon, kolibri.", protected: "Legen sier at diagnosen er mild, kolibri." } as const;

const SOURCE = "src19-conv";

export async function seedRetrievalWorld(admin: pg.Pool, app: pg.Pool): Promise<void> {
  const embeddings = new LocalHashEmbedding();
  const vector = async (kind: "item" | "episode" | "summary", id: string, space: string, text: string): Promise<void> => {
    await admin.query("INSERT INTO memory_vectors (ref_kind, ref_id, tenant_id, space, model, dim, embedding) VALUES ($1,$2,$3,$4,$5,$6,$7)", [kind, id, T19, space, embeddings.model, embeddings.dim, await embeddings.embed(text)]);
  };
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1,'SECFIX19','person')", [T19]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1,'Eier')", [OWNER19]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1,$2)", [OWNER19, T19]);
  await admin.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ($1,$2,'conversation','s19-web','trusted')", [SOURCE, T19]);

  for (const item of ITEMS19) {
    await admin.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status, has_conflict)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() - make_interval(days => $9::int), now() + make_interval(days => $10::int), 'trusted', $11, $12, $13, $14)`,
      [item.id, T19, item.space, OWNER19, item.type, item.subject, item.content, SOURCE, item.daysAgo, item.inDays ?? -30, item.sensitivity, item.importance, item.status ?? "active", item.conflict === true]
    );
    if ((item.status ?? "active") === "active") await vector("item", item.id, item.space, item.content);
  }
  await admin.query(
    `INSERT INTO memory_versions (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind)
     VALUES ($1,$2,'personal',1,'rutine',$3, now() - make_interval(days => $4::int), now() - make_interval(days => $5::int), 'superseded')`,
    [HISTORY_VERSION19.item, T19, HISTORY_VERSION19.content, HISTORY_VERSION19.fromDaysAgo, HISTORY_VERSION19.toDaysAgo]
  );
  for (const [from, to] of [["mi19-coffee", "mi19-press"], ["mi19-coffee", "mi19-linked"]]) {
    await admin.query("INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1,'personal',$2,$3,'similar',0.9,'seed')", [T19, from, to]);
  }
  for (const episode of EPISODES19) {
    await admin.query(
      `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, observed_at, sensitivity, trust_level)
       VALUES ($1,$2,$3,$4,'s19-web','web','user',$5,$6, now() - interval '1 day', $7, 'trusted')`,
      [episode.id, T19, episode.space, OWNER19, episode.content, `h-${episode.id}`, episode.sensitivity]
    );
    await vector("episode", episode.id, episode.space, episode.content);
  }
  for (const summary of SUMMARIES19) {
    await admin.query(
      "INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ($1,$2,$3,'daily',$4,$5,$6,'template')",
      [summary.id, T19, summary.space, summary.key, summary.content, summary.evidence]
    );
    await vector("summary", summary.id, summary.space, summary.content);
  }
  for (const profile of [PROFILE19, HEALTH_PROFILE19]) {
    await admin.query("INSERT INTO memory_profiles (tenant_id, space, content, source_item_ids) VALUES ($1,$2,$3,$4)", [T19, profile.space, profile.content, profile.sources]);
  }
  for (const doc of DOCS19) {
    await admin.query(
      `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, sensitivity)
       VALUES ($1,$2,$3,'obsidian','vault-19',$1,$4,$5,$6,'text/markdown',$7,$8)`,
      [doc.id, T19, doc.space, doc.uri ?? `obsidian://vault/${doc.id}`, doc.title, doc.content, `h-${doc.id}`, doc.sensitivity]
    );
  }
  // Entitetsgrafen: to entiteter på samme åpne dokument - ett harmløst navn og ett som er helse.
  for (const [id, kind, key, name] of [["ke19-org", "organization", "eksempel as", "Eksempel AS"], ["ke19-health", "topic", "psykolog", "psykolog"]]) {
    await admin.query("INSERT INTO knowledge_entities (entity_id, tenant_id, memory_space_id, kind, canonical_key, display_name, method) VALUES ($1,$2,'personal',$3,$4,$5,'deterministic')", [id, T19, kind, key, name]);
    await admin.query("INSERT INTO knowledge_links (tenant_id, memory_space_id, knowledge_document_id, entity_id, method) VALUES ($1,'personal','kd19-entity',$2,'deterministic')", [T19, id]);
  }
  // Et beskyttet dokument nevner også organisasjonen (`mentions` må holdes like tett).
  await admin.query("INSERT INTO knowledge_links (tenant_id, memory_space_id, knowledge_document_id, entity_id, method) VALUES ($1,'personal','kd19-text','ke19-org','deterministic')", [T19]);

  const claims = new ClaimVerificationService(app);
  await claims.registerClaim(identityFor("web"), "personal", { claim_text: CLAIMS19.open });
  await claims.registerClaim(identityFor("web"), "personal", { claim_text: CLAIMS19.protected });
}

/** «Sist brukt» påvirker rangeringen: nullstilles mellom fangstene, så hver måling starter likt. */
export async function resetAccess(admin: pg.Pool): Promise<void> {
  await admin.query("UPDATE memory_items SET last_accessed_at = NULL, access_count = 0 WHERE tenant_id = $1", [T19]);
}

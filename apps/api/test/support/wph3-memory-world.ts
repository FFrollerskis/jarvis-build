import type pg from "pg";

/**
 * WP-H3: en liten, SYNTETISK minneverden for eksport-, slette- og rutetestene (ingen ekte personer, verter eller hemmeligheter). `seedMemoryWorld` så'es som superbruker (omgår RLS) i én tenant; testene leser den som app-rolle (RLS gjelder).
 * Hemmelighetslignende verdier bygges under kjøring (aldri som bokstavelig i kildefilen) og returneres til testen, slik at den kan bevise at de ikke slipper ut i en eksport.
 */
export interface MemoryWorld {
  tenant: string;
  owner: string;
  other: string;
  /** Verdier som ser ut som hemmeligheter, bygget under kjøring. */
  secrets: { token: string; nested: string };
  ids: {
    sources: { conv: string; tool: string; doc: string };
    items: { personal: string; business: string; otherPerson: string; health: string; secret: string; long: string };
  };
}

/** Id-ene er unike per tenant (primærnøklene er globale). */
export function memoryWorld(tenant: string, owner: string, other: string): MemoryWorld {
  const tag = tenant.replace(/[^a-z0-9]/gi, "");
  return {
    tenant, owner, other,
    secrets: { token: ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""), nested: ["sk", "-", "live", "-", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Jh1Gf0Ed"].join("") },
    ids: {
      sources: { conv: `src-${tag}-conv`, tool: `src-${tag}-tool`, doc: `src-${tag}-doc` },
      items: { personal: `mi-${tag}-1`, business: `mi-${tag}-2`, otherPerson: `mi-${tag}-3`, health: `mi-${tag}-4`, secret: `mi-${tag}-5`, long: `mi-${tag}-6` }
    }
  };
}

export const LONG_CONTENT_CHARS = 25_000;

export async function seedMemoryWorld(admin: pg.Pool, world: MemoryWorld): Promise<void> {
  const { tenant: t, owner, other, ids, secrets } = world;
  const tag = t.replace(/[^a-z0-9]/gi, "");
  // Slettetjenesten finner person-/tenant-omfanget via tenantens REGISTRERTE rom (`memory_spaces`), akkurat som i drift: uten disse radene matcher person-planen ingenting.
  for (const space of ["personal", "business", "project", "home", "guest", "shared", "health"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`msp-${tag}-${space}`, t, space]);
  }
  await admin.query(
    `INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES
       ($1, $4, 'conversation', $5, 'trusted'), ($2, $4, 'tool', $6, 'internal'), ($3, $4, 'document', $7, 'internal')`,
    [ids.sources.conv, ids.sources.tool, ids.sources.doc, t, `sess-${tag}-1`, `memory.propose.owner:sess-${tag}-2`, `doc-${tag}-ref`]
  );
  const item = (id: string, space: string, person: string, type: string, subject: string, content: string, source: string, extra: { sensitivity?: string; keywords?: string[] } = {}): Promise<unknown> =>
    admin.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, keywords)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now(), 'trusted', $9, $10)`,
      [id, t, space, person, type, subject, content, source, extra.sensitivity ?? "normal", extra.keywords ?? []]
    );
  await item(ids.items.personal, "personal", owner, "semantic", "Kaffe", "Eieren liker svart kaffe", ids.sources.conv, { keywords: ["kaffe", "drikke"] });
  await item(ids.items.business, "business", owner, "project", "Prosjekt X", "Leveranse i mars", ids.sources.tool);
  await item(ids.items.otherPerson, "personal", other, "semantic", "Annen person", "Tilhører en annen person i samme tenant", ids.sources.doc);
  await item(ids.items.health, "health", owner, "semantic", "Helse", "Notat om hodepine", ids.sources.conv, { sensitivity: "special" });
  await item(ids.items.secret, "personal", owner, "preference", "Tilgang", `Nøkkelen er ${secrets.token} og bak den ligger ${secrets.nested}`, ids.sources.conv);
  await item(ids.items.long, "project", owner, "procedure", "Lang prosedyre", `${"lang ".repeat(LONG_CONTENT_CHARS / 5)}slutt`, ids.sources.tool);

  await admin.query(
    `INSERT INTO memory_versions (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind)
     VALUES ($1, $2, 'personal', 1, 'Kaffe', 'Eieren likte te', now() - interval '2 days', now() - interval '1 day', 'superseded')`, [ids.items.personal, t]
  );
  await admin.query(
    `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, trust_level) VALUES
       ($1, $3, 'personal', $4, $6, 'web', 'user', 'Jeg vil ha kaffe', $7, 'trusted'),
       ($2, $3, 'personal', $5, $8, 'web', 'user', 'Jeg vil ha te', $9, 'trusted')`,
    [`ep-${tag}-1`, `ep-${tag}-2`, t, owner, other, `sess-${tag}-ep1`, `h1-${tag}`, `sess-${tag}-ep2`, `h2-${tag}`]
  );
  await admin.query(
    `INSERT INTO entities (entity_id, tenant_id, space, kind, name, canonical_key) VALUES ($1, $3, 'personal', 'person', 'Testperson A', $4), ($2, $3, 'personal', 'person', 'Testperson B', $5)`,
    [`ent-${tag}-1`, `ent-${tag}-2`, t, `person:testperson-a-${tag}`, `person:testperson-b-${tag}`]
  );
  await admin.query(
    `INSERT INTO memory_item_entities (memory_item_id, entity_id, tenant_id, space) VALUES ($1, $2, $4, 'personal'), ($3, $5, $4, 'personal')`,
    [ids.items.personal, `ent-${tag}-1`, ids.items.otherPerson, t, `ent-${tag}-2`]
  );
  await admin.query(
    `INSERT INTO relations (relation_id, tenant_id, space, from_entity, to_entity, kind, source_id) VALUES ($1, $2, 'personal', $3, $4, 'kjenner', $5)`,
    [`rel-${tag}-1`, t, `ent-${tag}-1`, `ent-${tag}-2`, ids.sources.conv]
  );
  await admin.query(
    `INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1, 'personal', $2, $3, 'related', 0.5, 'test')`,
    [t, ids.items.personal, ids.items.otherPerson]
  );
  // Vektorer i den modellbevisste tabellen (polymorf, ingen FK) for ett minne og én episode; samtaler (økt + meldinger) for eieren og for den andre personen.
  await admin.query(
    `INSERT INTO memory_vectors (ref_kind, ref_id, tenant_id, space, model, dim, embedding) VALUES ('item', $1, $3, 'personal', 'test-model', 3, '{0.1,0.2,0.3}'), ('episode', $2, $3, 'personal', 'test-model', 3, '{0.3,0.2,0.1}')`,
    [ids.items.personal, `ep-${tag}-1`, t]
  );
  await admin.query(
    `INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $3, $4, 'web', 'dev-seed'), ($2, $3, $5, 'web', 'dev-seed')`,
    [`sess-${tag}-owner`, `sess-${tag}-other`, t, owner, other]
  );
  await admin.query(
    `INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $4, $3, 'user', 'Hei fra eieren'), ($2, $4, $5, 'user', 'Hei fra den andre')`,
    [`msg-${tag}-1`, `msg-${tag}-2`, `sess-${tag}-owner`, t, `sess-${tag}-other`]
  );
  await admin.query(`INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content) VALUES ($1, $2, 'personal', 'daily', '2026-12-15', 'Dagen i korte trekk')`, [`sum-${tag}-1`, t]);
  await admin.query(`INSERT INTO memory_profiles (tenant_id, space, content) VALUES ($1, 'personal', 'Profil for eieren')`, [t]);
  await admin.query(`INSERT INTO decisions (decision_id, tenant_id, space, content, decided_at, source_id) VALUES ($1, $2, 'business', 'Velg løsning A', now(), $3)`, [`dec-${tag}-1`, t, ids.sources.tool]);
  await admin.query(`INSERT INTO commitments (commitment_id, tenant_id, space, content, due_at, source_id) VALUES ($1, $2, 'business', 'Send tilbud', now() + interval '3 days', $3)`, [`com-${tag}-1`, t, ids.sources.tool]);
  await admin.query(`INSERT INTO deadlines (deadline_id, tenant_id, space, title, due_at) VALUES ($1, $2, 'business', 'Skattefrist', now() + interval '10 days')`, [`dl-${tag}-1`, t]);

  // Slettekvitteringer: én fullført (omfang person) og én feilet (omfang memory_space), pluss ett fingeravtrykk (irreversibel hash).
  await admin.query(
    `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, record_counts, actor_person_id, started_at, completed_at) VALUES
       ($1, $3, 'person', $4::jsonb, 'completed', '{"memory_items": 2}'::jsonb, $5, now() - interval '3 days', now() - interval '3 days'),
       ($2, $3, 'memory_space', $6::jsonb, 'failed', '{}'::jsonb, $5, now() - interval '2 days', NULL)`,
    [`req-${tag}-1`, `req-${tag}-2`, t, JSON.stringify({ type: "person", tenant_id: t, person_id: owner }), owner, JSON.stringify({ type: "memory_space", tenant_id: t, memory_space_id: "business" })]
  );
  await admin.query(
    `INSERT INTO erasure_fingerprints (fingerprint, tenant_id, source_type, source_instance_id, erasure_request_id) VALUES ($1, $2, 'drive', 'inst-1', $3)`,
    [`fp-${tag}-aaaa`, t, `req-${tag}-1`]
  );
}

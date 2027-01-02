import { describe, expect, it } from "vitest";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import {
  CHAT_ACT_TIER_KEYS,
  CHAT_DELEGATE_TIER_KEYS,
  KnowledgeSearchTransport,
  MemorySearchTransport,
  OPTIONAL_TIER_KEYS,
  crmMergeToolDefinitions,
  READ_EGRESS,
  SURFACE_TOOL_GRANTS,
  ToolManifestViolationError,
  assertManifestInvariants,
  buildToolManifest,
  firstWaveTools,
  homeAssistantTools,
  inferEffect,
  knowledgeToolDefinitions,
  memoryToolDefinitions,
  readEgressOf,
  type ReadEgressEntry,
  type ToolDefinition,
  type ToolGateway,
  type ToolManifestEntry
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX29: hver lesing på en modellflate er klassifisert etter om teksten i kallet går ut til en tredjepart (`READ_EGRESS`). En ny lesing uten klassifisering = rød test; en ukjent lesing krever
 * i drift bekreftelse (`decideTaintedRead`). Klassifiseringen kan heller ikke stille svekkes: tredjeparts-oppslagene er PINNET, og `local`/`owner_service` kryssjekkes mot manifestets nettverksmål.
 */
const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
const definitions: ToolDefinition[] = firstWaveTools({}, {
  additionalTools: [
    ...homeAssistantTools({ invoke: async () => ({}) } as never),
    ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw))),
    ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw)),
    ...governanceToolDefinitions(new GovernanceTransport({} as never)),
    ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never)),
    ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
    ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
    ...tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
    ...runRateToolDefinitions(new RunRateTransport({} as never)),
    // WP-JX4b: CRM-sammenslåing (flaggstyrt), slik den registreres med JARVIS_CRM_IMPORT=on.
    ...crmMergeToolDefinitions({ invoke: async () => ({}) } as never)
  ]
});
const manifest = buildToolManifest(definitions);

const THIRD_PARTY = [
  "brave_search.news_search", "brave_search.web_search", "exa.find_similar", "exa.web_search", "google_maps.geocode", "google_maps.reverse_geocode",
  "google_places.get_place_details", "google_places.search_places", "google_routes.get_directions", "google_routes.get_distance_matrix", "tavily.news_search", "tavily.web_search"
];

// Manifestet merker finans-navnerommene `network: none` per navnerom, men disse to kaller leverandøren direkte (uten parametre fra modellen).
const PROVIDER_CALLS_MARKED_LOCAL_BY_NAMESPACE: ReadonlyArray<string> = ["finance_neonomics.list_banks", "finance_stripe.get_balance"];

/** Alle lesinger en modell kan nå: hver rettighet på hver flate som er en lesing (også de flaggstyrte, som ikke har en definisjon når flagget er av). */
function modelReads(grants: Readonly<Record<string, ReadonlyArray<{ tool_id: string; action: string }>>>): string[] {
  const keys = new Set<string>();
  for (const list of Object.values(grants)) for (const g of list) if (inferEffect(g.tool_id, g.action) === "read") keys.add(`${g.tool_id}.${g.action}`);
  return [...keys].sort();
}

interface Problem { key: string; problem: "unclassified" | "stale" | "missing_definition" | "local_with_network" | "remote_without_network" | "missing_reason" }

function problems(
  grants: Readonly<Record<string, ReadonlyArray<{ tool_id: string; action: string }>>> = SURFACE_TOOL_GRANTS,
  table: Readonly<Record<string, ReadEgressEntry>> = READ_EGRESS
): Problem[] {
  const reads = modelReads(grants);
  const out: Problem[] = [];
  for (const key of reads) {
    if (!Object.hasOwn(table, key)) out.push({ key, problem: "unclassified" });
    if (!manifest.has(key) && !OPTIONAL_TIER_KEYS.has(key)) out.push({ key, problem: "missing_definition" });
  }
  for (const [key, entry] of Object.entries(table)) {
    if (!reads.includes(key)) out.push({ key, problem: "stale" });
    const network = manifest.get(key)?.network;
    if (network !== undefined && entry.egress === "local" && network !== "none") out.push({ key, problem: "local_with_network" });
    if (network !== undefined && entry.egress !== "local" && network === "none" && !PROVIDER_CALLS_MARKED_LOCAL_BY_NAMESPACE.includes(key)) out.push({ key, problem: "remote_without_network" });
    if (entry.why.trim().length < 12) out.push({ key, problem: "missing_reason" });
  }
  return out;
}

describe("strukturvakt: hver lesing på en modellflate er klassifisert", () => {
  it("ingen uklassifisert lesing, ingen foreldet oppføring, og klassene stemmer med manifestets nettverksmål", () => {
    expect(problems()).toEqual([]);
    expect(modelReads(SURFACE_TOOL_GRANTS).length).toBeGreaterThan(190);
  });

  it("tredjeparts-oppslagene er pinnet: å omklassifisere ett av dem er en bevisst endring", () => {
    expect(Object.keys(READ_EGRESS).filter((k) => readEgressOf(k) === "third_party").sort()).toEqual(THIRD_PARTY);
    for (const key of THIRD_PARTY) expect(manifest.get(key)!.network, key).toBe("vendor");
  });

  it("de to leverandørkallene uten parametre har ingen fritekst modellen kan fylle", () => {
    for (const key of PROVIDER_CALLS_MARKED_LOCAL_BY_NAMESPACE) {
      const definition = definitions.find((d) => `${d.tool_id}.${d.action}` === key)!;
      // Kun tenant/minnerom (bundet av trusted lag) - intet annet felt godtas som tekst.
      expect(definition.input_schema.safeParse({ tenant_id: "t" }).success, key).toBe(true);
      expect(definition.input_schema.safeParse({ tenant_id: "t", note: "modelltekst" }).success, key).toBe(false);
    }
  });

  it("en lesing uten oppføring, en foreldet oppføring og en feil klasse fanges", () => {
    const grown = { ...SURFACE_TOOL_GRANTS, web_chat: [...SURFACE_TOOL_GRANTS.web_chat, { tool_id: "brave_search", action: "search_images" }] };
    expect(problems(grown)).toEqual([{ key: "brave_search.search_images", problem: "unclassified" }, { key: "brave_search.search_images", problem: "missing_definition" }]);
    expect(problems(SURFACE_TOOL_GRANTS, { ...READ_EGRESS, "slack.no_such_read": { egress: "owner_service", why: "eierens egen meldingskonto" } })).toEqual([{ key: "slack.no_such_read", problem: "stale" }]);
    expect(problems(SURFACE_TOOL_GRANTS, { ...READ_EGRESS, "brave_search.web_search": { egress: "local", why: "leser bare egne data her" } })).toEqual([{ key: "brave_search.web_search", problem: "local_with_network" }]);
    expect(problems(SURFACE_TOOL_GRANTS, { ...READ_EGRESS, "memory.search": { egress: "owner_service", why: "eierens egen tjeneste her" } })).toEqual([{ key: "memory.search", problem: "remote_without_network" }]);
    expect(problems(SURFACE_TOOL_GRANTS, { ...READ_EGRESS, "memory.search": { egress: "local", why: "kort" } })).toEqual([{ key: "memory.search", problem: "missing_reason" }]);
  });

  it("ingen annen vei kan be om et utgående oppslag: handlings- og delegeringsnivået (og dermed rådets forslag) har ingen av dem", () => {
    for (const key of THIRD_PARTY) {
      expect(CHAT_ACT_TIER_KEYS.has(key), key).toBe(false);
      expect(CHAT_DELEGATE_TIER_KEYS.has(key), key).toBe(false);
    }
  });
});

describe("autonom ACT: et utgående oppslag kan aldri erklæres bindbart", () => {
  const bindable = (key: string): Map<string, ToolManifestEntry> => new Map([...manifest].map(([k, e]) => [k, k === key ? { ...e, autonomy_bindable: true, autonomy_reason: "en lang nok begrunnelse for bindingen" } : e]));

  it("manifestet som det er, holder invariantene", () => {
    expect(() => assertManifestInvariants(manifest)).not.toThrow();
  });

  it.each(THIRD_PARTY)("%s bundet til autonom ACT avvises", (key) => {
    expect(() => assertManifestInvariants(bindable(key))).toThrow(ToolManifestViolationError);
    expect(() => assertManifestInvariants(bindable(key))).toThrow(/tredjepart/);
  });

  it("en ukjent ekstern lesing avvises også; eierens egen tjeneste og egne data er uendret", () => {
    const unknown = new Map(manifest);
    unknown.set("brave_search.search_images", { ...manifest.get("brave_search.web_search")!, key: "brave_search.search_images", action: "search_images", surfaces: [], autonomy_bindable: true, autonomy_reason: "en lang nok begrunnelse for bindingen" });
    expect(() => assertManifestInvariants(unknown)).toThrow(/tredjepart/);
    expect(() => assertManifestInvariants(bindable("email.list_messages"))).not.toThrow();
    expect(() => assertManifestInvariants(bindable("memory.search"))).not.toThrow();
  });
});

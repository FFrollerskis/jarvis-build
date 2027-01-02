import type { ToolCallRequest, ToolDefinition as MeshToolDefinition, ToolResultMessage } from "@jarvis/provider-adapters";
import { zodToJsonSchema } from "zod-to-json-schema";
import { MEMORY_SCOPED_TOOL_IDS, isUnconfirmedOutcomeReason, jobContractAllows, type ToolDefinition, type ToolGateway } from "./gateway.ts";
import { ownerStatedMemory } from "./owner-stated-memory.ts";
import { PASTED_INPUT_REASON, PASTED_TAINT_SOURCE } from "./pasted-content.ts";
import { ownerSupport } from "@jarvis/memory";
import { asShownOnCard, decideTaintedRead } from "./read-egress.ts";
import type { JobContract, JsonValue, MemorySpace } from "@jarvis/contracts";
import { bulkContentKeys, clipUtf16Safe, describeBoundCall, turnIsClean } from "@jarvis/core";
import { SURFACE_TOOL_GRANTS, requiresConfirmationWhenTainted, scopeFieldsOf, type ToolManifest } from "./tool-manifest.ts";
import { jobMemorySpace, type HistoryOrigin, type TurnContext } from "./turn-context.ts";
import { CHAT_ACT_TIER_KEYS } from "./chat-act-tier.ts";
import { explainToolFailure, type ToolFailureContext } from "./tool-failure.ts";
import { configuredGithubRepo, githubRepoLockViolation } from "./github-repo-lock.ts";

/**
 * UA-1 P1A (§13, §16-§17): trusted bro mellom AI Mesh og Tool Gateway.
 * Definisjonene kommer HERFRA (trusted lag) - modellen definerer aldri egne
 * verktøy/permissions. Utførelse går alltid gjennom ToolGateway.execute →
 * Policy/Execution Authority/idempotens/audit, uansett provider.
 * P1A eksponerer kun ufarlige A/B-klasse READ-verktøy (§14).
 */
/** Kobling mesh-verktøynavn → registrert Tool Gateway-handling. */
export interface MeshToolMapping {
  def: MeshToolDefinition;
  tool_id: string;
  action: string;
  /**
   * D-30 live-funn: gateway-verktøyenes skjema krever felter (from/to, max, repo)
   * som mesh-definisjonene bevisst IKKE eksponerer for modellen. Parametrene
   * bygges derfor HER i trusted lag (samme presedens som daily-brief) - modellen
   * bestemmer aldri gateway-parametre. Uten dette ga tomme model-args
   * `invalid_parameters`-DENY i ToolGateway for alle tre read-verktøyene.
   */
  parameters?: (modelArgs: Record<string, unknown>) => Record<string, unknown>;
  /**
   * D-381: identitets-/scope-felt (tenant_id, memory_space, person-felt) som TRUSTED lag fyller fra den autentiserte identiteten
   * ved utførelse - de er fjernet fra skjemaet modellen ser, og en verdi modellen likevel sender overstyres alltid.
   */
  scope_bindings?: ReadonlyArray<string>;
  /** D-382: `act` = endrer noe; utføres kun etter eierens bundne bekreftelse. Udefinert/`read` = lesing. */
  kind?: "read" | "act";
}

const MESH_TOOLS: MeshToolMapping[] = [
  {
    def: {
      name: "read_recent_email",
      description: "Les de nyeste e-postene i eierens innboks (kun lesing).",
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false }
    },
    tool_id: "email",
    action: "read_inbox",
    parameters: () => ({ max: 10 })
  },
  {
    def: {
      name: "read_calendar_today",
      description: "Les dagens kalenderhendelser (kun lesing).",
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false }
    },
    tool_id: "calendar",
    action: "read_events",
    parameters: () => {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return { from: start.toISOString(), to: new Date(start.getTime() + 86_400_000).toISOString() };
    }
  },
  {
    def: {
      name: "read_github_issues",
      description: "Les åpne GitHub-issues i prosjektrepoet (kun lesing).",
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false }
    },
    tool_id: "github",
    action: "read_issues",
    parameters: () => ({ repo: configuredGithubRepo() })
  },
  /**
   * D-209 ("Charlie"-selv-bevissthet): eneste sanne kilde for "hva har jeg
   * faktisk tilgang til akkurat nå" - se `@jarvis/executive` sitt
   * `getCapabilityStatus()`. BEVISST inkludert i DENNE listen (ikke bare
   * registrert i gateway) - uten en mesh-mapping ville verktøyet vært
   * registrert i ToolGateway, men ALDRI reelt kallbart fra selve samtalen,
   * nøyaktig det samme gapet som gjorde at Charlie konfabulerte om egne
   * evner i utgangspunktet.
   */
  {
    def: {
      name: "check_my_capabilities",
      description:
        "Sjekk hvilke verktøy du FAKTISK har tilgang til i denne samtalen akkurat nå, hvilken modell/" +
        "leverandør som FAKTISK genererer dette svaret, og siste kjente helsetilstand for tilkoblede " +
        "systemer. Bruk DETTE FØR du sier noe om egne evner, tilkoblinger eller hvilken modell du er " +
        "- gjett ALDRI.",
      input_schema: { type: "object", properties: {}, required: [], additionalProperties: false }
    },
    tool_id: "executive",
    action: "get_capability_status"
  },
  /**
   * Task #118 ("Charlie"-minne-verifisering): `MemoryRetriever` (se
   * `memory-transport.ts`) var allerede den kanoniske, kildebelagte
   * søkemotoren `contextFor()` bruker for stille bakgrunnskontekst - men
   * Charlie hadde INGEN måte å EKSPLISITT spørre "hva vet du om X" og få et
   * fullt svar tilbake, kun det den stille konteksten tilfeldigvis traff.
   * `query` kommer FRA MODELLEN (ikke en trusted-lag-konstant som de andre
   * mappingene over) - trygt fordi ToolGateway sitt `strict()`-Zod-skjema
   * (`memory-transport.ts`) validerer typen FØR noe når databasen, og selve
   * søket er parameterisert (ingen SQL bygges av fritekst).
   */
  {
    def: {
      name: "search_my_memory",
      description:
        "Søk i det du faktisk har lagret om Tobias/familien for DENNE samtalens memory space (hybrid " +
        "fulltekst+vektor, med kildeangivelse per treff). Bruk dette for å svare kildebelagt på " +
        "'hva vet du om...'/'husker du...'-spørsmål i stedet for å gjette.",
      input_schema: {
        type: "object",
        properties: { query: { type: "string", description: "Hva du leter etter, på naturlig norsk." } },
        required: ["query"],
        additionalProperties: false
      }
    },
    tool_id: "memory",
    action: "search",
    parameters: (modelArgs) => ({ query: String(modelArgs["query"] ?? "") })
  },
  {
    // D-367: modellens ENESTE skrivehandling - ALLTID karantene (se `memory-transport.ts`/`model-tool-surface.ts`).
    def: {
      name: "suggest_memory",
      description:
        "Foreslå at noe lagres i langtidsminnet - KUN når Tobias eksplisitt ber deg huske noe. Ber han uttrykkelig om det i " +
        "meldingen sin (f.eks. 'husk at …'), lagres det med en gang; ellers (hvis du selv foreslår det) havner det i KARANTENE " +
        "til Tobias godkjenner det i dashbordet - svar ærlig ut fra statusen i resultatet. Bruk et kort, kanonisk emne " +
        "(f.eks. 'tobias.familie') og én presis, selvstendig setning med Tobias sine egne ord som innhold.",
      input_schema: {
        type: "object",
        properties: {
          subject: { type: "string", description: "Kort kanonisk emne, f.eks. 'tobias.familie.barn'." },
          content: { type: "string", description: "Det som skal huskes, som én presis setning." },
          type: { type: "string", enum: ["semantic", "preference", "relation", "project", "decision", "commitment", "procedure"], description: "Minnetype (standard: semantic)." }
        },
        required: ["subject", "content"],
        additionalProperties: false
      }
    },
    tool_id: "memory",
    action: "propose",
    parameters: (modelArgs) => ({
      subject: String(modelArgs["subject"] ?? ""),
      content: String(modelArgs["content"] ?? ""),
      ...(typeof modelArgs["type"] === "string" ? { type: modelArgs["type"] } : {})
    })
  }
];

/**
 * Remediering del 1: de EKSPLISITTE, kuraterte lese-mappingene som utgjør
 * modellens aktive verktøyflate (se `model-tool-surface.ts`). Returnerer en
 * kopi - kallere kan ikke mutere den interne listen.
 */
export function curatedReadOnlyMeshTools(): MeshToolMapping[] {
  return [...MESH_TOOLS];
}

/**
 * D-237 (Charlie-selv-bevissthet, funn i faktisk bruk): `meshToolDefinitions()`
 * alene eksponerer KUN navn/beskrivelse - ingen vei til å slå opp det
 * underliggende `tool_id`/`action`-paret og dermed `credential_ref`.
 * `ExecutiveService.getCapabilityStatus()` (D-209, "check_my_capabilities")
 * trengte nettopp DET for å kunne svare "har jeg faktisk credential for
 * dette, akkurat nå" - uten denne eksporten kunne `chat_accessible_tools`
 * kun liste STRUKTURELT eksisterende mesh-verktøy, ALDRI om de faktisk var
 * brukbare (samme konfabulasjonsgap D-209 selv ble bygget for å lukke, bare
 * for credential-dimensjonen i stedet for tool-eksistens-dimensjonen).
 * `parameters`-closuren (trusted-lag-internt, ALDRI modell-styrt) er
 * BEVISST IKKE med her.
 */
export interface MeshToolBinding {
  name: string;
  description: string;
  tool_id: string;
  action: string;
}
export function meshToolBindings(tools: MeshToolMapping[] = MESH_TOOLS): MeshToolBinding[] {
  return tools.map((t) => ({ name: t.def.name, description: t.def.description, tool_id: t.tool_id, action: t.action }));
}

export function meshToolDefinitions(tools: MeshToolMapping[] = MESH_TOOLS): MeshToolDefinition[] {
  return tools.map((t) => t.def);
}

/**
 * D-289 (Tobias direkte i chat, 2026-09-26: "vil ha alt at han har full
 * kontroll" - eksplisitt retningsvalg på D-288 sitt funn om at
 * samtaleflaten strukturelt KUN kunne kalle de 5 kuraterte `MESH_TOOLS`,
 * mens `ToolGateway` hadde ~28 fullt registrerte `tool_id`-er).
 *
 * Genererer ÉN mesh-mapping PER FAKTISK REGISTRERT `tool_id:action`-par
 * (`gateway.list()`) i stedet for en håndskrevet, kuratert liste - samtalen
 * (chat OG tale, BEGGE via `/chat`) kan derfor be Charlie om AKKURAT det
 * dashbordet allerede kan gjøre, ingen mer og ingen mindre. `input_schema`
 * konverteres fra den REGISTRERTE Zod-typen (`zod-to-json-schema`) - modellen
 * ser ALLTID nøyaktig det samme skjemaet `ToolGateway.execute()` selv
 * validerer mot (`input_schema.safeParse()`, `gateway.ts`), ALDRI en egen,
 * potensielt avvikende kopi (samme "aldri en egen avvikende liste"-disiplin
 * som `getCapabilityStatus()` allerede fulgte for de 5 - se D-209/D-237).
 *
 * INGEN ny godkjenningssperre lagt til for klasse C/D her - undersøkt FØR
 * bygging (D-41-disiplin): `ua1-p1a-dclass-mesh.test.ts` beviser allerede at
 * et klasse D-mesh-kall for SOVEREIGN-eieren kjører hele D-pipelinen
 * (preflight → execute → readback → before/after-evidens → audit) UTEN et
 * eksplisitt godkjenningsobjekt, PRESIST slik D-41 (CLAUDE.md regel 12)
 * krever ("ingen kunstig godkjenningssperre for eier" for klasse D) - en NY
 * to-turns bekreftelsesmekanisme for samtaleflaten alene ville vært
 * nettopp den kunstige sperren regelen forbyr, OG en inkonsistens mellom
 * dashbord (utfører umiddelbart) og samtale (venter på bekreftelse) for
 * IDENTISK handling. Autorisasjon/D-pipeline/audit håndheves UENDRET,
 * UANSETT kallende flate - `MeshToolExecutor` går gjennom SAMME
 * `toolGateway.execute()` som dashbordets egne transportlag (§17).
 *
 * Verktøynavn er `${tool_id}__${action}` (dobbel understreking - `tool_id`
 * kan selv inneholde enkel understreking, f.eks. `finance_stripe`) - unikt
 * per konstruksjon (samme `Map`-nøkkel-invariant som `ToolGateway.register()`
 * selv bruker, `${tool_id}:${action}`). INGEN `parameters`-bygger-closure her
 * (i motsetning til `MESH_TOOLS`) - modellens rå argumenter går RETT til
 * `gateway.execute()`, validert DETERMINISTISK av `input_schema.safeParse()`
 * der (§17, CLAUDE.md regel 2 - aldri kun promptregler).
 */
/**
 * REMEDIERING DEL 1 (JARVIS-002): denne generatoren er IKKE lenger koblet til
 * noen aktiv modellflate (chat/tale/Telegram/executive). Den eksponerer hele
 * registeret og må ikke brukes som modellens verktøyliste før en deterministisk
 * autoritetsmodell (taint-gate, per-flate verktøysett, bekreftelse) finnes -
 * bruk `resolveModelToolSurface()` (`model-tool-surface.ts`).
 */
export function allMeshTools(gateway: ToolGateway): MeshToolMapping[] {
  return gateway.list().map((definition) => ({
    def: {
      name: `${definition.tool_id}__${definition.action}`,
      description: `[klasse ${definition.capability_class}] ${definition.description}`,
      input_schema: normalizeJsonSchemaBounds(
        zodToJsonSchema(definition.input_schema, { target: "openApi3" }) as Record<string, unknown>
      )
    },
    tool_id: definition.tool_id,
    action: definition.action
  }));
}

/**
 * D-344 (host-bevist, 2026-09-29: Anthropic sin `invalid_request_error`
 * PERSISTERTE UENDRET gjennom D-340/D-341/D-343, mens gemma_hosted sin
 * feilklasse skiftet fra `INVALID_ARGUMENT`-400 til `RESOURCE_EXHAUSTED`-429
 * (bevis på at D-343 sin fiks FAKTISK traff - samme skjema-inngang ellers
 * uendret): `zodToJsonSchema(...,{target:"openApi3"})` sin utdata er
 * OpenAPI-3.0-DIALEKT, IKKE gyldig JSON-Schema-draft-07+ - `.positive()`/
 * `.gt()`/`.negative()`/`.lt()` produserer `exclusiveMinimum: true` (BOOLSK
 * flagg) PLUSS en separat `minimum`-verdi, mens standard JSON Schema (som
 * Anthropic sin `input_schema` FAKTISK forventer, trent kunnskap - egress
 * til `docs.anthropic.com` BLOKKERT denne økten, SAMME D-297-forbehold,
 * IKKE denne-økten-verifisert) krever `exclusiveMinimum` som et TALL direkte
 * (`exclusiveMinimum: 0`, INGEN separat `minimum`-nøkkel). `gemini.ts`/
 * `gemma.ts` sin `sanitizeGeminiSchema()` (D-343) STRIPPER disse nøklene
 * fullstendig (riktig for Google, som ikke støtter grensen i NOEN form) -
 * MEN `anthropic.ts` (og `openai.ts`/`kimi.ts`/`local-llm.ts`/`ollama.ts`)
 * bruker `allMeshTools()` sin utdata RÅTT, UTEN sanering - de samme 9
 * finans-verktøyene (D-343) sender derfor et boolsk `exclusiveMinimum` til
 * en leverandør som forventer et TALL, en type-mismatch KVALITATIVT ULIK
 * D-343 sin Google-spesifikke "feltet finnes ikke i det hele tatt"-defekt.
 * Konverteres HER, FØR skjemaet forlater `allMeshTools()` (ÉN kilde til
 * sannhet for ALLE providere, ikke duplisert per adapter) - IKKE en
 * strip (som ville mistet den faktiske grensen for providere som STØTTER
 * standard JSON Schema), en KORREKT matematisk oversettelse:
 * `{minimum: X, exclusiveMinimum: true}` (OpenAPI 3.0, "verdi > X") blir
 * `{exclusiveMinimum: X}` (JSON Schema draft-07+, SAMME betydning).
 * `zodToJsonSchema` sin openApi3-modus bekreftet (offline `npx tsx`,
 * IKKE gjettet) å ALDRI sette det boolske flagget til `false` eksplisitt -
 * nøkkelen er enten fraværende (inklusiv `.min()`/`.max()`, UENDRET her) eller
 * `true` (eksklusiv) - ingen tredje gren å håndtere.
 */
export function normalizeJsonSchemaBounds(schema: unknown): Record<string, unknown> {
  if (Array.isArray(schema)) {
    return schema.map(normalizeJsonSchemaBounds) as unknown as Record<string, unknown>;
  }
  if (!schema || typeof schema !== "object") {
    return schema as Record<string, unknown>;
  }
  const obj = schema as Record<string, unknown>;
  const rest: Record<string, unknown> = { ...obj };
  if (rest["exclusiveMinimum"] === true && typeof rest["minimum"] === "number") {
    rest["exclusiveMinimum"] = rest["minimum"];
    delete rest["minimum"];
  }
  if (rest["exclusiveMaximum"] === true && typeof rest["maximum"] === "number") {
    rest["exclusiveMaximum"] = rest["maximum"];
    delete rest["maximum"];
  }
  for (const key of Object.keys(rest)) {
    rest[key] = normalizeJsonSchemaBounds(rest[key]);
  }
  return rest;
}

/**
 * Strukturelt kompatibel med ModelGateway.ToolExecutor. Resultatet trimmes før
 * det går tilbake til modellen - aldri credentials/intern metadata (§22).
 */
/** Identiteten trusted lag binder scope-felt fra (kun disse feltene leses). */
export interface BindableIdentity {
  tenant_id: string;
  person_id: string;
  memory_space_id?: string;
}

/** D-381: identitet vinner ALLTID over det modellen eventuelt har sendt i et scope-felt. */
export function bindScopeFields(
  parameters: Record<string, unknown>,
  fields: ReadonlyArray<string>,
  identity: BindableIdentity
): Record<string, unknown> {
  const bound: Record<string, unknown> = { ...parameters };
  for (const f of fields) {
    if (f === "tenant_id") bound[f] = identity.tenant_id;
    else if (f === "memory_space" || f === "space") {
      if (identity.memory_space_id !== undefined) bound[f] = identity.memory_space_id;
    } else bound[f] = identity.person_id;
  }
  return bound;
}

/**
 * D-381: mesh-mappinger for chattens lese-nivå (`CHAT_READ_TIER`). Én mapping per allowlistet OG registrert par. Skjemaet modellen ser
 * har ALDRI identitets-/scope-felt (de fjernes og bindes i trusted lag, se `scope_bindings`). Kun lesing - se `assertChatReadTier()`.
 */
export function chatReadTierMeshTools(
  definitions: ReadonlyArray<ReturnType<ToolGateway["list"]>[number]>,
  allowlist: ReadonlyArray<{ readonly tool_id: string; readonly action: string }>,
  kind: "read" | "act" = "read",
  /** D-416: eget skjema-prefiks (f.eks. bakgrunnsjobb) i stedet for [lesing]/[HANDLING]. */
  descriptionPrefix?: string
): MeshToolMapping[] {
  const byKey = new Map(definitions.map((d) => [`${d.tool_id}.${d.action}`, d]));
  const out: MeshToolMapping[] = [];
  for (const a of allowlist) {
    const def = byKey.get(`${a.tool_id}.${a.action}`);
    if (!def) continue;
    const scope = scopeFieldsOf(def);
    const schema = normalizeJsonSchemaBounds(zodToJsonSchema(def.input_schema, { target: "openApi3" }) as Record<string, unknown>);
    if (scope.length > 0) {
      const props = { ...((schema["properties"] as Record<string, unknown> | undefined) ?? {}) };
      for (const f of scope) delete props[f];
      schema["properties"] = props;
      if (Array.isArray(schema["required"])) schema["required"] = (schema["required"] as string[]).filter((r) => !scope.includes(r));
    }
    out.push({
      def: {
        name: `${def.tool_id}__${def.action}`,
        description: descriptionPrefix !== undefined
          ? `${descriptionPrefix} ${def.description}`
          : kind === "act"
            ? `[HANDLING - utføres først når Tobias godkjenner bekreftelsen] ${def.description}`
            : `[lesing] ${def.description}`,
        input_schema: schema
      },
      tool_id: def.tool_id,
      action: def.action,
      kind,
      ...(scope.length > 0 ? { scope_bindings: scope } : {})
    });
  }
  return out;
}

/**
 * WP-N1 (fiks-runde 2, F2-A1): grunnen en bekreftelse får når den opprettes i en begrenset tur (`TurnContext.restricted` eller, WP-SECFIX13 uansett vakt, `memory_floor`; begge kun satt av samtalemotoren). Kortet bærer den i `taint_reasons`, og
 * `/confirmations` bruker den etter godkjenning til å utføre en delegert bakgrunnsjobb med `restrictedOrigin` (ellers mistet jobben merket når utførelsen flyttet fra executoren til godkjenningsruten). Nøytral intern kode: ingen innhold,
 * tall eller leverandørnavn. Settes IKKE på turens taint (kun på kortets grunner), så den kan aldri gjøre en ren tur «tainted».
 */
export const RESTRICTED_TURN_REASON = "restricted_turn";

/** WP-SECFIX29: grunnen et kort får når det er et lesekall med tekst til en tredjepart som stoppes i en urent tur. Nøytral intern kode (aldri innhold). */
export const OUTBOUND_READ_REASON = "outbound_read";

/** WP-SECFIX27: kortgrunner for en delegering modellen foreslår i en tur med merkede eller uferdige rader i samtalen (se `historyOriginOf`); `/confirmations` gir da jobben samme `history_origin`. Nøytrale interne koder. */
export const HISTORY_MARKED_TURN_REASON = "history_marked_turn";
export const HISTORY_UNSETTLED_TURN_REASON = "history_unsettled_turn";

/**
 * WP-SECFIX27: bygger turen på merkede eller uferdige rader i samtalen, får en delegert bakgrunnsjobb samme nivå som turens eget svar (`history_origin` i jobbkontrakten). Det er svakere enn `restrictedOrigin`
 * (ingen annen ruting av jobben). En begrenset tur har alt det strengeste og får ikke noe i tillegg.
 */
function historyOriginOf(turn: Partial<TurnContext> | undefined): HistoryOrigin | undefined {
  if (turn?.restricted === true || turn?.memory_floor === "special") return undefined;
  if (turn?.history_marked === true) return "marked";
  return turn?.history_unsettled === true ? "unsettled" : undefined;
}

/**
 * Del 3 (JARVIS-002/014): bekreftelsesport (strukturell grensesnitt - implementert av `ConfirmationStore` i @jarvis/core). Executoren bruker den
 * KUN i en tainted tur for handlinger som krever ny bekreftelse. Modellen når aldri denne porten.
 */
export interface ConfirmationGate {
  checkAndConsume(
    call: { tool_id: string; action: string; parameters: Record<string, JsonValue> },
    who: { tenant_id: string; person_id: string; device_id?: string | null; session_id?: string | null },
    taintReasons: string[],
    /** F9: la kortet vise masseinnhold som sammendragslinje. Settes bare av agentveien i en REN tur. */
    options?: { allowBulkDigest?: boolean; /** WP-JX4b: kortets tilleggsvisning (se `describeCard`). */ display?: string }
  ): Promise<{ ok: true; confirmation_id: string } | { ok: false; reason: string; confirmation_id?: string }>;
}

/** WP-WIRE-FIN: svaret fra et trusted oppslag av målet for en handling: `ok` med de (evt. korrigerte) parameterne, eller en klientsikker avslagskode. */
export type MeshTargetResolution = { ok: true; parameters: Record<string, JsonValue> } | { ok: false; reason: string };

export interface MeshToolGuards {
  /** Sentralt manifest. Et mappet verktøy uten manifest-oppføring feiler LUKKET. */
  manifest: ToolManifest;
  confirmations?: ConfirmationGate;
  /**
   * WP-WIRE-FIN: trusted oppslag av målet (f.eks. rommet en betalingsintensjon ligger i) FØR bekreftelseskortet, så det eieren godkjenner er nøyaktig det som kjøres. Kalles aldri i en delegert jobb.
   * `undefined` = ikke aktuelt (parameterne uendret). Implementasjonen eier alle identitets- og step-up-sjekker (`apps/api/src/finance-owner-wiring.ts`).
   */
  resolveTarget?: (key: string, parameters: Record<string, JsonValue>, identity: unknown) => Promise<MeshTargetResolution | undefined>;
  /**
   * WP-JX4b: opplysninger trusted kode legger til på et bekreftelseskort (KUN visning: aldri en del av bindingen og aldri i det modellen ser). `undefined` = ingenting å legge til. En feil her stopper aldri kortet,
   * den sies på kortet. Kjører aldri når `jobContract` er satt.
   */
  describeCard?: (key: string, parameters: Record<string, JsonValue>, identity: unknown) => Promise<string | undefined>;
/** Del 3: delegert jobb - gatewayen håndhever kontraktens `allowed_tools` og eier-/tenant-identitet i tillegg til skjemafilteret. */
  jobContract?: JobContract;
}

/**
 * WP-SECFIX1 (F3-4, L10): taint-grunnen eieren ser på kortet. Kildene er KUN verktøy-id-ene som taintet turen (`untrusted_output:<tool_id>.<action>`, satt av executoren fra definisjonens tillitsmerke) og tale (`untrusted_input:voice`):
 * aldri rå ekstern tekst, og aldri en verdi som ikke har formen til en verktøy-id (en uventet grunn utelates i stedet for å gjengis). Sortert og uten duplikater. Ingen kilder = ingen merknad (`null`).
 */
/**
 * WP-SECFIX1 fiksrunde 1 (F12): et bekreftelseskort er bare ekte når SELVE EXECUTOREN laget det. Kallene executoren har laget kort for huskes her (identitet, ikke innhold): en verktøyoutput kan speile feltene `confirmation_required` og
 * `confirmation_id` uten å kunne sette dette merket, så samtalemotoren viser aldri et kort fra en output som bare ser ut som et.
 */
const EXECUTOR_CARD_CALLS = new WeakSet<object>();
export function markExecutorConfirmationCard(call: object): void { EXECUTOR_CARD_CALLS.add(call); }
export function isExecutorConfirmationCard(call: object): boolean { return EXECUTOR_CARD_CALLS.has(call); }

// Taint-grunnen (F3-4): beskrivelsen står i kommentaren over F12-blokken. Formen til en verktøy-id (bindestrek tillatt i tjenestenavnet, F7) må være lik kopien i dashbordet.
const TOOL_ID_SHAPE = /^[a-z0-9_-]{1,40}\.[a-z0-9_]{1,80}$/;
export function describeTaintNote(reasons: ReadonlyArray<string>): { taint_note: string; untrusted_sources: string[] } | null {
  const direct = new Set<string>();
  const earlier = new Set<string>();
  for (const reason of reasons) {
    if (reason.startsWith("untrusted_output:")) {
      const tool = reason.replace(/^untrusted_output:/, "");
      if (TOOL_ID_SHAPE.test(tool)) direct.add(tool);
    } else if (reason === "untrusted_input:voice") direct.add("taletranskripsjon");
    else if (reason === PASTED_INPUT_REASON) direct.add("innlimt tekst");
    else if (reason.startsWith("history_taint:")) {
      // WP-SECFIX5 (P2): taint som følger samtalen (en merket rad i historikken). Samme kilde-former som over; «ukjent» og alt annet utelates.
      const source = reason.replace(/^history_taint:/, "");
      if (TOOL_ID_SHAPE.test(source)) earlier.add(source);
      else if (source === "input:voice") earlier.add("taletranskripsjon");
      else if (source === PASTED_TAINT_SOURCE) earlier.add("innlimt tekst");
    }
  }
  const sources = new Set([...direct, ...earlier]);
  if (sources.size === 0) return null;
  const sorted = [...sources].sort();
  const suffix = [...earlier].every((s) => direct.has(s)) ? "" : [...direct].length === 0 ? " (tidligere i samtalen)" : " (delvis tidligere i samtalen)";
  // WP-SECFIX30: merket etter innlimt tekst utløper ikke selv, så kortet sier hva som nullstiller det.
  const lasts = sources.has("innlimt tekst") ? "; merket varer til «ny samtale»" : "";
  return { taint_note: `Bygger på ubetrodd innhold fra ${sorted.join(", ")}${suffix}${lasts}`, untrusted_sources: sorted };
}
const taintNoteFor = describeTaintNote;

// Egen grense for den ferdige norske oppsummeringen i en klippet utdata.
const CLIPPED_SUMMARY_MAX_CHARS = 6000;
const SUMMARY_CUT = "…[avkortet]";

/**
 * Utdata over executorens grense blir `{ truncated, preview }`. Har verktøyet levert en ferdig norsk `summary_no` (D-415: det en liten lokal modell videreformidler), beholdes den med egen grense (høyst halve taket), og
 * preview krympes tilsvarende så totalen ikke vokser. Preview begynner uansett ved starten av utdataen (merket `personal_context` leses derfra).
 */
function clippedOutput(output: unknown, serialized: string, max: number): { truncated: true; summary_no?: string; preview: string } {
  const text = (output as { summary_no?: unknown } | null)?.summary_no;
  const limit = Math.min(CLIPPED_SUMMARY_MAX_CHARS, Math.floor(max / 2));
  // For liten grense til at oppsummeringen får plass til merket: kun preview, så taket alltid holder.
  if (typeof text !== "string" || limit < SUMMARY_CUT.length) return { truncated: true, preview: clipUtf16Safe(serialized, max) };
  const summary_no = text.length > limit ? `${clipUtf16Safe(text, limit - SUMMARY_CUT.length)}${SUMMARY_CUT}` : text;
  return { truncated: true, summary_no, preview: clipUtf16Safe(serialized, max - summary_no.length) };
}

export class MeshToolExecutor {
  constructor(
    private readonly toolGateway: ToolGateway,
    private readonly identity: unknown,
    // D-351 (Tobias direkte i chat, live: "ER MANGE FLERE EN DE" - Charlie
    // rapporterte kun ~16 connectorer fra `executive.get_connector_status`,
    // mens `CONNECTOR_REGISTRY` faktisk har 56+). Host-målt (denne økten,
    // `listConnectorStatus()` kjørt direkte mot den ekte registeret): FULL,
    // uforkortet serialisert status er 12 472 tegn - godt over den
    // FORRIGE flate 4000-tegns-grensen, som derfor kappet JSON-arrayet midt
    // i, uten at brukeren fikk noe tydelig varsel (kun et strukturelt
    // `truncated: true`-felt sammen med en RÅ, midt-i-arrayet avkappet
    // JSON-streng - ikke noe et menneske ville lest som "her mangler data").
    // 20 000 gir >60 % headroom over dagens fulle størrelse ETTERSOM
    // registeret vokser videre (nye connectorer legges jevnlig til) - gjelder
    // ALLE meshverktøy uniformt (samme grense brukes for ethvert kall), ikke
    // bare denne ene handlingen, siden andre datatunge lesinger (f.eks.
    // `list_messages` med mange e-poster) kan ramme SAMME bug-klasse.
    private readonly maxOutputChars = 20_000,
    /**
     * Default: kun A/B-read-verktøyene over. Tester/senere faser kan eksponere
     * flere mappinger - autorisasjon (inkl. D-pipeline) håndheves UANSETT i
     * Tool Gateway/Policy per kall, aldri av denne listen (§17).
     */
    private readonly tools: MeshToolMapping[] = MESH_TOOLS,
    /**
     * D-369: eierens RÅ melding i denne samtaleturen (trusted: kommer fra grant-autentisert chat, aldri fra modell/verktøy).
     * Brukes kun til den deterministiske `ownerStatesMemory()`-sjekken for `memory.propose`. Udefinert = aldri auto-godkjenning.
     */
    private readonly turn?: Pick<TurnContext, "user_message"> & Partial<Omit<TurnContext, "user_message">>,
    /** Del 3: manifest + bekreftelsesport. Uten `guards` oppfører executoren seg som før (kun for testhjelpere/legacy kallere). */
    private readonly guards?: MeshToolGuards
  ) {}

  /**
   * D-389: ethvert avslag/feil bærer en deterministisk forklaring (`output.message`) til modellen - hva som skjedde og hva Tobias kan
   * gjøre - så Charlie kan si det på vanlig norsk i stedet for å gjette eller prøve blindt på nytt. Kategorien er uendret.
   */
  private failure(
    call: ToolCallRequest,
    category: string,
    at: string,
    context: ToolFailureContext,
    execution_id = "none"
  ): ToolResultMessage {
    const explained = explainToolFailure(category, context);
    return {
      tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id,
      success: false, output: { ...explained }, error_category: category, at, trust: "internal",
      ...(context.tool_id && context.action ? { source: `${context.tool_id}.${context.action}` } : {})
    };
  }

  /** Klasse A (ren lesing) ifølge gatewayens registrerte definisjon. Enkle test-fakes uten `get`, og ukjente verktøy, regnes IKKE som lesing (konservativt). */
  private isReadOnly(mapped: { tool_id: string; action: string }): boolean {
    const definition = (this.toolGateway as { get?: (toolId: string, action: string) => ToolDefinition | undefined }).get?.(mapped.tool_id, mapped.action);
    return definition?.capability_class === "A";
  }

  /** Tjenestene som faktisk finnes på turens flate (til «verktøyet finnes ikke»-forklaringen). */
  private availableServices(): string[] {
    const surface = this.turn?.surface;
    const granted = surface ? new Set(SURFACE_TOOL_GRANTS[surface].map((g) => `${g.tool_id}.${g.action}`)) : null;
    const ids = new Set<string>();
    for (const t of this.tools) if (!granted || granted.has(`${t.tool_id}.${t.action}`)) ids.add(t.tool_id);
    return [...ids].sort();
  }

  async execute(
    call: ToolCallRequest,
    ctx: { tenant_id: string; session_id?: string; task_id?: string; idempotency_key: string }
  ): Promise<ToolResultMessage> {
    const at = new Date().toISOString();
    const mapped = this.tools.find((t) => t.def.name === call.tool_name);
    if (!mapped) {
      return this.failure(call, "TOOL_NOT_FOUND", at, { ...(this.turn?.surface ? { surface: this.turn.surface } : {}), available_services: this.availableServices() });
    }
    let parameters = (mapped.parameters ? mapped.parameters(call.arguments) : call.arguments) as Record<string, unknown>;
    let storedOwnWords = false;
    if (mapped.tool_id === "memory" && mapped.action === "propose") {
      // D-369: `owner_stated` (og følsomhetsgulvet) settes HER i trusted lag (mappingen over kopierer aldri slike felt fra modell-args), og kun når
      // eierens egen melding uttrykkelig ba om det og dekker innholdet. Ellers (og alltid for modellens egne forslag): karantene.
      const { owner_stated: _ignored, sensitivity_floor: _floor, repeat_keeps_level: _repeat, ...rest } = parameters;
      void _ignored;
      void _floor;
      void _repeat;
      // WP-SECFIX5 (P3, P10b): «eierens uttrykte ønske» kan bare komme fra tekst eieren SKREV selv (`message_origin === "owner_typed"`). Talt tekst (en enhet er ikke en taler) og en bakgrunnsjobbs modellskrevne prompt er aldri eierens ord,
      // og en tur uten oppgitt opprinnelse regnes heller ikke som det (fail-closed). `createTurnContext` tømmer i tillegg `user_message` for slike turer: to uavhengige vern.
      const ownerWords = this.turn?.message_origin === "owner_typed" ? this.turn.user_message : undefined;
      // WP-SECFIX5: en tainted tur (også uten taint-tilstand: fail-closed) krever ALLE betydningsbærende ord i eierens ord, og da lagres eierens egen
      // melding i stedet for modellens tekst. Emnet byttes når det bærer noe eieren ikke skrev.
      const state = { tainted: this.turn?.taint?.tainted !== false, pasted_message_chars: this.turn?.pasted_message_chars };
      const space = ((this.identity as BindableIdentity | undefined)?.memory_space_id ?? "personal") as MemorySpace;
      const stated = ownerStatedMemory(ownerWords, space, String(rest["subject"] ?? ""), String(rest["content"] ?? ""), state);
      // WP-SECFIX5b: i en tainted eller ukjent tur går heller ikke modellens `type` inn i betrodd minne (typen styrer bl.a. om minnet vises som «kommende»: commitment/decision). Lagres som standardtypen; i en ren tur og i karantene uendret.
      const { type: _modelType, ...untyped } = rest;
      void _modelType;
      parameters = stated ? { ...(state.tainted ? untyped : rest), ...stated, owner_stated: true } : rest;
      storedOwnWords = stated !== undefined && state.tainted;
      // WP-SECFIX13 (D-378): turens eget gulv gjelder også modellens forslag (og eierens ord): en låst eller SECRET_RESTRICTED tur gir aldri et lavere nivå enn `special`.
      if (this.turn?.restricted === true || this.turn?.memory_floor === "special") parameters = { ...parameters, sensitivity_floor: "special" };
      // WP-SECFIX27: fikk modellen merkede eller uferdige rader i turen, lagres forslaget strengest med mindre det er eierens uttrykte ønske OG både innholdet og emnet modellen foreslo er eierens egne ord, ord for ord (samme regel som minneuttrekket).
      // Godkjenningen som «uttrykt ønske» (andel av ordene, emnet avgjør ikke) er ikke nok her: nivået krever hvert ord.
      if (this.turn?.history_marked === true || this.turn?.history_unsettled === true) {
        const owner = stated !== undefined ? ownerSupport(ownerWords!) : undefined;
        const ownersOwn = owner !== undefined && owner.supports(String(rest["content"] ?? ""), undefined, { requireAll: true }) && owner.field(String(rest["subject"] ?? ""), { strictNumbers: true, words: true });
        if (!ownersOwn) {
          // Har verken turen selv eller eierens innhold et nivå over `normal`, kommer gulvet bare av historikken: da hever en ordrett gjentakelse av et minne ikke raden.
          const historyOnly = parameters["sensitivity_floor"] === undefined || parameters["sensitivity_floor"] === "normal";
          parameters = { ...parameters, sensitivity_floor: "special", ...(historyOnly ? { repeat_keeps_level: true } : {}) };
        }
      }
    }
    if (mapped.scope_bindings && mapped.scope_bindings.length > 0) {
      parameters = bindScopeFields(parameters, mapped.scope_bindings, this.identity as BindableIdentity);
    }
    const key = `${mapped.tool_id}.${mapped.action}`;
    const turn = this.turn;
    const failCtx: ToolFailureContext = { tool_id: mapped.tool_id, action: mapped.action, ...(turn?.surface ? { surface: turn.surface } : {}) };
    // 1. Hard flate-allowlist (forsvar i dybden - utvalget skal allerede ha filtrert): et verktøy utenfor flaten utføres ALDRI.
    if (turn?.surface && !SURFACE_TOOL_GRANTS[turn.surface].some((g) => `${g.tool_id}.${g.action}` === key)) {
      return this.failure(call, "TOOL_NOT_ON_SURFACE", at, failCtx);
    }
    // 2. Kallgrenser per tur (JARVIS-028): aldri ubegrenset verktøy-fan-out.
    if (turn?.limits && turn.calls) {
      if (turn.calls.total >= turn.limits.max_total_calls) {
        return this.failure(call, "TOOL_CALL_LIMIT", at, failCtx);
      }
      turn.calls.total += 1;
    }
    // 2b. Q-50 B (D-450): modellstyrte GitHub-kall er låst til eierens konfigurerte repo (`JARVIS_GITHUB_ALLOW_OTHER_REPOS=true` åpner). Sjekkes FØR bekreftelsesporten, så et låst kall aldri lager et bekreftelseskort.
    if (mapped.tool_id === "github") {
      const violation = githubRepoLockViolation(mapped.action, parameters["repo"] as JsonValue | undefined);
      if (violation) return this.failure(call, "GITHUB_REPO_LOCKED", at, { ...failCtx, repo_requested: violation.requested, repo_allowed: violation.allowed });
    }
    // 2c. WP-WIRE-FIN: finn målet for en handling i eierens egne rom (trusted kode) FØR bekreftelsesporten, så kortet viser - og godkjenningen kjører - de samme parameterne. Aldri i en delegert jobb.
    if (this.guards?.resolveTarget && !this.guards.jobContract) {
      const target = await this.guards.resolveTarget(key, parameters as Record<string, JsonValue>, this.identity);
      if (target !== undefined) {
        if (!target.ok) return this.failure(call, target.reason, at, failCtx);
        parameters = target.parameters;
      }
    }
    // 3. Manifest + taint-port: i en tainted tur krever C/D og utgående/betalt/ekstern skriving en NY, bundet eier-bekreftelse.
    if (this.guards) {
      const entry = this.guards.manifest.get(key);
      if (!entry) {
        return this.failure(call, "TOOL_NOT_IN_MANIFEST", at, failCtx);
      }
      // D-382: handlingsnivået krever ALLTID eierens bundne bekreftelse (ikke bare i en tainted tur) - godkjenningen utfører kallet
      // i trusted lag (/confirmations), så modellen skal aldri kalle verktøyet på nytt.
      const isAct = CHAT_ACT_TIER_KEYS.has(key);
      const tainted = turn?.taint?.tainted === true;
      const taintedNeeds = tainted && requiresConfirmationWhenTainted(entry);
      // WP-SECFIX29 (SECURITY_MODEL §2): i en urent tur er et lesekall med modellvalgt tekst til en tredjepart utgående. Uten bekreftelse går bare eierens egne skrevne ord (se `read-egress.ts`).
      let outboundRead = false;
      if (tainted && entry.effect === "read") {
        const read = decideTaintedRead({
          key, parameters: parameters as Record<string, JsonValue>,
          ownerMessage: turn?.message_origin === "owner_typed" ? turn.user_message : undefined,
          spoken: turn?.message_origin === "spoken" ? turn.spoken_lookup : undefined,
          boundFields: mapped.scope_bindings ?? []
        });
        if (read.kind === "owner_words") parameters = read.parameters;
        outboundRead = read.kind === "confirm";
      }
      if (isAct || taintedNeeds || outboundRead) {
        const gate = this.guards.confirmations;
        const identity = this.identity as { tenant_id: string; person_id: string; device_id?: string; session_id?: string };
        // WP-N1 (F2-A1): en bekreftelse opprettet i en begrenset tur bærer `restricted_turn`, så godkjenningsruten kan utføre en delegert jobb med `restrictedOrigin`. Begrenset = låst tur eller minnegulv (WP-SECFIX13, uansett vakt).
        // WP-SECFIX27: en delegering fra en tur med merkede eller uferdige rader bærer i tillegg den grunnen, så godkjenningen gir jobben samme `history_origin`.
        const fromHistory = key === "tasks.delegate_background_task" ? historyOriginOf(turn) : undefined;
        const reasons = [...(turn?.taint?.reasons ?? []), ...(isAct ? ["owner_action_tier"] : []), ...(outboundRead ? [OUTBOUND_READ_REASON] : []), ...(turn?.restricted === true || turn?.memory_floor === "special" ? [RESTRICTED_TURN_REASON] : []), ...(fromHistory === "marked" ? [HISTORY_MARKED_TURN_REASON] : fromHistory === "unsettled" ? [HISTORY_UNSETTLED_TURN_REASON] : [])];
        // WP-SECFIX1 (F1-1, L1/L2): det eieren godkjenner bygges HER, av trusted kode, fra de BUNDNE parameterne (samme `describeBoundCall` som rådets forslagsvei og det lagrede kortet). Kan settet ikke vises i sin helhet (for stort) eller inneholder
        // det usynlige tegn, avvises kallet med en egen kode FØR en bekreftelse opprettes - aldri en kuttet eller «renset» visning. Sjekken står foran porten, så et avvist sett heller ikke kan forbruke en eksisterende bekreftelse.
        // WP-SECFIX1 (F9): masseinnhold (filinnhold, regnearkverdier) kan vises som sammendragslinje KUN i en REN tur. I en tur med ubetrodd innhold er det strenge kortet det eneste som finnes.
        // Fiksrunde 2 (F6): to ledd som hvert for seg må holde: turen er ikke tainted, OG hver grunn i listen er kjent ren (`turnIsClean` er en positiv liste, så en ukjent grunn gir det strenge kortet).
        const cleanTurn = turn?.taint?.tainted !== true && turnIsClean(reasons);
        const describe = () => describeBoundCall(parameters as Record<string, JsonValue>, { allowBulkDigest: cleanTurn, tool_id: mapped.tool_id, action: mapped.action });
        const cardDenied = (reason: "hidden_characters" | "too_complex_for_card" | "too_large_for_card" | "recipient_hidden") => {
          if (reason === "recipient_hidden") return this.failure(call, "CONFIRMATION_RECIPIENT_HIDDEN", at, failCtx);
          if (reason === "hidden_characters") return this.failure(call, "CONFIRMATION_HIDDEN_CHARACTERS", at, failCtx);
          if (reason === "too_complex_for_card") return this.failure(call, "CONFIRMATION_TOO_COMPLEX_FOR_CARD", at, failCtx);
          const blockedByTaint = !cleanTurn && bulkContentKeys(mapped.tool_id, mapped.action).some((k) => k in (parameters as Record<string, unknown>));
          return this.failure(call, "CONFIRMATION_TOO_LARGE_FOR_CARD", at, blockedByTaint ? { ...failCtx, bulk_blocked_by_taint: true } : failCtx);
        };
        let bound = describe();
        if (!bound.ok) return cardDenied(bound.reason);
        // WP-SECFIX29: et utgående oppslag binder og sender NØYAKTIG det kortet viser. Tekst kortet ville skjult (en hemmelighet) sendes aldri.
        if (outboundRead) {
          const shown = asShownOnCard(parameters as Record<string, JsonValue>);
          if (shown === undefined) return this.failure(call, "OUTBOUND_READ_SECRET_TEXT", at, failCtx);
          parameters = shown;
          bound = describe();
          if (!bound.ok) return cardDenied(bound.reason);
        }
        // Kun chatten (aldri en jobb, som `resolveTarget`): opplysningene hører til kortet eieren leser der.
        const extra = this.guards.jobContract ? undefined
          : await this.guards.describeCard?.(key, parameters as Record<string, JsonValue>, this.identity).catch(() => "⟦Tilleggsopplysninger kunne ikke hentes⟧");
        const check = gate
          ? await gate.checkAndConsume({ tool_id: mapped.tool_id, action: mapped.action, parameters: parameters as Record<string, JsonValue> }, identity, reasons, { allowBulkDigest: cleanTurn, ...(extra !== undefined ? { display: extra } : {}) })
          : ({ ok: false, reason: "confirmation_unavailable" } as { ok: false; reason: string; confirmation_id?: string });
        if (!check.ok) {
          // WP-MC4b (anti-MFA-fatigue, kun med flagget `JARVIS_MC_COMPANY_LOCK=enforce`): prompt-vakten nektet et NYTT prompt, så INGEN bekreftelse er opprettet. Meldingen sier det som det er (ikke «lagt til bekreftelse»), og modellen skal ikke prøve igjen nå.
          const promptBlocked = check.reason === "approval_prompt_rate_limited" || check.reason === "approval_prompt_suppressed";
          if (!promptBlocked) markExecutorConfirmationCard(call);
          return {
            tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: "none",
            success: false,
            output: {
              confirmation_required: !promptBlocked,
              confirmation_id: check.confirmation_id ?? null,
              status: check.reason,
              message: promptBlocked
                ? "Det er sendt for mange godkjenningsforespørsler nylig (eller denne ble nylig avvist eller ikke besvart), så ingen ny forespørsel er sendt. Ikke prøv igjen nå - spør hva eieren vil i stedet."
                : check.reason === "confirmation_rejected"
                ? "Eieren avviste denne handlingen. Ikke prøv igjen - spør hva eieren vil i stedet."
                : outboundRead
                ? "Oppslaget venter på eierens godkjenning (knapp i chatten/dashbordet): kortet viser nøyaktig hva som sendes ut. Ingenting er sendt. Si kort at det venter, og kall IKKE verktøyet på nytt. Etter godkjenning vises resultatet for eieren."
                : "Handlingen er lagt til bekreftelse. Si kort at den venter på eierens godkjenning (knapp i chatten/dashbordet). Kortet viser eieren de bundne detaljene (mottaker, mål, beløp og alle felt), så ikke beskriv dem selv. Når eieren godkjenner, utføres handlingen automatisk - kall IKKE verktøyet på nytt.",
              // WP-SECFIX1 (L1, L10): det kortet viser eieren er bygd av trusted kode fra de bundne parameterne (`detail`), og taint-grunnen (`taint_note`) navngir kun verktøy-id-er. `conversation.ts` flytter begge til klienten og holder dem UTE av det modellen ser.
              ...(promptBlocked ? {} : { detail: extra === undefined ? bound.detail : `${bound.detail}\n${extra}`, ...(taintNoteFor(turn?.taint?.reasons ?? []) ?? {}) })
            },
            error_category: check.reason.toUpperCase(), at, trust: "internal", source: key
          };
        }
      }
    }
    const historyOrigin = historyOriginOf(this.turn);
    const result = await this.toolGateway.execute({
      identity: this.identity as never,
      tool_id: mapped.tool_id,
      action: mapped.action,
      parameters: parameters as never,
      idempotency_key: ctx.idempotency_key,
      ...(ctx.task_id !== undefined ? { task_id: ctx.task_id } : {}),
      ...(this.guards?.jobContract ? { jobContract: this.guards.jobContract } : {}),
      // D-317: `call.provider`/`.model` er stemplet av selve adapteren som genererte
      // DENNE turen (se ToolCallRequest sitt filhode i provider-adapters) - ALDRI fra
      // modell-oppgitte argumenter, SAMME trusted-lag-kanal som identity/approval.
      servingModel: { provider: call.provider, model: call.model },
      // WP-N1 (F-A2): turen er begrenset (satt av samtalemotoren, aldri fra argumentene) - en delegert bakgrunnsjobb får da leveringen sin lagret begrenset. WP-SECFIX13: også turens minnegulv teller, uansett vakt. Ellers ingen ny nøkkel.
      ...(this.turn?.restricted === true || this.turn?.memory_floor === "special" ? { restrictedOrigin: true as const } : {}),
      // WP-SECFIX27: merkede eller uferdige rader i turen (se `historyOriginOf`).
      ...(historyOrigin !== undefined ? { historyOrigin } : {})
    });
    if (!result.ok) {
      // WP-K (delta-review L-1): ukjent utfall på en HANDLING gir «ikke kjør på nytt» (retry never); en ren lesing (klasse A) har ingenting å ha utført og beholder «prøv igjen senere».
      const readOnly = isUnconfirmedOutcomeReason(result.reason) && this.isReadOnly(mapped);
      return this.failure(call, result.reason, at, readOnly ? { ...failCtx, read_only: true } : failCtx, ctx.idempotency_key);
    }
    let output: unknown = result.data ?? null;
    // WP-SECFIX5: i en urent tur er det eierens egen melding som er lagret, ikke forslagsteksten: si det, så modellen ikke oppgir sin egen formulering som lagret.
    if (storedOwnWords && (output as { status?: unknown } | null)?.status === "approved") {
      output = { status: "approved", note: "Lagret som minne: eierens egen melding, ordrett - ikke forslagsteksten, fordi turen bygger på innhold utenfra." };
    }
    const serialized = JSON.stringify(output);
    let truncated = false;
    if (serialized && serialized.length > this.maxOutputChars) {
      output = clippedOutput(output, serialized, this.maxOutputChars);
      truncated = true;
    }
    // Del 3: tillit bevares fra verktøydefinisjonen (aldri fra modellen), og ubetrodd output TAINTER turen deterministisk.
    if (result.output_trust === "untrusted") turn?.taint?.mark(`untrusted_output:${key}`);
    return {
      tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: ctx.idempotency_key,
      success: true, output, at,
      trust: result.output_trust, source: key, bounds: { truncated, max_chars: this.maxOutputChars }
    };
  }
}

/**
 * Del 3 (JARVIS-005/012): skjemaene en delegert jobb får se = kun mappinger kontrakten eksplisitt tillater (`tool_id` eller
 * `tool_id.action`) OG som bakgrunnsflaten har tildelt. Samme regel håndheves igjen ved utførelse (gateway + executor).
 * WP-SECFIX13: minneverktøy tilbys bare når kontrakten gir et gyldig minnerom.
 */
export function filterMeshToolsForJob(mappings: ReadonlyArray<MeshToolMapping>, contract: Pick<JobContract, "allowed_tools" | "allowed_memory_spaces">): MeshToolMapping[] {
  const granted = new Set(SURFACE_TOOL_GRANTS.background.map((g) => `${g.tool_id}.${g.action}`));
  const hasSpace = jobMemorySpace(contract) !== undefined;
  return mappings.filter((m) => granted.has(`${m.tool_id}.${m.action}`) && jobContractAllows(contract.allowed_tools, m.tool_id, m.action)
    && (hasSpace || !MEMORY_SCOPED_TOOL_IDS.includes(m.tool_id)));
}

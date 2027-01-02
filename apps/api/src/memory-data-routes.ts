// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import {
  MEMORY_DATA_PATH, MEMORY_DATA_SCOPE_KINDS, MEMORY_DATA_TOOL_ID, MEMORY_EXPORT_FORMATS, isValidIdempotencyKey, isValidPlanDigest, toMarkdownExport,
  type MemoryDataResult, type MemoryDataScopeInput, type MemoryDataScopeKind, type MemoryDataService, type MemoryExportRenderer
} from "./memory-data.ts";

/**
 * WP-H3 (JARVIS-060): `POST /owner/memory-data` - eierens eksport av minne, slettplan (tørrkjøring) og bekreftet sletting (tjenesten: `memory-data.ts`). DORMANT: uten `deps.memoryData` (satt av `main.ts` KUN med
 * `JARVIS_CONTROL_CENTER_MEMORY_ERASURE=on`) finnes ikke ruten (404, identisk med main). Ruten er ALDRI et modellverktøy: den går ikke gjennom `ToolGateway`, og ingen modell kan nå den.
 *
 * Identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet (`authed` avviser identitetsfelt og ukjente felt FØR grantet løses): kroppen velger kun HVA som eksporteres/slettes (`scope` + `space`), aldri hvem
 * eller hvilken tenant. Rekkefølge: kropp/grant (`authed`) -> kun den suverene eieren (`requireOwner`, fail-closed, `tool.denied`-revisjon ved avslag) -> step-up (signert enhet + eier-kanal) for ALLE tre handlinger ->
 * felt og typer -> tjenesten. En ikke-eier får derfor alltid 403 uansett kroppens form, og ingenting om rutens regler lekkes.
 *
 * Bekreftelsen er TYPET: `erase` krever `confirm: true` OG `confirm_plan_digest` lik digesten til en fersk slettplan (hent den med `erasure_plan`); mangler/avviker den svarer ruten 409 med planen, og ingenting slettes.
 * Svarene bærer faste koder og tellere, aldri innhold utenom selve eksporten, og er `cache-control: no-store`.
 */
export const MEMORY_DATA_ACTIONS = ["export", "erasure_plan", "erase"] as const;
export type MemoryDataAction = (typeof MEMORY_DATA_ACTIONS)[number];
/** Kroppens felt (i tillegg til `grant_token`). `request_id`/`person_id`/`tenant_id`/`memory_space` er bevisst IKKE med: identitet kommer fra grantet. */
export const MEMORY_DATA_BODY_KEYS = ["action", "scope", "space", "include_health", "idempotency_key", "confirm", "confirm_plan_digest"] as const;

/** Kroppen er liten (felt med faste former); alt over dette er feil, ikke en stor forespørsel. */
const MAX_BODY_BYTES = 4_096;

export interface MemoryDataApiDeps {
  service: Pick<MemoryDataService, "export" | "plan" | "erase">;
  /** WP-WIRE1a: satt KUN med `JARVIS_MEMORY_EXPORT_MARKDOWN=on` (`main.ts`). Uten den er `format` et ukjent felt, akkurat som før. */
  renderMarkdown?: MemoryExportRenderer;
}

export interface MemoryDataRouteHelpers {
  /** Kropp -> forbudte identitetsfelt -> hvitelistede felt -> grant -> enhets-rate-limit (server.ts `authedRequest`). Sender selv svar og gir `null` ved avslag. */
  authed(allowedKeys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  /** Eier-porten (`deps.ownerGate`); sender selv `403 owner_required` og gir `false` ved avslag. */
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  /** Step-up (`stepUpDenial`): `undefined` = godkjent, ellers årsakskoden (signert enhet + eier-kanal kreves). */
  stepUp(identity: IdentityContext, action: string): string | undefined;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

const NO_STORE = { "cache-control": "no-store" } as const;

/** Returnerer `true` når ruten er håndtert (svar sendt), `false` når stien/metoden ikke er denne ruten (serveren faller da til sin vanlige 404). */
export async function handleMemoryDataRoute(req: IncomingMessage, pathname: string, deps: MemoryDataApiDeps, h: MemoryDataRouteHelpers): Promise<boolean> {
  if (pathname !== MEMORY_DATA_PATH || req.method !== "POST") return false;
  const markdown = deps.renderMarkdown;
  const authed = await h.authed(markdown === undefined ? MEMORY_DATA_BODY_KEYS : [...MEMORY_DATA_BODY_KEYS, "format"], MAX_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const rawAction = body["action"];
  const action: MemoryDataAction | undefined = typeof rawAction === "string" && (MEMORY_DATA_ACTIONS as readonly string[]).includes(rawAction) ? (rawAction as MemoryDataAction) : undefined;
  const label = action ?? "unknown";

  if (!(await h.requireOwner(identity, { tool_id: MEMORY_DATA_TOOL_ID, action: label }))) return true;
  const stepUp = h.stepUp(identity, `memory_data_${label}`);
  if (stepUp !== undefined) {
    h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
    return true;
  }
  const bad = (reason: string): true => {
    h.json(400, { error: "malformed_request", reason, request_id: requestId }, NO_STORE);
    return true;
  };
  if (action === undefined) return bad("action_not_allowed");

  // Omfang: `scope` er påkrevd; `space` kun for `memory_space` (selve verdien valideres mot områdeenumet i tjenesten).
  const scopeRaw = body["scope"];
  if (typeof scopeRaw !== "string" || !(MEMORY_DATA_SCOPE_KINDS as readonly string[]).includes(scopeRaw)) return bad("scope");
  const kind = scopeRaw as MemoryDataScopeKind;
  const space = body["space"];
  if (kind === "memory_space") {
    if (typeof space !== "string" || space.length === 0 || space.length > 40) return bad("space");
  } else if (space !== undefined) {
    return bad("space_not_allowed");
  }
  const input: MemoryDataScopeInput = kind === "memory_space" ? { kind, space: space as string } : { kind };

  // Felt som hører til én handling avvises på de andre: en `confirm: true` sendt til `erasure_plan` skal aldri kunne leses som en utført sletting.
  const eraseOnly = (["idempotency_key", "confirm", "confirm_plan_digest"] as const).some((key) => body[key] !== undefined);
  if (action !== "erase" && eraseOnly) return bad("field_not_allowed_for_action");
  const format = markdown === undefined ? undefined : body["format"];
  if (action !== "export" && (body["include_health"] !== undefined || format !== undefined)) return bad("field_not_allowed_for_action");

  let result: MemoryDataResult<unknown>;
  if (action === "export") {
    const includeHealth = body["include_health"];
    if (includeHealth !== undefined && typeof includeHealth !== "boolean") return bad("include_health");
    if (format !== undefined && !(MEMORY_EXPORT_FORMATS as readonly unknown[]).includes(format)) return bad("format");
    // Formen går med til revisjonen (lukket verdi) KUN når Markdown-valget finnes; uten det er kallet og raden som før.
    const exported = await deps.service.export(identity, input, { includeHealth: includeHealth === true, ...(markdown !== undefined ? { format: format === "markdown" ? "markdown" as const : "json" as const } : {}) });
    result = format === "markdown" && markdown !== undefined && exported.ok ? { ok: true, data: toMarkdownExport(exported.data, markdown) } : exported;
  } else if (action === "erasure_plan") {
    result = await deps.service.plan(identity, input);
  } else {
    const key = body["idempotency_key"];
    const confirm = body["confirm"];
    const digest = body["confirm_plan_digest"];
    if (!isValidIdempotencyKey(key)) return bad("idempotency_key");
    if (confirm !== undefined && typeof confirm !== "boolean") return bad("confirm");
    if (digest !== undefined && !isValidPlanDigest(digest)) return bad("confirm_plan_digest");
    result = await deps.service.erase(identity, input, { idempotencyKey: key, confirm: confirm === true, confirmPlanDigest: digest });
  }

  if (result.ok) {
    h.json(200, { ok: true, data: result.data }, NO_STORE);
    return true;
  }
  h.json(result.status, { error: result.error, ...(result.reason !== undefined ? { reason: result.reason } : {}), ...(result.plan !== undefined ? { data: { plan: result.plan, writes: false } } : {}), request_id: requestId }, NO_STORE);
  return true;
}

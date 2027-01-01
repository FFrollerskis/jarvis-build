// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { COMMS_PEPPER_REF, PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS, WEBHOOK_SECRET_REFS } from "@jarvis/comms";
import type { FreezeResolution, RevokeResolution } from "@jarvis/owner-controls";
import { FREEZE_TARGET_ALIASES } from "@jarvis/policy";
import { TELEPHONY_WEBHOOK_SECRET_REF } from "@jarvis/telephony";
import {
  CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, PERSONAL_SECRET_REFS, connectorRefGroup, type ConnectorDefinition, type ToolDefinition
} from "@jarvis/tool-gateway";
import { connectorViews } from "./control-center/integration.ts";
import { MODEL_FREEZE_PREFIX, echoName, freezeTargetError, knownModelProviders, providerCredentialRefs } from "./provider-pause.ts";

/**
 * WP-SECFIX3 (L1 c / L2): «utført» skal aldri bety at ingenting ble stanset.
 *
 * `freeze_connector` og `revoke_credential` var rene skrivinger til `owner_control_state`: alt som var skrevet fikk «Utført», også mål ingen kodevei leser (en connector-REGISTER-id som `gmail`, en ref ingen leser kjenner). Denne filen er den ene,
 * delte vurderingen av hva et mål faktisk stopper, koblet inn i den ENESTE skrivveien (`OwnerControlsService`, via `createOwnerControlsService`):
 *
 *  - FRYS: godtas kun et registrert `tool_id`, en connector-id håndhevelsen kan utlede (`connector_ids_for`: finance, comms, growth, personal), `model:<kjent leverandør>`, eller en connector-REGISTER-id som oversettes til verktøyene den eier
 *    (`gmail` -> `email`, `google_calendar` -> `calendar`, ...; samme oversettelse som kontrollsenteret bruker). `git` er et kjent alias for `github`; `home_assistant`/`home-assistant` fryser begge formene. `owner_controls` kan ikke fryses (selvgjenoppretting).
 *    Alt annet avvises med en kode som navngir gyldige mål (`unknown_freeze_target`). Det som lagres er de OVERSATTE id-ene, og gatewayen håndhever dem for alle handlinger som bruker connectorens credential (`freeze-coverage.ts`).
 *  - TILBAKEKALL: godtas kun en ref en kodevei faktisk leser: et registrert verktøys credential (og hele konnektorens refs), en bygd konnektors ref, finance-/comms-leverandørenes refs, modellleverandørenes nøkler eller en kjent direkte leser
 *    (webhook-hemmeligheter m.fl., lest gjennom den revokasjonsbevisste leseren). Svaret sier hva som håndhever den (`enforced_by`: kun håndhevere som faktisk stopper refen), og en `IKKE:<hva>`-merking sist når en lesevei tilbakekallet ikke når (`PARTLY_ENFORCED`, `GROUP_ONLY`). En ref ingen kodevei
 *    kjenner avvises (`unknown_revoke_ref`), og en kjent ref som leses uten tilbakekallingsvakt (en annen prosess, eller rått fra miljøet) avvises ærlig (`revoke_ref_not_enforced`, årsak i `KNOWN_UNENFORCED`).
 *
 * Avvisningskodene gjengir aldri innlimt tekst som ikke er et navn: kun en navn-formet streng står i koden (avkortet), alt annet som `len=<antall tegn>` (`echoName` i `provider-pause.ts`).
 * Opphevelse (`unfreeze_connector`/`restore_credential`) er ALLTID tillatt, også for gamle mål som aldri hadde virkning.
 */

export interface OwnerControlTargetCatalog {
  /** De registrerte verktøydefinisjonene (lat, slik at oppslaget alltid ser dagens register). */
  tools: () => readonly ToolDefinition[];
  registry?: readonly ConnectorDefinition[];
  env?: NodeJS.ProcessEnv;
}

const NOT_BUILT = new Set<ConnectorDefinition["category"]>(["backlog", "backlog_d64_gate"]);

/**
 * Feilkodene må overleve to ting: (1) transporten viser kun de første 80 tegnene av en feil (`tool_failed:<kode>`, og `executive.*` legger enda et `tool_failed:` foran), så HELE koden inkl. gyldige mål skal være høyst 68 tegn; (2) feilteksten
 * går gjennom `scanForSecrets`, som leser `<navn med secret/token/credential>:<verdi>` som en hemmelighet - kodenavnene under har derfor ingen slike ord foran kolonet. Begge deler er låst av en test (`clipRedacted(kode, 80)` er uendret).
 */
export const FREEZE_VALID_TARGETS_HINT = ";valid=tool|connector|model:<p>";

/** Begge formene av Home Assistant-navnet håndheves ulike steder (verktøyet `home-assistant`, connector-id-en `home_assistant`): en frys må dekke begge. */
const HOME_ASSISTANT_FORMS = ["home_assistant", "home-assistant"] as const;

/** Refs som leses direkte (utenom ToolGateway) i api/worker via den revokasjonsbevisste leseren. En drift-test låser at hver bokstavelig lesing i kildekoden står i registeret, verktøyene eller denne listen. */
export function directReaderRefs(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const refs = new Set<string>([
    "JARVIS_STRIPE_WEBHOOK_SECRET", "JARVIS_VIPPS_WEBHOOK_SECRET", "JARVIS_NEONOMICS_WEBHOOK_API_KEY", "JARVIS_PRODUCT_USAGE_WEBHOOK_SECRET", "JARVIS_FIKEN_COMPANY_SLUG",
    ...Object.values(WEBHOOK_SECRET_REFS), COMMS_PEPPER_REF, ...Object.values(PERSONAL_SECRET_REFS), TELEPHONY_WEBHOOK_SECRET_REF
  ]);
  const oidc = env["JARVIS_OIDC_CLIENT_SECRET_REF"]; // NAVNET på OIDC-klienthemmeligheten i vaulten (konfigurert per miljø)
  if (oidc !== undefined && oidc.length > 0) refs.add(oidc);
  return refs;
}

/**
 * Refs som er kjent MEN ikke håndheves av noen kodevei i dag. Avvises ærlig med årsak i stedet for å meldes som utført (og i stedet for `unknown_revoke_ref`, som sier at ingen kodevei leser den):
 *  - `voice_reads_env`: stemmegatewayen er en egen prosess som leser nøkkelen fra sitt eget miljø;
 *  - `read_raw_env`: api og/eller worker leser verdien rett fra miljøet, utenom den revokasjonsbevisste leseren (Wallester webhook-basic-auth, Google Ads utviklertoken). `DEFERRED`: leses de bak leseren senere, skal oppføringen fjernes
 *    (en test låser at ingen annen kodevei eier dem, så en stale oppføring ikke skjuler en ekte vei).
 */
const KNOWN_UNENFORCED: Readonly<Record<string, string>> = {
  JARVIS_DEEPGRAM_API_KEY: "voice_reads_env",
  JARVIS_ELEVENLABS_API_KEY: "voice_reads_env",
  JARVIS_WALLESTER_WEBHOOK_BASIC_USER: "read_raw_env",
  JARVIS_WALLESTER_WEBHOOK_BASIC_PASSWORD: "read_raw_env",
  JARVIS_GOOGLE_ADS_DEVELOPER_TOKEN: "read_raw_env"
};

/**
 * Refs som GODTAS (en kodevei stopper dem), men som i tillegg har en lesevei tilbakekallet ikke når. Svaret får en `IKKE:<hva som ikke stoppes>`-merking SIST i `enforced_by`, så eieren ser hullet i stedet for å tro at alt er stanset:
 *  - `voice_gateway_stt_tts`: stemmegatewayen bruker `OPENAI_API_KEY` for tale (egen prosess);
 *  - `langfuse_trace_sink`: trace-sinken leser nøkkelen fra miljøet ved oppstart og fortsetter å eksportere til neste omstart (verktøykallene stoppes av gatewayen);
 *  - `running_telegram_poller`: den innkommende Telegram-polleren leser token og chat-id én gang ved oppstart. En kjørende poller beholder dem til neste omstart (etter omstart med tilbakekalt ref starter den ikke);
 *  - `worker_webhook_reader`: workeren leser webhook-hemmelighetene for Stripe, Vipps og Neonomics rett fra miljøet (api-lesingen er håndhevet; workeren har ingen innkommende webhook-vei i dag).
 */
const PARTLY_ENFORCED: Readonly<Record<string, string>> = {
  OPENAI_API_KEY: "voice_gateway_stt_tts",
  LANGFUSE_SECRET_KEY: "langfuse_trace_sink",
  JARVIS_TELEGRAM_TOKEN: "running_telegram_poller",
  JARVIS_TELEGRAM_CHAT_ID: "running_telegram_poller",
  JARVIS_STRIPE_WEBHOOK_SECRET: "worker_webhook_reader",
  JARVIS_VIPPS_WEBHOOK_SECRET: "worker_webhook_reader",
  JARVIS_NEONOMICS_WEBHOOK_API_KEY: "worker_webhook_reader"
};

/**
 * Refs en bygd connector eier, men som BARE leses utenom den revokasjonsbevisste leseren: OAuth-klientens id og hemmelighet leses av transporten selv (Google: hvelvet først og miljøet som reserve; Fiken: miljøet). Tilbakekall
 * stopper dem kun gjennom ToolGateway-gruppen (hele connectoren nektes), så svaret oppgir IKKE `secret_reader` (leseren er ikke involvert) og merkes `IKKE:<hva>` sist:
 *  - `google_oauth_client_reader`: klient-id og -hemmelighet for Google-connectorene;
 *  - `fiken_oauth_client_reader`: klient-id og -hemmelighet for Fiken.
 */
const GROUP_ONLY: Readonly<Record<string, string>> = {
  JARVIS_GOOGLE_CLIENT_ID: "google_oauth_client_reader",
  JARVIS_GOOGLE_CLIENT_SECRET: "google_oauth_client_reader",
  JARVIS_FIKEN_CLIENT_ID: "fiken_oauth_client_reader",
  JARVIS_FIKEN_CLIENT_SECRET: "fiken_oauth_client_reader"
};

/** Oppslag som aldri treffer prototypen (`__proto__`, `constructor`): kun egne nøkler i tabellen. */
function ownEntry(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** `IKKE`-merkingen tilbakekallingssvaret gir refen (`undefined` = ingen kjent lesevei går utenom). Selvdiagnosen leser samme oppslag, så den aldri sier mer enn svaret. */
export function unreachedByRevocation(ref: string): string | undefined {
  return ownEntry(PARTLY_ENFORCED, ref) ?? ownEntry(GROUP_ONLY, ref);
}

function allKnownRefs(deps: OwnerControlTargetCatalog, registry: readonly ConnectorDefinition[]): string[] {
  return [
    ...registry.flatMap((c) => [...c.credential_refs, ...(c.optional_credential_refs ?? [])]),
    ...deps.tools().map((d) => d.credential_ref),
    ...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS),
    ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS)
  ];
}

/**
 * Connector-id-ene definisjonene SELV erklærer ut fra en løst credential: finance (stripe/vipps/fiken/neonomics), comms, growth, personal (bil, Home Assistant). Avgjør hva en frys LAGRER.
 * Registerdekningen (`withFreezeCoverage`) håndheves i tillegg, men endrer bevisst ikke hva som lagres (`declared_connector_ids_for`).
 */
function derivableConnectorIds(deps: OwnerControlTargetCatalog, registry: readonly ConnectorDefinition[]): Set<string> {
  const ids = new Set<string>();
  const refs = new Set(allKnownRefs(deps, registry));
  for (const def of deps.tools()) {
    const declared = def.declared_connector_ids_for ?? def.connector_ids_for;
    if (declared === undefined) continue;
    for (const ref of refs) for (const id of declared(ref)) ids.add(id);
  }
  return ids;
}

export function createFreezeTargetResolver(deps: OwnerControlTargetCatalog): (target: string) => FreezeResolution {
  const registry = deps.registry ?? CONNECTOR_REGISTRY;
  const env = deps.env ?? process.env;
  return (id) => {
    if (id === "owner_controls") return { ok: false, code: "freeze_target_not_stoppable:owner_controls" }; // eierverktøyet kan aldri fryses ut av sin egen frys
    if (id.startsWith(MODEL_FREEZE_PREFIX)) {
      const invalid = freezeTargetError(id, knownModelProviders(registry, env));
      return invalid === null ? { ok: true, targets: [id] } : { ok: false, code: invalid };
    }
    const defs = deps.tools();
    const toolIds = new Set(defs.map((d) => d.tool_id));
    const connectorIds = derivableConnectorIds(deps, registry);
    const targets = new Set<string>();
    const aliasTargets = Object.prototype.hasOwnProperty.call(FREEZE_TARGET_ALIASES, id) ? FREEZE_TARGET_ALIASES[id] : undefined;
    for (const alias of aliasTargets ?? []) targets.add(alias);
    if (toolIds.has(id)) targets.add(id);
    if (connectorIds.has(id)) targets.add(id);
    if ((HOME_ASSISTANT_FORMS as readonly string[]).includes(id)) for (const form of HOME_ASSISTANT_FORMS) targets.add(form);
    const view = connectorViews(registry, defs, new Map()).find((v) => v.def.id === id && v.built);
    if (view !== undefined) {
      if (view.freeze_target !== null) targets.add(view.freeze_target);
      else if (targets.size === 0) for (const toolId of view.tool_ids) targets.add(toolId);
    }
    if (targets.size > 0) return { ok: true, targets: [...targets] };
    const hint = registry.some((c) => c.id === id && c.category === "model_provider") ? `;use=${MODEL_FREEZE_PREFIX}${id}` : registry.some((c) => c.id === id && NOT_BUILT.has(c.category)) ? ";connector_not_built" : FREEZE_VALID_TARGETS_HINT;
    return { ok: false, code: `unknown_freeze_target:${echoName(id, "id", 14)}${hint}` };
  };
}

/** Begge vurderingene som `OwnerControlsService`-valgene `freezeTargetResolver`/`revokeTargetResolver`, bygd fra ett og samme verktøyregister (`createOwnerControlsService` tar dem som fjerde argument). */
export function ownerControlTargetResolvers(deps: OwnerControlTargetCatalog): { freezeTargetResolver: (target: string) => FreezeResolution; revokeTargetResolver: (ref: string) => RevokeResolution } {
  return { freezeTargetResolver: createFreezeTargetResolver(deps), revokeTargetResolver: createRevokeTargetResolver(deps) };
}

export function createRevokeTargetResolver(deps: OwnerControlTargetCatalog): (ref: string) => RevokeResolution {
  const registry = deps.registry ?? CONNECTOR_REGISTRY;
  const env = deps.env ?? process.env;
  return (ref) => {
    const unenforced = ownEntry(KNOWN_UNENFORCED, ref);
    if (unenforced !== undefined) return { ok: false, code: `revoke_ref_not_enforced:${echoName(ref, "ref", 28)};${unenforced}` };
    const groupOnly = ownEntry(GROUP_ONLY, ref);
    const enforcedBy = new Set<string>();
    const toolRefs = new Set(deps.tools().map((d) => d.credential_ref));
    if (toolRefs.has(ref)) enforcedBy.add("tool_gateway");
    for (const toolRef of toolRefs) if (connectorRefGroup(toolRef, registry).includes(ref)) { enforcedBy.add("tool_gateway"); break; }
    if (Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS).includes(ref) || Object.values(COMMS_PROVIDER_CREDENTIAL_REFS).includes(ref)) enforcedBy.add("tool_gateway");
    // `secret_reader` = refen leses gjennom den revokasjonsbevisste leseren. Det gjør hverken klient-refene i `GROUP_ONLY` eller modellnøklene (adapterne leser dem selv; modellgatewayen og kodejobbens port stopper dem).
    if (groupOnly === undefined) {
      for (const def of registry) {
        if (NOT_BUILT.has(def.category) || def.category === "model_provider") continue;
        if (def.credential_refs.includes(ref) || (def.optional_credential_refs ?? []).includes(ref)) enforcedBy.add("secret_reader");
      }
    }
    for (const refs of providerCredentialRefs(registry).values()) if (refs.includes(ref)) enforcedBy.add("model_gateway");
    if (directReaderRefs(env).has(ref)) enforcedBy.add("secret_reader");
    if (ref === "ANTHROPIC_API_KEY") enforcedBy.add("coding_job_model_key");
    if (connectorRefGroup("JARVIS_GITHUB_TOKEN", registry).includes(ref)) enforcedBy.add("coding_job_git");
    if (ref === BUSINESS_INTERNAL_CREDENTIAL_REF) enforcedBy.add("tool_gateway"); // egen intern fellesref: tilbakekall virker, men selvgjenoppretting er unntatt (D-166)
    if (enforcedBy.size === 0) return { ok: false, code: `unknown_revoke_ref:${echoName(ref, "ref", 40)}` };
    const partly = unreachedByRevocation(ref);
    return { ok: true, enforced_by: [...enforcedBy, ...(partly !== undefined ? [`IKKE:${partly}`] : [])] };
  };
}

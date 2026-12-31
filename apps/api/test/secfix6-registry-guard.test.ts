import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { EXECUTIVE_OWNER_ONLY_READS } from "@jarvis/executive";
import type { IdentityContext } from "@jarvis/contracts";
import type { ToolDefinition } from "@jarvis/tool-gateway";
import { productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-SECFIX6 (R8a og R15): to registervakter over de REELLE produksjonsdefinisjonene (`productionDefinitions()`: `firstWaveTools(...)` + alle fabrikkene `main.ts` spreder inn, alle flagg på).
 *
 *  A (R8a). Hver klasse D-definisjon har `step_up_required: true`, ELLER står på den navngitte unntakslisten under med en begrunnelse. En ny klasse D-definisjon uten begge feiler her. Listen er en beslutningslogg, ikke en
 *      godkjenning av unntakene: step-up er autentiseringsstyrke og ingen godkjenningssperre for den suverene eieren (regel 11), og for de eksterne effektene er det flate-, credential- og jobbkontraktgrensene som avgrenser.
 *  B (R15). Hvert verktøy en samtalepart som IKKE er eieren kan nå (klasse A/B uten ekstern credential, ikke `owner_only`) er klassifisert: (i) kallerens egne data, (iii) bevisst delt i tenanten, eller
 *      (ii) eierens opplysninger, og da er det `owner_only` (eller har en `parameterAuthorizer`). Et nytt verktøy som ikke er klassifisert feiler her.
 */
const ALL = productionDefinitions();
const key = (d: ToolDefinition): string => `${d.tool_id}.${d.action}`;
const classD = ALL.filter((d) => d.capability_class === "D");

const KILL_SWITCH =
  "Sikkerhetsbryter unntatt klasse D-kjeden (CLASS_D_EXEMPT_ACTIONS): må kunne utløses fra enhver kanal og styrke. Rutene som utfører den håndhever eier og step-up (`stepUpDenial`), og kun aktivering er unntatt der.";
const EXTERNAL_EFFECT =
  "Ekstern virkning uten `step_up_required`, bevisst (regel 11, D-41: step-up er autentiseringsstyrke, ikke en godkjenningssperre for den suverene eieren). Klasse D-kjeden (preflight, utførelse og readback) gjelder, men den suverene eieren trenger ikke et signert godkjenningsobjekt (`class_d_sovereign_authority`), og `microsoft_outlook.send_mail` og `mcp_zapier.call_tool` mangler deler av kjeden og er utilgjengelige under håndhevelse. Det som avgrenser dem: ingen modell-, chat-, MCP- eller bakgrunnsflate (`surfaces: []`, ikke i `CHAT_ACT_TIER`), en eier-bundet leverandør-credential (alle andre får `credential_not_bound_to_identity`) og jobbkontrakten (`tool_not_in_job_contract`). Eneste kjente vei utenom eierens eget kall er det nøstede `support.reply` mot `email.send` (mottaker må stå på saken). Hvilke av dem som SKAL få step-up senere er ikke avgjort (DEFERRED).";
const COMMS_OWNER_ONLY =
  "Eier-kun (`owner_only`) bak klasse D-kjeden: `/comms/action` krever eier og step-up for alle handlinger utenom unntaksmengden, og modellflaten har ingen skrivehandlinger.";

/** Klasse D-definisjoner UTEN `step_up_required`, med begrunnelse. Hver oppføring må peke på en eksisterende definisjon som mangler flagget (ingen døde unntak). */
const STEP_UP_EXEMPT_CLASS_D: Readonly<Record<string, string>> = {
  "finance.enable_kill_switch": KILL_SWITCH,
  "finance.disable_kill_switch": KILL_SWITCH,
  "executive.activate_kill_switch": KILL_SWITCH,
  "executive.deactivate_kill_switch": KILL_SWITCH,
  "executive.enable_finance_kill_switch": KILL_SWITCH,
  "executive.disable_finance_kill_switch": KILL_SWITCH,
  "owner_controls.activate_kill_switch": KILL_SWITCH,
  "owner_controls.deactivate_kill_switch": KILL_SWITCH,
  "email.send": EXTERNAL_EFFECT,
  "microsoft_outlook.send_mail": EXTERNAL_EFFECT,
  "drive.delete_permanent": EXTERNAL_EFFECT,
  "drive.create_permission": EXTERNAL_EFFECT,
  "drive.update_permission": EXTERNAL_EFFECT,
  "drive.delete_permission": EXTERNAL_EFFECT,
  "github.merge_pr": EXTERNAL_EFFECT,
  "mcp_zapier.call_tool": EXTERNAL_EFFECT,
  "comms.send": COMMS_OWNER_ONLY,
  "comms.delete_message": COMMS_OWNER_ONLY,
  "comms.start_call": COMMS_OWNER_ONLY,
  "comms.meeting_delete": COMMS_OWNER_ONLY,
  "comms.contacts_delete": COMMS_OWNER_ONLY
};

/** R2: mutasjonene mot en kontrollert kjøretid må kreve en enhetssignert eier-økt i selve definisjonen (ikke bare på rutene). */
const RUNTIME_MUTATIONS = [
  "docker.redeploy_container", "docker.stop_container", "docker.start_container", "gce.start_instance", "gce.stop_instance", "gce.reset_instance"
] as const;

describe("A (R8a): hver klasse D-definisjon har step-up eller en begrunnet unntaksoppføring", () => {
  it("ingen klasse D-definisjon mangler både `step_up_required` og en unntaksoppføring", () => {
    const ungated = classD.filter((d) => d.step_up_required !== true && STEP_UP_EXEMPT_CLASS_D[key(d)] === undefined).map(key);
    expect(ungated, "ny klasse D-definisjon: sett `step_up_required: true`, eller legg den på unntakslisten med begrunnelse").toEqual([]);
  });

  it("ingen død oppføring: hvert unntak er en eksisterende klasse D-definisjon som faktisk mangler `step_up_required`", () => {
    const byKey = new Map(classD.map((d) => [key(d), d]));
    const dead = Object.keys(STEP_UP_EXEMPT_CLASS_D).filter((k) => byKey.get(k) === undefined || byKey.get(k)?.step_up_required === true);
    expect(dead, "fjern oppføringen når definisjonen får `step_up_required` eller forsvinner").toEqual([]);
  });

  it("hver begrunnelse er en ekte setning", () => {
    for (const [k, why] of Object.entries(STEP_UP_EXEMPT_CLASS_D)) {
      expect(why.trim().length, k).toBeGreaterThan(80);
    }
  });

  it("de seks docker- og gce-mutasjonene har `step_up_required` (R2) og står ikke på unntakslisten", () => {
    for (const k of RUNTIME_MUTATIONS) {
      const def = classD.find((d) => key(d) === k);
      expect(def, k).toBeDefined();
      expect(def?.step_up_required, k).toBe(true);
      expect(STEP_UP_EXEMPT_CLASS_D[k], k).toBeUndefined();
    }
  });

  it("`github.delete_branch` (permanent sletting) har `step_up_required` og står ikke på unntakslisten", () => {
    const def = classD.find((d) => key(d) === "github.delete_branch");
    expect(def, "github.delete_branch").toBeDefined();
    expect(def?.step_up_required).toBe(true);
    expect(STEP_UP_EXEMPT_CLASS_D["github.delete_branch"]).toBeUndefined();
  });

  it("de gamle hjem-handlingene `home-assistant.lock_set`/`alarm_set` har `step_up_required` (D-534 (b), JARVIS-142) og står ikke på unntakslisten", () => {
    for (const k of ["home-assistant.lock_set", "home-assistant.alarm_set"]) {
      const def = classD.find((d) => key(d) === k);
      expect(def, k).toBeDefined();
      expect(def?.step_up_required, k).toBe(true);
      expect(STEP_UP_EXEMPT_CLASS_D[k], k).toBeUndefined();
    }
  });

  it("unntakslisten er festet: 21 oppføringer (8 sikkerhetsbrytere, 8 eksterne effekter, 5 kommunikasjon). Et nytt unntak er en bevisst beslutning, ikke en stille utvidelse", () => {
    const reasons = Object.values(STEP_UP_EXEMPT_CLASS_D);
    expect(reasons).toHaveLength(21);
    expect(reasons.filter((r) => r === KILL_SWITCH)).toHaveLength(8);
    expect(reasons.filter((r) => r === EXTERNAL_EFFECT)).toHaveLength(8);
    expect(reasons.filter((r) => r === COMMS_OWNER_ONLY)).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// R15
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * (ii) EIERENS opplysninger som ikke er avgrenset til kallerens identitet (prosess-global tilstand) eller en eier-handling: ALLE er `owner_only`. Gatewayen nekter alle andre enn den autentiserte eieren
 * (`owner_only`, også via dashbord-, chat- og jobbinngangene).
 */
const OWNER_INFORMATION: readonly string[] = [
  "executive.get_control_surface_status", "executive.get_delegation_board", "executive.get_connector_status", "executive.get_capability_status",
  "executive.get_self_diagnosis", "executive.get_slo_report", "executive.get_evolution_report", "executive.get_ai_mesh_status", "executive.get_value_report",
  "owner_controls.get_control_state", "owner_controls.test_connector", "run_rate.get_cost_overview", "run_rate.list_connector_maintenance", "run_rate.record_connector_maintenance",
  // WP-VIS1: alle skrivingene i utgiftsregisteret er eierens (registeret holder også det som er koblet til AI-kost; de daglige sveipene bruker `SpendService` direkte).
  "finance_spend.create_recurring_commitment", "finance_spend.update_recurring_commitment", "finance_spend.pause_recurring_commitment", "finance_spend.resume_recurring_commitment",
  "finance_spend.cancel_recurring_commitment", "finance_spend.create_procurement_item", "finance_spend.update_procurement_item", "finance_spend.cancel_procurement_item",
  "finance_spend.sync_internal_spend", "finance_spend.run_spend_reconciliation", "finance_spend.run_spend_anomaly_detection"
];

/** Klasse A/B-verktøy som er eier-kun via en `parameterAuthorizer` (eier og signert økt) i stedet for flagget; definisjonene MÅ bære den. */
const AUTHORIZER_GATED: readonly string[] = [
  "executive.get_control_center", "executive.get_finance_center", "executive.get_memory_center", "executive.get_agent_center", "executive.get_operations_center", "executive.get_value_center",
  "executive.get_privacy_center", "executive.get_security_center", "executive.get_evolution_center", "executive.get_infra_status", "executive.cancel_task", "executive.run_golden_suite"
];

/** WP-AUTONOMY1: executive-KONTROLLER (klasse C, step-up, egen autorisator) som i tillegg bærer `owner_only` - strengere enn de øvrige kontrollene, som avgjøres av mandatet. */
const EXECUTIVE_OWNER_ONLY_CONTROLS: readonly string[] = ["set_autonomy_binding", "restore_autonomy_binding"];

/** Autorisatorer som KUN begrenser flaten (kanalen), ikke personen: handlingen nås fortsatt av en ikke-eier og telles derfor med i familietabellen. */
const CHANNEL_GATED: readonly string[] = ["memory.approve_proposal"];

type Tag = "i" | "iii";
interface Family { readonly tag: Tag; readonly count: number; readonly note: string }

/**
 * Verktøyfamilier en ikke-eier med gyldig økt når. `count` er antall klasse A/B-handlinger som er nåbare (festes, så en ny handling i en eksisterende familie må vurderes: er den (i), (iii) eller (ii)?).
 * Tag (i) = kallerens egne data (avgrenset til identitetens tenant og rom); (iii) = bevisst delt innen tenanten (organisasjonens felles data; tenanten er tillitsgrensen). Ingen av dem gjengir
 * prosess-global eller eier-spesifikk tilstand.
 */
const NON_OWNER_FAMILIES: Readonly<Record<string, Family>> = {
  business: { tag: "iii", count: 33, note: "organisasjonens felles forretningsdata i tenanten" },
  consent: { tag: "i", count: 6, note: "samtykkebeslutninger i tenanten" },
  contract: { tag: "iii", count: 23, note: "organisasjonens avtaler i tenanten" },
  conversation_graph: { tag: "i", count: 8, note: "identiteter og forpliktelser i kallerens tenant" },
  executive: { tag: "i", count: 5, note: "kallerens egen oppmerksomhetskø, tenantens pause-tilstand og egen finansbryter (verdirapporten er eierens opplysninger, (ii))" },
  finance: { tag: "iii", count: 12, note: "tenantens betalinger og leverandører (avgrenset av tenant_id)" },
  finance_neonomics: { tag: "iii", count: 8, note: "tenantens bankdata (avgrenset av tenant_id)" },
  finance_spend: { tag: "iii", count: 7, note: "kun lesingene: tenantens utgifter og avtaler (det som er koblet til AI-leverandørkost er eierens: kun med gatewayens eier-merke; skrivingene er eier-kun, `wpvis1-owner-cost`)" },
  finance_stripe: { tag: "iii", count: 5, note: "tenantens refusjoner" },
  finance_vipps: { tag: "iii", count: 8, note: "tenantens innkrevinger og refusjoner" },
  finance_wallester: { tag: "iii", count: 8, note: "tenantens kort" },
  governance: { tag: "iii", count: 14, note: "organisasjonens beslutninger, risikoer og mål" },
  growth: { tag: "iii", count: 26, note: "organisasjonens kampanjer og eksperimenter" },
  knowledge: { tag: "i", count: 6, note: "kunnskap avgrenset til identitetens rom" },
  memory: { tag: "i", count: 5, note: "minne avgrenset til identitetens rom" },
  operations: { tag: "iii", count: 20, note: "organisasjonens drift (leverandører, runbooks, oppgaver)" },
  product: { tag: "iii", count: 9, note: "organisasjonens produktsaker" },
  situations: { tag: "i", count: 12, note: "kallerens egen situasjonskø og regler (tenant og rom)" },
  support: { tag: "iii", count: 11, note: "organisasjonens kundesaker" },
  tasks: { tag: "i", count: 2, note: "kallerens egne bakgrunnsoppgaver" }
};

const reachableByNonOwner = (d: ToolDefinition): boolean =>
  (d.capability_class === "A" || d.capability_class === "B") &&
  (d.credential_ref === "" || d.credential_ref === BUSINESS_INTERNAL_CREDENTIAL_REF) &&
  d.owner_only !== true && (d.parameterAuthorizer === undefined || CHANNEL_GATED.includes(key(d)));

describe("B (R15): hvert verktøy en ikke-eier når er klassifisert, og (ii) er eier-kun", () => {
  it("(ii) eierens opplysninger og eier-handlinger er klasse A/B med `owner_only`", () => {
    for (const k of OWNER_INFORMATION) {
      const def = ALL.find((d) => key(d) === k);
      expect(def, k).toBeDefined();
      expect(["A", "B"], k).toContain(def?.capability_class);
      expect(def?.owner_only, k).toBe(true);
    }
  });

  it("mengden `EXECUTIVE_OWNER_ONLY_READS` + de navngitte eier-kun-kontrollene er nøyaktig executive-handlingene som er `owner_only`", () => {
    const flagged = ALL.filter((d) => d.tool_id === "executive" && d.owner_only === true).map((d) => d.action).sort();
    expect(flagged).toEqual([...EXECUTIVE_OWNER_ONLY_READS, ...EXECUTIVE_OWNER_ONLY_CONTROLS].sort());
    expect(OWNER_INFORMATION.filter((k) => k.startsWith("executive.")).map((k) => k.slice("executive.".length)).sort()).toEqual([...EXECUTIVE_OWNER_ONLY_READS].sort());
    for (const action of EXECUTIVE_OWNER_ONLY_CONTROLS) {
      const def = ALL.find((d) => key(d) === `executive.${action}`);
      expect([def?.capability_class, def?.step_up_required, typeof def?.parameterAuthorizer], action).toEqual(["C", true, "function"]);
    }
  });

  it("verktøyene som er eier-kun via `parameterAuthorizer` bærer den", () => {
    for (const k of AUTHORIZER_GATED) {
      const def = ALL.find((d) => key(d) === k);
      expect(def, k).toBeDefined();
      expect(typeof def?.parameterAuthorizer, k).toBe("function");
      expect(def?.owner_only, `${k} er ikke samtidig flagget`).not.toBe(true);
    }
  });

  it("kanalgitte verktøy begrenser kun flaten: en skriftlig kanal slipper gjennom uansett person, tale gjør det ikke", () => {
    for (const k of CHANNEL_GATED) {
      const gate = ALL.find((d) => key(d) === k)?.parameterAuthorizer;
      expect(typeof gate, k).toBe("function");
      expect(gate?.({}, { channel: "web" } as IdentityContext).allowed, k).toBe(true);
      expect(gate?.({}, { channel: "voice" } as IdentityContext).allowed, k).toBe(false);
    }
  });

  it("hver nåbar klasse A/B-handling ligger i en klassifisert familie, og antallet per familie er festet", () => {
    const reachable = ALL.filter(reachableByNonOwner);
    const counts = new Map<string, number>();
    for (const d of reachable) counts.set(d.tool_id, (counts.get(d.tool_id) ?? 0) + 1);
    const unclassified = [...counts.keys()].filter((id) => NON_OWNER_FAMILIES[id] === undefined).sort();
    expect(unclassified, "nytt verktøy en ikke-eier når: klassifiser som (i) egne data, (iii) delt, eller (ii) eierens opplysninger (`owner_only`)").toEqual([]);
    const actual = Object.fromEntries([...counts.entries()].sort());
    const expected = Object.fromEntries(Object.entries(NON_OWNER_FAMILIES).map(([id, f]) => [id, f.count]).sort());
    expect(actual, "antall nåbare handlinger endret: vurder hver nye handling (i)/(ii)/(iii) og oppdater tabellen").toEqual(expected);
  });

  it("de nåbare executive-handlingene er nøyaktig de fem kallerskopede og ingen av eierlesingene (verdirapporten er eier-kun)", () => {
    const actions = ALL.filter((d) => d.tool_id === "executive" && reachableByNonOwner(d)).map((d) => d.action).sort();
    expect(actions).toEqual(["get_attention_item", "get_attention_queue", "get_finance_kill_switch", "get_pause_state", "resolve_situation"]);
  });

  it("hver familie har en tag og en begrunnelse", () => {
    for (const [id, f] of Object.entries(NON_OWNER_FAMILIES)) {
      expect(["i", "iii"], id).toContain(f.tag);
      expect(f.note.length, id).toBeGreaterThan(10);
    }
  });
});

/**
 * C (R1, kobling). `owner_only` virker KUN når gatewayen har en `credentialBinding` (uten den er flagget uten virkning). Derfor pinner denne vakten at produksjonssammensetningen i `main.ts` (API-prosessen)
 * og i `worker-main.ts` (worker-prosessen, som skal ha samme binding) (1) lager nøyaktig én `ToolGateway` og gir den en `credentialBinding` med eierens person, eierens tenanter og NØYAKTIG ÉN intern
 * credential-ref (business-refen: en ref i `internalRefs` slipper unna eier-grensen, så en ekstra ref i workeren ville åpnet en ekstern credential for alle), og (2) kun i `main.ts`: registrerer executive-,
 * owner-controls- og run-rate-definisjonene (som bærer `owner_only`) i den ene register-løkken. Kommentarer strippes slik at vakten gjelder koden. Kjøretidsbeviset (ekte gateway + DB) står i `secfix6-owner-reads`.
 */
describe("C. kobling av eier-kun-flagget til produksjonsgatewayen (R1)", () => {
  const PRODUCTION_ENTRYPOINTS = ["main.ts", "worker-main.ts"] as const;
  const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
  const codeOf = (file: string): string => stripComments(readFileSync(resolve(import.meta.dirname, "../src", file), "utf8"));
  const CODE = codeOf("main.ts");
  /** Kroppen til første balanserte `{ ... }` (eller `[ ... ]` med `brackets`) etter `marker`. */
  const blockAfter = (source: string, marker: string, brackets: "{}" | "[]" = "{}"): string => {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`fant ikke «${marker}» i kilden`);
    const open = source.indexOf(brackets[0]!, start);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === brackets[0]) depth += 1;
      else if (source[i] === brackets[1] && --depth === 0) return source.slice(open, i + 1);
    }
    throw new Error(`ubalansert blokk etter «${marker}»`);
  };

  it.each(PRODUCTION_ENTRYPOINTS)("%s: nøyaktig én produksjonsgateway, og den får en credentialBinding med eierens person, eierens tenanter og den interne business-refen", (file) => {
    const code = codeOf(file);
    expect(code.match(/new ToolGateway\(/g) ?? []).toHaveLength(1);
    const options = blockAfter(code, "new ToolGateway(");
    // bindingen settes i den beskyttede `security-gateway-wiring.ts`; rotfilen sender eierens person og tenanter inn og har ingen egen `credentialBinding`
    expect(options.match(/credentialBinding/g) ?? []).toHaveLength(0);
    expect(options.match(/\.\.\.securityGatewayOptions\(/g) ?? []).toHaveLength(1);
    expect(options).toMatch(/\.\.\.securityGatewayOptions\(\{\s*classD:\s*authorityV2\.classD,\s*owner_person_id:\s*owner\.owner_person_id,\s*owner_tenants:\s*ownerTenants\s*\}\)/);
  });

  it("security-gateway-wiring.ts: nøyaktig én credentialBinding, med NØYAKTIG ÉN intern ref (business-refen)", () => {
    const code = codeOf("security-gateway-wiring.ts");
    expect(code.match(/credentialBinding:\s*\{/g) ?? []).toHaveLength(1);
    expect(code).toMatch(/credentialBinding:\s*\{\s*owner_person_id:\s*input\.owner_person_id,\s*owner_tenants:\s*input\.owner_tenants,\s*internalRefs:\s*new Set\(\[BUSINESS_INTERNAL_CREDENTIAL_REF\]\)\s*\}/);
  });

  it("executive-, owner-controls- og run-rate-definisjonene registreres i additionalTools og den ene register-løkken", () => {
    const loop = CODE.indexOf("for (const tool of personal.filterTools(firstWaveTools(");
    expect(loop).toBeGreaterThan(0);
    const additional = blockAfter(CODE.slice(loop), "additionalTools:", "[]");
    expect(additional).toMatch(/\.\.\.executiveToolDefinitions\(new ExecutiveTransport\(/);
    expect(additional).toMatch(/\.\.\.ownerControlsToolDefinitions\(new OwnerControlsTransport\(/);
    expect(additional).toMatch(/\.\.\.runRateToolDefinitions\(new RunRateTransport\(/);
    expect(CODE.match(/toolGateway\.register\(tool\)/g) ?? []).toHaveLength(1);
    expect(CODE).toMatch(/\}\)\)\) toolGateway\.register\(tool\);/);
  });

  it("eierlesingene bærer flagget i selve definisjonene produksjonen registrerer", () => {
    const flagged = ALL.filter((d) => d.owner_only === true).map(key);
    for (const required of [
      "owner_controls.get_control_state", "owner_controls.test_connector", "run_rate.get_cost_overview", "run_rate.list_connector_maintenance", "run_rate.record_connector_maintenance",
      ...[...EXECUTIVE_OWNER_ONLY_READS].map((a) => `executive.${a}`)
    ]) expect(flagged, required).toContain(required);
  });
});

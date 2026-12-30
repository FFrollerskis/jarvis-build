import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DIRECT_ROUTE_BRAKES, PC1_CROSS_ENTITY_ACTIONS, PC1_TARGET_TENANT_KEYS, SAFETY_SWITCH_ACTIONS, SAFETY_TIGHTENING_ACTIONS, isSafetySwitchAction, isSafetyTighteningAction
} from "@jarvis/contracts";
import { allMeshTools, type ToolDefinition, type ToolGateway } from "@jarvis/tool-gateway";
import { STEP_UP_EXEMPT_ACTIONS, actionRequiresStepUp } from "../src/step-up.ts";
import { COVERED_FACTORIES, productionDefinitions } from "./support/production-registry.ts";
import { classifyNestedCalls, ifBlockWhere, scanNestedCalls, type NestedCall } from "./support/nested-call-ast.ts";

/**
 * WP-MC7 fiks-runde 1 (B-L1): PC-1 («kryss-enhet-grensen») er NAVNEBASERT: den ser kun de fem mål-tenant-nøklene på toppnivå (`PC1_TARGET_TENANT_KEYS`) og de seks reserverte `verktøy.handling`-navnene. Et fremtidig verktøy som tar en
 * tenant-/organisasjonsreferanse under et annet navn (`targetTenantId`, `org_id`, `to_organization`, en nøstet `destination.tenant_id` ...) ville IKKE blitt sett av PC-1 og kunne flyttet noe mellom to juridiske enheter uten å bli styrt.
 * Denne guarden går gjennom ALLE skjemanøkler (rekursivt) i de REELLE produksjonsdefinisjonene og feiler når en nøkkel som ligner på tenant/organisasjon IKKE er ett av:
 *   1. `tenant_id` på toppnivå (identitetens egen tenant; aldri en kryss-enhet-referanse), eller
 *   2. en av de fem PC-1-nøklene på toppnivå (da leser PC-1 den), eller
 *   3. en BEGRUNNET unntaksoppføring i `JUSTIFIED_EXCEPTIONS` under (nøkkel + verktøy + hvorfor den ikke er en tenant-referanse).
 * Å legge til et nytt verktøy med en slik nøkkel krever derfor et bevisst valg: gjør den til en PC-1-nøkkel (og la PC-1 styre den), eller begrunn unntaket her og i review.
 *
 * Kilden til definisjonene er `firstWaveTools(...)` + hver fabrikk `main.ts` spreder inn i `additionalTools` (kilde-vakten under feiler når main.ts får en fabrikk denne testen ikke kjenner), med tomme/stubbede transporter og ALLE flagg på,
 * slik at de flaggstyrte verktøyene også er med.
 *
 * FIKS-RUNDE 2 (D-497, dB-L2 og dB-L3 b) bruker SAMME definisjoner til to ting til: (C) en tripwire som feller en registrert handling (klasse B-D) med et brems- eller frigjøringsnavn som verken er en sikkerhetsbryter (`SAFETY_SWITCH_ACTIONS`) eller en BEGRUNNET unntaksoppføring, og som
 * låser at hver registerbaserte bryter fortsatt finnes med forventet klasse; (D) paritet mellom stramming (`SAFETY_TIGHTENING_ACTIONS`) og step-up-unntakene (`STEP_UP_EXEMPT_ACTIONS`, navnebasert), med begrunnede unntak i begge retninger.
 *
 * FIKS-RUNDE 3 (D-497, dB2-1 og dB2-2): tripwiren er utvidet med `clear`, `close`, `remove`, `reset`, `expire` og `end` (13 nye treff: én bryter og tolv begrunnede unntak), og (E) en KJEDEVAKT leser kildene i pakkene som eier bryterne (AST) og klassifiserer HVERT nøstet verktøykall: en bryter, en klasse A-lesing eller et begrunnet unntak.
 * Et gjennomslag (`executive:revoke_autonomy_binding` -> `situations:clear_autonomy_policy`) går gjennom `policy.authorize` på nytt, så et nøstet kall som ikke er en bryter gjør bremsen strengere enn v1 under en restriktiv policy.
 */

const TENANT_ORG_LIKE = /tenant|org/i;
/**
 * Skjemanøkler som ligner på tenant/organisasjon, men BEVISST ikke er en tenant-referanse. Nøkkel: `<tool_id>.<action>#<nøkkel>` (eksakt), verdi: hvorfor det ikke er en tenant-referanse. Et unntak som ikke lenger treffer feiler testen
 * (ingen døde unntak), og et nytt treff feiler til det enten blir en PC-1-nøkkel eller får en begrunnelse her.
 */
const JUSTIFIED_EXCEPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "comms.contacts_create#organization": "fritekst (maks 100 tegn): firmanavnet på kontaktkortet (leverandørens organizations[0].name), ikke en tenant-id; verdien tolkes aldri som en tenant",
  "comms.contacts_update#organization": "som contacts_create: kontaktkortets firmanavn (fritekst), ikke en tenant-referanse"
});

// WP-SECFIX6 (R8/R15): fabrikklisten og `productionDefinitions()` bor nå i `./support/production-registry.ts` (flyttet ordrett) slik at alle registervaktene deler ÉN liste; kilde-vakten nederst i denne testen binder listen til `main.ts`.

/** Alle navn i et JSON-skjema (parameternavn under `properties`, `required`-oppføringer) med dybde (0 = toppnivå). Går gjennom `items`/`anyOf`/`oneOf`/`allOf`/`additionalProperties`/`not` og alle andre objektverdier. */
function schemaNames(node: unknown, depth: number, out: Array<{ name: string; depth: number }>): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) schemaNames(child, depth, out);
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record["properties"];
  const isObjectWithProps = properties !== null && typeof properties === "object" && !Array.isArray(properties);
  if (isObjectWithProps) {
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      out.push({ name, depth });
      schemaNames(child, depth + 1, out);
    }
  }
  if (Array.isArray(record["required"])) for (const name of record["required"]) if (typeof name === "string") out.push({ name, depth });
  for (const [key, child] of Object.entries(record)) {
    if (key === "properties" || key === "required" || key === "enum" || key === "default" || key === "example" || key === "examples") continue;
    schemaNames(child, depth, out);
  }
}

const defs = productionDefinitions();
const mappings = allMeshTools({ list: () => defs } as unknown as ToolGateway);
const PC1_KEYS = new Set<string>(PC1_TARGET_TENANT_KEYS);

describe("B-L1: ingen verktøyskjema har en tenant-/organisasjonsnøkkel PC-1 ikke ser", () => {
  it("registeret er bredt nok til at guarden betyr noe (alle fabrikkene bygget, mange definisjoner, kjente verktøy er med)", () => {
    expect(defs.length).toBeGreaterThan(450);
    const ids = new Set(defs.map((d) => d.tool_id));
    for (const id of ["finance", "owner_controls", "executive", "governance", "memory", "knowledge", "situations", "comms"]) expect(ids.has(id), id).toBe(true);
    // ingen duplikater i `tool_id:action` (samme invariant som ToolGateway.register)
    expect(new Set(defs.map((d) => `${d.tool_id}:${d.action}`)).size).toBe(defs.length);
    expect(mappings.length).toBe(defs.length);
  });

  it("hver nøkkel som ligner på tenant/org (utenom `tenant_id` på toppnivå) er en PC-1-nøkkel på toppnivå eller et begrunnet unntak", () => {
    const offenders: string[] = [];
    const usedExceptions = new Set<string>();
    let scanned = 0;
    for (const mapping of mappings) {
      const names: Array<{ name: string; depth: number }> = [];
      schemaNames(mapping.def.input_schema, 0, names);
      scanned += names.length;
      for (const { name, depth } of names) {
        if (!TENANT_ORG_LIKE.test(name)) continue;
        if (name === "tenant_id" && depth === 0) continue;
        if (PC1_KEYS.has(name) && depth === 0) continue;
        const key = `${mapping.tool_id}.${mapping.action}#${name}`;
        if (Object.hasOwn(JUSTIFIED_EXCEPTIONS, key)) { usedExceptions.add(key); continue; }
        offenders.push(`${key} (dybde ${depth})`);
      }
    }
    expect(scanned, "skjema-skanningen fant parameternavn").toBeGreaterThan(1500);
    expect(offenders).toEqual([]);
    // et unntak som ikke lenger treffer skal fjernes (ingen døde unntak)
    expect([...Object.keys(JUSTIFIED_EXCEPTIONS)].filter((key) => !usedExceptions.has(key))).toEqual([]);
  });

  it("de seks reserverte kryss-enhet-handlingene finnes ikke som verktøy i dag (PC-1 reserverer navnene; en fremtidig handling styres fra dag én)", () => {
    const keys = new Set(defs.map((d) => `${d.tool_id}.${d.action}`));
    for (const reserved of PC1_CROSS_ENTITY_ACTIONS) expect(keys.has(reserved), reserved).toBe(false);
  });

  it("detektoren selv: en skjemanøkkel som ligner på tenant/org på feil sted, med feil navn eller nøstet, blir funnet", () => {
    const names: Array<{ name: string; depth: number }> = [];
    schemaNames({
      type: "object",
      properties: {
        tenant_id: { type: "string" },
        target_tenant_id: { type: "string" },
        targetTenantId: { type: "string" },
        destination: { type: "object", properties: { tenant_id: { type: "string" }, org_id: { type: "string" } } },
        list: { type: "array", items: { type: "object", properties: { to_organization: { type: "string" } } } },
        either: { anyOf: [{ type: "object", properties: { recipient_org: { type: "string" } } }] }
      },
      required: ["tenant_id", "hidden_org"]
    }, 0, names);
    const hits = names.filter(({ name, depth }) => TENANT_ORG_LIKE.test(name) && !(name === "tenant_id" && depth === 0) && !(PC1_KEYS.has(name) && depth === 0)).map(({ name, depth }) => `${name}@${depth}`);
    // dybde teller `properties`-nøsting (en liste/`anyOf` legger ikke til dybde): `destination.tenant_id` og `list[].to_organization` ligger begge på dybde 1
    expect(hits.sort()).toEqual(["hidden_org@0", "org_id@1", "recipient_org@1", "targetTenantId@0", "tenant_id@1", "to_organization@1"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. fiks-runde 2 (dB-L2): tripwire for brems- og frigjøringsnavn
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Navn som ser ut som en BREMSE eller en FRIGJØRING: leads regex (fiks-runde 2) pluss stopp-familien (`stop`, `halt`, `terminate`, `kill`, `cancel`, `deactivate`, `disable`, `block`, `unblock`, `isolate`, `shutdown`, `abort`) og, fra fiks-runde 3 (dB2-2: `clear_autonomy_policy` slapp gjennom), fjerne-/avslutte-familien
 * (`clear`, `close`, `remove`, `reset`, `expire`, `end`). Kun klasse B-D vurderes: en lesing (klasse A) kan verken stramme eller frigjøre noe.
 * Et fremtidig verktøy med et slikt navn må klassifiseres med vilje: en sikkerhetsbryter (`SAFETY_SWITCH_ACTIONS` i kontraktene) eller en BEGRUNNET unntaksoppføring under.
 */
const BRAKE_RELEASE_NAME = /^(freeze|unfreeze|revoke|pause|unpause|resume|degrade|activate_kill|deactivate_kill|enable_.*kill|disable_.*kill|lock|unlock|quarantine|suspend|restore|stop|halt|terminate|kill|cancel|deactivate|disable|block|unblock|isolate|shutdown|abort|clear|close|remove|reset|expire|end)/;

const BRAKE_REASON = {
  physical: "fysisk lås (dør eller bil) i smarthus- og bilflaten: egen klasse D-rørledning (eier-kun, step-up, taint-grenser); handlingen virker i den fysiske verden og endrer ikke Jarvis' egen tilgang, autoritet eller kill switch",
  ads: "annonse- eller vekstleverandørhandling hos en ekstern leverandør (growth, eier-kun og step-up): forretningsdrift mot én kampanje, ett annonse, ett nøkkelord eller ett nettstedskart, også en permanent fjerning hos leverandøren; ikke en bremse på Jarvis' tilgang eller autoritet",
  finance_flow: "avbryter eller pauser én enkelt finansiell forretningshandling (betaling, innkjøp, forpliktelse) i økonomiflyten; kill switch, step-up og binding styrer den som annen finans, men den er ingen bryter på Jarvis' egen tilgang eller autoritet",
  vendor_binding: "fjerner en leverandørbinding eller et leverandørsamtykke i finansoppsettet (leverandørbinding, bankamtykke); frigjøring er en ny binding eller et nytt samtykke gjennom leverandørens egen flyt, ikke en bryter for Jarvis",
  account_admin: "kontoadministrasjon: kobler en kommunikasjonskonto fra Jarvis (klasse C, eier-kun); den raske bremsen for en connector er `freeze_connector`, og kill switchen stopper alt",
  infra_resource: "virker på én ekstern drifts- eller utviklingsressurs hos en leverandør (container, instans, maskinomstart, kjøring, forespørsel, utrulling, arbeidsflyt); ikke en bremse på Jarvis' egen tilgang, og klasse-, step-up- og leverandørreglene gjelder som for enhver skrivehandling",
  biz_flow: "endrer eller avslutter én forretningspost eller planlagt oppfølging i CRM-/salgsflyten (lead, salgsmulighet, manuell score-overstyring, oppfølging) eller en growth-kommando; intern forretningsflyt, ikke en bryter",
  task_cancel: "avbryter én bakgrunnsjobb eller agent (eier-kun via verktøydefinisjonens parameterAuthorizer, step-up-unntatt, ingen frigjøring); stopper én jobb, ikke Jarvis' tilgang eller autoritet. MULIG UTVIDELSE (forslag til lead): vurder den som containment",
  card_close: "lukker ÉT kort permanent hos kortleverandøren (klasse C, irreversibelt, historikken bevares): ikke en bremse, for den reversible kortbremsen er `freeze_card` med `unfreeze_card` (begge brytere); en irreversibel lukking skal følge policyens klasse C-regler, ikke hoppe over dem som en bryter",
  situation_config: "konfigurasjon av situasjonsmotoren (fjerner ett hendelsesabonnement eller tilbakestiller én regel til standardterskel; situasjoner og logg består): verken en bremse på autonomien eller en frigjøring av en stengt bryter; pause og tilbakekall av autonomi-bindinger er bryterne",
  productivity: "fullfører eller arkiverer ett element i eierens oppgave- eller tavleverktøy hos en ekstern leverandør (klasse B, vanlig produktivitetshandling som kan åpnes igjen hos leverandøren): ingen bremse på Jarvis' tilgang eller autoritet",
  capability_grant: "gir Jarvis MER autonomi (eierens gjenoppretting av en tilbakekalt autonomi-binding, WP-AUTONOMY1): en innvilgelse skal følge ALLE policyens klasseregler og aldri hoppe over dem som en bryter; et nektet kall lar systemet stå trygt uten autonomi (ingen låsesituasjon)",
  call_flow: "avbryter eller avklarer ÉN køet eller ventende telefonsamtale (eller merker en tilbakeringing som utført) i eierens telefoniflate (WP-JX5a): flyten på én post, ringer ingen; den raske bremsen for utgående ringing er kill switch og `freeze_connector`, som stopper utsendelsen"
} as const;
type BrakeReason = keyof typeof BRAKE_REASON;

/** `<tool_id>:<action>` -> grunnkategori. Hver oppføring er et BEVISST valg: handlingen ser ut som en bremse eller frigjøring, men berører ikke Jarvis' egen tilgang, autoritet eller kill switch. */
const BRAKE_NAME_EXCEPTIONS: Readonly<Record<string, BrakeReason>> = Object.freeze({
  "car:lock": "physical", "car:unlock": "physical", "home-assistant:lock_set": "physical",
  "growth_googleads:pause_ad": "ads", "growth_googleads:pause_ad_group": "ads", "growth_googleads:pause_campaign": "ads", "growth_googleads:pause_keyword": "ads",
  "growth_linkedin:pause_campaign": "ads", "growth_metaads:pause_ad": "ads", "growth_metaads:pause_ad_set": "ads", "growth_metaads:pause_campaign": "ads", "growth_tiktok:pause_campaign": "ads",
  "finance_spend:pause_recurring_commitment": "finance_flow", "finance_spend:resume_recurring_commitment": "finance_flow", "finance_spend:cancel_recurring_commitment": "finance_flow",
  "finance_spend:cancel_procurement_item": "finance_flow", "finance:cancel_payment_intent": "finance_flow", "finance_vipps:cancel_payment": "finance_flow",
  "finance:revoke_vendor_provider_binding": "vendor_binding", "finance_neonomics:revoke_consent": "vendor_binding",
  "comms:revoke_account": "account_admin",
  // WP-JX5a: å slutte å svare på et tjenestenummer er kontoadministrasjon; å avbryte eller avklare én samtale er samtaleflyten.
  "telephony:revoke_number": "account_admin", "telephony:cancel_call": "call_flow", "telephony:close_call": "call_flow",
  "docker:stop_container": "infra_resource", "gce:stop_instance": "infra_resource", "github:cancel_workflow_run": "infra_resource", "n8n:deactivate_workflow": "infra_resource",
  "postgres_ops:cancel_query": "infra_resource", "postgres_ops:terminate_backend": "infra_resource", "vercel:cancel_deployment": "infra_resource",
  "business:cancel_followup": "biz_flow", "growth:cancel_execution_command": "biz_flow",
  "executive:cancel_task": "task_cancel",
  // fiks-runde 3 (dB2-2): fjerne-/avslutte-familien (`clear`, `close`, `remove`, `reset`, `expire`, `end`) ga 13 nye treff; `situations:clear_autonomy_policy` ble en BRYTER (nøstet bak `executive:revoke_autonomy_binding`), de tolv andre er begrunnede unntak
  "business:clear_manual_override": "biz_flow", "business:close_lead": "biz_flow", "business:close_opportunity": "biz_flow",
  "gce:reset_instance": "infra_resource",
  "growth_googleads:remove_campaign": "ads", "growth_googleads:remove_keyword": "ads", "growth_searchconsole:remove_sitemap": "ads",
  "finance_wallester:close_card": "card_close",
  "situations:remove_subscription": "situation_config", "situations:reset_rule_tuning": "situation_config",
  "todoist:close_task": "productivity", "trello:close_card": "productivity",
  // WP-AUTONOMY1: gjenoppretting av autonomi (frigjøring av tilbakekallet) holdes BEVISST utenfor bryterne (strengeste regel)
  "executive:restore_autonomy_binding": "capability_grant", "situations:restore_autonomy_policy": "capability_grant"
});

interface TripDef { readonly tool_id: string; readonly action: string; readonly capability_class: string }

/** Selve tripwiren som en ren funksjon (så den kan selvtestes med syntetiske definisjoner): hvilke klasse B-D-handlinger med brems-/frigjøringsnavn er verken bryter eller unntak, hvilke unntak er også brytere, og hvilke unntak treffer ingenting lenger. */
function brakeNameTripwire(definitions: readonly TripDef[], isSwitch: (key: string) => boolean, exceptions: Readonly<Record<string, string>>): { checked: number; unclassified: string[]; both: string[]; dead: string[] } {
  const matched = new Set(definitions.filter((d) => d.capability_class !== "A" && BRAKE_RELEASE_NAME.test(d.action)).map((d) => `${d.tool_id}:${d.action}`));
  return {
    checked: matched.size,
    unclassified: [...matched].filter((key) => !isSwitch(key) && !Object.hasOwn(exceptions, key)).sort(),
    both: Object.keys(exceptions).filter((key) => isSwitch(key)).sort(),
    dead: Object.keys(exceptions).filter((key) => !matched.has(key)).sort()
  };
}

/** Produksjonsklassen til HVER registerbaserte bryter (de tre direkte bremserutene er ikke registerverktøy). Håndskrevet: en endret klasse eller en omdøpt handling feller testen, og `classOf` i policytestene hviler på denne tabellen. */
const REGISTRY_SWITCH_CLASS: Readonly<Record<string, "A" | "B" | "C" | "D">> = Object.freeze({
  "owner_controls:activate_kill_switch": "D", "owner_controls:deactivate_kill_switch": "D", "executive:activate_kill_switch": "D", "executive:deactivate_kill_switch": "D",
  "executive:enable_finance_kill_switch": "D", "executive:disable_finance_kill_switch": "D", "finance:enable_kill_switch": "D", "finance:disable_kill_switch": "D",
  "owner_controls:get_control_state": "A", "executive:get_control_surface_status": "A", "situations:get_pause_state": "A", "finance:get_kill_switch": "A",
  "owner_controls:restore_credential": "C", "executive:restore_credential": "C",
  "owner_controls:freeze_connector": "C", "owner_controls:unfreeze_connector": "C", "owner_controls:revoke_credential": "C", "owner_controls:revoke_device": "C", "owner_controls:revoke_all_devices": "C",
  "executive:freeze_connector": "C", "executive:unfreeze_connector": "C", "executive:revoke_credential": "C", "executive:revoke_device": "C", "executive:revoke_all_devices": "C",
  "executive:pause_domain": "C", "executive:resume_domain": "C", "executive:revoke_autonomy_binding": "C",
  "situations:pause_domain": "C", "situations:unpause_domain": "C", "situations:pause_all": "C", "situations:unpause_all": "C", "situations:clear_autonomy_policy": "C",
  "finance_wallester:freeze_card": "B", "finance_wallester:unfreeze_card": "C"
});

describe("C (fiks-runde 2, dB-L2): hver registrert handling med brems- eller frigjøringsnavn er en sikkerhetsbryter eller et begrunnet unntak", () => {
  const isSwitchKey = (key: string): boolean => isSafetySwitchAction(...(key.split(":") as [string, string]));

  it("tripwiren over ALLE registrerte definisjoner: ingen uklassifisert handling, ingen unntak som også er en bryter, ingen døde unntak; antall sjekkede og unntak er pinnet", () => {
    const result = brakeNameTripwire(defs, isSwitchKey, BRAKE_NAME_EXCEPTIONS);
    expect(result.unclassified, "klassifiser disse: en bryter i `SAFETY_SWITCH_ACTIONS` eller et begrunnet unntak her").toEqual([]);
    expect(result.both, "et unntak kan ikke også være en bryter").toEqual([]);
    expect(result.dead, "et unntak som ikke lenger treffer skal fjernes").toEqual([]);
    // 48 unntak (31 + de tolv fra fiks-runde 3 + de to gjenopprettingene fra WP-AUTONOMY1 + de tre telefonihandlingene fra WP-JX5a) + de 30 registerbaserte klasse B-D-bryterne (alle har bremse- eller frigjøringsnavn; de fire lesingene er klasse A og vurderes ikke) = 78 sjekkede handlinger
    expect(Object.keys(BRAKE_NAME_EXCEPTIONS)).toHaveLength(48);
    expect(result.checked).toBe(78);
    for (const reason of Object.values(BRAKE_REASON)) expect(reason.length).toBeGreaterThan(80);
    for (const category of new Set(Object.values(BRAKE_NAME_EXCEPTIONS))) expect(Object.hasOwn(BRAKE_REASON, category), category).toBe(true);
    // hver kategori er brukt (ingen ubrukt begrunnelse)
    expect(new Set(Object.values(BRAKE_NAME_EXCEPTIONS))).toEqual(new Set(Object.keys(BRAKE_REASON)));
  });

  it("fiks-runde 3 (dB2-2): fjerne-/avslutte-familien (`clear`, `close`, `remove`, `reset`, `expire`, `end`) gir NØYAKTIG disse 14 klasse B-D-treffene i registeret: én bryter (`situations:clear_autonomy_policy`) og tretten begrunnede unntak, og aldri en klasse A-lesing", () => {
    const family = /^(clear|close|remove|reset|expire|end)/;
    const hits = defs.filter((d) => d.capability_class !== "A" && family.test(d.action)).map((d) => `${d.tool_id}:${d.action}`).sort();
    expect(hits).toEqual([
      "business:clear_manual_override", "business:close_lead", "business:close_opportunity", "finance_wallester:close_card", "gce:reset_instance", "growth_googleads:remove_campaign", "growth_googleads:remove_keyword",
      "growth_searchconsole:remove_sitemap", "situations:clear_autonomy_policy", "situations:remove_subscription", "situations:reset_rule_tuning", "telephony:close_call", "todoist:close_task", "trello:close_card"
    ]);
    expect(hits.filter(isSwitchKey)).toEqual(["situations:clear_autonomy_policy"]);
    expect(hits.filter((key) => Object.hasOwn(BRAKE_NAME_EXCEPTIONS, key))).toHaveLength(13);
    expect(hits.filter((key) => isSwitchKey(key) !== !Object.hasOwn(BRAKE_NAME_EXCEPTIONS, key)), "hvert treff er enten bryter eller unntak, aldri begge").toEqual([]);
    // hvert av de tretten unntakene har den kategorien (begrunnelsen) det ble klassifisert med, håndskrevet: et bytte av kategori (feil begrunnelse på et unntak) feller testen
    expect(Object.fromEntries(hits.filter((key) => Object.hasOwn(BRAKE_NAME_EXCEPTIONS, key)).map((key) => [key, BRAKE_NAME_EXCEPTIONS[key]]))).toEqual({
      "business:clear_manual_override": "biz_flow", "business:close_lead": "biz_flow", "business:close_opportunity": "biz_flow", "finance_wallester:close_card": "card_close", "gce:reset_instance": "infra_resource",
      "growth_googleads:remove_campaign": "ads", "growth_googleads:remove_keyword": "ads", "growth_searchconsole:remove_sitemap": "ads", "situations:remove_subscription": "situation_config",
      "situations:reset_rule_tuning": "situation_config", "telephony:close_call": "call_flow", "todoist:close_task": "productivity", "trello:close_card": "productivity"
    });
    // kortlukking er et BEVISST unntak (irreversibelt; den reversible kortbremsen er `freeze_card`/`unfreeze_card`, begge brytere)
    expect(BRAKE_NAME_EXCEPTIONS["finance_wallester:close_card"]).toBe("card_close");
    expect(isSwitchKey("finance_wallester:freeze_card") && isSwitchKey("finance_wallester:unfreeze_card") && !isSwitchKey("finance_wallester:close_card")).toBe(true);
    // en lesing (klasse A) med disse stammene er aldri en kandidat
    expect(defs.filter((d) => d.capability_class === "A" && BRAKE_RELEASE_NAME.test(d.action) && family.test(d.action))).toEqual([]);
  });

  it("detektoren selv (syntetiske definisjoner): en ny `halt_all_agents` (klasse C) uten klassifisering, et unntak som også er en bryter og et dødt unntak blir funnet; en lesing (klasse A) med bremsenavn og en vanlig handling ignoreres", () => {
    const synthetic: TripDef[] = [
      { tool_id: "executive", action: "halt_all_agents", capability_class: "C" },
      { tool_id: "executive", action: "freeze_status", capability_class: "A" },
      { tool_id: "notes", action: "create_note", capability_class: "B" },
      { tool_id: "owner_controls", action: "freeze_connector", capability_class: "C" },
      { tool_id: "executive", action: "stop_everything", capability_class: "D" }
    ];
    const none = brakeNameTripwire(synthetic, (key) => key === "owner_controls:freeze_connector", { "executive:stop_everything": "x" });
    expect(none).toEqual({ checked: 3, unclassified: ["executive:halt_all_agents"], both: [], dead: [] });
    const dirty = brakeNameTripwire(synthetic, (key) => key === "owner_controls:freeze_connector" || key === "executive:stop_everything", { "executive:stop_everything": "x", "ghost:pause_all": "y" });
    expect(dirty.both).toEqual(["executive:stop_everything"]);
    expect(dirty.dead).toEqual(["ghost:pause_all"]);
    // regexen: kjente brems-/frigjøringsnavn treffer, vanlige navn gjør det ikke (ingen treff midt i et navn)
    for (const name of ["freeze_connector", "unfreeze_card", "revoke_device", "pause_all", "unpause_domain", "resume_domain", "degrade", "activate_kill_switch", "deactivate_kill_switch", "enable_finance_kill_switch", "disable_finance_kill_switch", "lock", "unlock_door", "quarantine_device", "suspend_account", "restore_credential", "stop_all", "halt", "terminate_backend", "cancel_task", "disable_feature", "block_sender", "isolate_host", "shutdown_now", "abort_run"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(true);
    }
    // fiks-runde 3 (dB2-2): fjerne-/avslutte-familien treffer også (`clear_autonomy_policy` var hullet), hver av de seks stammene for seg
    for (const name of ["clear_autonomy_policy", "clear_manual_override", "close_card", "close_lead", "remove_subscription", "remove_keyword", "reset_instance", "reset_rule_tuning", "expire_grant", "end_session", "end"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(true);
    }
    for (const name of ["create_note", "get_pause_state", "list_blocked", "send_email", "submit_payment_intent", "set_connector_credential", "attempt_recovery", "transition", "test_connector", "read_events", "enable_feature"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(false);
    }
    // ... men kun som PREFIKS (ingen treff midt i et navn): en lesing eller en vanlig handling med stammen inni er ikke en kandidat
    for (const name of ["get_clear_state", "list_closed_leads", "get_expired_grants", "weekend_summary", "send_email", "append_reset_log", "get_removed_items", "list_end_users", "update_clearance"]) {
      expect(BRAKE_RELEASE_NAME.test(name), name).toBe(false);
    }
  });

  it("hver registerbaserte bryter finnes i registeret med riktig klasse (34 nøkler; en omdøpt eller omklassifisert handling feller testen), og de tre direkte bremserutene finnes IKKE som verktøy", () => {
    const direct = new Set<string>(DIRECT_ROUTE_BRAKES);
    expect(Object.keys(REGISTRY_SWITCH_CLASS).sort()).toEqual(SAFETY_SWITCH_ACTIONS.filter((key) => !direct.has(key)).sort());
    expect(Object.keys(REGISTRY_SWITCH_CLASS)).toHaveLength(34);
    const byKey = new Map<string, ToolDefinition>(defs.map((d): [string, ToolDefinition] => [`${d.tool_id}:${d.action}`, d]));
    for (const [key, cls] of Object.entries(REGISTRY_SWITCH_CLASS)) expect(byKey.get(key)?.capability_class, key).toBe(cls);
    for (const key of DIRECT_ROUTE_BRAKES) expect(byKey.has(key), `${key} er en direkte rute, ikke et registerverktøy`).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D. fiks-runde 2 (dB-L3 b): stramming mot step-up-unntakene
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `STEP_UP_EXEMPT_ACTIONS` (`apps/api/src/step-up.ts`, endres IKKE her) er navnebasert og sier hvilke handlinger som «reduserer risiko og må virke selv under stress/redusert autentisering». Stramming (`SAFETY_TIGHTENING_ACTIONS`) bygger på samme prinsipp for policyens `min_auth_strength`.
 * Pariteten: (1) hver registrert handling med et step-up-unntatt NAVN er en stramming eller et begrunnet unntak, aldri en frigjøring; (2) hver stramming som IKKE har et unntatt navn har en begrunnelse (legacy step-up gjelder uendret); (3) en frigjøring er aldri step-up-unntatt.
 */
const STEP_UP_EXEMPT_NOT_SWITCH: Readonly<Record<string, string>> = Object.freeze({
  "executive:cancel_task": "avbryter én bakgrunnsjobb (eier-kun, step-up-unntatt fordi den STOPPER noe); ingen frigjøring, og Jarvis' tilgang eller autoritet berøres ikke. MULIG UTVIDELSE (forslag til lead): vurder den som containment",
  "executive:resolve_situation": "lukker en situasjon (løser et varsel); lav risiko og step-up-unntatt, men verken en stramming eller en frigjøring av Jarvis' bremser",
  "owner_controls:test_connector": "klasse A: tester en connector (probe/lesing); ingen bremse"
});

const TIGHTENING_WITHOUT_EXEMPT_NAME: Readonly<Record<string, string>> = Object.freeze({
  "finance:enable_kill_switch": "gjennomslaget bak `executive:enable_finance_kill_switch` (som ER step-up-unntatt): step-up er navnebasert på kontrollflatens handling, så finansverktøyet selv bærer ikke navnet",
  "infra:pause": "direkte policy-rute (ikke registerverktøy) som aldri kaller `stepUpDenial`: ruten har kun eier-porten i infra-modusen, så step-up-unntaket er uten betydning for den",
  "infra:degrade": "som `infra:pause`: direkte policy-rute uten step-up-kall",
  "owner_controls:revoke_credential": "kontrollsenteret krever step-up for tilbakekall av en credential (`actionRequiresStepUp`): legacy er uendret, v2 verken skjerper eller svekker det",
  "executive:revoke_credential": "som `owner_controls:revoke_credential`: legacy step-up gjelder uendret",
  "owner_controls:revoke_device": "enhetstilbakekall krever step-up i legacy (`step-up.ts`-hodet nevner enhetstilbakekall): uendret",
  "executive:revoke_device": "som `owner_controls:revoke_device`: legacy step-up gjelder uendret",
  "owner_controls:revoke_all_devices": "som `owner_controls:revoke_device` (tilbakekall av alle enheter): legacy step-up gjelder uendret",
  "executive:revoke_all_devices": "som `owner_controls:revoke_all_devices`: legacy step-up gjelder uendret",
  "executive:revoke_autonomy_binding": "tilbakekall av en autonomi-binding krever step-up i legacy (klasse C, `server.ts`): uendret",
  "situations:clear_autonomy_policy": "det nøstede kallet bak `executive:revoke_autonomy_binding` (fiks-runde 3, dB2-1), som selv krever step-up (`step_up_required` på definisjonen, ikke unntatt i `step-up.ts`): step-up skjer på det ytre kallet; situasjonsverktøyet har ingen kontrollflate-rute som sjekker step-up på navnet",
  "situations:pause_all": "pause av ALLE domener står ikke i unntaksmengden (kun `pause_domain` gjør det): legacy step-up gjelder uendret. MULIG LEGACY-UTVIDELSE (forslag til lead): unnta `pause_all` i `step-up.ts`",
  "finance_wallester:freeze_card": "kortfrysing (spend-reduserende) har ingen kontrollflate-rute som sjekker step-up på navnet: legacy er uendret"
});

describe("D (fiks-runde 2, dB-L3 b): stramming og step-up-unntakene er konsistente, med begrunnede unntak i begge retninger", () => {
  const actionOf = (key: string): string => key.split(":")[1] as string;
  const tightening = new Set<string>(SAFETY_TIGHTENING_ACTIONS);

  it("unntaksmengden er nøyaktig disse syv navnene (en endring i `step-up.ts` krever en bevisst gjennomgang av stramming og frigjøring her)", () => {
    expect([...STEP_UP_EXEMPT_ACTIONS].sort()).toEqual(["activate_kill_switch", "cancel_task", "enable_finance_kill_switch", "freeze_connector", "pause_domain", "resolve_situation", "test_connector"]);
  });

  it("(1) hver registrert handling med et step-up-unntatt NAVN er en stramming ELLER et begrunnet unntak (aldri begge, aldri en frigjøring); ingen døde unntak", () => {
    const exemptKeys = defs.filter((d) => STEP_UP_EXEMPT_ACTIONS.has(d.action)).map((d) => `${d.tool_id}:${d.action}`).sort();
    const asTightening = exemptKeys.filter((key) => tightening.has(key));
    const asException = exemptKeys.filter((key) => Object.hasOwn(STEP_UP_EXEMPT_NOT_SWITCH, key));
    expect(asTightening.sort()).toEqual([
      "executive:activate_kill_switch", "executive:enable_finance_kill_switch", "executive:freeze_connector", "executive:pause_domain", "owner_controls:activate_kill_switch", "owner_controls:freeze_connector", "situations:pause_domain"
    ]);
    expect(asException.sort()).toEqual(["executive:cancel_task", "executive:resolve_situation", "owner_controls:test_connector"]);
    expect([...asTightening, ...asException].sort(), "alle registrerte step-up-unntatte handlinger er klassifisert").toEqual(exemptKeys);
    for (const key of exemptKeys) expect(tightening.has(key) && Object.hasOwn(STEP_UP_EXEMPT_NOT_SWITCH, key), `${key} kan ikke være begge`).toBe(false);
    for (const key of Object.keys(STEP_UP_EXEMPT_NOT_SWITCH)) {
      expect(exemptKeys, `${key} treffer en registrert, step-up-unntatt handling`).toContain(key);
      expect(isSafetySwitchAction(...(key.split(":") as [string, string])), `${key} er ikke en bryter`).toBe(false);
    }
  });

  it("(2) hver stramming UTEN et step-up-unntatt navn har en begrunnelse (legacy step-up gjelder uendret eller ruten har ingen); ingen døde rader; `actionRequiresStepUp` er sann for dem", () => {
    const withoutExemptName = [...SAFETY_TIGHTENING_ACTIONS].filter((key) => !STEP_UP_EXEMPT_ACTIONS.has(actionOf(key))).sort();
    expect(Object.keys(TIGHTENING_WITHOUT_EXEMPT_NAME).sort()).toEqual(withoutExemptName);
    for (const key of withoutExemptName) {
      expect(TIGHTENING_WITHOUT_EXEMPT_NAME[key]?.length, key).toBeGreaterThan(40);
      expect(actionRequiresStepUp(actionOf(key)), key).toBe(true);
      expect(isSafetyTighteningAction(...(key.split(":") as [string, string])), key).toBe(true);
    }
    // de to `infra`-radene er direkte ruter; resten er registerverktøy
    for (const key of withoutExemptName) expect(DIRECT_ROUTE_BRAKES.includes(key) || defs.some((d) => `${d.tool_id}:${d.action}` === key), key).toBe(true);
  });

  it("(3) en FRIGJØRING eller gjenoppretting (en bryter som ikke strammer og ikke er en lesing) er aldri step-up-unntatt: navnet står ikke i unntaksmengden", () => {
    const releases = SAFETY_SWITCH_ACTIONS.filter((key) => !tightening.has(key) && !actionOf(key).startsWith("get_"));
    expect(releases).toHaveLength(13);
    for (const key of releases) {
      expect(STEP_UP_EXEMPT_ACTIONS.has(actionOf(key)), key).toBe(false);
      expect(actionRequiresStepUp(actionOf(key)), key).toBe(true);
    }
  });

  it("fiks-runde 3 (dB2-4): step-up for bryterne står PRESIS slik kontraktene og runbook sier: det er IKKE generelt et Tool Gateway-krav (kun `revoke_all_devices` i begge verktøy og `revoke_autonomy_binding` har `step_up_required` på definisjonen), rutene `/owner-controls/connector-credentials` og `/executive/mutate` kaller `stepUpDenial` på handlingsnavnet, og 13 av de 20 stramminger har IKKE et step-up-unntatt navn", () => {
    const flagged = defs.filter((d) => isSafetySwitchAction(d.tool_id, d.action) && d.step_up_required === true).map((d) => `${d.tool_id}:${d.action}`).sort();
    expect(flagged).toEqual(["executive:revoke_all_devices", "executive:revoke_autonomy_binding", "owner_controls:revoke_all_devices"]);
    expect(SAFETY_TIGHTENING_ACTIONS).toHaveLength(20);
    const exemptNamed = SAFETY_TIGHTENING_ACTIONS.filter((key) => STEP_UP_EXEMPT_ACTIONS.has(actionOf(key)));
    expect(exemptNamed).toHaveLength(7);
    expect(SAFETY_TIGHTENING_ACTIONS.length - exemptNamed.length).toBe(13);
    // `stepUpDenial(<identitet>, action)` med et handlingsnavn fra kroppen står nøyaktig to steder i `server.ts`: de to rutene som sender bryterne videre til gatewayen
    const server = readFileSync(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8");
    const sites = [...server.matchAll(/stepUpDenial\(resolved\.identity, action\)/g)].map((match) => match.index as number);
    const routeBefore = (index: number): string | undefined => [...server.slice(0, index).matchAll(/url\.pathname === "([^"]+)"/g)].at(-1)?.[1];
    expect(sites.map(routeBefore)).toEqual(["/owner-controls/connector-credentials", "/executive/mutate"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// E. fiks-runde 3 (dB2-1): kjedevakt for gjennomslag
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Et GJENNOMSLAG er en bryter som kaller andre verktøy gjennom Tool Gateway PÅ NYTT (`executive:revoke_autonomy_binding` kaller `situations:list_autonomy_policies` og `situations:clear_autonomy_policy`). Hvert nøstet kall går gjennom `policy.authorize` igjen, så et nøstet kall som verken er en bryter
 * eller en klasse A-lesing (aldri nektet av klasseregler eller policyfeil, kun PC-1) kan nektes av en restriktiv policy i `enforce`, og bremsen blir STRENGERE enn v1 (reviewer d2, dB2-1: `clear_autonomy_policy` er klasse C og var ikke en bryter). Vakten leser KILDEN i pakkene som eier bryterne (AST, `support/nested-call-ast.ts`)
 * og krever at HVERT nøstet kall er (1) en sikkerhetsbryter, (2) en klasse A-lesing i registeret, eller (3) et begrunnet unntak under (nøkkel `<fil>#<verktøy>:<handling>`). En NY bryter med et nøstet kall som ikke er en bryter feller testen til noen har klassifisert kallet. Ikke-bokstavelige kall (verktøy eller handling fra en variabel) og kall vakten ikke kan lese
 * feller også testen, så formen aldri kan skjule et kall.
 */
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
/** Pakkene som EIER bryterne: `owner_controls`, `executive`, `situations` og `finance` (som også eier `finance_wallester`). `infra` er en DIREKTE rute i `apps/api/src/server.ts` (egen blokk under). */
const SWITCH_PACKAGE_DIRS = ["modules/executive/src", "modules/owner-controls/src", "modules/situations/src", "modules/finance/src"] as const;
const SWITCH_TOOL_OWNER: Readonly<Record<string, string>> = Object.freeze({
  owner_controls: "modules/owner-controls/src", executive: "modules/executive/src", situations: "modules/situations/src", finance: "modules/finance/src", finance_wallester: "modules/finance/src", infra: "apps/api/src/server.ts (direkte rute)"
});

/** Begrunnede unntak: nøstede kall i pakkene over som verken er en bryter eller en klasse A-lesing. Hver rad forklarer hvorfor en bryter aldri gjøres strengere enn v1 av det. */
const NESTED_EXCEPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "modules/executive/src/service.ts#situations:set_autonomy_policy": "gjennomslaget bak `executive:set_autonomy_binding` (eierens INNVILGELSE av autonomi, klasse C): den ytre handlingen er ingen bryter, så det nøstede kallet kan ikke gjøre en bryter strengere enn v1; en innvilgelse skal følge alle policyreglene",
  "modules/executive/src/service.ts#situations:restore_autonomy_policy": "gjennomslaget bak `executive:restore_autonomy_binding` (gjenoppretting av et tilbakekall, klasse C): den ytre handlingen er med vilje ingen bryter (se `capability_grant`), så det nøstede kallet følger de vanlige policyreglene",
  "modules/executive/src/service.ts#situations:resolve": "gjennomslaget bak `executive:resolve_situation` (klasse B, en vanlig handling som lukker en situasjon; step-up-unntatt men IKKE en bryter): den ytre handlingen er ingen bryter, så det nøstede kallet kan ikke gjøre en bryter strengere enn v1",
  "modules/executive/src/service.ts#toolId:action": "hjelperen `requireData` har ingen egne navn (de kommer fra parameterne); alle kallestedene har bokstavelige verktøy og handling og skannes som `requireData`-kall (klasse A-lesinger)",
  "modules/owner-controls/src/transport.ts#definition.live_test.tool_id:definition.live_test.action": "`owner_controls:test_connector` (klasse A, step-up-unntatt men IKKE en bryter) kjører connectorens egen registrerte lese-probe; kallet nøstes aldri fra en bryter",
  "modules/situations/src/morning-summary.ts#telegram:notify": "morgensammendraget av kamerahendelser i stille timer er situasjonsmotorens EGET nøytrale varsel fra løperen, ikke et gjennomslag fra en bryter; det går gjennom policy, kill switch og pauser som ethvert varsel",
  "modules/situations/src/service.ts#telegram:notify": "situasjonsmotorens eget varsel (ACT-stadiet og stille-timer-etterfyllingen), kjørt av motoren og ikke nøstet fra en bryter; det går gjennom policy, kill switch og pauser som ethvert varsel",
  "modules/situations/src/service.ts#request.tool_id:request.action": "motorens autonome ACT: handlingen eieren selv har bundet (`set_autonomy_policy`), kjørt under eierens identitet gjennom hele policygatewayen og aldri nøstet fra en bryter; bindingen fjernes med `clear_autonomy_policy` (nå en bryter)"
});

/** Hver `.ts`-kilde i pakkene (rekursivt, uten `.d.ts`), med repo-relativ sti og tekst. */
function packageSources(): Array<{ file: string; text: string }> {
  return SWITCH_PACKAGE_DIRS.flatMap((dir) =>
    readdirSync(join(REPO, dir), { recursive: true }).map(String).filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".d.ts")).sort().map((rel) => {
      const file = `${dir}/${rel.split("\\").join("/")}`;
      return { file, text: readFileSync(join(REPO, file), "utf8") };
    })
  );
}
const registryClass = (key: string): string | undefined => defs.find((d) => `${d.tool_id}:${d.action}` === key)?.capability_class;
const isSwitchKeyE = (key: string): boolean => isSafetySwitchAction(...(key.split(":") as [string, string]));
const realRules = { isSwitch: isSwitchKeyE, classOf: registryClass, exceptions: NESTED_EXCEPTIONS };

/** Det kjedevakten fant i dag (håndskrevet, sortert): HVER bryter-gjennomslagsrad som `executive/service.ts` nøster. `situations:clear_autonomy_policy` er den fiks-runde 3 la til. */
const PASS_THROUGH_SWITCHES = [
  "finance:disable_kill_switch", "finance:enable_kill_switch", "finance:get_kill_switch", "owner_controls:activate_kill_switch", "owner_controls:deactivate_kill_switch", "owner_controls:freeze_connector",
  "owner_controls:get_control_state", "owner_controls:restore_credential", "owner_controls:revoke_all_devices", "owner_controls:revoke_credential", "owner_controls:revoke_device",
  "owner_controls:unfreeze_connector", "situations:clear_autonomy_policy", "situations:get_pause_state", "situations:pause_domain", "situations:unpause_domain"
].map((key) => `modules/executive/src/service.ts#${key}`);
const NESTED_READS = ["situations:get_notification_policy", "situations:get_queue", "situations:list_autonomy_policies"].map((key) => `modules/executive/src/service.ts#${key}`);

describe("E (fiks-runde 3, dB2-1): kjedevakt: hvert nøstet verktøykall i pakkene som eier bryterne er en bryter, en klasse A-lesing eller et begrunnet unntak", () => {
  const real = (() => {
    const sources = packageSources();
    const scans = sources.map(({ file, text }) => scanNestedCalls(file, text));
    return { files: sources.map((s) => s.file), calls: scans.flatMap((s) => s.calls), unscannable: scans.flatMap((s) => s.unscannable), sources };
  })();

  it("hver bryters verktøy-id har en eier-pakke i skanningen (en ny bryter-pakke må inn i `SWITCH_PACKAGE_DIRS`), og skanningen er bred nok til å bety noe", () => {
    expect([...new Set(SAFETY_SWITCH_ACTIONS.map((key) => key.split(":")[0] as string))].sort()).toEqual(Object.keys(SWITCH_TOOL_OWNER).sort());
    for (const owner of Object.values(SWITCH_TOOL_OWNER)) expect([...SWITCH_PACKAGE_DIRS, "apps/api/src/server.ts (direkte rute)"], owner).toContain(owner);
    expect(real.files.length).toBeGreaterThan(100);
    for (const required of ["modules/executive/src/service.ts", "modules/owner-controls/src/transport.ts", "modules/situations/src/service.ts", "modules/finance/src/transport.ts"]) expect(real.files, required).toContain(required);
    expect(real.calls.filter((call) => call.file === "modules/executive/src/service.ts").length).toBeGreaterThan(20);
  });

  it("HVERT nøstet kall er en bryter, en klasse A-lesing eller et begrunnet unntak; ingen kall kan ikke leses, ingen peker på et verktøy som ikke er registrert, og ingen unntaksrad er død", () => {
    expect(real.unscannable, "kall vakten ikke kan lese").toEqual([]);
    const result = classifyNestedCalls(real.calls, realRules);
    expect(result.unclassified, "klassifiser disse: en bryter i `SAFETY_SWITCH_ACTIONS`, eller et begrunnet unntak i `NESTED_EXCEPTIONS`").toEqual([]);
    expect(result.unregistered, "et nøstet kall til et verktøy som ikke finnes i registeret").toEqual([]);
    expect(result.dead, "et unntak som ikke lenger treffer skal fjernes").toEqual([]);
    for (const [id, why] of Object.entries(NESTED_EXCEPTIONS)) expect(why.length, id).toBeGreaterThan(80);
    expect(Object.keys(NESTED_EXCEPTIONS)).toHaveLength(8);
  });

  it("det vakten FANT (pinnet): seksten nøstede bryterkall og tre klasse A-lesinger i `executive/service.ts`, åtte unntak (alle utenfor bryter-gjennomslagene); `situations:clear_autonomy_policy` er blant bryterne", () => {
    const result = classifyNestedCalls(real.calls, realRules);
    expect(result.switches).toEqual([...PASS_THROUGH_SWITCHES].sort());
    expect(result.switches).toHaveLength(16);
    expect(result.reads).toEqual([...NESTED_READS].sort());
    expect(result.excepted).toEqual(Object.keys(NESTED_EXCEPTIONS).sort());
    expect(result.switches).toContain("modules/executive/src/service.ts#situations:clear_autonomy_policy");
    // alle bryter-gjennomslagene bor i `executive/service.ts`: de øvrige pakkene nøster ingen bryter
    for (const id of result.switches) expect(id.startsWith("modules/executive/src/service.ts#"), id).toBe(true);
    // kallformene som er funnet: `execute` (bokstavelige og to ikke-bokstavelige), `requireData` (kun lesinger); ingen `authorize` i pakkene
    expect(new Set(real.calls.map((call) => call.via))).toEqual(new Set(["execute", "requireData"]));
    expect(real.calls.filter((call) => call.via === "requireData").every((call) => call.literal && registryClass(`${call.tool}:${call.action}`) === "A")).toBe(true);
  });

  it("dB2-1 på den ekte kilden: tas `situations:clear_autonomy_policy` ut av bryterne, feller kjedevakten nøyaktig det nøstede kallet bak `executive:revoke_autonomy_binding`; et annet nøstet kall i `executive/service.ts` som ikke er en bryter feller også", () => {
    const without = classifyNestedCalls(real.calls, { ...realRules, isSwitch: (key) => key !== "situations:clear_autonomy_policy" && isSwitchKeyE(key) });
    expect(without.unclassified).toEqual(["modules/executive/src/service.ts#situations:clear_autonomy_policy"]);
    // en endring av selve kilden (i minnet): kallet i `revokeAutonomyBinding` bytter handling til en som IKKE er en bryter
    const service = real.sources.find((s) => s.file === "modules/executive/src/service.ts")?.text ?? "";
    const needle = 'action: "clear_autonomy_policy"';
    expect(service.split(needle)).toHaveLength(2);
    const changed = scanNestedCalls("modules/executive/src/service.ts", service.replace(needle, 'action: "set_notification_policy"'));
    const result = classifyNestedCalls(changed.calls, realRules);
    expect(result.unclassified).toEqual(["modules/executive/src/service.ts#situations:set_notification_policy"]);
    // og en handling som ikke finnes i registeret
    const typo = scanNestedCalls("modules/executive/src/service.ts", service.replace(needle, 'action: "clear_autonomy_policyy"'));
    expect(classifyNestedCalls(typo.calls, realRules).unregistered).toEqual(["modules/executive/src/service.ts#situations:clear_autonomy_policyy"]);
  });

  it("den direkte bremseruten (`/infra/pause|resume|degrade` i `server.ts`) nøster INGEN `gateway.execute`: kun den ene `authorize`-en (verktøy `infra`, handlingen fra stinavnet)", () => {
    const server = readFileSync(join(REPO, "apps/api/src/server.ts"), "utf8");
    const block = ifBlockWhere("apps/api/src/server.ts", server, '"/infra/pause"');
    expect(block, "bremseruten finnes").toBeDefined();
    const scan = scanNestedCalls("apps/api/src/server.ts#/infra", block ?? "");
    expect(scan.unscannable).toEqual([]);
    expect(scan.calls.filter((call) => call.via === "execute")).toEqual([]);
    expect(scan.calls.map((call) => `${call.via} ${call.tool}:${call.action} literal=${call.literal}`)).toEqual(["authorize infra:action literal=false"]);
  });

  it("detektoren selv (syntetisk kilde): bokstavelige og utelatt-skrevne ids, flerlinjers kall, `toolCall`, `requireData`, mal-literal, kommentarer og nøstede parametre; formene vakten ikke kan lese havner i `unscannable`", () => {
    const scan = (text: string) => scanNestedCalls("x.ts", text);
    const brief = (calls: readonly NestedCall[]): string[] => calls.map((c) => `${c.via} ${c.tool}:${c.action} ${c.literal ? "lit" : "expr"} L${c.line}`);
    expect(brief(scan('this.gateway.execute({ identity, tool_id: "situations", action: "clear_autonomy_policy", parameters: {} });').calls)).toEqual(["execute situations:clear_autonomy_policy lit L1"]);
    expect(brief(scan('\n\nawait gateway.execute({\n  identity,\n  tool_id: "telegram",\n  action: "notify",\n  parameters: {}\n});').calls)).toEqual(["execute telegram:notify lit L3"]);
    // utelatt-skrevet handling og en uttrykks-id er ikke-bokstavelige (kilden er navnet)
    expect(brief(scan("gateway.execute({ identity, tool_id: toolId, action, parameters });").calls)).toEqual(["execute toolId:action expr L1"]);
    // `authorize({ toolCall: {...} })`
    expect(brief(scan('deps.policy.authorize({ identity, toolCall: { tool_id: "infra", action, capability_class: "B", parameters: {} } });').calls)).toEqual(["authorize infra:action expr L1"]);
    // `requireData` med generikk (også med klammer i generikken), og en deklarasjon er ikke et kall
    const rd = 'async function requireData<T>(g: G, i: I, toolId: string, action: string): Promise<T> { return g as never; }\nrequireData<{ paused: string[] }>(this.gateway, identity, "situations", "get_pause_state");';
    expect(brief(scan(rd).calls)).toEqual(["requireData situations:get_pause_state lit L2"]);
    // mal-literal uten innsetting er bokstavelig; med innsetting er den et uttrykk
    expect(brief(scan("gateway.execute({ tool_id: `situations`, action: `resolve` });").calls)).toEqual(["execute situations:resolve lit L1"]);
    expect(scan("gateway.execute({ tool_id: `${x}`, action: `resolve` });").calls[0]?.literal).toBe(false);
    // kommentarer (linje, blokk, JSDoc med `...`) og tekst i strenger er IKKE kall
    expect(scan('// this.gateway.execute({ tool_id: "a", action: "b" });\n/** gateway.execute({ tool_id: "c", action: "d" }) */\nconst s = "gateway.execute({ tool_id: \\"e\\", action: \\"f\\" })";').calls).toEqual([]);
    // `tool_id`/`action` i parametrene (nøstet) er ikke kallets egne ids
    expect(brief(scan('gateway.execute({ identity, tool_id: "a", action: "b", parameters: { tool_id: "x", action: "y" } });').calls)).toEqual(["execute a:b lit L1"]);
    // spredning og beregnede nøkler skjuler ikke de egentlige idene
    expect(brief(scan('gateway.execute({ ...base, tool_id: "a", ["action"]: "b", action: "c" });').calls)).toEqual(["execute a:c lit L1"]);
    // formene som ikke kan leses: argument som ikke er en objekt-literal mot en gateway/policy, og `requireData` uten bokstavelige navn
    const hard = scan("this.gateway.execute(request);\nrequireData(g, i, tool, action);\nthis.toolGateway.authorize(buildRequest());");
    expect(hard.calls).toEqual([]);
    expect(hard.unscannable).toHaveLength(3);
    // andre `execute`-/`authorize`-kall (ingen ids, ikke en gateway) er ikke nøstede verktøykall
    const other = scan("registry.authorize(identity);\ndb.execute({ sql: 'x' });\nconst r = pool.execute(job);");
    expect(other.calls).toEqual([]);
    expect(other.unscannable).toEqual([]);
    // en gateway-mottaker med en objekt-literal UTEN ids er et uleselig kall som må klassifiseres (`?:?` er ikke-bokstavelig)
    expect(brief(scan("this.gateway.execute({ identity, parameters: {} });").calls)).toEqual(["execute ?:? expr L1"]);
  });

  it("klassifiseringen selv (syntetiske kall): bryter vinner over lesing, en klasse A-lesing er ok, en klasse B-D-handling uten unntak feller, et unntak treffer kun nøyaktig `<fil>#<nøkkel>`, et uregistrert verktøy feller, og et dødt unntak melder seg", () => {
    const call = (tool: string, action: string, literal = true, file = "a.ts"): NestedCall => ({ file, via: "execute", tool, action, literal, line: 1 });
    const classes: Record<string, string> = { "t:sw": "C", "t:rd": "A", "t:ord": "B", "t:swread": "A" };
    const rules = { isSwitch: (key: string) => key === "t:sw" || key === "t:swread", classOf: (key: string) => classes[key], exceptions: { "a.ts#t:ord": "begrunnet unntak for et vanlig kall", "a.ts#x:y": "dødt unntak som ingen kall treffer" } };
    const result = classifyNestedCalls([call("t", "sw"), call("t", "swread"), call("t", "rd"), call("t", "ord"), call("t", "ord", true, "b.ts"), call("t", "gone"), call("expr.tool", "expr.action", false)], rules);
    expect(result.switches).toEqual(["a.ts#t:sw", "a.ts#t:swread"]);
    expect(result.reads).toEqual(["a.ts#t:rd"]);
    expect(result.excepted).toEqual(["a.ts#t:ord"]);
    expect(result.unclassified).toEqual(["a.ts#expr.tool:expr.action", "b.ts#t:ord"]);
    expect(result.unregistered).toEqual(["a.ts#t:gone"]);
    expect(result.dead).toEqual(["a.ts#x:y"]);
    // et unntak for et kall som BLIR en bryter eller en lesing er dødt (det står i feil tabell)
    const shifted = classifyNestedCalls([call("t", "ord")], { ...rules, isSwitch: (key) => key === "t:ord", classOf: (key) => (key === "t:ord" ? "B" : classes[key]) });
    expect(shifted.switches).toEqual(["a.ts#t:ord"]);
    expect(shifted.dead).toContain("a.ts#t:ord");
  });
});

describe("B-L1: kilde-vakt: hver fabrikk main.ts spreder inn i additionalTools er dekket av guarden", () => {
  const mainSource = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
  const start = mainSource.indexOf("additionalTools: [");
  const end = mainSource.indexOf("}))) toolGateway.register(tool);", start);

  it("blokken finnes og er avgrenset", () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
  });

  /** Kilder i blokken som er VALG til en fabrikk (ikke en fabrikk selv); guarden slår valget på når den bygger fabrikken (`controlCenters`, `deviceTrust`). */
  const OPTION_SOURCES = ["controlCentersWithTools", "deviceTrust.tools"];

  it("sett av spredte fabrikker = nøyaktig de guarden bygger (en ny fabrikk i main.ts krever en bevisst oppføring i COVERED_FACTORIES)", () => {
    const block = mainSource.slice(start, end);
    const found = new Set<string>();
    for (const match of block.matchAll(/\b([A-Za-z0-9_]+(?:ToolDefinitions|Tools))\(/g)) found.add(match[1]!);
    for (const match of block.matchAll(/(?:\.\.\.|, )([A-Za-z0-9_]+)\.tools\b/g)) found.add(`${match[1]}.tools`);
    // valgkildene finnes fortsatt i blokken (en omdøpt kilde skal ikke stille falle ut av guarden) ...
    for (const option of OPTION_SOURCES) expect(found.has(option), option).toBe(true);
    // ... og det som gjenstår er nøyaktig fabrikkene guarden bygger
    expect([...found].filter((name) => !OPTION_SOURCES.includes(name)).sort()).toEqual(Object.keys(COVERED_FACTORIES).sort());
  });

  it("valgene guarden slår på finnes i fabrikkenes typer (executive: controlCenters/deviceTrust, owner_controls: deviceTrust)", () => {
    const executive = readFileSync(fileURLToPath(new URL("../../../modules/executive/src/transport.ts", import.meta.url)), "utf8");
    const owner = readFileSync(fileURLToPath(new URL("../../../modules/owner-controls/src/transport.ts", import.meta.url)), "utf8");
    for (const option of ["controlCenters?:", "deviceTrust?:", "goldenSuite?:", "autonomyRevoke?:", "evolutionApproval?:"]) expect(executive.includes(option), option).toBe(true);
    expect(owner.includes("deviceTrust?:")).toBe(true);
  });
});

/**
 * Lås/alarm er klasse D med step-up fordi fabrikken `homeAssistantTools` sier det; begge prosessene må derfor registrere NØYAKTIG det fabrikken gir. `ToolGateway.register` overskriver ved samme id, så vakten krever
 * (AST): `homeAssistantTools` importert uomdøpt fra `@jarvis/tool-gateway` og brukt ett sted (et uinnpakket spread i `additionalTools`), ett `toolGateway.register(...)`-kall, i en `for…of` direkte over
 * `firstWaveTools(...)` (api: gjerne `personal.filterTools(firstWaveTools(...))`) med løkkevariabelen urørt. KJENT GRENSE: beviser formen i kildekoden, ikke en kjørende prosess; `filterTools` testes for seg.
 */
const isNamedCall = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
const isMethodCall = (node: ts.Node, object: string, member: string): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === object && node.expression.name.text === member;

/** `firstWaveTools(...)` direkte, eller pakket i nøyaktig `personal.filterTools(...)`. */
function firstWaveCall(node: ts.Expression): ts.CallExpression | undefined {
  if (isNamedCall(node, "firstWaveTools")) return node;
  const inner = isMethodCall(node, "personal", "filterTools") && node.arguments.length === 1 ? node.arguments[0] : undefined;
  return inner !== undefined && isNamedCall(inner, "firstWaveTools") ? inner : undefined;
}

/** Antall uinnpakkede `...homeAssistantTools(...)` i `additionalTools` til fabrikklisten løkken registrerer (0 om løkken eller opsjonen ikke har den ventede formen). */
function spreadsRegisteredByLoop(loop: ts.ForOfStatement): number {
  const variable = ts.isVariableDeclarationList(loop.initializer) ? loop.initializer.declarations[0]?.name : undefined;
  const body = ts.isBlock(loop.statement) && loop.statement.statements.length === 1 ? loop.statement.statements[0]! : loop.statement;
  if (variable === undefined || !ts.isIdentifier(variable) || !ts.isExpressionStatement(body) || !isMethodCall(body.expression, "toolGateway", "register")) return 0;
  const [registered, ...rest] = body.expression.arguments;
  if (registered === undefined || rest.length > 0 || !ts.isIdentifier(registered) || registered.text !== variable.text) return 0;
  const config = firstWaveCall(loop.expression)?.arguments[1];
  if (config === undefined || !ts.isObjectLiteralExpression(config)) return 0;
  const isAdditional = (p: ts.ObjectLiteralElementLike): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "additionalTools";
  const index = config.properties.findIndex(isAdditional);
  const additional = config.properties[index];
  if (additional === undefined || !isAdditional(additional) || !ts.isArrayLiteralExpression(additional.initializer)) return 0;
  // Et senere spread eller en ny `additionalTools` kunne overskrevet listen.
  if (config.properties.slice(index + 1).some((p) => ts.isSpreadAssignment(p) || isAdditional(p))) return 0;
  return additional.initializer.elements.filter((e) => ts.isSpreadElement(e) && isNamedCall(e.expression, "homeAssistantTools")).length;
}

function homeRegistration(file: string, text: string): { imported: boolean; references: number; registerCalls: number; unwrappedSpreads: number } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts = { imported: false, references: 0, registerCalls: 0, unwrappedSpreads: 0 };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "homeAssistantTools") facts.references += 1;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "@jarvis/tool-gateway") {
      const bindings = node.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.some((e) => e.name.text === "homeAssistantTools" && e.propertyName === undefined)) facts.imported = true;
    }
    if (isMethodCall(node, "toolGateway", "register")) facts.registerCalls += 1;
    if (ts.isForOfStatement(node)) facts.unwrappedSpreads += spreadsRegisteredByLoop(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}

describe("Home Assistant-registreringen (lås/alarm med step-up) går urørt inn i gatewayen i BÅDE api og worker (AST)", () => {
  const INTACT = { imported: true, references: 2, registerCalls: 1, unwrappedSpreads: 1 };
  const read = (file: string): string => readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
  /** Bytter ut NØYAKTIG ett treff (en mutant som ikke traff er en feil i testen, ikke et bevis). */
  const once = (text: string, needle: string, replacement: string): string => {
    const parts = text.split(needle);
    expect(parts.length, `mutantens utgangspunkt forekommer ${parts.length - 1} ganger: ${needle}`).toBe(2);
    return `${parts[0]}${replacement}${parts[1]}`;
  };

  for (const file of ["main.ts", "worker-main.ts"]) {
    it(`${file}: homeAssistantTools(...) spres uinnpakket og registreres urørt`, () => {
      expect(homeRegistration(file, read(file))).toEqual(INTACT);
    });

    it(`${file}: vakten feller hver minnemutant som fjerner, pakker inn eller overstyrer registreringen`, () => {
      const text = read(file);
      const spread = /\.\.\.homeAssistantTools\(new HomeAssistantTransport\(.*\)\),/.exec(text)?.[0] ?? "";
      const call = spread.slice(3, -1);
      expect(call.startsWith("homeAssistantTools("), "spread-linjen finnes").toBe(true);
      const strip = ".map((d) => ({ ...d, step_up_required: false }))";
      const mutants: ReadonlyArray<readonly [string, string]> = [
        ["spreadet er fjernet", once(text, spread, "")],
        ["spreadet er kommentert ut", once(text, spread, `// ${spread}`)],
        ["definisjonene skrives om med map", once(text, spread, `...${call}${strip},`)],
        ["fabrikken pakkes i en annen funksjon", once(text, spread, `...withoutStepUp(${call}),`)],
        ["en omskrevet kopi registreres etter originalen", once(text, spread, `${spread}\n    ...${call}${strip},`)],
        ["en lokal fabrikk skygger for den importerte", `${text}\nfunction homeAssistantTools() { return []; }\n`],
        ["løkken registrerer en omskrevet definisjon", once(text, "toolGateway.register(tool);", "toolGateway.register({ ...tool, step_up_required: false });")],
        ["hele listen pakkes inn før løkken", once(once(text, "for (const tool of ", "for (const tool of withoutStepUp("), ") toolGateway.register(tool);", ")) toolGateway.register(tool);")],
        ["et ekstra register-kall overstyrer en handling", `${text}\ntoolGateway.register(override);\n`]
      ];
      for (const [name, mutated] of mutants) expect(homeRegistration(file, mutated), name).not.toEqual(INTACT);
    });
  }
});

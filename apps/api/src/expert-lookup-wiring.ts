import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { PgScopeResolver, parseExpertVerifyFlag, readExpertPack, searchExpertPacks, systemClock, verificationAtUse, type LookupDeps, type LookupUse, type RegistryClock } from "@jarvis/expert-registry";
import { recordUsageEvent } from "@jarvis/expert-registry/usage";
import { ExpertPackTransport, expertToolDefinitions, type ExpertLookupPort, type ToolDefinition } from "@jarvis/tool-gateway";
import { expertUnitCloudSafe } from "./cloud-expert-screen.ts";
import { q26SupportEvaluator } from "./expert-verification.ts";
import { RESTRICTED_CONTEXT_GUARD_FLAG } from "./restricted-context-guard.ts";

/**
 * WP-EX1 (HF4 EX-1): composition root for de to lese-verktøyene `expert.search_packs`/`expert.read_pack` (kun api-prosessen). Pakken `@jarvis/expert-registry` kan ikke importeres av tool-gateway (avhengighetsgrafen), så porten
 * kobles her. Flagget `JARVIS_EXPERT_LOOKUP` er AV som standard: av finnes verktøyene ikke, og ingen ting annet i oppførselen endres. Flagget krever at begrenset-kontekst-vakten er på (se `expertLookupTools`).
 * Med `JARVIS_EXPERT_VERIFY=on` (WP-EX4, samme flagg og samme Q-26-regel som eier-CLI-en) holdes det verifikasjonen avviser tilbake ved levering; av er oppslaget uendret.
 *
 * Hver LESING registreres som bruk (`expert_usage_events`, samme tenant, grunnlaget for konsekvensanalysen ved tilbakekalling) og får en revisjonsrad, FØR innholdet leveres; lykkes ikke begge, leveres ingenting.
 */
export const EXPERT_LOOKUP_FLAG = "JARVIS_EXPERT_LOOKUP";

/** Samme form som registerets egne grenser for aktør og korrelasjon; en ID som ikke passer utelates heller enn å hindre registreringen. */
const CORRELATION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const correlation = (value: string | null): string | null => (value !== null && CORRELATION.test(value) ? value : null);

/** KUN den eksakte verdien `on` slår på; tom/usatt/`off` er av; alt annet er av med en logglinje (fail closed). */
export function parseExpertLookupFlag(raw: string | undefined): boolean {
  if (raw === "on") return true;
  if (raw !== undefined && raw !== "" && raw !== "off") {
    console.error(JSON.stringify({ msg: "expert_lookup_flag_invalid", reason: "forventet nøyaktig on eller off", fallback: "off" }));
  }
  return false;
}

/** Bruken: bruksregisteret (`./usage`) og en revisjonsrad. `false`/kast = innholdet leveres ikke. */
async function recordUse(pool: pg.Pool, clock: RegistryClock, use: LookupUse): Promise<boolean> {
  const event_id = `u.${randomUUID()}`;
  const audit_ref = `lk.${randomUUID()}`;
  const task_id = correlation(use.task_id);
  const session_id = correlation(use.session_id);
  const recorded = await recordUsageEvent(
    { pool, clock },
    {
      tenant_id: use.tenant_id,
      person_id: use.person_id,
      source: "expert.lookup",
      task_id,
      session_id,
      event: {
        event_id,
        expert_id: use.expert_id,
        version_id: use.version_id,
        kind: "output",
        action_class: null,
        binding: false,
        risk_class: use.risk_class,
        company_ref: use.company_ref,
        at: clock.now().toISOString(),
        audit_ref
      }
    }
  );
  if (!recorded.ok) return false;
  await withTenantTransaction(pool, use.tenant_id, (client) =>
    writeAudit(
      client,
      { tenant_id: use.tenant_id, person_id: use.person_id, ...(session_id === null ? {} : { session_id }) },
      {
        type: "expertise.lookup",
        decision: "allow",
        tool_id: "expert",
        action: "read_pack",
        capability_class: "A",
        payload: { expert_id: use.expert_id, version_id: use.version_id, section: use.section, units: use.units, risk_class: use.risk_class, memory_space: use.memory_space, usage_event_id: event_id, audit_ref },
        ...(task_id === null ? {} : { task_id })
      }
    )
  );
  return true;
}

export function expertLookupPort(pool: pg.Pool, clock: RegistryClock = systemClock, excludeAtUse?: LookupDeps["excludeAtUse"]): ExpertLookupPort {
  // `excludeAtUse` er bruk-tids-kontrollen: lasteren spør den for hver versjon før noe bygges (`lookup.ts`, `open`).
  // Skyskjermens regel gis til lasteren, så den kan merke delte, trygge grupper `group_ok` (lasteren importerer ikke appen).
  const deps: LookupDeps = { pool, clock, scopes: new PgScopeResolver(pool), recordUse: (use) => recordUse(pool, clock, use), cloudSafeUnit: expertUnitCloudSafe, ...(excludeAtUse === undefined ? {} : { excludeAtUse }) };
  return {
    search: (caller, query) => searchExpertPacks(deps, caller, query),
    read: (caller, query) => readExpertPack(deps, caller, query)
  };
}

/**
 * Verktøyene som registreres i gatewayen: tom liste uten `JARVIS_EXPERT_LOOKUP=on` (ingen verktøy, ingen transport, ingen tilgang til registeret).
 * Beskyttet pakkeinnhold en lokal modell har lest, står igjen i samtalehistorikken, og bare begrenset-kontekst-vakten holder det unna skyen i senere turer. Uten vakten (`restrictedContextGuard` er den ferdig tolkede verdien,
 * ingen ny env-leser) registreres derfor ingen verktøy, og det logges.
 * `JARVIS_EXPERT_VERIFY`: nøyaktig `on` kobler verifikasjonen på lasteren; usatt, tom eller `off` er av. Alt annet nekter oppslaget (ingen verktøy, logges): en skrivefeil slår aldri kontrollen av i stillhet.
 */
export function expertLookupTools(
  env: Readonly<Record<string, string | undefined>>,
  pool: pg.Pool,
  options: { readonly restrictedContextGuard: boolean; readonly clock?: RegistryClock }
): ToolDefinition[] {
  if (!parseExpertLookupFlag(env["JARVIS_EXPERT_LOOKUP"])) return [];
  if (!options.restrictedContextGuard) {
    console.error(JSON.stringify({ msg: "expert_lookup_requires_restricted_context_guard", reason: `JARVIS_EXPERT_LOOKUP=on krever ${RESTRICTED_CONTEXT_GUARD_FLAG}=on; ingen ekspertverktøy registreres` }));
    return [];
  }
  const verify = parseExpertVerifyFlag(env);
  if (verify === "invalid") {
    console.error(JSON.stringify({ msg: "expert_lookup_verify_flag_invalid", reason: "JARVIS_EXPERT_VERIFY forventer nøyaktig on eller off; ingen ekspertverktøy registreres" }));
    return [];
  }
  const excludeAtUse = verify === "on" ? verificationAtUse(q26SupportEvaluator) : undefined;
  return expertToolDefinitions(new ExpertPackTransport(expertLookupPort(pool, options.clock, excludeAtUse)));
}

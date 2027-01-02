// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { TierView } from "@jarvis/empire-runtime";
import { controlItem, controlSection, unknownControlSection, type ControlItem, type ControlSection } from "@jarvis/executive";
import type { Settled } from "./shared.ts";

/**
 * WP-MCE1: lesevisningen «Sikkerhetsnivå» i Sikkerhet-senteret (kun med `JARVIS_EMPIRE=on`). Kun LESING: ingen tildeling, ingen heving og ingen knapp (endring er klasse D via `POST /empire/tier/change`).
 * Vises bare for en virksomhets egen sesjon, og aldri i en rapport til en skymodell med finansbegrensning (gulvårsakene røper finanskapabilitet). Kun nivåer, epoke og lukkede årsakskoder, aldri innhold.
 */
const SOURCE = "apps/api/src/control-center/empire-tier.ts (entity_security_tiers og inventar fra autoritative tabeller; kun lesing)";
const TITLE = "Sikkerhetsnivå (virksomhet)";

export function empireTierSection(read: Settled<TierView | null>): ControlSection | null {
  if (!read.ok) return unknownControlSection("empire_tier", TITLE, SOURCE, `kunne ikke leses (${read.category})`);
  const view = read.value;
  if (view === null) return null;
  const items: ControlItem[] = [];
  let summary: string;
  if (!view.resolved) {
    summary = "Uavklart: ingen tildeling og ingen grant før inventaret kan tolkes.";
    items.push(controlItem({
      id: "empire_tier_state", label: "Nivå", status: "WARN",
      detail_no: `Uavklart (${view.unresolved_reason ?? "ukjent"}). Inventaret kan ikke leses eller tolkes sikkert.`,
      facts: { resolved: false, reason: view.unresolved_reason ?? null }
    }));
  } else if (view.stored === null) {
    summary = `Ikke tildelt ennå; gulvet er ${view.floor}.`;
    items.push(controlItem({
      id: "empire_tier_state", label: "Nivå", status: "UNKNOWN",
      detail_no: `Ikke tildelt ennå. Gulvet er ${view.floor}; nivået tildeles ved første lesing (POST /empire/tier) eller med ops/nas/empire-tier.sh.`,
      facts: { resolved: true, floor: view.floor }
    }));
  } else {
    const inactive = view.lifecycle === "active" ? "" : " Virksomheten er ikke aktiv.";
    summary = `Nivå ${view.effective_tier} (gulv ${view.floor}).${inactive}`;
    items.push(controlItem({
      id: "empire_tier_state", label: "Nivå", status: view.raise_pending ? "WARN" : "OK", observed_at: view.stored.updated_at,
      detail_no: `Gjeldende ${view.effective_tier} (lagret ${view.stored.tier}, levende gulv ${view.floor}), epoke ${view.stored.tier_epoch}, satt av ${view.stored.assigned_by_kind === "person" ? "eieren (klasse D)" : "reglene"}.${view.raise_pending ? " Heves ved neste avstemming." : ""}${inactive}`,
      facts: { resolved: true, effective_tier: view.effective_tier, stored_tier: view.stored.tier, floor: view.floor, tier_epoch: view.stored.tier_epoch, raise_pending: view.raise_pending }
    }));
  }
  if (view.resolved) {
    items.push(controlItem({
      id: "empire_tier_floor", label: "Hva gulvet bygger på", status: "OK",
      detail_no: view.floor_reasons.length === 0 ? "Ingen registrerte signaler (laveste nivå)." : view.floor_reasons.join(", "),
      facts: { reason_count: view.floor_reasons.length }
    }));
  }
  return controlSection({ id: "empire_tier", title_no: TITLE, source: SOURCE, observed_at: view.stored?.updated_at ?? null, summary_no: summary, items });
}

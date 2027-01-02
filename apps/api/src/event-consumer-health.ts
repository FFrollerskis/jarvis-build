// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { readConsumerLag } from "@jarvis/core";
import type { HealthCheck } from "@jarvis/watchdog";
import { EXPERIENCE_CONSUMER_ID } from "./event-backbone.ts";

/**
 * WP-DX1b: vakthundens sjekk av utboks-konsumenten (kun lesing). Varsler når konsumenten står blokkert, når den eldste ikke-leverte hendelsen er eldre enn en time, eller når loggen ser logisk gjenopprettet ut.
 * Meldingen er STABIL (ingen tellere): ellers ville hvert nye forsøk gitt et nytt varsel. Ingen markør = konsumenten har aldri startet (eierens valg) og varsles ikke; se runbooken.
 */
export const EVENT_CONSUMER_MAX_LAG_MS = 3_600_000;
export const EVENT_CONSUMER_ALERT_COOLDOWN_MS = 6 * 3_600_000;

export function eventConsumerHealthCheck(pool: pg.Pool, tenantId: string): HealthCheck {
  const consumer = EXPERIENCE_CONSUMER_ID;
  return {
    name: "event_consumer_lag",
    runbook: "docs/runbooks/WPDX1B_EVENT_BACKBONE.md",
    cooldownMs: EVENT_CONSUMER_ALERT_COOLDOWN_MS,
    async run() {
      const lag = await readConsumerLag(pool, tenantId, consumer);
      if (lag.cursor === null) return { ok: true, severity: "info", message: "ok" };
      if (lag.xid_regression) return { ok: false, severity: "critical", message: "hendelsesloggen ser logisk gjenopprettet ut (xid-regresjon): ingenting leveres. Følg runbooken for utboksen." };
      const blocked = lag.cursor.blocked;
      if (blocked !== null) return { ok: false, severity: "warning", message: `hendelseskonsumenten ${consumer} står blokkert på hendelse ${blocked.event_id} (${blocked.error_class}). Se runbooken (status, deretter skip).` };
      if (lag.oldest_pending_age_ms !== null && lag.oldest_pending_age_ms > EVENT_CONSUMER_MAX_LAG_MS) {
        return { ok: false, severity: "warning", message: `hendelseskonsumenten ${consumer} har ventende hendelser eldre enn 60 minutter.` };
      }
      return { ok: true, severity: "info", message: "ok" };
    }
  };
}

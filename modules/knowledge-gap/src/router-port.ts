// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { GapImpact, GapScope, GapSensitivity, GapSpace, GapTrigger, GapUrgency } from "./types.ts";

/**
 * WP-JX7a: porten mot Expert Router. Ruteren velger kunnskap og gir ALDRI rettigheter; hullet utfører aldri noe. Ingen ruter finnes ennå (HF4): standardporten svarer `no_router`, og da markeres ingenting som sendt
 * eller dekket. `gap_id` er idempotensnøkkelen for en fremtidig ruter.
 */
export interface ExpertRouteRequest {
  readonly gap_id: string;
  readonly tenant_id: string;
  readonly memory_space_id: GapSpace;
  readonly person_id: string;
  readonly trigger: GapTrigger;
  readonly impact: GapImpact;
  readonly urgency: GapUrgency;
  readonly scope: GapScope;
  readonly sensitivity: GapSensitivity;
  /** Kun mal-generert tekst (aldri innhold fra en kilde). */
  readonly question: string | null;
  readonly question_ref: string | null;
}

export type ExpertRouteResult = { readonly accepted: true; readonly ex_ref: string } | { readonly accepted: false; readonly reason: string };

export interface ExpertRouterPort {
  route(request: ExpertRouteRequest): Promise<ExpertRouteResult>;
}

/** Standardporten til HF4 finnes: godtar ingenting, sender ingenting, gjør ingen kall. */
export const NOOP_EXPERT_ROUTER: ExpertRouterPort = Object.freeze({
  route: async (): Promise<ExpertRouteResult> => ({ accepted: false, reason: "no_router" })
});

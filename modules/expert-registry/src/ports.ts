import type { InjectionReviewer, PackScopeRef, RouterCaller, SupportEvaluator } from "./expertise-adapter.ts";

/**
 * WP-EX0b: portene registeret trenger for å være deterministisk testbart og for å eie ingen identitet, ACL, credential eller tier (PCF-4-08). Portene løser kun opake referanser mot Mission Control og de eksisterende portene; registeret kopierer aldri en katalog
 * (verktøyregister, modellkatalog) og har ingen egen signaturkode.
 */
export interface RegistryClock {
  now(): Date;
}

export const systemClock: RegistryClock = Object.freeze({ now: () => new Date() });

/** Lukket svar fra scope-oppslaget: kun ja/nei og en lukket årsak (aldri hvem som har tilgang). */
export type ScopeCheck = { readonly ok: true } | { readonly ok: false; readonly code: "scope_unresolvable" };

/**
 * Løser pakkens opake scope-referanser (X07/PC4, INTERIM: organisasjon = tenant). `company:<id>` må være den registrerende tenanten; `bu:<id>` må finnes som aktiv enhet i tenanten; `user:<id>` må ha et brukbart medlemskap i tenanten.
 * Scope-arten som ikke kan løses i denne leveransen, og `restricted`-tilgang, løses ALDRI (fail closed): `routerCallerFor` gir aldri `restricted_access_refs`. Leser aldri tier.
 */
export interface ScopeResolver {
  resolve(tenantId: string, scope: PackScopeRef): Promise<ScopeCheck>;
  /** `RouterCaller` for en person i en tenant: kun det som faktisk kan bevises (medlemskap), ellers tomt. Aldri restricted-tilgang. */
  routerCallerFor(tenantId: string, personId: string): Promise<RouterCaller>;
}

/**
 * Port for publiseringsautoriteten (del b): adapteren bruker MC-7s EGNE deler (aldri egen signaturkode) og gir et bevis registeret skriver på `published`-raden. Definert her slik at del b bygger mot én stabil form.
 */
export interface PublicationRequest {
  readonly tenant_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly target_scope: string;
  readonly dossier_digest: string;
  readonly constitution_version: number;
  readonly constitution_digest: string;
}

export interface PublicationProof {
  readonly approval_nonce: string;
  readonly request_digest: string;
  readonly approver_device_id: string;
  readonly policy_version: number;
}

export type PublicationAuthorityResult = { readonly ok: true; readonly proof: PublicationProof } | { readonly ok: false; readonly code: string };

export interface PublicationAuthorityPort {
  /** Verifiserer og FORBRUKER en v2-godkjenning bundet til forespørselen. Aldri `evaluate()`: kravet er ubetinget. */
  authorize(request: PublicationRequest, approval: unknown): Promise<PublicationAuthorityResult>;
}

/** Port for konstitusjonskontrollen (del b): ferskt verifisert i samme kall som publiseringen. */
export type ConstitutionCheck = { readonly ok: true; readonly version: number; readonly digest: string } | { readonly ok: false; readonly code: "constitution_not_verified" };

export interface ConstitutionGatePort {
  verify(): Promise<ConstitutionCheck>;
}

/**
 * WP-EX4: verifikasjonen registeret krever før en versjon kan registreres, promoteres eller eksporteres. KUN nøyaktig `"off"` (flagget `JARVIS_EXPERT_VERIFY` av) gir oppførselen uten verifikasjon; alt annet enn `"off"` og et gyldig
 * portobjekt nekter. `support` er uavhengighetsregelen for claims (Q-26, eid av kunnskapsmaskineriet); `reviewer` er den valgfrie modellbaserte injeksjonskontrollen (`null`: kun den deterministiske).
 */
export type RegistryVerification = "off" | { readonly support: SupportEvaluator; readonly reviewer: InjectionReviewer | null };

/** Port for den lukkede modellkatalogen (del b): adapter over den eksisterende modellkatalogen; registeret kopierer den aldri. Både leverandør og modell må stemme. */
export interface ModelCatalogPort {
  isRegistered(provider: string, model: string): boolean;
}

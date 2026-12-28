import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import type { ClassDPipelineOptions, CredentialBinding } from "@jarvis/tool-gateway";

/**
 * Del 3 (JARVIS-003/005/013/043): den HÅRDE klasse D-pipelinen (nøkkel + full kjede + out-of-band-varsler; varsleren bindes sent) og eier-bindingen av eier-tilkoblede
 * leverandør-credentials (den autentiserte eieren i eierens tenant), satt ETT beskyttet sted for begge prosessene (api og worker, uten atferdsendring).
 * Kallerne sprer resultatet SIST i opsjonene til `ToolGateway`, så ingen senere oppføring kan erstatte noen av de to.
 */
export function securityGatewayOptions(input: {
  /** `authorityV2.classD`: organisasjon/mål/beløp i eier-varselet (kun `enforce`; `{}` ellers = varselet er ordrett som før). */
  readonly classD: Pick<ClassDPipelineOptions, "approvalSummary">;
  readonly owner_person_id: string;
  readonly owner_tenants: readonly string[];
}): { classDPipeline: ClassDPipelineOptions; credentialBinding: CredentialBinding; ledgerReservationBinding: true } {
  return {
    classDPipeline: { ...input.classD, enforce: true }, // `enforce` SIST: inndata kan aldri slå pipelinen av
    credentialBinding: { owner_person_id: input.owner_person_id, owner_tenants: input.owner_tenants, internalRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]) },
    // WP-SECFIX32: eierens avgjørelsesrute (`/tool-ledger/resolve`) er alltid montert, så en `reserved`-rad kan flyttes uansett flagg: ferdigstillingen bindes alltid til kallets egen reservasjon.
    ledgerReservationBinding: true
  };
}

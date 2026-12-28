import type { PrimarySourceVerifier, RadarFacts, RadarPrimaryEvidence, RadarPrimaryStatus, RadarSeverity, RadarVerificationSubject } from "@jarvis/contracts";
import type { ExaminedDocument } from "./examine.ts";

/**
 * PRIMÆRKILDE-VERIFIKATOREN (ren funksjon, ingen nettverk, ingen modell). En avhengighets-/varselpåstand (økosystem + pakke + versjon eller varsel-ID) er `verified` KUN når samme faktum finnes i et element fra en kilde
 * merket `primary_for` økosystemet, i SAMME sveip. Ellers `unverified`. Motsier en annen kilde primærkilden (samme varsel, men andre pakker, en annen fikset versjon eller en annen alvorlighetsgrad) er det `mismatch`
 * (mulig kildemanipulasjon). Alvorlighetsgraden styrer hastegraden i køen, så primærkilden er fasit også for den: en annen oppgitt grad enn primærkildens er en motsigelse, ikke bare «ikke bekreftet» (primærkildens
 * eget innhold lagres uansett). Oppgir primærkilden ingen grad, bekreftes en oppgitt grad aldri (`unverified`). Er selve faktumet (varsel + pakke, eller hele varselet) utelatt av en grense eller holdt i karantene hos
 * primærkilden, kan verken fravær eller avvik for akkurat det tolkes som motsigelse; alt annet i dokumentet gjelder fullt ut.
 */

const isClaim = (facts: RadarFacts): boolean => facts.ecosystem !== undefined && facts.package !== undefined && (facts.advisory_id !== undefined || facts.version !== undefined);

const known = (severity: RadarSeverity | undefined): severity is RadarSeverity => severity !== undefined && severity !== "unknown";

interface Pool {
  readonly claims: readonly RadarFacts[];
  readonly truncated: boolean;
  readonly withheld: readonly RadarFacts[];
}

function verifyAdvisory(facts: RadarFacts, pool: Pool): RadarPrimaryStatus {
  const advisory = pool.claims.filter((c) => c.advisory_id === facts.advisory_id);
  if (advisory.length === 0) return "unverified";
  const samePackage = advisory.filter((c) => c.package === facts.package);
  // Holdt tilbake: akkurat denne pakken i varselet, eller hele varselet (utelatt uten kjent pakke).
  const held = pool.withheld.some((w) => w.advisory_id === facts.advisory_id && (w.package === facts.package || (w.package === undefined && w.ecosystem === undefined)));
  // Primærkilden kjenner varselet, men ikke for denne pakken: en motsigelse (med mindre faktumet holdes tilbake, beviset er ufullstendig, eller primærkilden ikke oppgir pakker).
  if (samePackage.length === 0) return held || pool.truncated || !advisory.some((c) => c.package !== undefined) ? "unverified" : "mismatch";
  const severities = samePackage.map((c) => c.severity).filter(known);
  if (known(facts.severity) && severities.length > 0 && !severities.includes(facts.severity)) return held ? "unverified" : "mismatch";
  // En grad primærkilden ikke selv oppgir, bekreftes aldri (versjonsmotsigelser fanges likevel).
  const confirmed: RadarPrimaryStatus = known(facts.severity) && severities.length === 0 ? "unverified" : "verified";
  if (facts.version === undefined) return confirmed;
  const versions = samePackage.map((c) => c.version).filter((v): v is string => v !== undefined);
  if (versions.includes(facts.version)) return confirmed;
  return versions.length === 0 || pool.truncated || held ? "unverified" : "mismatch";
}

export function verifyAgainstPrimary(subject: RadarVerificationSubject, evidence: readonly RadarPrimaryEvidence[]): RadarPrimaryStatus {
  const { facts } = subject;
  if (!isClaim(facts)) return "not_applicable";
  // Primærkildens eget utsagn ER primærfaktumet.
  if (subject.fromPrimary) return "verified";
  const matching = evidence.filter((e) => e.ecosystem === facts.ecosystem);
  if (matching.length === 0) return "unverified";
  const pool: Pool = {
    claims: matching.flatMap((e) => e.claims).filter((c) => c.ecosystem === facts.ecosystem),
    truncated: matching.some((e) => e.truncated),
    withheld: matching.flatMap((e) => e.withheld ?? [])
  };
  if (facts.advisory_id !== undefined) return verifyAdvisory(facts, pool);
  const same = (c: RadarFacts): boolean => c.package === facts.package && c.version === facts.version && (!known(facts.severity) || c.severity === facts.severity);
  return pool.claims.some(same) ? "verified" : "unverified";
}

export const primarySourceVerifier: PrimarySourceVerifier = Object.freeze({ verify: verifyAgainstPrimary });

/** En mulighet er evidensklar KUN når påstanden er verifisert mot primærkilden. Aldri en tillatelse til noe. */
export const radarEvidenceReady = (status: RadarPrimaryStatus): boolean => status === "verified";

/** Er dokumentet primærkilde for elementets eget økosystem? */
export const isFromPrimary = (document: ExaminedDocument, facts: RadarFacts): boolean => document.source.primaryFor !== null && facts.ecosystem === document.source.primaryFor;

/**
 * Primærbeviset i ETT sveip: per dokument fra en kilde med `primary_for`, påstandene for det økosystemet fra ikke-karantenerte elementer (og fra dokumentets egne `claims` når INGEN av elementene havnet i karantene:
 * et primærdokument med mistenkelig innhold får ikke «vouche» utover det som er lest rent). Faktaene til karantenerte elementer, og det en grense utelot (`unread`), følger med som `withheld`: de beviser ingenting, men
 * hindrer at akkurat de faktaene regnes som motsagt. Et urelatert element i karantene, eller et kutt et annet sted, endrer ingenting for resten.
 */
export function primaryEvidence(documents: readonly ExaminedDocument[]): RadarPrimaryEvidence[] {
  const out: RadarPrimaryEvidence[] = [];
  for (const document of documents) {
    const ecosystem = document.source.primaryFor;
    if (ecosystem === null || document.parseError !== null) continue;
    const clean = document.elements.filter((e) => !e.quarantined);
    const claims = [...clean.map((e) => e.facts), ...(clean.length === document.elements.length ? document.claims : [])].filter((f) => f.ecosystem === ecosystem);
    const withheld = [
      ...document.elements.flatMap((e) => (e.withheld !== null && e.withheld.ecosystem === ecosystem ? [e.withheld] : [])),
      ...document.unread.filter((f) => f.ecosystem === undefined || f.ecosystem === ecosystem)
    ];
    // Hver adapter melder nøyaktig hva en grense utelot av varselpåstander; kutt av tekst og versjonslister rører ingen av dem.
    out.push({ ecosystem, claims, truncated: false, withheld });
  }
  return out;
}

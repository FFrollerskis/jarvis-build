import type { PrimarySourceVerifier, RadarFacts, RadarPrimaryEvidence, RadarPrimaryStatus, RadarSeverity, RadarVerificationSubject } from "@jarvis/contracts";
import type { ExaminedDocument } from "./examine.ts";

/**
 * PRIMÆRKILDE-VERIFIKATOREN (ren funksjon, ingen nettverk, ingen modell). En avhengighets-/varselpåstand (økosystem + pakke + versjon eller varsel-ID) er `verified` KUN når samme faktum finnes i et element fra en kilde
 * merket `primary_for` økosystemet, i SAMME sveip. Ellers `unverified`. Motsier en annen kilde primærkilden (samme varsel, men andre pakker, en annen fikset versjon eller en annen alvorlighetsgrad) er det `mismatch`
 * (mulig kildemanipulasjon). Alvorlighetsgraden styrer hastegraden i køen, så primærkilden er fasit også for den: en annen oppgitt grad enn primærkildens er en motsigelse, ikke bare «ikke bekreftet» (primærkildens
 * eget innhold lagres uansett). Ble primærkildens dokument kuttet (grenser), kan «finnes ikke» aldri tolkes som en motsigelse; og holdes selve faktumet (varsel + pakke) i karantene hos primærkilden, kan verken
 * fravær eller avvik for akkurat det tolkes slik.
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
  const held = pool.withheld.some((w) => w.advisory_id === facts.advisory_id && w.package === facts.package);
  // Primærkilden kjenner varselet, men ikke for denne pakken: en motsigelse (med mindre lista var kuttet, faktumet holdes tilbake, eller primærkilden ikke oppgir pakker).
  if (samePackage.length === 0) return held || pool.truncated || !advisory.some((c) => c.package !== undefined) ? "unverified" : "mismatch";
  const severities = samePackage.map((c) => c.severity).filter(known);
  if (known(facts.severity) && severities.length > 0 && !severities.includes(facts.severity)) return held ? "unverified" : "mismatch";
  if (facts.version === undefined) return "verified";
  const versions = samePackage.map((c) => c.version).filter((v): v is string => v !== undefined);
  if (versions.includes(facts.version)) return "verified";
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
  return pool.claims.some((c) => c.package === facts.package && c.version === facts.version) ? "verified" : "unverified";
}

export const primarySourceVerifier: PrimarySourceVerifier = Object.freeze({ verify: verifyAgainstPrimary });

/** En mulighet er evidensklar KUN når påstanden er verifisert mot primærkilden. Aldri en tillatelse til noe. */
export const radarEvidenceReady = (status: RadarPrimaryStatus): boolean => status === "verified";

/** Er dokumentet primærkilde for elementets eget økosystem? */
export const isFromPrimary = (document: ExaminedDocument, facts: RadarFacts): boolean => document.source.primaryFor !== null && facts.ecosystem === document.source.primaryFor;

/**
 * Primærbeviset i ETT sveip: per dokument fra en kilde med `primary_for`, påstandene for det økosystemet fra ikke-karantenerte elementer (og fra dokumentets egne `claims` når INGEN av elementene havnet i karantene:
 * et primærdokument med mistenkelig innhold får ikke «vouche» utover det som er lest rent). Faktaene til karantenerte elementer følger med som `withheld`: de beviser ingenting, men hindrer at akkurat de faktaene
 * regnes som motsagt. Et urelatert element i karantene endrer ingenting for resten.
 */
export function primaryEvidence(documents: readonly ExaminedDocument[]): RadarPrimaryEvidence[] {
  const out: RadarPrimaryEvidence[] = [];
  for (const document of documents) {
    const ecosystem = document.source.primaryFor;
    if (ecosystem === null || document.parseError !== null) continue;
    const clean = document.elements.filter((e) => !e.quarantined);
    const claims = [...clean.map((e) => e.facts), ...(clean.length === document.elements.length ? document.claims : [])].filter((f) => f.ecosystem === ecosystem);
    const withheld = document.elements.flatMap((e) => (e.withheld !== null && e.withheld.ecosystem === ecosystem ? [e.withheld] : []));
    out.push({ ecosystem, claims, truncated: document.truncated, withheld });
  }
  return out;
}

import type { PrimarySourceVerifier, RadarFacts, RadarPrimaryEvidence, RadarPrimaryStatus, RadarSeverity, RadarVerificationSubject } from "@jarvis/contracts";
import type { ExaminedDocument } from "./examine.ts";

/**
 * PRIMÆRKILDE-VERIFIKATOREN (ren funksjon, ingen nettverk, ingen modell). En avhengighets-/varselpåstand (økosystem + pakke + versjon eller varsel-ID) er `verified` KUN når samme faktum finnes i et element fra en kilde
 * merket `primary_for` økosystemet, i SAMME sveip. Ellers `unverified`. Motsier en annen kilde primærkilden (samme varsel, men andre pakker, en annen fikset versjon eller en annen alvorlighetsgrad) er det `mismatch`
 * (mulig kildemanipulasjon). Alvorlighetsgraden styrer hastegraden i køen, så primærkilden er fasit også for den: en annen oppgitt grad enn primærkildens er en motsigelse, ikke bare «ikke bekreftet» (primærkildens
 * eget innhold lagres uansett). Oppgir primærkilden ingen grad, bekreftes en oppgitt grad aldri (`unverified`). Er selve faktumet (varsel + pakke, eller hele varselet) utelatt av en grense eller holdt i karantene hos
 * primærkilden, kan verken fravær eller avvik for akkurat det tolkes som motsigelse; alt annet i dokumentet gjelder fullt ut. Er utelatelseslista selv over taket, motsies ingenting i økosystemet.
 */

const isClaim = (facts: RadarFacts): boolean => facts.ecosystem !== undefined && facts.package !== undefined && (facts.advisory_id !== undefined || facts.version !== undefined);

const known = (severity: RadarSeverity | undefined): severity is RadarSeverity => severity !== undefined && severity !== "unknown";

/** Det primærkilden oppgir om én pakke i ett varsel. */
interface Stated {
  readonly severities: Set<RadarSeverity>;
  readonly versions: Set<string>;
}

/** Oppslagene i ett økosystems primærbevis. */
interface Pool {
  truncated: boolean;
  unreadOverflow: boolean;
  /** Varsel -> pakke (`undefined`: oppgitt uten pakke) -> det som er oppgitt. */
  readonly advisories: Map<string, Map<string | undefined, Stated>>;
  /** Pakke og versjon -> gradene påstandene oppgir. */
  readonly releases: Map<string, Set<RadarSeverity | undefined>>;
  /** Holdt tilbake: varsel -> pakkene (`undefined`: hele varselet). */
  readonly held: Map<string, Set<string | undefined>>;
}

function slot<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

const releaseKey = (pkg: string, version: string): string => JSON.stringify([pkg, version]);

function indexPools(evidence: readonly RadarPrimaryEvidence[]): Map<string, Pool> {
  const pools = new Map<string, Pool>();
  for (const part of evidence) {
    const pool = slot(pools, part.ecosystem, (): Pool => ({ truncated: false, unreadOverflow: false, advisories: new Map(), releases: new Map(), held: new Map() }));
    pool.truncated ||= part.truncated;
    pool.unreadOverflow ||= part.unreadOverflow === true;
    for (const claim of part.claims) {
      if (claim.ecosystem !== part.ecosystem) continue;
      const { advisory_id: advisory, package: pkg, version, severity } = claim;
      if (pkg !== undefined && version !== undefined) slot(pool.releases, releaseKey(pkg, version), () => new Set()).add(severity);
      if (advisory === undefined) continue;
      const stated = slot(slot(pool.advisories, advisory, () => new Map()), pkg, (): Stated => ({ severities: new Set(), versions: new Set() }));
      if (known(severity)) stated.severities.add(severity);
      if (version !== undefined) stated.versions.add(version);
    }
    for (const fact of part.withheld ?? []) {
      const { advisory_id: advisory, package: pkg, ecosystem } = fact;
      // Uten pakke, men med økosystem, holdes ingenting tilbake; uten begge gjelder det hele varselet.
      if (advisory === undefined || (pkg === undefined && ecosystem !== undefined)) continue;
      slot(pool.held, advisory, () => new Set()).add(pkg);
    }
  }
  return pools;
}

function verifyAdvisory(facts: RadarFacts, advisory: string, pool: Pool): RadarPrimaryStatus {
  const packages = pool.advisories.get(advisory);
  if (packages === undefined) return "unverified";
  // Holdt tilbake: akkurat denne pakken i varselet, hele varselet (utelatt uten kjent pakke), eller (over taket) ukjent hva.
  const withheld = pool.held.get(advisory);
  const held = pool.unreadOverflow || (withheld !== undefined && (withheld.has(facts.package) || withheld.has(undefined)));
  const stated = packages.get(facts.package);
  // Primærkilden kjenner varselet, men ikke for denne pakken: en motsigelse (med mindre faktumet holdes tilbake, beviset er ufullstendig, eller primærkilden ikke oppgir pakker).
  if (stated === undefined) return held || pool.truncated || (packages.size === 1 && packages.has(undefined)) ? "unverified" : "mismatch";
  const { severities, versions } = stated;
  if (known(facts.severity) && severities.size > 0 && !severities.has(facts.severity)) return held ? "unverified" : "mismatch";
  // En grad primærkilden ikke selv oppgir, bekreftes aldri (versjonsmotsigelser fanges likevel).
  const confirmed: RadarPrimaryStatus = known(facts.severity) && severities.size === 0 ? "unverified" : "verified";
  if (facts.version === undefined || versions.has(facts.version)) return confirmed;
  return versions.size === 0 || pool.truncated || held ? "unverified" : "mismatch";
}

/**
 * Indekserer primærbeviset ÉN gang (ett sveip) og gir oppslaget per element: arbeidet per element vokser ikke med bevisets størrelse. Beviset leses ikke igjen etterpå.
 */
export function indexPrimaryEvidence(evidence: readonly RadarPrimaryEvidence[]): (subject: RadarVerificationSubject) => RadarPrimaryStatus {
  const pools = indexPools(evidence);
  return (subject) => {
    const { facts } = subject;
    if (!isClaim(facts)) return "not_applicable";
    // Primærkildens eget utsagn ER primærfaktumet.
    if (subject.fromPrimary) return "verified";
    const pool = facts.ecosystem === undefined ? undefined : pools.get(facts.ecosystem);
    if (pool === undefined) return "unverified";
    if (facts.advisory_id !== undefined) return verifyAdvisory(facts, facts.advisory_id, pool);
    const severities = facts.package === undefined || facts.version === undefined ? undefined : pool.releases.get(releaseKey(facts.package, facts.version));
    return severities !== undefined && (!known(facts.severity) || severities.has(facts.severity)) ? "verified" : "unverified";
  };
}

export const verifyAgainstPrimary = (subject: RadarVerificationSubject, evidence: readonly RadarPrimaryEvidence[]): RadarPrimaryStatus => indexPrimaryEvidence(evidence)(subject);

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
    // Hver adapter melder nøyaktig hva en grense utelot av varselpåstander (over taket: ukjent); kutt av tekst og versjonslister rører ingen av dem.
    out.push({ ecosystem, claims, truncated: false, withheld, unreadOverflow: document.unreadOverflow });
  }
  return out;
}

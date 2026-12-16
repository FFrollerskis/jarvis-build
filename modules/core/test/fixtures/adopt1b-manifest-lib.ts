import { rowOf, sectionByHeading, sha256Hex, stripMarks, tableRows, type Env } from "./adopt1b-doc-lib.ts";

/**
 * WP-ADOPT1b, vakt 2 (manifest og planstatus): `config/program/manifest.json` skal føre NØYAKTIG de seks adopterte planene (HF1-HF6), alle `ACTIVE`, alle med `decision_ref` D-523, versjon og domene som
 * ADR-001 addendum 1 §7.2, høyst én `ACTIVE` plan per domene, ingen oppføring for v2.1 eller v4.0 ved siden av HF1, og `guard.mode` = `report`. Programindeksens egne tester sjekker bare at `decision_ref` FINNES
 * og at modusen ikke er `enforce`; det lot en feil plan, versjon, status eller en manglende plan passere (ADOPT1 LOW 5).
 */
export const PLAN_IDS = ["HF1", "HF2", "HF3", "HF4", "HF5", "HF6"] as const;

export interface AdoptedPlan {
  readonly plan: string;
  readonly version: string;
  readonly domain: string;
  readonly sha256: string;
  readonly status: string;
}

/** Radene i ADR-001 §7.2 (eksakt utgave per plan). */
export function adrAdoptedPlans(adr: string): AdoptedPlan[] {
  const sec = sectionByHeading(adr, "### 7.2 ");
  if (sec === null) return [];
  return tableRows(sec)
    .filter((r) => /^HF[1-6]$/.test(r.cells[0] ?? ""))
    .map((r) => ({
      plan: r.cells[0]!,
      version: (/^v\d+(?:\.\d+)*/.exec(stripMarks(r.cells[1] ?? "")) ?? [""])[0]!,
      domain: stripMarks(r.cells[2] ?? ""),
      sha256: stripMarks(r.cells[4] ?? ""),
      status: stripMarks(r.cells[5] ?? "")
    }));
}

/** Fingeravtrykk av listen (plan, versjon, domene, SHA-256 av eierens PDF): det eierens «Ja» i D-523 faktisk adopterte. */
export function editionsDigest(plans: readonly AdoptedPlan[]): string {
  return sha256Hex(plans.map((p) => [p.plan, p.version, p.domain, p.sha256].join("|")).join("\n"));
}

export const EDITION_HINT =
  "Utgaven av en adoptert plan (versjon, domene eller SHA-256 i ADR-001 §7.2) er endret. En annen utgave er en NY adopsjon og krever en navngitt D-beslutning (ADR-001 §7.2; D-523): oppdater pinnen i modules/core/test/adopt1b-plan-manifest.test.ts sammen med den.";
export const MODE_HINT =
  "`guard.mode` er ikke `report`. Å slå på `enforce` er et eget valg som lead avgjør med en navngitt D-rad (D-497; ADR-001 addendum 1 §7.6; Q-115 pkt 1): kravet står i `manifestProblems` (`m.guard?.mode !== \"report\"`) i modules/core/test/fixtures/adopt1b-manifest-lib.ts, og selvtesten «guard.mode enforce felles» står i modules/core/test/adopt1b-plan-manifest.test.ts; oppdater begge og D-raden i samme commit (og pinnen i ADR-001 §7.6-punktet «guard.mode er report», runbook WPADOPT1B_DOC_GUARDS §3).";

export function manifestProblems(env: Env, pinnedEditions: string): string[] {
  const out: string[] = [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(env.docs.manifest);
  } catch (e) {
    return [`config/program/manifest.json er ikke gyldig JSON: ${(e as Error).message}`];
  }
  const m = manifest as { guard?: { mode?: unknown }; plans?: unknown };
  const adr = adrAdoptedPlans(env.docs.adr);
  const plans = Array.isArray(m.plans) ? (m.plans as Array<Record<string, unknown>>) : [];

  if (plans.length !== PLAN_IDS.length) out.push(`Manifestet har ${plans.length} planer; adopsjonen (D-523) har nøyaktig ${PLAN_IDS.length} (HF1-HF6, alle ACTIVE). v2.1 og v4.0 skal ikke ha egen oppføring (ADR-001 §7.2).`);
  const ids = plans.map((p) => String(p.plan));
  for (const id of PLAN_IDS) {
    const n = ids.filter((x) => x === id).length;
    if (n !== 1) out.push(`Manifestet har ${n} oppføringer for ${id}; det skal være nøyaktig én.`);
  }
  for (const id of ids) if (!(PLAN_IDS as readonly string[]).includes(id)) out.push(`Manifestet har en ukjent plan «${id}»; bare HF1-HF6 er adoptert (ADR-001 §7.2). En gammel masterplan (v2.1, v4.0) skal ikke stå ved siden av HF1.`);

  const domains = new Map<string, string[]>();
  for (const p of plans) {
    const id = String(p.plan);
    if (p.status !== "ACTIVE") out.push(`${id}: status er «${String(p.status)}», skal være ACTIVE (alle seks planene er adoptert i D-523).`);
    if (p.decision_ref !== "D-523") out.push(`${id}: decision_ref er «${String(p.decision_ref)}», skal være D-523 (raden som adopterer planene).`);
    const a = adr.find((x) => x.plan === id);
    if (a !== undefined) {
      if (p.version !== a.version) out.push(`${id}: versjon «${String(p.version)}» i manifestet er ikke «${a.version}» som i ADR-001 §7.2.`);
      if (p.domain !== a.domain) out.push(`${id}: domene «${String(p.domain)}» i manifestet er ikke «${a.domain}» som i ADR-001 §7.2.`);
    }
    if (p.status === "ACTIVE") {
      const key = String(p.domain);
      domains.set(key, [...(domains.get(key) ?? []), id]);
    }
  }
  for (const [domain, who] of domains) if (who.length > 1) out.push(`Domene «${domain}» har ${who.length} ACTIVE planer (${who.join(", ")}); høyst én ACTIVE versjon per domene (ADR-001 §7.2).`);

  if (m.guard?.mode !== "report") out.push(`${MODE_HINT} Faktisk: «${String(m.guard?.mode)}».`);

  const d523 = rowOf(env.docs.decisions, "D-523");
  if (d523 === null) out.push("D-523 finnes ikke som rad i DECISIONS_AND_ASSUMPTIONS.md, men alle seks planene viser til den.");
  else if (!d523.includes("ADOPSJON AV HF1-HF6")) out.push("D-523-raden heter ikke lenger «ADOPSJON AV HF1-HF6 …»: decision_ref skal peke på raden som adopterer planene.");

  if (adr.length !== PLAN_IDS.length) out.push(`ADR-001 §7.2 har ${adr.length} planrader, skal ha ${PLAN_IDS.length}.`);
  for (const a of adr) {
    if (!/^[0-9a-f]{64}$/.test(a.sha256)) out.push(`ADR-001 §7.2 ${a.plan}: «${a.sha256.slice(0, 20)}…» er ikke en SHA-256 (64 små heksadesimale tegn).`);
    if (a.status !== "ACTIVE") out.push(`ADR-001 §7.2 ${a.plan}: status «${a.status}», skal være ACTIVE.`);
  }
  const hashes = adr.map((a) => a.sha256);
  if (new Set(hashes).size !== hashes.length) out.push("ADR-001 §7.2 har to planer med samme SHA-256: hver plan har sin egen PDF.");
  if (adr.length === PLAN_IDS.length) {
    const d = editionsDigest(adr);
    if (d !== pinnedEditions) out.push(`${EDITION_HINT} Pinnet ${pinnedEditions.slice(0, 16)}…, faktisk ${d}.`);
  }
  return out;
}

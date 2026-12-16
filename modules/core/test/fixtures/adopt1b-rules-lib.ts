import { PATHS, bulletItems, collapseWhitespace, normalizeBlock, pointSegments, rowOf, sectionByHeading, sha256Hex, type Env } from "./adopt1b-doc-lib.ts";

/**
 * WP-ADOPT1b, vakt 1 (regelvakt) og 4e (bannerpekere): adopsjonen D-523 erstatter INGEN regel (ADR-001 addendum 1 §7.3 og §7.6). Reglene som står uendret er festet med SHA-256
 * av normalisert tekst, slik at en endring ikke kan gå stille gjennom en vanlig docs-PR. Å erstatte en regel er eierens NAVNGITTE D-beslutning (ADR-001 §2.1; Q-86 pkt 2): den som
 * gjør det oppdaterer pinnen i SAMME commit som D-raden. Vakten LESER bare; den fester kun det adopsjonen lover ikke å endre, ikke resten av dokumentene.
 */
export const RULE_PIN_HINT =
  "Dette er en regelendring: den krever eierens NAVNGITTE D-beslutning (ADR-001 §2.1; Q-86 pkt 2; ikke en vanlig docs-PR). Oppdater pinnen i modules/core/test/adopt1b-rules-pin.test.ts til den faktiske hashen i SAMME commit som D-raden som navngir regelen, og begrunn endringen der.";

export interface RulePins {
  /** CLAUDE.md-seksjonen «## Ufravikelige regler» (regel 1-12), blokknormalisert. */
  readonly claudeRules: string;
  /** ADR-001 §2.1 (grunnregelen), blokknormalisert. */
  readonly adr21: string;
  /** CLAUDE.md-setningen «Regel 1-12 og ADR-001 §2.1 er UENDRET: … (Q-86 pkt 2).», blank-sammenslått. */
  readonly claudeUnchanged: string;
  /** Eierens ordrette svar i ADR-001 §7.1 (blokksitatet), blank-sammenslått. */
  readonly adr71Quote: string;
  /** ADR-001 §7.3: nivå 1 og 2 «uendret» og presisering (a) og (b) («en plan svekker aldri en D-beslutning eller regel 1-12»; «§2.1 gjelder uendret»), blank-sammenslått. */
  readonly adr73: string;
  /** Hvert «uendret»-punkt i ADR-001 §7.6 (etikett → hash av blank-sammenslått punkt). Etiketten er bare for lesbarhet. */
  readonly adr76: Readonly<Record<string, string>>;
}

export const CLAUDE_RULES_HEADING = "## Ufravikelige regler";
export const ADR_21_HEADING = "### 2.1 ";
export const ADR_73_HEADING = "### 7.3 ";
export const ADR_76_HEADING = "### 7.6 ";
export const ADR_71_HEADING = "### 7.1 ";

export function claudeRulesBlock(claude: string): string | null {
  const s = sectionByHeading(claude, CLAUDE_RULES_HEADING);
  return s === null ? null : normalizeBlock(s);
}

export function adr21Block(adr: string): string | null {
  const s = sectionByHeading(adr, ADR_21_HEADING);
  return s === null ? null : normalizeBlock(s);
}

/**
 * ADR-001 §7.3, det nivåplasseringen IKKE endrer: tabellradene for nivå 1 og 2 («uendret») og presisering (a) og (b) i avsnittet «Tre presiseringer» (en plan overstyrer ingen D-beslutning og ingen av
 * «Ufravikelige regler» 1-12; §2.1 gjelder uendret også mot en plan). Resten av §7.3 (nivå 3 til 7 og presisering (c)) er leads tolkning av plasseringen, som eieren kan innskrenke, og er IKKE pinnet.
 * Returnerer null hvis radene eller avsnittet mangler (da er løftet borte).
 */
export function adr73Block(adr: string): string | null {
  const s = sectionByHeading(adr, ADR_73_HEADING);
  if (s === null) return null;
  const lines = s.split("\n");
  const rows = lines.filter((l) => /^\|\s*[12]\s*\|/.test(l)).map(collapseWhitespace);
  const para = lines.find((l) => l.startsWith("Tre presiseringer:"));
  if (rows.length !== 2 || para === undefined) return null;
  const cut = para.indexOf("(c)");
  if (cut < 0) return null;
  return [...rows, collapseWhitespace(para.slice(0, cut))].join("\n");
}

/** Alle punkter i ADR-001 §7.6, blank-sammenslått; null hvis seksjonen mangler. */
export function adr76Items(adr: string): string[] | null {
  const s = sectionByHeading(adr, ADR_76_HEADING);
  return s === null ? null : bulletItems(s).map(collapseWhitespace);
}

export function claudeUnchangedSentence(claude: string): string | null {
  const m = /Regel 1-12 og ADR-001 §2\.1 er UENDRET:.*?\(Q-86 pkt 2\)\./.exec(collapseWhitespace(claude));
  return m ? m[0] : null;
}

export function adr71Quote(adr: string): string | null {
  const s = sectionByHeading(adr, ADR_71_HEADING);
  if (s === null) return null;
  const quote = collapseWhitespace(
    s
      .split("\n")
      .filter((l) => l.startsWith(">"))
      .map((l) => l.replace(/^>\s?/, ""))
      .join(" ")
  );
  return quote === "" ? null : quote;
}

/** Faktiske hasher akkurat nå (for den som SKAL oppdatere pinnene sammen med en D-beslutning). */
export function currentPins(env: Env): {
  claudeRules: string | null;
  adr21: string | null;
  claudeUnchanged: string | null;
  adr71Quote: string | null;
  adr73: string | null;
  adr76: string[] | null;
} {
  const h = (s: string | null): string | null => (s === null ? null : sha256Hex(s));
  const items = adr76Items(env.docs.adr);
  return {
    claudeRules: h(claudeRulesBlock(env.docs.claude)),
    adr21: h(adr21Block(env.docs.adr)),
    claudeUnchanged: h(claudeUnchangedSentence(env.docs.claude)),
    adr71Quote: h(adr71Quote(env.docs.adr)),
    adr73: h(adr73Block(env.docs.adr)),
    adr76: items === null ? null : items.map((i) => sha256Hex(i))
  };
}

function pinMismatch(label: string, actual: string | null, pinned: string): string | null {
  if (actual === null) return `${label} finnes ikke lenger (slettet, omdøpt eller flyttet). ${RULE_PIN_HINT}`;
  const h = sha256Hex(actual);
  return h === pinned ? null : `${label} er endret: pinnet ${pinned.slice(0, 16)}…, faktisk ${h}. ${RULE_PIN_HINT}`;
}

/** Vakt 1: hash-pinnene. */
export function rulePinProblems(env: Env, pins: RulePins): string[] {
  const out: string[] = [];
  const add = (p: string | null): void => {
    if (p !== null) out.push(p);
  };
  add(pinMismatch("CLAUDE.md «Ufravikelige regler» 1-12 (hele seksjonen)", claudeRulesBlock(env.docs.claude), pins.claudeRules));
  add(pinMismatch("ADR-001 §2.1 (strengeste sikkerhetsregel vinner)", adr21Block(env.docs.adr), pins.adr21));
  add(pinMismatch("CLAUDE.md-setningen «Regel 1-12 og ADR-001 §2.1 er UENDRET: … (Q-86 pkt 2).»", claudeUnchangedSentence(env.docs.claude), pins.claudeUnchanged));
  add(pinMismatch("Eierens ordrette svar i ADR-001 §7.1 (blokksitatet)", adr71Quote(env.docs.adr), pins.adr71Quote));
  add(pinMismatch("ADR-001 §7.3: nivå 1 og 2 «uendret» og presisering (a) og (b) (en plan overstyrer ingen D-beslutning og ingen av «Ufravikelige regler» 1-12; §2.1 gjelder uendret)", adr73Block(env.docs.adr), pins.adr73));
  const items = adr76Items(env.docs.adr);
  if (items === null) {
    out.push(`ADR-001 §7.6 «Eksplisitt IKKE endret» finnes ikke lenger. ${RULE_PIN_HINT}`);
    return out;
  }
  const byHash = new Map(items.map((i) => [sha256Hex(i), i] as const));
  const pinnedHashes = new Set(Object.values(pins.adr76));
  for (const [label, hash] of Object.entries(pins.adr76)) {
    if (!byHash.has(hash)) out.push(`ADR-001 §7.6-punktet «${label}» er endret eller slettet (pinnet ${hash.slice(0, 16)}… finnes ikke blant de ${items.length} punktene). ${RULE_PIN_HINT}`);
  }
  for (const [hash, text] of byHash) {
    if (!pinnedHashes.has(hash)) out.push(`ADR-001 §7.6 har et punkt som ikke er pinnet (nytt eller endret): «${text.slice(0, 70)}…» (hash ${hash}). ${RULE_PIN_HINT}`);
  }
  if (items.length !== Object.keys(pins.adr76).length) out.push(`ADR-001 §7.6 har ${items.length} punkter, pinnet er ${Object.keys(pins.adr76).length}. ${RULE_PIN_HINT}`);
  return out;
}

/** CLAUDE.md skal fortsatt ha adopsjonspekerne (ingen frysing av resten av teksten). */
export const CLAUDE_REQUIRED_PHRASES: ReadonlyArray<{ label: string; phrase: string }> = [
  {
    label: "pekeren til gjeldende rekkefølge (ADR-001 addendum 1 §7, D-523)",
    phrase: "**Gjeldende rekkefølge** står i [ADR-001 addendum 1](docs/remediation/ADR-001-dokumenthierarki.md) (§7, D-523); listen over er foreldet og beholdes som historikk."
  },
  { label: "adopsjonen (D-523, ADR-001 addendum 1)", phrase: "De er adoptert som governing plansett 2026-12-16 (D-523, ADR-001 addendum 1)" },
  { label: "lenken til konfliktregisteret", phrase: "[docs/PROGRAM_CONFLICTS.md](docs/PROGRAM_CONFLICTS.md) (ingen stille vinner)" },
  { label: "strengeste regel i Prosjektstatus-blokken", phrase: "Strengeste sikkerhetsregel gjelder inntil en navngitt D-beslutning erstatter den." }
];

export function claudePointerProblems(env: Env): string[] {
  const flat = collapseWhitespace(env.docs.claude.replace(/^>\s?/gm, ""));
  const out: string[] = [];
  for (const { label, phrase } of CLAUDE_REQUIRED_PHRASES) {
    if (!flat.includes(phrase)) out.push(`CLAUDE.md har mistet ${label}: «${phrase.slice(0, 80)}…». Pekerne er det som hindrer at en leser følger den foreldede rekkefølgen (ADR-001 addendum 1 §7.3).`);
  }
  for (const rel of ["docs/remediation/ADR-001-dokumenthierarki.md", "docs/PROGRAM_CONFLICTS.md"]) {
    if (!env.exists(rel)) out.push(`CLAUDE.md peker på ${rel}, men filen finnes ikke.`);
  }
  return out;
}

/** Setninger som D-523 og ADR-001 §7.1 er enige om: ingen regel er erstattet, Q-86 pkt 2 er åpen. */
export const D523_REQUIRED_PHRASES: ReadonlyArray<string> = [
  "INGEN regel og ingen D-beslutning erstattes",
  "Q-86 pkt 2 (hvilke regler, om noen, som skal vike) forblir ÅPEN",
  "CLAUDE.md regel 10 (faseporten og «Bygges IKKE»-listene) står uendret"
];

export function adoptionTextProblems(env: Env): string[] {
  const out: string[] = [];
  const row = rowOf(env.docs.decisions, "D-523");
  if (row === null) return ["D-523 finnes ikke som rad i DECISIONS_AND_ASSUMPTIONS.md (adopsjonsbeslutningen er borte)."];
  const flat = collapseWhitespace(row);
  const quote = adr71Quote(env.docs.adr);
  if (quote !== null && !flat.includes(quote)) out.push("D-523 inneholder ikke eierens ordrette svar slik det står i ADR-001 §7.1: de to kopiene av sitatet skal være identiske.");
  for (const p of D523_REQUIRED_PHRASES) if (!flat.includes(p)) out.push(`D-523 har mistet «${p}»: adopsjonen skal være uten regelerstatning og Q-86 pkt 2 skal stå åpen til eieren navngir en regel (ADR-001 §2.1).`);
  if (/i en senere docs-bølge/.test(flat)) out.push("D-523 sier at bannerpekerne kommer «i en senere docs-bølge», men de er ført (vakt 4e): rad og repo er uenige.");
  // Q-86 pkt 2 må fortsatt stå åpent: raden ligger i åpen-seksjonen, og punkt (2) er ikke merket besvart.
  const q86 = rowOf(env.docs.questions, "Q-86");
  const open = sectionByHeading(env.docs.questions, "## Åpne spørsmål");
  if (q86 === null) out.push("Q-86 finnes ikke som rad i OPEN_QUESTIONS.md.");
  else {
    if (open === null || !open.includes(q86)) out.push("Q-86 ligger ikke lenger i seksjonen «Åpne spørsmål»: pkt 2 (navngitt regelerstatning) er fortsatt åpent (ADR-001 addendum 1 §7.6).");
    const p2 = pointSegments(q86).get(2);
    if (p2 === undefined) out.push("Q-86 har ikke lenger punkt (2) [eier] (navngitt regelerstatning).");
    else if (/BESVART|besvart|LUKKET|lukket/.test(p2.text)) out.push("Q-86 pkt 2 er merket besvart/lukket. Å erstatte en regel krever eierens NAVNGITTE D-beslutning (ADR-001 §2.1; Q-86 pkt 2): oppdater vakten sammen med den.");
  }
  return out;
}

/** Bannerpekere (4e): setningen som sier at planene rangeres over arkitekturdokumentene, og at strengeste sikkerhetsregel vinner fortsatt. */
export const BANNER_SENTENCE =
  "Fra 2026-12-16 rangeres planene HF1-HF6 over dette dokumentet (ADR-001 addendum 1 §7.3, D-523); den strengeste sikkerhetsregelen vinner fortsatt (ADR-001 §2.1).";
export const BANNER_DOCS = ["canonical", "security", "integrations", "deployment", "voice", "memory"] as const;

export function bannerProblems(env: Env, markdownFiles: ReadonlyArray<{ rel: string; text: string }>): string[] {
  const out: string[] = [];
  for (const key of BANNER_DOCS) {
    const head = collapseWhitespace(env.docs[key].split("\n").slice(0, 16).join("\n"));
    if (!head.includes(BANNER_SENTENCE)) out.push(`${PATHS[key]}: bannerpekeren mangler eller er endret i de første 16 linjene («${BANNER_SENTENCE.slice(0, 60)}…»). Uten den sier dokumentet fortsatt at det er øverst i hierarkiet.`);
  }
  for (const { rel, text } of markdownFiles) {
    text.split("\n").forEach((line, i) => {
      if (line.includes("Ved motstrid gjelder [CANONICAL_SPEC.md]") && !line.includes(BANNER_SENTENCE)) out.push(`${rel}:${i + 1}: «Ved motstrid gjelder [CANONICAL_SPEC.md]» uten bannerpekeren til ADR-001 addendum 1 §7.3.`);
    });
  }
  const adr = env.docs.adr;
  if (!/^### 7\.3 /m.test(adr)) out.push("ADR-001 har ikke lenger §7.3, som bannerpekerne henviser til.");
  if (!/^### 2\.1 /m.test(adr)) out.push("ADR-001 har ikke lenger §2.1, som bannerpekerne henviser til.");
  if (rowOf(env.docs.decisions, "D-523") === null) out.push("D-523, som bannerpekerne henviser til, finnes ikke som rad.");
  return out;
}

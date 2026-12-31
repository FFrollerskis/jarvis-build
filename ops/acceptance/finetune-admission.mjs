// WP-FT (HF6 §23, CI36): ADGANGSPORT FOR FINJUSTERING. REN, deterministisk sjekkliste: den trener ingenting, velger ingen leverandør, laster ingen modell og aktiverer ingenting.
// Svaret er «ikke adgang» med mindre alle åtte porter har dokumentert evidens; selv da betyr det bare «klar for eierens D-beslutning» (`activation_decision` er ALLTID false). UKJENT er aldri PASS.
// Uten avhengigheter, I/O, nettverk, LLM eller klokke: `now` er en parameter. CLI-inngangen ligger i `finetune-admission-cli.mjs`; evidensskjema og bruk i docs/runbooks/WPFT_FINETUNE_GATE.md.
// Gulvet ligger i KODE, ikke bare i config: config/learning/finetune-admission.json kan stramme inn (flere kravpunkter, kortere evidensalder, mindre slingring), aldri løsne.

export const PORT_IDS = Object.freeze(["value", "plateau", "dataset", "rights_privacy", "economics", "security", "lifecycle", "exit_criterion"]);

export const REQUIRED_ITEMS = Object.freeze({
  value: Object.freeze(["high_value_task_family", "stable_frequency", "measured_effect"]),
  plateau: Object.freeze(["retrieval", "context", "skills", "tools", "prompt", "routing"]),
  dataset: Object.freeze(["deduplicated", "bounded", "holdout_hidden", "sufficient_quality_examples", "restricted_data_excluded"]),
  rights_privacy: Object.freeze(["usage_rights", "legal_basis", "retention", "deletion", "cross_tenant_test"]),
  economics: Object.freeze(["system_solution_cost", "finetune_cost", "benefit_estimate", "favourable_over_system_solution"]),
  security: Object.freeze(["poisoning", "memorization", "injection", "model_supply_chain"]),
  lifecycle: Object.freeze(["model_registry", "versioning", "rollback", "vendor_hardware_plan", "sunset_plan"]),
  exit_criterion: Object.freeze(["defined_before_pilot", "no_critical_regression"])
});

/** Bare læringsberettigede oppgavefamilier (en test holder lista lik `TASK_FAMILIES` i @jarvis/contracts). UNKNOWN, ukjente og ikke-berettigede får aldri adgang. */
export const ADMISSIBLE_TASK_FAMILIES = Object.freeze(["scheduled.briefing", "agent.readonly", "tool.read", "conversation.turn", "situation.omission"]);

export const LIMITS = Object.freeze({ max_evidence_age_days: 90, plateau_max_score_spread: 0.02, min_eval_periods: 2, max_eval_periods: 100, min_eval_period_days: 7 });

/** Strengt: kun nøyaktig «PASS» teller. */
const PASS = "PASS";
const DAY_MS = 86_400_000;
/** Flyttall: 0,73 minus 0,71 er ikke nøyaktig 0,02. */
const EPSILON = 1e-9;
/** Referanse til evidens (repo-sti, artefakt- eller saks-id): ingen mellomrom, @, ? eller =, så den blir ingen fritekst, e-postadresse eller token i en spørrestreng. */
const REF = /^[A-Za-z0-9][A-Za-z0-9._/#:-]{2,199}$/;
/** Plassholdere er ikke evidens (prøves på stien uten `#…`, se `refParts`). */
const PLACEHOLDER = /^(?:tbd|tba|todo|n\/a|none|pending|x{3,})[._:-]*$/;
/** Kort navn på en metrikk. */
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._%/-]{0,79}$/u;
/** Strengt ISO 8601-tidspunkt med tidssone (`Date.parse` godtar også 30. februar og klokken 24). */
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const ENTRY_KEYS = Object.freeze(["status", "ref", "observed_at"]);
const SPECIFIC_KEYS = Object.freeze({
  value: Object.freeze(["effect_metric", "effect_value"]),
  plateau: Object.freeze(["periods"]),
  dataset: Object.freeze(["splits", "overlap", "personal_or_tenant_data"]),
  rights_privacy: Object.freeze([]),
  economics: Object.freeze([]),
  security: Object.freeze([]),
  lifecycle: Object.freeze([]),
  exit_criterion: Object.freeze(["metric", "direction", "system_only_baseline", "target", "measured_on"])
});
const SPLITS = Object.freeze(["train", "validation", "holdout"]);
const OVERLAPS = Object.freeze(["train_validation", "train_holdout", "validation_holdout"]);
const DIRECTIONS = Object.freeze(["higher_is_better", "lower_is_better"]);
const CONFIG_KEYS = Object.freeze(["schema_version", "note_no", "max_evidence_age_days", "plateau_max_score_spread", "ports"]);
const CONFIG_PORT_KEYS = Object.freeze(["id", "title_no", "requirement_no", "required_items"]);
const REVIEW_ID = "privacy_security_review";

const PHRASES = Object.freeze({
  config_invalid: "configen er ikke et objekt",
  config_shape: "configen har ukjente eller manglende felt",
  config_schema_version: "ukjent skjemaversjon",
  config_max_age: "maks evidensalder må være et heltall fra 1 til 90 dager",
  config_spread: "tillatt slingring i platået må være fra 0 til 0,02",
  config_ports: "configen må ha nøyaktig de åtte portene, hver én gang",
  config_port_shape: "en port i configen har ukjente, manglende eller tomme felt",
  config_port_requirements: "en port i configen mangler et kravpunkt koden krever",
  now_invalid: "klokken (now) mangler eller er ugyldig",
  family_not_admissible: "oppgavefamilien er ukjent eller ikke læringsberettiget",
  family_mismatch: "evidensen gjelder en annen eller ingen oppgavefamilie",
  evidence_invalid: "evidensen er ikke et objekt",
  ports_invalid: "`ports` er ikke et objekt",
  unknown_port: "ukjent port-id i evidensen",
  unknown_field: "ukjent felt i evidensen",
  port_missing: "porten mangler i evidensen",
  port_invalid: "porten er ikke et objekt",
  not_pass: "status er ikke nøyaktig PASS",
  ref_invalid: "mangler en gyldig evidensreferanse",
  observed_at_invalid: "observed_at mangler eller er ikke et gyldig tidspunkt med tidssone",
  observed_at_future: "observed_at ligger i framtiden",
  observed_at_stale: "evidensen er foreldet",
  covered_invalid: "`covered` må være en liste med kravpunkter",
  item_missing: "et kravpunkt er ikke dekket",
  item_unknown: "`covered` har et ukjent kravpunkt",
  effect_invalid: "målt effekt mangler metrikk eller et positivt tall",
  periods_too_few: "minst to evalueringsperioder kreves",
  period_invalid: "en evalueringsperiode har ugyldig start, slutt eller score, eller det er flere enn 100 perioder",
  period_too_short: "en evalueringsperiode er kortere enn 7 dager",
  periods_overlap: "evalueringsperiodene overlapper",
  period_after_observation: "en evalueringsperiode slutter etter observed_at",
  periods_stale: "den siste evalueringsperioden er foreldet",
  not_flat: "resultatet har ikke flatet ut",
  splits_invalid: "train, validation og holdout må ha hvert sitt positive antall",
  splits_overlap: "overlapp mellom splittene er ikke målt til 0",
  criterion_invalid: "utgangskriteriet mangler metrikk, retning, baseline eller mål",
  target_not_better: "målet er ikke strengt bedre enn system-only-baselinen",
  not_on_holdout: "system-only-baselinen er ikke målt på holdout",
  review_missing: "person- eller tenantdata (eller ukjent) krever egen personvern- og sikkerhetsreview",
  review_invalid: "reviewen har ugyldig form",
  review_ref_reused: "reviewen må ha en egen referanse, ikke en ports"
});

/** Vanlig objekt (literal eller JSON.parse): ikke null, matrise, Date eller noe med egen prototypekjede. */
function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
/** Leser kun EGNE egenskaper: en forurenset Object.prototype gir aldri evidens. */
const own = (object, key) => (has(object, key) ? object[key] : undefined);
const extraKeys = (object, allowed) => Object.keys(object).filter((key) => !allowed.includes(key));
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.length > 0;
const isLabel = (value) => typeof value === "string" && LABEL.test(value);

/** Millisekunder siden 1970, eller null for alt som ikke er et strengt tidspunkt (umulige datoer rulles ikke videre). */
function parseInstant(value) {
  if (typeof value !== "string") return null;
  const m = INSTANT.exec(value);
  if (m === null) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const millis = Number((m[7] ?? "0").padEnd(3, "0"));
  const offsetHour = Number(m[9] ?? "0");
  const offsetMinute = Number(m[10] ?? "0");
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const back = new Date(wall);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  return wall - (m[8] === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute) * 60_000;
}

/**
 * Sammenlignbar form av en referanse: små bokstaver, uten `.`-segmenter, doble og avsluttende skråstreker (også etter `#`) og tomme ankere.
 * `#…` er et anker når referansen er en sti eller et filnavn (samme dokument), men i «PR#412» er nummeret selve referansen.
 */
function refParts(ref) {
  const clean = (text) => text.split("/").filter((part) => part !== "" && part !== ".").join("/");
  const [base, ...anchors] = ref.toLowerCase().split("#");
  const path = clean(base);
  const anchor = anchors.map(clean).filter((part) => part !== "").join("#");
  return { path, key: anchor === "" || /[/.]/.test(path) ? path : `${path}#${anchor}` };
}

/** Felles for porter og review: eksakt PASS, en referanse og et ferskt, ikke framtidig observed_at. */
function evidenceCodes(entry, nowMs, maxAgeMs) {
  const codes = [];
  if (own(entry, "status") !== PASS) codes.push("not_pass");
  const ref = own(entry, "ref");
  // `..` kunne skrive samme dokument som en omvei («x/../security»).
  if (typeof ref !== "string" || !REF.test(ref) || ref.split(/[/#]/).includes("..") || PLACEHOLDER.test(refParts(ref).path)) codes.push("ref_invalid");
  const seen = parseInstant(own(entry, "observed_at"));
  if (seen === null) codes.push("observed_at_invalid");
  else if (seen > nowMs) codes.push("observed_at_future");
  else if (nowMs - seen > maxAgeMs) codes.push("observed_at_stale");
  return codes;
}

/** Hvert kravpunkt må stå i `covered`; et ukjent punkt feller også. Returnerer [kode, punkt?]. */
function coveredCodes(entry, required) {
  const covered = own(entry, "covered");
  if (!Array.isArray(covered) || !covered.every((c) => typeof c === "string")) return [["covered_invalid"]];
  const out = required.filter((item) => !covered.includes(item)).map((item) => ["item_missing", item]);
  if (covered.some((c) => !required.includes(c))) out.push(["item_unknown"]);
  return out;
}

function valueCodes(entry) {
  const effect = own(entry, "effect_value");
  return isLabel(own(entry, "effect_metric")) && isFiniteNumber(effect) && effect > 0 ? [] : ["effect_invalid"];
}

/** Platå: 2 til 100 adskilte perioder på minst 7 dager (slutt FØR neste start), ingen etter observasjonen, den siste fersk, og scoren flat. */
function plateauCodes(entry, { nowMs, maxAgeMs, maxSpread }) {
  const periods = own(entry, "periods");
  if (!Array.isArray(periods) || periods.length < LIMITS.min_eval_periods) return ["periods_too_few"];
  // Taket holder `Math.max(...)` under motorens argumentgrense: en stor liste gir nei, aldri et kast.
  if (periods.length > LIMITS.max_eval_periods) return ["period_invalid"];
  const parsed = [];
  for (const period of periods) {
    if (!isRecord(period) || extraKeys(period, ["from", "to", "score"]).length > 0) return ["period_invalid"];
    const from = parseInstant(own(period, "from"));
    const to = parseInstant(own(period, "to"));
    const score = own(period, "score");
    if (from === null || to === null || from >= to || !isFiniteNumber(score) || score < 0 || score > 1) return ["period_invalid"];
    if (to - from < LIMITS.min_eval_period_days * DAY_MS) return ["period_too_short"];
    parsed.push({ from, to, score });
  }
  parsed.sort((a, b) => a.from - b.from);
  const codes = [];
  if (parsed.some((p, i) => i > 0 && p.from <= parsed[i - 1].to)) codes.push("periods_overlap");
  const last = Math.max(...parsed.map((p) => p.to));
  const seen = parseInstant(own(entry, "observed_at"));
  if (seen !== null && last > seen) codes.push("period_after_observation");
  if (nowMs - last > maxAgeMs) codes.push("periods_stale");
  const scores = parsed.map((p) => p.score);
  if (Math.max(...scores) - Math.min(...scores) > maxSpread + EPSILON) codes.push("not_flat");
  return codes;
}

function datasetCodes(entry) {
  const codes = [];
  const splits = own(entry, "splits");
  if (!isRecord(splits) || extraKeys(splits, SPLITS).length > 0 || !SPLITS.every((k) => Number.isSafeInteger(own(splits, k)) && own(splits, k) > 0)) codes.push("splits_invalid");
  const overlap = own(entry, "overlap");
  if (!isRecord(overlap) || extraKeys(overlap, OVERLAPS).length > 0 || !OVERLAPS.every((k) => own(overlap, k) === 0)) codes.push("splits_overlap");
  return codes;
}

function exitCodes(entry) {
  const codes = [];
  const direction = own(entry, "direction");
  const baseline = own(entry, "system_only_baseline");
  const target = own(entry, "target");
  if (!isLabel(own(entry, "metric")) || !DIRECTIONS.includes(direction) || !isFiniteNumber(baseline) || !isFiniteNumber(target)) codes.push("criterion_invalid");
  else if (direction === "higher_is_better" ? target <= baseline : target >= baseline) codes.push("target_not_better");
  if (own(entry, "measured_on") !== "holdout") codes.push("not_on_holdout");
  return codes;
}

const SPECIFIC_CHECKS = Object.freeze({ value: valueCodes, plateau: plateauCodes, dataset: datasetCodes, exit_criterion: exitCodes });

function configPortCodes(ports) {
  // Riktig antall OG hver id til stede: da står hver id nøyaktig én gang, og ingen ukjent.
  if (!Array.isArray(ports) || ports.length !== PORT_IDS.length || !ports.every(isRecord) || !PORT_IDS.every((id) => ports.some((p) => own(p, "id") === id))) return ["config_ports"];
  const codes = [];
  for (const port of ports) {
    if (extraKeys(port, CONFIG_PORT_KEYS).length > 0 || !isText(own(port, "title_no")) || !isText(own(port, "requirement_no"))) codes.push("config_port_shape");
    const items = own(port, "required_items");
    if (!Array.isArray(items) || !items.every(isText) || !REQUIRED_ITEMS[own(port, "id")].every((item) => items.includes(item))) codes.push("config_port_requirements");
  }
  return codes.filter((code, i) => codes.indexOf(code) === i);
}

/** En config som er løsere enn gulvet i koden er ugyldig, og da får ingen adgang. */
function configCodes(config) {
  if (!isRecord(config)) return ["config_invalid"];
  const codes = [];
  if (extraKeys(config, CONFIG_KEYS).length > 0 || !CONFIG_KEYS.every((key) => has(config, key))) codes.push("config_shape");
  if (own(config, "schema_version") !== "1.0.0") codes.push("config_schema_version");
  const age = own(config, "max_evidence_age_days");
  if (!Number.isInteger(age) || age < 1 || age > LIMITS.max_evidence_age_days) codes.push("config_max_age");
  const spread = own(config, "plateau_max_score_spread");
  if (!isFiniteNumber(spread) || spread < 0 || spread > LIMITS.plateau_max_score_spread) codes.push("config_spread");
  return [...codes, ...configPortCodes(own(config, "ports"))];
}

function decide(missing, taskFamily) {
  const admissible = missing.length === 0;
  const ids = missing.map((m) => m.id).filter((id, i, all) => all.indexOf(id) === i);
  return {
    admissible,
    activation_decision: false,
    owner_decision_required: true,
    missing,
    message_no: admissible
      ? `${taskFamily}: alle åtte porter har dokumentert evidens. Dette betyr bare at saken er klar for eierens beslutning: ingenting er startet, trent eller aktivert. Standardvalget er fortsatt den billigere systemløsningen eller en nyere basemodell.`
      : `Ikke adgang til finjustering. Mangler: ${ids.join(", ")}. Standardvalget er den billigere systemløsningen (retrieval, kontekst, skills, verktøy, prompt og routing) eller en nyere basemodell.`
  };
}

/**
 * @param {unknown} taskFamily oppgavefamilien det søkes for
 * @param {unknown} evidence { task_family, ports: { <port-id>: {...} }, privacy_security_review? }
 * @param {unknown} config innholdet i config/learning/finetune-admission.json
 * @param {Date} now klokken dommen gjelder for (aldri lest inni funksjonen)
 */
export function finetuneAdmissionVerdict(taskFamily, evidence, config, now) {
  const missing = [];
  const add = (id, code, item) => missing.push({ id, code, label_no: `${id}: ${PHRASES[code]}${item === undefined ? "" : ` («${item}»)`}` });
  const badConfig = configCodes(config);
  for (const code of badConfig) add("config", code);
  const nowMs = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) add("input", "now_invalid");
  const family = typeof taskFamily === "string" && ADMISSIBLE_TASK_FAMILIES.includes(taskFamily);
  if (!family) add("task_family", "family_not_admissible");
  // Uten en gyldig config og en gyldig klokke kan ingen port vurderes.
  if (badConfig.length > 0 || !Number.isFinite(nowMs)) return decide(missing, taskFamily);

  const maxAgeMs = own(config, "max_evidence_age_days") * DAY_MS;
  const context = { nowMs, maxAgeMs, maxSpread: own(config, "plateau_max_score_spread") };
  const root = isRecord(evidence) ? evidence : {};
  if (!isRecord(evidence)) add("evidence", "evidence_invalid");
  if (extraKeys(root, ["task_family", "ports", REVIEW_ID]).length > 0) add("evidence", "unknown_field");
  if (own(root, "task_family") !== taskFamily) add("task_family", "family_mismatch");
  const rawPorts = own(root, "ports");
  const ports = isRecord(rawPorts) ? rawPorts : {};
  if (rawPorts !== undefined && !isRecord(rawPorts)) add("ports", "ports_invalid");
  if (extraKeys(ports, PORT_IDS).length > 0) add("ports", "unknown_port");

  const portKeys = [];
  for (const id of PORT_IDS) {
    const entry = own(ports, id);
    if (entry === undefined) {
      add(id, "port_missing");
      continue;
    }
    if (!isRecord(entry)) {
      add(id, "port_invalid");
      continue;
    }
    if (extraKeys(entry, [...ENTRY_KEYS, "covered", ...SPECIFIC_KEYS[id]]).length > 0) add(id, "unknown_field");
    for (const code of evidenceCodes(entry, nowMs, maxAgeMs)) add(id, code);
    const configured = own(config, "ports").find((p) => own(p, "id") === id);
    const required = [...REQUIRED_ITEMS[id], ...own(configured, "required_items").filter((item) => !REQUIRED_ITEMS[id].includes(item))];
    for (const [code, item] of coveredCodes(entry, required)) add(id, code, item);
    for (const code of SPECIFIC_CHECKS[id]?.(entry, context) ?? []) add(id, code);
    const ref = own(entry, "ref");
    if (typeof ref === "string") portKeys.push(refParts(ref).key);
  }

  // Person- eller tenantdata: alt annet enn nøyaktig `false` (også ukjent) regnes som JA og krever en egen review.
  const dataset = own(ports, "dataset");
  const personal = !isRecord(dataset) || own(dataset, "personal_or_tenant_data") !== false;
  if (!has(root, REVIEW_ID)) {
    if (personal) add(REVIEW_ID, "review_missing");
  } else {
    const review = root[REVIEW_ID];
    if (!isRecord(review) || extraKeys(review, ENTRY_KEYS).length > 0) add(REVIEW_ID, "review_invalid");
    else {
      const codes = evidenceCodes(review, nowMs, maxAgeMs);
      for (const code of codes) add(REVIEW_ID, code);
      if (codes.length === 0 && portKeys.includes(refParts(own(review, "ref")).key)) add(REVIEW_ID, "review_ref_reused");
    }
  }
  return decide(missing, taskFamily);
}

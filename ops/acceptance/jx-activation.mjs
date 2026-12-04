// WP-JX0 (HF5 JX-0, K6, D-JX-01, PC-1/PC-2): REN hjelper for JX-aktivering. Den utfører ingenting og aktiverer ingenting: den svarer kun på «hva mangler før eieren kan ta en navngitt D-beslutning om å
// aktivere denne JX-fasen?» ut fra porter som er målt (effektiv status i programindeksen) eller erklært av eieren. Samme form som EV-beredskapen (`modules/self-modification/src/evolution/readiness.ts`):
// `activation_decision` er ALLTID false (også med alle porter PASS: svaret er da «klar for eierens D-beslutning», aldri «aktiver»), og en port uten kjent status regnes som ikke oppfylt.
// Ingen I/O, ingen nettverk, ingen kjøretidsimport: brukes av testene og av eieren/lead i en økt. `activation` er det parsede innholdet i `config/continuity/activation.json`.

/** Strengt: kun nøyaktig «PASS» teller. «pass», «ok», true, tall og alt annet er ikke oppfylt. */
const PASS = "PASS";

function statusOf(entry) {
  if (typeof entry === "string") return { status: entry, weak: false };
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) return { status: typeof entry.status === "string" ? entry.status : "UNKNOWN", weak: entry.weak_evidence === true };
  return { status: "UNKNOWN", weak: false };
}

/**
 * @param {string} phase «JX0» .. «JX8»
 * @param {Record<string, string | { status: string, weak_evidence?: boolean }>} portStatus effektiv status per port-id (G01..G17, ORL0..ORL5) og eier-erklærte HF1-DOD-nn. En PASS med `weak_evidence: true` er ikke «gyldig evidens».
 * @param {{ phases: Record<string, { title_no: string, activation_requires: string[] }> }} activation innholdet i activation.json
 */
export function jxActivationVerdict(phase, portStatus, activation) {
  const spec = activation?.phases !== undefined && Object.prototype.hasOwnProperty.call(activation.phases, phase) ? activation.phases[phase] : undefined;
  const base = { phase, activation_decision: false, owner_decision_required: true };
  if (spec === undefined) {
    return { ...base, title_no: "ukjent fase", requires: [], met: [], missing: [{ id: `fase:${phase}`, status: "UNKNOWN", unknown: true, label_no: "fasen finnes ikke i activation.json" }], ready_for_owner_decision: false, message_no: `ukjent fase ${phase}: ingenting kan vurderes` };
  }
  const table = typeof portStatus === "object" && portStatus !== null && !Array.isArray(portStatus) ? portStatus : {};
  const requires = [...spec.activation_requires];
  const met = [];
  const missing = [];
  for (const id of requires) {
    const known = Object.prototype.hasOwnProperty.call(table, id);
    const { status, weak } = known ? statusOf(table[id]) : { status: "UNKNOWN", weak: false };
    if (status === PASS && !weak) met.push(id);
    else if (status === PASS && weak) missing.push({ id, status: "PASS_SVAK_EVIDENS", unknown: false, label_no: `${id} står PASS, men evidensen er svak (ikke gyldig)` });
    else if (status === "OPEN" || status === "FAIL") missing.push({ id, status, unknown: false, label_no: `${id} står ${status}` });
    else missing.push({ id, status: "UNKNOWN", unknown: true, label_no: `${id} har ingen kjent status (måling mangler eller eieren har ikke erklært den)` });
  }
  // En fase uten porter har ingenting å vurdere (JX0 har ingen flagg): «klar» uten krav ville vært en vakuøs sannhet.
  const ready = requires.length > 0 && missing.length === 0;
  const message_no = requires.length === 0
    ? `${phase} har ingen aktiveringsporter: det finnes ingenting å aktivere`
    : ready
      ? `${phase}: alle porter står PASS med gyldig evidens. Klar for eierens D-beslutning (ingenting er aktivert)`
      : `${phase}: ikke klar. Mangler ${missing.map((m) => m.id).join(", ")}`;
  return { ...base, title_no: spec.title_no, requires, met, missing, ready_for_owner_decision: ready, message_no };
}

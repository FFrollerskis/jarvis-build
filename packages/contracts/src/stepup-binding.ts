/**
 * WP-S1 (JARVIS-111, Q-71): modusen for server-side kanalbinding og den FAIL-CLOSED koblingen til høyrisiko-flaggene som ventet på den. Ren og deterministisk (ingen I/O): parseren og porten kjøres én gang ved
 * oppstart i `apps/api/src/main.ts`, og hele den effektive miljø-kopien som går videre til de fire flaggfamiliene (og, siden WP-MC1a fiks-runde 1, OIDC-innloggingen `buildOidcWiring`) kommer herfra.
 *
 * MODUS (`JARVIS_STEPUP_CHANNEL_BINDING`):
 *  - `observe` (STANDARD, også når usatt): serveren beregner «ville nektet» og skriver en revisjonsrad, men nekter ingenting = atferden er identisk med main pluss revisjonsstøy. Eieren gjennomgår enhetslisten.
 *  - `enforce`: en kanal som ikke hører til enhetstypen nektes (`channel_not_allowed_for_device_kind`), fail-closed. Settes av eieren etter gjennomgangen (runbook).
 *  - Alt annet (skrivefeil som `enforced`, `ENFORCE`, `on`, `true`) = `observe` og MELDES som `invalid_value` i status. Modusen er aldri «enforce» ved en feiltolkning, og oppstarten krasjer ikke. Dette er trygt fordi
 *    høyrisiko-flaggene under bare får effekt i `enforce`: en skrivefeil kan aldri skru på noe, bare la være å stramme inn.
 *
 * FAIL-CLOSED KOBLING: kapabilitetene som avhenger av at kanalen i en økt er sann (step-up for hjem/bil/familie/helse-inntak/Apple/økonomi-lesing, vekstskriving, utgående kommunikasjon, hendelsesabonnementet) får
 * INGEN effekt når modusen ikke er `enforce`. Flaggene fjernes fra den effektive miljø-kopien (`env`) FØR de leses, og hvert flagg eieren faktisk hadde slått på meldes i `blocked` med årsaken
 * `stepup_binding_not_enforced` (vises i `/infra/status` og oppstartsloggen). Ingen stille suksess: flagget står på, men kapabiliteten finnes ikke, og status sier hvorfor.
 */
export const STEPUP_CHANNEL_BINDING_ENV = "JARVIS_STEPUP_CHANNEL_BINDING";
export const STEPUP_BINDING_NOT_ENFORCED = "stepup_binding_not_enforced";

export type StepUpBindingMode = "observe" | "enforce";

export interface StepUpBindingSetting {
  readonly mode: StepUpBindingMode;
  readonly enforced: boolean;
  /** Den rå verdien når den var satt men ugyldig (avkortet, kun synlige ASCII-tegn); ellers `null`. Aldri en hemmelighet: kun modusnavnet eieren skrev. */
  readonly invalid_value: string | null;
}

export function parseStepUpBindingMode(raw: string | undefined): StepUpBindingSetting {
  if (raw === undefined || raw === "" || raw === "observe") return { mode: "observe", enforced: false, invalid_value: null };
  if (raw === "enforce") return { mode: "enforce", enforced: true, invalid_value: null };
  return { mode: "observe", enforced: false, invalid_value: raw.replace(/[^\x21-\x7e]/g, "?").slice(0, 40) };
}

/** `on` = flagget er slått på med eksakt `on` (etter trim); `list` = ikke-tom liste/verdi (f.eks. plattformlisten). */
export type StepUpBoundFlagRequest = "on" | "list";

export interface StepUpBoundFlag {
  readonly name: string;
  readonly request: StepUpBoundFlagRequest;
}

export interface StepUpBoundGroup {
  readonly id: string;
  /** Hva gruppen gir som avhenger av en sann kanal (for status og runbook). */
  readonly relies_on: string;
  readonly flags: readonly StepUpBoundFlag[];
}

/**
 * ALLE flaggene som er koblet til modusen. Listen er verifisert mot koden (runbook §5): `PERSONAL_FLAG_NAMES` (`modules/tool-gateway/src/personal/flags.ts`), `parseGrowthWritePlatforms`
 * (`modules/growth/src/write/config.ts`), `parseCommsConfig` (`modules/comms/src/config.ts`: utgående + de fire flaggene som krever `JARVIS_COMMS_OUTBOUND`, ellers stopper oppstarten) og `situationFlagsFromEnv`
 * (`modules/situations/src/flags.ts`: hovedbryteren; underflaggene gjelder kun under den), og `buildOidcWiring` (`apps/api/src/oidc-wiring.ts`: hovedbryteren `JARVIS_OIDC`; den øvrige OIDC-konfigurasjonen er ren
 * konfigurasjon). En vakttest låser at hvert navn her finnes i koden og at ingen av familienes flagg mangler.
 */
export const STEPUP_BOUND_FLAG_GROUPS: readonly StepUpBoundGroup[] = Object.freeze([
  {
    id: "personal",
    relies_on: "step-up (signert enhetsøkt fra en eier-kanal) for kritiske hjem-/bilhandlinger, familie, Apple CalDAV/CardDAV, personlig økonomi-lesing; helse-inntaket krever kanalene mobile/watch",
    flags: [
      { name: "JARVIS_PERSONAL_HOME_CRITICAL", request: "on" }, { name: "JARVIS_PERSONAL_CAR", request: "on" }, { name: "JARVIS_PERSONAL_FAMILY", request: "on" },
      { name: "JARVIS_PERSONAL_HEALTH_INGEST", request: "on" }, { name: "JARVIS_PERSONAL_APPLE_DAV", request: "on" }, { name: "JARVIS_PERSONAL_FINANCE_READ", request: "on" },
      { name: "JARVIS_PERSONAL_CONTEXT", request: "on" }
    ]
  },
  {
    id: "growth_write",
    relies_on: "step-up for alle skrivehandlinger mot annonse-/analyseplattformene (pengeøkende klasse C/D)",
    flags: [{ name: "JARVIS_GROWTH_WRITE_PLATFORMS", request: "list" }]
  },
  {
    id: "comms_outbound",
    relies_on: "step-up for eierens utgående kommunikasjon (`/comms/action`, `comms.*`); leverandør-lesing, utgående samtale, kontakter og møter krever utgående",
    flags: [
      { name: "JARVIS_COMMS_OUTBOUND", request: "on" }, { name: "JARVIS_COMMS_VENDOR_READS", request: "on" }, { name: "JARVIS_COMMS_CALLS", request: "on" },
      { name: "JARVIS_COMMS_CONTACTS", request: "on" }, { name: "JARVIS_COMMS_MEETINGS", request: "on" }
    ]
  },
  {
    id: "situation_signals",
    relies_on: "step-up for eierens kontrollhandlinger på hendelsesabonnementet (hovedbryteren; underflaggene gjelder kun under den)",
    flags: [{ name: "JARVIS_SITUATION_SIGNALS", request: "on" }]
  },
  {
    // WP-MC1a fiks-runde 1 (B-M2): en IdP-kobling (`POST /owner/identity-links`) er stien til innlogging som en person, og koblingen autoriseres med step-up (signert enhetsøkt fra en eier-kanal). Uten kanalbindingen kan en
    // enhet av en lavtillits-type PÅSTÅ kanalen `web` og opprette en kobling; flagget har derfor ingen effekt uten `enforce` (som de fire eldre familiene).
    id: "oidc_identity_links",
    relies_on: "step-up for eierens opprettelse av IdP-koblinger (`/owner/identity-links`; en kobling er stien til innlogging som personen); selve innloggingsrutene er uautentiserte og bundet av samme hovedbryter",
    flags: [{ name: "JARVIS_OIDC", request: "on" }]
  },
  {
    // WP-UI1 (UI1a): eier-flaten (`/owner`, `POST /owner/surfaces`) er en ren klient mot eksisterende ruter og lager ingen egen skrivevei, men den gjør skrivehandlinger (som igjen krever step-up fra en eier-kanal) til noe eieren trykker på. Uten
    // kanalbindingen kan en enhet av en lavtillits-type påstå kanalen `web`; flaggene har derfor ingen effekt uten `enforce` (som de øvrige familiene). Flaten finnes ikke uten begge flaggene (flatelisten er tom = ingen flate).
    id: "owner_ui",
    relies_on: "step-up for eierens skrivehandlinger fra eier-flaten (hver rute håndhever selv step-up; flaten kan ikke gi det den ikke har); hovedbryteren og flatelisten (ingen flate uten en navngitt id)",
    flags: [{ name: "JARVIS_OWNER_UI", request: "on" }, { name: "JARVIS_OWNER_UI_SURFACES", request: "list" }]
  },
  {
    // WP-WIRE-FIN: eierens opprettelse av betalingsintensjoner (`POST /finance/actions` `create_payment_intent`) krever step-up OG kanalen `web`, og koblingen lar chat/bekreftelse finne eierens egne intensjoner og lar de daglige finansjobbene
    // ta eierens tenant. Uten kanalbindingen kan en enhet av en lavtillits-type PÅSTÅ kanalen `web`; flagget har derfor ingen effekt uten `enforce` (som de øvrige familiene).
    id: "finance_owner_payments",
    relies_on: "step-up og kanalen web for eierens opprettelse av betalingsintensjoner (`/finance/actions` create_payment_intent), og oppslag av eierens egne intensjoner fra chat/bekreftelse",
    flags: [{ name: "JARVIS_FINANCE_OWNER_PAYMENTS", request: "on" }]
  },
  {
    // WP-AUTONOMY1: å GI autonomi (opprette/erstatte/gjenopprette en binding) løsner en grense og autoriseres med step-up fra en skriftlig eierflate. Uten kanalbindingen kan en enhet av en lavtillits-type PÅSTÅ kanalen
    // `web`; flagget har derfor ingen effekt uten `enforce`. Tilbakekallet (strammer inn) er bevisst IKKE bundet.
    id: "autonomy_grant",
    relies_on: "step-up fra en skriftlig eierkanal for eierens opprettelse og gjenoppretting av autonomi-bindinger (`executive.set_autonomy_binding`/`restore_autonomy_binding`)",
    flags: [{ name: "JARVIS_CONTROL_AUTONOMY_GRANT", request: "on" }]
  },
  {
    // WP-JX5a: eierens telefoniflate velger hvor innringere overføres og setter i gang anrop. Uten kanalbindingen kan en enhet av en lavtillits-type PÅSTÅ kanalen `web`; flagget har derfor ingen effekt uten `enforce`.
    id: "telephony",
    relies_on: "step-up for eierens telefonihandlinger (`/telephony/action`: numre, overføringsnummer, kø og ringing); leverandør-webhooken er signaturverifisert og bundet av samme hovedbryter",
    flags: [{ name: "JARVIS_TELEPHONY", request: "on" }]
  }
]);

export interface StepUpBlockedFlag {
  readonly flag: string;
  readonly group: string;
  readonly reason: typeof STEPUP_BINDING_NOT_ENFORCED;
}

export interface StepUpBindingGate {
  readonly setting: StepUpBindingSetting;
  /** Den EFFEKTIVE miljø-kopien flaggfamiliene skal lese. I `enforce` (og når ingenting var slått på) er innholdet likt originalen; ellers er de blokkerte flaggene fjernet. Originalen røres aldri. */
  readonly env: Record<string, string | undefined>;
  /** Flagg eieren HADDE slått på, men som ikke har effekt fordi modusen ikke er `enforce`. Tom i `enforce`. */
  readonly blocked: readonly StepUpBlockedFlag[];
}

function requested(flag: StepUpBoundFlag, value: string | undefined): boolean {
  if (value === undefined) return false;
  const trimmed = value.trim();
  return flag.request === "on" ? trimmed === "on" : trimmed !== "";
}

export function applyStepUpBindingGate(source: Readonly<Record<string, string | undefined>>): StepUpBindingGate {
  const setting = parseStepUpBindingMode(source[STEPUP_CHANNEL_BINDING_ENV]);
  const env: Record<string, string | undefined> = { ...source };
  if (setting.enforced) return { setting, env, blocked: [] };
  const blocked: StepUpBlockedFlag[] = [];
  for (const group of STEPUP_BOUND_FLAG_GROUPS) {
    for (const flag of group.flags) {
      if (requested(flag, source[flag.name])) blocked.push({ flag: flag.name, group: group.id, reason: STEPUP_BINDING_NOT_ENFORCED });
      // Fjernes UANSETT (også en verdi som ikke teller som «på»): en parser som er mer tolerant enn denne funksjonen skal aldri kunne lese en verdi herfra.
      delete env[flag.name];
    }
  }
  return { setting, env, blocked };
}

/** Status for `/infra/status` og oppstartsloggen: ingen verdier, kun modus, ugyldig verdi og blokkerte flaggnavn. */
export interface StepUpBindingStatus {
  readonly mode: StepUpBindingMode;
  readonly enforced: boolean;
  readonly invalid_value: string | null;
  readonly blocked: ReadonlyArray<{ readonly flag: string; readonly group: string; readonly reason: string }>;
}

/**
 * `/infra/status` for den suverene eieren (fiks-runde 1, A-L3): oppstartsstatusen PLUSS antall AKTIVE enheter i eierens tenant som har en step-up-type utledet KUN av en gammel, klient-oppgitt etikett
 * (`device_kind_source = 'legacy_label'`, `isUnreviewedStepUpDevice`). Eieren skal ha 0 her (eller en eksplisitt akseptert liste) FØR `enforce` (runbook §7 trinn 5). `null` = kunne ikke telles (aldri et stille 0).
 */
export interface StepUpBindingLiveStatus extends StepUpBindingStatus {
  readonly legacy_label_step_up_devices: number | null;
}

export function describeStepUpBinding(gate: Pick<StepUpBindingGate, "setting" | "blocked">): StepUpBindingStatus {
  return {
    mode: gate.setting.mode, enforced: gate.setting.enforced, invalid_value: gate.setting.invalid_value,
    blocked: gate.blocked.map((b) => ({ flag: b.flag, group: b.group, reason: b.reason }))
  };
}

/**
 * Én linje til eierens Telegram-`/status` (fiks-runde 1, B-L6): modus, om verdien var ugyldig, og de blokkerte flaggene (kun NAVN, aldri verdier; verdien som var feil gjentas aldri). Telegram-statusen er eierens
 * eneste daglige innsyn i modusen uten å åpne dashbordet, og en eier som har slått på et høyrisiko-flagg uten `enforce` skal se det der (flagget har ingen effekt, og årsaken stod ellers bare i logg og `/infra/status`).
 * Ren funksjon: innholdet er testet uten Telegram. Linjen begynner alltid med `stepup:` og har ingen linjeskift.
 */
export function stepUpBindingStatusLine(status: Pick<StepUpBindingStatus, "mode" | "enforced" | "invalid_value" | "blocked">): string {
  const parts = [`stepup: ${status.mode}`];
  if (status.invalid_value !== null) parts.push("ugyldig modusverdi (behandlet som observe)");
  if (status.blocked.length > 0) parts.push(`${status.blocked.length} flagg uten effekt fordi enforce mangler: ${status.blocked.map((b) => b.flag).join(", ")}`);
  else if (status.enforced) parts.push("kanalbinding på");
  else parts.push("kun revisjon, ingen blokkerte flagg");
  return parts.join("; ");
}

/**
 * Oppstartsloggen (`apps/api/src/main.ts`): `null` når det ikke er noe å melde (modus `observe`, ingen blokkerte flagg, ingen ugyldig verdi) = ingen ekstra loggline (identisk med main); ellers hendelsen som skrives. Ren funksjon, så
 * betingelsen og innholdet er testet uten å starte api-prosessen: en eier som har slått på et høyrisiko-flagg uten `enforce` SKAL se det i loggen (ingen stille suksess).
 */
export function stepUpBindingLogEvent(gate: Pick<StepUpBindingGate, "setting" | "blocked">): ({ readonly msg: "stepup_channel_binding" } & StepUpBindingStatus) | null {
  if (!gate.setting.enforced && gate.blocked.length === 0 && gate.setting.invalid_value === null) return null;
  return { msg: "stepup_channel_binding", ...describeStepUpBinding(gate) };
}

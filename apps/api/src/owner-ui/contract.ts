/**
 * WP-UI1 (UI1a): KONTRAKTEN mellom serveren og eier-flaten (`apps/web/owner.html`).
 *
 * Serveren er den ENESTE kilden til hva flaten viser: flatekatalogen (`POST /owner/surfaces`) bærer flater, seksjoner, handlinger, felt, risikoklasse, step-up, angrebarhet og bekreftelsesnivå. Siden har INGEN egen liste over
 * domener, handlinger, klasser eller step-up; den eneste statiske listen i siden er den LUKKEDE endepunkt-allowlisten under (`OWNER_UI_ENDPOINTS`), som låses mot denne filen av en test. Siden kaller aldri en rute som ikke står
 * både i katalogen og i allowlisten.
 *
 * REN DATA: alt her er JSON-serialiserbart (ingen funksjoner, ingen HTML). Tekstene er norsk brukertekst; identifikatorer er engelske. Feltnavn er aldri identitetsfelt (`FORBIDDEN_IDENTITY_BODY_KEYS`, låst av test): identitet,
 * tenant, person og rom kommer utelukkende fra det verifiserte grantet.
 *
 * KONTRAKTSREGEL: legg til felt, ALDRI fjern eller omdøp (senere økter bygger videre på denne filen). `OWNER_UI_SURFACE_IDS` og `OWNER_UI_ENDPOINTS` vokser kun ved at en økt legger til sine egne.
 */
export const OWNER_UI_CONTRACT_VERSION = 1;

/** Flatene som finnes i koden. `JARVIS_OWNER_UI_SURFACES` kan bare navngi disse (ukjent id = ignorert og meldt i oppstartsloggen). Ingen `*`/`all`. */
export const OWNER_UI_SURFACE_IDS = ["situations"] as const;
export type OwnerUiSurfaceId = (typeof OWNER_UI_SURFACE_IDS)[number];

/** Katalogruten (eneste NYE serverrute i UI1a). */
export const OWNER_UI_CATALOG_ENDPOINT = "/owner/surfaces";

/**
 * Den LUKKEDE allowlisten: hver rute en flate kan kalle. Speilet i `apps/web/owner.html` (`ENDPOINT_ALLOWLIST`), låst likt av en kildetest. En flate som legger til en rute må legge den hit (og i siden) i SAMME commit.
 * UI1a: situasjonsflaten (`/situations/signals/*`, nøyaktig nøklene i rutetabellen i `situation-signal-routes.ts`).
 */
export const OWNER_UI_ENDPOINTS: readonly string[] = Object.freeze([
  "/situations/signals/subscriptions/list", "/situations/signals/status", "/situations/signals/log", "/situations/signals/assessments", "/situations/signals/simulate", "/situations/signals/rule-tuning",
  "/situations/signals/subscriptions/subscribe", "/situations/signals/subscriptions/set-enabled", "/situations/signals/subscriptions/remove", "/situations/signals/quiet-bypass",
  "/situations/signals/feedback", "/situations/signals/rule-tuning/reset"
]);

export type OwnerUiCapabilityClass = "A" | "B" | "C" | "D";
export type OwnerUiFieldKind = "text" | "number" | "boolean" | "enum" | "json";
export type OwnerUiMode = "read" | "write";
/** `none` = ingen bekreftelse (lesing), `dialog` = bekreftelsesdialog med merkene FØR trykk, `typed` = dialog + skrevet ressurs-/handlings-id (klasse D og ALL destruktiv endring). */
export type OwnerUiConfirm = "none" | "dialog" | "typed";
export type OwnerUiTrust = "internal" | "untrusted";
export type OwnerUiResultView = "table" | "detail" | "execution" | "raw";
/** `top_level` = feltene står ved siden av `grant_token`; `parameters` = feltene ligger i `parameters` (som `/executive/mutate`). */
export type OwnerUiWrap = "top_level" | "parameters";

export interface OwnerUiOption {
  readonly value: string;
  readonly label_no: string;
}

export interface OwnerUiField {
  readonly name: string;
  readonly kind: OwnerUiFieldKind;
  readonly label_no: string;
  readonly required: boolean;
  readonly help_no?: string;
  readonly placeholder_no?: string;
  /** text/json: høyeste lengde i tegn (serverens grense). */
  readonly max_length?: number;
  /** number: heltall innenfor grensene (serverens grenser). */
  readonly min?: number;
  readonly max?: number;
  readonly options?: readonly OwnerUiOption[];
  /** Avhengige valg: `field` er et annet felt i samme handling, eller `$space` (valgt rom); `map` gir valgene per verdi. En verdi uten oppføring gir ingen valg. */
  readonly options_by?: { readonly field: string; readonly map: Readonly<Record<string, readonly OwnerUiOption[]>> };
  readonly default?: string | number | boolean;
  /** Forhåndsutfyll fra raden handlingen er bundet til (`negate` snur en boolsk verdi). */
  readonly default_from_row?: { readonly key: string; readonly negate?: boolean };
}

export interface OwnerUiTypedConfirm {
  /** Kroppsfeltet som settes til `true` når eieren har bekreftet (serverens eget bekreftelsesflagg), eller utelatt når bekreftelsen kun er klientside. */
  readonly flag_key?: string;
  /** Kroppsfeltet som bærer den skrevne verdien (serveren sammenligner mot ressursen). */
  readonly echo_key?: string;
  /** Feltet i handlingen hvis verdi eieren må skrive (ressurs-id). Utelatt = handlingens id. */
  readonly echo_field?: string;
}

export interface OwnerUiResultColumn {
  readonly key: string;
  readonly label_no: string;
  readonly kind?: "text" | "bool" | "time" | "code";
}

export interface OwnerUiResultSpec {
  readonly view: OwnerUiResultView;
  /** Punktsti i svaret (`data.subscriptions`); tom = hele svaret. */
  readonly path: string;
  readonly columns?: readonly OwnerUiResultColumn[];
  readonly empty_no?: string;
}

export interface OwnerUiRowBinding {
  /** Handlingen hvis tabellrader gir knappen sine verdier. */
  readonly source_action: string;
  /** feltnavn i denne handlingen -> kolonnenøkkel i raden. */
  readonly map: Readonly<Record<string, string>>;
  /** Knappen vises kun på rader der `row[key] === equals` (f.eks. kun justerte regler kan tilbakestilles). Utelatt = alle rader. */
  readonly when?: { readonly key: string; readonly equals: string | number | boolean };
}

export interface OwnerSurfaceAction {
  readonly id: string;
  readonly endpoint: string;
  readonly label_no: string;
  readonly description_no: string;
  /** Faste kroppsfelt (aldri identitet). */
  readonly body: Readonly<Record<string, string | number | boolean>>;
  readonly fields: readonly OwnerUiField[];
  readonly wrap: OwnerUiWrap;
  readonly mode: OwnerUiMode;
  /** AVLEDET fra verktøydefinisjonen, aldri kopiert for hånd. */
  readonly capability_class: OwnerUiCapabilityClass;
  /** AVLEDET fra rutetabellen (`access === "owner_write"`). */
  readonly step_up: boolean;
  /** AVLEDET fra verktøydefinisjonen. */
  readonly reversible: boolean;
  readonly rollback_no?: string;
  readonly destructive: boolean;
  readonly confirm: OwnerUiConfirm;
  readonly typed_confirm?: OwnerUiTypedConfirm;
  /** Tar ruten en `idempotency_key`? Da lager siden en NY nøkkel per eierhandling (aldri gjenbrukt). */
  readonly idempotency_key: boolean;
  readonly output_trust: OwnerUiTrust;
  readonly result: OwnerUiResultSpec;
  readonly row_binding?: OwnerUiRowBinding;
  /** En lesehandling som viser tilstanden før/etter (avstemming etter et ukjent utfall). */
  readonly preview_action?: string;
  /** Eierens tekst for rutens egne domenekoder ved 404 (nøkkelen er svarets `reason`, ellers `error`). Siden kjenner ingen domener selv, så uten en tekst her viser den kun koden. */
  readonly error_texts?: Readonly<Record<string, string>>;
}

export interface OwnerUiSection {
  readonly id: string;
  readonly title_no: string;
  readonly description_no?: string;
  /** Handlingene i seksjonen, i visningsrekkefølge. */
  readonly action_ids: readonly string[];
  /** Lesehandlinger som hentes automatisk når seksjonen vises. */
  readonly auto_load: readonly string[];
}

export interface OwnerUiSpace {
  readonly id: string;
  readonly label_no: string;
}

export interface OwnerSurface {
  readonly id: OwnerUiSurfaceId;
  readonly title_no: string;
  readonly description_no: string;
  /** Rommene et grant kan være scopet til for denne flaten (første = standard). Rommet kommer ALLTID fra grantet, aldri fra en kropp. */
  readonly spaces: readonly OwnerUiSpace[];
  readonly sections: readonly OwnerUiSection[];
  readonly actions: readonly OwnerSurfaceAction[];
}

export interface OwnerUiInactiveSurface {
  readonly id: string;
  readonly reason: "domain_disabled" | "catalog_build_failed";
}

/** Det katalogruten svarer med (under `data`). `lockdown` følger den durable kill switchen (fail-closed: kan den ikke leses er den `true`). */
export interface OwnerUiCatalog {
  readonly contract_version: number;
  readonly lockdown: boolean;
  readonly surfaces: readonly OwnerSurface[];
  readonly inactive: readonly OwnerUiInactiveSurface[];
}

/** Det `deps.ownerUi` bærer (bygget ÉN gang ved oppstart; `lockdown` leses per forespørsel). */
export interface OwnerUiApiDeps {
  readonly surfaces: readonly OwnerSurface[];
  readonly inactive: readonly OwnerUiInactiveSurface[];
}

/** Bekreftelsesnivået følger av klassen og destruktivitet, aldri av en håndskrevet verdi per handling. */
export function confirmLevel(mode: OwnerUiMode, capabilityClass: OwnerUiCapabilityClass, destructive: boolean): OwnerUiConfirm {
  if (mode === "read") return "none";
  if (destructive || capabilityClass === "D") return "typed";
  return "dialog";
}

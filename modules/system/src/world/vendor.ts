/** Kontrakten mellom FakeWorld og en leverandør-fake (EN fil per leverandør under `vendors/`). */

export interface WorldRequest {
  readonly seq: number;
  readonly method: string;
  /** Stien slik FakeWorld mottok den (uten query). For rewrites fra preloaden er dette leverandørens ekte sti. */
  readonly path: string;
  readonly query: string;
  /** Små bokstaver; verdier for autorisasjons-/nøkkel-headere er ALLEREDE maskert. */
  readonly headers: Readonly<Record<string, string>>;
  /** Verten klienten egentlig ba om (`x-sys-original-host`), eller null for en direkte loopback-URL. */
  readonly originalHost: string | null;
  readonly bodyText: string;
  /** Parset JSON-kropp, eller undefined hvis kroppen ikke er JSON. */
  readonly json: unknown;
}

export interface SseScript {
  /** Ferdig formaterte SSE-biter (f.eks. `data: {...}\n\n`). */
  readonly chunks: readonly string[];
  readonly chunkDelayMs?: number;
  /** true = kutt forbindelsen etter siste bit uten å avslutte svaret pent (avbrutt strøm). */
  readonly abortAfter?: boolean;
}

export interface WorldResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly sse?: SseScript;
  /** Forsinkelse FØR svaret (ms, tak 60 000). */
  readonly delayMs?: number;
  /** true = ødelegg socketen uten svar. */
  readonly destroy?: boolean;
}

/** Legitimasjonen en forespørsel MÅ bære. FakeWorld sammenligner den RÅE headeren (før maskering) med `values`. */
export interface ExpectedCredential {
  /** Header-navnet med små bokstaver. */
  readonly header: string;
  /** Godtatte verdier nøyaktig slik de står på wire, f.eks. `Bearer <token>`. */
  readonly values: readonly string[];
}

export interface Vendor {
  readonly id: string;
  /** Verter preloaden ruter hit (må stå i `VENDOR_HOSTS` med samme leverandør-id). */
  readonly hosts: readonly string[];
  /** Stiprefikser for direkte loopback-URL-er (f.eks. `/gemma-local/`), der leverandøren ikke kan kjennes på `x-sys-original-host`. */
  readonly pathPrefixes: readonly string[];
  /** undefined = leverandøren kjenner ikke forespørselen: FakeWorld svarer 404 og teller den som uventet. */
  handle(request: WorldRequest): WorldResponse | Promise<WorldResponse | undefined> | undefined;
  /**
   * Forventet legitimasjon for denne forespørselen; `undefined` = ingen forventning (leverandøren kan da bare sjekke at headeren finnes). Bærer forespørselen en ANNEN verdi, får `handle` den UTEN headeren (og skal svare 401, slik den
   * gjør når headeren mangler), og forespørselsloggen viser `<rejected>` i stedet for `<masked>`.
   */
  expectedCredential?(request: WorldRequest): ExpectedCredential | undefined;
}

export interface LoggedRequest {
  readonly seq: number;
  readonly at: number;
  readonly vendor: string | null;
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly originalHost: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly handled: boolean;
  readonly status: number;
}

export interface EgressEvent {
  readonly proc: string;
  readonly seq: number;
  readonly type: string;
  readonly via?: string;
  readonly host?: string;
  readonly port?: string | number;
  readonly method?: string;
  readonly path?: string;
  readonly probe?: boolean;
}

export interface UnexpectedEgress {
  readonly kind: "blocked_egress" | "unhandled_world_request";
  readonly detail: string;
}

import { webcrypto } from "node:crypto";
import vm from "node:vm";

/**
 * WP-H0: minimal «nettleser» for å kjøre de selvstendige sidene i `apps/web/*.html` (ingen byggesteg, ingen DOM-bibliotek i repoet) i en vm-kontekst. Dekker nøyaktig DOM-flaten kontrollsenter-siden bruker
 * (getElementById/createElement/appendChild/setAttribute/textContent/classList/addEventListener/<dialog>) pluss localStorage, WebCrypto (Ed25519), fetch (skriptet) og location/history.
 * Ikke en generell DOM: det er en testhjelper som lar oss bevise sidens LOGIKK (autentisering, rendering, handlingsflyt, hemmelighetsvask) uten en ekte nettleser.
 */
export class FakeElement {
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  className = "";
  open = false;
  disabled = false;
  /** WP-UI1b (tillegg): avkrysningsfelt (`input type=checkbox`). */
  checked = false;
  value = "";
  returnValue = "";
  content = "";
  /** Alle verdier `textContent` har fått (nyeste sist) - lar tester se mellomtilstander som overskrives raskt (f.eks. statuslinjen). */
  readonly history: string[] = [];
  /** CSSOM-stil (`el.style.x = ...`): kun lagring, ingen beregning. */
  readonly style: Record<string, string> = {};
  /** `data-*`-attributter via `el.dataset.x = ...`: kun lagring. */
  readonly dataset: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private ownText = "";

  constructor(readonly tagName: string, private readonly doc: FakeDocument) {}

  get id(): string { return this.attrs.get("id") ?? ""; }
  get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(""); }
  set textContent(value: string) { for (const c of this.children) c.detach(); this.children = []; this.ownText = String(value); this.history.push(this.ownText); }
  get classList(): { add(c: string): void; remove(c: string): void; toggle(c: string, force?: boolean): void; contains(c: string): boolean } {
    const set = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const write = (s: Set<string>) => { this.className = [...s].join(" "); };
    return {
      add: (c) => { const s = set(); s.add(c); write(s); },
      remove: (c) => { const s = set(); s.delete(c); write(s); },
      toggle: (c, force) => { const s = set(); if (force === undefined ? !s.has(c) : force) s.add(c); else s.delete(c); write(s); },
      contains: (c) => set().has(c)
    };
  }

  appendChild(child: FakeElement): FakeElement { child.parent = this; this.children.push(child); if (child.id) this.doc.register(child); return child; }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "id") this.doc.register(this);
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  addEventListener(type: string, fn: (event: unknown) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  removeEventListener(type: string, fn: (event: unknown) => void): void { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)); }
  dispatch(type: string, event: Record<string, unknown> = {}): void { for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => undefined, target: this, ...event }); }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.detach(); }
  focus(): void { this.doc.activeElement = this; }
  showModal(): void { this.open = true; }
  close(returnValue = ""): void { this.returnValue = returnValue; this.open = false; this.dispatch("close"); }
  private detach(): void { this.parent = null; if (this.id) this.doc.unregister(this); }

  /** Alle etterkommere (dybde først) som oppfyller predikatet. */
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => { for (const c of el.children) { if (predicate(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
}

export class FakeDocument {
  activeElement: FakeElement | null = null;
  visibilityState = "visible";
  /** `<body>`: der delte skript (f.eks. banneret i `device-key.js`) legger synlige elementer. */
  readonly body: FakeElement = new FakeElement("body", this);
  private readonly byId = new Map<string, FakeElement>();
  private owner: { content: string } | null = null;

  constructor(html: string) {
    // Kun markup utenfor <script>/<style> (kode og CSS kan inneholde tekst som ligner på tagger).
    const markup = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "");
    for (const m of markup.matchAll(/<([a-z0-9]+)\b([^>]*)>/g)) {
      const id = /\sid="([^"]+)"/.exec(m[2] as string)?.[1];
      if (id === undefined) continue;
      const el = new FakeElement(m[1] as string, this);
      el.setAttribute("id", id);
      // Starttilstand fra markup: class="..." (f.eks. hidden).
      const cls = /\sclass="([^"]*)"/.exec(m[2] as string)?.[1];
      if (cls) el.className = cls;
    }
    const meta = /<meta name="jarvis-owner" content="([^"]*)">/.exec(html)?.[1];
    if (meta) this.owner = { content: meta.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">") };
  }

  /** Sidene som lytter på `visibilitychange` m.m. (lagring; en test utløser dem med `dispatch`). */
  hidden = false;
  private readonly docListeners = new Map<string, Array<(event: unknown) => void>>();
  addEventListener(type: string, fn: (event: unknown) => void): void { this.docListeners.set(type, [...(this.docListeners.get(type) ?? []), fn]); }
  removeEventListener(type: string, fn: (event: unknown) => void): void { this.docListeners.set(type, (this.docListeners.get(type) ?? []).filter((f) => f !== fn)); }
  /** WP-UI1 (tillegg): utløser lyttere siden har lagt på `document` (f.eks. `visibilitychange`). */
  dispatch(type: string, event: Record<string, unknown> = {}): void { for (const fn of this.docListeners.get(type) ?? []) fn({ type, ...event }); }
  /** Ingen selektormotor: sidene som bruker `querySelectorAll` for tellere m.m. får en tom liste. */
  querySelectorAll(_selector: string): FakeElement[] { return []; }

  register(el: FakeElement): void { this.byId.set(el.id, el); }
  unregister(el: FakeElement): void { if (this.byId.get(el.id) === el) this.byId.delete(el.id); }
  getElementById(id: string): FakeElement | null { return this.byId.get(id) ?? null; }
  createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
  querySelector(selector: string): { content: string } | null { return selector.includes("jarvis-owner") ? this.owner : null; }
}

type IdbEvent = { preventDefault(): void; stopPropagation(): void; target: unknown };
type IdbHandler = ((event: IdbEvent) => void) | null;

/** En forespørsel (`get`/`add`/`open`) i den falske IndexedDB: resultatet står klart med en gang, hendelsene leveres senere (som i en ekte nettleser). */
class FakeIdbRequest {
  result: unknown = undefined;
  error: { name: string } | null = null;
  onsuccess: IdbHandler = null;
  onerror: IdbHandler = null;
  onupgradeneeded: IdbHandler = null;
  onblocked: IdbHandler = null;
}

class FakeIdbTransaction {
  error: { name: string } | null = null;
  oncomplete: IdbHandler = null;
  onerror: IdbHandler = null;
  onabort: IdbHandler = null;
  aborted = false;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly idb: FakeIndexedDb) {
    setTimeout(() => this.drain(), 0);
  }

  objectStore(name: string): { get(key: string): FakeIdbRequest; add(value: unknown): FakeIdbRequest; put(value: unknown): FakeIdbRequest } {
    const store = this.idb.rows.get(name);
    if (store === undefined) throw new Error(`NotFoundError: ${name}`);
    const keyOf = (value: unknown): string => String((value as Record<string, unknown>)[this.idb.keyPaths.get(name) ?? "id"]);
    const request = (work: (req: FakeIdbRequest) => void): FakeIdbRequest => {
      const req = new FakeIdbRequest();
      work(req);
      this.queue.push(() => {
        if (req.error !== null) {
          let prevented = false;
          req.onerror?.({ preventDefault: () => { prevented = true; }, stopPropagation: () => undefined, target: req });
          if (!prevented) {
            this.aborted = true;
            this.error = req.error;
          }
        } else {
          req.onsuccess?.({ preventDefault: () => undefined, stopPropagation: () => undefined, target: req });
        }
      });
      return req;
    };
    return {
      get: (key) => request((req) => { req.result = store.get(key); }),
      add: (value) => request((req) => {
        if (this.idb.failAdd !== null) { req.error = { name: this.idb.failAdd }; return; }
        const key = keyOf(value);
        if (store.has(key)) req.error = { name: "ConstraintError" };
        else store.set(key, this.idb.rewriteAdd === null ? value : this.idb.rewriteAdd(value as Record<string, unknown>));
      }),
      put: (value) => request(() => { store.set(keyOf(value), value); })
    };
  }

  private drain(): void {
    while (this.queue.length > 0 && !this.aborted) (this.queue.shift() as () => void)();
    const event: IdbEvent = { preventDefault: () => undefined, stopPropagation: () => undefined, target: this };
    if (this.aborted) this.onabort?.(event);
    else this.oncomplete?.(event);
  }
}

/**
 * Minimal, hermetisk IndexedDB for sidene (WP-SECFIX2): kun det `apps/web/device-key.js` bruker (open/onupgradeneeded/createObjectStore/transaction/get/add/put). Verdier lagres som objekter (ingen strukturert kloning),
 * så en `CryptoKey` beholder sin identitet og `extractable`-flagg. En ekte nettleser bevises i Playwright-testen; dette er logikkbeviset i vm-konteksten. Testkroker: `failOpen`, `failAdd`, `rewriteAdd`.
 */
export class FakeIndexedDb {
  readonly rows = new Map<string, Map<string, unknown>>();
  readonly keyPaths = new Map<string, string>();
  failOpen = false;
  /** Navnet på feilen `add` skal gi (f.eks. `QuotaExceededError`); `null` = normal oppførsel. */
  failAdd: string | null = null;
  /** En lagring som leverer noe ANNET enn det som ble lagt inn: omskriver posten `add` lagrer (f.eks. en privatnøkkel som ikke passer, eller en annen offentlig nøkkel); `null` = lagres uendret. */
  rewriteAdd: ((value: Record<string, unknown>) => Record<string, unknown>) | null = null;
  opened = 0;

  open(_name: string, _version?: number): FakeIdbRequest {
    const req = new FakeIdbRequest();
    this.opened += 1;
    const created = this.rows.size === 0;
    const db = {
      objectStoreNames: { contains: (name: string): boolean => this.rows.has(name) },
      createObjectStore: (name: string, options: { keyPath: string }): void => { this.rows.set(name, new Map()); this.keyPaths.set(name, options.keyPath); },
      transaction: (_store: string, _mode: string): FakeIdbTransaction => new FakeIdbTransaction(this),
      close: (): void => undefined
    };
    req.result = db;
    setTimeout(() => {
      if (this.failOpen) {
        req.error = { name: "SecurityError" };
        req.onerror?.({ preventDefault: () => undefined, stopPropagation: () => undefined, target: req });
        return;
      }
      if (created) req.onupgradeneeded?.({ preventDefault: () => undefined, stopPropagation: () => undefined, target: req });
      req.onsuccess?.({ preventDefault: () => undefined, stopPropagation: () => undefined, target: req });
    }, 0);
    return req;
  }

  /** Den lagrede enhetsnøkkelposten (eller `undefined`): hjelper for testene. */
  record(store = "keys", key = "device"): Record<string, unknown> | undefined {
    return this.rows.get(store)?.get(key) as Record<string, unknown> | undefined;
  }
}

/** `signal` finnes bare når siden sendte et (vm-konteksten har `AbortController`/`AbortSignal` kun når en test gir dem i `globals`). */
export interface FetchCall { path: string; body: Record<string, unknown>; signal?: AbortSignal }
export type FetchRoute = (call: FetchCall) => { status?: number; body: unknown } | undefined;
/** WP-UI1 (tillegg): et skriptet svar som i tillegg kan være `networkError` (får `fetch` til å avvises, som et brutt nett) eller `hang` (en forespørsel som aldri svarer: tidsavbrudd). `FetchRoute` er uendret; `runPage` tar imot begge former. */
export type FetchAnswer = { status?: number; body: unknown } | { networkError: true } | { hang: true };
export type ScriptedFetchRoute = (call: FetchCall) => FetchAnswer | undefined | Promise<FetchAnswer | undefined>;

/** Adressen siden står på. Den er statisk (som før) med mindre `runPage` får `trackLocation`: da oppdaterer `history.replaceState` den, slik at en test kan se hva som står i adresselinjen etterpå. */
export interface PageLocation { search: string; pathname: string; hash: string; origin: string; protocol: string; hostname: string; host: string }

export interface PageHarness {
  document: FakeDocument;
  fetchCalls: FetchCall[];
  storage: Map<string, string>;
  /** WP-SECFIX2: den falske IndexedDB der enhetsnøkkelen ligger (ikke i `storage`). */
  idb: FakeIndexedDb;
  confirmations: string[];
  /** Adressene siden har satt med `history.replaceState` (url-argumentet), i rekkefølge. */
  replacedUrls: string[];
  /** WP-UI1: sidens `location` (samme objekt siden leser). */
  location: PageLocation;
  /** WP-UI1: utløser lyttere siden har lagt på `window` (f.eks. `hashchange`). */
  fireWindowEvent(type: string, event?: Record<string, unknown>): void;
  /** Venter til betingelsen er sann (poller på event-løkken). */
  waitFor(condition: () => boolean, message: string, timeoutMs?: number): Promise<void>;
  byId(id: string): FakeElement;
}

/**
 * Kjører ALLE inline-scriptene i `html` i rekkefølge (WP-SECFIX2: de delte skriptene som `renderStaticPage()` setter inn kommer først, sidens eget script sist) i ÉN vm-kontekst med den falske nettleseren.
 * `route` svarer på alle fetch-kall. `options.storage`/`options.idb` lar en test starte med forhåndsfylt lagring (f.eks. en eldre nøkkel i localStorage).
 */
export function runPage(
  html: string, route: ScriptedFetchRoute,
  options: {
    search?: string; confirm?: (text: string) => boolean; storage?: Map<string, string>; idb?: FakeIndexedDb; globals?: Record<string, unknown>;
    /** WP-UI1 (tillegg, valgfri; standard uendret `/control` og tom hash): adressen siden starter på. */
    pathname?: string; hash?: string;
    /** WP-UI1 (tillegg): `history.replaceState` oppdaterer `location` (standard: kun registrert i `replacedUrls`, som før). */
    trackLocation?: boolean;
  } = {}
): PageHarness {
  const document = new FakeDocument(html);
  const fetchCalls: FetchCall[] = [];
  const storage = options.storage ?? new Map<string, string>();
  const idb = options.idb ?? new FakeIndexedDb();
  const confirmations: string[] = [];
  const replacedUrls: string[] = [];
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] as string);
  if (scripts.length === 0) throw new Error("fant ikke script i siden");
  const fakeFetch = async (path: string, init?: { body?: string; signal?: AbortSignal }) => {
    // Som i en nettleser: med et allerede avbrutt signal sendes forespørselen aldri (den registreres ikke), og en hengende forespørsel avvises når signalet avbrytes.
    const signal = init?.signal;
    if (signal?.aborted === true) throw signal.reason;
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call: FetchCall = signal === undefined ? { path, body } : { path, body, signal };
    fetchCalls.push(call);
    const answer = (await route(call)) ?? { status: 404, body: { error: "no_route_in_test" } };
    if ("networkError" in answer) throw new TypeError("Failed to fetch");
    if ("hang" in answer) return new Promise<never>((_resolve, reject) => { signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    const status = answer.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => answer.body, text: async () => JSON.stringify(answer.body) };
  };
  const session = new Map<string, string>();
  const windowListeners = new Map<string, Array<(event: unknown) => void>>();
  const windowObject: Record<string, unknown> = {
    confirm: (text: string) => { confirmations.push(text); return options.confirm ? options.confirm(text) : true; },
    addEventListener: (type: string, fn: (event: unknown) => void) => { windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]); },
    removeEventListener: (type: string, fn: (event: unknown) => void) => { windowListeners.set(type, (windowListeners.get(type) ?? []).filter((f) => f !== fn)); },
    scrollY: 0
  };
  const location: PageLocation = { search: options.search ?? "", pathname: options.pathname ?? "/control", hash: options.hash ?? "", origin: "http://localhost", protocol: "http:", hostname: "localhost", host: "localhost" };
  const replaceState = (_state: unknown, _title: string, url?: string): void => {
    replacedUrls.push(String(url));
    if (options.trackLocation !== true || url === undefined) return;
    const parts = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(String(url));
    if (parts === null) return;
    location.pathname = parts[1] === "" ? location.pathname : (parts[1] as string);
    location.search = parts[2] ?? "";
    location.hash = parts[3] ?? "";
  };
  // Siden kjører ikke i en ramme: `window.parent === window` (kommandoskallet er den eneste som ville sendt meldinger oppover).
  windowObject["parent"] = windowObject;
  const context = vm.createContext({
    document, fetch: fakeFetch, crypto: webcrypto, TextEncoder, URLSearchParams, Date, JSON, Promise, Map, Set, Array, Object, String, Number, Error, Math, btoa, indexedDB: idb,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); }, removeItem: (k: string) => { storage.delete(k); } },
    sessionStorage: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => { session.set(k, v); }, removeItem: (k: string) => { session.delete(k); } },
    location,
    history: { replaceState },
    console,
    window: windowObject,
    navigator: {},
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
    setInterval: () => 0,
    clearTimeout,
    setTimeout,
    // Test-spesifikke globaler (f.eks. en falsk `WebSocket` og `navigator.mediaDevices` for talesiden) overstyrer standardene over.
    ...(options.globals ?? {})
  });
  for (const script of scripts) vm.runInContext(script, context);
  const waitFor = async (condition: () => boolean, message: string, timeoutMs = 4000) => {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${message}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const byId = (id: string): FakeElement => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`mangler element ${id}`);
    return el;
  };
  const fireWindowEvent = (type: string, event: Record<string, unknown> = {}): void => { for (const fn of windowListeners.get(type) ?? []) fn({ type, ...event }); };
  return { document, fetchCalls, storage, idb, confirmations, replacedUrls, location, fireWindowEvent, waitFor, byId };
}

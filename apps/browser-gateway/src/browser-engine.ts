import { EgressBlockedError, assertPublicHttpUrl } from "./egress-policy.ts";
import { EGRESS_DENIED_HEADER } from "./egress-proxy.ts";

/**
 * D-339 (Tobias direkte i chat: "playwrite er viktig for at den skal kunne
 * kontrollere mer" - bekrefter branch (a) fra det tidligere D-326-funnet:
 * lokal/selv-hostet nettleserautomasjon, ALDRI en tredjeparts cloud-browser-
 * leverandør). Denne FØRSTE sliceen bygger KUN read-only nettleser-
 * kapabilitet - `navigate`/`extract_text`/`screenshot`. `click`/`fill_form`/
 * `submit` (mutasjon av tredjeparts nettsider) er BEVISST IKKE bygget denne
 * sliceen.
 *
 * REMEDIERING DEL 2 (JARVIS-008) endrer kontrakten:
 *   - HVERT kall får sin egen, tomme `BrowserContext` (ingen delt side/cookies/lagring mellom
 *     kall, og to kallere kan aldri lese eller bytte hverandres side). `extract_text` og
 *     `screenshot` tar derfor selv en `url` - det finnes ingen «gjeldende side» å huske.
 *   - All trafikk fra Chromium går gjennom `EgressProxy` (se egress-proxy.ts) - ingen bane til
 *     loopback/RFC1918/link-local/metadata/compose-verter, heller ikke via redirects/subressurser.
 *   - Chromium-sandboxen er PÅKREVD (`chromiumSandbox: true`). Starter ikke nettleseren med
 *     sandbox, feiler gatewayen lukket (`/health` = 503) - det finnes ingen stille `--no-sandbox`.
 */
export interface BrowserEngine {
  navigate(url: string): Promise<{ url: string; title: string }>;
  extractText(url: string): Promise<string>;
  screenshot(url: string): Promise<string>;
  /** Starter en ekte tom side (`about:blank`) i en frisk kontekst - svarer `false` hvis nettleseren ikke virker. */
  healthCheck(): Promise<boolean>;
  close(): Promise<void>;
}

export const MAX_EXTRACTED_TEXT_CHARS = 200_000;
export const NAVIGATION_TIMEOUT_MS = 15_000;
export const MAX_CONCURRENT_CONTEXTS = 2;
/**
 * WP-SECFIX10 G4: total frist for ALT arbeid i en kontekst (opprettelse, navigasjon og selve handlingen, f.eks. `page.title()`).
 * Sammen med `CLOSE_DEADLINE_MS` innenfor rutens 30 s-frist (`INVOKE_TIMEOUT_MS`; låst av en test). Normalt rydder motoren FØR
 * kalleren får 504; ved en hengende `close()` kan ruten svare 504 først (samme kropp), og nettleseren resirkuleres. Uten fristen
 * kan en side som låser hovedtråden etter `load` holde plassen for alltid og gi varig 429.
 */
export const WORK_DEADLINE_MS = 25_000;
/** Øvre grense for `context.close()`: plassen frigis også når selve lukkingen henger. */
export const CLOSE_DEADLINE_MS = 5_000;
/** Øvre grense for helsesjekken (en ekte tom side). */
export const HEALTH_DEADLINE_MS = 8_000;

/** Arbeidet i en kontekst overskred fristen. Ingen intern tekst: kalleren får generisk 504. */
export class BrowserDeadlineError extends Error {
  constructor() {
    super("browser_gateway_deadline");
    this.name = "BrowserDeadlineError";
  }
}

interface ContextSlot {
  context: import("playwright").BrowserContext | undefined;
  /** Nettleseren konteksten ble laget i (for resirkulering etter en lukking som overskred fristen). */
  browser?: import("playwright").Browser;
  /** Satt når kallet er ferdig eller fristen er gått: en kontekst som lages senere lukkes av den som lager den. */
  expired: boolean;
}

/** Race mot en frist. `Promise.race` abonnerer på `work`, så et senere avslag er allerede håndtert (ingen uhåndtert rejection); tidtakeren ryddes alltid. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BrowserDeadlineError()), ms);
        timer.unref();
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Gjenbrukt syntaktisk validering (ingen DNS) - `EgressBlockedError` ved brudd. */
export function assertNavigableUrl(rawUrl: unknown): string {
  return assertPublicHttpUrl(rawUrl);
}

export interface PlaywrightEngineOptions {
  /** `http://127.0.0.1:PORT` til `EgressProxy`. PÅKREVD - uten proxy finnes ingen egress-kontroll. */
  proxyServer: string;
  /** Chromium-sandbox. Standard `true`; `false` er KUN for tester som kjører som root i en sandkasse. */
  sandbox?: boolean;
  /** Eksplisitt Chromium-binær (KUN tester/dev; produksjonsimaget bruker Playwrights egen). */
  executablePath?: string;
  /** Testsøm: erstatter start av Chromium (en falsk nettleser). Produksjon bruker alltid Playwright. */
  launchBrowser?: () => Promise<import("playwright").Browser>;
  /** Total frist for arbeid i en kontekst (standard `WORK_DEADLINE_MS`). */
  workDeadlineMs?: number;
  /** Frist for `context.close()` (standard `CLOSE_DEADLINE_MS`). */
  closeDeadlineMs?: number;
}

export class BrowserBusyError extends Error {
  constructor() {
    super("browser_gateway_busy");
    this.name = "BrowserBusyError";
  }
}

/**
 * Én delt Chromium-PROSESS (starten er dyr), men én ny `BrowserContext` per kall - og
 * konteksten lukkes alltid (også ved feil/timeout).
 */
/**
 * Arkitekt-review av #219 (P2): WebRTC/ICE sender UDP (og TCP-kandidater) DIREKTE, utenom `--proxy-server`. En angriperside kunne
 * dermed nå docker-bro, vertens tjenester og LAN uten om egress-proxyen. `disable_non_proxied_udp` slår av all UDP som ikke går
 * via proxyen (og HTTP-proxyen støtter ikke UDP, så WebRTC mot ikke-proxiede mål blir stengt). Låst av en test mot ekte Chromium.
 */
export const CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  "--disable-dev-shm-usage",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp"
];

export class PlaywrightBrowserEngine implements BrowserEngine {
  private browserPromise: Promise<import("playwright").Browser> | undefined;
  private currentBrowser: import("playwright").Browser | undefined;
  /** Kall som holder en plass (taket `MAX_CONCURRENT_CONTEXTS` gjelder dette). */
  private inFlight = 0;
  /** Alt arbeid som bruker nettleseren akkurat nå (kall + helsesjekker): resirkulering skjer først når dette er 0. */
  private activeWork = 0;
  /** Nettlesere der en `context.close()` overskred fristen (kan ha en sone-kontekst): lukkes og byttes ut når ingen jobber er i gang. */
  private readonly recycleTargets = new Set<import("playwright").Browser>();

  constructor(private readonly options: PlaywrightEngineOptions) {
    if (!options.proxyServer) {
      throw new Error("browser_gateway_proxy_required");
    }
  }

  private async browser(): Promise<import("playwright").Browser> {
    if (!this.browserPromise) {
      const launched: Promise<import("playwright").Browser> = (async () => {
        if (this.options.launchBrowser !== undefined) {
          const fake = await this.options.launchBrowser();
          fake.on("disconnected", () => this.forgetBrowser(launched));
          this.currentBrowser = fake;
          return fake;
        }
        const { chromium } = await import("playwright");
        const browser = await chromium.launch({
          headless: true,
          chromiumSandbox: this.options.sandbox ?? true,
          ...(this.options.executablePath !== undefined ? { executablePath: this.options.executablePath } : {}),
          proxy: { server: this.options.proxyServer, bypass: "<-loopback>" },
          args: [...CHROMIUM_LAUNCH_ARGS]
        });
        browser.on("disconnected", () => this.forgetBrowser(launched));
        this.currentBrowser = browser;
        return browser;
      })();
      this.browserPromise = launched;
      launched.catch(() => {
        if (this.browserPromise === launched) {
          this.browserPromise = undefined;
        }
      });
    }
    return this.browserPromise;
  }

  /**
   * Krasjet (eller resirkulert) nettleser: glem KUN denne, så neste kall starter en frisk (ikke en cachet feil) - en eldre nettleser
   * som lukkes etter en resirkulering skal aldri viske ut den nyere. Lytteren settes opp likt for ekte Chromium og for testsømmen
   * `launchBrowser`, slik at en test kan sende `disconnected` og nå identitetssjekken.
   */
  private forgetBrowser(launched: Promise<import("playwright").Browser>): void {
    if (this.browserPromise === launched) {
      this.browserPromise = undefined;
      this.currentBrowser = undefined;
    }
  }

  private async withIsolatedPage<T>(url: string, work: (page: import("playwright").Page) => Promise<T>): Promise<T> {
    const safeUrl = assertNavigableUrl(url);
    if (this.inFlight >= MAX_CONCURRENT_CONTEXTS) {
      throw new BrowserBusyError();
    }
    this.inFlight += 1;
    this.activeWork += 1;
    const slot: ContextSlot = { context: undefined, expired: false };
    try {
      // G4: ALT arbeid (kontekst, navigasjon, selve handlingen) har en frist. Utløper den, lukkes konteksten under og plassen frigis.
      return await withDeadline(
        (async () => {
          const browser = await this.browser();
          slot.browser = browser;
          const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", permissions: [] });
          slot.context = context;
          if (slot.expired) {
            // Fristen gikk ut mens konteksten ble laget: den er allerede «oppgitt», så lukk den her i stedet for å lekke den.
            await this.closeBounded(context, slot);
            throw new BrowserDeadlineError();
          }
          // Lag 2: samme syntaktiske sjekk for HVER forespørsel (redirects, subressurser). Lag 3 (proxyen) er autoritativ.
          await context.route("**/*", async (route) => {
            try {
              assertNavigableUrl(route.request().url());
            } catch {
              await route.abort("blockedbyclient");
              return;
            }
            await route.continue();
          });
          const page = await context.newPage();
          const response = await page.goto(safeUrl, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
          // En avvisning fra egress-proxyen (intern adresse, redirect til metadata, DNS mot privat IP) er en FEIL -
          // ikke en side som tilfeldigvis sier «forbidden».
          if (response?.headers()[EGRESS_DENIED_HEADER] === "1") {
            throw new EgressBlockedError("blocked_by_egress_proxy");
          }
          return await work(page);
        })(),
        this.options.workDeadlineMs ?? WORK_DEADLINE_MS
      );
    } finally {
      slot.expired = true;
      try {
        if (slot.context !== undefined) {
          await this.closeBounded(slot.context, slot);
        }
      } finally {
        // Plassen frigis ALLTID, også om lukkingen skulle kaste. Den holdes til lukkingen er ferdig (maks lukkefristen), så antallet
        // samtidige kontekster fortsatt er begrenset av `MAX_CONCURRENT_CONTEXTS`.
        this.inFlight -= 1;
        this.activeWork -= 1;
        this.recycleIfIdle();
      }
    }
  }

  /**
   * `context.close()` med frist: en hengende lukking skal ikke holde plassen (eller kallet) for alltid. `close()` kalles inne i en
   * async-funksjon, så et SYNKRONT kast blir et avvist løfte (og ikke hopper over det som kommer etter). Overskrides FRISTEN, kan
   * Chromium ha en sone-kontekst igjen: nettleseren merkes for resirkulering (se `recycleIfIdle`). En vanlig feil svelges som før.
   */
  private async closeBounded(context: import("playwright").BrowserContext, slot: ContextSlot): Promise<void> {
    try {
      await withDeadline(
        (async () => context.close())(),
        this.options.closeDeadlineMs ?? CLOSE_DEADLINE_MS
      );
    } catch (error) {
      if (error instanceof BrowserDeadlineError && slot.browser !== undefined) {
        this.recycleTargets.add(slot.browser);
      }
    }
    // En lukking som ble ferdig etter at kallet allerede var avsluttet (sen kontekst) skal også kunne utløse resirkulering.
    this.recycleIfIdle();
  }

  /**
   * Resirkulering: når ingen jobb er i gang (ingen kall, ingen helsesjekk) og en lukking har overskredet fristen, glemmes den
   * mistenkte nettleseren (neste kall starter en ny) og den gamle lukkes med frist. Et kall som er i gang drepes aldri: er det
   * fortsatt jobber, venter resirkuleringen til den siste er ferdig.
   */
  private recycleIfIdle(): void {
    if (this.activeWork > 0 || this.recycleTargets.size === 0) {
      return;
    }
    const targets = [...this.recycleTargets];
    this.recycleTargets.clear();
    for (const target of targets) {
      if (this.currentBrowser === target) {
        this.browserPromise = undefined;
        this.currentBrowser = undefined;
      }
      void withDeadline((async () => target.close())(), this.options.closeDeadlineMs ?? CLOSE_DEADLINE_MS).catch(() => undefined);
    }
  }

  async navigate(url: string): Promise<{ url: string; title: string }> {
    return this.withIsolatedPage(url, async (page) => ({ url: page.url(), title: await page.title() }));
  }

  async extractText(url: string): Promise<string> {
    return this.withIsolatedPage(url, async (page) => (await page.innerText("body")).slice(0, MAX_EXTRACTED_TEXT_CHARS));
  }

  async screenshot(url: string): Promise<string> {
    return this.withIsolatedPage(url, async (page) => (await page.screenshot({ type: "png" })).toString("base64"));
  }

  async healthCheck(): Promise<boolean> {
    const slot: ContextSlot = { context: undefined, expired: false };
    this.activeWork += 1;
    try {
      return await withDeadline(
        (async () => {
          const browser = await this.browser();
          slot.browser = browser;
          const context = await browser.newContext();
          slot.context = context;
          if (slot.expired) {
            await this.closeBounded(context, slot);
            return false;
          }
          const page = await context.newPage();
          await page.goto("about:blank", { timeout: 5_000 });
          return true;
        })(),
        Math.min(this.options.workDeadlineMs ?? WORK_DEADLINE_MS, HEALTH_DEADLINE_MS)
      );
    } catch {
      return false;
    } finally {
      slot.expired = true;
      try {
        if (slot.context !== undefined) {
          await this.closeBounded(slot.context, slot);
        }
      } finally {
        this.activeWork -= 1;
        this.recycleIfIdle();
      }
    }
  }

  async close(): Promise<void> {
    if (this.browserPromise) {
      const browser = await this.browserPromise.catch(() => undefined);
      await browser?.close().catch(() => undefined);
    }
    this.browserPromise = undefined;
    this.currentBrowser = undefined;
    this.recycleTargets.clear();
  }
}

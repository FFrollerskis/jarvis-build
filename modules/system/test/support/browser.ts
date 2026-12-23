import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe as vitestDescribe } from "vitest";
import { REPO_ROOT } from "../../src/paths.ts";
import { until } from "../../src/util.ts";

/**
 * Ekte nettleser (Chromium) for systemflyter som må bevise en side i en ekte nettleser: WebCrypto (Ed25519, ikke-eksporterbar nøkkel i IndexedDB), CSP, `<dialog>`, `history.replaceState`.
 * Hjelpekoden bor her (ikke i flytfilen): flytfilene har strenge regler (ingen `process.env`, ingen `skipIf`), og binærstien er miljø, ikke flyt.
 *
 * - `describe` hoppes over (feiler IKKE) når binæren mangler: CI-bildet har ingen nettleser, akkurat som `apps/browser-gateway/test/engine-egress.test.ts`. Flytfilen importerer DENNE `describe` i stedet for vitests egen, så
 *   hele suiten (med hooks) hoppes når binæren mangler, og kjører som vanlig når den finnes. Rapporten skal vise at testen KJØRTE (antall), ikke at den ble hoppet over.
 * - `playwright` er ikke en avhengighet i denne pakken (ingen lockfile-endring): den løses fra `apps/browser-gateway` med `createRequire`, kun herfra og kun i test.
 * - Nettleseren kan ikke nå noe annet enn `127.0.0.1` (ingen proxy, alle andre vertsnavn løses til ingenting, ingen bakgrunnsnett): ingen test kan lekke trafikk, og sikker kontekst (WebCrypto) er loopback.
 */
export const CHROMIUM_PATH: string = process.env["JARVIS_TEST_CHROMIUM_PATH"] ?? "/opt/pw-browsers/chromium";
export const HAS_CHROMIUM: boolean = existsSync(CHROMIUM_PATH);
export const describe: (name: string, factory: () => void) => void = HAS_CHROMIUM ? vitestDescribe : vitestDescribe.skip;

export interface RequestLike { url(): string; method(): string; postData(): string | null }
export interface ResponseLike { status(): number; headers(): Record<string, string> }
export interface ConsoleMessageLike { type(): string; text(): string; location(): { url: string } }
/** Den delen av Playwrights `Page` flytene bruker (egen type: DOM-typer og `playwright`-typene er ikke tilgjengelige her; kode som kjøres i siden er strenguttrykk). */
export interface PageLike {
  goto(url: string, options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<ResponseLike | null>;
  url(): string;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(selector: string, value: string, options?: { timeout?: number }): Promise<string[]>;
  textContent(selector: string, options?: { timeout?: number }): Promise<string | null>;
  inputValue(selector: string, options?: { timeout?: number }): Promise<string>;
  isDisabled(selector: string): Promise<boolean>;
  isVisible(selector: string): Promise<boolean>;
  getAttribute(selector: string, name: string): Promise<string | null>;
  evaluate(expression: string): Promise<unknown>;
  on(event: "console", handler: (message: ConsoleMessageLike) => void): void;
  // (ingen `waitForFunction`: den poller I siden (rAF), og siden har en streng CSP uten `unsafe-eval`; bruk `waitUntilTrue`)
  on(event: "pageerror", handler: (error: Error) => void): void;
  on(event: "request", handler: (request: RequestLike) => void): void;
  readonly keyboard: { press(key: string): Promise<void> };
  close(): Promise<void>;
}
export interface ContextLike {
  newPage(): Promise<PageLike>;
  addInitScript(script: string): Promise<void>;
  close(): Promise<void>;
}
export interface BrowserLike {
  newContext(options?: Record<string, unknown>): Promise<ContextLike>;
  version(): string;
  close(): Promise<void>;
}

/**
 * Venter til et uttrykk i siden gir `true` (poller FRA testprosessen med `page.evaluate`, med øvre grense). Playwrights `waitForFunction` poller derimot inne i siden (requestAnimationFrame) og kaller `eval` der;
 * eierflaten har CSP `script-src 'nonce-...'` uten `unsafe-eval`, så det feiler med `EvalError` og en `pageerror` i en ekte nettleser. En enkelt `page.evaluate` kjører synkront i ett CDP-kall og rammes ikke.
 * Uttrykket er en streng som kun leser siden (aldri hemmeligheter, aldri skriving).
 */
export async function waitUntilTrue(page: PageLike, label: string, expression: string, timeoutMs = 60_000): Promise<void> {
  await until(`page:${label}`, async () => ((await page.evaluate(expression)) === true ? true : undefined), timeoutMs, 100);
}

/** Alt en side har sendt og alt som gikk galt i den (konsollfeil, ufanget feil, CSP-brudd kommer som konsollfeil). */
export interface PageWatch {
  readonly problems: string[];
  readonly requests: Array<{ method: string; url: string; body: string | null }>;
}

export function watchPage(page: PageLike): PageWatch {
  const watch: PageWatch = { problems: [], requests: [] };
  page.on("console", (message) => {
    // Stien (aldri verdien i en adresse) forteller HVILKEN ressurs en «Failed to load resource» gjelder.
    let where = "";
    try {
      where = new URL(message.location().url).pathname;
    } catch {
      where = "";
    }
    if (message.type() === "error" || message.type() === "warning") watch.problems.push(`console.${message.type()}@${where}: ${message.text().slice(0, 300)}`);
  });
  page.on("pageerror", (error) => watch.problems.push(`pageerror: ${error.message.slice(0, 300)}`));
  page.on("request", (request) => watch.requests.push({ method: request.method(), url: request.url(), body: request.method() === "GET" ? null : request.postData() }));
  return watch;
}

export interface ChromiumHandle {
  readonly version: string;
  /** En ny, isolert kontekst (egen localStorage/IndexedDB). `deviceId` legges i `localStorage["jarvis.deviceid"]` FØR sidens skript kjører (billetten er bundet til enheten). */
  newPage(options?: { deviceId?: string }): Promise<{ page: PageLike; watch: PageWatch; close(): Promise<void> }>;
  close(): Promise<void>;
}

export async function launchChromium(): Promise<ChromiumHandle> {
  if (!HAS_CHROMIUM) throw new Error(`chromium_missing:${CHROMIUM_PATH}`);
  const requireFromGateway = createRequire(join(REPO_ROOT, "apps", "browser-gateway", "package.json"));
  const { chromium } = requireFromGateway("playwright") as { chromium: { launch(options: Record<string, unknown>): Promise<BrowserLike> } };
  const browser = await chromium.launch({
    headless: true,
    // Uten sandbox KUN fordi testene kjører som en sandkasse-bruker uten user namespaces (som `engine-egress.test.ts`); siden under test er eierens egen flate på loopback.
    chromiumSandbox: false,
    executablePath: CHROMIUM_PATH,
    args: ["--disable-dev-shm-usage", "--no-proxy-server", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"]
  });
  const contexts: ContextLike[] = [];
  return {
    version: browser.version(),
    async newPage(options = {}) {
      const context = await browser.newContext({ serviceWorkers: "block", locale: "nb-NO" });
      contexts.push(context);
      if (options.deviceId !== undefined) {
        // Sidens egen `loadOrCreateDeviceId` finner enheten allerede der. Kun tegnene en enhets-id kan ha (settes inn som literal i skriptet).
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.deviceId)) throw new Error("device_id_invalid");
        await context.addInitScript(`if (!localStorage.getItem("jarvis.deviceid")) localStorage.setItem("jarvis.deviceid", "${options.deviceId}");`);
      }
      const page = await context.newPage();
      return { page, watch: watchPage(page), close: () => context.close() };
    },
    async close() {
      for (const context of contexts) await context.close().catch(() => undefined);
      await browser.close();
    }
  };
}

import type { FakeWorld } from "../fake-world.ts";
import type { ExpectedCredential, Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Brave Search, KUN `GET /res/v1/web/search` slik `BraveSearchTransport` (modules/tool-gateway/src/live-transports.ts) sender og leser den: nøkkel i `x-subscription-token`, søk i `q`, svaret leses som `web.results`.
 * Fakens jobb er å bevise VÅR side av kontrakten (webinnhold inn som ubetrodde data), aldri hva Brave faktisk gjør (NOT VERIFIED mot dokumentasjonen).
 *
 * Modellert: `GET /res/v1/web/search?q=…` -> `{ web: { results: [{ title, url, description }] } }` med det flyten har satt i `results`; uten `x-subscription-token`: 401. Med `expectKey(key)` må nøkkelen også være den rette
 * (FakeWorld sammenligner den råe verdien før maskering), ellers 401.
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk): nyhetssøk (`/res/v1/news/search`), skriving og alt annet.
 */
export const BRAVE_HOST = "api.search.brave.com";

export interface FakeWebResult {
  readonly title: string;
  readonly url: string;
  readonly description: string;
}

export class BraveFake {
  #results: FakeWebResult[] = [];
  /** Søketekstene (`q`) i ankomstrekkefølge (også avviste): det som faktisk forlot systemet. */
  readonly queries: string[] = [];
  #key: string | undefined;

  setResults(...results: readonly FakeWebResult[]): this {
    this.#results = [...results];
    return this;
  }

  /** Krever at hvert søk bærer nøyaktig denne nøkkelen i `x-subscription-token` (holdes bare i minnet). */
  expectKey(key: string): this {
    this.#key = key;
    return this;
  }

  expectedCredential(): ExpectedCredential | undefined {
    return this.#key === undefined ? undefined : { header: "x-subscription-token", values: [this.#key] };
  }

  reset(): void {
    this.#results = [];
    this.queries.length = 0;
    this.#key = undefined;
  }

  search(request: WorldRequest): WorldResponse {
    const query = new URLSearchParams(request.query).get("q") ?? "";
    this.queries.push(query);
    if (request.headers["x-subscription-token"] === undefined) return { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "sys_fake_brave_missing_token" }) };
    return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ web: { results: this.#results } }) };
  }
}

export function registerBrave(world: FakeWorld): BraveFake {
  const fake = new BraveFake();
  const vendor: Vendor = {
    id: "brave",
    hosts: [BRAVE_HOST],
    pathPrefixes: [],
    handle: (request) => (request.method === "GET" && request.path === "/res/v1/web/search" ? fake.search(request) : undefined),
    expectedCredential: () => fake.expectedCredential()
  };
  world.addVendor(vendor);
  return fake;
}

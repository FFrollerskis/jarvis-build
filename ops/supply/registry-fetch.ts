// WP-EV7: den ENESTE nettverksklienten i ops/supply. Bare det faste, offentlige npm-registeret (aldri en verdi fra `.npmrc` eller en lockfil), ingen legitimasjon, ingen omdirigering,
// tidsavbrudd og størrelsestak. Alt som hentes er UBETRODD data: tolkes av `risk.ts`, aldri utført og aldri skrevet ut rått. Feilgrunner er faste strenger (aldri serverinnhold).

export const REGISTRY = "https://registry.npmjs.org";
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

export type Lookup = { status: "ok"; doc: unknown } | { status: "not_found" } | { status: "unavailable"; reason: string };
export type Advisories = { status: "ok"; data: unknown } | { status: "unavailable"; reason: string };

export interface RegistrySource {
  packument(name: string): Promise<Lookup>;
  /** Navn → versjoner; svaret er registerets masseoppslag av sårbarhetsråd. */
  advisories(query: Readonly<Record<string, readonly string[]>>): Promise<Advisories>;
}

export interface HttpOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

type Body = { ok: true; value: unknown } | { ok: false; reason: string };

/** Leser svaret bit for bit og avbryter så snart taket passeres (et stort eller uendelig svar fyller aldri minnet). */
async function readJson(response: Response, maxBytes: number): Promise<Body> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) return { ok: false, reason: "svaret er for stort" };
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader !== undefined) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "svaret er for stort" };
      }
      chunks.push(next.value);
    }
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, reason: "svaret er ikke gyldig JSON" };
  }
}

export function httpRegistrySource(options: HttpOptions = {}): RegistrySource {
  // eksplisitt kall (ikke bare en referanse), slik at HTTP-flatevakten (`no-http-surface.test.mjs`) ser denne fila som den ene nettklienten
  const call: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;

  const request = async (url: string, init: { method?: string; body?: string }): Promise<{ status: number; body: Body | null }> => {
    const signal = AbortSignal.timeout(timeoutMs);
    const headers: Record<string, string> = init.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" };
    const response = await call(url, { ...init, headers, redirect: "error", signal });
    return { status: response.status, body: response.status === 200 ? await readJson(response, maxBytes) : null };
  };
  const failure = (error: unknown): string => ((error as Error | undefined)?.name === "TimeoutError" ? "tidsavbrudd" : "nettverksfeil");

  return {
    async packument(name) {
      if (name.length > 214 || !PACKAGE_NAME.test(name)) return { status: "unavailable", reason: "pakkenavnet har ikke npm-form" };
      try {
        const { status, body } = await request(`${REGISTRY}/${name.replace("/", "%2f")}`, {});
        if (status === 404) return { status: "not_found" };
        if (body === null) return { status: "unavailable", reason: `HTTP ${status}` };
        return body.ok ? { status: "ok", doc: body.value } : { status: "unavailable", reason: body.reason };
      } catch (error) {
        return { status: "unavailable", reason: failure(error) };
      }
    },
    async advisories(query) {
      try {
        const { status, body } = await request(`${REGISTRY}/-/npm/v1/security/advisories/bulk`, { method: "POST", body: JSON.stringify(query) });
        if (body === null) return { status: "unavailable", reason: `HTTP ${status}` };
        return body.ok ? { status: "ok", data: body.value } : { status: "unavailable", reason: body.reason };
      } catch (error) {
        return { status: "unavailable", reason: failure(error) };
      }
    }
  };
}

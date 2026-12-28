import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { routesFor } from "./hosts.ts";
import type { EgressEvent, LoggedRequest, UnexpectedEgress, Vendor, WorldRequest, WorldResponse } from "./vendor.ts";
import { sleep, until } from "../util.ts";

const MAX_BODY = 4 * 1024 * 1024;
const MASKED_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "cookie", "api-key", "x-subscription-token"]);

/** Header-navnet når leverandøren forventer en bestemt legitimasjon og den råe headeren (før maskering) har en annen verdi. En manglende header håndteres av leverandørens egen tilstedeværelsessjekk. */
function rejectedCredentialHeader(vendor: Vendor, request: WorldRequest, raw: IncomingHttpHeaders): string | undefined {
  const expected = vendor.expectedCredential?.(request);
  if (expected === undefined) return undefined;
  const value = raw[expected.header];
  if (value === undefined) return undefined;
  return typeof value === "string" && expected.values.includes(value) ? undefined : expected.header;
}

/**
 * Loopback-HTTP-server som står i for ALLE ytre grenser (L4). Prosesser når den på to måter: preloaden skriver et kall til en kjent
 * leverandørvert om til `http://127.0.0.1:<port><samme sti>` med `x-sys-original-host`, eller konfigurasjonen peker rett hit
 * (f.eks. `JARVIS_GEMMA_LOCAL_URL=<url>/gemma-local`). Alt FakeWorld ikke kjenner, og alt preloaden blokkerer, havner i
 * `unexpectedEgress()` - og en flyt FEILER hvis den ikke er tom.
 */
export class FakeWorld {
  readonly #server: Server;
  readonly #vendors: Vendor[] = [];
  readonly #log: LoggedRequest[] = [];
  readonly #unhandled: UnexpectedEgress[] = [];
  readonly #egress = new Map<string, EgressEvent>();
  #seq = 0;
  #url = "";

  private constructor() {
    this.#server = createServer((req, res) => {
      void this.#dispatch(req, res);
    });
  }

  static async start(): Promise<FakeWorld> {
    const world = new FakeWorld();
    await new Promise<void>((resolve, reject) => {
      world.#server.once("error", reject);
      world.#server.listen(0, "127.0.0.1", () => {
        world.#server.off("error", reject);
        resolve();
      });
    });
    world.#url = `http://127.0.0.1:${(world.#server.address() as AddressInfo).port}`;
    return world;
  }

  get url(): string {
    return this.#url;
  }

  /** Leverandørregisteret: `register(world)` i en fil under `vendors/` kaller `addVendor` og returnerer styringsflaten testen bruker. */
  register<T>(registerFn: (world: FakeWorld) => T): T {
    return registerFn(this);
  }

  addVendor(vendor: Vendor): void {
    if (this.#vendors.some((v) => v.id === vendor.id)) throw new Error(`world_vendor_registered_twice:${vendor.id}`);
    this.#vendors.push(vendor);
  }

  vendors(): readonly Vendor[] {
    return this.#vendors;
  }

  /** host -> leverandør-id som sendes til preloaden. */
  routes(): Record<string, string> {
    return routesFor(this.#vendors);
  }

  requests(vendorId?: string): readonly LoggedRequest[] {
    return vendorId === undefined ? this.#log : this.#log.filter((r) => r.vendor === vendorId);
  }

  /** Blokkert utgående trafikk rapportert av preload-prosessene (IPC og loggfil; dedupliseres på prosess + sekvens). Selvtest-prober telles ikke. */
  reportEgress(event: EgressEvent): void {
    if (event.probe === true) return;
    if (event.type !== "egress_blocked") return;
    this.#egress.set(`${event.proc}#${event.seq}`, event);
  }

  unexpectedEgress(): readonly UnexpectedEgress[] {
    const blocked: UnexpectedEgress[] = [...this.#egress.values()].map((e) => ({
      kind: "blocked_egress",
      detail: `${e.proc} ${e.via ?? "?"} ${e.host ?? "?"}${e.port === undefined ? "" : `:${e.port}`}${e.method ? ` ${e.method}` : ""}${e.path ? ` ${e.path}` : ""}`
    }));
    return [...this.#unhandled, ...blocked];
  }

  /** Venter (med tak) til leverandøren har logget minst `count` forespørsler. */
  async waitForRequests(vendorId: string, count: number, timeoutMs = 15_000): Promise<readonly LoggedRequest[]> {
    return until(`world_requests:${vendorId}>=${count}`, () => (this.requests(vendorId).length >= count ? this.requests(vendorId) : undefined), timeoutMs, 50);
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #pick(originalHost: string | null, path: string): Vendor | undefined {
    if (originalHost !== null) {
      const host = originalHost.toLowerCase().replace(/:\d+$/, "");
      return this.#vendors.find((v) => v.hosts.includes(host));
    }
    return this.#vendors.find((v) => v.pathPrefixes.some((prefix) => path.startsWith(prefix)));
  }

  async #dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) throw new Error("world_body_too_large");
        chunks.push(chunk as Buffer);
      }
    } catch {
      res.writeHead(413).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://sys.invalid");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers[name.toLowerCase()] = MASKED_HEADERS.has(name.toLowerCase()) ? "<masked>" : Array.isArray(value) ? value.join(", ") : value;
    }
    const originalHostRaw = req.headers["x-sys-original-host"];
    const originalHost = typeof originalHostRaw === "string" && originalHostRaw !== "" ? originalHostRaw : null;
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let json: unknown;
    try {
      json = bodyText === "" ? undefined : JSON.parse(bodyText);
    } catch {
      json = undefined;
    }
    const seq = (this.#seq += 1);
    const request: WorldRequest = { seq, method: (req.method ?? "GET").toUpperCase(), path: url.pathname, query: url.search, headers, originalHost, bodyText, json };
    const vendor = this.#pick(originalHost, url.pathname);
    let response: WorldResponse | undefined;
    let failure: string | undefined;
    let logged = headers;
    if (vendor !== undefined) {
      try {
        // En feil verdi når leverandøren som en manglende header (401); leverandøren ser aldri en rå legitimasjon.
        const rejected = rejectedCredentialHeader(vendor, request, req.headers);
        let seen = request;
        if (rejected !== undefined) {
          seen = { ...request, headers: Object.fromEntries(Object.entries(headers).filter(([name]) => name !== rejected)) };
          logged = { ...headers, [rejected]: "<rejected>" };
        }
        response = await vendor.handle(seen);
      } catch (error) {
        failure = `vendor_error:${(error as Error).message}`;
      }
    }
    const handled = response !== undefined && failure === undefined;
    const entry: LoggedRequest = {
      seq, at: Date.now(), vendor: vendor?.id ?? null, method: request.method, path: request.path, query: request.query, originalHost,
      headers: logged, bodyText: bodyText.slice(0, 64 * 1024), handled, status: handled ? (response as WorldResponse).status : 404
    };
    this.#log.push(entry);
    if (!handled) {
      this.#unhandled.push({
        kind: "unhandled_world_request",
        detail: `${request.method} ${originalHost ?? "(direkte)"}${request.path} vendor=${vendor?.id ?? "ingen"}${failure ? ` ${failure}` : ""}`
      });
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "sys_fakeworld_unhandled" }));
      return;
    }
    await this.#respond(res, response as WorldResponse);
  }

  async #respond(res: ServerResponse, response: WorldResponse): Promise<void> {
    if (response.delayMs !== undefined && response.delayMs > 0) await sleep(Math.min(response.delayMs, 60_000));
    if (response.destroy === true) {
      res.destroy();
      return;
    }
    if (response.sse !== undefined) {
      res.writeHead(response.status, { "content-type": "text/event-stream", "cache-control": "no-cache", ...(response.headers ?? {}) });
      for (const chunk of response.sse.chunks) {
        res.write(chunk);
        if (response.sse.chunkDelayMs !== undefined && response.sse.chunkDelayMs > 0) await sleep(Math.min(response.sse.chunkDelayMs, 5_000));
      }
      if (response.sse.abortAfter === true) {
        // Biter og headere må være ute før forbindelsen kuttes, ellers ser klienten et avbrudd UTEN data i stedet for en strøm som dør midt i.
        await new Promise<void>((resolve) => res.write("", () => resolve()));
        await sleep(40);
        res.destroy();
      } else res.end();
      return;
    }
    res.writeHead(response.status, { "content-type": "application/json", ...(response.headers ?? {}) });
    res.end(response.body ?? "");
  }
}

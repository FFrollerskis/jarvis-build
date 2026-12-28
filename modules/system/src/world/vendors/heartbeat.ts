import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldResponse } from "../vendor.ts";

/**
 * Eierens EKSTERNE «dead man's switch»-monitor (healthchecks.io-konvensjonen, leverandøruavhengig): `GET <base>/hb/<…>` er suksess-ping, `…/start` og `…/fail` jobbstart og feil (backup-skriptet). Formen er tatt fra
 * senderne (`apps/api/src/heartbeat-sender.ts`, `ops/backup/lib/heartbeat.mjs`): fakens jobb er å vise HVA som forlot systemet og når, aldri hva en ekte monitor gjør (NOT VERIFIED).
 *
 * Basis-URL-en er FakeWorld direkte (`<world>/hb/...`), så leverandøren kjennes på stiprefikset `/hb/` (ingen ekstern vert).
 *
 * Modellert: GET -> 200 `OK` (eller `failNext(status)` for neste ping). IKKE modellert (uhåndtert = 404 og uventet utgående trafikk): andre metoder enn GET.
 */
export const HEARTBEAT_PATH_PREFIX = "/hb";

export interface FakeHeartbeatPing {
  readonly seq: number;
  /** Hele stien, inkl. nøkkelen i den (testens egen verdi). */
  readonly path: string;
  readonly query: string;
  readonly userAgent: string;
  readonly bodyLength: number;
  /** Header-navnene (ikke verdiene) i forespørselen, sortert: en heartbeat bærer aldri hemmeligheter eller innhold. */
  readonly headerNames: readonly string[];
}

export class HeartbeatFake {
  readonly pings: FakeHeartbeatPing[] = [];
  #failNext: number | undefined;

  /** Neste ping (uansett sti) svarer med denne statusen. */
  failNext(status: number): void {
    if (status < 400 || status > 599) throw new Error("heartbeat_fail_status_out_of_range");
    this.#failNext = status;
  }

  /** Pingene til nøyaktig denne stien. */
  to(path: string): FakeHeartbeatPing[] {
    return this.pings.filter((p) => p.path === path);
  }

  reset(): void {
    this.pings.length = 0;
    this.#failNext = undefined;
  }

  take(): WorldResponse {
    const status = this.#failNext ?? 200;
    this.#failNext = undefined;
    return { status, headers: { "content-type": "text/plain" }, body: status === 200 ? "OK" : "sys_fake_heartbeat_failure" };
  }
}

export function registerHeartbeat(world: FakeWorld): HeartbeatFake {
  const fake = new HeartbeatFake();
  const vendor: Vendor = {
    id: "heartbeat",
    hosts: [],
    pathPrefixes: [`${HEARTBEAT_PATH_PREFIX}/`],
    handle: (request) => {
      if (request.method !== "GET") return undefined;
      fake.pings.push({
        seq: request.seq,
        path: request.path,
        query: request.query,
        userAgent: request.headers["user-agent"] ?? "",
        bodyLength: request.bodyText.length,
        headerNames: Object.keys(request.headers).sort()
      });
      return fake.take();
    }
  };
  world.addVendor(vendor);
  return fake;
}

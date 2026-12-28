import type { FakeWorld } from "../fake-world.ts";
import type { ExpectedCredential, Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Home Assistant REST API, KUN formen `HomeAssistantCriticalTransport` (modules/tool-gateway/src/personal/home-critical-transport.ts) bruker: `GET /api/states/<entity_id>` og `POST /api/services/<domain>/<service>`.
 * Formen er tatt fra transporten (hva den sender og leser), ikke fra dokumentasjonen: fakens jobb er å bevise VÅR side av kontrakten, aldri hva Home Assistant faktisk gjør (NOT VERIFIED).
 *
 * Basis-URL-en er FakeWorld direkte (`JARVIS_HA_BASE_URL=<world>/ha`), så leverandøren kjennes på stiprefikset `/ha/` (ingen ekstern vert: Home Assistant er eierens egen enhetsbuss).
 *
 * Modellert:
 * - Hvert kall må ha `authorization`; uten: 401 og ingenting endres. Med `expectToken(token)` må verdien være nøyaktig `Bearer <token>` (FakeWorld sammenligner den råe verdien før maskering), ellers 401. Uten forventning kreves bare at den finnes.
 * - `GET /ha/api/states/<entity_id>`: `{entity_id, state, attributes, last_changed}`; ukjent entitet: 404 (slik ekte HA svarer, ikke uhåndtert).
 * - `POST /ha/api/services/<domain>/<service>` med `{entity_id, ...}` for en kjent entitet: lock (`lock`/`unlock`), alarm_control_panel (`alarm_arm_{away,home,night,vacation}`/`alarm_disarm`) og cover (`open_cover`/`close_cover`); 200 `[]`.
 * - Neste tjenestekall kan styres: `ignoreNextService()` (kvitteres, men ingenting skjer: utstyr som henger), `jamNextService(tilstand)` (ender i en ANNEN sluttilstand), `failNextService(status, {apply})` (feilsvar; `apply: true` utfører
 *   først, altså «utført, men svaret gikk tapt»), `transitionNextService(n)` (de `n` neste lesingene viser overgangstilstanden `locking`/`arming`/`closing` før sluttilstanden).
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): listen `/api/states`, andre domener og tjenester, tjenestekall mot en ukjent entitet, websocket og historikk.
 */
export const HA_PATH_PREFIX = "/ha";

export interface FakeHaServiceCall {
  /** `<domene>.<tjeneste>`, f.eks. `lock.lock`. */
  readonly service: string;
  /** Kroppen slik den ble sendt (inkl. eventuell alarmkode: kun for testen, aldri logget). */
  readonly data: Readonly<Record<string, unknown>>;
}

interface Entity {
  state: string;
  attributes: Record<string, unknown>;
  lastChanged: string;
  /** Overgang i flukt: `reads` flere lesinger viser `state` (overgangstilstanden) før `to` gjelder. */
  pending?: { reads: number; to: string };
}

type NextService =
  | { readonly kind: "ignore" }
  | { readonly kind: "jam"; readonly state: string }
  | { readonly kind: "fail"; readonly status: number; readonly apply: boolean }
  | { readonly kind: "transition"; readonly reads: number };

/** domene -> tjeneste -> sluttilstand og overgangstilstand (tilstandsordene HA-transporten kjenner). */
const SERVICES: Readonly<Record<string, Readonly<Record<string, { readonly to: string; readonly via: string }>>>> = {
  lock: { lock: { to: "locked", via: "locking" }, unlock: { to: "unlocked", via: "unlocking" } },
  alarm_control_panel: {
    alarm_arm_away: { to: "armed_away", via: "arming" }, alarm_arm_home: { to: "armed_home", via: "arming" },
    alarm_arm_night: { to: "armed_night", via: "arming" }, alarm_arm_vacation: { to: "armed_vacation", via: "arming" },
    alarm_disarm: { to: "disarmed", via: "disarming" }
  },
  cover: { open_cover: { to: "open", via: "opening" }, close_cover: { to: "closed", via: "closing" } }
};

export class HomeAssistantFake {
  /** Alle mottatte (autoriserte) tjenestekall, i rekkefølge - også de som ble ignorert eller feilet. */
  readonly calls: FakeHaServiceCall[] = [];
  /** Entitets-id-en i alle autoriserte lesinger, i rekkefølge. */
  readonly reads: string[] = [];
  readonly #entities = new Map<string, Entity>();
  #next: NextService | undefined;
  #token: string | undefined;

  /** Krever at hvert kall bærer nøyaktig `Bearer <token>` (holdes bare i minnet). */
  expectToken(token: string): this {
    this.#token = token;
    return this;
  }

  expectedCredential(): ExpectedCredential | undefined {
    return this.#token === undefined ? undefined : { header: "authorization", values: [`Bearer ${this.#token}`] };
  }

  /** Sett (eller lag) en entitet. `lastChanged` er når tilstandsVERDIEN sist endret seg (standard: nå). */
  set(entityId: string, state: string, options: { readonly lastChanged?: Date; readonly attributes?: Record<string, unknown> } = {}): this {
    this.#entities.set(entityId, { state, attributes: { ...(options.attributes ?? {}) }, lastChanged: (options.lastChanged ?? new Date()).toISOString() });
    return this;
  }

  stateOf(entityId: string): string | undefined {
    return this.#entities.get(entityId)?.state;
  }

  ignoreNextService(): this {
    this.#next = { kind: "ignore" };
    return this;
  }

  jamNextService(state: string): this {
    this.#next = { kind: "jam", state };
    return this;
  }

  failNextService(status: number, options: { readonly apply?: boolean } = {}): this {
    if (!Number.isInteger(status) || status < 400 || status > 599) throw new Error(`ha_fail_status_out_of_range:${status}`);
    this.#next = { kind: "fail", status, apply: options.apply === true };
    return this;
  }

  transitionNextService(reads: number): this {
    if (!Number.isInteger(reads) || reads < 1 || reads > 20) throw new Error(`ha_transition_reads_out_of_range:${reads}`);
    this.#next = { kind: "transition", reads };
    return this;
  }

  reset(): void {
    this.calls.length = 0;
    this.reads.length = 0;
    this.#entities.clear();
    this.#next = undefined;
    this.#token = undefined;
  }

  /** Lesing slik klienten ser den; en overgang i flukt teller ned per lesing. */
  read(entityId: string): { state: string; attributes: Record<string, unknown>; lastChanged: string } | undefined {
    const entity = this.#entities.get(entityId);
    if (entity === undefined) return undefined;
    if (entity.pending !== undefined) {
      if (entity.pending.reads > 0) entity.pending.reads -= 1;
      else {
        entity.state = entity.pending.to;
        entity.lastChanged = new Date().toISOString();
        delete entity.pending;
      }
    }
    return { state: entity.state, attributes: entity.attributes, lastChanged: entity.lastChanged };
  }

  /** `undefined` = ikke modellert (kjent domene/tjeneste og kjent entitet av samme domene kreves). Ellers statuskoden det skal svares med. */
  apply(domain: string, service: string, entityId: string): number | undefined {
    const transition = SERVICES[domain]?.[service];
    const entity = this.#entities.get(entityId);
    if (transition === undefined || entity === undefined || !entityId.startsWith(`${domain}.`)) return undefined;
    const next = this.#next;
    this.#next = undefined;
    delete entity.pending;
    const move = (state: string): void => {
      if (entity.state !== state) entity.lastChanged = new Date().toISOString();
      entity.state = state;
    };
    switch (next?.kind) {
      case "ignore":
        return 200;
      case "jam":
        move(next.state);
        return 200;
      case "fail":
        if (next.apply) move(transition.to);
        return next.status;
      case "transition":
        move(transition.via);
        entity.pending = { reads: next.reads, to: transition.to };
        return 200;
      default:
        move(transition.to);
        return 200;
    }
  }
}

const reply = (status: number, body: unknown): WorldResponse => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function registerHomeAssistant(world: FakeWorld): HomeAssistantFake {
  const fake = new HomeAssistantFake();
  const handle = (request: WorldRequest): WorldResponse | undefined => {
    const read = /^\/ha\/api\/states\/([a-z_]+\.[a-z0-9_]+)$/.exec(request.path);
    const call = /^\/ha\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(request.path);
    if (!(read && request.method === "GET") && !(call && request.method === "POST")) return undefined;
    if (request.headers["authorization"] === undefined) return reply(401, { message: "Unauthorized" });
    if (read) {
      const entityId = read[1] as string;
      fake.reads.push(entityId);
      const found = fake.read(entityId);
      if (found === undefined) return reply(404, { message: "Entity not found." });
      return reply(200, { entity_id: entityId, state: found.state, attributes: found.attributes, last_changed: found.lastChanged, last_updated: found.lastChanged });
    }
    const [, domain, service] = call as unknown as [string, string, string];
    const data = typeof request.json === "object" && request.json !== null ? (request.json as Record<string, unknown>) : undefined;
    const entityId = data?.["entity_id"];
    if (data === undefined || typeof entityId !== "string") return undefined;
    const status = fake.apply(domain, service, entityId);
    if (status === undefined) return undefined;
    fake.calls.push({ service: `${domain}.${service}`, data });
    return status === 200 ? reply(200, []) : reply(status, { message: "sys_fake_home_assistant_error" });
  };
  const vendor: Vendor = { id: "homeassistant", hosts: [], pathPrefixes: [`${HA_PATH_PREFIX}/`], handle, expectedCredential: () => fake.expectedCredential() };
  world.addVendor(vendor);
  return fake;
}

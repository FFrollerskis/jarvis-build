import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Twilio REST (`https://api.twilio.com/2010-04-01/Accounts/{sid}/...`), KUN `POST .../Messages.json` slik `TwilioSmsAdapter` i modules/comms/src/adapters.ts bruker den (skjema-kodet `To`, `From`, `Body`, Basic-autentisering;
 * leser `sid` eller ved feil `code`). Formen er tatt fra adapteren, ikke fra dokumentasjonen: fakens jobb er å bevise VÅR side av kontrakten, aldri hva Twilio faktisk gjør (NOT VERIFIED).
 *
 * Modellert:
 * - Hvert kall må ha `authorization` (verdien er maskert av FakeWorld: fakes kan bare kreve at den ER til stede).
 * - `To`, `From` og `Body` kreves; svaret er `201 {sid: "SM<32 heks>", status: "queued"}`.
 * - `rejectNext(code)`: neste `POST` svarer `400 {code, message, status: 400}` (f.eks. 21610 = mottakeren har meldt STOPP); ingen melding opprettes.
 * - `GET /2010-04-01/Accounts/{sid}.json` gir kontoen (connector-helsesveipets probe, SYSXX, `get_account_info`); teller ikke i `requests`.
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): `Calls.json`, lesing av meldinger, numre og alle andre endepunkter.
 */
export const TWILIO_API_HOST = "api.twilio.com";

export interface FakeTwilioMessage {
  readonly sid: string;
  readonly accountSid: string;
  readonly to: string;
  readonly from: string;
  readonly body: string;
}

export class TwilioFake {
  /** Aksepterte meldinger, i rekkefølge. */
  readonly messages: FakeTwilioMessage[] = [];
  /** Alle mottatte `POST .../Messages.json` (også avviste). */
  requests = 0;
  #reject: number | undefined;
  #next = 0;

  /** Neste `POST` avvises med Twilios feilform (HTTP 400 med `code`). */
  rejectNext(code: number): void {
    this.#reject = code;
  }

  takeRejection(): number | undefined {
    const code = this.#reject;
    this.#reject = undefined;
    return code;
  }

  accept(accountSid: string, to: string, from: string, body: string): FakeTwilioMessage {
    this.#next += 1;
    const message = { sid: `SM${this.#next.toString(16).padStart(32, "0")}`, accountSid, to, from, body };
    this.messages.push(message);
    return message;
  }

  reset(): void {
    this.messages.length = 0;
    this.requests = 0;
    this.#reject = undefined;
  }
}

const json = (status: number, body: Record<string, unknown>): WorldResponse => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function registerTwilio(world: FakeWorld): TwilioFake {
  const fake = new TwilioFake();
  const handle = (request: WorldRequest): WorldResponse | undefined => {
    const account = /^\/2010-04-01\/Accounts\/([A-Za-z0-9]{10,64})\.json$/.exec(request.path);
    if (account !== null) {
      if (request.method !== "GET") return undefined;
      if (request.headers["authorization"] === undefined) return json(401, { code: 20003, message: "sys_fake_twilio_unauthenticated", status: 401 });
      return json(200, { sid: account[1] as string, friendly_name: "sys-fake", status: "active", type: "Full" });
    }
    const match = /^\/2010-04-01\/Accounts\/([A-Za-z0-9]{10,64})\/Messages\.json$/.exec(request.path);
    if (!match || request.method !== "POST") return undefined;
    fake.requests += 1;
    if (request.headers["authorization"] === undefined) return json(401, { code: 20003, message: "sys_fake_twilio_unauthenticated", status: 401 });
    const code = fake.takeRejection();
    if (code !== undefined) return json(400, { code, message: "sys_fake_twilio_rejected", status: 400 });
    const form = new URLSearchParams(request.bodyText);
    const to = form.get("To");
    const from = form.get("From");
    const body = form.get("Body");
    if (!to || !from || !body) return json(400, { code: 21602, message: "sys_fake_twilio_missing_parameter", status: 400 });
    const message = fake.accept(match[1] as string, to, from, body);
    return json(201, { sid: message.sid, status: "queued" });
  };
  const vendor: Vendor = { id: "twilio", hosts: [TWILIO_API_HOST], pathPrefixes: [], handle };
  world.addVendor(vendor);
  return fake;
}

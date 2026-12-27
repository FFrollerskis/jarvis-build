import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Slack Web API (`https://slack.com/api/<metode>`), KUN metodene `SlackAdapter` i modules/comms/src/adapters.ts bruker på sendeveien og slettingen: `chat.postMessage`, `chat.delete`, `conversations.history` og
 * `conversations.replies`. Formen er tatt fra adapteren (hva den sender og leser), ikke fra dokumentasjonen: fakens jobb er å bevise VÅR side av kontrakten, aldri hva Slack faktisk gjør (NOT VERIFIED).
 *
 * Modellert:
 * - Hvert kall må ha `authorization` (verdien er maskert av FakeWorld: fakes kan bare kreve at den ER til stede).
 * - `chat.postMessage` (`{channel, text, thread_ts?}`) gir `{ok: true, channel, ts, message: {thread_ts?}}` og lagrer meldingen.
 * - `holdNextPost(ms)`: neste `chat.postMessage` TAS IMOT og lagres, men svaret holdes tilbake i `ms` (én gang): klienten er «midt i kallet» så lenge.
 * - `chat.delete` (`{channel, ts}`) fjerner meldingen; finnes den ikke: `{ok: false, error: "message_not_found"}`.
 * - `conversations.history` (`{channel, latest, inclusive, limit}`) gir meldingen med `ts === latest` (eller tom liste).
 * - `conversations.replies` (spørrestreng `channel`, `ts`) gir `{ok: true, messages}` for meldingen, ellers `thread_not_found`.
 * - `auth.test` (POST) gir bot-identiteten: connector-helsesveipets probe (SYSXX, `get_bot_info`).
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): `chat.update`, `reactions.add`, brukere, kanaler og alle andre metoder.
 */
export const SLACK_API_HOST = "slack.com";

export interface FakeSlackMessage {
  readonly ts: string;
  readonly channel: string;
  readonly text: string;
  readonly threadTs: string | null;
}

const MAX_HOLD_MS = 60_000;

export class SlackFake {
  /** Alle mottatte `chat.postMessage`, i rekkefølge (også de som senere er slettet). */
  readonly posted: FakeSlackMessage[] = [];
  /** Alle mottatte metodekall, i rekkefølge. */
  readonly methods: string[] = [];
  readonly #live = new Map<string, FakeSlackMessage>();
  #next = 0;
  #holdMs: number | undefined;

  /** Neste `chat.postMessage` UTFØRES hos leverandøren, men svaret holdes tilbake i `ms` (én gang). */
  holdNextPost(ms: number): this {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_HOLD_MS) throw new Error(`slack_hold_out_of_range:${ms}`);
    this.#holdMs = ms;
    return this;
  }

  takeHold(): number | undefined {
    const ms = this.#holdMs;
    this.#holdMs = undefined;
    return ms;
  }

  /** Meldingene som finnes hos «leverandøren» nå. */
  messages(): readonly FakeSlackMessage[] {
    return [...this.#live.values()];
  }

  post(channel: string, text: string, threadTs: string | null): FakeSlackMessage {
    this.#next += 1;
    const ts = `${1_700_000_000 + this.#next}.${String(this.#next).padStart(6, "0")}`;
    const message = { ts, channel, text, threadTs };
    this.posted.push(message);
    this.#live.set(`${channel}|${ts}`, message);
    return message;
  }

  find(channel: string, ts: string): FakeSlackMessage | undefined {
    return this.#live.get(`${channel}|${ts}`);
  }

  remove(channel: string, ts: string): boolean {
    return this.#live.delete(`${channel}|${ts}`);
  }

  reset(): void {
    this.posted.length = 0;
    this.methods.length = 0;
    this.#live.clear();
    this.#holdMs = undefined;
  }
}

const reply = (body: Record<string, unknown>): WorldResponse => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

export function registerSlack(world: FakeWorld): SlackFake {
  const fake = new SlackFake();
  const handle = (request: WorldRequest): WorldResponse | undefined => {
    const match = /^\/api\/(chat\.postMessage|chat\.delete|conversations\.history|conversations\.replies|auth\.test)$/.exec(request.path);
    if (!match) return undefined;
    const method = match[1] as string;
    fake.methods.push(method);
    if (request.headers["authorization"] === undefined) return reply({ ok: false, error: "not_authed" });
    if (method === "auth.test") {
      if (request.method !== "POST") return undefined;
      return reply({ ok: true, team: "sys-fake", team_id: "T0SYSFAKE01", user: "sys-bot", user_id: "U0SYSFAKE01", bot_id: "B0SYSFAKE01" });
    }
    if (method === "conversations.replies") {
      if (request.method !== "GET") return undefined;
      const query = new URLSearchParams(request.query);
      const found = fake.find(query.get("channel") ?? "", query.get("ts") ?? "");
      return found === undefined ? reply({ ok: false, error: "thread_not_found" }) : reply({ ok: true, messages: [{ ts: found.ts, text: found.text }] });
    }
    if (request.method !== "POST") return undefined;
    const body = (request.json ?? {}) as Record<string, unknown>;
    const channel = str(body["channel"]);
    if (channel === undefined) return reply({ ok: false, error: "channel_not_found" });
    if (method === "chat.postMessage") {
      const text = str(body["text"]);
      if (text === undefined) return reply({ ok: false, error: "no_text" });
      const message = fake.post(channel, text, str(body["thread_ts"]) ?? null);
      const response = reply({ ok: true, channel, ts: message.ts, message: message.threadTs === null ? {} : { thread_ts: message.threadTs } });
      const hold = fake.takeHold();
      return hold === undefined ? response : { ...response, delayMs: hold };
    }
    if (method === "chat.delete") {
      const ts = str(body["ts"]) ?? "";
      return fake.remove(channel, ts) ? reply({ ok: true, channel, ts }) : reply({ ok: false, error: "message_not_found" });
    }
    const latest = str(body["latest"]) ?? "";
    const found = fake.find(channel, latest);
    return reply({ ok: true, messages: found === undefined ? [] : [{ ts: found.ts, text: found.text }] });
  };
  const vendor: Vendor = { id: "slack", hosts: [SLACK_API_HOST], pathPrefixes: [], handle };
  world.addVendor(vendor);
  return fake;
}

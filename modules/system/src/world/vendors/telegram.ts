import type { FakeWorld } from "../fake-world.ts";
import type { Vendor } from "../vendor.ts";

/**
 * Telegram Bot API (`https://api.telegram.org/bot<token>/<metode>`): `getMe`, `getUpdates` (offset-bevisst), `sendMessage`.
 * Formen er tatt fra TelegramTransport og Telegram-polleren i modules/tool-gateway/src/live-transports.ts. Ingen annen metode er kjent:
 * en ukjent metode gir 404 og teller som uventet utgående trafikk.
 */
/** Chat-typene Bot-API-et oppgir; polleren godtar kun `private`. */
export type FakeTelegramChatType = "private" | "group" | "supergroup" | "channel";

export interface FakeTelegramUpdate {
  readonly update_id: number;
  readonly message: {
    readonly message_id: number;
    readonly date: number;
    readonly chat: { readonly id: number; readonly type: FakeTelegramChatType };
    readonly from: { readonly id: number; readonly is_bot: false; readonly first_name: string };
    readonly text: string;
  };
}

export interface FakeTelegramSent {
  readonly seq: number;
  readonly chatId: string;
  readonly text: string;
}

export class TelegramFake {
  readonly sent: FakeTelegramSent[] = [];
  readonly methods: string[] = [];
  #updates: FakeTelegramUpdate[] = [];
  #nextUpdateId = 1000;
  #nextMessageId = 1;
  #failNext: { readonly status: number; readonly method?: string } | undefined;

  /** Legger en innkommende melding i køen `getUpdates` leverer. */
  enqueueUpdate(input: { readonly chatId: number; readonly fromId: number; readonly text: string; readonly chatType?: FakeTelegramChatType }): FakeTelegramUpdate {
    const update: FakeTelegramUpdate = {
      update_id: (this.#nextUpdateId += 1),
      message: {
        message_id: (this.#nextMessageId += 1),
        date: Math.floor(Date.now() / 1000),
        chat: { id: input.chatId, type: input.chatType ?? "private" },
        from: { id: input.fromId, is_bot: false, first_name: "SysFake" },
        text: input.text
      }
    };
    this.#updates.push(update);
    return update;
  }

  /** Neste kall svarer med denne HTTP-statusen (f.eks. 429/500). Med `method` gjelder det neste kall av den metoden (polleren kaller `getUpdates` hele tiden). */
  failNext(status: number, method?: "getMe" | "getUpdates" | "sendMessage"): void {
    this.#failNext = { status, ...(method === undefined ? {} : { method }) };
  }

  takeFailure(method: string): number | undefined {
    const failure = this.#failNext;
    if (failure === undefined || (failure.method !== undefined && failure.method !== method)) return undefined;
    this.#failNext = undefined;
    return failure.status;
  }

  deliver(offset: number | undefined): FakeTelegramUpdate[] {
    if (offset !== undefined) this.#updates = this.#updates.filter((u) => u.update_id >= offset);
    return [...this.#updates];
  }

  nextMessageId(): number {
    return (this.#nextMessageId += 1);
  }

  reset(): void {
    this.sent.length = 0;
    this.methods.length = 0;
    this.#updates = [];
    this.#failNext = undefined;
  }
}

const ok = (result: unknown) => ({ status: 200, body: JSON.stringify({ ok: true, result }) });

export function registerTelegram(world: FakeWorld): TelegramFake {
  const fake = new TelegramFake();
  const vendor: Vendor = {
    id: "telegram",
    hosts: ["api.telegram.org"],
    pathPrefixes: [],
    handle(request) {
      const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(request.path);
      if (!match) return undefined;
      const method = match[1] as string;
      if (method !== "getMe" && method !== "getUpdates" && method !== "sendMessage") return undefined;
      fake.methods.push(method);
      const failure = fake.takeFailure(method);
      if (failure !== undefined) return { status: failure, body: JSON.stringify({ ok: false, error_code: failure, description: "sys_fake_telegram_failure" }) };
      if (method === "getMe") return ok({ id: 4242, is_bot: true, first_name: "SysFake", username: "sys_fake_bot" });
      if (method === "getUpdates") {
        const offsetRaw = new URLSearchParams(request.query).get("offset");
        const offset = offsetRaw === null ? undefined : Number(offsetRaw);
        return ok(fake.deliver(offset !== undefined && Number.isFinite(offset) ? offset : undefined));
      }
      const body = request.json as { chat_id?: unknown; text?: unknown } | undefined;
      if (body === undefined || (typeof body.chat_id !== "string" && typeof body.chat_id !== "number") || typeof body.text !== "string") {
        return { status: 400, body: JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: sys_fake_telegram_bad_send" }) };
      }
      fake.sent.push({ seq: request.seq, chatId: String(body.chat_id), text: body.text });
      return ok({ message_id: fake.nextMessageId(), chat: { id: Number(body.chat_id) }, date: Math.floor(Date.now() / 1000), text: body.text });
    }
  };
  world.addVendor(vendor);
  return fake;
}

/**
 * KUN TEST (WP-WIRE1b flyttesten): lastes med `node --import <denne filen> ... main.ts`. To utvendige bytter, ingen produksjonsbryter:
 *  1. `fetch` mot Telegram går til en utboksfil (`W1B_OUTBOX`); `getUpdates` svarer tomt etter et kort opphold.
 *  2. `DailyScheduler` sitt tikk for jobbnavnene i `W1B_FAST_JOBS` settes fra ett minutt til ett sekund, så testen slipper å vente. Selve jobben, claim-en i `scheduler_state` og koblingen i `main.ts` er de EKTE.
 */
import { appendFileSync } from "node:fs";
import { DailyScheduler } from "@jarvis/tool-gateway";

const FAST_INTERVAL_MS = 1_000;
const fast = new Set((process.env["W1B_FAST_JOBS"] ?? "").split(",").filter((name) => name !== ""));
const realStart = DailyScheduler.prototype.start;
DailyScheduler.prototype.start = function start(this: DailyScheduler, deliver, intervalMs, heartbeatMs) {
  const jobName = (this as unknown as { jobName: string }).jobName;
  return realStart.call(this, deliver, fast.has(jobName) ? FAST_INTERVAL_MS : intervalMs, heartbeatMs);
};

const realFetch = globalThis.fetch;
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://api.telegram.org/")) return realFetch(input, init);
  if (url.includes("/getUpdates")) {
    await new Promise((done) => setTimeout(done, 1_000));
    return json({ ok: true, result: [] });
  }
  if (url.includes("/sendMessage")) appendFileSync(process.env["W1B_OUTBOX"] ?? "", `${JSON.stringify(JSON.parse(String(init?.body ?? "{}")))}\n`);
  return json({ ok: true, result: { message_id: 1 } });
}) as typeof fetch;

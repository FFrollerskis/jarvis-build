import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * Slack- og Twilio-fakene (WP-SYS5): kun metodene comms-adapterne i modules/comms/src/adapters.ts sender og leser. Alt annet er uhåndtert (404 + uventet utgående
 * trafikk), så en flyt aldri kan bli grønn mot en metode ingen har modellert.
 */
let world: FakeWorld;
let vendors: WorldVendors;
let egressBefore = 0;

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  egressBefore = world.unexpectedEgress().length;
  vendors.slack.reset();
  vendors.twilio.reset();
});

const call = (host: string, method: string, path: string, init: { body?: string; type?: string; auth?: boolean } = {}) =>
  fetch(`${world.url}${path}`, {
    method,
    headers: {
      "x-sys-original-host": host,
      "content-type": init.type ?? "application/json",
      ...(init.auth === false ? {} : { authorization: "Bearer composed-at-runtime" })
    },
    ...(init.body === undefined ? {} : { body: init.body })
  });
const slack = async (method: string, body: Record<string, unknown>, auth = true): Promise<Record<string, unknown>> =>
  (await (await call("slack.com", "POST", `/api/${method}`, { body: JSON.stringify(body), auth })).json()) as Record<string, unknown>;

const ACCOUNT = "SysFakeSid00000000";
const sms = (path: string, form: Record<string, string>, auth = true) =>
  call("api.twilio.com", "POST", path, { body: new URLSearchParams(form).toString(), type: "application/x-www-form-urlencoded", auth });

describe("Slack-fake: meldinger", () => {
  it("lagrer, leser (history/replies) og sletter en melding; sletting av en ukjent er message_not_found", async () => {
    const sent = await slack("chat.postMessage", { channel: "C0SYS000001", text: "hei" });
    const ts = sent["ts"] as string;
    expect(sent).toMatchObject({ ok: true, channel: "C0SYS000001" });
    expect(await slack("conversations.history", { channel: "C0SYS000001", latest: ts, inclusive: true, limit: 1 })).toMatchObject({ ok: true, messages: [{ ts }] });
    const replies = await call("slack.com", "GET", `/api/conversations.replies?channel=C0SYS000001&ts=${ts}`);
    expect(await replies.json()).toMatchObject({ ok: true, messages: [{ ts }] });
    expect(await slack("chat.delete", { channel: "C0SYS000001", ts })).toMatchObject({ ok: true });
    expect(await slack("chat.delete", { channel: "C0SYS000001", ts })).toEqual({ ok: false, error: "message_not_found" });
    expect(await slack("conversations.history", { channel: "C0SYS000001", latest: ts })).toEqual({ ok: true, messages: [] });
    expect(vendors.slack.posted.map((m) => m.ts)).toEqual([ts]);
    expect(vendors.slack.messages()).toEqual([]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("auth.test (helsesveipets probe) svarer med bot-identiteten, og krever authorization", async () => {
    expect(await slack("auth.test", {})).toMatchObject({ ok: true, team_id: "T0SYSFAKE01" });
    expect(await slack("auth.test", {}, false)).toEqual({ ok: false, error: "not_authed" });
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("uten authorization utføres ingenting, og en umodellert metode er uhåndtert", async () => {
    expect(await slack("chat.postMessage", { channel: "C0SYS000001", text: "hei" }, false)).toEqual({ ok: false, error: "not_authed" });
    expect(vendors.slack.posted).toEqual([]);
    expect((await call("slack.com", "POST", "/api/chat.update", { body: "{}" })).status).toBe(404);
    expect((await call("slack.com", "POST", "/api/users.list", { body: "{}" })).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egressBefore + 2);
  });

  it("holdNextPost tar imot og lagrer meldingen, men holder svaret tilbake én gang; ugyldig varighet kaster", async () => {
    expect(() => vendors.slack.holdNextPost(-1)).toThrow("slack_hold_out_of_range");
    expect(() => vendors.slack.holdNextPost(60_001)).toThrow("slack_hold_out_of_range");
    vendors.slack.holdNextPost(1_500);
    const started = Date.now();
    let answered = false;
    const pending = slack("chat.postMessage", { channel: "C0SYS000001", text: "holdt" }).then((body) => {
      answered = true;
      return body;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect([vendors.slack.posted.map((m) => m.text), answered]).toEqual([["holdt"], false]);
    expect(await pending).toMatchObject({ ok: true, channel: "C0SYS000001" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    const again = Date.now();
    expect(await slack("chat.postMessage", { channel: "C0SYS000001", text: "ikke holdt" })).toMatchObject({ ok: true });
    expect(Date.now() - again).toBeLessThan(1_000);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });
});

describe("Twilio-fake: SMS", () => {
  it("godtar en melding, avviser neste med valgt kode og krever authorization", async () => {
    const path = `/2010-04-01/Accounts/${ACCOUNT}/Messages.json`;
    const form = { To: "+4700000001", From: "+4700000000", Body: "hei" };
    const ok = await sms(path, form);
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { sid: string }).sid).toMatch(/^SM[0-9a-f]{32}$/);
    vendors.twilio.rejectNext(21610);
    const rejected = await sms(path, form);
    expect([rejected.status, ((await rejected.json()) as { code: number }).code]).toEqual([400, 21610]);
    expect((await sms(path, form, false)).status).toBe(401);
    expect((await sms(path, { To: "+4700000001" })).status).toBe(400);
    expect(vendors.twilio.messages.map((m) => [m.accountSid, m.to, m.from, m.body])).toEqual([[ACCOUNT, "+4700000001", "+4700000000", "hei"]]);
    expect(vendors.twilio.requests).toBe(4);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("kontoen (helsesveipets probe) kan leses med authorization, og teller ikke som SMS-kall", async () => {
    const before = vendors.twilio.requests;
    const account = await call("api.twilio.com", "GET", `/2010-04-01/Accounts/${ACCOUNT}.json`);
    expect(((await account.json()) as { sid: string }).sid).toBe(ACCOUNT);
    expect((await call("api.twilio.com", "GET", `/2010-04-01/Accounts/${ACCOUNT}.json`, { auth: false })).status).toBe(401);
    expect(vendors.twilio.requests).toBe(before);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("samtaler og lesing er ikke modellert", async () => {
    expect((await sms(`/2010-04-01/Accounts/${ACCOUNT}/Calls.json`, { To: "+4700000001" })).status).toBe(404);
    expect((await call("api.twilio.com", "GET", `/2010-04-01/Accounts/${ACCOUNT}/Messages.json`)).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egressBefore + 2);
  });
});

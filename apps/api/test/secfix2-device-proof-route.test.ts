import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEVICE_PROOF_PURPOSES } from "@jarvis/contracts";
import { DeviceService } from "@jarvis/core";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX2 (F1-5, L1): `/devices/challenge` KREVER `purpose` fra det lukkede settet (session, voice_session, enroll) og avviser alt annet med 400 `malformed_request`, FØR noen nonce utstedes. Kjøres mot den ekte ruten i ekte
 * `createApiServer` uten database (nonce-utstedelsen er minnebasert; ingen annen avhengighet er nødvendig). Per-IP-grensen for autentiseringsrutene er hevet her fordi testen sender mange ugyldige kropper med vilje;
 * grensen i seg selv er dekket av `remediation-2-*`-testene.
 */
let server: Server;
let baseUrl = "";
let devices: DeviceService;

beforeAll(async () => {
  devices = new DeviceService({} as unknown as pg.Pool);
  server = createApiServer({ devices, rateLimits: { authPerIpPerMinute: 100_000, perIpPerMinute: 100_000 } } as unknown as ApiDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function challenge(body: unknown, raw?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/devices/challenge`, { method: "POST", headers: { "content-type": "application/json" }, body: raw ?? JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("WP-SECFIX2 /devices/challenge: formålet er obligatorisk og lukket", () => {
  it("gir en nonce for hvert av de tre formålene", async () => {
    for (const purpose of DEVICE_PROOF_PURPOSES) {
      const res = await challenge({ device_id: "dev-route", purpose });
      expect(res.status, purpose).toBe(200);
      expect(String(res.body["challenge"])).toMatch(/^chal-[0-9a-f-]{36}$/);
    }
  });

  it("avviser manglende, ukjent, feiltypet og omskrevet formål med 400 malformed_request, og utsteder ingenting", async () => {
    const before = (devices as unknown as { challenges: Map<string, unknown> }).challenges.size;
    const bad: unknown[] = [
      { device_id: "dev-route" },
      { device_id: "dev-route", purpose: "bogus" },
      { device_id: "dev-route", purpose: "SESSION" },
      { device_id: "dev-route", purpose: " session" },
      { device_id: "dev-route", purpose: "session " },
      { device_id: "dev-route", purpose: "" },
      { device_id: "dev-route", purpose: 7 },
      { device_id: "dev-route", purpose: true },
      { device_id: "dev-route", purpose: null },
      { device_id: "dev-route", purpose: ["session"] },
      { device_id: "dev-route", purpose: { name: "session" } },
      { device_id: "dev-route", purpose: "__proto__" },
      { device_id: "dev-route", purpose: "constructor" }
    ];
    for (const body of bad) {
      const res = await challenge(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body["error"]).toBe("malformed_request");
      expect(res.body["challenge"]).toBeUndefined();
    }
    expect((devices as unknown as { challenges: Map<string, unknown> }).challenges.size).toBe(before);
  });

  it("avviser ukjente nøkler, manglende eller ugyldig device_id og ugyldig JSON (400), også med et gyldig formål", async () => {
    const bad: unknown[] = [
      { device_id: "dev-route", purpose: "session", extra: true },
      { device_id: "dev-route", purpose: "session", challenge: "chal-x" },
      { purpose: "session" },
      { device_id: "", purpose: "session" },
      { device_id: 5, purpose: "session" },
      { device_id: "bad id with spaces", purpose: "session" },
      { device_id: "../escape", purpose: "voice_session" },
      { device_id: `a${"b".repeat(128)}`, purpose: "enroll" },
      [],
      "session",
      null
    ];
    for (const body of bad) {
      const res = await challenge(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body["error"]).toBe("malformed_request");
    }
    const notJson = await challenge(undefined, "{not json");
    expect(notJson.status).toBe(400);
  });

  it("lagrer formålet sammen med nonce-en: samme enhet kan ha ett utestående bevis per formål, og formålet styrer hva nonce-en kan brukes til", async () => {
    const pending = (devices as unknown as { challenges: Map<string, { device_id: string; purpose: string }> }).challenges;
    const seen = new Map<string, string>();
    for (const purpose of DEVICE_PROOF_PURPOSES) {
      const res = await challenge({ device_id: "dev-route-store", purpose });
      seen.set(String(res.body["challenge"]), purpose);
    }
    for (const [nonce, purpose] of seen) {
      expect(pending.get(nonce)).toMatchObject({ device_id: "dev-route-store", purpose });
    }
    expect(seen.size).toBe(3);
  });
});

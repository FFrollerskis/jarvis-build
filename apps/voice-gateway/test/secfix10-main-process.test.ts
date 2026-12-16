import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { sleep } from "./wpv2-harness.ts";

/**
 * WP-SECFIX10 flyttest: den EKTE `main.ts`-prosessen (egen prosess, regel 5) med miljoevariablene som compose gir den. Beviser at
 * Origin-listen, den betrodde proxy-listen og ekko-vinduet faktisk er koblet fra miljoeet til serveren, og at tomme compose-verdier
 * (`${VAR:-}` gir tom streng) gir standardene. Kun fake adaptere (`JARVIS_VOICE_ALLOW_TEST_ADAPTERS`), ingen nettverk utover loopback.
 */
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

interface Running {
  child: ChildProcess;
  lines: string[];
  exited: Promise<number | null>;
}
const running: Running[] = [];

afterEach(async () => {
  for (const r of running.splice(0)) {
    if (r.child.exitCode === null) {
      r.child.kill("SIGTERM");
      const done = await Promise.race([r.exited.then(() => true), sleep(3000).then(() => false)]);
      if (!done) r.child.kill("SIGKILL");
    }
  }
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function startMain(port: number, extraEnv: Record<string, string>): Running {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", MAIN], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "/tmp",
      JARVIS_VOICE_PORT: String(port),
      JARVIS_VOICE_ALLOW_TEST_ADAPTERS: "true",
      JARVIS_CORE_URL: "http://127.0.0.1:9",
      ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const lines: string[] = [];
  const onData = (d: Buffer): void => {
    lines.push(...d.toString("utf8").split("\n").filter((l) => l.length > 0));
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const r = { child, lines, exited };
  running.push(r);
  return r;
}

async function waitForLine(r: Running, pattern: RegExp, timeoutMs = 20_000): Promise<string> {
  const started = Date.now();
  for (;;) {
    const found = r.lines.find((l) => pattern.test(l));
    if (found) return found;
    if (r.child.exitCode !== null) throw new Error(`prosessen avsluttet (${r.child.exitCode}) foer ${pattern}: ${r.lines.slice(-5).join(" | ")}`);
    if (Date.now() - started > timeoutMs) throw new Error(`timeout paa ${pattern}: ${r.lines.slice(-5).join(" | ")}`);
    await sleep(25);
  }
}

function attempt(url: string, headers: Record<string, string> = {}): Promise<{ outcome: "open" | "rejected"; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("error", () => undefined);
    ws.once("open", () => {
      ws.close();
      resolve({ outcome: "open" });
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ outcome: "rejected", status: res.statusCode ?? 0 });
    });
  });
}

describe("SECFIX10: ekte main.ts-prosess", () => {
  it("Origin-listen fra miljoeet: fremmed 403, konfigurert og egen opprinnelse og manglende Origin godtas", async () => {
    const port = await freePort();
    const r = startMain(port, { JARVIS_VOICE_ALLOWED_ORIGINS: " https://jarvis.example.test , nonsense", JARVIS_VOICE_TRUSTED_PROXIES: "127.0.0.1" });
    await waitForLine(r, /jarvis-voice-gateway listening/);
    const url = `ws://127.0.0.1:${port}`;
    expect(await attempt(url, { Origin: "https://evil.example" })).toEqual({ outcome: "rejected", status: 403 });
    expect(await attempt(url, { Origin: "https://jarvis.example.test" })).toEqual({ outcome: "open" });
    expect(await attempt(url, { Origin: "http://127.0.0.1:3010" })).toEqual({ outcome: "open" });
    expect(await attempt(url)).toEqual({ outcome: "open" });
    // Origin-verdien logges aldri (ubetrodd tekst); kun en kode.
    expect(r.lines.some((l) => l.includes("voice_origin_rejected"))).toBe(true);
    // Fiksrunde 1 (F5): 403-loggen peker eieren til variabelen som maa settes (fast tekst, aldri verdien fra foerespoerselen).
    const rejected = JSON.parse(r.lines.find((l) => l.includes("voice_origin_rejected")) as string) as Record<string, unknown>;
    expect(rejected).toEqual({ msg: "voice_origin_rejected", hint: "JARVIS_VOICE_ALLOWED_ORIGINS" });
    expect(r.lines.some((l) => l.includes("evil.example"))).toBe(false);
  }, 40_000);

  it("compose gir tomme verdier (${VAR:-}): standardene gjelder (kun egen opprinnelse; ekko-vindu 10 s)", async () => {
    const port = await freePort();
    const r = startMain(port, { JARVIS_VOICE_ALLOWED_ORIGINS: "", JARVIS_VOICE_TRUSTED_PROXIES: "", JARVIS_VOICE_ECHO_WINDOW_MS: "" });
    const line = await waitForLine(r, /jarvis-voice-gateway listening/);
    expect(JSON.parse(line)["echoWindowMs"]).toBe(10_000);
    const url = `ws://127.0.0.1:${port}`;
    expect(await attempt(url, { Origin: "https://jarvis.example.test" })).toEqual({ outcome: "rejected", status: 403 });
    expect(await attempt(url, { Origin: "http://127.0.0.1:3010" })).toEqual({ outcome: "open" });
  }, 40_000);

  it("JARVIS_VOICE_TRUSTED_PROXIES er koblet: to oppkoblinger med ulik X-Forwarded-For faar ULIKE peer-noekler (ekte main.ts)", async () => {
    // Per-peer-taket er 4. Seks tilkoblinger fra loopback: uten betrodd proxy deler alle noekkelen 127.0.0.1 (taket treffer, 1013);
    // med 127.0.0.1 betrodd faar hver sin noekkel fra headeren og alle seks slipper inn. Samme header = samme noekkel.
    const holdOpen = (url: string, headers: Record<string, string>): Promise<{ closed: () => number | undefined; close: () => void }> =>
      new Promise((resolve, reject) => {
        let closedCode: number | undefined;
        const ws = new WebSocket(url, { headers });
        ws.on("error", reject);
        ws.on("close", (code) => {
          closedCode = code;
        });
        ws.once("open", () => resolve({ closed: () => closedCode, close: () => ws.close() }));
      });
    const run = async (env: Record<string, string>, xffFor: (i: number) => string): Promise<number> => {
      const port = await freePort();
      const r = startMain(port, env);
      await waitForLine(r, /jarvis-voice-gateway listening/);
      const clients: Array<Awaited<ReturnType<typeof holdOpen>>> = [];
      for (let i = 0; i < 6; i += 1) {
        clients.push(await holdOpen(`ws://127.0.0.1:${port}`, { "X-Forwarded-For": xffFor(i) }));
      }
      await sleep(600);
      const refused = clients.filter((c) => c.closed() === 1013).length;
      for (const c of clients) c.close();
      return refused;
    };
    // Ulik header per tilkobling, betrodd proxy: ingen avvist.
    expect(await run({ JARVIS_VOICE_TRUSTED_PROXIES: "127.0.0.1" }, (i) => `198.51.100.${10 + i}`)).toBe(0);
    // Samme header (ogsaa i to skrivemaater av samme adresse): taket treffer.
    expect(await run({ JARVIS_VOICE_TRUSTED_PROXIES: "127.0.0.1" }, (i) => (i % 2 === 0 ? "198.51.100.10" : "::ffff:198.51.100.10"))).toBe(2);
    // Ingen betrodd proxy: headeren er uten virkning, alle deler 127.0.0.1.
    expect(await run({ JARVIS_VOICE_TRUSTED_PROXIES: "" }, (i) => `198.51.100.${10 + i}`)).toBe(2);
  }, 90_000);

  it("JARVIS_VOICE_ECHO_WINDOW_MS=0 slaar ekko-vernet av og vises i oppstartslinjen", async () => {
    const port = await freePort();
    const r = startMain(port, { JARVIS_VOICE_ECHO_WINDOW_MS: "0" });
    const line = await waitForLine(r, /jarvis-voice-gateway listening/);
    expect(JSON.parse(line)["echoWindowMs"]).toBe(0);
  }, 40_000);
});

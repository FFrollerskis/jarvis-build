import { createServer } from "node:net";

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poller `fn` til den gir en verdi (ikke undefined/false) eller fristen utløper. ALLE ventinger i harnessen har en øvre grense. */
export async function until<T>(label: string, fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, stepMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`timeout:${label}:${timeoutMs}ms`);
    await sleep(Math.min(stepMs, Math.max(1, deadline - Date.now())));
  }
}

/** En ledig loopback-port (lyttes kort på og slippes; kappløp håndteres av oppstartsforsøkene). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("free_port_unavailable"))));
    });
  });
}

/** Maskerer alt som ligner en hemmelighet før tekst havner i feilmeldinger (kun lange token-lignende ord, aldri normal tekst). */
export function redactForReport(text: string): string {
  return text.replace(/[A-Za-z0-9_-]{32,}/g, "<redacted>");
}

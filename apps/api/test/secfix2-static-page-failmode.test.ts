import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceProofBrowserSource } from "@jarvis/contracts";

/**
 * WP-SECFIX2 (fiksrunde 1, F2): de statiske sidene setter de to delte skriptene (meldingsbyggeren og nøkkellageret) inn i selve siden. Vokteren i `deviceKeyScripts()` nekter et skript som inneholder en avsluttende
 * script-tagg eller en HTML-kommentar. To ting skal gjelde:
 *   1. Vokteren er testet direkte (alle varianter, begge kildene), også at innsettingen aldri tolker `$`-sekvenser i skriptet og at ALLE `<script>`/`<style>`-elementer får nonce.
 *   2. Slår vokteren til, svarer tjeneren `500` med en nøytral kropp (aldri `200` med tom kropp): selve siden bygges FØR statuslinjen sendes.
 *
 * Skriptkildene endres per test ved at `node:fs` (nøkkellageret) og kontrakt-pakken (meldingsbyggeren) leses gjennom en omskriver som kan legge til tekst i enden av kilden. Modulen lastes på nytt per test
 * (`vi.resetModules()`), siden en vellykket sammenstilling mellomlagres i modulen.
 */
const inject = vi.hoisted(() => ({ keyScript: "", contractsScript: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const patched = ((path: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) => {
    const content = actual.readFileSync(path, options);
    return typeof content === "string" && String(path).endsWith("device-key.js") ? content + inject.keyScript : content;
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync: patched };
});

vi.mock("@jarvis/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@jarvis/contracts")>();
  return { ...actual, deviceProofBrowserSource: () => actual.deviceProofBrowserSource() + inject.contractsScript };
});

type ServerModule = typeof import("../src/server.ts");

const OWNER = { tenant_id: "tenant-failmode", person_id: "person-failmode" };
/** Sidene som har stedfortrederen for de delte skriptene (command.html, skallet på `/`, har den med vilje ikke). */
const PAGES_WITH_KEY_SCRIPT = ["/chat", "/dashboard", "/control", "/voice"] as const;
const DEVICE_KEY_FILE = fileURLToPath(new URL("../../web/device-key.js", import.meta.url));

const servers: Server[] = [];

async function boot(): Promise<{ mod: ServerModule; base: string }> {
  vi.resetModules();
  const mod = await import("../src/server.ts");
  const server = mod.createApiServer({ owner: OWNER } as unknown as import("../src/server.ts").ApiDeps);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { mod, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function get(base: string, path: string): Promise<{ status: number; contentType: string; requestId: string | null; csp: string | null; text: string }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", requestId: res.headers.get("x-request-id"), csp: res.headers.get("content-security-policy"), text: await res.text() };
}

afterEach(async () => {
  inject.keyScript = "";
  inject.contractsScript = "";
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Hver variant vokteren skal nekte: hvilken kilde den ligger i og hva som legges til i enden av den. */
const UNSAFE_SOURCES: ReadonlyArray<{ name: string; keyScript?: string; contractsScript?: string }> = [
  { name: "avsluttende script-tagg i nøkkellageret", keyScript: "\n</script>\n" },
  { name: "avsluttende script-tagg med store bokstaver i nøkkellageret", keyScript: "\n</SCRIPT>\n" },
  { name: "avsluttende script-tagg med blanke etter navnet i nøkkellageret", keyScript: "\n</script >\n" },
  { name: "HTML-kommentar i nøkkellageret", keyScript: "\n<!--\n" },
  { name: "avsluttende script-tagg i den delte meldingsbyggeren", contractsScript: "\n</script>\n" },
  { name: "avsluttende script-tagg med store bokstaver i den delte meldingsbyggeren", contractsScript: "\n</SCRIPT>\n" },
  { name: "HTML-kommentar i den delte meldingsbyggeren", contractsScript: "\n<!-- x -->\n" }
];

function applyUnsafe(source: { keyScript?: string; contractsScript?: string }): void {
  inject.keyScript = source.keyScript ?? "";
  inject.contractsScript = source.contractsScript ?? "";
}

describe("vokteren for de innsatte skriptene (renderStaticPage, direkte)", () => {
  it.each(UNSAFE_SOURCES)("nekter: $name", async (source) => {
    applyUnsafe(source);
    const { mod } = await boot();
    expect(() => mod.renderStaticPage("<!--JARVIS_DEVICE_KEY_SCRIPT-->", "NONCE")).toThrow("device_key_script_unsafe_for_inline");
    // Vokteren står fast: en mislykket sammenstilling mellomlagres ALDRI, så neste kall nekter også (ikke en bufret, usikker blokk).
    expect(() => mod.renderStaticPage("<!--JARVIS_DEVICE_KEY_SCRIPT-->", "NONCE")).toThrow("device_key_script_unsafe_for_inline");
  });

  it("en side uten stedfortrederen berøres ikke av vokteren (kommandoskallet har den ikke)", async () => {
    applyUnsafe({ keyScript: "\n</script>\n", contractsScript: "\n<!--\n" });
    const { mod } = await boot();
    expect(mod.renderStaticPage("<p>skall</p><script>a()</script>", "N")).toBe(`<p>skall</p><script nonce="N">a()</script>`);
  });

  it("rene kilder: begge skriptblokkene settes inn nøyaktig én gang, i rekkefølgen meldingsbygger, nøkkellager", async () => {
    const { mod } = await boot();
    const contracts = deviceProofBrowserSource();
    const keyStore = readFileSync(DEVICE_KEY_FILE, "utf8");
    const out = mod.renderStaticPage("<head><!--JARVIS_DEVICE_KEY_SCRIPT--></head>", "NONCE");
    const expected = `<head><script nonce="NONCE">\n${contracts}\n</script>\n<script nonce="NONCE">\n${keyStore}\n</script></head>`;
    expect(out).toBe(expected);
    expect(out.includes("<!--JARVIS_DEVICE_KEY_SCRIPT-->")).toBe(false);
  });

  it("ALLE script- og style-elementer får nonce (ikke bare det første), også de innsatte skriptene", async () => {
    const { mod } = await boot();
    const out = mod.renderStaticPage("<style>a{}</style><style>b{}</style><!--JARVIS_DEVICE_KEY_SCRIPT--><script>one()</script><script>two()</script>", "NONCE");
    expect(out.match(/<style nonce="NONCE">/g)).toHaveLength(2);
    expect(out.match(/<script nonce="NONCE">/g)).toHaveLength(4);
    expect(out.includes("<style>")).toBe(false);
    expect(out.includes("<script>")).toBe(false);
  });

  it("skriptteksten settes inn ordrett: `$`-sekvenser tolkes aldri av erstatningen", async () => {
    // Disse er gyldige i et skript, men ville blitt utvidet av en erstatning med tekststreng i stedet for funksjon: treffet selv, teksten før og etter det, `$$` og en nummerert gruppe.
    const dollars = "\n// $& $' $` $$ $1 $<x>\n";
    inject.keyScript = dollars;
    const { mod } = await boot();
    const out = mod.renderStaticPage("<main>FØR</main><!--JARVIS_DEVICE_KEY_SCRIPT--><main>ETTER</main>", "NONCE");
    expect(out.includes(dollars)).toBe(true);
    expect(out.includes("<!--JARVIS_DEVICE_KEY_SCRIPT-->")).toBe(false);
    expect(out.startsWith("<main>FØR</main><script nonce=")).toBe(true);
    expect(out.endsWith("</script><main>ETTER</main>")).toBe(true);
    // Nøyaktig to innsatte blokker og ingenting mer (en tolket `$'` eller `$\`` ville duplisert resten av siden).
    expect(out.match(/<main>/g)).toHaveLength(2);
  });
});

describe("tjeneren svarer 500 med nøytral kropp når vokteren slår til (aldri 200 med tom kropp)", () => {
  it("kontroll: rene kilder gir 200 med begge skriptblokkene på alle fire sidene", async () => {
    const { base } = await boot();
    const contracts = deviceProofBrowserSource();
    const keyStore = readFileSync(DEVICE_KEY_FILE, "utf8");
    for (const path of PAGES_WITH_KEY_SCRIPT) {
      const page = await get(base, path);
      expect(page.status, path).toBe(200);
      expect(page.contentType, path).toContain("text/html");
      expect(page.csp, path).toContain("script-src 'nonce-");
      expect(page.text.includes(`\n${contracts}\n</script>`), `${path}: meldingsbyggeren`).toBe(true);
      expect(page.text.includes(`\n${keyStore}\n</script>`), `${path}: nøkkellageret`).toBe(true);
    }
  });

  it.each(UNSAFE_SOURCES)("$name: alle fire sidene gir 500 med nøytral kropp, kommandoskallet og /live er upåvirket", async (source) => {
    applyUnsafe(source);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { base } = await boot();
    for (const path of PAGES_WITH_KEY_SCRIPT) {
      const page = await get(base, path);
      expect(page.status, path).toBe(500);
      expect(page.contentType, path).toContain("application/json");
      // Kroppen er ikke tom, er ikke en side, og sier ingenting om hva som feilet: kun en generisk kode og forespørsels-ID-en (som også står i headeren).
      const parsed = JSON.parse(page.text) as Record<string, unknown>;
      expect(Object.keys(parsed).sort(), path).toEqual(["error", "request_id"]);
      expect(parsed["error"], path).toBe("internal_error");
      expect(parsed["request_id"], path).toBe(page.requestId);
      expect(page.text, path).not.toMatch(/script|device-key|unsafe|nonce/i);
      expect(page.csp, path).toBeNull();
    }
    // Driftssignalet: den ekte årsaken står i tjenerloggen (ikke hos klienten).
    const logged = errors.mock.calls.map((call) => JSON.parse(String(call[0])) as { msg: string; path: string; error: string });
    expect(logged.map((entry) => entry.path).sort()).toEqual([...PAGES_WITH_KEY_SCRIPT].sort());
    expect(logged.every((entry) => entry.msg === "route_unhandled_error" && entry.error === "device_key_script_unsafe_for_inline")).toBe(true);
    // Ingenting annet er berørt: skallet (uten stedfortrederen) og helsesjekken svarer som før.
    const shell = await get(base, "/");
    expect(shell.status).toBe(200);
    expect(shell.contentType).toContain("text/html");
    expect(shell.csp).toContain("script-src 'nonce-");
    expect((await get(base, "/live")).status).toBe(200);
  });

  it("vokteren står fast og slipper først opp når kilden er ren igjen: ingen bufret usikker blokk, ingen varig sperre", async () => {
    inject.keyScript = "\n</script>\n";
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { base } = await boot();
    expect((await get(base, "/dashboard")).status).toBe(500);
    // Samme forhold en gang til: fortsatt 500 (en mislykket sammenstilling lagres ikke, og vokteren kjøres på nytt).
    expect((await get(base, "/dashboard")).status).toBe(500);
    expect((await get(base, "/chat")).status).toBe(500);
    // Kilden blir ren: neste forespørsel lykkes og gir begge blokkene.
    inject.keyScript = "";
    const recovered = await get(base, "/dashboard");
    expect(recovered.status).toBe(200);
    expect(recovered.text.match(/<script nonce="[^"]+">\n/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});

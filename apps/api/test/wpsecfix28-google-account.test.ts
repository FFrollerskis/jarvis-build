import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusinessEventSyncService } from "@jarvis/business";
import { ConversationGraphSyncService } from "@jarvis/conversation-graph";
import { SupportEmailService } from "@jarvis/support";
import {
  GOOGLE_ACCOUNT_NOT_CONFIGURED, GmailTransport, GoogleCalendarTransport, googleAccountFromEnv, requireGoogleAccount, warnIfGoogleAccountMissing, type ToolGateway
} from "@jarvis/tool-gateway";

/**
 * WP-SECFIX28 (D-534 d): det finnes INGEN innebygd e-postadresse. `JARVIS_GOOGLE_ACCOUNT` uten verdi (utelatt, tom eller kun blanke) slår Gmail-/Kalender-veiene AV: ingen token-utveksling og ikke noe
 * leverandørkall, synkene og supportsvaret feiler lukket med `google_account_not_configured`, og api/worker varsler ved oppstart. Ingen ekte adresser her.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const originalFetch = global.fetch;
const identity = { person_id: "system", tenant_id: "tenant-sf28", memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" } as never;

let fetched: string[] = [];
beforeEach(() => {
  fetched = [];
  vi.stubEnv("JARVIS_GOOGLE_ACCOUNT", "");
  vi.stubEnv("JARVIS_GOOGLE_CLIENT_ID", "klient-id-fixtur");
  vi.stubEnv("JARVIS_GOOGLE_CLIENT_SECRET", "klient-hemmelighet-fixtur");
  global.fetch = vi.fn(async (input: string | URL) => {
    fetched.push(String(input));
    return new Response(JSON.stringify(String(input).startsWith("https://oauth2.googleapis.com/token") ? { access_token: "t" } : { messages: [], items: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
  vi.unstubAllEnvs();
});

const gmailActions: Array<[string, Record<string, string>]> = [
  ["read_inbox", {}], ["list_messages", {}], ["read_attachment", { message_id: "m", attachment_id: "a" }], ["send", { to: "mottaker@example.test", subject: "s", body: "b" }]
];
const calendarActions: Array<[string, Record<string, string>]> = [
  ["read_events", { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }], ["list_events", { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }]
];

describe("kontoen kommer kun fra JARVIS_GOOGLE_ACCOUNT", () => {
  it("utelatt, tom eller kun blanke tegn gir ingen konto; en verdi trimmes", () => {
    for (const env of [{}, { JARVIS_GOOGLE_ACCOUNT: "" }, { JARVIS_GOOGLE_ACCOUNT: "   " }]) expect(googleAccountFromEnv(env)).toBeUndefined();
    expect(googleAccountFromEnv({ JARVIS_GOOGLE_ACCOUNT: "  konto@example.test \n" })).toBe("konto@example.test");
    expect(() => requireGoogleAccount(undefined)).toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(() => requireGoogleAccount("  ")).toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(requireGoogleAccount("konto@example.test")).toBe("konto@example.test");
    expect(GOOGLE_ACCOUNT_NOT_CONFIGURED).toBe("google_account_not_configured");
  });

  it.each(gmailActions)("Gmail %s uten konto: avslag FØR token og leverandørkall", async (action, parameters) => {
    const transport = new GmailTransport();
    expect(transport.accountEmail).toBeUndefined();
    await expect(transport.invoke(action, parameters, "refresh-token")).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(fetched).toEqual([]);
  });

  it.each(calendarActions)("Kalender %s uten konto: avslag FØR token og leverandørkall", async (action, parameters) => {
    await expect(new GoogleCalendarTransport().invoke(action, parameters, "refresh-token")).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(fetched).toEqual([]);
  });

  it("med konto i miljøet virker transportene og merker resultatet med den", async () => {
    vi.stubEnv("JARVIS_GOOGLE_ACCOUNT", "konto@example.test");
    const gmail = new GmailTransport();
    expect(gmail.accountEmail).toBe("konto@example.test");
    await gmail.invoke("list_messages", { max: 1 }, "refresh-token");
    await new GoogleCalendarTransport().invoke("list_events", { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }, "refresh-token");
    expect(fetched.length).toBeGreaterThan(0);
  });
});

describe("synkene og supportsvaret feiler lukket uten konto", () => {
  const gatewaySpy = (): { gateway: ToolGateway; execute: ReturnType<typeof vi.fn> } => {
    const execute = vi.fn(async () => ({ ok: true, data: { messages: [], events: [] } }));
    return { gateway: { execute } as unknown as ToolGateway, execute };
  };

  it("kontakt-tidslinjen (Gmail og Kalender): ingen gateway-kall, og syncTenant rapporterer feilkoden pr kilde", async () => {
    const { gateway, execute } = gatewaySpy();
    const openLoops = { runSweep: vi.fn(async () => undefined) };
    const sync = new BusinessEventSyncService(gateway, {} as never, openLoops as never);
    await expect(sync.syncGmailActivities("t", "business", identity)).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    await expect(sync.syncCalendarActivities("t", "business", identity)).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    const result = await sync.syncTenant("t", "business", identity);
    expect([result.gmail.error, result.calendar.error]).toEqual([GOOGLE_ACCOUNT_NOT_CONFIGURED, GOOGLE_ACCOUNT_NOT_CONFIGURED]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("samtalegrafen og supportinnboksen: ingen gateway-kall", async () => {
    const { gateway, execute } = gatewaySpy();
    await expect(new ConversationGraphSyncService(gateway, {} as never, {} as never).syncGmailIdentities("t", "business", identity)).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    await expect(new SupportEmailService(gateway, {} as never, {} as never).ingestFromGmail("t", "business", identity)).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(execute).not.toHaveBeenCalled();
  });

  it("svar på et manuelt supportticket (uten kildeinstans) sendes ikke", async () => {
    const { gateway, execute } = gatewaySpy();
    const ticket = { ticket_id: "sup-tk-1", contact_id: "c-1", source_instance_id: null, source_type: "manual", source_thread_id: null, channel: "manual", subject: "s", entity_resolution: "matched", company_id: null };
    const business = { getContact: async () => ({ email: "kunde@example.test" }) };
    const support = { getTicket: async () => ticket, listEvents: async () => [], findEventBySourceMessage: vi.fn(), ingestMessage: vi.fn() };
    const service = new SupportEmailService(gateway, business as never, support as never);
    await expect(service.reply("t", "business", identity, "sup-tk-1", { to: "kunde@example.test", subject: "s", body: "b", idempotency_key: "k" })).rejects.toThrow(GOOGLE_ACCOUNT_NOT_CONFIGURED);
    expect(execute).not.toHaveBeenCalled();
    expect(support.ingestMessage).not.toHaveBeenCalled();
  });
});

describe("oppstartsvarsel og ingen innebygd standard", () => {
  it("én tydelig linje uten konto, ingen med konto", () => {
    const lines: string[] = [];
    expect(warnIfGoogleAccountMissing("worker", {}, (line) => lines.push(line))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: GOOGLE_ACCOUNT_NOT_CONFIGURED, service: "worker", env: "JARVIS_GOOGLE_ACCOUNT" });
    expect(warnIfGoogleAccountMissing("api", { JARVIS_GOOGLE_ACCOUNT: "konto@example.test" }, (line) => lines.push(line))).toBe(false);
    expect(lines).toHaveLength(1);
  });

  it("standardveien skriver til console.warn", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(warnIfGoogleAccountMissing("api")).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("api- og worker-oppstarten kaller varslet", () => {
    for (const [file, service] of [["apps/api/src/main.ts", "api"], ["apps/api/src/worker-main.ts", "worker"]] as const) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).toContain(`warnIfGoogleAccountMissing("${service}");`);
    }
  });

  it("ingen kjørbar kilde har en reservestreng for kontoen, og ingen kilde leser den utenom hjelperen (skript og tjenester)", () => {
    const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules" || name === "test") return [];
      return statSync(path).isDirectory() ? sourceFiles(path) : (/\.(ts|mjs)$/.test(name) ? [path] : []);
    });
    const files = [join(ROOT, "apps"), join(ROOT, "modules"), join(ROOT, "packages")].flatMap(sourceFiles);
    expect(files.length).toBeGreaterThan(300);
    const fallback = /JARVIS_GOOGLE_ACCOUNT["'\]]*\s*(\|\||\?\?)\s*["'`][^"'`]*@/;
    const offenders = files.filter((file) => fallback.test(readFileSync(file, "utf8"))).map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });
});

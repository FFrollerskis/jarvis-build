import { describe, expect, it } from "vitest";
import type { ToolGateway } from "@jarvis/tool-gateway";
import type { BusinessService } from "@jarvis/business";
import { SupportEmailService } from "../src/email-ingress.ts";
import type { SupportService } from "../src/service.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F6): support-innboksen gjenkjennes i To/Cc også når visningsnavnet til innboksadressen har et anført komma (`"Support, Team" <support@x.test>`). Bygges via den ekte `SupportEmailService` (offentlig `ingestFromGmail`; `isSupportMessage` er privat),
 * uten DB: gatewayen, forretningstjenesten og støttetjenesten er stubber som registrerer kall. Syntetiske adresser (`*.test`).
 */
const INBOX = "support@x.test";
const ACCOUNT = "konto@eksempel.test";
const identity = { person_id: "system", tenant_id: "tenant-x", memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" } as never;

function run(message: Record<string, unknown>, inboxes: string[] = [INBOX]) {
  const gateway = { execute: async () => ({ ok: true, data: { messages: [{ id: "m1", thread: "t1", subject: "Hjelp", at: "2026-12-16T10:00:00.000Z", ...message }] } }) } as unknown as ToolGateway;
  const ingested: Array<Record<string, unknown>> = [];
  const support = {
    hasTicketForThread: async () => false,
    ingestMessage: async (_tenant: string, _space: string, input: Record<string, unknown>) => {
      ingested.push(input);
      return { ticket: { ticket_id: "sup-tk-1" }, event: { event_id: "ev-1" }, ticket_created: true, event_created: true, reopened: false };
    }
  } as unknown as SupportService;
  const business = { findContactsByEmail: async () => [] } as unknown as BusinessService;
  const service = new SupportEmailService(gateway, business, support, ACCOUNT, inboxes);
  return service.ingestFromGmail("tenant-x", "business", identity).then((stats) => ({ stats, ingested }));
}

describe("F6: innboksadressen gjenkjennes med anført komma i visningsnavnet", () => {
  it("To med anført komma i innboksens visningsnavn ingesteres", async () => {
    const { stats, ingested } = await run({ from: "kunde@x.test", to: '"Support, Team" <support@x.test>' });
    expect(stats).toMatchObject({ scanned: 1, ingested: 1, ignored_not_support: 0 });
    expect(ingested).toHaveLength(1);
  });

  it("Cc med anført komma i innboksens visningsnavn ingesteres (To er en annen mottaker)", async () => {
    const { stats } = await run({ from: "kunde@x.test", to: "salg@x.test", cc: '"Support, Team" <support@x.test>' });
    expect(stats).toMatchObject({ ingested: 1, ignored_not_support: 0 });
  });

  it("flere mottakere med anførte komma: innboksen blir funnet uansett plassering i listen", async () => {
    const first = await run({ from: "kunde@x.test", to: '"Support, Team" <support@x.test>, "Nordmann, Kari" <kari@x.test>' });
    expect(first.stats.ingested).toBe(1);
    const last = await run({ from: "kunde@x.test", to: '"Nordmann, Kari" <kari@x.test>, "Support, Team" <support@x.test>' });
    expect(last.stats.ingested).toBe(1);
  });

  it("store og små bokstaver i adressen spiller ingen rolle, og innboksen som bar adresse virker som før", async () => {
    expect((await run({ from: "kunde@x.test", to: '"Support, Team" <SUPPORT@X.TEST>' })).stats.ingested).toBe(1);
    expect((await run({ from: "kunde@x.test", to: "support@x.test" })).stats.ingested).toBe(1);
    expect((await run({ from: "kunde@x.test", to: "Support Team <support@x.test>" })).stats.ingested).toBe(1);
  });
});

describe("F6: det som ikke er innboksen ignoreres fortsatt", () => {
  it("innboksadressen kun inne i et anført visningsnavn er visningsnavn, ikke mottakeren", async () => {
    const { stats, ingested } = await run({ from: "kunde@x.test", to: '"support@x.test" <ola@x.test>' });
    expect(stats).toMatchObject({ ingested: 0, ignored_not_support: 1 });
    expect(ingested).toEqual([]);
  });

  it("innboksadressen i et uanført visningsnavn gir ingen treff (fail-closed)", async () => {
    const { stats } = await run({ from: "kunde@x.test", to: "support@x.test <ola@x.test>" });
    expect(stats).toMatchObject({ ingested: 0, ignored_not_support: 1 });
  });

  it("innboksadressen kun i From er ikke et supportsignal", async () => {
    const { stats } = await run({ from: "support@x.test", to: "salg@x.test", cc: '"Nordmann, Kari" <kari@x.test>' });
    expect(stats).toMatchObject({ ingested: 0, ignored_not_support: 1 });
  });

  it("en annen adresse med anført komma ignoreres", async () => {
    const { stats } = await run({ from: "kunde@x.test", to: '"Support, Team" <salg@x.test>' });
    expect(stats).toMatchObject({ ingested: 0, ignored_not_support: 1 });
  });

  it("uten konfigurert innboks ignoreres alt, også med anført komma", async () => {
    const { stats } = await run({ from: "kunde@x.test", to: '"Support, Team" <support@x.test>' }, []);
    expect(stats).toMatchObject({ ingested: 0, ignored_not_support: 1 });
  });
});

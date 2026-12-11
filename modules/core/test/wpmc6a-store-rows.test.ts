import { describe, expect, it } from "vitest";
import { PROVIDER_GATED_FUNCTIONS, PROVIDER_VERIFICATION_ID_RE } from "@jarvis/contracts";
import {
  POISONED_EXPIRY_ISO, connectionIdOfRaw, parseConnectionRow, parseProviderRowsForEvaluation, reportInvalidConnection, toConnectionRow, toProviderVerificationRow, unreadableProviderVerification,
  type ConnectionInvalidReport, type ConnectionRowDiagnostics
} from "../src/index.ts";

/**
 * WP-MC6a (K2/K4): radtolkerne (`toConnectionRow`, `toProviderVerificationRow`, `parseProviderRowsForEvaluation`) som rene funksjoner. Databasen har CHECK-begrensninger som hindrer de fleste ugyldige rader i å oppstå, så disse valideringene er et ANDRE
 * forsvarslag (en rad rørt utenom tjenesten, en lettet begrensning, en feilet reparasjon): de kan ikke utløses via en ekte database, og må derfor låses her mot rå rader. Hver ukjent verdi er en FEIL, aldri en stille tolkning; en ugyldig NULLBAR tid leses tolerant
 * (godkjenningstidspunkt = null, frist = utløpt) og meldes; en verifiseringsrad som ikke lar seg tolke blir en SPERRENDE syntetisk rad (aldri fail open).
 */
const CONNECTION_ID = `conn_${"a".repeat(26)}`;
const SECRET_REF = `sref_${"b".repeat(26)}`;
const VERIFICATION_ID = `pver_${"c".repeat(26)}`;

function connectionRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connection_id: CONNECTION_ID, tenant_id: "tenant-a", environment: "dev", mode: "organization_owned", connector_id: "slack", account_label: "arbeidsrom", secret_ref_id: SECRET_REF, scopes: ["chat:write", "channels:read"], status: "active",
    data_class: "BUSINESS_CONFIDENTIAL", delegated_person_id: null, verification_status: "verified", verified_at: new Date("2026-01-02T03:04:05.000Z"), verification_expires_at: "2027-01-02T03:04:05.000Z", created_by: "owner:cli",
    created_at: new Date("2026-01-01T00:00:00.000Z"), status_changed_at: "2026-01-02T00:00:00.000Z", ...over
  };
}

function providerRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    verification_id: VERIFICATION_ID, tenant_id: "tenant-a", provider: "provider_a", kind: "legal", status: "passed", evidence_ref: "evidence/ref-1", blocks: ["ai_data_egress", "delegated_person_data"], verified_at: new Date("2026-02-03T04:05:06.000Z"),
    expires_at: "2027-02-03T04:05:06.000Z", created_by: "owner:cli", created_at: new Date("2026-02-01T00:00:00.000Z"), status_changed_at: "2026-02-03T00:00:00.000Z", ...over
  };
}

describe("A: toConnectionRow (registerrader)", () => {
  it("en gyldig rad normaliseres: tider blir ISO-tekst, scopes kopieres og nullbare felt er null", () => {
    const raw = connectionRaw();
    const row = toConnectionRow(raw);
    expect(row).toEqual({
      connection_id: CONNECTION_ID, tenant_id: "tenant-a", environment: "dev", mode: "organization_owned", connector_id: "slack", account_label: "arbeidsrom", secret_ref_id: SECRET_REF, scopes: ["chat:write", "channels:read"], status: "active",
      data_class: "BUSINESS_CONFIDENTIAL", delegated_person_id: null, verification_status: "verified", verified_at: "2026-01-02T03:04:05.000Z", verification_expires_at: "2027-01-02T03:04:05.000Z", created_by: "owner:cli",
      created_at: "2026-01-01T00:00:00.000Z", status_changed_at: "2026-01-02T00:00:00.000Z"
    });
    expect(row.scopes).not.toBe(raw["scopes"]);
  });

  it("manglende nullbare felt (null eller udefinert) leses som null, og en manglende frist er ingen forgiftet frist", () => {
    const row = toConnectionRow(connectionRaw({ secret_ref_id: undefined, delegated_person_id: undefined, verified_at: undefined, verification_expires_at: null }));
    expect(row.secret_ref_id).toBeNull();
    expect(row.delegated_person_id).toBeNull();
    expect(row.verified_at).toBeNull();
    expect(row.verification_expires_at).toBeNull();
    const none = toConnectionRow(connectionRaw({ secret_ref_id: null, verified_at: null, verification_expires_at: undefined }));
    expect(none.secret_ref_id).toBeNull();
    expect(none.verified_at).toBeNull();
    expect(none.verification_expires_at).toBeNull();
  });

  it("en delegert rad MÅ ha en person, og andre moduser har ingen; AI-provider uten hemmelighetsreferanse er lovlig", () => {
    const delegated = toConnectionRow(connectionRaw({ mode: "delegated_user", delegated_person_id: "person-1" }));
    expect(delegated.mode).toBe("delegated_user");
    expect(delegated.delegated_person_id).toBe("person-1");
    const provider = toConnectionRow(connectionRaw({ mode: "ai_provider", secret_ref_id: null }));
    expect(provider.mode).toBe("ai_provider");
    expect(provider.secret_ref_id).toBeNull();
    const finance = toConnectionRow(connectionRaw({ mode: "restricted_finance" }));
    expect(finance.mode).toBe("restricted_finance");
  });

  it("alle lukkede lister aksepterer sine egne verdier (miljø, modus, status, verifiseringsstatus, dataklasse)", () => {
    for (const environment of ["dev", "staging", "prod", "recovery"]) expect(toConnectionRow(connectionRaw({ environment })).environment).toBe(environment);
    for (const status of ["pending", "active", "degraded", "suspended", "revoked", "retired"]) expect(toConnectionRow(connectionRaw({ status })).status).toBe(status);
    for (const verification_status of ["unverified", "verified", "failed", "expired"]) expect(toConnectionRow(connectionRaw({ verification_status })).verification_status).toBe(verification_status);
    for (const data_class of ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"]) expect(toConnectionRow(connectionRaw({ data_class })).data_class).toBe(data_class);
  });

  const INVALID: Array<[string, Record<string, unknown>]> = [
    ["connection_id med feil form", { connection_id: "conn_abc" }],
    ["connection_id med store bokstaver", { connection_id: `conn_${"A".repeat(26)}` }],
    ["connection_id er ikke tekst", { connection_id: 42 }],
    ["ukjent miljø", { environment: "qa" }],
    ["miljø er ikke tekst", { environment: null }],
    ["ukjent modus", { mode: "shared" }],
    ["ukjent status", { status: "paused" }],
    ["ukjent verifiseringsstatus", { verification_status: "ok" }],
    ["ukjent dataklasse", { data_class: "INTERNAL" }],
    ["dataklasse er ikke tekst", { data_class: null }],
    ["connector-id med stor bokstav", { connector_id: "Slack" }],
    ["connector-id for kort", { connector_id: "s" }],
    ["hemmelighetsreferanse med feil form", { secret_ref_id: "sref_abc" }],
    ["hemmelighetsreferanse er ikke tekst", { secret_ref_id: 7 }],
    ["scopes er ikke en liste", { scopes: "chat:write" }],
    ["scopes er null", { scopes: null }],
    ["scopes har et element som ikke er tekst", { scopes: ["chat:write", 5] }],
    ["delegert modus uten person (null)", { mode: "delegated_user", delegated_person_id: null }],
    ["delegert modus uten person (udefinert)", { mode: "delegated_user", delegated_person_id: undefined }],
    ["person på en organisasjonseid rad", { mode: "organization_owned", delegated_person_id: "person-1" }],
    ["person på AI-provider", { mode: "ai_provider", delegated_person_id: "person-1" }],
    ["person på restricted_finance", { mode: "restricted_finance", delegated_person_id: "person-1" }],
    ["person er ikke tekst", { mode: "delegated_user", delegated_person_id: 9 }],
    ["created_at mangler (null)", { created_at: null }],
    ["created_at mangler (udefinert)", { created_at: undefined }],
    ["created_at kan ikke tolkes", { created_at: "i går" }],
    ["status_changed_at mangler (null)", { status_changed_at: null }],
    ["status_changed_at mangler (udefinert)", { status_changed_at: undefined }],
    ["status_changed_at kan ikke tolkes", { status_changed_at: "i går" }],
    ["tenant_id er ikke tekst", { tenant_id: null }],
    ["account_label er ikke tekst", { account_label: undefined }],
    ["created_by er ikke tekst", { created_by: null }]
  ];
  it.each(INVALID)("%s kaster connection_row_invalid", (_label, over) => {
    expect(() => toConnectionRow(connectionRaw(over))).toThrow("connection_row_invalid");
  });

  it("en ugyldig NULLBAR tid leses tolerant: godkjenningstidspunkt blir null, en forgiftet frist blir utløpt (1970), og begge meldes i rekkefølge", () => {
    expect(POISONED_EXPIRY_ISO).toBe("1970-01-01T00:00:00.000Z");
    const both: ConnectionRowDiagnostics = { invalid_times: [] };
    const row = toConnectionRow(connectionRaw({ verified_at: "ikke en dato", verification_expires_at: "heller ikke en dato" }), both);
    expect(row.verified_at).toBeNull();
    expect(row.verification_expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(both.invalid_times).toEqual(["verified_at", "verification_expires_at"]);

    const onlyVerified: ConnectionRowDiagnostics = { invalid_times: [] };
    expect(toConnectionRow(connectionRaw({ verified_at: "ikke en dato" }), onlyVerified).verification_expires_at).toBe("2027-01-02T03:04:05.000Z");
    expect(onlyVerified.invalid_times).toEqual(["verified_at"]);

    const onlyExpiry: ConnectionRowDiagnostics = { invalid_times: [] };
    const expiry = toConnectionRow(connectionRaw({ verification_expires_at: "heller ikke en dato" }), onlyExpiry);
    expect(expiry.verified_at).toBe("2026-01-02T03:04:05.000Z");
    expect(expiry.verification_expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(onlyExpiry.invalid_times).toEqual(["verification_expires_at"]);
  });

  it("en tid som hverken er tekst eller dato (tall, ugyldig dato) er ugyldig og forgifter fristen; uten mottaker kastes ingenting", () => {
    expect(toConnectionRow(connectionRaw({ verification_expires_at: 4_102_444_800_000 })).verification_expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(toConnectionRow(connectionRaw({ verification_expires_at: new Date("ikke en dato") })).verification_expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(toConnectionRow(connectionRaw({ verified_at: 12 })).verified_at).toBeNull();
    expect(() => toConnectionRow(connectionRaw({ created_at: 12 }))).toThrow("connection_row_invalid");
  });

  it("parseConnectionRow melder ugyldige tider (kun id, art og kolonnenavn) og kaster fortsatt ved en ugyldig rad", () => {
    const reports: ConnectionInvalidReport[] = [];
    const sink = (r: ConnectionInvalidReport): void => {
      reports.push(r);
    };
    parseConnectionRow(connectionRaw(), sink);
    expect(reports).toEqual([]);
    parseConnectionRow(connectionRaw({ verified_at: "ikke en dato", verification_expires_at: "heller ikke en dato" }), sink);
    expect(reports).toEqual([{ connection_id: CONNECTION_ID, kind: "time_invalid", columns: ["verified_at", "verification_expires_at"] }]);
    expect(JSON.stringify(reports)).not.toContain("ikke en dato");
    expect(() => parseConnectionRow(connectionRaw({ status: "paused" }), sink)).toThrow("connection_row_invalid");
    expect(reports).toHaveLength(1);
    expect(parseConnectionRow(connectionRaw({ verified_at: "ikke en dato" })).verified_at).toBeNull();
  });

  it("en mottaker som kaster svelges (en teller kan aldri velte en lesing), og uten mottaker skjer ingenting", () => {
    const report: ConnectionInvalidReport = { connection_id: CONNECTION_ID, kind: "row_invalid", columns: ["status"] };
    expect(() => reportInvalidConnection(undefined, report)).not.toThrow();
    expect(() =>
      reportInvalidConnection(() => {
        throw new Error("mottakeren feilet");
      }, report)
    ).not.toThrow();
    const seen: ConnectionInvalidReport[] = [];
    reportInvalidConnection((r) => seen.push(r), report);
    expect(seen).toEqual([report]);
    expect(() =>
      parseConnectionRow(connectionRaw({ verified_at: "ikke en dato" }), () => {
        throw new Error("mottakeren feilet");
      })
    ).not.toThrow();
  });

  it("connectionIdOfRaw gir kun en GYLDIG id", () => {
    expect(connectionIdOfRaw({ connection_id: CONNECTION_ID })).toBe(CONNECTION_ID);
    expect(connectionIdOfRaw({ connection_id: "conn_abc" })).toBeNull();
    expect(connectionIdOfRaw({ connection_id: `conn_${"A".repeat(26)}` })).toBeNull();
    expect(connectionIdOfRaw({ connection_id: 42 })).toBeNull();
    expect(connectionIdOfRaw({})).toBeNull();
  });
});

describe("B: toProviderVerificationRow (provider-verifisering)", () => {
  it("en gyldig rad normaliseres: tider blir ISO-tekst, funksjonslisten kopieres og bevisreferansen beholdes", () => {
    const raw = providerRaw();
    const row = toProviderVerificationRow(raw);
    expect(row).toEqual({
      verification_id: VERIFICATION_ID, tenant_id: "tenant-a", provider: "provider_a", kind: "legal", status: "passed", evidence_ref: "evidence/ref-1", blocks: ["ai_data_egress", "delegated_person_data"],
      verified_at: "2026-02-03T04:05:06.000Z", expires_at: "2027-02-03T04:05:06.000Z", created_by: "owner:cli", created_at: "2026-02-01T00:00:00.000Z", status_changed_at: "2026-02-03T00:00:00.000Z"
    });
    expect(row.blocks).not.toBe(raw["blocks"]);
  });

  it("alle lukkede lister aksepterer sine egne verdier, og en enkelt funksjon er en lovlig liste", () => {
    for (const kind of ["legal", "technical"]) expect(toProviderVerificationRow(providerRaw({ kind })).kind).toBe(kind);
    for (const status of ["not_started", "pending", "passed", "failed", "expired", "waived"]) expect(toProviderVerificationRow(providerRaw({ status })).status).toBe(status);
    expect(toProviderVerificationRow(providerRaw({ blocks: ["ai_data_egress"] })).blocks).toEqual(["ai_data_egress"]);
    expect(toProviderVerificationRow(providerRaw({ blocks: ["delegated_person_data"] })).blocks).toEqual(["delegated_person_data"]);
  });

  it("manglende nullbare felt leses som null, og en manglende frist er ingen forgiftet frist", () => {
    const row = toProviderVerificationRow(providerRaw({ evidence_ref: null, verified_at: null, expires_at: null }));
    expect(row.evidence_ref).toBeNull();
    expect(row.verified_at).toBeNull();
    expect(row.expires_at).toBeNull();
    const undef = toProviderVerificationRow(providerRaw({ evidence_ref: undefined, verified_at: undefined, expires_at: undefined }));
    expect(undef.evidence_ref).toBeNull();
    expect(undef.verified_at).toBeNull();
    expect(undef.expires_at).toBeNull();
  });

  const INVALID: Array<[string, Record<string, unknown>]> = [
    ["verification_id med feil form", { verification_id: "pver_abc" }],
    ["verification_id med store bokstaver", { verification_id: `pver_${"C".repeat(26)}` }],
    ["verification_id er ikke tekst", { verification_id: 1 }],
    ["provider med stor bokstav", { provider: "Provider_A" }],
    ["provider er ikke tekst", { provider: null }],
    ["ukjent art", { kind: "other" }],
    ["ukjent status", { status: "approved" }],
    ["tom funksjonsliste", { blocks: [] }],
    ["funksjonslisten er ikke en liste", { blocks: "ai_data_egress" }],
    ["funksjonslisten er null", { blocks: null }],
    ["ukjent funksjon i listen", { blocks: ["ai_data_egress", "other_function"] }],
    ["funksjon som ikke er tekst", { blocks: ["ai_data_egress", 3] }],
    ["bevisreferansen er ikke tekst", { evidence_ref: 5 }],
    ["created_at mangler (null)", { created_at: null }],
    ["created_at kan ikke tolkes", { created_at: "i går" }],
    ["status_changed_at mangler (null)", { status_changed_at: null }],
    ["status_changed_at kan ikke tolkes", { status_changed_at: "i går" }],
    ["tenant_id er ikke tekst", { tenant_id: null }],
    ["created_by er ikke tekst", { created_by: null }]
  ];
  it.each(INVALID)("%s kaster provider_verification_row_invalid", (_label, over) => {
    expect(() => toProviderVerificationRow(providerRaw(over))).toThrow("provider_verification_row_invalid");
  });

  it("en ugyldig NULLBAR tid leses tolerant: godkjenningstidspunkt blir null og en forgiftet frist blir utløpt (1970)", () => {
    const row = toProviderVerificationRow(providerRaw({ verified_at: "ikke en dato", expires_at: "heller ikke en dato" }));
    expect(row.verified_at).toBeNull();
    expect(row.expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(toProviderVerificationRow(providerRaw({ expires_at: 4_102_444_800_000 })).expires_at).toBe(POISONED_EXPIRY_ISO);
    expect(toProviderVerificationRow(providerRaw({ verified_at: "ikke en dato" })).expires_at).toBe("2027-02-03T04:05:06.000Z");
    expect(toProviderVerificationRow(providerRaw({ expires_at: "heller ikke en dato" })).verified_at).toBe("2026-02-03T04:05:06.000Z");
  });
});

describe("C: syntetisk sperrerad og tolking for evaluering (aldri fail open)", () => {
  it("den syntetiske raden er sperrende (failed, begge funksjoner), har gyldig id-form og bærer ingen verdi", () => {
    const row = unreadableProviderVerification("tenant-a", "provider_a");
    expect(row).toEqual({
      verification_id: expect.stringMatching(PROVIDER_VERIFICATION_ID_RE), tenant_id: "tenant-a", provider: "provider_a", kind: "legal", status: "failed", evidence_ref: null, blocks: ["ai_data_egress", "delegated_person_data"],
      verified_at: null, expires_at: null, created_by: "system:unreadable", created_at: POISONED_EXPIRY_ISO, status_changed_at: POISONED_EXPIRY_ISO
    });
    expect(row.blocks).toEqual([...PROVIDER_GATED_FUNCTIONS]);
    const again = unreadableProviderVerification("tenant-a", "provider_a");
    expect(again.blocks).not.toBe(row.blocks);
    expect(row.blocks).not.toBe(PROVIDER_GATED_FUNCTIONS);
    expect(PROVIDER_GATED_FUNCTIONS).toHaveLength(2);
  });

  it("lesbare rader beholdes i rekkefølge, og ingenting er uleselig", () => {
    const first = providerRaw({ verification_id: `pver_${"d".repeat(26)}`, provider: "provider_a" });
    const second = providerRaw({ verification_id: `pver_${"e".repeat(26)}`, provider: "provider_b", status: "failed" });
    const { rows, unreadable } = parseProviderRowsForEvaluation("tenant-a", [first, second], ["provider_a", "provider_b"]);
    expect(unreadable).toBe(0);
    expect(rows.map((r) => [r.provider, r.status])).toEqual([["provider_a", "passed"], ["provider_b", "failed"]]);
  });

  it("en uleselig rad for en forespurt provider blir en sperre KUN for den provideren, mens en lesbar rad beholdes", () => {
    const good = providerRaw({ provider: "provider_a" });
    const broken = providerRaw({ provider: "provider_b", status: "approved" });
    const { rows, unreadable } = parseProviderRowsForEvaluation("tenant-a", [good, broken], ["provider_a", "provider_b", "provider_c"]);
    expect(unreadable).toBe(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ provider: "provider_a", status: "passed", created_by: "owner:cli" });
    expect(rows[1]).toMatchObject({ provider: "provider_b", status: "failed", created_by: "system:unreadable", blocks: ["ai_data_egress", "delegated_person_data"], tenant_id: "tenant-a" });
  });

  it("en uleselig rad uten kjent provider (ikke tekst, eller en provider som ikke ble forespurt) sperrer ALLE forespurte providere (verste antakelse)", () => {
    for (const provider of [42, null, undefined, "provider_z"]) {
      const { rows, unreadable } = parseProviderRowsForEvaluation("tenant-a", [providerRaw({ provider, status: "approved" })], ["provider_a", "provider_b"]);
      expect(unreadable).toBe(1);
      expect(rows.map((r) => [r.provider, r.status, r.created_by])).toEqual([["provider_a", "failed", "system:unreadable"], ["provider_b", "failed", "system:unreadable"]]);
    }
  });

  it("hver uleselig rad telles og sperrer for seg, og ingen forespurte providere gir ingen sperrerader men teller likevel", () => {
    const raws = [providerRaw({ kind: "other" }), providerRaw({ provider: "provider_b", blocks: [] }), providerRaw({ provider: "provider_a" })];
    const { rows, unreadable } = parseProviderRowsForEvaluation("tenant-a", raws, ["provider_a", "provider_b"]);
    expect(unreadable).toBe(2);
    expect(rows.map((r) => [r.provider, r.created_by])).toEqual([["provider_a", "system:unreadable"], ["provider_b", "system:unreadable"], ["provider_a", "owner:cli"]]);
    const none = parseProviderRowsForEvaluation("tenant-a", [providerRaw({ kind: "other" })], []);
    expect(none.rows).toEqual([]);
    expect(none.unreadable).toBe(1);
  });
});

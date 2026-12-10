import { generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_AMOUNT_MAX,
  APPROVAL_BINDING_RULES,
  APPROVAL_FINANCE_MAX_AMOUNT,
  APPROVAL_V2_CONTRACT_VERSION,
  APPROVAL_V2_SECOND_DEVICE_DOMAIN,
  APPROVAL_V2_SIGNING_DOMAIN,
  PC1_CROSS_ENTITY_ACTIONS,
  PC1_TARGET_TENANT_KEYS,
  SignedApprovalSchema,
  SignedApprovalV2Schema,
  approvalBindingRule,
  approvalContractVersion,
  approvalSigningBytes,
  approvalV2PayloadOf,
  approvalV2SecondDeviceBytes,
  approvalV2SigningBytes,
  assessCrossEntity,
  hashApprovalParameters,
  requestDigest,
  signApproval,
  signApprovalV2,
  type ApprovalV2Payload,
  type JsonValue,
  type SignedApprovalV2
} from "../src/index.ts";
import { POLICY_VERSION_MAX } from "../src/identity.ts";

/**
 * WP-MC7 K3: kontrakten for signert godkjenning v2. Hver test er håndskrevet (literaler og tabeller), ikke utledet av implementasjonen: v1 er BYTE-LIKT main, v2 har domeneseparerte bytes, hvert felt er bundet av signaturen,
 * og `request_digest` er SAMME digest som WP-T1 (ingen ny hash-definisjon).
 */

const keys = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const HEX_B = "b".repeat(64);
const NONCE = "nonce-0123456789abcdef";

const baseInput = {
  tool_id: "finance",
  action: "submit_payment_intent",
  parameters: { payment_intent_id: "pi-1", expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: HEX_B } as Record<string, JsonValue>,
  tenant_id: "tenant-a",
  person_id: "person-1",
  approver_person_id: "person-1",
  approving_device_id: "dev-1",
  policy_version: 3,
  amount: 12_500,
  currency: "NOK",
  target: HEX_B,
  nonce: NONCE,
  issued_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-01-01T00:01:00.000Z"
};

function signed(overrides: Partial<Record<string, unknown>> = {}): SignedApprovalV2 {
  return signApprovalV2(keys.privateKey, { ...baseInput, ...overrides } as Parameters<typeof signApprovalV2>[1]);
}

describe("A. v1 er byte-likt main (kontrakten er ikke endret)", () => {
  const v1 = {
    tool_id: "x", action: "a", parameters_hash: "0".repeat(64), tenant_id: "t", person_id: "q", approver_person_id: "p", approving_device_id: "d",
    issued_at: "2026-01-01T00:00:00.000Z", expires_at: "2026-01-01T00:01:00.000Z", nonce: "n-0123456789abcdef"
  };

  it("approvalSigningBytes gir nøyaktig den håndskrevne kanoniske v1-strengen", () => {
    const expected = `{"action":"a","approver_person_id":"p","approving_device_id":"d","expires_at":"2026-01-01T00:01:00.000Z","issued_at":"2026-01-01T00:00:00.000Z","nonce":"n-0123456789abcdef","parameters_hash":"${"0".repeat(64)}","person_id":"q","tenant_id":"t","tool_id":"x"}`;
    expect(approvalSigningBytes(v1).toString("utf8")).toBe(expected);
  });

  it("v1-skjemaet er fortsatt strengt: en v2-gjenstand avvises (ukjent nøkkel), og en v1-gjenstand uten signatur avvises", () => {
    expect(SignedApprovalSchema.safeParse({ ...v1, signature: "sig" }).success).toBe(true);
    expect(SignedApprovalSchema.safeParse(signed()).success).toBe(false);
    expect(SignedApprovalSchema.safeParse({ ...v1, signature: "sig", contract_version: 1 }).success).toBe(false);
    expect(SignedApprovalSchema.safeParse({ ...v1, signature: "sig", policy_version: 1 }).success).toBe(false);
  });

  it("signApproval (v1) er uendret: signaturen verifiserer mot v1-bytene", () => {
    const approval = signApproval(keys.privateKey, { tool_id: "x", action: "a", tenant_id: "t", person_id: "q", approver_person_id: "p", approving_device_id: "d", nonce: "n-0123456789abcdef", parameters: { k: 1 } });
    const { signature, ...payload } = approval;
    expect(verify(null, approvalSigningBytes(payload), keys.publicKey, Buffer.from(signature, "base64"))).toBe(true);
  });
});

describe("B. v2: skjema (alle felt påkrevd, strengt, lukkede grenser)", () => {
  it("en signert v2-godkjenning består skjemaet, og alle seks nye felt står i nyttelasten", () => {
    const approval = signed();
    expect(SignedApprovalV2Schema.safeParse(approval).success).toBe(true);
    expect(approval.contract_version).toBe(2);
    expect(APPROVAL_V2_CONTRACT_VERSION).toBe(2);
    for (const key of ["policy_version", "request_digest", "amount", "currency", "target", "second_device_evidence"] as const) expect(Object.hasOwn(approval, key), key).toBe(true);
  });

  it("hvert felt er påkrevd: å fjerne et felt avviser objektet", () => {
    const approval = signed();
    for (const key of Object.keys(approval)) {
      const copy: Record<string, unknown> = { ...approval };
      delete copy[key];
      expect(SignedApprovalV2Schema.safeParse(copy).success, `uten ${key}`).toBe(false);
    }
  });

  it("ukjente nøkler avvises (strengt)", () => {
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), extra: 1 }).success).toBe(false);
  });

  it("contract_version må være literalen 2 (1, '2', 3, null avvises)", () => {
    for (const bad of [1, "2", 3, null, undefined, 2.5]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), contract_version: bad }).success, String(bad)).toBe(false);
  });

  it("policy_version: heltall 0..POLICY_VERSION_MAX (-1, 1.5, over taket, streng avvises)", () => {
    for (const ok of [0, 1, 7, POLICY_VERSION_MAX]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), policy_version: ok }).success, String(ok)).toBe(true);
    for (const bad of [-1, 1.5, POLICY_VERSION_MAX + 1, "1", null, Number.NaN]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), policy_version: bad }).success, String(bad)).toBe(false);
  });

  it("request_digest og parameters_hash er 64 små hex-tegn", () => {
    for (const field of ["request_digest", "parameters_hash"]) {
      for (const bad of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(63)}g`, 5]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), [field]: bad }).success, `${field}=${String(bad)}`).toBe(false);
    }
  });

  it("amount: heltall i minste enhet 0..MAX_SAFE_INTEGER, nullable; currency: tre store bokstaver; de kommer alltid sammen", () => {
    for (const ok of [0, 1, 12_500, APPROVAL_AMOUNT_MAX]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), amount: ok }).success, String(ok)).toBe(true);
    for (const bad of [-1, 1.5, APPROVAL_AMOUNT_MAX + 1, "10", Number.NaN, Number.POSITIVE_INFINITY]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), amount: bad }).success, String(bad)).toBe(false);
    for (const bad of ["nok", "NO", "NOKK", "N0K", "", 3]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), currency: bad }).success, String(bad)).toBe(false);
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), amount: null, currency: null }).success).toBe(true);
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), amount: null }).success).toBe(false);
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), currency: null }).success).toBe(false);
  });

  it("target: normalisert (trygge tegn, 1..255), nullable; fritekst, mellomrom og kontrolltegn avvises", () => {
    for (const ok of [null, "tenant-b", HEX_B, "a:b/c.d_e+f=g@h-i"]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), target: ok }).success, String(ok)).toBe(true);
    for (const bad of ["", " ", "has space", "-leading", "new\nline", "a".repeat(256), "æøå", 5]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), target: bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("nonce: 16..128 trygge tegn", () => {
    for (const ok of ["a".repeat(16), "a".repeat(128), "nonce-0123456789abcdef", "A.b:c_d-0123456789"]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), nonce: ok }).success, ok).toBe(true);
    for (const bad of ["a".repeat(15), "a".repeat(129), "has space 0123456789", "æ".repeat(20), ""]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), nonce: bad }).success, bad).toBe(false);
  });

  it("tidsstempler er ISO-8601 (datetime); id-feltene er 1..256 tegn", () => {
    for (const field of ["issued_at", "expires_at"]) expect(SignedApprovalV2Schema.safeParse({ ...signed(), [field]: "i morgen" }).success, field).toBe(false);
    for (const field of ["tool_id", "action", "tenant_id", "person_id", "approver_person_id", "approving_device_id"]) {
      expect(SignedApprovalV2Schema.safeParse({ ...signed(), [field]: "" }).success, `${field} tom`).toBe(false);
      expect(SignedApprovalV2Schema.safeParse({ ...signed(), [field]: "x".repeat(257) }).success, `${field} lang`).toBe(false);
    }
  });

  it("signaturen er påkrevd, ikke tom og høyst 256 tegn", () => {
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), signature: "" }).success).toBe(false);
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), signature: "s".repeat(257) }).success).toBe(false);
  });

  it("second_device_evidence: kun den kjente formen (strengt) eller null", () => {
    const evidence = { kind: "second_device_signature", device_id: "dev-2", signed_at: "2026-01-01T00:00:00.000Z", signature: "c2ln" };
    expect(SignedApprovalV2Schema.safeParse({ ...signed(), second_device_evidence: evidence }).success).toBe(true);
    for (const bad of [{ ...evidence, kind: "other" }, { ...evidence, extra: 1 }, { ...evidence, device_id: "" }, { ...evidence, signed_at: "x" }, "string", 5]) {
      expect(SignedApprovalV2Schema.safeParse({ ...signed(), second_device_evidence: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("C: kontraktversjon avgjør verifikator (`approvalContractVersion`)", () => {
  it("v1 (ingen contract_version), v2 (literalen 2), alt annet er ukjent", () => {
    expect(approvalContractVersion({ tool_id: "x" })).toBe(1);
    expect(approvalContractVersion({ contract_version: 2 })).toBe(2);
    for (const bad of [{ contract_version: 1 }, { contract_version: "2" }, { contract_version: null }, { contract_version: undefined }, null, undefined, "x", 5, [], [{ contract_version: 2 }]]) {
      expect(approvalContractVersion(bad), JSON.stringify(bad)).toBe("unknown");
    }
  });

  it("contract_version som arvet egenskap teller ikke (kun egne nøkler)", () => {
    const inherited = Object.create({ contract_version: 2 }) as Record<string, unknown>;
    expect(approvalContractVersion(inherited)).toBe(1);
  });
});

describe("D: signeringsbytes er domeneseparerte og dekker hvert felt", () => {
  const payload: ApprovalV2Payload = {
    contract_version: 2, tool_id: "x", action: "a", parameters_hash: "0".repeat(64), request_digest: "1".repeat(64), tenant_id: "t", person_id: "q", approver_person_id: "p",
    approving_device_id: "d", policy_version: 4, amount: 100, currency: "NOK", target: "tgt", second_device_evidence: null,
    issued_at: "2026-01-01T00:00:00.000Z", expires_at: "2026-01-01T00:01:00.000Z", nonce: "n-0123456789abcdef"
  };

  it("de kanoniske v2-bytene er nøyaktig den håndskrevne strengen (domeneprefiks + linjeskift + sorterte nøkler)", () => {
    const expected = `${APPROVAL_V2_SIGNING_DOMAIN}\n{"action":"a","amount":100,"approver_person_id":"p","approving_device_id":"d","contract_version":2,"currency":"NOK","expires_at":"2026-01-01T00:01:00.000Z","issued_at":"2026-01-01T00:00:00.000Z","nonce":"n-0123456789abcdef","parameters_hash":"${"0".repeat(64)}","person_id":"q","policy_version":4,"request_digest":"${"1".repeat(64)}","second_device_evidence":null,"target":"tgt","tenant_id":"t","tool_id":"x"}`;
    expect(approvalV2SigningBytes(payload).toString("utf8")).toBe(expected);
    expect(APPROVAL_V2_SIGNING_DOMAIN).toBe("jarvis.signed-approval.v2");
  });

  it("bytene er uavhengige av nøkkelrekkefølgen i objektet", () => {
    const shuffled = Object.fromEntries(Object.entries(payload).reverse()) as ApprovalV2Payload;
    expect(approvalV2SigningBytes(shuffled).equals(approvalV2SigningBytes(payload))).toBe(true);
  });

  it("v1 og v2 har disjunkte prefikser: ingen v2-byte-streng kan være lik en v1-byte-streng", () => {
    const v1Bytes = approvalSigningBytes({ tool_id: "x", action: "a", parameters_hash: "0".repeat(64), tenant_id: "t", person_id: "q", approver_person_id: "p", approving_device_id: "d", issued_at: payload.issued_at, expires_at: payload.expires_at, nonce: payload.nonce });
    expect(v1Bytes.toString("utf8").startsWith("{")).toBe(true);
    expect(approvalV2SigningBytes(payload).toString("utf8").startsWith(`${APPROVAL_V2_SIGNING_DOMAIN}\n`)).toBe(true);
    expect(approvalV2SigningBytes(payload).equals(v1Bytes)).toBe(false);
  });

  it("en v1-signatur verifiserer aldri som v2 (og omvendt) selv når feltene er de samme", () => {
    const v1Fields = { tool_id: "x", action: "a", parameters_hash: "0".repeat(64), tenant_id: "t", person_id: "q", approver_person_id: "p", approving_device_id: "d", issued_at: payload.issued_at, expires_at: payload.expires_at, nonce: payload.nonce };
    const v1Signature = sign(null, approvalSigningBytes(v1Fields), keys.privateKey);
    expect(verify(null, approvalSigningBytes(v1Fields), keys.publicKey, v1Signature)).toBe(true);
    expect(verify(null, approvalV2SigningBytes(payload), keys.publicKey, v1Signature)).toBe(false);
    const v2Signature = sign(null, approvalV2SigningBytes(payload), keys.privateKey);
    expect(verify(null, approvalV2SigningBytes(payload), keys.publicKey, v2Signature)).toBe(true);
    expect(verify(null, approvalSigningBytes(v1Fields), keys.publicKey, v2Signature)).toBe(false);
  });

  it("hvert felt i nyttelasten er med i de signerte bytene: å endre ETT felt gir andre bytes og en ugyldig signatur", () => {
    const base = approvalV2SigningBytes(payload);
    const changes: Array<[keyof ApprovalV2Payload, unknown]> = [
      ["tool_id", "y"], ["action", "b"], ["parameters_hash", "2".repeat(64)], ["request_digest", "3".repeat(64)], ["tenant_id", "t2"], ["person_id", "q2"], ["approver_person_id", "p2"],
      ["approving_device_id", "d2"], ["policy_version", 5], ["amount", 101], ["currency", "SEK"], ["target", "tgt2"],
      ["second_device_evidence", { kind: "second_device_signature", device_id: "d2", signed_at: payload.issued_at, signature: "c2ln" }],
      ["issued_at", "2026-01-01T00:00:01.000Z"], ["expires_at", "2026-01-01T00:01:01.000Z"], ["nonce", "n-0123456789abcdeg"]
    ];
    expect(changes.length).toBe(Object.keys(payload).length - 1); // alle felt unntatt contract_version (literal)
    const signature = sign(null, base, keys.privateKey);
    for (const [field, value] of changes) {
      const changed = approvalV2SigningBytes({ ...payload, [field]: value } as ApprovalV2Payload);
      expect(changed.equals(base), String(field)).toBe(false);
      expect(verify(null, changed, keys.publicKey, signature), String(field)).toBe(false);
    }
  });

  it("null er en verdi (ikke fravær): amount/currency/target/second_device_evidence = null gir en annen byte-streng enn en verdi", () => {
    const empty = approvalV2SigningBytes({ ...payload, amount: null, currency: null, target: null }).toString("utf8");
    expect(empty).toContain('"amount":null');
    expect(empty).toContain('"currency":null');
    expect(empty).toContain('"target":null');
    expect(empty).toContain('"second_device_evidence":null');
  });

  it("den andre enhetens bytes har et eget domene og dekker ikke beviset selv; hovedsignaturen dekker beviset", () => {
    const evidence = { kind: "second_device_signature" as const, device_id: "dev-2", signed_at: payload.issued_at, signature: "c2ln" };
    const withEvidence: ApprovalV2Payload = { ...payload, second_device_evidence: evidence };
    expect(APPROVAL_V2_SECOND_DEVICE_DOMAIN).not.toBe(APPROVAL_V2_SIGNING_DOMAIN);
    expect(approvalV2SecondDeviceBytes(withEvidence).toString("utf8").startsWith(`${APPROVAL_V2_SECOND_DEVICE_DOMAIN}\n`)).toBe(true);
    // den andre enhetens bytes er de samme med og uten beviset (den signerer FØR beviset finnes)
    expect(approvalV2SecondDeviceBytes(withEvidence).equals(approvalV2SecondDeviceBytes(payload))).toBe(true);
    // hovedbytene er ulike: beviset kan ikke strippes
    expect(approvalV2SigningBytes(withEvidence).equals(approvalV2SigningBytes(payload))).toBe(false);
    // den andre enhetens signatur kan aldri brukes som hovedsignatur
    const second = sign(null, approvalV2SecondDeviceBytes(payload), other.privateKey);
    expect(verify(null, approvalV2SigningBytes(payload), other.publicKey, second)).toBe(false);
  });

  it("signApprovalV2: signaturen verifiserer mot approvalV2SigningBytes, og approvalV2PayloadOf fjerner kun signaturen", () => {
    const approval = signed();
    expect(verify(null, approvalV2SigningBytes(approvalV2PayloadOf(approval)), keys.publicKey, Buffer.from(approval.signature, "base64"))).toBe(true);
    expect(Object.hasOwn(approvalV2PayloadOf(approval), "signature")).toBe(false);
    expect(Object.keys(approvalV2PayloadOf(approval)).length).toBe(Object.keys(approval).length - 1);
  });
});

describe("E: request_digest er SAMME digest som WP-T1 (ÉN binding) og parameters_hash som v1", () => {
  it("request_digest === requestDigest(...) fra T1 for samme forespørsel; parameters_hash === hashApprovalParameters", () => {
    const approval = signed();
    expect(approval.request_digest).toBe(requestDigest({ tool_id: "finance", action: "submit_payment_intent", parameters: baseInput.parameters, tenant_id: "tenant-a", person_id: "person-1" }));
    expect(approval.parameters_hash).toBe(hashApprovalParameters(baseInput.parameters));
  });

  it("idempotency_key er utelatt fra request_digest (T1-regelen) men IKKE fra parameters_hash (v1-regelen)", () => {
    const withKey = signed({ parameters: { ...baseInput.parameters, idempotency_key: "k-1" } });
    const without = signed();
    expect(withKey.request_digest).toBe(without.request_digest);
    expect(withKey.parameters_hash).not.toBe(without.parameters_hash);
  });

  it("exclude_parameters (per-definisjon) påvirker request_digest, og digesten binder verktøy, handling, tenant og person", () => {
    const parameters = { ...baseInput.parameters, value: "hemmelig-testverdi" };
    expect(signed({ parameters, exclude_parameters: ["value"] }).request_digest).toBe(requestDigest({ tool_id: "finance", action: "submit_payment_intent", parameters, tenant_id: "tenant-a", person_id: "person-1", exclude_parameters: ["value"] }));
    expect(signed({ parameters }).request_digest).not.toBe(signed({ parameters, exclude_parameters: ["value"] }).request_digest);
    const base = signed().request_digest;
    expect(signed({ tool_id: "finance2" }).request_digest).not.toBe(base);
    expect(signed({ action: "other" }).request_digest).not.toBe(base);
    expect(signed({ tenant_id: "tenant-b" }).request_digest).not.toBe(base);
    expect(signed({ person_id: "person-2" }).request_digest).not.toBe(base);
  });
});

describe("F: lukket ekstraktor for beløp/valuta/mål (aldri fra klientens påstand)", () => {
  const FINANCE = ["finance.submit_payment_intent", "finance_stripe.submit_refund", "finance_vipps.submit_capture", "finance_vipps.submit_refund"];
  const good = { expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: HEX_B } as Record<string, JsonValue>;

  it("de fire pengehandlingene og kun de (pluss de reserverte kryss-enhet-handlingene) har en regel", () => {
    expect(Object.keys(APPROVAL_BINDING_RULES).sort()).toEqual([...FINANCE, ...PC1_CROSS_ENTITY_ACTIONS].sort());
    for (const key of FINANCE) expect(approvalBindingRule(key.split(".")[0] as string, key.split(".")[1] as string)?.kind, key).toBe("spend");
    for (const key of PC1_CROSS_ENTITY_ACTIONS) expect(approvalBindingRule(key.split(".")[0] as string, key.split(".")[1] as string)?.kind, key).toBe("cross_entity");
  });

  it("ukjent handling og prototype-navn har ingen regel (ingen arvede egenskaper)", () => {
    expect(approvalBindingRule("finance", "get_balance")).toBeUndefined();
    expect(approvalBindingRule("constructor", "toString")).toBeUndefined();
    expect(approvalBindingRule("__proto__", "x")).toBeUndefined();
    expect(approvalBindingRule("", "")).toBeUndefined();
  });

  it("finans: beløp (positivt heltall ≤ tak), valuta (ISO) og mottaker (hex64) utledes av parametrene", () => {
    for (const key of FINANCE) {
      const [tool, action] = key.split(".") as [string, string];
      expect(approvalBindingRule(tool, action)?.extract(good), key).toEqual({ amount: 12_500, currency: "NOK", target: HEX_B });
    }
  });

  it("finans: hver avvikende parameter gir null (fail closed)", () => {
    const rule = approvalBindingRule("finance", "submit_payment_intent");
    const bad = (patch: Record<string, unknown>): unknown => rule?.extract({ ...good, ...patch } as Record<string, JsonValue>);
    for (const amount of [0, -5, 1.5, "100", null, true, Number.NaN, APPROVAL_FINANCE_MAX_AMOUNT + 1, Number.MAX_SAFE_INTEGER + 1]) expect(bad({ expected_amount_ore: amount }), `beløp ${String(amount)}`).toBeNull();
    expect(bad({ expected_amount_ore: APPROVAL_FINANCE_MAX_AMOUNT })).toEqual({ amount: APPROVAL_FINANCE_MAX_AMOUNT, currency: "NOK", target: HEX_B });
    for (const currency of ["nok", "NO", "NOKK", 5, null, ""]) expect(bad({ expected_currency: currency }), `valuta ${String(currency)}`).toBeNull();
    for (const recipient of ["", "A".repeat(64), "a".repeat(63), "a".repeat(65), 5, null, `${"a".repeat(63)}g`]) expect(bad({ expected_recipient: recipient }), `mottaker ${String(recipient)}`).toBeNull();
    for (const missing of ["expected_amount_ore", "expected_currency", "expected_recipient"]) {
      const partial: Record<string, JsonValue> = { ...good };
      delete partial[missing];
      expect(rule?.extract(partial), `uten ${missing}`).toBeNull();
    }
  });

  it("finans: en arvet egenskap teller ikke (kun egne nøkler)", () => {
    const rule = approvalBindingRule("finance", "submit_payment_intent");
    const inherited = Object.create(good) as Record<string, JsonValue>;
    expect(rule?.extract(inherited)).toBeNull();
  });

  it("taket for finans-beløp er det samme som finans-kjeden (10 mrd. i hovedenhet i minste enhet)", () => {
    expect(APPROVAL_FINANCE_MAX_AMOUNT).toBe(1_000_000_000_000);
  });
});

describe("G: PC-1 (juridisk-enhet-grensen) er deterministisk og fail closed", () => {
  const params = (p: Record<string, unknown>): Record<string, JsonValue> => p as Record<string, JsonValue>;
  const assess = (tool: string, action: string, parameters: Record<string, unknown>, extra?: Array<{ tool_id: string; action: string }>) =>
    assessCrossEntity({ tool_id: tool, action, parameters: params(parameters), identity_tenant_id: "tenant-a", ...(extra !== undefined ? { extra_actions: extra } : {}) });

  it("en vanlig handling uten mål-tenant-nøkkel er `none`", () => {
    expect(assess("notes", "create", { title: "x" })).toEqual({ kind: "none" });
    expect(assess("finance", "submit_payment_intent", { payment_intent_id: "pi-1" })).toEqual({ kind: "none" });
  });

  it("mål-tenanten er identitetens egen på en ikke-listet handling: `none` (ingenting krysses)", () => {
    for (const key of PC1_TARGET_TENANT_KEYS) expect(assess("notes", "create", { [key]: "tenant-a" }), key).toEqual({ kind: "none" });
  });

  it("en ikke-listet handling som peker på en ANNEN tenant er DENY `cross_entity_not_listed` (alle fem nøkler)", () => {
    expect(PC1_TARGET_TENANT_KEYS.length).toBe(5);
    for (const key of PC1_TARGET_TENANT_KEYS) expect(assess("notes", "create", { [key]: "tenant-b" }), key).toEqual({ kind: "deny", code: "cross_entity_not_listed" });
  });

  it("en listet handling med en annen mål-tenant er kryss-enhet, bindingen er mål-tenanten (+ valgfritt beløp)", () => {
    for (const key of PC1_CROSS_ENTITY_ACTIONS) {
      const [tool, action] = key.split(".") as [string, string];
      expect(assess(tool, action, { target_tenant_id: "tenant-b" }), key).toEqual({ kind: "cross_entity", target_tenant_id: "tenant-b", binding: { amount: null, currency: null, target: "tenant-b" } });
    }
    expect(assess("finance", "transfer_between_entities", { destination_tenant_id: "tenant-b", amount_minor: 5_000, currency: "NOK" })).toEqual({
      kind: "cross_entity", target_tenant_id: "tenant-b", binding: { amount: 5_000, currency: "NOK", target: "tenant-b" }
    });
  });

  it("en listet handling uten mål-tenant er DENY `cross_entity_target_missing`; med identitetens egen tenant er den DENY `cross_entity_target_invalid`", () => {
    expect(assess("finance", "transfer_between_entities", { amount_minor: 5 })).toEqual({ kind: "deny", code: "cross_entity_target_missing" });
    expect(assess("finance", "transfer_between_entities", { target_tenant_id: "tenant-a" })).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
  });

  it("ugyldige mål-tenant-verdier (tall, tom, store bokstaver, mellomrom, NUL, for lang, null) er `cross_entity_target_invalid` for ALLE handlinger", () => {
    const invalid = [5, "", "TENANT-B", "tenant b", "tenant-b\u0000", "x".repeat(70), null, true, ["tenant-b"], { a: 1 }];
    for (const value of invalid) {
      expect(assess("notes", "create", { target_tenant_id: value }), JSON.stringify(value)).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
      expect(assess("finance", "transfer_between_entities", { target_tenant_id: value }), JSON.stringify(value)).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
    }
  });

  it("to nøkler som peker på ulike tenants er tvetydig (DENY), på samme tenant er greit", () => {
    expect(assess("finance", "transfer_between_entities", { target_tenant_id: "tenant-b", to_tenant_id: "tenant-c" })).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
    expect(assess("notes", "create", { target_tenant_id: "tenant-b", to_tenant_id: "tenant-c" })).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
    expect(assess("finance", "transfer_between_entities", { target_tenant_id: "tenant-b", to_tenant_id: "tenant-b" }).kind).toBe("cross_entity");
  });

  it("kryss-enhet-beløp: beløp og valuta kommer sammen og må være gyldige; ellers DENY", () => {
    for (const patch of [{ amount_minor: 5 }, { currency: "NOK" }, { amount_minor: 0, currency: "NOK" }, { amount_minor: 1.5, currency: "NOK" }, { amount_minor: 5, currency: "nok" }, { amount_minor: "5", currency: "NOK" }]) {
      expect(assess("finance", "transfer_between_entities", { target_tenant_id: "tenant-b", ...patch }), JSON.stringify(patch)).toEqual({ kind: "deny", code: "cross_entity_target_invalid" });
    }
  });

  it("policyens utvidelse gjør en ellers ukjent handling til en kryss-enhet-handling (kun additivt)", () => {
    const extra = [{ tool_id: "docs", action: "send_to_partner" }];
    expect(assess("docs", "send_to_partner", { target_tenant_id: "tenant-b" }, extra).kind).toBe("cross_entity");
    expect(assess("docs", "send_to_partner", { target_tenant_id: "tenant-b" })).toEqual({ kind: "deny", code: "cross_entity_not_listed" });
    expect(assess("docs", "send_to_partner", {}, extra)).toEqual({ kind: "deny", code: "cross_entity_target_missing" });
    // utvidelsen innskrenker aldri den lukkede listen
    expect(assess("finance", "transfer_between_entities", { target_tenant_id: "tenant-b" }, extra).kind).toBe("cross_entity");
  });

  it("kun egne egenskaper telles (en arvet mål-tenant-nøkkel er ingen erklæring)", () => {
    const inherited = Object.create({ target_tenant_id: "tenant-b" }) as Record<string, JsonValue>;
    expect(assessCrossEntity({ tool_id: "notes", action: "create", parameters: inherited, identity_tenant_id: "tenant-a" })).toEqual({ kind: "none" });
  });

  it("kryss-enhet-ekstraktoren (direkte): to mål-nøkler som peker på ULIKE tenants gir ingen binding, samme tenant i to nøkler er ett mål", () => {
    const rule = approvalBindingRule("memory", "copy_to_tenant");
    expect(rule?.kind).toBe("cross_entity");
    expect(rule?.extract({ target_tenant_id: "tenant-b", destination_tenant_id: "tenant-c" })).toBeNull();
    expect(rule?.extract({ target_tenant_id: "tenant-b", to_tenant_id: "tenant-b" })).toEqual({ amount: null, currency: null, target: "tenant-b" });
    expect(rule?.extract({ target_tenant_id: "tenant-b" })).toEqual({ amount: null, currency: null, target: "tenant-b" });
    expect(rule?.extract({})).toBeNull();
  });

  it("den lukkede listen er stabil og utvides kun bevisst (6 reserverte navn)", () => {
    expect([...PC1_CROSS_ENTITY_ACTIONS]).toEqual([
      "finance.transfer_between_entities", "finance.submit_intercompany_payment", "memory.copy_to_tenant", "memory.move_to_tenant", "data.export_to_tenant", "data.share_with_tenant"
    ]);
    expect([...PC1_TARGET_TENANT_KEYS]).toEqual(["target_tenant_id", "destination_tenant_id", "counterparty_tenant_id", "to_tenant_id", "recipient_tenant_id"]);
  });
});

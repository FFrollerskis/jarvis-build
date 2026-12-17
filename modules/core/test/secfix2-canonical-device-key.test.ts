import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDeviceProofMessage, deviceKeyDigestFromPem, signDeviceProof } from "@jarvis/contracts";
import {
  DEVICE_KEY_PEM_MAX_LENGTH, DeviceEnrollmentService, DeviceService, InvalidDeviceKeyError, SessionGrantService, UnsupportedDeviceKeyError,
  canonicalDeviceKeyPem, createEnrollmentTicket, createPool, fingerprintPem, runMigrations, withTenantTransaction
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX2 (fiksrunde 1, F3): enhetsnøkkelen lagres og regnes om i EN kanonisk form (SPKI, `-----BEGIN PUBLIC KEY-----`, ett linjeskift på slutten), uansett hvordan klienten skrev PEM-teksten. Lagringsavtrykket
 * (`fingerprintPem`, SHA-256 av teksten) er dermed ikke lenger avhengig av skrivemåten, og en tilbakekalt nøkkel kan ikke rulles inn igjen i en annen skrivemåte. Innrullering avviser alt som ikke er nøyaktig én
 * offentlig-nøkkel-blokk (privat nøkkel, flere blokker, tekst rundt, kontrolltegn, uvanlig lengde) med `invalid_public_key` før noe skrives eller noen billett brukes. Rader lagret i en eldre skrivemåte beholdes uendret
 * (ingen migrasjon): tilbakekallingsoppslaget sjekker både den kanoniske og den rå formen.
 * Ekte embedded Postgres, ekte RLS (app-rolle), ekte Ed25519.
 */
const TENANT = "tenant-ckey";
const PERSON = "person-ckey";
const HEADER = "-----BEGIN PUBLIC KEY-----";
const FOOTER = "-----END PUBLIC KEY-----";
/** Kontrolltegn bygges ved kjøring (ingen escape-sekvenser i kilden). */
const NUL = String.fromCharCode(0);
const CTRL_SOH = String.fromCharCode(1);
const DEL = String.fromCharCode(0x7f);
/** Blanke i ASCII som `\s` (og dermed kropps-mønsteret) ellers ville godtatt og kanoniseringen fjernet (vertikal tabulator og sideskift). */
const VT = String.fromCharCode(0x0b);
const FF = String.fromCharCode(0x0c);
/** Blanke utenfor ASCII som `trim()` og `\s` ellers godtar. */
const NBSP = String.fromCharCode(0xa0);
const BOM = String.fromCharCode(0xfeff);
const LINE_SEPARATOR = String.fromCharCode(0x2028);

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let devices: DeviceService;
let service: DeviceEnrollmentService;
let counter = 0;

const fresh = (prefix: string): string => `${prefix}-${++counter}`;
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const newKey = (): ReturnType<typeof generateKeyPairSync> => generateKeyPairSync("ed25519");
/** Selve base64-kroppen (Ed25519 SPKI er 44 byte, altså én linje) av en kanonisk PEM. */
const bodyOf = (canonical: string): string => canonical.split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join("");

/** Skrivemåter av SAMME nøkkel som klienter og verktøy faktisk kan produsere (alle skal gi samme kanoniske tekst). */
function spellings(canonical: string): Array<[string, string]> {
  const body = bodyOf(canonical);
  return [
    ["CRLF-linjeskift", canonical.replace(/\n/g, "\r\n")],
    ["uten avsluttende linjeskift", canonical.trimEnd()],
    ["ekstra blanke linjer rundt", `\n\n${canonical}\n\n`],
    ["mellomrom og tabulator rundt", `  \t${canonical.trimEnd()}  \t`],
    ["kroppen brutt i 16-tegns linjer", `${HEADER}\n${(body.match(/.{1,16}/g) ?? []).join("\n")}\n${FOOTER}\n`],
    ["kroppen på én linje med CRLF og uten sluttlinjeskift", `${HEADER}\r\n${body}\r\n${FOOTER}`]
  ];
}

async function addDevice(deviceId: string, key: ReturnType<typeof generateKeyPairSync>, storedText?: string): Promise<void> {
  await adminPool.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web_browser', $4, 'web_browser', 'trusted_provisioning')",
    [deviceId, TENANT, PERSON, storedText ?? pemOf(key)]
  );
}
const storedPem = async (deviceId: string): Promise<string | null | undefined> =>
  (await adminPool.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId])).rows[0]?.public_key_pem;
const rowCount = async (deviceId: string): Promise<number> =>
  (await adminPool.query("SELECT count(*)::int AS n FROM devices WHERE device_id = $1", [deviceId])).rows[0].n;
const audits = async (deviceId: string, type: string): Promise<Array<{ reason: string | null; payload: Record<string, unknown> }>> =>
  (await adminPool.query("SELECT reason, payload FROM audit_events WHERE device_id = $1 AND type = $2 ORDER BY audit_id", [deviceId, type])).rows;
const ledger = async (): Promise<string[]> =>
  (await adminPool.query("SELECT key_fingerprint FROM revoked_device_keys WHERE tenant_id = $1", [TENANT])).rows.map((r: { key_fingerprint: string }) => r.key_fingerprint);

/** Innrullerer `deviceId` med en ENGANGSBILLETT (eierens vei) og nøkkelteksten gitt ordrett. */
async function ticketEnroll(deviceId: string, publicKeyPem: string): Promise<Awaited<ReturnType<DeviceEnrollmentService["enroll"]>>> {
  const ticket = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: deviceId, device_kind: "web_browser" });
  return service.enroll({ tenant_id: TENANT, person_id: PERSON, device: { device_id: deviceId, public_key_pem: publicKeyPem }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
}
const revoke = (deviceId: string): Promise<boolean> =>
  withTenantTransaction(appPool, TENANT, (client) => devices.revokeDeviceKeyOn(client, { tenant_id: TENANT, device_id: deviceId }, "tapt"));

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ckey-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ckey LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_ckey");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'CKEY', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'CKEY Person');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}', '${TENANT}');`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ckey", password: "pw2" });
  devices = new DeviceService(appPool);
  service = new DeviceEnrollmentService({ pool: appPool, devices, grants: new SessionGrantService(appPool), channelBindingMode: "observe" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("canonicalDeviceKeyPem: én kanonisk tekst per nøkkel", () => {
  it("en kanonisk PEM (slik Node og nettleseren skriver den) er sin egen kanoniske form", () => {
    const canonical = pemOf(newKey());
    expect(canonicalDeviceKeyPem(canonical)).toBe(canonical);
    expect(canonical.startsWith(`${HEADER}\n`)).toBe(true);
    expect(canonical.endsWith(`\n${FOOTER}\n`)).toBe(true);
  });

  it.each(spellings(pemOf(newKey())).map(([name]) => name))("skrivemåten «%s» gir den kanoniske teksten", (name) => {
    const key = newKey();
    const canonical = pemOf(key);
    const variant = spellings(canonical).find(([n]) => n === name)?.[1] as string;
    expect(variant).not.toBe(canonical);
    expect(canonicalDeviceKeyPem(variant)).toBe(canonical);
    // Samme nøkkel gir da samme lagringsavtrykk, uansett skrivemåte.
    expect(fingerprintPem(canonicalDeviceKeyPem(variant))).toBe(fingerprintPem(canonical));
  });

  it.each([
    ["en tom streng", ""],
    ["bare blanke", "  \n\t \n"],
    ["bare toppteksten", HEADER],
    ["en kropp uten bunntekst", `${HEADER}\n${bodyOf(pemOf(newKey()))}\n`],
    ["feil etikett (sertifikat)", `-----BEGIN CERTIFICATE-----\n${bodyOf(pemOf(newKey()))}\n-----END CERTIFICATE-----\n`],
    ["feil etikett (RSA-spesifikk)", `-----BEGIN RSA PUBLIC KEY-----\n${bodyOf(pemOf(newKey()))}\n-----END RSA PUBLIC KEY-----\n`],
    ["en PRIVAT Ed25519-nøkkel (PKCS#8)", newKey().privateKey.export({ type: "pkcs8", format: "pem" }).toString()],
    ["en offentlig blokk etterfulgt av en privat", `${pemOf(newKey())}${newKey().privateKey.export({ type: "pkcs8", format: "pem" }).toString()}`],
    ["to offentlige blokker", `${pemOf(newKey())}${pemOf(newKey())}`],
    ["tekst etter bunnteksten", `${pemOf(newKey())}vedlegg\n`],
    ["en kommentar før toppteksten", `# kommentar\n${pemOf(newKey())}`],
    ["PEM-hoder i blokken", `${HEADER}\nProc-Type: 4,ENCRYPTED\n${bodyOf(pemOf(newKey()))}\n${FOOTER}\n`],
    ["en NUL-byte etter bunnteksten", `${pemOf(newKey())}${NUL}`],
    ["en NUL-byte inne i kroppen", pemOf(newKey()).replace("\n-----END", `${NUL}\n-----END`)],
    ["et kontrolltegn (0x01) i kroppen", pemOf(newKey()).replace("\n-----END", `${CTRL_SOH}\n-----END`)],
    ["DEL (0x7f) i kroppen", pemOf(newKey()).replace("\n-----END", `${DEL}\n-----END`)],
    ["en vertikal tabulator (VT, 0x0b) i kroppen", pemOf(newKey()).replace("\n-----END", `${VT}\n-----END`)],
    ["et sideskift (FF, 0x0c) i kroppen", pemOf(newKey()).replace("\n-----END", `${FF}\n-----END`)],
    ["en vertikal tabulator (VT) foran blokken", `${VT}${pemOf(newKey())}`],
    ["et sideskift (FF) foran blokken", `${FF}${pemOf(newKey())}`],
    ["et ikke-ASCII-tegn i kroppen", pemOf(newKey()).replace("\n-----END", "æ\n-----END")],
    ["en hard blank (NBSP) foran blokken", `${NBSP}${pemOf(newKey())}`],
    ["en byterekkefølgemerke-blank (U+FEFF) foran blokken", `${BOM}${pemOf(newKey())}`],
    ["en linjeseparator (U+2028) i kroppen", pemOf(newKey()).replace("\n-----END", `${LINE_SEPARATOR}\n-----END`)],
    ["toppteksten erstattet av like mange vilkårlige tegn", `${"A".repeat(HEADER.length)}\n${bodyOf(pemOf(newKey()))}\n${FOOTER}\n`],
    ["bunnteksten erstattet av like mange vilkårlige tegn", `${HEADER}\n${bodyOf(pemOf(newKey()))}\n${"B".repeat(FOOTER.length)}\n`],
    ["et ugyldig tegn midt i en ellers gyldig kropp (Node-dekoderen hopper over det)", (() => { const b = bodyOf(pemOf(newKey())); return `${HEADER}\n${b.slice(0, 10)}*${b.slice(10)}\n${FOOTER}\n`; })()],
    ["ugyldige base64-tegn", `${HEADER}\n!!!!!!!!!!!!!!!!!!!!!!!!\n${FOOTER}\n`],
    ["gyldig base64 som ikke er en nøkkel", `${HEADER}\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n${FOOTER}\n`],
    ["en avkortet nøkkel", `${HEADER}\n${bodyOf(pemOf(newKey())).slice(0, 40)}\n${FOOTER}\n`],
    ["en gyldig nøkkel med en ekstra byte etter seg", `${HEADER}\n${Buffer.concat([createPublicKey(pemOf(newKey())).export({ type: "spki", format: "der" }), Buffer.from([0])]).toString("base64")}\n${FOOTER}\n`]
  ])("avvises med InvalidDeviceKeyError: %s", (_name, input) => {
    expect(() => canonicalDeviceKeyPem(input)).toThrow(InvalidDeviceKeyError);
  });

  it("lengdegrensen: nøyaktig grensen er greit (utfylt med blanke), én over avvises", () => {
    const canonical = pemOf(newKey());
    const atLimit = canonical.trimEnd() + " ".repeat(DEVICE_KEY_PEM_MAX_LENGTH - canonical.trimEnd().length);
    expect(atLimit).toHaveLength(DEVICE_KEY_PEM_MAX_LENGTH);
    expect(canonicalDeviceKeyPem(atLimit)).toBe(canonical);
    expect(() => canonicalDeviceKeyPem(`${atLimit} `)).toThrow(InvalidDeviceKeyError);
    expect(() => canonicalDeviceKeyPem(" ".repeat(DEVICE_KEY_PEM_MAX_LENGTH * 50))).toThrow(InvalidDeviceKeyError);
  });

  it.each([
    ["RSA", () => generateKeyPairSync("rsa", { modulusLength: 2048 }), "rsa"],
    ["X25519", () => generateKeyPairSync("x25519"), "x25519"],
    ["Ed448", () => generateKeyPairSync("ed448"), "ed448"],
    ["EC P-256", () => generateKeyPairSync("ec", { namedCurve: "P-256" }), "ec"]
  ] as const)("en gyldig offentlig nøkkel av en annen type (%s) gir UnsupportedDeviceKeyError", (_name, make, keyType) => {
    let thrown: unknown;
    try { canonicalDeviceKeyPem(pemOf(make())); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(UnsupportedDeviceKeyError);
    expect((thrown as UnsupportedDeviceKeyError).keyType).toBe(keyType);
  });
});

describe("innrullering lagrer og avtrykker den kanoniske nøkkelen", () => {
  it("hver skrivemåte lagres som den kanoniske teksten, og revisjonens avtrykk er det samme for alle", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const fingerprints = new Set<string>();
    for (const [name, text] of spellings(canonical)) {
      const id = fresh("dev-ck-spell");
      const result = await ticketEnroll(id, text);
      expect(result, name).toMatchObject({ ok: true, device_id: id, rotated: false });
      expect(await storedPem(id), name).toBe(canonical);
      const payload = (await audits(id, "device.enrolled")).at(-1)?.payload ?? {};
      expect(payload["new_key_fingerprint"], name).toBe(fingerprintPem(canonical));
      fingerprints.add(String(payload["new_key_fingerprint"]));
    }
    expect([...fingerprints]).toEqual([fingerprintPem(canonical)]);
  });

  it("re-nøkling med eierens billett til samme nøkkel i en annen skrivemåte: gammelt og nytt avtrykk er like, aldri nøkkelmaterialet i revisjonen", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const id = fresh("dev-ck-rekey");
    expect((await ticketEnroll(id, spellings(canonical)[0]?.[1] as string)).ok).toBe(true);
    const second = await ticketEnroll(id, spellings(canonical)[1]?.[1] as string);
    expect(second).toMatchObject({ ok: true, device_id: id, rotated: true });
    const payload = (await audits(id, "device.enrolled")).at(-1)?.payload ?? {};
    expect(payload["previous_key_fingerprint"]).toBe(fingerprintPem(canonical));
    expect(payload["new_key_fingerprint"]).toBe(fingerprintPem(canonical));
    const everything = JSON.stringify([...(await audits(id, "device.enrolled")), ...(await audits(id, "device.registered"))]);
    expect(everything).not.toContain("BEGIN PUBLIC KEY");
    expect(everything).not.toContain(bodyOf(canonical));
  });

  it("avslaget (re-nøkling med et enhetsbevis) reviderer avtrykket av den KANONISKE nøkkelen som ble forsøkt, uansett skrivemåte, og raden står uendret", async () => {
    const authorizingKey = newKey();
    const authorizingId = fresh("dev-ck-auth");
    await addDevice(authorizingId, authorizingKey);
    const targetKey = newKey();
    const targetId = fresh("dev-ck-target");
    await addDevice(targetId, targetKey);
    const attempted = pemOf(newKey());
    const crlf = spellings(attempted)[0]?.[1] as string;
    expect(fingerprintPem(crlf)).not.toBe(fingerprintPem(attempted));
    const challenge = devices.issueChallenge(authorizingId, "enroll");
    const signature = signDeviceProof(authorizingKey.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(attempted) });
    const result = await service.enroll({
      tenant_id: TENANT, person_id: PERSON, device: { device_id: targetId, public_key_pem: crlf },
      enrollment: { kind: "device_proof", authorizing_device_id: authorizingId, challenge, signature }
    });
    expect(result).toMatchObject({ ok: false, reason: "enrollment_ticket_required" });
    const denial = (await audits(targetId, "device.enrollment_denied")).at(-1);
    expect(denial?.payload["attempted_key_fingerprint"]).toBe(fingerprintPem(attempted));
    expect(await storedPem(targetId)).toBe(pemOf(targetKey));
  });

  it("registerDeviceTrusted lagrer også den kanoniske teksten, og avviser en privat nøkkel", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const id = fresh("dev-ck-trusted");
    await devices.registerDeviceTrusted({ tenant_id: TENANT, person_id: PERSON } as never, { device_id: id, kind: "web_browser", public_key_pem: spellings(canonical)[0]?.[1] as string });
    expect(await storedPem(id)).toBe(canonical);
    const privateId = fresh("dev-ck-trusted-priv");
    await expect(devices.registerDeviceTrusted({ tenant_id: TENANT, person_id: PERSON } as never, { device_id: privateId, kind: "web_browser", public_key_pem: newKey().privateKey.export({ type: "pkcs8", format: "pem" }).toString() }))
      .rejects.toBeInstanceOf(InvalidDeviceKeyError);
    expect(await rowCount(privateId)).toBe(0);
  });
});

describe("ugyldig nøkkeltekst gir invalid_public_key (400 på ruten), aldri en 500, og ingenting lagres", () => {
  const hostile: Array<[string, () => string]> = [
    ["en NUL-byte etter bunnteksten", () => `${pemOf(newKey())}${NUL}`],
    ["en NUL-byte inne i kroppen", () => pemOf(newKey()).replace("\n-----END", `${NUL}\n-----END`)],
    ["en privat Ed25519-nøkkel", () => newKey().privateKey.export({ type: "pkcs8", format: "pem" }).toString()],
    ["to blokker", () => `${pemOf(newKey())}${pemOf(newKey())}`],
    ["tekst rundt blokken", () => `kommentar\n${pemOf(newKey())}vedlegg`],
    ["en uvanlig lang tekst", () => `${pemOf(newKey())}${" ".repeat(DEVICE_KEY_PEM_MAX_LENGTH)}`]
  ];

  it.each(hostile)("%s", async (_name, make) => {
    const id = fresh("dev-ck-hostile");
    const text = make();
    const ticket = await createEnrollmentTicket(adminPool, { tenant_id: TENANT, person_id: PERSON, device_id: id, device_kind: "web_browser" });
    const request = (publicKeyPem: string): unknown => ({
      tenant_id: TENANT, person_id: PERSON, device: { device_id: id, public_key_pem: publicKeyPem }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket }
    });
    expect(await service.enroll(request(text))).toEqual({ ok: false, reason: "invalid_public_key" });
    expect(await rowCount(id)).toBe(0);
    // Avvist FØR billetten brukes: den samme billetten innrullerer fortsatt en gyldig nøkkel.
    const good = newKey();
    expect(await service.enroll(request(pemOf(good)))).toMatchObject({ ok: true, device_id: id });
    expect(await storedPem(id)).toBe(pemOf(good));
    // Ingen privat nøkkel (eller annet nøkkelmateriale) havnet noe sted i revisjonen.
    const trail = JSON.stringify((await adminPool.query("SELECT type, reason, payload FROM audit_events WHERE device_id = $1", [id])).rows);
    expect(trail).not.toContain("PRIVATE KEY");
  });
});

describe("en tilbakekalt nøkkel kan ikke rulles inn igjen i en annen skrivemåte", () => {
  it("kontroll: samme tekst gir key_revoked", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const id = fresh("dev-ck-rev-same");
    expect((await ticketEnroll(id, canonical)).ok).toBe(true);
    expect(await revoke(id)).toBe(true);
    const again = fresh("dev-ck-rev-same-new");
    expect(await ticketEnroll(again, canonical)).toEqual({ ok: false, reason: "key_revoked" });
    expect(await rowCount(again)).toBe(0);
  });

  it("hver annen skrivemåte av den tilbakekalte nøkkelen gir også key_revoked, og ingen rad opprettes", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const id = fresh("dev-ck-rev");
    expect((await ticketEnroll(id, canonical)).ok).toBe(true);
    expect(await revoke(id)).toBe(true);
    for (const [name, text] of spellings(canonical)) {
      const again = fresh("dev-ck-rev-new");
      expect(await ticketEnroll(again, text), name).toEqual({ ok: false, reason: "key_revoked" });
      expect(await rowCount(again), name).toBe(0);
    }
  });

  it("tilbakekalling av en rad lagret i en eldre skrivemåte lagrer BÅDE det rå og det kanoniske avtrykket", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const legacy = spellings(canonical)[0]?.[1] as string; // CRLF, slik en eldre klient kan ha skrevet den
    const id = fresh("dev-ck-legacy-rev");
    await addDevice(id, key, legacy);
    expect(fingerprintPem(legacy)).not.toBe(fingerprintPem(canonical));
    expect(await revoke(id)).toBe(true);
    const recorded = await ledger();
    expect(recorded).toContain(fingerprintPem(legacy));
    expect(recorded).toContain(fingerprintPem(canonical));
    // Raden selv beholder det rå avtrykket (kolonnen brukes av «tilbakekall alt»), ikke det kanoniske.
    expect((await adminPool.query("SELECT revoked_key_fingerprint FROM devices WHERE device_id = $1", [id])).rows[0].revoked_key_fingerprint).toBe(fingerprintPem(legacy));
    const again = fresh("dev-ck-legacy-rev-new");
    expect(await ticketEnroll(again, canonical)).toEqual({ ok: false, reason: "key_revoked" });
    expect(await ticketEnroll(fresh("dev-ck-legacy-rev-new2"), spellings(canonical)[3]?.[1] as string)).toEqual({ ok: false, reason: "key_revoked" });
  });

  it("tilbakekalling av en eldre rad med tekst rundt nøkkelen (som den løse lesingen godtok den gangen) lagrer også det kanoniske avtrykket", async () => {
    const key = newKey();
    const canonical = pemOf(key);
    const legacy = `${canonical}vedlegg fra et eldre verktøy\n`;
    // Den strenge kontrollen nekter en slik tekst for NYE nøkler; en eldre rad kan likevel ha stått slik.
    expect(() => canonicalDeviceKeyPem(legacy)).toThrow(InvalidDeviceKeyError);
    const id = fresh("dev-ck-legacy-text");
    await addDevice(id, key, legacy);
    expect(await revoke(id)).toBe(true);
    const recorded = await ledger();
    expect(recorded).toContain(fingerprintPem(legacy));
    expect(recorded).toContain(fingerprintPem(canonical));
    expect(await ticketEnroll(fresh("dev-ck-legacy-text-new"), canonical)).toEqual({ ok: false, reason: "key_revoked" });
  });

  it("en eldre tilbakekalling (kun det rå avtrykket i ledgeren) blokkerer fortsatt akkurat den skrivemåten, og en kanonisk lagret eldre rad blokkerer alle skrivemåter", async () => {
    // (1) Ledgeren har bare avtrykket av en ikke-kanonisk tekst (slik eldre kode skrev den): samme tekst treffer det rå avtrykket.
    const legacyKey = newKey();
    const legacyText = spellings(pemOf(legacyKey))[1]?.[1] as string;
    await adminPool.query("INSERT INTO revoked_device_keys (tenant_id, key_fingerprint, device_id, reason) VALUES ($1, $2, 'dev-gammel-1', 'tapt')", [TENANT, fingerprintPem(legacyText)]);
    expect(await ticketEnroll(fresh("dev-ck-old-raw"), legacyText)).toEqual({ ok: false, reason: "key_revoked" });
    // (2) Ledgeren har avtrykket av den kanoniske teksten (den vanlige eldre formen): alle skrivemåter treffer.
    const canonicalKey = newKey();
    const canonical = pemOf(canonicalKey);
    await adminPool.query("INSERT INTO revoked_device_keys (tenant_id, key_fingerprint, device_id, reason) VALUES ($1, $2, 'dev-gammel-2', 'tapt')", [TENANT, fingerprintPem(canonical)]);
    for (const [name, text] of spellings(canonical)) {
      expect(await ticketEnroll(fresh("dev-ck-old-canon"), text), name).toEqual({ ok: false, reason: "key_revoked" });
    }
  });
});

describe("rader lagret i en eldre skrivemåte står uendret og virker som før (ingen migrasjon)", () => {
  it("en eldre rad beholder teksten og verifiserer et enhetsbevis; innrullering av andre enheter rører den ikke", async () => {
    const key = newKey();
    const legacy = spellings(pemOf(key))[0]?.[1] as string;
    const id = fresh("dev-ck-legacy");
    await addDevice(id, key, legacy);
    await ticketEnroll(fresh("dev-ck-other"), pemOf(newKey()));
    expect(await storedPem(id)).toBe(legacy);
    const challenge = devices.issueChallenge(id, "session");
    const signature = sign(null, Buffer.from(buildDeviceProofMessage({ purpose: "session", challenge }), "utf8"), key.privateKey).toString("base64");
    // Lagringsavtrykket som beviset gir er det av den RÅ teksten (grants og «tilbakekall alt» sammenligner mot den).
    expect(await devices.verifyChallenge(TENANT, id, challenge, signature, { purpose: "session" }, PERSON)).toBe(fingerprintPem(legacy));
  });

  it("re-nøkling av en eldre rad med eierens billett skriver den kanoniske teksten for den nye nøkkelen", async () => {
    const oldKey = newKey();
    const id = fresh("dev-ck-legacy-rekey");
    await addDevice(id, oldKey, spellings(pemOf(oldKey))[1]?.[1] as string);
    const replacement = newKey();
    expect(await ticketEnroll(id, spellings(pemOf(replacement))[0]?.[1] as string)).toMatchObject({ ok: true, device_id: id, rotated: true });
    expect(await storedPem(id)).toBe(pemOf(replacement));
  });
});

import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeviceEnrollmentService, DeviceService, SessionGrantService, canonicalDeviceKeyPem, type ChannelBindingMode } from "@jarvis/core";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX2 fiksrunde 2 (delta-review 1, M1): `POST /devices/register` med `device_proof` ga en IKKE-autentisert 500 for PEM-skrivemåter som den strenge validatoren (`canonicalDeviceKeyPem`) godtar, men som OpenSSL (`createPublicKey`)
 * avviser: avtrykket som binder beviset til nøkkelen ble regnet av den RÅ teksten FØR beviset ble sjekket. Nå regnes det av den kanoniske teksten. Testen kjører den ekte ruten i ekte `createApiServer` mot den ekte
 * `DeviceEnrollmentService` uten database: et ukjent bevis avslås FØR noe leses fra databasen, og revisjonsraden for avslaget er «beste innsats» (feil svelges), så svaret er 403 `authorizing_device_proof_invalid`
 * for ALLE skrivemåter, aldri 500. Tolv skrivemåter fra reviewerens egen probe (12 x 2 moduser = de 24 røde i den). Per-IP-grensene er hevet fordi testen sender mange forespørsler med vilje.
 */
const TENANT = "tenant-pem";
const PERSON = "person-pem";
const AUTHORIZING_DEVICE = "web-pem";
const MODES: readonly ChannelBindingMode[] = ["observe", "enforce"];

const CANON = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();

interface Harness { baseUrl: string; server: Server }
const harness = new Map<ChannelBindingMode, Harness>();

/** Skrivemåter som `canonicalDeviceKeyPem` godtar (og normaliserer til `CANON`), men som `crypto.createPublicKey` avviser. */
function openSslRejectedSpellings(canon: string): Record<string, string> {
  const lines = canon.trim().split("\n");
  const header = lines[0] as string;
  const footer = lines[lines.length - 1] as string;
  const body = lines.slice(1, -1).join("");
  const noPadding = body.replace(/=+$/, "");
  return {
    leading_spaces_before_header: `   ${canon}`,
    leading_tab_before_header: `\t${canon}`,
    header_body_same_line: `${header}${body}\n${footer}\n`,
    body_and_footer_same_line: `${header}\n${body}${footer}\n`,
    all_one_line: `${header}${body}${footer}`,
    header_space_body_space_footer: `${header} ${body} ${footer}`,
    cr_only: canon.replace(/\n/g, "\r"),
    blank_line_inside: `${header}\n${body.slice(0, 20)}\n\n${body.slice(20)}\n${footer}\n`,
    indent_each_line: `${canon.trimEnd().split("\n").map((line) => `  ${line}`).join("\n")}\n`,
    no_newline_after_header: `${header}${body.slice(0, 30)}\n${body.slice(30)}\n${footer}\n`,
    no_padding: `${header}\n${noPadding}\n${footer}\n`,
    extra_padding: `${header}\n${body}=\n${footer}\n`
  };
}
const SPELLINGS = openSslRejectedSpellings(CANON);

beforeAll(async () => {
  for (const mode of MODES) {
    const pool = {} as unknown as pg.Pool; // aldri brukt: et ukjent bevis avslås før noen lesing, og revisjonsskrivingen er beste innsats
    const devices = new DeviceService(pool);
    const grants = new SessionGrantService(pool, { channelBindingMode: mode });
    const enrollment = new DeviceEnrollmentService({ pool, devices, grants, channelBindingMode: mode });
    const server = createApiServer({
      devices, grants, enrollment,
      rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 }
    } as unknown as ApiDeps);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    harness.set(mode, { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server });
  }
});

afterAll(async () => {
  for (const { server } of harness.values()) await new Promise<void>((resolve) => server.close(() => resolve()));
});

let counter = 0;
async function register(mode: ChannelBindingMode, publicKeyPem: string): Promise<{ status: number; text: string; body: Record<string, unknown> | null }> {
  counter += 1;
  const body = {
    tenant_id: TENANT, person_id: PERSON,
    device: { device_id: `dev-pem-${counter}`, public_key_pem: publicKeyPem },
    // Et bevis ingen har utstedt (ukjent challenge): avslås FØR noe leses, men ETTER at nøkkelavtrykket er regnet.
    enrollment: { kind: "device_proof", authorizing_device_id: AUTHORIZING_DEVICE, challenge: "chal-bogus", signature: "AAAA" }
  };
  const res = await fetch(`${(harness.get(mode) as Harness).baseUrl}/devices/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* ikke JSON */ }
  return { status: res.status, text, body: parsed };
}

describe("WP-SECFIX2 M1: device_proof med uvanlige PEM-skrivemåter gir aldri 500", () => {
  it("forutsetning: validatoren godtar alle tolv skrivemåtene og normaliserer til samme kanoniske tekst (ellers tester ikke resten det den skal)", () => {
    expect(Object.keys(SPELLINGS)).toHaveLength(12);
    for (const [name, text] of Object.entries(SPELLINGS)) {
      expect(canonicalDeviceKeyPem(text), name).toBe(CANON);
    }
  });

  it("kontroll: den kanoniske teksten med et ukjent bevis gir 403 authorizing_device_proof_invalid i begge moduser", async () => {
    for (const mode of MODES) {
      const res = await register(mode, CANON);
      expect({ mode, status: res.status, reason: res.body?.["reason"] }).toEqual({ mode, status: 403, reason: "authorizing_device_proof_invalid" });
    }
  });

  for (const mode of MODES) {
    for (const [name, text] of Object.entries(SPELLINGS)) {
      it(`${mode}: ${name} -> 403 authorizing_device_proof_invalid (aldri 500)`, async () => {
        const res = await register(mode, text);
        expect(res.status, res.text).not.toBe(500);
        expect({ status: res.status, ok: res.body?.["ok"], reason: res.body?.["reason"] }).toEqual({ status: 403, ok: false, reason: "authorizing_device_proof_invalid" });
      });
    }
  }
});

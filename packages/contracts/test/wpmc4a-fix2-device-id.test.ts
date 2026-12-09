import { describe, expect, it } from "vitest";
import { DEVICE_ID_MAX_LENGTH, DeviceEnrollmentRequestSchema, DeviceTrustSignalSchema, isNewDeviceId, isStoredId } from "@jarvis/contracts";

/**
 * WP-MC4a fiks-runde 2 (N-H1): taket på en NY enhets-id. `device_id` står i btree-indekser; en indeksrad over ca. 2704 byte feiler (`index row size exceeds btree version 4 maximum`), og en INKOMPRESSIBEL id på ca. 2669-2676 tegn kunne innrulles men aldri tilbakekalles.
 * Her: selve grensen (512), at den er langt under radgrensen, at den gjelder begge id-ene i innrullingsforespørselen (ny enhet og autoriserende enhet) og at OPPSLAG mot eksisterende rader bevisst er ubegrenset (en eldre enhet utover taket kan fortsatt nedgraderes og tilbakekalles).
 */
const NUL = String.fromCharCode(0);
/** btree versjon 4: høyeste indeksrad (byte) ved 8 KB blokker. */
const BTREE_ROW_MAX = 2704;
const enrollment = (patch: { device_id?: string; authorizing_device_id?: string; kind?: "ticket" | "proof" }) => ({
  tenant_id: "t-fix2",
  person_id: "p-fix2",
  device: { device_id: patch.device_id ?? "d-fix2", public_key_pem: "pem" },
  enrollment: patch.kind === "proof"
    ? { kind: "device_proof", authorizing_device_id: patch.authorizing_device_id ?? "d-auth", challenge: "c", signature: "s" }
    : { kind: "enrollment_ticket", ticket: "t" }
});

describe("N-H1: taket på en ny enhets-id", () => {
  it("taket er 512 tegn, og et tak på høyst 3 byte pr tegn pluss de bredeste tenant-/person-id-ene og radoverhead er langt under btree-radgrensen (en uforsiktig heving feller testen)", () => {
    expect(DEVICE_ID_MAX_LENGTH).toBe(512);
    // verste tilfelle: 3 byte pr UTF-16-enhet, tenant og person 128 tegn hver (ASCII), event_id/tidsstempel 8 byte, radhode og justering 64 byte
    const worstCase = DEVICE_ID_MAX_LENGTH * 3 + 2 * 128 + 8 + 64;
    expect(worstCase).toBeLessThan(BTREE_ROW_MAX);
    expect(BTREE_ROW_MAX - worstCase, "minst 800 byte margin").toBeGreaterThanOrEqual(800);
  });

  it("isNewDeviceId: 1 til 512 tegn uten NUL; tom, 513, NUL og ikke-strenger avvises; 512 tegn med tre byte pr tegn er 1536 byte og godtas", () => {
    expect(isNewDeviceId("x")).toBe(true);
    expect(isNewDeviceId("Min iPhone æøå")).toBe(true);
    expect(isNewDeviceId("a".repeat(511))).toBe(true);
    expect(isNewDeviceId("a".repeat(512))).toBe(true);
    expect(isNewDeviceId("a".repeat(513))).toBe(false);
    const wide = "€".repeat(DEVICE_ID_MAX_LENGTH);
    expect(wide.length).toBe(512);
    expect(Buffer.byteLength(wide, "utf8")).toBe(1536);
    expect(isNewDeviceId(wide)).toBe(true);
    expect(isNewDeviceId(`${wide}x`)).toBe(false);
    for (const bad of ["", NUL, `a${NUL}`, `${NUL}a`, undefined, null, 5, {}, [], true]) expect(isNewDeviceId(bad), String(bad).slice(0, 10)).toBe(false);
    for (let length = 2640; length <= 2712; length += 1) expect(isNewDeviceId("q".repeat(length)), `${length}`).toBe(false);
  });

  it("innrullingsforespørselen (ticket): device_id på 512 tegn godtas, 513 avvises, og hele btree-vinduet 2640-2712 og alt over avvises (ingen id i vinduet kommer inn)", () => {
    expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: "a".repeat(512) })).success).toBe(true);
    expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: "a".repeat(513) })).success).toBe(false);
    for (let length = 2640; length <= 2712; length += 1) expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: "q".repeat(length) })).success, `${length}`).toBe(false);
    for (const length of [5000, 20_000, 60_000]) expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: "q".repeat(length) })).success, `${length}`).toBe(false);
    for (const bad of ["", NUL, `a${NUL}b`]) expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: bad })).success, JSON.stringify(bad)).toBe(false);
  });

  it("innrullingsforespørselen (device_proof): både den nye enheten og den AUTORISERENDE enheten har taket; grensene er uavhengige av hverandre", () => {
    const ok = (device_id: string, authorizing_device_id: string): boolean => DeviceEnrollmentRequestSchema.safeParse(enrollment({ kind: "proof", device_id, authorizing_device_id })).success;
    expect(ok("a".repeat(512), "b".repeat(512))).toBe(true);
    expect(ok("a".repeat(513), "b")).toBe(false);
    expect(ok("a", "b".repeat(513))).toBe(false);
    expect(ok("a".repeat(513), "b".repeat(513))).toBe(false);
    for (const length of [2669, 2672, 2676, 5000]) {
      expect(ok("a", "q".repeat(length)), `autoriserende ${length}`).toBe(false);
      expect(ok("q".repeat(length), "b"), `ny ${length}`).toBe(false);
    }
    expect(ok("", "b")).toBe(false);
    expect(ok("a", "")).toBe(false);
    expect(ok("a", `b${NUL}`)).toBe(false);
  });

  it("OPPSLAG har bevisst INGEN øvre grense (en enhet som finnes kan alltid nedgraderes og tilbakekalles, også en eldre id utover taket): isStoredId og signalskjemaet godtar 513 til 20 000 tegn", () => {
    for (const length of [513, 1000, 2676, 2712, 20_000]) {
      expect(isStoredId("e".repeat(length)), `${length}`).toBe(true);
      expect(DeviceTrustSignalSchema.safeParse({ kind: "login_anomaly", tenant_id: "t", scope: { kind: "device", device_id: "e".repeat(length) } }).success, `signal ${length}`).toBe(true);
    }
    // ... men aldri tom eller med NUL
    expect(isStoredId("")).toBe(false);
    expect(isStoredId(`a${NUL}`)).toBe(false);
  });
});

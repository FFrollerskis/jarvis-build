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

  it("N2-I1 (fiks-runde 3): taket telles i UTF-16-enheter, ikke kodepunkter: 256 surrogatpar (512 enheter, 1024 byte) godtas, 257 (514 enheter) avvises, 511 CJK + 1 ASCII (512 enheter, 1534 byte) godtas, og høyst 1536 byte slipper noen gang inn", () => {
    const pair = String.fromCodePoint(0x1f600);
    expect(pair.length, "ett supplementært tegn er to UTF-16-enheter").toBe(2);
    const pairs256 = pair.repeat(256);
    expect([pairs256.length, Array.from(pairs256).length, Buffer.byteLength(pairs256, "utf8")], "512 enheter, 256 kodepunkter, 1024 byte").toEqual([512, 256, 1024]);
    expect(isNewDeviceId(pairs256)).toBe(true);
    const pairs257 = pair.repeat(257);
    expect([pairs257.length, Array.from(pairs257).length], "514 enheter men bare 257 kodepunkter: et tak i kodepunkter ville sluppet den inn").toEqual([514, 257]);
    expect(isNewDeviceId(pairs257)).toBe(false);
    expect(isNewDeviceId(pair.repeat(300))).toBe(false);
    expect(isNewDeviceId(`${pair.repeat(255)}ab`), "510 + 2 = 512 enheter").toBe(true);
    expect(isNewDeviceId(`${pair.repeat(255)}abc`), "513 enheter").toBe(false);
    const cjk = String.fromCharCode(0x4e2d);
    const mixed = `${cjk.repeat(511)}a`;
    expect([mixed.length, Buffer.byteLength(mixed, "utf8")]).toEqual([512, 1534]);
    expect(isNewDeviceId(mixed)).toBe(true);
    expect(isNewDeviceId(`${cjk.repeat(512)}a`)).toBe(false);
    // den største lovlige id-en i byte er 512 BMP-tegn à tre byte = 1536; ingen lovlig form (ASCII 1, BMP 3, supplementær 2 pr enhet) kommer over det
    const widest = cjk.repeat(DEVICE_ID_MAX_LENGTH);
    expect(isNewDeviceId(widest)).toBe(true);
    expect(Buffer.byteLength(widest, "utf8")).toBe(1536);
    for (const legal of [pairs256, mixed, "a".repeat(512), `${pair.repeat(100)}${cjk.repeat(312)}`]) expect(Buffer.byteLength(legal, "utf8"), legal.slice(0, 4)).toBeLessThanOrEqual(1536);
  });

  it("N2-I3 (fiks-runde 3): en ENSLIG surrogat (ugyldig UTF-16) avvises overalt: i isNewDeviceId og i begge id-ene i innrullingsforespørselen; et gyldig surrogatpar godtas", () => {
    const high = String.fromCharCode(0xd800);
    const low = String.fromCharCode(0xdc00);
    const pair = String.fromCodePoint(0x1f600);
    const lone = [high, low, `a${high}`, `${high}a`, `a${low}`, `${low}a`, `${low}${high}`, `${high}${high}`, `${pair[0] as string}x${pair[1] as string}`, `${"a".repeat(511)}${high}`, `${pair}${low}`];
    for (const bad of lone) {
      expect(isNewDeviceId(bad), JSON.stringify(bad)).toBe(false);
      expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: bad })).success, `ticket ${JSON.stringify(bad)}`).toBe(false);
      expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ kind: "proof", device_id: "d-ok", authorizing_device_id: bad })).success, `autoriserende ${JSON.stringify(bad)}`).toBe(false);
      expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ kind: "proof", device_id: bad, authorizing_device_id: "d-ok" })).success, `ny ${JSON.stringify(bad)}`).toBe(false);
    }
    for (const good of [pair, `a${pair}b`, `${high}${low}`, pair.repeat(256)]) {
      expect(isNewDeviceId(good), JSON.stringify(good)).toBe(true);
      expect(DeviceEnrollmentRequestSchema.safeParse(enrollment({ device_id: good })).success, JSON.stringify(good)).toBe(true);
    }
    // OPPSLAG (eksisterende rader) er uendret: isStoredId har ingen slik vakt (taket og surrogatvakten gjelder kun opprettelse)
    expect(isStoredId(`a${high}`)).toBe(true);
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

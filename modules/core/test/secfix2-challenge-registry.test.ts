import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEVICE_PROOF_PURPOSES } from "@jarvis/contracts";
import {
  CHALLENGE_TTL_MS, ChallengeLimitError, DeviceProofPurposeError, DeviceService, MAX_OUTSTANDING_CHALLENGES, MAX_OUTSTANDING_CHALLENGES_PER_DEVICE
} from "@jarvis/core";

/**
 * WP-SECFIX2 (fiksrunde 1, F7): REGISTERET over utestående challenges (minnebasert, ingen database). Alle grenser låses mot de EKSPORTERTE konstantene (aldri kopierte tall): levetid, tak per enhet (den ELDSTE fortrenges, aldri den nyeste og
 * aldri en avvisning), globalt tak (`ChallengeLimitError`), og at utløpte challenges ryddes FØR taket vurderes. Hver grense testes på begge sider (nøyaktig ved grensen og ett over), så en forskyvning med én feller testen.
 */
type Registry = Map<string, { device_id: string; purpose: string; expires: number }>;
const registryOf = (devices: DeviceService): Registry => (devices as unknown as { challenges: Registry }).challenges;
const fresh = (): DeviceService => new DeviceService({} as unknown as pg.Pool);
const clock = { now: 1_800_000_000_000 };

/** Fyller registeret til nøyaktig `count` utestående challenges fordelt på enheter med hver `MAX_OUTSTANDING_CHALLENGES_PER_DEVICE`. */
function fill(devices: DeviceService, count: number): void {
  for (let i = 0; i < count; i += 1) devices.issueChallenge(`flood-${Math.floor(i / MAX_OUTSTANDING_CHALLENGES_PER_DEVICE)}`, "session");
}

afterEach(() => {
  vi.restoreAllMocks();
});

function freezeClockAt(ms: number): void {
  clock.now = ms;
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
}

describe("konstantene", () => {
  it("er positive heltall i et rimelig område (en utilsiktet endring av selve verdien feller testen)", () => {
    for (const value of [CHALLENGE_TTL_MS, MAX_OUTSTANDING_CHALLENGES, MAX_OUTSTANDING_CHALLENGES_PER_DEVICE]) expect(Number.isInteger(value) && value > 0).toBe(true);
    expect(CHALLENGE_TTL_MS).toBeGreaterThanOrEqual(10_000);
    expect(CHALLENGE_TTL_MS).toBeLessThanOrEqual(5 * 60_000);
    expect(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE).toBeLessThanOrEqual(100);
    expect(MAX_OUTSTANDING_CHALLENGES).toBeGreaterThanOrEqual(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
    expect(MAX_OUTSTANDING_CHALLENGES).toBeLessThanOrEqual(100_000);
    expect(MAX_OUTSTANDING_CHALLENGES % MAX_OUTSTANDING_CHALLENGES_PER_DEVICE, "testene fyller registeret med hele enheter").toBe(0);
  });
});

describe("levetid", () => {
  it("utløpstidspunktet er utstedelsestidspunktet pluss nøyaktig CHALLENGE_TTL_MS", () => {
    freezeClockAt(1_800_000_000_000);
    const devices = fresh();
    const challenge = devices.issueChallenge("dev-ttl", "session");
    expect(registryOf(devices).get(challenge)?.expires).toBe(clock.now + CHALLENGE_TTL_MS);
  });

  it("en challenge er gyldig til og med utløpstidspunktet og ugyldig ett millisekund senere (verifyChallenge: kun nonce-kontrollen, ingen database)", async () => {
    freezeClockAt(1_800_000_000_000);
    const devices = fresh();
    const early = devices.issueChallenge("dev-ttl", "session");
    const late = devices.issueChallenge("dev-ttl", "voice_session");
    clock.now += CHALLENGE_TTL_MS + 1;
    // Utløpt: svaret er `null` UTEN at databasen nås (poolen er en tom stubb, så et forsøk på å bruke den ville kastet).
    await expect(devices.verifyChallenge("t", "dev-ttl", early, "AAAA", { purpose: "session" }, "p")).resolves.toBeNull();
    await expect(devices.verifyChallenge("t", "dev-ttl", late, "AAAA", { purpose: "voice_session" }, "p")).resolves.toBeNull();
  });

  it("innenfor levetiden nås databasen (en challenge som ikke er utløpt behandles videre)", async () => {
    freezeClockAt(1_800_000_000_000);
    const devices = fresh();
    const challenge = devices.issueChallenge("dev-ttl", "session");
    clock.now += CHALLENGE_TTL_MS; // nøyaktig på grensen: `expires < now` er usant
    // Tom pool-stubb: å nå databasen gir en feil (ikke `null`), som viser at challengen ble regnet som gyldig.
    await expect(devices.verifyChallenge("t", "dev-ttl", challenge, "AAAA", { purpose: "session" }, "p")).rejects.toBeInstanceOf(Error);
  });
});

describe("tak per enhet: den ELDSTE fortrenges", () => {
  it("opp til taket beholdes alle; ved ett over er den første borte, den nyeste til stede og antallet nøyaktig taket", () => {
    const devices = fresh();
    const issued: string[] = [];
    for (let i = 0; i < MAX_OUTSTANDING_CHALLENGES_PER_DEVICE; i += 1) issued.push(devices.issueChallenge("dev-cap", "session"));
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
    for (const nonce of issued) expect(registryOf(devices).has(nonce)).toBe(true);

    const extra = devices.issueChallenge("dev-cap", "session");
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
    expect(registryOf(devices).has(issued[0] as string), "den eldste er fortrengt").toBe(false);
    for (const nonce of issued.slice(1)) expect(registryOf(devices).has(nonce), "de andre består").toBe(true);
    expect(registryOf(devices).has(extra), "den nyeste er med").toBe(true);

    const another = devices.issueChallenge("dev-cap", "enroll");
    expect(registryOf(devices).has(issued[1] as string), "nå er den nest eldste borte").toBe(false);
    expect(registryOf(devices).has(another)).toBe(true);
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
  });

  it("taket gjelder per enhet: en annen enhets challenges berøres aldri, og alle formål teller likt", () => {
    const devices = fresh();
    const theirs = devices.issueChallenge("dev-other", "session");
    for (let i = 0; i < MAX_OUTSTANDING_CHALLENGES_PER_DEVICE * 2; i += 1) devices.issueChallenge("dev-cap", DEVICE_PROOF_PURPOSES[i % DEVICE_PROOF_PURPOSES.length] as (typeof DEVICE_PROOF_PURPOSES)[number]);
    expect(registryOf(devices).has(theirs)).toBe(true);
    expect([...registryOf(devices).values()].filter((v) => v.device_id === "dev-cap")).toHaveLength(MAX_OUTSTANDING_CHALLENGES_PER_DEVICE);
  });

  it("en fortrengt challenge kan ikke brukes (verifyChallenge gir null uten å nå databasen)", async () => {
    const devices = fresh();
    const oldest = devices.issueChallenge("dev-cap", "session");
    for (let i = 0; i < MAX_OUTSTANDING_CHALLENGES_PER_DEVICE; i += 1) devices.issueChallenge("dev-cap", "session");
    await expect(devices.verifyChallenge("t", "dev-cap", oldest, "AAAA", { purpose: "session" }, "p")).resolves.toBeNull();
  });
});

describe("globalt tak", () => {
  it("ved ett under taket lykkes utstedelsen (antallet blir nøyaktig taket); ved taket kastes ChallengeLimitError for en NY enhet", () => {
    const devices = fresh();
    fill(devices, MAX_OUTSTANDING_CHALLENGES - 1);
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES - 1);
    expect(() => devices.issueChallenge("dev-new-1", "session")).not.toThrow();
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES);
    const before = registryOf(devices).size;
    expect(() => devices.issueChallenge("dev-new-2", "session")).toThrow(ChallengeLimitError);
    expect(() => devices.issueChallenge("dev-new-2", "session")).toThrow(/challenge_limit_exceeded:global/);
    expect(registryOf(devices).size, "avslaget utsteder og fjerner ingenting").toBe(before);
  });

  it("en enhet som allerede har sitt tak av utestående challenges får likevel en ny (den eldste fortrenges; ingen økning)", () => {
    const devices = fresh();
    fill(devices, MAX_OUTSTANDING_CHALLENGES);
    expect(() => devices.issueChallenge("flood-0", "session")).not.toThrow();
    expect(registryOf(devices).size).toBe(MAX_OUTSTANDING_CHALLENGES);
  });

  it("utløpte challenges ryddes FØR taket vurderes: etter utløp lykkes utstedelsen og registeret er tømt for de utløpte", () => {
    freezeClockAt(1_800_000_000_000);
    const devices = fresh();
    fill(devices, MAX_OUTSTANDING_CHALLENGES);
    expect(() => devices.issueChallenge("dev-new", "session")).toThrow(ChallengeLimitError);
    clock.now += CHALLENGE_TTL_MS + 1;
    expect(() => devices.issueChallenge("dev-new", "session")).not.toThrow();
    expect(registryOf(devices).size, "kun den nye står igjen").toBe(1);
  });

  it("en challenge som utløper nøyaktig nå regnes ikke som utløpt ved utstedelse (kun `expires < now` ryddes)", () => {
    freezeClockAt(1_800_000_000_000);
    const devices = fresh();
    const first = devices.issueChallenge("dev-a", "session");
    clock.now += CHALLENGE_TTL_MS; // expires === now
    devices.issueChallenge("dev-b", "session");
    expect(registryOf(devices).has(first)).toBe(true);
    clock.now += 1;
    devices.issueChallenge("dev-b", "session");
    expect(registryOf(devices).has(first)).toBe(false);
  });
});

describe("formålet", () => {
  it("et ukjent eller manglende formål gir DeviceProofPurposeError og utsteder ingenting", () => {
    const devices = fresh();
    for (const bad of [undefined, null, "", "SESSION", "admin", 7, {}] as unknown[]) expect(() => devices.issueChallenge("dev-p", bad as never)).toThrow(DeviceProofPurposeError);
    expect(registryOf(devices).size).toBe(0);
  });
});

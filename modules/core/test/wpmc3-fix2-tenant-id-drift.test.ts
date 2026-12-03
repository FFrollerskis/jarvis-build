import { describe, expect, it } from "vitest";
import type pg from "pg";
import { TENANT_ID_PATTERN, isValidTenantIdInput } from "@jarvis/contracts";
import { BUSINESS_TENANT_ID_PREFIX, BusinessTenantProvisioningError, previewBusinessTenant, provisionBusinessTenant } from "@jarvis/core";

/**
 * WP-MC3 fiks-runde 2: drift-vakt mellom tenant-id-formen som org-rutene krever (`TENANT_ID_PATTERN`, `isValidTenantIdInput`) og provisjoneringen av bedrifts-tenants (`business-tenant-provisioning.ts`, som har sin egen kopi av mønsteret).
 * Provisjoneringen lager id-er (`tenant-<slug>`) og tar imot person- og tenant-id-er som alt annet i systemet skal kunne bruke videre. Endres kopien (store bokstaver, annen lengde, annet tegnsett), kan den lage eller godta id-er som `POST /session/switch-org` stille avviser (400), eller avvise id-er ruten godtar.
 * Kopien er ikke eksportert, så vakten måler den ATFERDSMESSIG, mot et stort utvalg strenger:
 *  A. tre inngangsdører i provisjoneringen (eierperson, initiator, og `provisionBusinessTenant` sine eier-id-er) godtar en streng hvis og bare hvis ruteformen godtar den.
 *  B. alle id-er provisjoneringen selv lager (fra navn og fra eksplisitt slug) har ruteformen; lengste og korteste slug gir id-er innenfor formens lengdegrenser.
 * Alle strenger bygges ved kjøring (ingen rå kontrolltegn eller uparede surrogater i kildefilen).
 */
const NAME = "Testorganisasjon";
const text = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

/** Hva provisjoneringen gjorde med en inngang: `ok`, den typede feilkoden, eller noe annet (som er en feil i seg selv). */
async function outcomeOf(run: () => unknown): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return error instanceof BusinessTenantProvisioningError ? error.code : `annen feil: ${String((error as Error).message)}`;
  }
}

/** En pool som aldri gir en forbindelse: en gyldig inngang når den (og feiler med dette), en ugyldig inngang avvises FØR den. */
const POOL_STUB_MESSAGE = "pool_stub";
const stubPool = { connect: async () => { throw new Error(POOL_STUB_MESSAGE); } } as unknown as pg.Pool;

/** Utvalget: håndvalgte kanttilfeller, lengder 0-70, alle strenger på 0-3 tegn over et tegnsett, og tegn utenfor ASCII i alle posisjoner. */
function corpus(): string[] {
  const all = new Set<string>();
  const handPicked = [
    "ab", "a_", "a-", "0a", "9z", "tenant-a", "tenant-owner", "x_y-z", "a--", "a__", "0-0", "platform-operator", "t-wpmc3-1",
    "", "a", "A", "AB", "Ab", "aB", "tenant-A", "Tenant-a", "-ab", "_ab", "a b", " ab", "ab ", "a.b", "a:b", "a/b", "a@b", "a'b", "a;b", "a%00", "__proto__", "constructor"
  ];
  for (const value of handPicked) all.add(value);
  for (let length = 0; length <= 70; length += 1) {
    all.add("a".repeat(length));
    all.add("0".repeat(length));
    all.add("Z".repeat(length));
    all.add(`a${"-".repeat(Math.max(0, length - 1))}`);
    all.add(`a${"_".repeat(Math.max(0, length - 1))}`);
    all.add(`a${"B".repeat(Math.max(0, length - 1))}`);
  }
  const alphabet = ["a", "z", "0", "9", "-", "_", "A", "Z", ".", " ", "/"];
  for (const first of alphabet) {
    all.add(first);
    for (const second of alphabet) {
      all.add(first + second);
      for (const third of alphabet) all.add(first + second + third);
    }
  }
  const outsideAscii = [text(0xe6), text(0xc5), text(0xff41), text(0x430), text(0), text(10), text(13), text(9), text(0x7f), text(0x85), text(0xa0), text(0x200b), text(0x2028), text(0x301), text(0x1f600), String.fromCharCode(0xd800), String.fromCharCode(0xdc00)];
  for (const symbol of outsideAscii) {
    for (const value of [symbol, `ab${symbol}`, `${symbol}ab`, `a${symbol}b`, `tenant-${symbol}`]) all.add(value);
  }
  return [...all];
}

describe("A: provisjoneringens id-mønster godtar nøyaktig det ruteformen godtar", () => {
  const strings = corpus();

  it("utvalget er stort og dekker begge utfall (testen er ikke triviell), og ruteformen og den eksplisitte rute-sjekken er enige om alle strengene", () => {
    expect(strings.length).toBeGreaterThan(1500);
    const accepted = strings.filter((value) => TENANT_ID_PATTERN.test(value));
    expect(accepted.length).toBeGreaterThan(100);
    expect(strings.length - accepted.length).toBeGreaterThan(1000);
    expect(strings.filter((value) => TENANT_ID_PATTERN.test(value) !== isValidTenantIdInput(value))).toEqual([]);
    // lengdekantene finnes i utvalget: 1, 2, 64 og 65 tegn (små bokstaver)
    for (const length of [1, 2, 64, 65]) expect(strings).toContain("a".repeat(length));
  });

  it("eierpersonen (`tenant_owner.person_id`): godtatt hvis og bare hvis ruteformen godtar strengen; ellers tenant_owner_invalid", async () => {
    const mismatches: string[] = [];
    for (const value of strings) {
      const got = await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: value } }, "p-initiator"));
      const expected = TENANT_ID_PATTERN.test(value) ? "ok" : "tenant_owner_invalid";
      if (got !== expected) mismatches.push(`${JSON.stringify(value)} -> ${got} (forventet ${expected})`);
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  it("initiatoren (andre argument til previewBusinessTenant): godtatt hvis og bare hvis ruteformen godtar strengen; ellers owner_invalid", async () => {
    const mismatches: string[] = [];
    for (const value of strings) {
      const got = await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "p-owner" } }, value));
      const expected = TENANT_ID_PATTERN.test(value) ? "ok" : "owner_invalid";
      if (got !== expected) mismatches.push(`${JSON.stringify(value)} -> ${got} (forventet ${expected})`);
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  it("provisionBusinessTenant sine eier-id-er (person og tenant): en ugyldig id avvises som owner_invalid FØR noe annet; en gyldig når poolen", async () => {
    const mismatches: string[] = [];
    for (const value of strings) {
      const expected = TENANT_ID_PATTERN.test(value) ? `annen feil: ${POOL_STUB_MESSAGE}` : "owner_invalid";
      const asPerson = await outcomeOf(() => provisionBusinessTenant(stubPool, { owner_person_id: value, owner_tenant_id: "tenant-owner" }, { name: NAME }, { via: "cli" }));
      const asTenant = await outcomeOf(() => provisionBusinessTenant(stubPool, { owner_person_id: "p-owner", owner_tenant_id: value }, { name: NAME }, { via: "cli" }));
      if (asPerson !== expected) mismatches.push(`person ${JSON.stringify(value)} -> ${asPerson} (forventet ${expected})`);
      if (asTenant !== expected) mismatches.push(`tenant ${JSON.stringify(value)} -> ${asTenant} (forventet ${expected})`);
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });

  it("de to konkrete retningene: store bokstaver godtas ikke (provisjonering ville ellers lage id-er ruten avviser), og 64 tegn godtas, 65 ikke", async () => {
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "Owner" } }, "p-initiator"))).toBe("tenant_owner_invalid");
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "p-owner" } }, "P-Initiator"))).toBe("owner_invalid");
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "a".repeat(64) } }, "p-initiator"))).toBe("ok");
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "a".repeat(65) } }, "p-initiator"))).toBe("tenant_owner_invalid");
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "a" } }, "p-initiator"))).toBe("tenant_owner_invalid");
    expect(await outcomeOf(() => previewBusinessTenant({ name: NAME, tenant_owner: { person_id: "ab" } }, "p-initiator"))).toBe("ok");
  });
});

describe("B: id-ene provisjoneringen selv lager har ruteformen", () => {
  it("prefikset er selv en lovlig begynnelse på en tenant-id", () => {
    expect(BUSINESS_TENANT_ID_PREFIX).toMatch(/^[a-z0-9][a-z0-9_-]*$/);
    expect(TENANT_ID_PATTERN.test(`${BUSINESS_TENANT_ID_PREFIX}ab`)).toBe(true);
  });

  it("id-er utledet av navn: en id lages for lovlige navn (også med norske bokstaver, tall og lange navn) og har alltid ruteformen", () => {
    const names = [
      NAME, "Aa", "Bb Cc", "123", "a-b-c", "Foo   Bar", "Foo & Bar", "x".repeat(80), `${"ab ".repeat(26)}ab`,
      `Ærlig ${text(0xd8)}sterdal ${text(0xc5)}pen AS`, `${text(0xe6, 0xf8, 0xe5)} ${text(0xe6, 0xf8, 0xe5)}`, "Stor BOKSTAV og små", "Under_strek og punktum.", "tall 2025 og 9"
    ];
    let planned = 0;
    for (const name of names) {
      let plan: ReturnType<typeof previewBusinessTenant> | undefined;
      try {
        plan = previewBusinessTenant({ name });
      } catch (error) {
        // et navn som ikke gir en lovlig slug avvises med en typet feil; det lager aldri en id
        expect(error, name).toBeInstanceOf(BusinessTenantProvisioningError);
        continue;
      }
      planned += 1;
      expect(plan.tenant_id, name).toBe(`${BUSINESS_TENANT_ID_PREFIX}${plan.slug}`);
      expect(TENANT_ID_PATTERN.test(plan.tenant_id), `${name} -> ${plan.tenant_id}`).toBe(true);
      expect(isValidTenantIdInput(plan.tenant_id), plan.tenant_id).toBe(true);
    }
    expect(planned).toBeGreaterThanOrEqual(10);
  });

  it("id-er fra eksplisitt slug: alt provisjoneringen godtar (alle lengder 0-60, små og store bokstaver, skilletegn) gir en id med ruteformen, og lengste og korteste slug gir id-er innenfor lengdegrensene", () => {
    const slugs = new Set<string>();
    for (let length = 0; length <= 60; length += 1) {
      slugs.add("a".repeat(length));
      slugs.add("a0".repeat(Math.ceil(length / 2)).slice(0, length));
      slugs.add(`a${"-b".repeat(Math.ceil(length / 2))}`.slice(0, length));
      slugs.add("A".repeat(length));
      slugs.add(`a${"_".repeat(Math.max(0, length - 2))}b`);
      slugs.add(`a${".".repeat(Math.max(0, length - 2))}b`);
    }
    for (const value of ["-ab", "ab-", "a b", "Ab", "aB", "a/b", "a%", "æø", text(0xff41, 0xff42), `ab${String.fromCharCode(0xd800)}`]) slugs.add(value);
    const acceptedLengths: number[] = [];
    for (const slug of slugs) {
      let id: string | undefined;
      try {
        id = previewBusinessTenant({ name: NAME, slug }).tenant_id;
      } catch (error) {
        expect(error, JSON.stringify(slug)).toBeInstanceOf(BusinessTenantProvisioningError);
        continue;
      }
      acceptedLengths.push(slug.length);
      expect(id, JSON.stringify(slug)).toBe(`${BUSINESS_TENANT_ID_PREFIX}${slug}`);
      expect(TENANT_ID_PATTERN.test(id), `${JSON.stringify(slug)} -> ${id}`).toBe(true);
    }
    // ikke triviell: mange slugs ble godtatt, og den lengste gir en id som fortsatt er innenfor 64 tegn
    expect(acceptedLengths.length).toBeGreaterThan(40);
    expect(BUSINESS_TENANT_ID_PREFIX.length + Math.max(...acceptedLengths)).toBeLessThanOrEqual(64);
  });
});

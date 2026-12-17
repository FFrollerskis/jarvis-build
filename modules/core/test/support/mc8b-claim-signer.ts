import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ObjectClaimSigner } from "@jarvis/core";

/**
 * WP-MC8b DA3: FAKE signering for tilgangskrav (kun tester). Produksjon har ingen signeringsimplementasjon (porten `ObjectClaimSigner` er DORMANT; valg av mekanisme/leverandør er en D-64-sak).
 * HMAC-SHA256 med en tilfeldig nøkkel per instans: to instanser godtar aldri hverandres signaturer.
 */
export class TestClaimSigner implements ObjectClaimSigner {
  private readonly key = randomBytes(32);
  readonly signed: string[] = [];

  sign(payload: string): string {
    this.signed.push(payload);
    return createHmac("sha256", this.key).update(payload, "utf8").digest("hex");
  }

  verify(payload: string, signature: string): boolean {
    const expected = createHmac("sha256", this.key).update(payload, "utf8").digest();
    let given: Buffer;
    try {
      given = Buffer.from(signature, "hex");
    } catch {
      return false;
    }
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
}

import { readFileSync, readdirSync, statSync } from "node:fs";
import { inspect } from "node:util";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "@jarvis/core";
import { VERIFIED_LOGIN_TTL_MS, VerifiedLoginError, consumeVerifiedLogin, type VerifiedLogin, type VerifiedLoginData } from "@jarvis/core";
import { sealVerifiedLogin } from "../src/services/verified-login.ts";

/**
 * WP-MC1a K6: `VerifiedLogin`-kontrakten (kortlevd, enkeltbruk, forseglet, ikke serialiserbar, ingen autoritet) og kildevakten som sikrer at KUN `OidcLoginService` lager den. Ingen database.
 */
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const data = (over: Partial<VerifiedLoginData> = {}): VerifiedLoginData => ({
  person_id: "p-1", tenant_id: "t-1", link_id: "idpl_1", issuer: "https://idp.example.test", subject_ref: "a".repeat(32), auth_strength: "active", attempt_id: "att-1", verified_at_ms: 1000, expires_at_ms: 1000 + VERIFIED_LOGIN_TTL_MS, ...over
});

describe("forsegling, enkeltbruk og levetid", () => {
  it("TTL er 60 sekunder", () => {
    expect(VERIFIED_LOGIN_TTL_MS).toBe(60_000);
  });

  it("consume gir innholdet nøyaktig én gang; neste forsøk avvises (already_consumed), også etter at TTL har gått", () => {
    const login = sealVerifiedLogin(data());
    expect(consumeVerifiedLogin(login, 1001)).toMatchObject({ person_id: "p-1", tenant_id: "t-1", link_id: "idpl_1", auth_strength: "active" });
    for (const now of [1002, 5000, 10 * VERIFIED_LOGIN_TTL_MS]) expect(() => consumeVerifiedLogin(login, now)).toThrow(new VerifiedLoginError("already_consumed"));
  });

  it("utløp: akkurat ved expires_at_ms er verdien utløpt (grensen er eksklusiv); ett millisekund før er den gyldig; en utløpt verdi forbrukes ikke og forblir utløpt", () => {
    const login = sealVerifiedLogin(data());
    expect(() => consumeVerifiedLogin(login, 1000 + VERIFIED_LOGIN_TTL_MS)).toThrow(new VerifiedLoginError("expired"));
    expect(() => consumeVerifiedLogin(login, 1000 + VERIFIED_LOGIN_TTL_MS + 5)).toThrow(new VerifiedLoginError("expired"));
    expect(consumeVerifiedLogin(login, 1000 + VERIFIED_LOGIN_TTL_MS - 1).person_id).toBe("p-1");
  });

  it("verdier som ikke er laget av tjenesten avvises (not_issued_here): tomme objekter, etterlignere, kopier, JSON-rundtur, null og primitiver", () => {
    const real = sealVerifiedLogin(data());
    const fakes: unknown[] = [{}, { expires_at_ms: 9_999_999 }, { ...real }, Object.create(real), structuredClone({ expires_at_ms: 1 }), JSON.parse(JSON.stringify(real)), null, undefined, "login", 42, [], () => undefined];
    for (const fake of fakes) expect(() => consumeVerifiedLogin(fake as VerifiedLogin, 1001)).toThrow(new VerifiedLoginError("not_issued_here"));
    // en avvist etterligner skader ikke den ekte verdien
    expect(consumeVerifiedLogin(real, 1001).person_id).toBe("p-1");
  });

  it("hver verdi er uavhengig: å forbruke én påvirker ikke en annen", () => {
    const a = sealVerifiedLogin(data({ person_id: "p-a" }));
    const b = sealVerifiedLogin(data({ person_id: "p-b" }));
    expect(consumeVerifiedLogin(a, 1001).person_id).toBe("p-a");
    expect(consumeVerifiedLogin(b, 1001).person_id).toBe("p-b");
  });

  it("innholdet er frosset og en senere endring av kildedata (amr) slår ikke gjennom", () => {
    const amr = ["hwk"];
    const login = sealVerifiedLogin(data({ amr }));
    amr.push("pwd");
    const out = consumeVerifiedLogin(login, 1001);
    expect(out.amr).toEqual(["hwk"]);
    expect(Object.isFrozen(out)).toBe(true);
    expect(Object.isFrozen(out.amr)).toBe(true);
    expect(() => { (out as { person_id: string }).person_id = "p-evil"; }).toThrow(TypeError);
    expect(() => { (out.amr as string[]).push("x"); }).toThrow(TypeError);
  });
});

describe("ikke serialiserbar, ingen autoritet", () => {
  it("JSON.stringify og util.inspect avslører ingenting (verken person, tenant, kobling eller subject-ref)", () => {
    const login = sealVerifiedLogin(data());
    expect(JSON.stringify(login)).toBe('{"sealed":true}');
    expect(JSON.stringify({ result: login })).toBe('{"result":{"sealed":true}}');
    const shown = inspect(login, { depth: 5, showHidden: true });
    expect(shown).toBe("[VerifiedLogin: sealed]");
    expect(`${JSON.stringify(login)}${shown}${Object.keys(login).join(",")}`).not.toMatch(/p-1|t-1|idpl_1|aaaaaaaa/);
  });

  it("verdien er frosset og har kun utløpstid og toJSON som egenskaper (ingen person-/tenant-/styrkefelt)", () => {
    const login = sealVerifiedLogin(data());
    expect(Object.isFrozen(login)).toBe(true);
    expect(Object.keys(login).sort()).toEqual(["expires_at_ms", "toJSON"]);
    for (const key of ["person_id", "tenant_id", "link_id", "auth_strength", "subject_ref", "issuer", "email", "roles"]) expect(key in login, key).toBe(false);
    // kompileringstids-bevis (tsc): typen har ingen slike felt
    // @ts-expect-error VerifiedLogin har ingen person_id
    void login.person_id;
    // @ts-expect-error VerifiedLogin har ingen auth_strength
    void login.auth_strength;
  });

  it("innholdet kan aldri bære styrken `signed` (kun passive|active)", () => {
    const strengths: ReadonlyArray<VerifiedLoginData["auth_strength"]> = ["passive", "active"];
    // @ts-expect-error `signed` er ikke en IdpAuthStrength
    const impossible: VerifiedLoginData["auth_strength"] = "signed";
    void impossible;
    expect(strengths).not.toContain("signed");
  });
});

describe("kildevakt: kun OidcLoginService lager en VerifiedLogin", () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (entry.endsWith(".ts") || entry.endsWith(".mjs") || entry.endsWith(".js")) out.push(full);
    }
    return out;
  };
  const codeOnly = (text: string): string =>
    text.split("\n").filter((line) => { const t = line.trim(); return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); }).join("\n");

  it("sealVerifiedLogin forekommer i ingen produksjonskode utenom definisjonen og OidcLoginService, og pakke-barrellen eksporterer den ikke", () => {
    const roots = ["apps", "modules", "packages", "infra", "ops"].map((d) => join(REPO, d));
    const hits: string[] = [];
    for (const root of roots) {
      let files: string[];
      try { files = walk(root); } catch { continue; }
      for (const file of files) {
        const rel = relative(REPO, file).split(sep).join("/");
        if (rel.includes("/test/") || rel.includes("/tests/")) continue;
        if (codeOnly(readFileSync(file, "utf8")).includes("sealVerifiedLogin")) hits.push(rel);
      }
    }
    expect(hits.sort()).toEqual(["modules/core/src/services/oidc-login-service.ts", "modules/core/src/services/verified-login.ts"]);
    expect("sealVerifiedLogin" in core).toBe(false);
    expect(typeof core.consumeVerifiedLogin).toBe("function");
  });

  it("OidcLoginService kaller sealVerifiedLogin nøyaktig ett sted, og først ETTER at koblingen er funnet og oidc_login_verified er skrevet (kilderekkefølge)", () => {
    const text = codeOnly(readFileSync(join(REPO, "modules/core/src/services/oidc-login-service.ts"), "utf8"));
    const calls = [...text.matchAll(/sealVerifiedLogin\(/g)];
    expect(calls).toHaveLength(1);
    const at = calls[0]!.index!;
    const resolveAt = text.indexOf("links.resolve(");
    const auditAt = text.indexOf('type: "oidc_login_verified"');
    const strengthAt = text.indexOf("idpAuthStrengthAtLeast(");
    const parseAt = text.indexOf("IdentityAssertionSchema.safeParse(");
    expect([parseAt, strengthAt, resolveAt, auditAt, at].every((i) => i > 0)).toBe(true);
    expect(parseAt).toBeLessThan(strengthAt);
    expect(strengthAt).toBeLessThan(resolveAt);
    expect(resolveAt).toBeLessThan(auditAt);
    expect(auditAt).toBeLessThan(at);
  });

  it("MC1a utsteder ingen sesjon/grant/cookie med autoritet: ingen av OIDC-filene refererer sesjons-/grant-utstedelse", () => {
    const files = ["modules/core/src/services/oidc-login-service.ts", "modules/core/src/services/verified-login.ts", "modules/core/src/services/idp-link-service.ts", "modules/core/src/services/oidc-attempt-store.ts", "apps/api/src/oidc-routes.ts", "apps/api/src/oidc-wiring.ts"];
    for (const file of files) {
      const text = codeOnly(readFileSync(join(REPO, file), "utf8"));
      for (const forbidden of ["issueGrant", "signGrant", "createSession", "mintGrant", "grant_token:", "ChannelSessionAuthority", "DeviceService", "INSERT INTO grants", "INSERT INTO sessions"]) {
        expect(text.includes(forbidden), `${file} refererer ${forbidden}`).toBe(false);
      }
    }
  });
});

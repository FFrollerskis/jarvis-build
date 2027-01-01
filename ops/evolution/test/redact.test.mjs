import { describe, expect, it } from "vitest";
import { censorUrls } from "../redact.ts";

/** WP-EV7: sensur av legitimasjon i URL-er. Syntetiske verter; hemmelighetslignende verdier settes sammen ved kjøring. */
const SECRET = ["passord", "-", "2468"].join("");
const URL_BASE = "https://pkg.example.invalid/a.tgz";
const NAMES = ["access_token", "auth_token", "token", "auth", "api_key", "apikey", "key", "secret", "password", "signature", "sig", "x-amz-signature", "x-amz-credential", "x-amz-security-token"];

describe("censorUrls: kjente hemmelige spørringsparametre", () => {
  it.each(NAMES)("verdien i ?%s= skrives aldri, men navnet og resten av adressen beholdes", (name) => {
    expect(censorUrls(`${URL_BASE}?${name}=${SECRET}&v=1`)).toBe(`${URL_BASE}?${name}=***&v=1`);
    expect(censorUrls(`${URL_BASE}?v=1&${name.toUpperCase()}=${SECRET}#del`)).toBe(`${URL_BASE}?v=1&${name.toUpperCase()}=***#del`);
  });

  it("vanlige parametre røres ikke", () => {
    const plain = `${URL_BASE}?version=2&page=3&tokens=4#del`;
    expect(censorUrls(plain)).toBe(plain);
  });
});

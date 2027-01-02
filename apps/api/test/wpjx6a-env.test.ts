import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { buildIdentityPresenceWiring, IDENTITY_PROFILE_FLAG, parseOnFlag, PRESENCE_FLAG } from "../src/identity-presence-wiring.ts";

/**
 * WP-JX6a: flaggene, koblingen av variablene til riktig container og AV-oppførselen (intet databasekall). Kjøretidsbeviset (ekte Postgres, ekte komposisjon) er `wpjx6a-identity-boot.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const OFF = [undefined, "", "off", "OFF", " off ", "false", "FALSE", "0", "no", "disabled", "Disabled"];
const FLAGS = [IDENTITY_PROFILE_FLAG, PRESENCE_FLAG];
/** Et objekt som kaster ved ENHVER tilgang: beviser at en avslått kobling ikke rører databasen. */
const untouchablePool = new Proxy({}, { get: (_t, key) => { throw new Error(`pool ble rørt: ${String(key)}`); } }) as unknown as pg.Pool;

describe("variablene: kun api, compose (tom = av) og `.env.example` (kommentert, AV)", () => {
  it("står i api-manifestet og ingen andre tjenester får dem", () => {
    for (const flag of FLAGS) {
      expect(SERVICE_ENV["api"], flag).toContain(flag);
      for (const service of ["worker", "voice", "browser", "migrate"] as const) expect(SERVICE_ENV[service], `${service}:${flag}`).not.toContain(flag);
    }
  });

  it("compose har nøyaktig én linje pr. flagg, tom som standard, og `.env.example` kun som kommentar med AV", () => {
    for (const flag of FLAGS) {
      const lines = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${flag}:`)).map((l) => l.trim());
      expect(lines, flag).toEqual([`${flag}: "\${${flag}:-}"`]);
      expect(raw(".env.example").split("\n").filter((l) => l.startsWith(`${flag}=`)), flag).toEqual([]);
      expect(raw(".env.example").split("\n").filter((l) => l === `# ${flag}=off`), flag).toHaveLength(1);
    }
  });

  it("navnene leses kun i koblingen (ikke i main.ts, ruten, lageret eller en modul)", () => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === ".git" || name === "test") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (/\.ts$/.test(name)) out.push(path);
      }
      return out;
    };
    const files = ["apps", "modules", "packages"].flatMap((r) => walk(join(ROOT, r)));
    for (const flag of FLAGS) {
      const hits = files.filter((f) => new RegExp(`["'\`]${flag}["'\`]`).test(code(readFileSync(f, "utf8")))).map((f) => f.slice(ROOT.length).replace(/^\//, ""));
      expect(hits, flag).toEqual(["apps/api/src/identity-presence-wiring.ts"]);
    }
  });

  it("main.ts bygger koblingen nøyaktig én gang, gir selvdiagnosen leserne og gir ruten KUN når den er satt (kjøretidsbeviset er `wpjx6a-identity-boot.test.ts`)", () => {
    const main = code(raw("apps/api/src/main.ts"));
    expect([...main.matchAll(/identityPresenceOrExit\(([^;]*)\);/g)].map((m) => m[1])).toEqual(["pool, process.env"]);
    expect(main).toContain("...identityPresence.selfModel");
    expect(main).toContain("...(identityPresence.api ? { identityProfile: identityPresence.api } : {}),");
  });
});

describe("flaggene: AV som standard, kun eksakt «on» slår på, alt annet nekter oppstart", () => {
  it("av-verdiene er av og «on» er på", () => {
    for (const flag of FLAGS) {
      for (const value of OFF) expect(parseOnFlag(flag, { [flag]: value }), `${flag}=${String(value)}`).toBe(false);
      expect(parseOnFlag(flag, { [flag]: "on" })).toBe(true);
    }
  });

  it("ukjente verdier KASTER uten å gjengi verdien", () => {
    const secretish = ["super", "hemmelig", "verdi"].join("-");
    for (const value of ["ON", "On", " on", "on ", "true", "1", "yes", "enabled", "enforce", secretish]) {
      expect(() => parseOnFlag(IDENTITY_PROFILE_FLAG, { [IDENTITY_PROFILE_FLAG]: value }), value).toThrow(/identity_presence_flag_invalid/);
    }
    try {
      parseOnFlag(IDENTITY_PROFILE_FLAG, { [IDENTITY_PROFILE_FLAG]: secretish });
    } catch (err) {
      expect((err as Error).message).not.toContain(secretish);
    }
  });

  it("AV (begge, i enhver av-verdi): koblingen gir ingen leser og ingen rute og rører aldri databasen", async () => {
    for (const value of OFF) {
      const wiring = await buildIdentityPresenceWiring(untouchablePool, { [IDENTITY_PROFILE_FLAG]: value, [PRESENCE_FLAG]: value });
      expect(wiring, String(value)).toEqual({ selfModel: {} });
      expect(wiring.api).toBeUndefined();
    }
  });

  it("kun tilstedeværelse på: ingen profil-leser, ingen rute og intet databasekall ved bygging", async () => {
    const wiring = await buildIdentityPresenceWiring(untouchablePool, { [PRESENCE_FLAG]: "on" });
    expect(Object.keys(wiring.selfModel)).toEqual(["userPresence"]);
    expect(wiring.api).toBeUndefined();
  });

  it("ugyldig verdi i det andre flagget stopper koblingen før profilens database er rørt", async () => {
    await expect(buildIdentityPresenceWiring(untouchablePool, { [IDENTITY_PROFILE_FLAG]: "on", [PRESENCE_FLAG]: "true" })).rejects.toThrow(/identity_presence_flag_invalid/);
  });
});

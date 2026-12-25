import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * PCFIX1 (funnet i Docker-generalprøven på en ren maskin): `.env.example` manglet verdier compose bruker (Langfuse), så eieren fikk en stack som ikke startet uten å vite hva som skulle settes.
 * Hver `${VAR}` uten standardverdi i en compose-fil (også `${VAR:?...}`, og de i overstyringsfilene) MÅ finnes i `.env.example` (gjerne kommentert), og hemmelighetene der står uten verdi.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const composeFiles = readdirSync(join(ROOT, "infra"), { recursive: true, encoding: "utf8" })
  .filter((f) => /(^|[\\/])docker-compose[^\\/]*\.ya?ml$/.test(f))
  .map((f) => join(ROOT, "infra", f))
  .sort();

/** Navn brukt uten standardverdi: `${NAVN}`, `${NAVN:?...}`, `${NAVN?...}` eller `$NAVN`. `$$` er en bokstavelig dollar, kommentarlinjer interpoleres ikke. */
function namesWithoutDefault(text: string): string[] {
  const body = text.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  const names: string[] = [];
  for (const m of body.matchAll(/(?<!\$)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(:?[-?+])?|([A-Za-z_][A-Za-z0-9_]*))/g)) {
    const op = m[2];
    if (op !== undefined && !op.endsWith("?")) continue; // `-`, `:-`, `+`, `:+` har en verdi uten variabelen
    names.push((m[1] ?? m[3]) as string);
  }
  return names;
}

const envExample = readFileSync(join(ROOT, ".env.example"), "utf8");
const exampleValue = (name: string): string | undefined => envExample.match(new RegExp(`^(?:#[ \\t]*)?${name}=([^\\n]*)$`, "m"))?.[1];
const required = [...new Set(composeFiles.flatMap((f) => namesWithoutDefault(readFileSync(f, "utf8"))))].sort();

describe(".env.example dekker compose-filene", () => {
  it("finner compose-filene og kjente navn (vakten er ikke blind)", () => {
    expect(composeFiles.length).toBeGreaterThanOrEqual(3);
    for (const name of ["NEXTAUTH_SECRET", "SALT", "LANGFUSE_INIT_ORG_ID", "INFISICAL_ENCRYPTION_KEY", "JARVIS_DB_ADMIN_PASSWORD", "JARVIS_JOB_RUNNER_GID"]) expect(required).toContain(name);
    expect(namesWithoutDefault("a: ${A}\nb: ${B:-x}\nc: ${C:?mangler}\nd: $$D\n# e: ${E}\nf: ${F-}\ng: $G")).toEqual(["A", "C", "G"]);
  });

  it("hver variabel uten standardverdi står i .env.example", () => {
    expect(required.filter((name) => exampleValue(name) === undefined)).toEqual([]);
  });

  it("hemmelighetene blant dem har INGEN eksempelverdi", () => {
    const secrets = required.filter((n) => /SECRET|PASSWORD|KEY|TOKEN|SALT/.test(n));
    expect(secrets.length).toBeGreaterThan(5);
    expect(secrets.filter((name) => (exampleValue(name) ?? "") !== "")).toEqual([]);
  });
});

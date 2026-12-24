import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX5: de to stedene som bygger turen for en bakgrunnsjobb (API-workeren og den egne worker-prosessen) bruker bakgrunnsflaten, så jobbens modellskrevne prompt aldri regnes som eierens egne ord
 * (flatens regel: `createTurnContext`, pinnet i `secfix5-turn-origin`). Kildepin: det finnes ingen kjørbar inngang til executorFor uten hele prosessen.
 */
const source = (path: string): string => readFileSync(fileURLToPath(new URL(`../src/${path}`, import.meta.url)), "utf8");

describe("bakgrunnsjobbens tur bygges på bakgrunnsflaten", () => {
  it.each(["main.ts", "worker-main.ts"])("%s har nøyaktig ett sted som bygger en tur, og det er bakgrunnsflaten", (file) => {
    const code = source(file);
    expect(code.match(/createTurnContext\(/g)).toHaveLength(1);
    expect(code.match(/createTurnContext\("background", String\(/g)).toHaveLength(1);
  });
});

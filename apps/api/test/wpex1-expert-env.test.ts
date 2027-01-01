import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";

/**
 * WP-EX1: variablene ekspertoppslaget leser i api, når containeren. Uten linjene i manifestet sender compose ikke en verdi fra `.env` videre, og bryteren ville vært stille virkningsløs. Flyten gjennom main.ts står i `wpex1-expert-lookup-flow.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const SERVICES = ["api", "worker", "migrate", "voice", "browser"] as const;
const servicesWith = (name: string): string[] => SERVICES.filter((service) => (SERVICE_ENV as Record<string, readonly string[]>)[service]!.includes(name));
const composeLines = (name: string): string[] => raw("infra/local/docker-compose.yml").split("\n").map((l) => l.trim()).filter((l) => l.startsWith(`${name}:`));

describe("ekspertoppslagets variabler", () => {
  it("JARVIS_EXPERT_VERIFY når api og eier-CLI-en (`migrate`), JARVIS_EXPERT_LOOKUP kun api; ingen andre tjenester får dem", () => {
    expect(servicesWith("JARVIS_EXPERT_VERIFY")).toEqual(["api", "migrate"]);
    expect(servicesWith("JARVIS_EXPERT_LOOKUP")).toEqual(["api"]);
  });

  it("compose har dem tomme som standard, og `.env.example` har dem kun som kommentar med AV", () => {
    expect(composeLines("JARVIS_EXPERT_VERIFY")).toEqual(Array(2).fill('JARVIS_EXPERT_VERIFY: "${JARVIS_EXPERT_VERIFY:-}"'));
    expect(composeLines("JARVIS_EXPERT_LOOKUP")).toEqual(['JARVIS_EXPERT_LOOKUP: "${JARVIS_EXPERT_LOOKUP:-}"']);
    for (const name of ["JARVIS_EXPERT_VERIFY", "JARVIS_EXPERT_LOOKUP"]) {
      expect(raw(".env.example").split("\n").filter((l) => new RegExp(`^\\s*#?\\s*${name}=`).test(l)), name).toEqual([`# ${name}=off`]);
    }
  });
});

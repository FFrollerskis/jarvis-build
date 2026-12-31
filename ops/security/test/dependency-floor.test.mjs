import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseLockfile } from "../../evolution/lockfile.ts";

/**
 * WP-SECDEPS: låsfilen skal ikke løse `ws` til en versjon med kjente sikkerhetsfunn igjen. Gulvet er laveste versjon per hovedlinje som retter alle funnene (sikkerhetsråd fra pakkeregisteret, lest 2026-12-31);
 * en hovedlinje uten gulv her avvises til noen bevisst har lagt det inn. Nye råd hever gulvet for hånd: denne testen gjør ingen registeroppslag.
 */
const WS_FLOOR = { 5: [5, 2, 10], 6: [6, 2, 9], 7: [7, 5, 16], 8: [8, 23, 4] };
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** Sann når versjonen IKKE kan brukes: ukjent hovedlinje, under gulvet, forhåndsutgave av gulvversjonen eller en tekst som ikke er en versjon. */
function belowFloor(version) {
  const match = VERSION.exec(version);
  if (match === null) return true;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const floor = WS_FLOOR[parts[0]];
  if (floor === undefined) return true;
  for (let i = 0; i < 3; i += 1) if (parts[i] !== floor[i]) return parts[i] < floor[i];
  return match[4] !== undefined;
}

const lockfile = () => readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
const wsVersions = (text) => [...parseLockfile(text).packages.values()]
  .filter((entry) => entry.name === "ws")
  .map((entry) => entry.version);

describe("sikkerhetsgulv for ws i pnpm-lock.yaml", () => {
  it("hver låste ws-versjon er på eller over gulvet", () => {
    const versions = wsVersions(lockfile());
    expect(versions.length).toBeGreaterThan(0); // vakten skal ikke være tom: voice-gateway avhenger av ws
    expect(versions.filter(belowFloor)).toEqual([]);
  });

  it("en ws-nøkkel uten versjonsnummer samles inn og avvises", () => {
    const key = "ws@file:vendor/ws-8.23.4";
    const sample = `lockfileVersion: '9.0'\n\npackages:\n\n  ${key}:\n    resolution: {directory: vendor/ws-8.23.4, type: directory}\n\nsnapshots:\n\n  ${key}: {}\n`;
    expect(wsVersions(sample).filter(belowFloor)).toEqual(["file:vendor/ws-8.23.4"]);
  });

  it("gulvet skiller gamle og rettede versjoner", () => {
    for (const version of ["8.21.3", "8.23.3", "8.23.4-rc.1", "7.5.15", "6.2.8", "5.2.9", "4.1.0", "9.0.0", "latest", "file:vendor/ws-8.23.4", "8.23.4_x"]) expect([version, belowFloor(version)]).toEqual([version, true]);
    for (const version of ["8.23.4", "8.23.5", "8.24.0", "7.5.16", "6.2.9", "5.2.10"]) expect([version, belowFloor(version)]).toEqual([version, false]);
  });
});

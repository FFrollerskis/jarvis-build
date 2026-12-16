import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-AUTH2b fiksrunde 3: TEKSTVAKTER mot påstander dokumentasjonskontrollen (2026-12-16) viste er gale. Rene filtester (ingen database, ingen nettverk): de feiler hvis en kommentar, en verktøybeskrivelse eller runbooken igjen
 * hevder noe leverandørens egen dokumentasjon motsier. Hver vakt har en positiv del (den riktige formuleringen finnes) og en negativ del (den gale er borte), slik at en vakt som aldri kan feile ikke består.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

const VERCEL_ADAPTER = "modules/tool-gateway/src/class-c-adapter-vercel.ts";
const TRANSPORTS = "modules/tool-gateway/src/live-transports.ts";
const INTEGRATIONS = "modules/tool-gateway/src/integrations.ts";
const RUNBOOK = "docs/runbooks/WPAUTH2B_CLASS_C_ADAPTERS.md";

describe("Vercel (M1/L1/L2): «Vercel returnerer aldri verdier» er FEIL - transporten leser dem aldri (policy), men Vercel sender dem i listesvaret", () => {
  const files = [VERCEL_ADAPTER, TRANSPORTS, INTEGRATIONS, RUNBOOK];

  it("ingen fil hevder at Vercel/endepunktet aldri returnerer verdier (verken i kode-kommentarer, verktøybeskrivelsen eller runbooken)", () => {
    for (const file of files) {
      const lines = read(file).split("\n");
      lines.forEach((line, index) => {
        expect(line, `${file}:${index + 1}`).not.toMatch(/Vercel returnerer aldri verdier|verdier? returneres? aldri|VERDIER returneres ALDRI|ikke engang for `plain`|verdier droppes \(også `?plain`?\)/i);
      });
    }
  });

  it("den riktige formuleringen finnes: transporten leser aldri verdier (policy), og Vercel selv sender dem i listesvaret", () => {
    expect(read(VERCEL_ADAPTER)).toContain("transporten leser aldri verdier");
    expect(read(VERCEL_ADAPTER)).toMatch(/Vercel (selv )?sender (dem|verdiene) i listesvaret/);
    expect(read(INTEGRATIONS)).toMatch(/transporten leser aldri verdier/);
    expect(read(RUNBOOK)).toMatch(/transporten leser aldri verdier/i);
    expect(read(RUNBOOK)).toMatch(/Vercel (selv )?sender (dem|verdiene) i listesvaret/);
  });

  it("listen leses fra GET /v10/projects/{id}/env: ingen kode, kommentar, beskrivelse eller runbook-rad peker lenger på v9-stien for miljøvariabler (v9 gjelder kun prosjektlisten)", () => {
    for (const file of files) {
      read(file).split("\n").forEach((line, index) => {
        // `DELETE /v9/projects/{idOrName}/env/{id}` (slett miljøvariabel) er det DOKUMENTERTE endepunktet og er et annet kall enn listen.
        expect(/(?<!DELETE )\/v9\/projects\/[^\s`]*\/env/.test(line) && !/v10/.test(line), `${file}:${index + 1}: ${line.trim().slice(0, 100)}`).toBe(false);
      });
    }
    expect(read(INTEGRATIONS)).toContain("GET /v10/projects/{id}/env");
    expect(read(RUNBOOK)).toContain("GET /v10/projects/{idOrName}/env");
  });
});

describe("Drive (M2): supportsAllDrives er IKKE utfaset og det er INGEN motstrid mellom guiden og referansen (kun supportsTeamDrives er utfaset)", () => {
  const docs = [RUNBOOK, "docs/runbooks/WPAUTH2A_CLASS_C.md"];

  it("ingen linje om supportsAllDrives hevder motstrid, utfasing eller at transporten ikke sender parameteren", () => {
    for (const file of docs) {
      read(file).split("\n").forEach((line, index) => {
        if (!line.includes("supportsAllDrives")) return;
        expect(line, `${file}:${index + 1}`).not.toMatch(/(?<!ingen )motstrid|kaller parameteren utfaset|transporten sender den ikke|setter ikke `supportsAllDrives`|sender ikke `supportsAllDrives`/i);
      });
    }
  });

  it("den riktige formuleringen finnes: kun supportsTeamDrives er utfaset, og transporten sender parameteren (unntatt files.export)", () => {
    const runbook = read(RUNBOOK);
    expect(runbook).toMatch(/kun `supportsTeamDrives` er utfaset/);
    expect(runbook).toMatch(/unntatt `files\.export`/);
    expect(read(TRANSPORTS)).toContain("function allDrives(");
  });
});

const CONTACTS = "modules/comms/src/contacts.ts";
const COMMS_ADAPTER = "modules/comms/src/class-c-adapter.ts";

describe("People (L4/L5): `unstructuredName` er IKKE output-only; begrensningen i navnevisningen er Jarvis' valg (ikke Googles); create sender kun ÉTT navn", () => {
  it("konstanten for output-only navnefelt har KUN de to feltene Google merker «Output only» (displayName, displayNameLastFirst), og unstructuredName står i en egen konstant", () => {
    const text = read(CONTACTS);
    const outputOnly = /const NAME_OUTPUT_ONLY = \[([^\]]*)\]/.exec(text);
    expect(outputOnly, "NAME_OUTPUT_ONLY finnes").not.toBeNull();
    expect([...outputOnly![1]!.matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1])).toEqual(["displayName", "displayNameLastFirst"]);
    const freeForm = /const NAME_FREE_FORM = \[([^\]]*)\]/.exec(text);
    expect(freeForm, "NAME_FREE_FORM finnes").not.toBeNull();
    expect([...freeForm![1]!.matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1])).toEqual(["unstructuredName"]);
  });

  it("kommentaren sier at unstructuredName IKKE er output-only (kilde og lesedato), og ingen linje kaller den output-only uten negasjon", () => {
    const text = read(CONTACTS);
    expect(text).toMatch(/`unstructuredName` er IKKE output-only/);
    expect(text).toContain("https://developers.google.com/people/api/rest/v1/people");
    expect(text).toContain("2026-12-16");
    text.split("\n").forEach((line, index) => {
      if (/unstructuredName/.test(line) && /output[- ]only/i.test(line)) expect(line, `${CONTACTS}:${index + 1}`).toMatch(/IKKE output-only|ikke output-only/);
    });
  });

  it("navnevisningen: begrensningen er Jarvis' `viewOf` (ikke Googles `Name`), og valgfri visning av given_name/family_name er markert DEFERRED, i både contacts.ts og kontaktadapteren", () => {
    for (const file of [CONTACTS, COMMS_ADAPTER]) {
      const text = read(file);
      expect(text, file).toMatch(/Jarvis'? `?viewOf`?|begrensning i Jarvis/);
      expect(text, file).toMatch(/DEFERRED/);
      expect(text, file).not.toMatch(/Google (viser|gir) (kun|bare) (det )?beregnede visningsnavn/i);
    }
  });

  it("create sender kun ett navn: singleton-regelen (flere verdier i names gir 400) er dokumentert ved personBody, og update er uendret med forbeholdet NOT VERIFIED", () => {
    const text = read(CONTACTS);
    expect(text).toMatch(/singleton[^\n]*(biographies|names)/i);
    expect(text).toMatch(/NOT VERIFIED[^\n]*(flere navn|mer enn ett navn)/);
  });
});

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

  it("verktøybeskrivelsen for upsert_env (det modellen ser) oppgir riktig lagringstype: standard Secret (`type: sensitive`, write-only), `sensitive: false` gir lesbar `plain`, og `encrypted` nevnes ikke", () => {
    const line = read(INTEGRATIONS).split("\n").find((candidate) => candidate.includes('action: "upsert_env"'));
    expect(line, "linjen med upsert_env finnes").toBeDefined();
    expect(line).toContain("`type: sensitive`");
    expect(line).toContain("write-only");
    expect(line).toContain("`sensitive: false` lagrer en lesbar `plain` Config-verdi");
    expect(line).not.toMatch(/encrypted/);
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

const COVERAGE = "modules/tool-gateway/src/class-c-coverage.ts";
const RUNBOOK_A = "docs/runbooks/WPAUTH2A_CLASS_C.md";
const DRIVE_ADAPTER = "modules/tool-gateway/src/class-c-adapter-drive.ts";

/** Den ENE linjen i `text` som starter med `prefix`. */
function lineStartingWith(text: string, prefix: string): string {
  const hits = text.split("\n").filter((line) => line.startsWith(prefix));
  expect(hits.length, `forventet nøyaktig én linje som starter med: ${prefix}`).toBe(1);
  return hits[0]!;
}

/** «G1, G8 til G15 (merknad) og D1» blir G1, G8, ..., G15, D1. */
function expandIds(cell: string): string[] {
  const out: string[] = [];
  const parts = cell.replace(/\([^)]*\)/g, "").replace(/ og /g, ",").split(",").map((part) => part.trim()).filter((part) => part !== "");
  for (const part of parts) {
    const range = /^([A-Z])(\d+) til ([A-Z])(\d+)$/.exec(part);
    if (range !== null) {
      for (let n = Number(range[2]); n <= Number(range[4]); n += 1) out.push(`${range[1]}${n}`);
    } else if (/^[A-Z]\d+$/.test(part)) {
      out.push(part);
    }
  }
  return out;
}

/** En `VERIFIED` uten «ikke»/«NOT» foran (en påstand om at noe er kjørt mot en ekte konto). */
const BARE_VERIFIED = /(?<!(?:ikke|IKKE) )(?<!NOT )`VERIFIED`/;

describe("Dokumentasjonskontrollen (F4 pkt 4d): «NOT VERIFIED (ikke søkt)» er byttet med «bekreftet mot dokumentasjonen» + kilde-URL + lesedato, aldri `VERIFIED`", () => {
  const runbook = read(RUNBOOK);
  const rows: Array<{ name: string; prefix: string; needs: string[] }> = [
    { name: "dispatch", prefix: "| `github.dispatch_workflow` | S `POST .../actions/workflows/{id}/dispatches` |", needs: ["«Actions» repository permissions (write)", "https://docs.github.com/en/rest/actions/workflows?apiVersion=2022-11-28", "2026-12-16"] },
    { name: "rerun og cancel", prefix: "| `github.rerun_workflow_run`, `github.cancel_workflow_run` | S |", needs: ["«Actions» repository permissions (write)", "https://docs.github.com/en/rest/actions/workflow-runs", "2026-12-16"] },
    { name: "GitHub tilgangsstyring", prefix: "| tilgangsstyring (samarbeidere, grenbeskyttelse) |", needs: ["«Administration» repository permissions (write)", "https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens", "2026-12-16"] },
    { name: "files.emptyTrash", prefix: "| tømming av papirkurv (`files.emptyTrash`) |", needs: ["kun scope `drive`", "https://developers.google.com/workspace/drive/api/reference/rest/v3/files/emptyTrash", "2026-12-16", "klasse D"] },
    { name: "eierskapsoverføring", prefix: "| tilgangsstyring: `drive.read_permissions`", needs: ["`transferOwnership`", "https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create", "2026-12-16", "D-41-gap", "`DEFERRED`"] }
  ];
  for (const row of rows) {
    it(`${row.name}: scope, kilde-URL og lesedato står der, og raden hevder verken «ikke søkt» eller VERIFIED`, () => {
      const line = lineStartingWith(runbook, row.prefix);
      for (const need of row.needs) expect(line, need).toContain(need);
      expect(line).toContain("bekreftet mot dokumentasjonen");
      expect(line).not.toMatch(/ikke søkt/);
      expect(line).not.toMatch(BARE_VERIFIED);
    });
  }

  it("ingen tabellrad i runbooken kaller noe «bekreftet mot dokumentasjonen» og `VERIFIED` uten negasjon (bekreftet mot dokumentasjonen er IKKE `VERIFIED`; definisjonssetningene i prosa er unntatt)", () => {
    let checked = 0;
    runbook.split("\n").forEach((line, index) => {
      if (!line.startsWith("|") || !/bekreftet mot dokumentasjonen/i.test(line)) return;
      checked += 1;
      expect(line, `${RUNBOOK}:${index + 1}`).not.toMatch(BARE_VERIFIED);
    });
    expect(checked, "vakten må faktisk ha sett tabellrader").toBeGreaterThanOrEqual(15);
  });
});

describe("Dokumentasjonskontrollen: manifestet skiller sider lest direkte fra WebSearch-sammendrag (kilden ikke åpnet er NOT VERIFIED)", () => {
  const manifest = read(COVERAGE);
  const lines = manifest.split("\n");
  const entry = (key: string): string => lineStartingWith(manifest, `  "${key}": {`);

  it("ingen oppføring sier «siden ikke lest direkte» eller «ikke søkt»", () => {
    lines.forEach((line, index) => expect(line, `${COVERAGE}:${index + 1}`).not.toMatch(/siden ikke lest direkte|ikke søkt/));
  });

  it("hver linje som fortsatt bygger på WebSearch sier at kilden ikke er lest direkte og er NOT VERIFIED; de syv som ble lest uten åpen vert har forbeholdet", () => {
    for (const line of lines.filter((candidate) => candidate.includes("WebSearch"))) {
      expect(line.slice(0, 60)).toContain("\": {");
      expect(line, line.slice(0, 60)).toContain("NOT VERIFIED");
      expect(line, line.slice(0, 60)).toMatch(/utenfor de åpnede sidene|kilden er ikke åpnet/);
    }
    for (const key of ["cloudflare.purge_cache", "discord.notify", "make.run_scenario", "n8n.activate_workflow", "telnyx.notify", "twilio.notify", "whatsapp.notify"]) {
      expect(entry(key), key).toContain("utenfor de åpnede sidene i dokumentasjonskontrollen 2026-12-16");
      expect(entry(key), key).toContain("NOT VERIFIED");
    }
  });

  it("oppføringene som ble lest direkte har kilde-URL og lesedato i stedet for WebSearch", () => {
    const direct: Array<[string, string[]]> = [
      ["github.dispatch_workflow", ["https://docs.github.com/en/rest/actions/workflows?apiVersion=2022-11-28", "«Actions» repository permissions (write)", "lest direkte 2026-12-16", "ikke `VERIFIED`"]],
      ["slack.notify", ["https://docs.slack.dev/reference/methods/conversations.history/", "lest direkte 2026-12-16", "ikke `VERIFIED`"]],
      ["vercel.promote_deployment", ["https://vercel.com/docs/rest-api/projects/point-production-traffic-to-a-given-deployment", "lest direkte 2026-12-16", "anbefalingen om webhook fremfor polling er ikke funnet", "ikke bevis for nåværende produksjon"]],
      ["vercel.rollback_deployment", ["https://vercel.com/docs/deployments/rollback-production-deployment", "Hobby", "forrige produksjonsdeployment"]],
      ["calendar.create_event", ["https://developers.google.com/workspace/calendar/api/v3/reference/events/insert", "lest direkte 2026-12-16", "UUID-basert base32hex", "409 `duplicate`", "DEFERRED"]]
    ];
    for (const [key, needs] of direct) for (const need of needs) expect(entry(key), `${key}: ${need}`).toContain(need);
    expect(entry("github.dispatch_workflow")).not.toMatch(/WebSearch 2026-12-16, siden/);
    expect(entry("vercel.promote_deployment")).not.toMatch(/WebSearch av offisiell dokumentasjon/);
  });

  it("L7: drive.trash og drive.untrash nevner kapabilitetsblokken og `explicitlyTrashed` som diagnostikk, med de samme feilkodene som adapteren", () => {
    const adapter = read(DRIVE_ADAPTER);
    expect(adapter).toContain("capability_cannot_trash");
    expect(adapter).toContain("capability_cannot_untrash");
    expect(entry("drive.trash")).toContain("capability_cannot_trash");
    expect(entry("drive.trash")).toContain("explicitlyTrashed");
    expect(entry("drive.untrash")).toContain("capability_cannot_untrash");
    expect(entry("drive.untrash")).toContain("explicitlyTrashed");
    expect(entry("drive.untrash")).toMatch(/under en kastet mappe er NOT VERIFIED/);
  });
});

describe("Dokumentasjonskontrollen: runbooken sier hva som er lest direkte og hva som ikke er det, og at bekreftet IKKE er VERIFIED", () => {
  const runbook = read(RUNBOOK);

  it("den gamle påstanden om at ALLE kilder er WebSearch-sammendrag og at direkte lesing ikke var mulig er borte", () => {
    for (const old of [
      "**Kilder (alle lest som WebSearch-sammendrag 2026-12-16):**",
      "scopes er lest som WebSearch-sammendrag (§7)",
      "Leverandørdokumentasjonen i §7 er lest som WebSearch-sammendrag",
      "en direkte sidelesing var ikke mulig (WebFetch ga ENOTFOUND for `developers.google.com`, `docs.github.com` og `vercel.com`; øvrige sider",
      "**Eneste endring som også gjelder med flagget AV:**"
    ]) expect(runbook, old).not.toContain(old);
  });

  it("kontrollen er beskrevet: lesemåte per kilde (S5, S10, S11 og de seks som ikke er åpnet), og «bekreftet mot dokumentasjonen» er IKKE VERIFIED", () => {
    expect(runbook).toContain("### 7.7 Leverandørpåstander kontrollert mot dokumentasjon 2026-12-16");
    expect(runbook).toContain("**«Bekreftet mot dokumentasjonen» er IKKE `VERIFIED`:**");
    expect(runbook).toContain("**Lesemåte per kilde (dokumentasjonskontrollen, lest 2026-12-16):**");
    expect(runbook).toMatch(/`github\.blog`-endringsloggen ble IKKE åpnet/);
    expect(runbook).toMatch(/S10 ligger på `docs\.vercel\.com`, utenfor de åpne vertene/);
    expect(runbook).toMatch(/S11 \(`community\.vercel\.com`\) er et fellesskapsinnlegg \(uoffisiell kilde\) og er IKKE åpnet/);
    expect(runbook).toMatch(/S15, S17, S18, S19, S20 og S21 .* er IKKE åpnet: kun WebSearch-sammendrag, `NOT VERIFIED`/);
    expect(runbook).toContain("`VERIFIED` er ikke oppnådd for noe");
  });

  it("fiksrunden endrer ingen NOT VERIFIED-status for noe som krever ekte konto eller NAS (setningen står i §7.7 og §12.8)", () => {
    expect(runbook).toContain("**Fiksrunde 3 endrer ingen `NOT VERIFIED`-status for noe som krever en ekte konto eller NAS, og `VERIFIED` er ikke oppnådd for noe.**");
    expect(runbook).toMatch(/### 12\.8 Fiksrunde 3/);
  });
});

describe("Dokumentasjonskontrollen §7.7: tabellen over 66 påstander har riktige tall, og de 16 IKKE FUNNET er NOT VERIFIED med årsak", () => {
  const runbook = read(RUNBOOK);
  const outcomeRow = (name: string): { count: number; ids: string[] } => {
    const cells = lineStartingWith(runbook, `| ${name} | `).replace(/^\| /, "").split(" | ");
    return { count: Number(cells[1]), ids: expandIds(cells[2]!) };
  };
  const outcomes = { BEKREFTET: outcomeRow("BEKREFTET"), MOTSIGES: outcomeRow("MOTSIGES"), DELVIS: outcomeRow("DELVIS"), "IKKE FUNNET": outcomeRow("IKKE FUNNET") };

  it("antallene er 35, 3, 12 og 16 (66), og hver rad lister nøyaktig så mange id-er", () => {
    expect(Object.values(outcomes).map((o) => o.count)).toEqual([35, 3, 12, 16]);
    for (const [name, o] of Object.entries(outcomes)) expect(new Set(o.ids).size, name).toBe(o.count);
    expect(outcomes.MOTSIGES.ids).toEqual(["D10", "V5", "V8"]);
    const all = Object.values(outcomes).flatMap((o) => o.ids);
    expect(all).toHaveLength(66);
    expect(new Set(all).size, "en id står under to utfall").toBe(66);
  });

  it("de 16 IKKE FUNNET-radene er alle NOT VERIFIED, har en årsak, og er nøyaktig id-ene i utfallsraden", () => {
    const start = runbook.indexOf("**De 16 som IKKE ble funnet (alle `NOT VERIFIED`).**");
    const end = runbook.indexOf("**K-listen (sider lest direkte 2026-12-16;");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const rows = runbook.slice(start, end).split("\n").filter((line) => /^\| [A-Z]\d+ \| /.test(line));
    expect(rows).toHaveLength(16);
    for (const row of rows) {
      const cells = row.replace(/^\| /, "").replace(/ \|$/, "").split(" | ");
      expect(cells, row).toHaveLength(4);
      expect(cells[2]!.length, `årsak mangler: ${row}`).toBeGreaterThan(15);
      expect(cells[3], row).toContain("`NOT VERIFIED`");
    }
    expect(rows.map((row) => /^\| ([A-Z]\d+) \| /.exec(row)![1]!).sort()).toEqual([...outcomes["IKKE FUNNET"].ids].sort());
    // sju gjelder sider som ble lest, ni gjelder kilder som ikke ble åpnet: den ene årsaken «vert utenfor de åpne» gjelder bare de ni
    const notOpened = rows.filter((row) => /ikke åpnet|utenfor de åpne/.test(row)).length;
    expect(notOpened).toBe(9);
  });
});

describe("Dokumentasjonskontrollen (L9): 422 ved create_pr er ikke dokumentert, og kommentarene sier det", () => {
  const WRONG = ["GitHubs dokumenterte duplikatsvar", "den dokumenterte (`errors[].message`)", "den dokumenterte formen for bl.a. duplikat-PR", "en 422 med den dokumenterte formen", "gammel eller dokumentert form", "speiler den dokumenterte formen"];

  it("ingen kommentar eller runbook kaller duplikatformen dokumentert", () => {
    for (const file of [TRANSPORTS, RUNBOOK_A, RUNBOOK]) for (const wrong of WRONG) expect(read(file), `${file}: ${wrong}`).not.toContain(wrong);
  });

  it("kommentaren og AUTH2a-runbooken siterer det GitHub faktisk dokumenterer for 422 (kilde og lesedato), kaller formen ANTATT og beholder oppslaget på HVER 422", () => {
    for (const file of [TRANSPORTS, RUNBOOK_A]) {
      const text = read(file);
      expect(text, file).toContain("Validation failed, or the endpoint has been spammed.");
      expect(text, file).toContain("https://docs.github.com/en/rest/pulls/pulls");
      expect(text, file).toContain("2026-12-16");
      expect(text, file).toMatch(/ANTATT|ANTATTE|antatt|antatte/);
      expect(text, file).toContain("NOT VERIFIED");
    }
    expect(read(TRANSPORTS)).toMatch(/oppslaget gjøres derfor på HVER 422/);
    expect(read(TRANSPORTS)).toMatch(/if \(pipeline && err instanceof GithubApiError && err\.httpStatus === 422\)/);
  });
});

describe("Dokumentasjonskontrollen (L9, D9, D7, L6): nye D-41-gap og utsatte designpunkter står som DEFERRED, ikke utelatt", () => {
  const runbook = read(RUNBOOK);

  it("GitHub «Update an issue comment» (PATCH) står i §7.1 som DEFERRED med scope og kilde, og i §10 og Q-forslag C", () => {
    const line = lineStartingWith(runbook, "| oppdater kommentar (NY i fiksrunde 3, L9) |");
    for (const need of ["PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", "«Issues» write ELLER «Pull requests» write", "https://docs.github.com/en/rest/issues/comments", "2026-12-16", "`DEFERRED`", "D-41"]) expect(line, need).toContain(need);
    expect(runbook).toContain("**oppdater GitHub-kommentar (`PATCH`; nytt i fiksrunde 3, L9)**");
    expect(runbook).toContain("slett og oppdater GitHub-kommentar");
  });

  it("Drive eierskapsoverføring og tømming av papirkurv står som DEFERRED i §10 og Q-forslag C", () => {
    expect(runbook).toContain("**Drive eierskapsoverføring (`transferOwnership`; nytt i fiksrunde 3, D9)**");
    expect(runbook).toContain("Drive tømming av papirkurv og eierskapsoverføring");
  });

  it("kalender (L6): UUID-basert base32hex-id og lesing før 409 `duplicate` tolkes som «allerede opprettet» er DEFERRED i §7.5 og §10", () => {
    const row = lineStartingWith(runbook, "| `calendar.create_event` | S `events.insert` |");
    for (const need of ["UUID-basert id", "409 `duplicate`", "«allerede opprettet»", "**L6: `DEFERRED`**", "https://developers.google.com/workspace/calendar/api/guides/errors", "2026-12-16"]) expect(row, need).toContain(need);
    expect(runbook).toContain("UUID-basert base32hex; leverandøren garanterer ikke at en kollisjon oppdages");
  });

  it("Vercel (L8): Hobby-grensen for rollback og teampolicyen for Secret står i §7.3", () => {
    expect(runbook).toContain("Begrensning på Hobby (fiksrunde 3, bekreftet mot dokumentasjonen)");
    expect(runbook).toContain("https://vercel.com/docs/deployments/rollback-production-deployment");
    expect(runbook).toContain("Separate Production Secret Values");
  });
});

describe("Flagg AV (F4 pkt 5, avvik fra ordren): runbooken sier at transportendringene er flagg-uavhengige, og at flagg AV ikke er byte-identisk med main for dem", () => {
  const runbook = read(RUNBOOK);

  it("toppen, §9 og §12.8 nevner det (og standardverdiene er uendret AV)", () => {
    const top = runbook.split("\n")[2]!;
    expect(top).toContain("flagg-uavhengig");
    expect(top).toContain("IKKE byte-identisk med `main` for disse HTTP-forespørslene");
    expect(top).toContain("`resetTuning`");
    const section9 = runbook.slice(runbook.indexOf("## 9. Flagg, utrulling og rollback"), runbook.indexOf("## 10. Kjente hull"));
    expect(section9).toContain("flagg-uavhengig");
    expect(section9).toContain("IKKE byte-identisk med `main`");
    expect(section9).toContain("alle bryteres standardverdi er uendret (AV)");
    const section128 = runbook.slice(runbook.indexOf("### 12.8 Fiksrunde 3"));
    expect(section128).toContain("**Flagg AV (avvik fra ordren, bevisst):**");
    expect(section128).toContain("en lesing kan ikke være enforce-styrt");
  });
});

/**
 * Fiksrunde 4 (L-A): mutantene X14, X19 og X22 i delta-review 3 viste at en rad i manifestet eller runbooken stille kunne bytte «NOT VERIFIED» med «VERIFIED» eller «bekreftet mot en ekte ...» uten at en vakt feilet.
 * Her står de tre forbeholdene eksplisitt, og tre generelle vakter (G1 til G3) dekker resten. Reglene (BUILD-RULES): «bekreftet mot dokumentasjonen» og «lest direkte» er IKKE `VERIFIED`; `VERIFIED` betyr kjørt mot en ekte konto, og ingenting er det.
 */
/** Et ord `VERIFIED` uten «NOT»/«ikke» rett foran (også inne i en kodeformatering: «ikke `VERIFIED`»). */
const BARE_VERIFIED_WORD = /(?<!(?:NOT|ikke|IKKE) [«`]?)\bVERIFIED\b/;
/** «bekreftet/verifisert/VERIFIED mot en ekte ...» uten negasjon rett foran: en PÅSTAND om at noe er kjørt mot en ekte konto, stasjon eller leverandør. */
const POSITIVE_REAL_ACCOUNT = /(?<!(?:NOT|ikke|IKKE) [«`]?)\b(?:bekreftet|verifisert|VERIFIED)[»`]? mot (?:en )?ekte\b/i;
/** En definisjonssetning om hva `VERIFIED` betyr er den ENESTE grunnen til et ord `VERIFIED` uten negasjon i en runbook. */
const DEFINES_VERIFIED = /betyr kjørt mot en ekte konto|er ikke oppnådd|betyr ikke «VERIFIED»|er IKKE `VERIFIED`/;
/** En linje som hevder en kilde er lest direkte eller bekreftet mot dokumentasjonen skal OGSÅ si at det ikke er `VERIFIED`. */
const NEGATED_VERIFIED = /NOT VERIFIED|(?:ikke|IKKE) `VERIFIED`/;

describe("Fiksrunde 4 (L-A): forbeholdet NOT VERIFIED kan ikke byttes stille (X14, X19, X22): tre eksplisitte forbehold og tre generelle vakter", () => {
  const manifest = read(COVERAGE);
  const runbook = read(RUNBOOK);
  const entry = (key: string): string => lineStartingWith(manifest, `  "${key}": {`);

  it("X14, X19, X22 (eksplisitt): upsert_env, promote_deployment og Drive-raden sier NOT VERIFIED med akkurat disse ordene", () => {
    expect(entry("vercel.upsert_env")).toContain("typen og `updated_at`-semantikken er NOT VERIFIED mot en ekte konto");
    expect(entry("vercel.promote_deployment")).toContain("anbefalingen om webhook fremfor polling er ikke funnet (NOT VERIFIED)");
    const driveRow = lineStartingWith(runbook, "| `supportsAllDrives` (og `includeItemsFromAllDrives` kun for en mappe-listing i `files.list`) |");
    expect(driveRow).toContain("`NOT VERIFIED` mot en ekte delt stasjon (ingen finnes i test;");
  });

  it("G1: hver manifestoppføring og runbook-tabellrad som sier «lest direkte» eller «bekreftet mot dokumentasjonen» sier OGSÅ at det ikke er `VERIFIED` (NOT VERIFIED eller ikke `VERIFIED`)", () => {
    const claim = /lest direkte|bekreftet mot dokumentasjonen/;
    const manifestClaims = manifest.split("\n").filter((line) => /^ {2}"[A-Za-z0-9_.]+": \{/.test(line) && claim.test(line));
    const runbookClaims = runbook.split("\n").filter((line) => line.startsWith("|") && claim.test(line));
    expect(manifestClaims.length, "vakten må faktisk ha sett manifestoppføringer").toBeGreaterThanOrEqual(10);
    expect(runbookClaims.length, "vakten må faktisk ha sett tabellrader").toBeGreaterThanOrEqual(15);
    for (const line of [...manifestClaims, ...runbookClaims]) expect(line, `mangler NOT VERIFIED / ikke \`VERIFIED\`: ${line.slice(0, 80)}`).toMatch(NEGATED_VERIFIED);
  });

  it("G2: ingen linje i manifestet eller de to runbookene PÅSTÅR «bekreftet/verifisert/VERIFIED mot en ekte ...» uten NOT/ikke rett foran", () => {
    for (const file of [COVERAGE, RUNBOOK, RUNBOOK_A]) {
      read(file).split("\n").forEach((line, index) => expect(line, `${file}:${index + 1}`).not.toMatch(POSITIVE_REAL_ACCOUNT));
    }
  });

  it("G3: manifestet har aldri et ord `VERIFIED` uten NOT/ikke foran, og i runbookene står det kun i en definisjonssetning om hva `VERIFIED` betyr", () => {
    manifest.split("\n").forEach((line, index) => expect(line, `${COVERAGE}:${index + 1}`).not.toMatch(BARE_VERIFIED_WORD));
    for (const file of [RUNBOOK, RUNBOOK_A]) {
      let definitions = 0;
      read(file).split("\n").forEach((line, index) => {
        if (!BARE_VERIFIED_WORD.test(line)) return;
        definitions += 1;
        expect(line, `${file}:${index + 1}`).toMatch(DEFINES_VERIFIED);
      });
      if (file === RUNBOOK) expect(definitions, "vakten må faktisk ha sett definisjonssetningene").toBeGreaterThanOrEqual(3);
    }
  });

  it("vaktenes regulære uttrykk selv: de fanger de stille byttene (X14, X19, X22) og slipper de ærlige formuleringene", () => {
    for (const bad of ["er VERIFIED mot en ekte konto", "bekreftet mot en ekte delt stasjon (ingen finnes i test;", "er verifisert mot en ekte leverandør", "`VERIFIED` mot ekte Vercel", "Bekreftet mot en ekte konto"]) expect(bad, bad).toMatch(POSITIVE_REAL_ACCOUNT);
    for (const good of ["er NOT VERIFIED mot en ekte konto", "`NOT VERIFIED` mot en ekte delt stasjon", "ikke bekreftet mot en ekte konto", "betyr ikke «verifisert mot en ekte leverandør»", "bekreftet mot dokumentasjonen, ikke mot en ekte konto", "ikke `VERIFIED` mot ekte Vercel"]) expect(good, good).not.toMatch(POSITIVE_REAL_ACCOUNT);
    for (const bad of ["er ikke funnet (VERIFIED), og", "`VERIFIED` er oppnådd", "typen er VERIFIED mot", "(VERIFIED)"]) expect(bad, bad).toMatch(BARE_VERIFIED_WORD);
    for (const good of ["(NOT VERIFIED)", "`NOT VERIFIED` mot", "ikke `VERIFIED`", "IKKE `VERIFIED`", "ikke «VERIFIED»", "UNVERIFIED"]) expect(good, good).not.toMatch(BARE_VERIFIED_WORD);
    for (const bad of ["lest direkte 2026-12-16 og VERIFIED", "lest direkte, bekreftet mot dokumentasjonen"]) expect(bad, bad).not.toMatch(NEGATED_VERIFIED);
    for (const good of ["lest direkte 2026-12-16; NOT VERIFIED", "lest direkte, ikke `VERIFIED`", "bekreftet mot dokumentasjonen (IKKE `VERIFIED`)"]) expect(good, good).toMatch(NEGATED_VERIFIED);
  });
});

describe("Fiksrunde 4 (L-D, L-G): parse none er konservativ (ikke «sendingens standard»), og team-regelen for Secret står i verktøybeskrivelsen", () => {
  const SLACK_ADAPTER_SOURCE = "modules/comms/src/adapters.ts";

  it("L-D: SlackAdapter-kommentaren kaller `parse: \"none\"` konservativ, sier uttrykkelig at det IKKE er sendingens standard, siterer kilden og lesedato, og sier NOT VERIFIED", () => {
    const text = read(SLACK_ADAPTER_SOURCE);
    expect(text).not.toContain("(som sendingens standard");
    expect(text).toContain("sender `parse: \"none\"` (konservativ: ingen automatisk parsing");
    expect(text).toContain("Det er IKKE «sendingens standard»");
    expect(text).toContain("https://docs.slack.dev/reference/methods/chat.postMessage/, lest 2026-12-16");
    expect(text).toMatch(/en redigering kan miste auto-lenker originalen hadde\. Effekten mot en ekte Slack er `NOT VERIFIED`/);
  });

  it("L-D: runbooken (§7.4-raden og §12.8) sier det samme: konservativ, ikke sendingens standard, en redigering kan miste auto-lenker originalen hadde, NOT VERIFIED", () => {
    const runbookText = read(RUNBOOK);
    const row = lineStartingWith(runbookText, "| `comms.edit_message` | S Slack `chat.update` |");
    for (const need of ["`parse: \"none\"` er KONSERVATIV", "IKKE «sendingens standard»", "En redigering kan derfor miste auto-lenker originalen hadde", "https://docs.slack.dev/reference/methods/chat.postMessage/", "lest direkte 2026-12-16", "`NOT VERIFIED`"]) expect(row, need).toContain(need);
    const section128 = runbookText.slice(runbookText.indexOf("### 12.8 Fiksrunde 3"));
    expect(section128).toContain("`parse: \"none\"` er konservativ (ingen automatisk parsing), ikke «sendingens standard», og en redigering kan miste auto-lenker originalen hadde");
    expect(runbookText).not.toContain("som sendingens standard: ingen automatisk lenking");
  });

  it("L-G: verktøybeskrivelsen for upsert_env (det modellen ser) sier at team-regelen kan avvise standardmålene (alle tre) og gi en feilkode, og at `target` kan angis; `encrypted` nevnes fortsatt ikke", () => {
    const line = read(INTEGRATIONS).split("\n").find((candidate) => candidate.includes('action: "upsert_env"'));
    expect(line, "linjen med upsert_env finnes").toBeDefined();
    expect(line).toContain("En valgfri Vercel-teamregel («Separate Production Secret Values») kan avvise standardmålene (alle tre med samme verdi) og gi en feilkode; angi da `target` selv");
    expect(line).not.toMatch(/encrypted/);
  });

  it("L-G: runbooken (§7.3-raden) siterer Vercels egen setning om teamregelen (15 ord, kilde-URL, lesedato), kaller regelen valgfri og at et ekte teams svar er NOT VERIFIED", () => {
    const row = lineStartingWith(read(RUNBOOK), "| `vercel.upsert_env` | S `POST /v10/projects/{idOrName}/env?upsert=true`");
    const quote = "You cannot assign Production the same secret value as another environment for the same key.";
    expect(quote.split(" ")).toHaveLength(15);
    for (const need of [`«${quote}»`, "https://vercel.com/docs/environment-variables/sensitive-environment-variables", "lest direkte 2026-12-16", "VALGFRI teampolicy", "Fiksrunde 4 (L-G)", "NOT VERIFIED"]) expect(row, need).toContain(need);
  });
});

describe("Fiksrunde 4 (delta-review 4, LOW-2 og INFO-3): tekstpåstandene i F7 og M-1 er pinnet, så de ikke kan endres stille", () => {
  it("runbooken: M-1 (topplinjen og §9), D-526-tillegget, Q-forslag A, «IKKE et kapabilitetstap» og testtallet 699 står som påstått", () => {
    const text = read(RUNBOOK);
    for (const need of [
      "mens rot-listingen (kunnskapskilden `whole_drive`) IKKE sender den",
      "KUN for en mappe-listing (fiksrunde 4, M-1: rot-listingen `whole_drive` sender den ikke, så den ser ikke delte stasjoner)",
      "**Tillegg fiksrunde 3 og 4 (flagg-uavhengige transportendringer):**",
      "så flagg AV er ikke byte-lik `main` på HTTP-nivå for Drive",
      "det er IKKE et kapabilitetstap: en lesbar Config-verdi skrives fortsatt (`sensitive: false` gir `type: plain`)",
      "| hele `modules/comms/test` | 51 filer, **699 tester, alle bestått**"
    ]) expect(text, need).toContain(need);
  });

  it("kommentaren i drive-source.ts, .env.example og KNOWLEDGE_SOURCES.md sier at whole_drive ikke gir innholdet i delte stasjoner, og at rot-listing av delte stasjoner er DEFERRED", () => {
    const source = read("modules/knowledge/src/drive-source.ts");
    expect(source).toContain("den gir IKKE innholdet i delte stasjoner");
    expect(source).toContain("Rot-listing av delte stasjoner er `DEFERRED` (D-41-gap)");
    expect(read(".env.example")).toContain("whole_drive:true (Min disk og det som er delt med deg; ikke innholdet i delte stasjoner)");
    expect(read("docs/runbooks/KNOWLEDGE_SOURCES.md")).toContain("Min disk og det som er delt med deg, ikke innholdet i delte stasjoner: rot-listing av delte stasjoner er `DEFERRED`");
  });

  it("INFO-3: Slack-sitatet i runbooken har riktig ordtall (14) og står i raden for comms.edit_message", () => {
    const row = lineStartingWith(read(RUNBOOK), "| `comms.edit_message` | S Slack `chat.update` |");
    const quote = "By default, URLs will be hyperlinked. Set parse to none to remove the hyperlinks.";
    expect(quote.split(" ")).toHaveLength(14);
    expect(row).toContain(`«${quote}», 14 ord`);
  });
});

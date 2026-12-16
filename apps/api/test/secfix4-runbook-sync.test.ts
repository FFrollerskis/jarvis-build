import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX4 DOKUMENTVAKT (ren filanalyse, ingen database): runbooken `docs/runbooks/WPSECFIX4_KILL_SWITCH_ROUTES.md` lister HVER rute under sin klasse (§3.1-§3.7) og HVER planlagte kjøring under sin klasse (§4), og registeret
 * `config/security/kill-switch-routes.json` er fasit. Testen feller når en rute/jobb står på feil klasse i runbooken, mangler der, eller står der uten å finnes i registeret, når antallene i teksten er feil, og når kodene runbooken
 * lover til eieren (svarform og loggmelding) ikke lenger finnes i bremsemodulen.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const RUNBOOK = read("docs/runbooks/WPSECFIX4_KILL_SWITCH_ROUTES.md");
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as { routes: Array<{ route: string; class: string }>; jobs: Array<{ job: string; class: string }> };
const ROUTE_CLASSES = ["effect", "config", "stop", "exempt", "inbound", "guarded", "read"] as const;

/** Teksten i runbooken fra overskriften som starter med `start` til neste overskrift på samme eller høyere nivå. */
function section(start: string): string {
  const at = RUNBOOK.indexOf(start);
  expect(at, `overskrift «${start}» finnes`).toBeGreaterThanOrEqual(0);
  const rest = RUNBOOK.slice(at + start.length);
  const next = rest.search(/\n#{2,3} /);
  return next === -1 ? rest : rest.slice(0, next);
}
const ticked = (text: string): string[] => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);

describe("SECFIX4 runbook og register er enige", () => {
  it("hver rute står under SIN klasse i §3 (ingen mangler, ingen ekstra, ingen på feil klasse), og antallet i overskriften stemmer", () => {
    ROUTE_CLASSES.forEach((cls, index) => {
      const heading = `### 3.${index + 1} \`${cls}\``;
      const body = section(heading);
      const expected = REGISTER.routes.filter((r) => r.class === cls).map((r) => r.route.replace(/^POST /, "")).sort();
      const listed = [...new Set(ticked(body).filter((t) => t.startsWith("/")))].sort();
      expect(listed, `${cls}: rutene i runbooken`).toEqual(expected);
      expect(RUNBOOK, `${cls}: antall i overskriften`).toContain(`${heading} (${expected.length})`);
    });
  });

  it("effekt-rutene er NØYAKTIG disse ti, i registeret OG i runbooken (en rute som stille flyttes ut av effect i begge filer feller testen)", () => {
    const EFFECT = [
      "/personal/family/bootstrap", "/personal/family/data-tenant", "/personal/family/delegation/grant", "/personal/family/invitation/accept", "/personal/family/invite", "/personal/family/share/grant",
      "/vision/capture/pending", "/vision/capture/request", "/vision/capture/upload", "/worker/tick"
    ];
    expect(REGISTER.routes.filter((r) => r.class === "effect").map((r) => r.route.replace(/^POST /, "")).sort()).toEqual(EFFECT);
    expect([...new Set(ticked(section("### 3.1 `effect`")).filter((t) => t.startsWith("/")))].sort()).toEqual(EFFECT);
  });

  it("hver planlagt kjøring står på SIN klasse i §4 (radens jobbnavn er nøyaktig registerets for klassen), og antallet i raden stemmer", () => {
    const body = section("## 4. Planlagte kjøringer i api-prosessen");
    const jobNames = new Set(REGISTER.jobs.map((j) => j.job));
    for (const cls of ["effect", "guarded", "config", "stop", "exempt", "read"]) {
      const expected = REGISTER.jobs.filter((j) => j.class === cls).map((j) => j.job).sort();
      const row = body.split("\n").find((line) => line.startsWith(`| \`${cls}\` (`));
      expect(row, `${cls}: rad i §4`).toBeDefined();
      const listed = [...new Set(ticked(row!).filter((t) => jobNames.has(t)))].sort();
      expect(listed, `${cls}: jobbene i runbooken`).toEqual(expected);
      expect(row, `${cls}: antall i raden`).toContain(`| \`${cls}\` (${expected.length}) |`);
    }
  });

  it("totaltallene i runbooken (ruter og jobber) er registerets", () => {
    expect(RUNBOOK).toContain(`${REGISTER.routes.length} ruter, ${REGISTER.jobs.length} jobber`);
    expect(RUNBOOK).toContain(`## 4. Planlagte kjøringer i api-prosessen (${REGISTER.jobs.length})`);
  });

  it("kodene runbooken lover eieren (svarform og loggmelding) finnes i bremsemodulen, og runbooken sier ikke noe annet", () => {
    const module = read("apps/api/src/kill-switch-brake.ts");
    for (const token of ["effect_blocked", "kill_switch_active", "kill_switch_unreadable", "sweep_skipped_kill_switch", "effect_route_refused_kill_switch", "kill_switch_register_invalid"]) {
      expect(module, `modulen har ${token}`).toContain(token);
      expect(RUNBOOK, `runbooken nevner ${token}`).toContain(token);
    }
    expect(RUNBOOK).toContain("COPY config ./config");
    expect(read("infra/local/api.Dockerfile")).toContain("COPY config ./config");
  });
});

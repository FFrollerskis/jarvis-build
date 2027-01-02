import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ORG_DIRECT_WRITE_SOURCES } from "@jarvis/core";
import { ORG_DIRECT_WRITERS, ORG_DIRECT_WRITERS_WITHOUT_ROUTE, UNGATED_BASELINE, type OrgWriterStatus } from "./support/org-direct-writers.ts";
import { routeBlocks } from "./support/route-auth-ast.ts";

/**
 * WP-MC9 del d (D4) VAKT (ren kildeanalyse): inventaret over direkte skrivere dekker hver skrive-rute i kill-switch-registeret nøyaktig én gang, bevisene peker på kode som finnes, og tallet uten port kan bare gå ned.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
/** Uten hele kommentarlinjer, så omtale i kommentarer aldri teller som bevis. */
const code = (rel: string): string => read(rel).split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");

interface Register { routes: Array<{ route: string; file: string; class: string }> }
const REGISTER = JSON.parse(read("config/security/kill-switch-routes.json")) as Register;
const BY_ROUTE = new Map(ORG_DIRECT_WRITERS.map((e) => [e.route, e]));
const pathOf = (route: string): string => route.slice(route.indexOf(" ") + 1);
const routesWith = (status: OrgWriterStatus): string[] => ORG_DIRECT_WRITERS.filter((e) => e.status === status).map((e) => pathOf(e.route)).sort();

describe("D4: dekning og ratchet", () => {
  it("hver skrive-rute i registeret har nøyaktig én oppføring, og ingen oppføring er foreldet", () => {
    const inventory = ORG_DIRECT_WRITERS.map((e) => e.route);
    expect(new Set(inventory).size, "duplikat i inventaret").toBe(inventory.length);
    expect([...inventory].sort()).toEqual(REGISTER.routes.map((r) => r.route).sort());
  });

  it("antallet uten port er nøyaktig grunnlinjen (flere: gi ruten port; færre: senk grunnlinjen - den kan bare gå ned)", () => {
    expect(routesWith("ungated").length).toBe(UNGATED_BASELINE);
  });

  it("webhooks fra leverandører (register-klasse inbound) er ALLE stengt av porten", () => {
    for (const route of REGISTER.routes.filter((r) => r.class === "inbound")) expect(BY_ROUTE.get(route.route)?.status, route.route).toBe("port");
  });

  it("en skrive-klasse kan ikke merkes lesing (unntatt DAV-lesingene som er `guarded` for bremsen), og de fritatte statusene er lukkede lister", () => {
    const writing = new Set(REGISTER.routes.filter((r) => ["config", "effect", "stop", "guarded", "inbound"].includes(r.class)).map((r) => pathOf(r.route)));
    expect(routesWith("read").filter((p) => writing.has(p))).toEqual(["/personal/dav/get", "/personal/dav/list"]);
    expect(routesWith("owner_platform")).toEqual(["/empire/tier", "/infra/degrade", "/infra/pause", "/infra/resume", "/owner/ai-egress", "/owner/business-tenants", "/owner/experience-ledger/correct", "/owner/experience-ledger/forget", "/owner/knowledge-gaps/dismiss", "/owner/memory-data"]);
    expect(routesWith("dev")).toEqual(["/tools/critical-demo", "/worker/tick"]);
    expect(routesWith("identity")).toEqual([
      "/devices/challenge", "/devices/register", "/owner/identity-links", "/recovery/cancel", "/recovery/confirm", "/recovery/contact/cancel", "/recovery/request", "/session/authorize", "/session/switch-org", "/voice/session/authorize"
    ]);
  });
});

describe("D4: bevisene", () => {
  const serverPaths = ORG_DIRECT_WRITERS.filter((e) => e.evidence?.inRoute !== undefined).map((e) => pathOf(e.route));
  const inServer = routeBlocks("apps/api/src/server.ts", read("apps/api/src/server.ts"), serverPaths, { requirePost: true });
  const inPersonal = routeBlocks("apps/api/src/personal-routes.ts", read("apps/api/src/personal-routes.ts"), serverPaths, { requirePost: false });

  it("hver port- og gateway-oppføring har bevis", () => {
    for (const entry of ORG_DIRECT_WRITERS) if (entry.status === "port" || entry.status === "gateway") expect(entry.evidence, entry.route).toBeDefined();
  });

  it("filen i beviset finnes og inneholder teksten, og ruten sender skrivingen dit", () => {
    const problems: string[] = [];
    for (const entry of ORG_DIRECT_WRITERS) {
      const evidence = entry.evidence;
      if (evidence === undefined) continue;
      if (!existsSync(join(ROOT, evidence.file))) { problems.push(`${entry.route}: mangler fil ${evidence.file}`); continue; }
      if (!code(evidence.file).includes(evidence.needle)) problems.push(`${entry.route}: ${evidence.file} inneholder ikke ${evidence.needle}`);
      if (evidence.inRoute !== undefined) {
        const block = inServer.get(pathOf(entry.route)) ?? inPersonal.get(pathOf(entry.route));
        if (block === undefined) problems.push(`${entry.route}: fant ingen rute-blokk`);
        else if (!block.text.includes(evidence.inRoute)) problems.push(`${entry.route}: rute-blokken inneholder ikke ${evidence.inRoute}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("skriverne uten rute har et bevis som finnes", () => {
    for (const writer of ORG_DIRECT_WRITERS_WITHOUT_ROUTE) expect(code(writer.evidence.file), writer.name).toContain(writer.evidence.needle);
  });

  it("hver kilde i core har minst ett kallsted, og ingen kallsted bruker en ukjent kilde", () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const item of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${item.name}`;
        if (item.isDirectory()) walk(rel);
        else if (rel.endsWith(".ts")) files.push(rel);
      }
    };
    for (const pkg of readdirSync(join(ROOT, "modules"), { withFileTypes: true })) if (pkg.isDirectory() && existsSync(join(ROOT, "modules", pkg.name, "src"))) walk(`modules/${pkg.name}/src`);
    // WP-JX6a: en direkte skriver kan også stå i API-appen (identitetsprofilens lager); kallsteder der telles og kontrolleres likt.
    walk("apps/api/src");
    const used = new Set<string>();
    for (const file of files) for (const match of code(file).matchAll(/assertOrgDirectWrite\([^;]*?"([a-z_]+)"\)/g)) used.add(match[1] as string);
    expect([...used].sort()).toEqual([...ORG_DIRECT_WRITE_SOURCES].sort());
  });
});

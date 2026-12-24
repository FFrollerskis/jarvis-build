import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PER_ORG_UNSUPPORTED_CONNECTORS, perOrgRegistrationProblem } from "@jarvis/contracts";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { CONNECTOR_REGISTRY } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { connectorCatalogFrom, runVaultRefsCli, type VaultRefsCliContext } from "../src/vault-refs-cli.ts";

/**
 * WP-SECFIX3 (L4, F-3): `vault-refs register` avviser per-org-registrering for connectorer der transporten leser GLOBAL konfig ved siden av credentialen (refresh-OAuth, global base-URL, global leverandorkonto).
 *  - avvisningen skjer FOR databasen (poolen er en felle som kaster), i dry-run og med --confirm, og skriver ingenting;
 *  - den dekker hele lista, baade via --connector og via den statiske refen (alle refs i registeret), og standarden er FAIL CLOSED (utelatt felt = kanonisk liste);
 *  - en annen connector registreres som for (kontroll), over HELE connector-registeret;
 *  - drift-vakter: hver id finnes i registeret, ingen ref deles med en connector utenfor lista, og hver global `*_BASE_URL`-/`*_REFRESH_TOKEN`-lesing i kompositionsrota hoerer til lista.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const NOW = new Date("2026-12-01T12:00:00.000Z");
const T = "tenant-secfix3-cli";
const OWNER = "person-owner";
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;
const catalog = connectorCatalogFrom(CONNECTOR_REGISTRY);

let db: Mc3Db;
let seq = 0;

/** Samme katalog som `vault-refs-main.ts` (det ekte connector-registeret + den interne markoeren); INGEN `perOrgUnsupported`: standarden gjelder. */
function context(over: Partial<VaultRefsCliContext>, io: { out: string[]; err: string[] }): VaultRefsCliContext {
  return {
    owner: { owner_person_id: OWNER }, pool: db.admin, env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" }, now: () => NOW,
    knownConnectorIds: catalog.knownConnectorIds, connectorCredentialRefs: catalog.connectorCredentialRefs, reservedCredentialRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF]),
    io: { out: (l) => io.out.push(l), err: (l) => io.err.push(l) }, ...over
  };
}
async function cli(argv: string[], over: Partial<VaultRefsCliContext> = {}): Promise<{ code: number; out: string; err: string }> {
  const io = { out: [] as string[], err: [] as string[] };
  const code = await runVaultRefsCli(argv, context(over, io));
  return { code, out: io.out.join("\n"), err: io.err.join("\n") };
}
const register = (extra: string[]): string[] => {
  seq += 1;
  return ["register", "--tenant", T, "--environment", "prod", "--purpose", "integration", "--name", `secfix3-${seq}`, "--risk-class", "C", "--job-classes", "interactive,background_job", "--last-rotated", "2026-11-20", ...extra];
};
const refCount = async (): Promise<number> => (await db.admin.query("SELECT count(*)::int AS n FROM secret_refs")).rows[0].n as number;

beforeAll(async () => {
  db = await startMc3Db("secfix3-per-org-cli");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business')", [T]);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("lista: kobling til connector-registeret", () => {
  it("hver id i lista finnes i connector-registeret og er en bygd connector (ingen foreldede oppforinger)", () => {
    const byId = new Map(CONNECTOR_REGISTRY.map((c) => [c.id, c]));
    for (const id of PER_ORG_UNSUPPORTED_CONNECTORS.keys()) {
      expect(byId.has(id), id).toBe(true);
      expect(byId.get(id)?.category, id).not.toBe("backlog");
    }
    expect([...PER_ORG_UNSUPPORTED_CONNECTORS.keys()].sort()).toEqual([
      "dropbox", "fiken", "grafana", "home_assistant", "jira", "make", "microsoft_outlook", "n8n", "neonomics", "onedrive", "pipedrive", "prometheus", "spotify", "stripe", "vipps", "wallester"
    ]);
  });

  it("ingen ref i lista deles med en connector UTENFOR lista (da ville en registrering via den refen vaert tillatt for den andre)", () => {
    const owners = new Map<string, Set<string>>();
    for (const c of CONNECTOR_REGISTRY) for (const ref of [...c.credential_refs, ...(c.optional_credential_refs ?? [])]) owners.set(ref, (owners.get(ref) ?? new Set()).add(c.id));
    for (const id of PER_ORG_UNSUPPORTED_CONNECTORS.keys()) {
      const def = CONNECTOR_REGISTRY.find((c) => c.id === id);
      for (const ref of [...(def?.credential_refs ?? []), ...(def?.optional_credential_refs ?? [])]) {
        for (const other of owners.get(ref) ?? []) expect(PER_ORG_UNSUPPORTED_CONNECTORS.has(other), `${ref} deles av ${id} og ${other}`).toBe(true);
      }
    }
  });

  it("drift: hver global *_BASE_URL-/*_REFRESH_TOKEN-lesing og hver setSecret-skriving i api/worker hoerer til en connector i lista", () => {
    const owners = new Map<string, string[]>();
    for (const c of CONNECTOR_REGISTRY) for (const ref of [...c.credential_refs, ...(c.optional_credential_refs ?? [])]) owners.set(ref, [...(owners.get(ref) ?? []), c.id]);
    const found = new Set<string>();
    for (const file of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"]) {
      const code = readFileSync(resolve(REPO, file), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
      for (const m of code.matchAll(/\.get\(\s*"(JARVIS_[A-Z0-9_]+)"/g)) if (/_(BASE_URL|REFRESH_TOKEN)$/.test(m[1] as string)) found.add(m[1] as string);
      for (const m of code.matchAll(/setSecret\(\s*"(JARVIS_[A-Z0-9_]+)"/g)) found.add(m[1] as string);
    }
    // alle kjente: lista under maa dekke minst disse (en ny global lesing uten en oppforing feiler her)
    expect([...found].sort()).toEqual([
      "JARVIS_DROPBOX_REFRESH_TOKEN", "JARVIS_FIKEN_REFRESH_TOKEN", "JARVIS_GRAFANA_API_BASE_URL", "JARVIS_HA_BASE_URL", "JARVIS_JIRA_BASE_URL", "JARVIS_MAKE_API_BASE_URL", "JARVIS_MICROSOFT_REFRESH_TOKEN", "JARVIS_N8N_API_BASE_URL",
      "JARVIS_PIPEDRIVE_BASE_URL", "JARVIS_PROMETHEUS_API_BASE_URL", "JARVIS_SPOTIFY_REFRESH_TOKEN", "JARVIS_WALLESTER_API_BASE_URL"
    ]);
    for (const ref of found) {
      const connectors = owners.get(ref) ?? [];
      expect(connectors.length, `${ref} har ingen eier i connector-registeret`).toBeGreaterThan(0);
      for (const id of connectors) expect(PER_ORG_UNSUPPORTED_CONNECTORS.has(id), `${ref} (${id}) mangler i PER_ORG_UNSUPPORTED_CONNECTORS`).toBe(true);
    }
  });

  it("perOrgRegistrationProblem: connector avgjor alene; ellers refen mot lista; ukjent ref og null er lov; en delt Microsoft-ref treffer", () => {
    expect(perOrgRegistrationProblem({ connector_id: "dropbox", credential_ref: null })).toEqual({ connector_id: "dropbox", reason: "refresh_oauth_global" });
    expect(perOrgRegistrationProblem({ connector_id: "grafana", credential_ref: "JARVIS_NOTION_API_KEY" }, catalog.connectorCredentialRefs)).toEqual({ connector_id: "grafana", reason: "base_url_global" });
    expect(perOrgRegistrationProblem({ connector_id: null, credential_ref: "JARVIS_STRIPE_SECRET_KEY" }, catalog.connectorCredentialRefs)).toEqual({ connector_id: "stripe", reason: "provider_global" });
    expect(perOrgRegistrationProblem({ connector_id: null, credential_ref: "JARVIS_MICROSOFT_CLIENT_ID" }, catalog.connectorCredentialRefs)?.reason).toBe("refresh_oauth_global");
    expect(perOrgRegistrationProblem({ connector_id: null, credential_ref: "JARVIS_STRIPE_SECRET_KEY" })).toBeNull(); // uten ref-katalog kan kun connector-id avgjore
    expect(perOrgRegistrationProblem({ connector_id: "slack", credential_ref: "JARVIS_SLACK_BOT_TOKEN" }, catalog.connectorCredentialRefs)).toBeNull();
    expect(perOrgRegistrationProblem({ connector_id: null, credential_ref: "EN_EGEN_REF" }, catalog.connectorCredentialRefs)).toBeNull();
    expect(perOrgRegistrationProblem({ connector_id: null, credential_ref: null }, catalog.connectorCredentialRefs)).toBeNull();
    expect(perOrgRegistrationProblem({ connector_id: "slack", credential_ref: null }, catalog.connectorCredentialRefs, new Map([["slack", "base_url_global"]]))).toEqual({ connector_id: "slack", reason: "base_url_global" });
  });
});

describe("register avviser per-org-registrering for de ikke-stottede connectorene (FOR databasen)", () => {
  const unsupportedIds = [...PER_ORG_UNSUPPORTED_CONNECTORS.keys()];

  for (const id of unsupportedIds) {
    it(`${id}: --connector gir exit 3 med koden og arsaken, i dry-run OG med --confirm, uten a rore databasen`, async () => {
      const reason = PER_ORG_UNSUPPORTED_CONNECTORS.get(id);
      for (const confirm of [[], ["--confirm", T]]) {
        const res = await cli(register(["--connector", id, ...confirm]), { pool: explode });
        expect(res.code, res.err).toBe(3);
        expect(res.err).toContain(`avvist: per_org_unsupported:${id}:${reason}`);
        expect(res.err).toContain("ingenting er endret");
        expect(res.out).not.toContain("Plan");
      }
    });
  }

  it("--credential-ref alene (uten --connector): ALLE refs til de ikke-stottede connectorene avvises, og koden navngir en connector i lista", async () => {
    let checked = 0;
    for (const id of unsupportedIds) {
      for (const ref of catalog.connectorCredentialRefs.get(id) ?? []) {
        const res = await cli(register(["--credential-ref", ref]), { pool: explode });
        expect(res.code, `${id}/${ref}: ${res.err}`).toBe(3);
        const named = /per_org_unsupported:([a-z_0-9]+):/.exec(res.err)?.[1] as string;
        expect(PER_ORG_UNSUPPORTED_CONNECTORS.has(named), `${ref} -> ${named}`).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it("meldingen bærer aldri brukerens egen tekst: kun connector-id-en fra lista og en fast arsakstekst", async () => {
    const res = await cli(register(["--connector", "dropbox", "--credential-ref", "JARVIS_DROPBOX_TOKEN"]), { pool: explode });
    expect(res.code).toBe(3);
    expect(res.err).not.toContain("JARVIS_DROPBOX_TOKEN");
    expect(res.err).toMatch(/^avvist: per_org_unsupported:dropbox:refresh_oauth_global: /);
  });

  it("standarden er FAIL CLOSED: uten `perOrgUnsupported` i konteksten gjelder den kanoniske lista, og et eksplisitt tomt kart slipper den (kun for tester)", async () => {
    const closed = await cli(register(["--connector", "stripe"]), { pool: explode });
    expect(closed.code).toBe(3);
    const before = await refCount();
    const open = await cli([...register(["--connector", "stripe"]), "--confirm", T], { perOrgUnsupported: new Map() });
    expect(open.code, open.err).toBe(0);
    expect(await refCount()).toBe(before + 1);
  });

  it("prosess-inngangen overstyrer ikke lista (vault-refs-main.ts sender ikke `perOrgUnsupported`)", () => {
    const code = readFileSync(resolve(REPO, "apps/api/src/vault-refs-main.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/perOrgUnsupported/);
    expect(code).toMatch(/runVaultRefsCli\(/);
  });

  it("require-rotation, revoke og retire (eksisterende rader) er IKKE rammet: kun NY registrering avvises", async () => {
    const dry = await cli(["require-rotation", "--tenant", T, "--trigger", "leak", "--connector", "dropbox"]);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.err).not.toContain("per_org_unsupported");
  });
});

describe("kontroll: alle andre connectorer registreres som for (HELE connector-registeret)", () => {
  const supported = CONNECTOR_REGISTRY.filter((c) => !PER_ORG_UNSUPPORTED_CONNECTORS.has(c.id));

  it("hver connector utenfor lista kan registreres (dry-run exit 0), via --connector og via hver av sine statiske refs", async () => {
    expect(supported.length).toBeGreaterThan(30);
    for (const c of supported) {
      const byConnector = await cli(register(["--connector", c.id]));
      expect(byConnector.code, `${c.id}: ${byConnector.err}`).toBe(0);
      for (const ref of [...c.credential_refs, ...(c.optional_credential_refs ?? [])]) {
        const byRef = await cli(register(["--credential-ref", ref]));
        expect(byRef.code, `${c.id}/${ref}: ${byRef.err}`).toBe(0);
      }
    }
  }, 120_000);

  it("en registrering med --confirm for en stottet connector skrives (slack), og en egendefinert ref uten connector er lov", async () => {
    const before = await refCount();
    const slack = await cli([...register(["--connector", "slack", "--credential-ref", "JARVIS_SLACK_BOT_TOKEN"]), "--confirm", T]);
    expect(slack.code, slack.err).toBe(0);
    const custom = await cli([...register(["--credential-ref", "EN_EGEN_REF_FOR_ORG"]), "--confirm", T]);
    expect(custom.code, custom.err).toBe(0);
    expect(await refCount()).toBe(before + 2);
  });
});

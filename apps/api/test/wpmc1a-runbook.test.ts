import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_AUTH_STRENGTH_POLICY, IdpFailureCodeSchema, OWNER_STEP_UP_CHANNELS, STEPUP_BOUND_FLAG_GROUPS } from "@jarvis/contracts";
import { VERIFIED_LOGIN_TTL_MS } from "@jarvis/core";
import { P_MEMBER, P_OWNER, T_LOGIN, T_OWNER, startMc1aDb, type Mc1aDb } from "../../../modules/core/test/support/mc1a-db.ts";
import { OIDC_CALLBACK_PATH, OIDC_LINKS_PATH, OIDC_START_PATH } from "../src/oidc-routes.ts";

/**
 * WP-MC1a K9: runbooken er et KRAV på hva eieren skal gjøre, så den må ikke råtne uten at noe feiler. Låst her:
 *  A. variabeltabellen (§2) er NØYAKTIG de variablene wiringen leser, med standardverdier og grenser fra koden (og `.env.example`);
 *  B. standardtabellen for acr/amr (§4) er `DEFAULT_AUTH_STRENGTH_POLICY`;
 *  C. revisjonstypene (§6) er NØYAKTIG de koden skriver; HVER SQL-snippet kjøres mot en ekte, migrert database med realistiske rader;
 *  D. feilkodetabellene (§9) dekker ALLE adapterkoder, tjenestekoder og koblingsavvisninger (og ingen foreldede), og HTTP-kategoriene er de rutene bruker;
 *  E. tall og stier i teksten (TTL, tidsavbrudd, cache, retry-after, ruter, bekreftelsesfraser) er de i koden;
 *  F. utrullingsrekkefølgen (§8) er bindende (flagget slås på SIST), og `.env.example`/personvernoversikten peker på runbooken;
 *  G. statusord og personvern (ingen «VERIFIED» uten NOT_, ingen e-postadresser).
 */
const root = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
const read = (rel: string): string => readFileSync(root(rel), "utf8");
const RUNBOOK_PATH = "docs/runbooks/WPMC1A_OIDC_ADAPTER.md";
const RUNBOOK = read(RUNBOOK_PATH);

function section(from: RegExp, to: RegExp | undefined): string {
  const start = RUNBOOK.search(from);
  expect(start, `fant ikke seksjonen ${String(from)}`).toBeGreaterThanOrEqual(0);
  const rest = RUNBOOK.slice(RUNBOOK.indexOf("\n", start) + 1);
  const end = to === undefined ? -1 : rest.search(to);
  return end < 0 ? rest : rest.slice(0, end);
}
const rowsOf = (text: string): string[][] => text.split("\n").filter((l) => l.startsWith("| `")).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
const ticks = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
const unique = (xs: string[]): string[] => [...new Set(xs)].sort();

const wiring = read("apps/api/src/oidc-wiring.ts");
const routes = read("apps/api/src/oidc-routes.ts");
const loginService = read("modules/core/src/services/oidc-login-service.ts");
const linkService = read("modules/core/src/services/idp-link-service.ts");
const attemptStore = read("modules/core/src/services/oidc-attempt-store.ts");
const clientSrc = read("packages/provider-adapters/src/oidc/client.ts");

describe("struktur: seksjonene 0-12 finnes i rekkefølge", () => {
  it("overskriftene `## 0.` til `## 12.` står i stigende rekkefølge", () => {
    const positions = Array.from({ length: 13 }, (_, i) => RUNBOOK.search(new RegExp(`^## ${i}\\. `, "m")));
    for (const [i, position] of positions.entries()) expect(position, `seksjon ${i}`).toBeGreaterThanOrEqual(0);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("A: variabeltabellen (§2) er koden", () => {
  const sec = section(/^## 2\. /m, /^## 3\. /m);
  const rows = rowsOf(sec);
  const names = unique([...wiring.matchAll(/"(JARVIS_OIDC[A-Z_]*)"/g)].map((m) => m[1] as string));

  it("radene er NØYAKTIG variablene wiringen leser, hver én gang", () => {
    const documented = rows.map((r) => ticks(r[0] ?? "")[0] as string);
    expect(unique(documented)).toEqual(names);
    expect(documented.length).toBe(new Set(documented).size);
  });

  it("heltallsvariablenes standard og grenser er de i koden (`int(navn, standard, min, maks)`), og står likt i .env.example", () => {
    const example = read(".env.example");
    const calls = [...wiring.matchAll(/int\("(JARVIS_OIDC_[A-Z_]+)", ([0-9_]+), ([0-9_]+), ([0-9_]+)\)/g)];
    expect(calls.length).toBe(5);
    for (const call of calls) {
      const [, name, def, min, max] = call as unknown as [string, string, string, string, string];
      const row = rows.find((r) => ticks(r[0] ?? "")[0] === name);
      expect(row, name).toBeDefined();
      const clean = (v: string): string => v.replace(/_/g, "");
      expect(row![2], `grenser for ${name}`).toContain(`${clean(min)}..${clean(max)}`);
      if (name !== "JARVIS_OIDC_MAX_AUTH_AGE_SECONDS") {
        expect(ticks(row![1] ?? ""), `standard for ${name}`).toEqual([clean(def)]);
        expect(example, `.env.example for ${name}`).toMatch(new RegExp(`^# ${name}=${clean(def)}\\b`, "m"));
      } else {
        expect(row![1]).toContain("tom");
      }
    }
  });

  it("tekstvariablenes standard er de i koden: scopes, algoritmer, minste styrke og tom hemmelighet = offentlig klient", () => {
    const row = (name: string): string[] => rows.find((r) => ticks(r[0] ?? "")[0] === name) as string[];
    expect(wiring).toContain('? ["openid"]');
    expect(ticks(row("JARVIS_OIDC_SCOPES")[1] ?? "")).toEqual(["openid"]);
    expect(wiring).toContain('["RS256", "ES256"]');
    expect(ticks(row("JARVIS_OIDC_ALGS")[1] ?? "")).toEqual(["RS256,ES256"]);
    expect(wiring).toContain('?? "active"');
    expect(ticks(row("JARVIS_OIDC_MIN_AUTH_STRENGTH")[1] ?? "")).toEqual(["active"]);
    expect(row("JARVIS_OIDC_CLIENT_SECRET_REF")[1]).toContain("offentlig klient");
    expect(wiring).toContain('"client_secret_basic"');
    // `.env.example` viser de samme standardene
    const example = read(".env.example");
    expect(example).toMatch(/^# JARVIS_OIDC_SCOPES=openid\b/m);
    expect(example).toMatch(/^# JARVIS_OIDC_ALGS=RS256,ES256\b/m);
    expect(example).toMatch(/^# JARVIS_OIDC_MIN_AUTH_STRENGTH=active\b/m);
  });

  it("grensene i teksten (maks 8 scopes/redirect-URI-er, 256 tegn klient-id) er de adapteren håndhever", () => {
    expect(clientSrc).toContain("redirectUris.length > 8");
    expect(clientSrc).toContain("scopes.length > 8");
    expect(clientSrc).toContain("{1,256}$/.test(config.clientId)");
  });
});

describe("B: standardtabellen for acr/amr (§4) er DEFAULT_AUTH_STRENGTH_POLICY", () => {
  const sec = section(/^## 4\. /m, /^## 5\. /m);
  const rows = sec.split("\n").filter((l) => /^\| [0-9] \|/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

  it("tre regler, i samme rekkefølge og med samme verdier som koden", () => {
    expect(rows).toHaveLength(DEFAULT_AUTH_STRENGTH_POLICY.active.length);
    const [r1, r2, r3] = DEFAULT_AUTH_STRENGTH_POLICY.active;
    expect(new Set(ticks(rows[0]![1] ?? "").filter((t) => t !== "acr"))).toEqual(new Set(r1!.acr));
    expect(new Set(ticks(rows[1]![1] ?? "").filter((t) => t !== "amr"))).toEqual(new Set(r2!.amr_any));
    expect(new Set(ticks(rows[2]![1] ?? "").filter((t) => t !== "amr"))).toEqual(new Set(r3!.amr_all));
    expect(r1!.amr_any).toBeUndefined();
    expect(r2!.acr).toBeUndefined();
  });

  it("teksten sier at `signed` aldri kan gis og at tabellen er NOT_VERIFIED mot en konkret IdP", () => {
    expect(sec).toContain("`signed` finnes ikke som mulig verdi");
    expect(sec).toContain("`NOT_VERIFIED`");
    expect(sec).toContain("JARVIS_OIDC_MIN_AUTH_STRENGTH=active");
  });
});

describe("C: revisjonstypene (§6) er koden, og SQL-snippetene kjører mot en ekte database", () => {
  const sec = section(/^## 6\. /m, /^## 7\. /m);
  const rows = rowsOf(sec.slice(0, sec.indexOf("```sql")));

  it("typetabellen er NØYAKTIG typene koden skriver (login-tjeneste og koblingstjeneste), med riktig beslutning", () => {
    const inCode = unique([...(loginService + linkService).matchAll(/"((?:oidc_login|idp_link)_[a-z]+)"/g)].map((m) => m[1] as string));
    expect(unique(rows.map((r) => ticks(r[0] ?? "")[0] as string))).toEqual(inCode);
    const decisions = Object.fromEntries(rows.map((r) => [ticks(r[0] ?? "")[0], ticks(r[1] ?? "")[0]]));
    expect(decisions).toEqual({
      oidc_login_verified: "ALLOW", oidc_login_failed: "DENY", oidc_login_unlinked: "DENY",
      idp_link_created: "ALLOW", idp_link_reactivated: "ALLOW", idp_link_unchanged: "ALLOW", idp_link_revoked: "ALLOW", idp_link_denied: "DENY"
    });
    for (const [type, decision] of Object.entries(decisions)) {
      const where = type.startsWith("oidc_login") ? loginService : linkService;
      if (type === "oidc_login_failed" || type === "oidc_login_unlinked") expect(loginService).toContain('decision: "DENY"');
      else expect(where, type).toMatch(new RegExp(`type: "${type}", decision: "${decision}"`));
    }
  });

  it("subject_ref er definert som i koden (32 hex av SHA-256 over issuer, linjeskift, subject)", () => {
    expect(linkService).toContain('createHash("sha256").update(`${issuer}\\n${subject}`, "utf8").digest("hex").slice(0, 32)');
    expect(sec).toContain("de første 32 heksadesimale tegnene av SHA-256 over `issuer`, linjeskift og `subject`");
  });

  describe("SQL-snippetene", () => {
    let db: Mc1aDb;
    const snippets = [...sec.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => (m[1] as string).trim());

    beforeAll(async () => {
      db = await startMc1aDb("mc1a-runbook");
      await db.admin.query(
        "INSERT INTO identity_provider_links (link_id, tenant_id, person_id, issuer, subject, linked_by, approval_ref) VALUES ('idpl_runbook_1', $1, $2, 'https://idp.example.test', 'sub-1', $2, 'session:s1:d1'), ('idpl_runbook_2', $1, $3, 'https://idp.example.test', 'sub-2', $2, 'session:s1:d1')",
        [T_OWNER, P_OWNER, P_MEMBER]
      );
      for (const [type, decision, reason] of [["oidc_login_failed", "DENY", "idp_unavailable"], ["oidc_login_failed", "DENY", "idp_unavailable"], ["oidc_login_failed", "DENY", "id_token_expired"], ["oidc_login_verified", "ALLOW", "verified"], ["idp_link_created", "ALLOW", "explicit_owner_action"], ["tool.denied", "DENY", "irrelevant"]]) {
        await db.admin.query("INSERT INTO audit_events (tenant_id, person_id, type, decision, reason, payload) VALUES ($1, $2, $3, $4, $5, '{}')", [T_LOGIN, "system", type, decision, reason]);
      }
      const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
      for (const [n, consumed, expiresIn] of [[1, false, "4 minutes"], [2, false, "4 minutes"], [3, true, "4 minutes"], [4, false, "-1 minutes"]] as const) {
        await db.admin.query(
          `INSERT INTO oidc_login_attempts (attempt_id, tenant_id, state_hash, binding_hash, issuer, nonce, code_verifier, redirect_uri, started_at, created_at, expires_at, consumed_at)
           VALUES ($1, $2, $3, $4, 'https://idp.example.test', $5, $6, 'https://jarvis.example.test/auth/oidc/callback', now(), now() - interval '10 minutes', now() + $7::interval, ${consumed ? "now()" : "NULL"})`,
          [`oa_runbook_${n}_aaaaaaaa`, T_LOGIN, hash(`s${n}`), hash(`b${n}`), `nonce-${n}-${"n".repeat(20)}`, `verifier-${n}-${"v".repeat(40)}`, expiresIn]
        );
      }
    }, 300_000);
    afterAll(async () => { await db?.stop(); }, 120_000);

    it("det er fire snippets, og hver kjører uten feil", async () => {
      expect(snippets).toHaveLength(4);
      for (const sql of snippets) await expect(db.admin.query(sql), sql.slice(0, 60)).resolves.toBeDefined();
    });

    it("koblinger for en person: kolonnene og raden stemmer", async () => {
      const result = await db.admin.query(snippets[0] as string);
      expect(result.fields.map((f) => f.name)).toEqual(["link_id", "issuer", "status", "linked_at", "linked_by", "approval_ref"]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ link_id: "idpl_runbook_1", status: "active", linked_by: P_OWNER });
    });

    it("siste hendelser: kun OIDC- og koblingshendelser, nyeste først", async () => {
      const result = await db.admin.query(snippets[1] as string);
      expect(result.fields.map((f) => f.name)).toEqual(["at", "type", "decision", "reason", "person_id", "tenant_id"]);
      expect(result.rows.map((r) => r.type)).toEqual(["idp_link_created", "oidc_login_verified", "oidc_login_failed", "oidc_login_failed", "oidc_login_failed"]);
    });

    it("mislykkede innlogginger per årsak: telling og rekkefølge", async () => {
      const result = await db.admin.query(snippets[2] as string);
      expect(result.fields.map((f) => f.name)).toEqual(["reason", "antall"]);
      expect(result.rows.map((r) => ({ reason: r.reason, antall: Number(r.antall) }))).toEqual([{ reason: "idp_unavailable", antall: 2 }, { reason: "id_token_expired", antall: 1 }]);
    });

    it("åpne og totale forsøk: utløpte og brukte telles ikke som åpne", async () => {
      const result = await db.admin.query(snippets[3] as string);
      expect(result.fields.map((f) => f.name)).toEqual(["tenant_id", "apne", "totalt"]);
      expect(result.rows.map((r) => ({ tenant_id: r.tenant_id, apne: Number(r.apne), totalt: Number(r.totalt) }))).toEqual([{ tenant_id: T_LOGIN, apne: 2, totalt: 4 }]);
    });
  });
});

describe("D: feilkodetabellene (§9) dekker alle koder, og ingen foreldede", () => {
  const sec = section(/^## 9\. /m, /^## 10\. /m);
  const documented = unique(rowsOf(sec).map((r) => ticks(r[0] ?? "")[0] as string));

  it("alle adapterkoder (IdpFailureCodeSchema) står i tabellen", () => {
    for (const code of IdpFailureCodeSchema.options) expect(documented, code).toContain(code);
    expect(IdpFailureCodeSchema.options.length).toBe(34);
  });

  it("alle tjenestekoder (forsøk, bevis, styrke, kobling, tak) står i tabellen og finnes i koden", () => {
    const attemptReasons = [...attemptStore.matchAll(/"(unknown_state|binding_mismatch|already_used|expired)"/g)].map((m) => m[1] as string);
    expect(unique(attemptReasons)).toEqual(["already_used", "binding_mismatch", "expired", "unknown_state"]);
    for (const reason of unique(attemptReasons)) expect(documented, `attempt_${reason}`).toContain(`attempt_${reason}`);
    for (const code of ["attempt_issuer_mismatch", "assertion_invalid", "assertion_issuer_mismatch", "auth_strength_insufficient", "identity_not_linked", "membership_missing"]) {
      expect(loginService, code).toContain(`"${code}"`);
      expect(documented, code).toContain(code);
    }
    expect(attemptStore).toContain('reason: "too_many_pending"');
    expect(documented).toContain("too_many_pending");
  });

  it("alle koblingsavvisninger (LinkDenialReason) står i dokumentet", () => {
    const block = linkService.slice(linkService.indexOf("export type LinkDenialReason ="), linkService.indexOf(";", linkService.indexOf("export type LinkDenialReason =")));
    const reasons = unique([...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string));
    expect(reasons).toEqual(["invalid_input", "membership_missing", "not_authorized", "not_found", "step_up_required", "subject_linked_elsewhere", "subject_linked_to_other_person"]);
    for (const reason of reasons) expect(sec, reason).toContain(`\`${reason}\``);
  });

  it("ingen foreldet kode: hver dokumentert kode er enten en adapterkode, en tjenestekode eller en koblingsavvisning", () => {
    const known = new Set<string>([
      ...IdpFailureCodeSchema.options, "attempt_unknown_state", "attempt_binding_mismatch", "attempt_already_used", "attempt_expired", "attempt_issuer_mismatch", "assertion_invalid", "assertion_issuer_mismatch",
      "auth_strength_insufficient", "identity_not_linked", "membership_missing", "too_many_pending", "invalid_input", "step_up_required", "not_authorized", "subject_linked_to_other_person", "subject_linked_elsewhere", "not_found"
    ]);
    for (const code of documented) expect(known.has(code), `foreldet eller ukjent kode i runbooken: ${code}`).toBe(true);
  });

  it("HTTP-kategoriene i teksten er de rutene bruker", () => {
    for (const mapping of ["callback_invalid: { status: 400, error: \"login_failed\" }", "token_invalid: { status: 401, error: \"login_failed\" }", "identity_not_linked: { status: 403", "auth_strength_insufficient: { status: 403", "idp_unavailable: { status: 503", "configuration: { status: 503, error: \"login_unavailable\" }", "too_many_attempts: { status: 503"]) expect(routes, mapping).toContain(mapping);
    expect(sec).toContain("400 `login_failed` (ugyldig callback), 401 `login_failed` (ugyldig bevis), 403 `identity_not_linked` / `auth_strength_insufficient`, 503 `idp_unavailable` / `login_unavailable` / `too_many_attempts` (med `retry-after`)");
    expect(routes).toContain('"retry-after": "30"');
  });
});

describe("E: tall, stier og frasene i teksten er de i koden", () => {
  it("ruter, handlinger og bekreftelsesfraser", () => {
    for (const path of [OIDC_START_PATH, OIDC_CALLBACK_PATH, OIDC_LINKS_PATH]) expect(RUNBOOK, path).toContain(path);
    for (const action of ["preview", "link", "revoke", "list"]) expect(routes, action).toContain(`"${action}"`);
    // B-L5: bekreftelsen binder personen OG subject (`subject_ref` fra preview), og et feilet forsøk ekkoer ikke frasen
    expect(routes).toContain("`LINK ${targetPerson} ${ref}`");
    expect(routes).toContain("`REVOKE ${linkId}`");
    expect(RUNBOOK).toContain('"confirm": "LINK <person-id> <subject_ref>"');
    expect(RUNBOOK).toContain('"confirm": "REVOKE <link-id>"');
    expect(RUNBOOK).toContain("den typede bekreftelsen `LINK <person-id> <subject_ref>` (nøyaktig; `subject_ref` er hashen fra `preview`");
    expect(RUNBOOK).toContain("400-svaret på en feilet `link`-bekreftelse ekkoer ALDRI frasen");
    const linkBranch = routes.slice(routes.indexOf('if (action === "preview" || action === "link")'), routes.indexOf('if (action === "revoke")'));
    expect(linkBranch).toContain('if (body["confirm"] !== phrase) return h.json(400, { error: "confirmation_required", request_id: requestId });');
    expect(linkBranch, "link-bekreftelsen svarer aldri med confirm_phrase").not.toMatch(/confirmation_required[^\n]*confirm_phrase/);
  });

  it("B92: step-up-setningen for `link` står i runbooken ordrett og er koden: signert økt fra en av OWNER_STEP_UP_CHANNELS (web/desktop/api/mobile), og ruten kaller ownerStepUpDenial FØR typet bekreftelse og skriving", () => {
    expect(RUNBOOK).toContain("`link` krever en enhetssignert økt fra en eier-kanal (step-up: `signed`, kanal `web`/`desktop`/`api`/`mobile`)");
    expect([...OWNER_STEP_UP_CHANNELS].sort()).toEqual(["api", "desktop", "mobile", "web"]);
    const linkBranch = routes.slice(routes.indexOf('if (action === "preview" || action === "link")'), routes.indexOf('if (action === "revoke")'));
    expect(linkBranch).toContain("ownerStepUpDenial(identity)");
    expect(linkBranch.indexOf("ownerStepUpDenial(identity)")).toBeLessThan(linkBranch.indexOf("deps.links.createLink("));
    // preview skriver aldri og krever ikke step-up; revoke krever kun `active` (i tjenesten), ikke signert økt
    expect(linkBranch.slice(0, linkBranch.indexOf("ownerStepUpDenial(identity)"))).not.toContain("createLink");
    expect(RUNBOOK).toContain("`revoke` er en tombstone (ingen sletting) og krever minst en `active`-økt");
  });

  it("levetider og grenser: VerifiedLogin 60 s, tidsavbrudd 5 s, cache 1 time / 24 timer, id_token 16 KiB-grensen finnes", () => {
    expect(VERIFIED_LOGIN_TTL_MS).toBe(60_000);
    expect(RUNBOOK).toContain("forseglet, kortlevd (60 s)");
    expect(RUNBOOK).toContain("(60 s, enkeltbruk)");
    expect(clientSrc).toContain("timeoutMs: 5_000");
    expect(RUNBOOK).toContain("IdP-en svarte ikke innen 5 sekunder");
    for (const name of ["discoveryMaxAgeMs: 60 * 60 * 1000", "discoveryMaxStaleMs: 24 * 60 * 60 * 1000", "jwksMaxAgeMs: 60 * 60 * 1000", "jwksMaxStaleMs: 24 * 60 * 60 * 1000"]) expect(clientSrc, name).toContain(name);
    expect(RUNBOOK).toContain("`maxAge` (1 time)");
    expect(RUNBOOK).toContain("til 24 timer (stale-if-error)");
  });

  it("A-LOW-3 / B-L2: discovery dempes som JWKS (30 s), og runbooken sier det riktig: «høyst én gang i timen» er borte, 30 s-demping og tilbake-oppførselen er beskrevet", () => {
    expect(clientSrc).toContain("discoveryMinRefreshIntervalMs: 30_000");
    expect(clientSrc).toContain("minRefreshIntervalMs: config.discovery?.minRefreshIntervalMs ?? DEFAULTS.discoveryMinRefreshIntervalMs");
    expect(RUNBOOK).not.toContain("discovery høyst én gang i timen");
    expect(RUNBOOK).toContain("discovery høyst én gang per 30 sekunder");
    expect(RUNBOOK).toContain("høyst ÉN utgående discovery-forespørsel per 30 sekunder");
    expect(RUNBOOK).toContain("et negativt utfall dempes i høyst 30 sekunder");
    expect(RUNBOOK).not.toContain("negative utfall caches ikke");
  });

  it("cookienavnene og -omfanget i teksten er de wiringen velger", () => {
    expect(wiring).toContain('name: "__Host-jarvis_oidc_bind", path: "/", secure: true');
    expect(wiring).toContain('name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false');
    expect(RUNBOOK).toContain("`__Host-jarvis_oidc_bind` ved https, `jarvis_oidc_bind` begrenset til `/auth/oidc` ved loopback-http");
  });
});

describe("F: utrullingsrekkefølgen er bindende, og dokumentene peker på runbooken", () => {
  const sec = section(/^## 8\. /m, /^## 9\. /m);

  it("syv steg i fast rekkefølge, og flagget slås på SIST (steg 3), med angring som siste steg", () => {
    const markers = ["1. Registrer en klient hos IdP-en", "2. Avgjør `acr`/`amr`-mappingen", "3. Sett variablene i `.env`", "4. Start api på nytt", "5. Koble: kjør `preview`", "6. Test innloggingen i nettleser", "7. Angre: sett `JARVIS_OIDC=off`"];
    const at = markers.map((m) => sec.indexOf(m));
    for (const [i, position] of at.entries()) expect(position, markers[i]).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(sec).toContain("Sett `JARVIS_OIDC=on` SIST.");
    expect(sec).toContain("Ikke legg en klienthemmelighet i klartekst");
  });

  it("B-M2: pkt 0 krever `JARVIS_STEPUP_CHANNEL_BINDING=enforce` og gjennomgang av enhetslisten FØR `JARVIS_OIDC=on`, står FØR alle andre steg, og forutsetningen er den samme som i koden (gruppen oidc_identity_links)", () => {
    const at0 = sec.indexOf("0. Sett `JARVIS_STEPUP_CHANNEL_BINDING=enforce` FØRST");
    expect(at0, "pkt 0 finnes").toBeGreaterThanOrEqual(0);
    expect(at0).toBeLessThan(sec.indexOf("1. Registrer en klient hos IdP-en"));
    const line0 = sec.slice(at0, sec.indexOf("\n", at0));
    expect(line0).toContain("gjennomgå enhetslisten");
    expect(line0).toContain("FØR du setter `JARVIS_OIDC=on`");
    expect(line0.indexOf("JARVIS_STEPUP_CHANNEL_BINDING=enforce")).toBeLessThan(line0.indexOf("JARVIS_OIDC=on"));
    expect(sec).toContain("`JARVIS_OIDC=on` har INGEN effekt uten `JARVIS_STEPUP_CHANNEL_BINDING=enforce`");
    expect(sec).toContain("`stepup_binding_not_enforced`");
    expect(sec).toContain("`oidc_identity_links`");
    const group = STEPUP_BOUND_FLAG_GROUPS.find((g) => g.id === "oidc_identity_links");
    expect(group?.flags).toEqual([{ name: "JARVIS_OIDC", request: "on" }]);
    // koden: wiringen får den effektive kopien fra porten, ikke rått miljø
    expect(read("apps/api/src/main.ts")).toContain("buildOidcWiring({ env: stepUpGate.env,");
  });

  it("B-M2: `.env.example` har forutsetningen i blokken over `JARVIS_OIDC` (enforce, gjennomgå enhetslisten, INGEN effekt, årsakskoden)", () => {
    const lines = read(".env.example").split("\n");
    const at = lines.findIndex((l) => /^# JARVIS_OIDC=off$/.test(l));
    expect(at).toBeGreaterThan(0);
    let from = at;
    while (from > 0 && (lines[from - 1] as string).trim() !== "") from -= 1;
    const block = lines.slice(from, at + 1).join("\n");
    for (const needle of ["JARVIS_STEPUP_CHANNEL_BINDING=enforce", "gjennomgå enhetslisten FØR JARVIS_OIDC=on", "INGEN effekt", "stepup_binding_not_enforced"]) expect(block, needle).toContain(needle);
  });

  it(".env.example og personvernoversikten peker på en runbook som finnes", () => {
    expect(existsSync(root(RUNBOOK_PATH))).toBe(true);
    expect(read(".env.example")).toContain(RUNBOOK_PATH);
    expect(read("docs/security/PROCESSING_INVENTORY.md")).toContain(RUNBOOK_PATH);
    expect(wiring).toContain(RUNBOOK_PATH);
  });
});

describe("H: selvhosting-gate, IdP-exit og dataminimering i forsøkstabellen (K11)", () => {
  const sec = section(/^## 12\. /m, undefined);
  const ordered = (text: string, markers: string[]): void => {
    const at = markers.map((m) => text.indexOf(m));
    for (const [i, position] of at.entries()) expect(position, markers[i]).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  it("selvhosting-gaten har seks punkter i fast rekkefølge (backup/restore, masternøkkel, monitorering, patching, kapasitet, isolasjon), og en restore må være PRØVD", () => {
    ordered(sec, ["1. Backup og restore:", "2. Masternøkkel:", "3. Monitorering:", "4. Patching:", "5. Kapasitet:", "6. Isolasjon:"]);
    expect(sec).toContain("en restore som er PRØVD på et tomt miljø");
    expect(sec).toContain("imaget festes til en digest (aldri `latest`)");
    expect(sec).toContain("`NOT_VERIFIED`");
  });

  it("ID4 (image-digest for en IdP-tjeneste i compose) er DEFERRED, og ingen IdP-tjeneste finnes i compose eller i adapteren", () => {
    expect(sec).toContain("`ID4` (image-digest for en IdP-tjeneste i compose) er `DEFERRED`");
    expect(sec).toContain("ingen IdP-tjeneste ligger i compose (`NOT_BUILT`)");
    const compose = read("infra/local/docker-compose.yml");
    for (const vendor of ["zitadel", "keycloak", "authentik", "authelia", "dex"]) expect(compose.toLowerCase(), vendor).not.toMatch(new RegExp(`\\b${vendor}\\b`));
    const adapterSources = ["client.ts", "discovery.ts", "jwks.ts", "http.ts", "id-token.ts"].map((f) => read(`packages/provider-adapters/src/oidc/${f}`).toLowerCase()).join("\n");
    for (const vendor of ["zitadel", "keycloak", "authentik", "auth0", "okta"]) expect(adapterSources, vendor).not.toContain(vendor);
  });

  it("IdP-exit: fem steg i fast rekkefølge, og påstandene stemmer med koden (kobling gjelder kun sin issuer; samme person kan ha flere utstedere; JWKS maks hvert 30. sekund)", () => {
    ordered(sec, ["1. Registrer en ny klient", "2. Bytt `JARVIS_OIDC_ISSUER`", "3. Koble hver person på nytt", "4. Verifiser innloggingen per person", "5. Rollback:"]);
    expect(clientSrc).toContain("jwksMinRefreshIntervalMs: 30_000");
    expect(sec).toContain("høyst én JWKS per 30 sekunder");
    const migration = read("modules/core/src/db/migrations/170_identity_provider_links.sql");
    expect(migration).toContain("UNIQUE (issuer, subject)");
    expect(migration).not.toMatch(/UNIQUE \(person_id|UNIQUE \(tenant_id, person_id/);
    expect(sec).toContain("en kobling gjelder kun sin egen `issuer`");
  });

  it("forsøkstabellen: state og binding lagres kun som SHA-256, nonce og code_verifier rått (og det står i runbooken), og koblinger fjernes med medlemskapet (ON DELETE CASCADE)", () => {
    const migration = read("modules/core/src/db/migrations/171_oidc_login_attempts.sql");
    expect(migration).toMatch(/state_hash\s+text NOT NULL CHECK \(state_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
    expect(migration).toMatch(/binding_hash\s+text NOT NULL CHECK \(binding_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
    expect(migration).not.toMatch(/^\s+state\s+text/m);
    expect(migration).toMatch(/nonce\s+text NOT NULL/);
    expect(migration).toMatch(/code_verifier\s+text NOT NULL/);
    expect(attemptStore).toContain("sha256(attempt.state), sha256(bindingSecret)");
    expect(attemptStore).toContain("attempt.nonce, attempt.codeVerifier");
    const text = RUNBOOK;
    expect(text).toContain("`state` og binding-hemmeligheten lagres KUN som SHA-256; `nonce` og `code_verifier` lagres derimot rått");
    expect(text).toContain("TTL på høyst 15 minutter");
    // begge FK-ene (tenant og komposit mot medlemskap) er kaskade; kommentarlinjene telles ikke
    const sqlOnly = read("modules/core/src/db/migrations/170_identity_provider_links.sql").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sqlOnly.match(/ON DELETE CASCADE/g)).toHaveLength(2);
    expect(text).toContain("fjernes koblingen med det (`ON DELETE CASCADE`)");
  });
});

describe("H2: retensjonen er beskrevet NØYAKTIG (A-LOW-2, B-L6c)", () => {
  it("forbruk overskriver nonce/code_verifier, sletting er KUN opportunistisk ved NESTE create, og den gamle påstanden «ryddes etter en time» står ikke igjen i runbook, personvernoversikt eller K7e-begrunnelsen", () => {
    expect(attemptStore).toContain("nonce = repeat('x', 16), code_verifier = repeat('x', 43)");
    expect(RUNBOOK).toContain("idet forsøket forbrukes overskrives `nonce` og `code_verifier` i raden med en fast plassholder");
    expect(RUNBOOK).toContain("KUN opportunistisk ved NESTE opprettelse av et forsøk");
    expect(RUNBOOK).toContain("det finnes ingen tidsstyrt opprydding");
    expect(RUNBOOK).not.toContain("ryddes etter en time");
    const inventory = read("docs/security/PROCESSING_INVENTORY.md");
    expect(inventory).toContain("overskrives med en fast plassholder idet forsøket forbrukes");
    expect(inventory).toContain("NESTE opprettelse av et forsøk");
    expect(inventory).not.toContain("ryddes av `OidcAttemptStore` etter en time");
    const baseline = JSON.parse(read("modules/core/test/fixtures/secret-sink-baseline.json")) as { safe: Array<{ file: string; tables?: string[]; why?: string }> };
    const entry = baseline.safe.find((e) => e.file === "modules/core/src/services/oidc-attempt-store.ts");
    expect(entry?.tables).toEqual(["oidc_login_attempts"]);
    expect(entry?.why).toContain("OVERSKRIVES de med en fast plassholder");
    expect(entry?.why).toContain("opportunistisk sletting ved NESTE create");
    expect(entry?.why).not.toContain("slettes/forbrukes ved bruk");
  });
});

describe("J: ærlige påstander og dokumenterte begrensninger (fiks-runde 1: B-L6 a, b, d, f og INFO-punktene)", () => {
  const sec1 = section(/^## 1\. /m, /^## 2\. /m);
  const sec5 = section(/^## 5\. /m, /^## 6\. /m);
  const sec11 = section(/^## 11\. /m, /^## 12\. /m);
  const sec12 = section(/^## 12\. /m, undefined);

  it("(a) IdP-exit lover ikke «ingenting går tapt»: Jarvis-eide data består, men IdP-ens EGEN legitimasjon (passord, passkey, MFA) kan ikke flyttes og må registreres på nytt", () => {
    for (const stale of ["Ingenting går tapt", "ingen data tapt", "uten tap av identitet"]) expect(RUNBOOK, stale).not.toContain(stale);
    expect(sec1).toContain("IdP-ens EGEN legitimasjon (passord, passkey, MFA-enheter) kan ikke flyttes mellom IdP-er");
    expect(sec12).toContain("kan ikke flyttes og må registreres på nytt hos den nye IdP-en");
    expect(sec12).toContain("ingenting i Jarvis er slettet");
  });

  it("(b) runbooken forhåndsklarerer ikke leverandørvalget: D-64-porten (CLAUDE.md regel 12) kjøres PÅ NYTT ved produktvalg, og en kjerneavhengighet skal meldes til eieren FØR noe velges", () => {
    expect(RUNBOOK).not.toContain("ikke en kjerneavhengighet (`CORE_DEPENDENCY_DECISION_REQUIRED=false`)");
    expect(sec1).toContain("`CORE_DEPENDENCY_DECISION_REQUIRED=false` for DENNE pakken");
    expect(sec1).toContain("D-64-porten kjøres PÅ NYTT når eieren velger et konkret produkt");
    expect(sec12).toContain("Dette forhåndsklarerer IKKE noe leverandørvalg");
    expect(sec12).toContain("kjøres PÅ NYTT når eieren velger et konkret produkt");
    expect(sec12).toContain("`CORE_DEPENDENCY_DECISION_REQUIRED=true` meldes til eieren FØR noe velges");
  });

  it("(d) «(issuer, subject) kan aldri koples om» gjelder bare så lenge koblingsraden finnes (ON DELETE CASCADE fjerner tombstonen): sagt i runbook, tabellen over avvisninger og tjenestens kildekommentar", () => {
    expect(sec5).toContain("Dette gjelder KUN så lenge koblingsraden finnes");
    expect(sec5).toContain("(`ON DELETE CASCADE`)");
    expect(RUNBOOK).not.toContain("en subject kan aldri koples om");
    expect(linkService).not.toContain("kan aldri koples om");
    expect(linkService).toContain("kan ikke koples om til en annen person så lenge koblingsraden finnes");
    expect(sec11).toContain("Tombstonen (B-I1)");
  });

  it("(f) D-41-linjen står i §11: bygget = innlogging og kobling preview/link/revoke/list; leverandør-admin, brukerprovisjonering, end_session og bredere scope er NOT_BUILT/DEFERRED", () => {
    const line = sec11.split("\n").find((l) => l.includes("D-41")) ?? "";
    expect(line).not.toBe("");
    for (const needle of ["`NOT_BUILT`/`DEFERRED`", "leverandør-admin", "brukerprovisjonering", "`end_session`", "scope utover `openid`", "`preview`/`link`/`revoke`/`list`"]) expect(line, needle).toContain(needle);
  });

  it("INFO-punktene er dokumentert i §11 og stemmer med koden (ferskhet, azp, utsteder-vert, loopback-cookie, revisjonsflom, klasse D, revisjonstenant, tenanttak)", () => {
    const idToken = read("packages/provider-adapters/src/oidc/id-token.ts");
    const server = read("apps/api/src/server.ts");
    expect(wiring).toContain('const maxAuthAgeSet = text("JARVIS_OIDC_MAX_AUTH_AGE_SECONDS") !== undefined;');
    expect(sec11).toContain("INGEN krav til hvor fersk IdP-autentiseringen er");
    expect(idToken).toContain('if (audiences.length > 1 && azp === undefined) throw new IdpError("id_token_authorized_party_mismatch");');
    expect(sec11).toContain("STRENGERE enn OIDC-spesifikasjonen");
    expect(sec11).toContain("DNS-rebinding av selve utsteder-verten forhindres ikke");
    expect(wiring).toContain('name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false');
    expect(sec11).toContain("cookies er ikke port-isolert");
    expect(server).toContain("authPerIpPerMinute: 30");
    expect(sec11).toContain("30 per minutt per rute");
    expect(sec11).toContain("binding-cookien slettes ved ENHVER callback");
    expect(sec11).toContain("Koblingsruten er ikke klasse D (B-I11)");
    expect(sec11).toContain("FØR MC3 utsteder sesjoner");
    expect(sec11).toContain("B-I3, `DEFERRED`");
    expect(linkService).toContain("const MAX_TENANTS_SCANNED = 1000;");
    expect(sec11).toContain("`resolve` skanner høyst 1000 tenanter");
    expect(sec11).toContain("`idp_link_resolve_tenant_cap_reached`");
    expect(linkService).toContain('msg: "idp_link_resolve_tenant_cap_reached"');
    expect(section(/^## 6\. /m, /^## 7\. /m)).toContain("Hashen er USALTET (B-I2)");
  });
});

describe("H3: taket på åpne forsøk er hardt, og restrisikoen er sagt ærlig (A-LOW-4, B-L4)", () => {
  it("advisory lock tas FØR tellingen og innsettingen i `create`, og runbooken beskriver taket som hardt, restrisikoen (tilgjengelighet) og det som er DEFERRED", () => {
    const create = attemptStore.slice(attemptStore.indexOf("async create("), attemptStore.indexOf("async consume("));
    expect(create).toContain("pg_advisory_xact_lock(hashtext($1))");
    expect(create.indexOf("pg_advisory_xact_lock")).toBeLessThan(create.indexOf("SELECT count(*)::int AS n FROM oidc_login_attempts"));
    expect(create.indexOf("SELECT count(*)::int AS n FROM oidc_login_attempts")).toBeLessThan(create.indexOf("INSERT INTO oidc_login_attempts"));
    expect(RUNBOOK).toContain("Taket på åpne forsøk (`JARVIS_OIDC_MAX_PENDING_ATTEMPTS`, standard 200) er HARDT");
    expect(RUNBOOK).toContain("Restrisiko: tilgjengelighet for innloggingsstart");
    expect(RUNBOOK).toContain("`DEFERRED`: en egen, lavere TTL for forsøk som ikke er fullført");
  });
});

describe("G: statusord og personvern", () => {
  it("ingen «VERIFIED» uten NOT_ foran (kun de definerte statusordene brukes)", () => {
    // eneste tillatte forekomst: setningen som sier at INGENTING her er `VERIFIED`
    expect(RUNBOOK).toContain("Ingenting her er `VERIFIED`:");
    // WP-S1-dokumentvakten (`wps1-family-docs.test.ts`) krever den bokstavelige skrivemåten «NOT VERIFIED» (med mellomrom) i avsnittet om forutsetningen (§8); det er det ENESTE stedet, og den leses som `NOT_VERIFIED`
    expect(RUNBOOK.match(/NOT VERIFIED/g)).toHaveLength(1);
    expect(RUNBOOK.replace("Ingenting her er `VERIFIED`:", "").replace("NOT VERIFIED", "NOT_VERIFIED").match(/(?<![A-Z_])VERIFIED/g)).toBeNull();
    expect(RUNBOOK).toContain("Ordforråd (kun disse brukes): `WIRED`, `DORMANT`, `BUILT_UNWIRED`, `PARTIAL`, `DEFERRED`, `BLOCKED_EXTERNAL`, `NOT_BUILT`, `NOT_VERIFIED`.");
    expect(RUNBOOK.split("\n")[2]).toContain("`DORMANT`");
    expect(RUNBOOK.split("\n")[2]).toContain("`NOT_VERIFIED`");
  });

  it("ingen e-postadresser, ingen hemmelighetsliknende verdier og kun reserverte eksempeldomener", () => {
    expect(RUNBOOK).not.toMatch(/[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/);
    expect(RUNBOOK).not.toMatch(/-----BEGIN|eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{10,}|\b[0-9a-f]{40,}\b/);
    for (const host of RUNBOOK.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
      const h = host[1] as string;
      expect(/(\.test|\.example|\.example\.test)$/.test(h) || h.startsWith("<") || h === "127.0.0.1", `uventet vert i runbooken: ${h}`).toBe(true);
    }
  });
});

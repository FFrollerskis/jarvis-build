import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_BINDING_RULES, APPROVAL_FINANCE_MAX_AMOUNT, APPROVAL_MAX_CLOCK_SKEW_MS, APPROVAL_V2_DENIAL_CODES, APPROVAL_V2_MAX_TTL_MS, AUTHORITY_ALLOW_REASONS, AUTHORITY_APPROVAL_REASONS, AUTHORITY_AUDIT_STAGES,
  AUTHORITY_AUDIT_TYPES, AUTHORITY_CLIENT_REASONS, AUTHORITY_DENY_REASONS, AUTHORITY_POLICY_MAX_BYTES, AUTHORITY_POLICY_MAX_EXTRA_ACTIONS, AUTHORITY_POLICY_MAX_THRESHOLDS, AUTHORITY_REASONS,
  AUTHORITY_READ_ONLY_ROLES, AUTHORITY_ROLES, AUTHORITY_ROLES_ACTIVE, AUTHORITY_SIGNAL_KINDS, AUTHORITY_V2_MODES, EXTERNAL_TENANT_POLICY_TEMPLATE, IMPLICIT_POLICY_VERSION, MC_AUTHORITY_V2_ENV, OWNER_DEFAULT_POLICY,
  CONTAINMENT_ACTIONS, PC1_CROSS_ENTITY_ACTIONS, PC1_TARGET_TENANT_KEYS, POLICY_VERSION_MAX, SAFETY_SWITCH_ACTIONS, SAFETY_TIGHTENING_ACTIONS, authorityV2ConfigProblems, authorityV2Mode, clientSafeAuthorityReason, isSafetySwitchAction,
  isSafetyTighteningAction, type AuthorityPolicy
} from "@jarvis/contracts";

/**
 * WP-MC7: dokumentvakt for `docs/runbooks/WPMC7_AUTHORITY_V2.md`. Runbooken er en del av leveransen (utrulling AV -> observe -> enforce, policy-CLI på NAS, rollback, ærlig NOT VERIFIED/DEFERRED/PARTIAL) og skal ikke råtne:
 *  - den har de påkrevde seksjonene i fast rekkefølge, og K1-K12 står med status,
 *  - hver kode-/skriptsti den nevner finnes, og hver `wpmc7-*`-test den peker på finnes,
 *  - tabellene (roller, standardpolicyer, årsakskoder, PC-1-listen, bindingene, de 41 avslagskodene, revisjonstyper og signaler) er det koden faktisk har, rad for rad og celle for celle (en ny verdi i koden uten dokumentasjon feiler),
 *  - flagget, oppstartsmeldingene, CLI-kommandoene og SQL-en i utrullingen finnes i koden/skjemaet,
 *  - den er ærlig (NOT VERIFIED, DEFERRED/PARTIAL, ingen MC-13a-kode) og har ingen plassholdere, e-postadresser eller personnavn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC7_AUTHORITY_V2.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

function findTest(name: string): boolean {
  const roots = ["apps", "modules", "packages", "ops"].map((r) => join(ROOT, r));
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (walk(full)) return true;
      } else if (entry === `${name}.test.ts` || entry === `${name}.test.mjs`) return true;
    }
    return false;
  };
  return roots.some(walk);
}

/** Teksten i seksjon `n` (fra overskriften til neste `## `). */
function section(n: number): string {
  const start = doc.search(new RegExp(`^## ${n}\\. `, "m"));
  expect(start, `seksjon ${n} finnes`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Radene i en markdown-tabell som starter med et gitt prefiks, som celler uten backticks (en escapet pipe `\|` i en celle bevares som `|`). */
function rowsStartingWith(text: string, prefix: RegExp): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("|") && prefix.test(l))
    .map((l) => l.replaceAll("\\|", "\u0000").split("|").slice(1, -1).map((c) => c.trim().replaceAll("`", "").replaceAll("\u0000", "|")));
}

describe("struktur og ærlighet", () => {
  it("har de påkrevde seksjonene i fast rekkefølge (§16 = Rollback, §17 = Mutanter, §18 = begrensninger/NOT VERIFIED)", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    const titles: Array<[number, RegExp]> = [
      [1, /Status og omfang \(K1-K12\)/], [2, /Modellen: et overlegg som kun kan stramme/], [3, /Roller \(Day-1\)/], [4, /Policyformat, versjoner og standardpolicyer/], [5, /AuthorityResolver: rekkefølge og årsakskoder/],
      [6, /PC-1: juridisk-enhet-grensen/], [7, /Godkjenning v2: kontrakten og bindingene/], [8, /Verifikator v2: rekkefølge og avslagskoder/], [9, /Engangsforbruket og TOCTOU/], [10, /policy_version-kilden for MC-3/],
      [11, /AU6-vakten/], [12, /Revisjon og signaler/], [13, /Flagg og oppstart/], [14, /Utrulling AV -> observe -> enforce/], [15, /Policy-CLI på NAS/], [16, /^Rollback$/], [17, /^Mutanter$/], [18, /NOT VERIFIED, PARTIAL og DEFERRED/]
    ];
    for (const [n, title] of titles) expect(headings.find(([h]) => h === n)?.[1], `§${n}`).toMatch(title);
    // migrasjonene peker på runbooken
    for (const file of ["165_authority_policies.sql", "166_approvals_v2.sql"]) expect(read(`modules/core/src/db/migrations/${file}`), file).toContain("docs/runbooks/WPMC7_AUTHORITY_V2.md");
  });

  it("er ærlig: status NOT VERIFIED, flagg AV = main, D-64 uten kjernebeslutning, DEFERRED/PARTIAL er navngitt, og ingen plassholdere", () => {
    expect(doc).toMatch(/IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`/);
    expect(doc).toContain(`\`${MC_AUTHORITY_V2_ENV}\``);
    expect(doc).toContain("**flagg AV = main**");
    expect(doc).toContain("`CORE_DEPENDENCY_DECISION_REQUIRED=false`");
    expect(doc).toContain("`JARVIS_CANONICAL`");
    for (const text of [
      "**DEFERRED: andre enhet (distinct-device) i produksjon.**",
      "**DEFERRED: mottaker for sikkerhetssignalene.**",
      "**PARTIAL: klient-UI på signeringsenheten.**",
      "**PARTIAL: tellerne i gaten**",
      "**PARTIAL: v1-godkjenninger lever videre**",
      "**Residual (konsum): snapshot, ikke radlås**",
      "**Residual: en ny policyversjon ugyldiggjør utestående v2-godkjenninger og versjonsbundne grants**",
      "**Residual: eldre enheter.**",
      "**Residual: PC-1-listen er kode-eid og lukket;**",
      "**Residual: forespørrer og godkjenner kan være samme person**",
      "INGEN MC-13a-kode er med i denne pakken",
      "**NOT VERIFIED: INGENTING er kjørt mot NAS-en**",
      "**EIERHANDLING - ikke slå `enforce` PÅ i produksjon**"
    ]) expect(doc, text).toContain(text);
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(20_000);
  });

  it("har ingen e-postadresser, telefonnumre, URL-er med brukernavn eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    // telefonnumre: gruppert med skilletegn (også landskode) eller et frittstående åttesifret tall (lange tellere som 2147483647 er ingen telefonnumre)
    expect(doc).not.toMatch(/(?<![\d])(?:\+\d{2}[ -]?)?\d{2}[ -]\d{2}[ -]\d{2}[ -]\d{2}(?![\d])/);
    expect(doc).not.toMatch(/(?<![\d.])[2-9]\d{7}(?![\d])/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
  });
});

describe("dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes)", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(25); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it("hver `wpmc7-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc7-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(13);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
  });

  it("§1: K1-K12 står hver med en status (LUKKET, og DEFERRED/PARTIAL der koden har det), og MC-4a-kravet er lukket bak flagget for begge konsumenter", () => {
    const rows = rowsStartingWith(section(1), /^\| K\d+ /);
    expect(rows.map((r) => (r[0] as string).split(" ")[0])).toEqual(["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9", "K10", "K11", "K12"]);
    for (const row of rows) expect(row[1], row[0]).toMatch(/^LUKKET/);
    expect(rows.find((r) => (r[0] as string).startsWith("K5 "))?.[1]).toContain("DEFERRED");
    expect(rows.find((r) => (r[0] as string).startsWith("K6 "))?.[1]).toContain("PARTIAL");
    expect(rows.find((r) => (r[0] as string).startsWith("K10 "))?.[1]).toContain("DEFERRED");
    expect(rows.find((r) => (r[0] as string).startsWith("K7 "))?.[1]).toContain("kun enforce");
    for (const text of ["`modules/policy/src/approval-verifier.ts`", "`modules/vision/src/capture.ts`", "`modules/core/src/services/device-service.ts`"]) expect(section(1), text).toContain(text);
  });

  it("§2: modusene er de tre koden har, og `observe` endrer aldri utfallet", () => {
    expect(AUTHORITY_V2_MODES).toEqual(["off", "observe", "enforce"]);
    const rows = rowsStartingWith(section(2), /^\| `(off|observe|enforce)` \|/);
    expect(rows.map((r) => r[0])).toEqual([...AUTHORITY_V2_MODES]);
    expect(rows[1]?.[1]).toContain("utfallet endres ALDRI");
    for (const t of ["v2 er et **overlegg** på dagens beslutning", "`classes.C.authority = roles`", "`class_c_policy_role`", "`require_approval_v2`", "Alt annet strammer kun inn"]) expect(section(2), t).toContain(t);
  });

  it("§3-tabellen (roller) er MC-2-vokabularet, Day-1-aktive og kun-lese-rollene, rad for rad", () => {
    const rows = rowsStartingWith(section(3), /^\| `[a-z_]+` \|/);
    expect(rows.map((r) => r[0])).toEqual([...AUTHORITY_ROLES]);
    expect(AUTHORITY_ROLES).toHaveLength(9);
    expect(AUTHORITY_ROLES_ACTIVE).toEqual(["owner", "viewer_auditor", "system"]);
    for (const row of rows) {
      const role = row[0] as string;
      expect(row[1], `${role}: Day-1`).toBe((AUTHORITY_ROLES_ACTIVE as readonly string[]).includes(role) ? "aktiv" : "modellert");
      expect(row[2], `${role}: autoritetslister`).toBe((AUTHORITY_READ_ONLY_ROLES as readonly string[]).includes(role) ? "aldri" : "ja");
    }
    expect([...AUTHORITY_READ_ONLY_ROLES]).toEqual(["viewer_auditor"]);
    for (const t of ["det finnes ingen rolle `service`", "`role_not_activated`", "En delegat (identitet med `delegation_id`) arver aldri rolleautoritet"]) expect(section(3), t).toContain(t);
  });

  it("§4: standardpolicyene er `OWNER_DEFAULT_POLICY` og `EXTERNAL_TENANT_POLICY_TEMPLATE`, celle for celle, og grensene er det koden har", () => {
    const cls = (p: AuthorityPolicy, c: "B" | "C" | "D"): string => {
      if (c === "D") return `${p.classes.D.authority} / ${p.classes.D.min_auth_strength}`;
      const rule = p.classes[c];
      return `${rule.authority} / ${rule.roles.length === 0 ? "-" : rule.roles.join(",")} / ${rule.min_auth_strength}`;
    };
    const expected = (p: AuthorityPolicy): Record<string, string> => ({
      "classes.B": cls(p, "B"), "classes.C": cls(p, "C"), "classes.D": cls(p, "D"), "approval.contract_min": String(p.approval.contract_min), "approval.approver_roles": p.approval.approver_roles.join(","),
      "approval.max_ttl_ms": String(p.approval.max_ttl_ms), "approval.require_limit_for_amount": String(p.approval.require_limit_for_amount), "approval.distinct_device_always": String(p.approval.distinct_device_always),
      "cross_entity.require_distinct_device": String(p.cross_entity.require_distinct_device)
    });
    const rows = rowsStartingWith(section(4), /^\| `(classes\.[BCD]|approval\.[a-z_]+|cross_entity\.[a-z_]+)` \|/);
    expect(rows).toHaveLength(9);
    const owner = expected(OWNER_DEFAULT_POLICY);
    const external = expected(EXTERNAL_TENANT_POLICY_TEMPLATE);
    for (const row of rows) {
      expect(row[1], `${row[0]}: eier-standard`).toBe(owner[row[0] as string]);
      expect(row[2], `${row[0]}: ekstern mal`).toBe(external[row[0] as string]);
    }
    expect(OWNER_DEFAULT_POLICY.thresholds).toEqual([]);
    expect(OWNER_DEFAULT_POLICY.cross_entity.extra_actions).toEqual([]);
    const limits = section(4);
    expect(limits).toContain(`${AUTHORITY_POLICY_MAX_BYTES} byte`);
    expect(AUTHORITY_POLICY_MAX_BYTES).toBe(16_384);
    expect(limits).toMatch(new RegExp(`Terskler \\| høyst ${AUTHORITY_POLICY_MAX_THRESHOLDS} \\|`));
    expect(limits).toMatch(new RegExp(`Ekstra kryss-enhet-handlinger \\| høyst ${AUTHORITY_POLICY_MAX_EXTRA_ACTIONS} \\|`));
    expect(limits).toContain(`1000 ms til ${APPROVAL_V2_MAX_TTL_MS} ms (5 minutter)`);
    expect(APPROVAL_V2_MAX_TTL_MS).toBe(5 * 60 * 1000);
    expect(limits).toContain(`1..${POLICY_VERSION_MAX}`);
    expect(IMPLICIT_POLICY_VERSION).toBe(0);
    for (const t of ["**Versjon 0 er den implisitte kode-standarden**", "`no_policy_external_tenant`", "**Runtime-rollen har KUN SELECT**", "`authority_policies_policy_ck` er NULL-sikker", "**DEFERRED:** en automatisk seeding", "`policy_unreadable`", "`policy_format` er literalen 1"]) expect(limits, t).toContain(t);
  });

  it("§5-tabellen (resolverens årsaker) er `AUTHORITY_REASONS` i rekkefølge, med beslutning og klientkode fra koden", () => {
    const rows = rowsStartingWith(section(5), /^\| `[a-z_0-9]+` \|/);
    expect(rows.map((r) => r[0])).toEqual([...AUTHORITY_REASONS]);
    expect(AUTHORITY_REASONS).toHaveLength(17);
    const decisionOf = (reason: string): string => ((AUTHORITY_ALLOW_REASONS as readonly string[]).includes(reason) ? "allow" : (AUTHORITY_APPROVAL_REASONS as readonly string[]).includes(reason) ? "require_approval_v2" : "deny");
    for (const row of rows) {
      const reason = row[0] as string;
      expect(row[1], `${reason}: beslutning`).toBe(decisionOf(reason));
      expect(row[2], `${reason}: klientkode`).toBe(clientSafeAuthorityReason(reason));
    }
    expect(AUTHORITY_DENY_REASONS).toHaveLength(12);
    for (const t of ["`authority_v2_<kode>`", "`class_d_v2_<kode>`", "`class_d_v2_valid_signed_approval`", "`class_d_v2_valid_signed_approval_pending_commit`", "`class_c_policy_role`", "policy, kryss-enhet (PC-1), kun-lese, klasse, rolle, styrke, nedgradering, binding"]) {
      expect(section(5), t).toContain(t);
    }
    const gateway = read("modules/policy/src/policy-gateway.ts");
    for (const stored of ["class_d_v2_valid_signed_approval", "class_d_v2_valid_signed_approval_pending_commit", "class_c_policy_role"]) expect(gateway, stored).toContain(`"${stored}"`);
  });

  it("§6: PC-1-listen og mål-nøklene er det koden har, og reglene og taket for utvidelsen står der", () => {
    const text = section(6);
    const rows = rowsStartingWith(text, /^\| `[a-z_]+\.[a-z_]+` \|/);
    expect(rows.map((r) => r[0])).toEqual([...PC1_CROSS_ENTITY_ACTIONS]);
    expect(PC1_CROSS_ENTITY_ACTIONS).toHaveLength(6);
    expect(PC1_TARGET_TENANT_KEYS).toHaveLength(5);
    for (const key of PC1_TARGET_TENANT_KEYS) expect(text, key).toContain(`\`${key}\``);
    for (const t of [`høyst ${AUTHORITY_POLICY_MAX_EXTRA_ACTIONS}`, "`cross_entity_target_invalid`", "`cross_entity_target_missing`", "`cross_entity_not_listed`", "også en suveren eier", "aldri LLM-avgjort", "kan ikke også være en kryss-enhet-handling"]) expect(text, t).toContain(t);
    expect(text.split("\n").slice(1).filter((line) => /^\d\. /.test(line))).toHaveLength(4);
  });

  it("§7: bindingene er `APPROVAL_BINDING_RULES`, rad for rad, og tallene og domenene er det koden har", () => {
    const text = section(7);
    const rows = rowsStartingWith(text, /^\| `[a-z_]+\.[a-z_]+` \| (spend|cross_entity) \|/);
    expect(rows.map((r) => r[0])).toEqual(Object.keys(APPROVAL_BINDING_RULES));
    expect(Object.keys(APPROVAL_BINDING_RULES)).toHaveLength(10);
    for (const row of rows) {
      const rule = APPROVAL_BINDING_RULES[row[0] as string];
      expect(row[1], row[0]).toBe(rule?.kind);
      expect(row[2], row[0]).toBe(rule?.kind === "spend" ? "beløp, valuta, mottaker-digest" : "mål-tenant (valgfritt beløp og valuta)");
    }
    expect(APPROVAL_FINANCE_MAX_AMOUNT).toBe(1_000_000_000_000);
    expect(text).toContain("høyst 1000000000000");
    expect(text).toContain(`${APPROVAL_V2_MAX_TTL_MS} ms (5 minutter`);
    expect(text).toContain(`${APPROVAL_MAX_CLOCK_SKEW_MS} ms frem i tid`);
    for (const t of ["`jarvis.signed-approval.v2`", "`jarvis.signed-approval.v2.second-device`", "`policy_version`", "`request_digest`", "`second_device_evidence`", "`expected_amount_ore`", "`expected_currency`", "`expected_recipient`", "`binding_unavailable`", "`approval_downgrade`", "`MAX_AMOUNT_MINOR_UNITS`"]) {
      expect(text, t).toContain(t);
    }
    const contract = read("packages/contracts/src/approval-v2.ts");
    expect(contract).toContain('APPROVAL_V2_SIGNING_DOMAIN = "jarvis.signed-approval.v2"');
    expect(contract).toContain('APPROVAL_V2_SECOND_DEVICE_DOMAIN = "jarvis.signed-approval.v2.second-device"');
  });

  it("§8-tabellen (verifikatorens 41 avslagskoder) er `APPROVAL_V2_DENIAL_CODES` i rekkefølge, med steg og klientkode fra koden", () => {
    const text = section(8);
    const rows = rowsStartingWith(text, /^\| \d+ \| `[a-z_0-9]+` \|/);
    expect(rows.map((r) => r[1])).toEqual([...APPROVAL_V2_DENIAL_CODES]);
    expect(APPROVAL_V2_DENIAL_CODES).toHaveLength(41);
    const steps: Array<[number, readonly string[]]> = [
      [1, ["malformed_approval_v2"]], [2, ["unknown_device", "device_tenant_mismatch", "approver_mismatch"]],
      [3, ["approver_device_limited", "approver_device_revoked", "approver_device_posture_missing", "approver_device_posture_stale"]],
      [4, ["approver_membership_missing", "approver_membership_not_active", "approver_membership_not_started", "approver_membership_expired", "approver_org_not_active"]],
      [5, ["approver_role_not_permitted", "approver_limit_missing", "approver_limit_currency_mismatch", "approver_limit_exceeded"]], [6, ["invalid_signature"]],
      [7, ["tenant_mismatch", "person_mismatch", "tool_mismatch", "action_mismatch", "parameters_mismatch", "request_digest_mismatch", "policy_version_mismatch", "amount_mismatch", "currency_mismatch", "target_mismatch", "binding_missing", "binding_not_applicable"]],
      [8, ["issued_in_future", "ttl_exceeded", "expired"]], [9, ["second_device_required", "second_device_unavailable", "second_device_invalid"]],
      [10, ["nonce_already_used", "nonce_store_error", "approver_epoch_changed", "approver_device_changed", "policy_version_changed"]]
    ];
    expect(steps.flatMap(([, codes]) => codes)).toEqual([...APPROVAL_V2_DENIAL_CODES]);
    const stepOf = new Map(steps.flatMap(([step, codes]) => codes.map((code) => [code, step] as const)));
    for (const row of rows) {
      const code = row[1] as string;
      expect(Number(row[0]), `${code}: steg`).toBe(stepOf.get(code));
      expect(row[2], `${code}: klientkode`).toBe(clientSafeAuthorityReason(code));
    }
    expect([...AUTHORITY_CLIENT_REASONS]).toEqual(["approval_required", "approval_invalid", "approval_not_authorized", "reauthorization_required", "action_not_permitted"]);
    for (const reason of AUTHORITY_CLIENT_REASONS) expect(text, reason).toContain(`\`${reason}\``);
    for (const t of ["De 41 kodene", "`second_device_unavailable` (DENY)", "MC-4b er DEFERRED", "En ukjent intern kode mapper til `action_not_permitted`", "brenner ikke engangs-ID-en"]) expect(text, t).toContain(t);
    // klienten får aldri en annen kode enn de fem
    for (const code of [...APPROVAL_V2_DENIAL_CODES, ...AUTHORITY_REASONS, "ukjent_kode_x"]) expect(AUTHORITY_CLIENT_REASONS as readonly string[], code).toContain(clientSafeAuthorityReason(code));
  });

  it("§9: forbruket er én setning, kodene og den ærlige garantien står der, og SQL-en i koden har de tre kontrollene", () => {
    const text = section(9);
    for (const t of ["ÉN betinget INSERT", "`ON CONFLICT (nonce) DO NOTHING`", "`approver_device_changed`", "`approver_epoch_changed`", "`policy_version_changed`", "`nonce_already_used`", "`nonce_store_error`", "**Ærlig om garantien:**", "`FOR SHARE` krever UPDATE-rettighet", "READ COMMITTED", "samme rekkefølge enhver godkjenning har"]) {
      expect(text, t).toContain(t);
    }
    const store = read("modules/core/src/services/authority-v2-store.ts");
    for (const t of ["member AS (", "device AS (", "policy AS (", "ON CONFLICT (nonce) DO NOTHING", "d.trust_state = 'trusted'", "pt.membership_epoch = $16::bigint"]) expect(store, t).toContain(t);
  });

  it("§10: policy_version-kilden gir null uten rad, kaster ved en uleselig rad, og er kun bundet i enforce (kilden finnes i MC-3 med de reasons dokumentet nevner)", () => {
    const text = section(10);
    for (const t of ["`PgPolicyVersionSource.current(tenant)`", "`null`", "KASTER", "`policy_version_unavailable`", "Kilden bindes KUN i `enforce`", "`grant_policy_version_changed`"]) expect(text, t).toContain(t);
    expect(read("modules/core/src/services/session-grant-service.ts")).toContain("policy_version_unavailable");
    expect(read("packages/contracts/src/session-grant.ts")).toContain("grant_policy_version_changed");
    const wiring = read("apps/api/src/authority-v2-wiring.ts");
    expect(wiring).toContain("grants: enforce ? { policyVersion: new PgPolicyVersionSource(args.pool) } : {},");
  });

  it("§11-§12: AU6-vakten, revisjonstypene, trinnene og de seks signalene er det koden har", () => {
    const au6 = section(11);
    for (const t of ["`enforce` **nekter å starte**", "`external_tenant_in_owner_tenants_refusing_to_start`", "`authority_v2_external_tenant_in_owner_tenants_observed`", "`external_tenant_in_owner_tenants`", "`findExternalOwnerTenants`"]) expect(au6, t).toContain(t);
    const text = section(12);
    const audit = rowsStartingWith(text, /^\| `authority\.[a-z_]+` \|/);
    expect(audit.map((r) => r[0])).toEqual(Object.values(AUTHORITY_AUDIT_TYPES));
    expect(Object.values(AUTHORITY_AUDIT_TYPES)).toHaveLength(4);
    expect(audit.map((r) => r[1])).toEqual(["ALLOW", "ALLOW", "DENY", "ALLOW"]);
    for (const stage of AUTHORITY_AUDIT_STAGES) expect(text, stage).toContain(`\`${stage}\``);
    expect(AUTHORITY_AUDIT_STAGES).toHaveLength(3);
    for (const field of ["mode", "stage", "class", "policy_version", "contract", "pc1", "reasons"]) expect(text, field).toContain(`\`${field}\``);
    const signals = rowsStartingWith(text, /^\| `[a-z_0-9]+` \| /).filter((r) => (AUTHORITY_SIGNAL_KINDS as readonly string[]).includes(r[0] as string));
    expect(signals.map((r) => r[0])).toEqual([...AUTHORITY_SIGNAL_KINDS]);
    expect(AUTHORITY_SIGNAL_KINDS).toHaveLength(6);
    expect(signals.find((r) => r[0] === "class_d_denials_repeated")?.[1]).toContain("5 avslag pr 10 minutter");
    const gate = read("modules/policy/src/authority-v2/gate.ts");
    expect(gate).toContain("options.repeat?.threshold ?? 5");
    expect(gate).toContain("options.repeat?.window_ms ?? 10 * 60_000");
    for (const t of ["`AuthoritySignalSink`", "`authority_signal`", "`RecordingAuthoritySignalSink`"]) expect(text, t).toContain(t);
  });

  it("§13: flagget er eksakt (usatt/tom/off = AV, observe og enforce eksakte, en ukjent verdi er en oppstartsfeil med kun problemkoden), og meldingene står i dokumentet og i koden", () => {
    expect(MC_AUTHORITY_V2_ENV).toBe("JARVIS_MC_AUTHORITY_V2");
    for (const [value, mode] of [[undefined, "off"], ["", "off"], ["off", "off"], ["observe", "observe"], ["enforce", "enforce"], ["Enforce", "off"], [" observe", "off"], ["true", "off"], ["1", "off"]] as const) {
      expect(authorityV2Mode({ [MC_AUTHORITY_V2_ENV]: value }), String(value)).toBe(mode);
    }
    expect(authorityV2ConfigProblems({})).toEqual([]);
    expect(authorityV2ConfigProblems({ [MC_AUTHORITY_V2_ENV]: "" })).toEqual([]);
    expect(authorityV2ConfigProblems({ [MC_AUTHORITY_V2_ENV]: "Enforce" })).toEqual(["authority_v2_mode_invalid"]);
    expect(authorityV2ConfigProblems({ [MC_AUTHORITY_V2_ENV]: "true" })).toEqual(["authority_v2_mode_invalid"]);
    const text = section(13);
    const wiring = read("apps/api/src/authority-v2-wiring.ts");
    const messages = rowsStartingWith(text, /^\| `[a-z_0-9]+` \| /).map((r) => r[0] as string);
    expect(messages).toEqual(["mc_authority_v2_enabled", "mc_authority_v2_config_invalid_refusing_to_start", "mc_authority_v2_startup_failed_refusing_to_start", "external_tenant_in_owner_tenants_refusing_to_start", "authority_v2_external_tenant_in_owner_tenants_observed", "authority_signal"]);
    for (const message of messages) expect(wiring, message).toContain(message);
    for (const t of ["`off`, `observe` eller `enforce`", "**nekter å starte**", "ÉN gang per prosess", "**AV betyr:**", "**PÅ:**", "`authority_v2_mode_invalid`", "migrasjon 160, 163, 165 og 166", "fem `LIMIT 0`-spørringer"]) expect(text, t).toContain(t);
    expect((wiring.match(/FROM \w+ LIMIT 0"/g) ?? []).length).toBe(5);
  });

  it("flagget står i .env.example, compose (api og worker) og service-env", () => {
    expect(read(".env.example")).toContain("# JARVIS_MC_AUTHORITY_V2=observe");
    const compose = read("infra/local/docker-compose.yml");
    expect(compose.match(/JARVIS_MC_AUTHORITY_V2: "\$\{JARVIS_MC_AUTHORITY_V2:-\}"/g)).toHaveLength(2);
    expect(read("infra/local/service-env.mjs")).toContain("JARVIS_MC_AUTHORITY_V2");
  });

  it("§14: utrullingstrinnene har SQL mot kolonnene som finnes (audit_events.at, ikke occurred_at) og beskriver steg 3 (klassifiser enheter) før observe og enforce", () => {
    const text = section(14);
    for (const t of [
      "SELECT device_kind_source, trust_state, count(*) FROM devices WHERE revoked_at IS NULL GROUP BY 1, 2;", "WHERE type IN ('authority.would_deny', 'authority.would_require_approval')", "FROM audit_events WHERE type = 'authority.denied'",
      "FROM audit_events WHERE type = 'device.trust_would_deny'", "JARVIS_MC_AUTHORITY_V2=observe", "JARVIS_MC_AUTHORITY_V2=enforce", "Klassifiser enheter FØR `enforce`", "on_missing: deny", "Gå aldri rett til `enforce` i produksjon"
    ]) {
      expect(text, t).toContain(t);
    }
    expect(text).not.toContain("occurred_at");
    // kolonnene SQL-en bruker finnes i migrasjonene
    const audit = read("modules/core/src/db/migrations/004_audit_cost.sql");
    for (const column of ["at ", "type ", "reason ", "payload "]) expect(audit, column).toContain(`  ${column}`);
    const trust = read("modules/core/src/db/migrations/163_device_trust.sql");
    for (const column of ["device_kind_source", "trust_state"]) expect(trust, column).toContain(column);
    expect(text).toContain("min(at) AS first_at");
    expect(text.indexOf("Klassifiser enheter FØR `enforce`")).toBeLessThan(text.indexOf("**`observe`:**"));
    expect(text.indexOf("**`observe`:**")).toBeLessThan(text.indexOf("**`enforce`:**"));
  });

  it("§15: CLI-kommandoene, exit-kodene og avslagskodene er det koden og skriptet har", () => {
    const text = section(15);
    const rows = rowsStartingWith(text, /^\| `(status|verify|template|seed|publish) /);
    expect(rows.map((r) => (r[0] as string).split(" ")[0])).toEqual(["status", "verify", "template", "seed", "publish"]);
    const cli = read("apps/api/src/authority-policy-cli.ts");
    for (const command of ["status:", "verify:", "template:", "seed:", "publish:"]) expect(cli, command).toContain(command);
    const script = read("ops/nas/authority-policy.sh");
    expect(script).toContain("status|verify|template|seed|publish");
    expect(script).toContain("authority-policy-main.ts");
    expect(cli).toContain("0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen");
    for (const t of ["**DRY-RUN uten `--confirm`**", "Exit-kode **0**", "**2**", "**3**", "`migrate`-tjenesten", "INGEN nettverksrute", "`policy_invalid`", "`reason_invalid`", "`actor_invalid`", "`tenant_not_found`", "`version_conflict`", "`insufficient_privilege`", "`role_invalid`", "`version_limit`"]) {
      expect(text, t).toContain(t);
    }
    const store = read("modules/core/src/services/authority-v2-store.ts");
    for (const code of ["policy_invalid", "reason_invalid", "actor_invalid", "tenant_not_found", "version_conflict", "insufficient_privilege", "role_invalid", "version_limit"]) expect(store, code).toContain(`| "${code}"`);
  });

  it("§16: flagget AV er tilbakerullingen, ingen down-migrasjon, og advarselen står der", () => {
    const text = section(16);
    for (const t of ["**Umiddelbar tilbakerulling = flagget AV:**", "Ingen down-migrasjon", "**ADVARSEL:**", "`mc_authority_v2_config_invalid_refusing_to_start`", "Låst ute i `enforce`"]) expect(text, t).toContain(t);
  });

  it("§17: mutantseksjonen er konsistent: kategoriradene summerer til det totale antallet, og sluttstatusen er forklart", () => {
    const text = section(17);
    const total = Number(/\*\*(\d+) mutanter kjørt\*\*/.exec(text)?.[1]);
    expect(total).toBeGreaterThanOrEqual(80);
    const rows = rowsStartingWith(text, /^\| [^|]+ \| \d+ \| \d+ \| \d+ \|/);
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(rows.reduce((sum, r) => sum + Number(r[1]), 0)).toBe(total);
    for (const row of rows) expect(Number(row[2]) + Number(row[3]) + Number(row[4] ?? 0), row[0]).toBe(Number(row[1]));
    const killed = Number(/\*\*(\d+) drept\*\*/.exec(text)?.[1]);
    expect(rows.reduce((sum, r) => sum + Number(r[2]), 0)).toBe(killed);
    for (const t of ["EKVIVALENT", "mutpg.py"]) expect(text, t).toContain(t);
  });

  it("fiks-runde 1: grensen mot utsiden, sikkerhetsbryterne, v2 som ekstra krav, kontrollsummen, ærlig CLI-modus, JARVIS-150 og backup står i dokumentet og følger koden", () => {
    const resolver = section(5);
    for (const t of ["**Grensen mot utsiden (fiks-runde 1, B-M1):**", "**Sikkerhetsbrytere (fiks-runde 1, B-M2; utvidet i fiks-runde 2, dB-L1, dB-L2 og dB-L3).**", "`SAFETY_SWITCH_ACTIONS`", "**PARTIAL:** `incidents.transition`", "`wpmc7-fix1-policy-routes`", "`explainToolFailure`"]) expect(resolver, t).toContain(t);
    expect(SAFETY_SWITCH_ACTIONS).toHaveLength(37);
    expect(resolver).toContain(`har ${SAFETY_SWITCH_ACTIONS.length} eksakte nøkler`);
    // fiks-runde 2: de fire listene og stramming/frigjøring står i dokumentet med riktige tall (fiks-runde 3: containment 20 og stramming 20 med `situations:clear_autonomy_policy`)
    for (const t of ["UNIONEN av fire navngitte lister", "`DIRECT_ROUTE_BRAKES` (3:", "`CONTAINMENT_ACTIONS` (20:", "`KILL_SWITCH_ACTIONS` (8 ", "`SELF_RECOVERY_ACTIONS` (8;", "`SAFETY_TIGHTENING_ACTIONS` (20,", "nekter aldri en stramming", "men gjelder frigjøring og gjenoppretting", "IKKE PC-1, kun-lese-rollen eller styrkekravet for frigjøring"]) expect(resolver, t).toContain(t);
    expect(resolver).not.toContain("aldri nektes av en policy eller en ødelagt policyrad");
    expect(section(2)).toContain("**v2-godkjenning som EKSTRA krav for klasse A, B og C (fiks-runde 1, B-M3).**");
    expect(section(4)).toContain("**Kontrollsummen er INTEGRITET, ikke AUTENTISITET**");
    const pc1 = section(6);
    for (const t of ["**Begrensninger (fiks-runde 1, B-L1 og B-L3).**", "`wpmc7-fix1-registry-guard`", "**PARTIAL:** en tenant-utvidet handling"]) expect(pc1, t).toContain(t);
    expect(section(9)).toContain("tenant-filtrene i setningen");
    expect(section(12)).toContain("`enforce`: en sikkerhetsbryter (§5)");
    // modusen: CLI-en leser ikke flagget og sier det ærlig (samme tekst i koden og i dokumentet)
    const cli = read("apps/api/src/authority-policy-cli.ts");
    expect(cli).toContain('const MODE_LABEL = "modus ukjent her: se api/worker";');
    expect(cli).not.toContain("håndheves ikke før flagget");
    expect(section(13)).toContain("**Policy-CLI-en (`migrate`-tjenesten) leser den IKKE**");
    const cliSection = section(15);
    for (const t of ["«modus ukjent her: se api/worker»", "`ADVARSEL:`", "`second_device_unavailable`", "`role_not_activated`", "`apps/api/src/authority-policy-io.ts`"]) expect(cliSection, t).toContain(t);
    expect(cliSection).not.toContain("håndheves ikke (kommandoen sier det)");
    const limits = section(18);
    for (const t of ["**Residual: JARVIS-150 gjelder også v2-godkjenninger**", "**Bevisst (fiks-runde 1, B-M4):**", "**Bevisst (fiks-runde 1, A-F5 og A-F6):**", "`device_trust_events`", "**Informasjon fra de to reviewene (fiks-runde 1):**", "`binding_required`"]) expect(limits, t).toContain(t);
    expect(read("modules/watchdog/src/backup.ts")).toContain('"tenants", "authority_policies", "people"');
    // test-fakene er ikke eksportert fra produksjonsflaten
    expect(read("modules/policy/src/authority-v2/index.ts")).not.toMatch(/in-memory/);
    expect(existsSync(join(ROOT, "modules/policy/test/support/authority-v2-in-memory.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "modules/policy/src/authority-v2/in-memory.ts"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fiks-runde 2 (D-497): hele ærlighetssetningene låses, og de foreldede seeding-påstandene er borte
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("fiks-runde 2 (L-2): runtime-rollen har KUN SELECT; seeding og publisering er admin-/CLI-handlinger (ingen foreldet påstand om at runtime kan seede versjon 1)", () => {
  const STALE = /runtime[^.\n]{0,40}kan kun (?:seede|opprette)|kan kun seede versjon 1|kun opprette versjon 1|runtime kan kun opprette/;

  it("de fire stedene som sa det feil sier nå det samme som migrasjonen og runbooken, og ingen av dem har den gamle formuleringen", () => {
    const store = read("modules/core/src/services/authority-v2-store.ts");
    const script = read("ops/nas/authority-policy.sh");
    const inventory = read("docs/security/PROCESSING_INVENTORY.md");
    const migrationTest = read("modules/core/test/wpmc7-migration.test.ts");
    expect(store).toContain("Runtime-rollen har KUN SELECT (migrasjon 165, fiks-runde 1, A-F2): både seeding av versjon 1 og publisering av senere versjoner er en admin-/CLI-handling, og `publish` over runtime-poolen gir `insufficient_privilege`.");
    expect(script).toContain("runtime-rollen har kun SELECT på authority_policies: både seeding og publisering er admin-/CLI-handlinger, migrasjon 165");
    expect(inventory).toContain("`authority_policies` er append-only (trigger i databasen, også for admin; runtime-rollen har kun SELECT: seeding og publisering er admin-/CLI-handlinger) og slettes aldri");
    expect(migrationTest).toContain('describe("C. innsettingsvakten: monoton versjon, lukket rolleordforråd; runtime har kun SELECT (seeding og publisering er admin-/CLI-handlinger)"');
    for (const [name, text] of Object.entries({ store, script, inventory, migrationTest, doc, migration165: read("modules/core/src/db/migrations/165_authority_policies.sql"), cli: read("apps/api/src/authority-policy-cli.ts") })) {
      expect(text, name).not.toMatch(STALE);
    }
    // runbooken sier det samme i §4 og §15
    expect(section(4)).toContain("**Runtime-rollen har KUN SELECT** (fiks-runde 1, A-F2): seeding (versjon 1) og publisering (versjon 2 og senere) er en admin-handling (policy-CLI-en, §15; `migrate`-tjenestens admin-pool)");
    expect(section(15)).toContain("runtime-rollen har kun SELECT på `authority_policies`");
  });

  it("detektoren selv: den gamle formuleringen ville blitt funnet", () => {
    for (const stale of ["runtime kan kun seede versjon 1", "runtime kan kun opprette versjon 1", "og runtime-rollen kan kun seede versjon 1: databasevakten"]) expect(STALE.test(stale), stale).toBe(true);
    for (const fine of ["runtime-rollen har kun SELECT", "seeding og publisering er admin-/CLI-handlinger"]) expect(STALE.test(fine), fine).toBe(false);
  });
});

describe("fiks-runde 2 (L-3): HELE ærlighetssetningene er låst (en omformulering til det motsatte feller testen)", () => {
  it("§4: kontrollsummen kan regnes om av den som kan skrive til tabellen (R07), og beskyttelsen er rettighetene, ikke summen", () => {
    expect(section(4)).toContain(
      "så den fanger utilsiktet endring og skrivefeil, men beviser ikke hvem som skrev raden: en som kan skrive til tabellen (admin eller superbruker) kan regne ut en gyldig sum og slå av triggerne (append-only kan omgås med `session_replication_role = replica` eller `DISABLE TRIGGER`, som for repoets øvrige append-only-tabeller; runtime-rollen får `42501` på begge). Beskyttelsen mot en forfalsket policy er rettighetene (runtime har KUN SELECT, se under), ikke summen."
    );
  });

  it("§9: forbruket sjekker IKKE `expires_at` på nytt (R13)", () => {
    expect(section(9)).toContain("(1) forbruket sjekker IKKE `expires_at` på nytt (kun verifikatoren gjør det, som i v1; levetiden er høyst 5 minutter);");
  });

  it("§15: policyfilen må være en vanlig fil på høyst 16384 byte (R06), advarslene er ikke uttømmende, og utskriften går gjennom `terminalSafe`", () => {
    const text = section(15);
    expect(text).toContain("Policyfilen må være en vanlig fil på høyst 16384 byte (`apps/api/src/authority-policy-io.ts`; stdin leses med et hardt tak).");
    expect(text).toContain("**Advarslene er IKKE uttømmende:** en policy uten advarsel er ikke bevist trygg (de dekker de kjente fellene, ikke alle kombinasjoner).");
    expect(text).toContain("All utskrift (også feilmeldinger som gjentar et argument) går gjennom `terminalSafe` fra MC-4a (ESC, retningsstyring og usynlige tegn vises som `\\u{hex}`), unntatt `template` som er maskinlesbar JSON.");
    expect(text).toContain("Eier-advarslene (e) og (f) avgjøres av SELVE resolveren (den suverene eierens utfall), så de kan ikke drive fra reglene.");
    expect(AUTHORITY_POLICY_MAX_BYTES).toBe(16_384);
  });

  it("§18: JARVIS-150 gjelder også v2-godkjenninger (R03, R11), CHECK-ene uten NOT VALID (R04) og backup-gapet (R14) er hele setninger", () => {
    const text = section(18);
    expect(text).toContain("En v2-godkjenning utstedt for et medlemskap som en ADMIN sletter og gjeninnfører innen godkjenningens levetid (høyst 5 minutter, `max_ttl_ms`) kan derfor forbrukes når den nye raden har samme epoke.");
    expect(text).toContain("Kravet er en admin-handling (sletting og gjeninnsetting av medlemsraden) i et vindu på høyst 5 minutter; en vanlig suspendering, tilbakekalling, rolle-, grense- eller vindusendring øker epoken og er dekket.");
    expect(text).toContain("Epoken bindes IKKE til radens opprettelsestid her (en varig, aldri-nullstilt teller er en MC-2-endring; ledger-raden JARVIS-150 peker på «MC-2 eller MC-7»).");
    expect(text).toContain("(a) `166` legger til CHECK-ene uten `NOT VALID`: migrasjonen skanner `approvals` én gang under en kort, streng lås (ingen tabellomskriving; tabellen er liten, retensjon 073); akseptert.");
    expect(text).toContain(
      "**Ledger-notat:** `device_trust_events` og `device_posture_evidence` (begge MC-4a, migrasjon 163) står IKKE i backupen (`TIER1_TABLES` i `modules/watchdog/src/backup.ts`); det er et MC-4a-gap og er ikke rørt her (denne pakken fører det kun; forslag til en egen liten pakke: en dekningsvakt som sammenligner `TIER1_TABLES` med tabellene som er klassifisert som varige, så et slikt gap feiler en test)."
    );
    // og backupen har faktisk IKKE de to MC-4a-tabellene (dokumentet sier det som er sant; en dag de kommer inn skal setningen oppdateres, ikke stå igjen)
    const backup = read("modules/watchdog/src/backup.ts");
    const start = backup.indexOf("const TIER1_TABLES = [");
    const arrayText = backup.slice(start, backup.indexOf("];", start)).split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n");
    const tables = [...arrayText.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(tables).toContain("authority_policies");
    expect(tables).not.toContain("device_trust_events");
    expect(tables).not.toContain("device_posture_evidence");
  });

  it("§18 (delta-reviewene): hele setningene for d396-blindsonen (I-3), DB-rammen (I-4), BackupService (I-5), de to append-only-konvensjonene (I-6), den ubrukte tjenesten (I-9) og fingeravtrykket (I-8)", () => {
    const text = section(18);
    for (const sentence of [
      "dekningsvakten `d396` (B) ser kun `export class (Fake|InMemory|...)` i `src/`; `export const FakeX = class {}` ser den ikke (blindsone, identisk med main; I-3)",
      "DB-rammen er bare en ramme (I-4): `policy_ck` og innsettingsvakten kontrollerer formatets hovedtrekk, ikke alt koden (zod strict) krever, så admin-SQL kan sette inn rader koden avviser",
      "en slik rad leses som `unreadable` og gir DENY for klasse B-D også i en eier-tenant til policy-CLI-en publiserer en gyldig versjon (kun admin; CLI-en validerer først).",
      "`BackupService` (alle tabeller, ikke MC-7 alene; I-5) mister µs-presisjonen i tidsstempler (JS `Date`), og `backup()` med en rolle uten BYPASSRLS gir 0 rader uten feil.",
      "Repoet har nå TO append-only-konvensjoner (I-6): MC-13a bruker `ENABLE ALWAYS TRIGGER` mot `session_replication_role = replica`, mens MC-7 beholder ORIGIN-triggere (bypassbare for en superbruker; runtime-rollen får `42501`), og `BackupService.restore` bygger på `replica`; bevisst, men et D-forslag til lead: velg én konvensjon.",
      "`authority-v2-wiring.ts` bygger også en `AuthorityPolicyService` på runtime-poolen (I-9): den er ubrukt der, og `publish` gir alltid `insufficient_privilege`.",
      "`core.policy`-fingeravtrykket dekker nå også `modules/policy/src/policy-gateway.ts` (I-8; B-M1, B-M2 og B-M3 endret den)."
    ]) expect(text, sentence).toContain(sentence);
    expect(JSON.parse(read("config/program/components/core.policy.json")).contract.files).toContain("modules/policy/src/policy-gateway.ts");
  });

  it("§17 (fiks-runde 2): sluttstatusen er forklart: 8 ekvivalente (S19 er IKKE ekvivalent og er drept), reviewernes S20 og S21 er korrigert, RG3 er en dokumentert blindsone, og de to mutantene som overlevde første kjøring er navngitt", () => {
    const text = section(17);
    expect(text).toContain("**560 mutanter kjørt**, **552 drept**, 8 EKVIVALENTE, 0 overlevende uforklart.");
    expect(text).toContain("De 8 EKVIVALENTE mutantene (en endring som ikke kan gi en annen oppførsel; S19, `exists = true` for en enhet uten medlemsrad, var den niende, men er IKKE ekvivalent og er drept av en ny registertest i fiks-runde 2, se under):");
    expect(text).toContain("**Fiks-runde 2 korrigerer dette for S20 og S21 i review A:** de er IKKE ekvivalente");
    expect(text).toContain("RG3 (fritt formet objekt-node i et verktøyskjema) er IKKE kjørt på nytt: det er en dokumentert blindsone (§6), ikke et testhull.");
    expect(text).toContain("To av dem overlevde første kjøring og er drept etter at testene ble skjerpet: F81 (begrunnelsens grense, `BETWEEN 1 AND 499`: 500 tegn var aldri prøvd) og F82 (utskriftsvakten på `out`");
    // listen over ekvivalente mutanter har nøyaktig de åtte (ingen S19)
    const equivalents = [...text.matchAll(/^- \*\*([A-Z]\d+):\*\* /gm)].map((m) => m[1]);
    expect(equivalents).toEqual(["A12", "R15", "V06", "G18", "S05", "S14", "S18", "S20"]);
  });

  it("§5 og §6 (fiks-runde 2): bryterlistene, stramming mot frigjøring, den ærlige kodetabellen, observabiliteten (dB-I3) og blindsonen for fritt formede objekt-noder (dB-I1)", () => {
    const resolver = section(5);
    expect(resolver).toContain("**Hele kodetabellen er pinnet (fiks-runde 2, dB-L4):** alle 58 interne koder (17 resolver-årsaker + 41 godkjenningskoder) med forventet klientkode står håndskrevet i `wpmc7-fix1-boundary` (`FULL_TABLE`, aldri utledet av `clientSafeAuthorityReason`)");
    expect(resolver).toContain("grensen grovkorner KUN strenger som starter med `authority_v2_` eller `class_d_v2_`.");
    expect(resolver).toContain("den FULLE koden står kun i `authority.denied`-revisjonen og i `policy_decisions` (sistnevnte kun med `JARVIS_POLICY_AUDIT_SINK=db`, ellers ringbufferen). Det er bevisst (B-M1), men eieren bør vite det; de fem kodene står ikke i feilkoderegisteret (kun de interne).");
    expect(resolver).toContain("**PARTIAL:** `incidents.transition` (klasse B, eierens hendelseslivssyklus) står BEVISST utenfor listene (lead-beslutning: reversibel og ingen bryter), så en policy med klasse B = roles/deny kan nekte den.");
    const pc1 = section(6);
    expect(pc1).toContain("**Blindsone (fiks-runde 2, dB-I1; RG3 i mutantlisten):** 14 verktøy har fritt formede objekt-noder i skjemaet");
    expect(pc1).toContain("en tenant-referanse nøstet i en slik node er usynlig for PC-1 (kun de fem toppnivånøklene) og for registervakten.");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fiks-runde 3 (D-497, delta-review 2): gjennomslaget, step-up-presiseringen, de bevisste unntakene og GT2 står i dokumentet og følger koden
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("fiks-runde 3 (dB2-1, dB2-2, dB2-4, dB2-5, dB2-6): gjennomslaget, step-up-presiseringen og de bevisste unntakene står i dokumentet og følger koden", () => {
  it("§5 (dB2-1): `situations:clear_autonomy_policy` er en bryter og en stramming (unionen 37, containment 20, stramming 20), og hele ordlyden om gjennomslaget og kjedevakten er låst", () => {
    const resolver = section(5);
    expect(isSafetySwitchAction("situations", "clear_autonomy_policy")).toBe(true);
    expect(isSafetyTighteningAction("situations", "clear_autonomy_policy")).toBe(true);
    expect(CONTAINMENT_ACTIONS).toHaveLength(20);
    expect(SAFETY_TIGHTENING_ACTIONS).toHaveLength(20);
    expect(SAFETY_SWITCH_ACTIONS).toHaveLength(37);
    for (const t of [
      "**Gjennomslag og kjedevakt (fiks-runde 3, dB2-1).**",
      "`executive:revoke_autonomy_binding` er et GJENNOMSLAG: det kaller `situations:list_autonomy_policies` (klasse A) og `situations:clear_autonomy_policy` (klasse C) gjennom Tool Gateway på nytt, og HVERT nøstet kall går gjennom `policy.authorize` igjen.",
      "så bremsen var strengere enn i v1 (D-41: ingen kunstig sperre for eieren).",
      "(unionen 36 -> 37, containment 19 -> 20, stramminger 19 -> 20; frigjøringene er fortsatt 13)",
      "`wpmc7-fix3-proxy-chain-db`: fem policytilstander x `off`/`observe`/`enforce`",
      "KJEDEVAKT (`wpmc7-fix1-registry-guard`, blokk E)",
      "Vakten fant 16 nøstede bryterkall, alle i `modules/executive/src/service.ts`",
      "3 klasse A-lesinger og 6 begrunnede unntak",
      "**Kjent grense:** et gjennomslag som går via en injisert funksjon i stedet for `gateway.execute` (ingen i dag) ses ikke av vakten"
    ]) expect(resolver, t).toContain(t);
    // de refererte filene finnes, og kjedevakten leser pakkene dokumentet nevner
    for (const file of ["apps/api/test/wpmc7-fix3-proxy-chain-db.test.ts", "apps/api/test/support/nested-call-ast.ts", "apps/api/test/wpmc7-fix1-registry-guard.test.ts"]) expect(existsSync(join(ROOT, file)), file).toBe(true);
    const guard = read("apps/api/test/wpmc7-fix1-registry-guard.test.ts");
    for (const dir of ["modules/executive/src", "modules/owner-controls/src", "modules/situations/src", "modules/finance/src"]) {
      expect(resolver, dir).toContain(`\`${dir}\``);
      expect(guard, dir).toContain(`"${dir}"`);
    }
  });

  it("§5 (dB2-4): step-up er presisert: ikke generelt et Tool Gateway-krav, men rutene `/executive/mutate` og `/owner-controls/connector-credentials` og `step_up_required` kun på tre definisjoner; 13 av de 20 stramminger mangler et unntatt navn", () => {
    const resolver = section(5);
    for (const t of [
      "**Step-up er presisert (fiks-runde 3, dB2-4):** legacy step-up er IKKE generelt et Tool Gateway-krav for bryterne.",
      "kalt fra `/executive/mutate` og `/owner-controls/connector-credentials` i `apps/api/src/server.ts`, etter handlingsNAVN",
      "Tool Gateway har `step_up_required` på selve definisjonen kun for `revoke_all_devices` (begge verktøy) og `revoke_autonomy_binding` blant bryterne.",
      "13 av de 20 stramminger har IKKE et step-up-unntatt navn (7 har det)",
      "gjennom disse rutene har unntaket i v2 ingen praktisk effekt for de 13 i dag, fordi rutene krever en signert enhetsøkt først (det virker kun for kall som når Tool Gateway uten om rutene)."
    ]) expect(resolver, t).toContain(t);
    // den gamle, upresise formuleringen er borte fra dokumentet og fra kontraktene
    expect(doc).not.toContain("legacy step-up i Tool Gateway");
    const contract = read("packages/contracts/src/authority-v2.ts");
    expect(contract).not.toContain("step-up i Tool Gateway");
    for (const t of [
      "legacy step-up er IKKE generelt et Tool Gateway-krav for bryterne",
      "Tool Gateway har `step_up_required` på selve definisjonen kun for `revoke_all_devices` (begge verktøy) og `revoke_autonomy_binding` blant bryterne.",
      "13 av de 20 stramminger har IKKE et step-up-unntatt navn",
      "GJENNOMSLAG (fiks-runde 3, dB2-1): `executive:revoke_autonomy_binding` er et gjennomslag som kaller `situations:list_autonomy_policies` (klasse A) og `situations:clear_autonomy_policy` (klasse C) gjennom Tool Gateway PÅ NYTT"
    ]) expect(contract, t).toContain(t);
    // kodens side: unntaksmengden leses fra `step-up.ts` (sju navn), og 7 av de 20 stramminger har et unntatt navn
    const stepUp = read("apps/api/src/step-up.ts");
    const setStart = stepUp.indexOf("STEP_UP_EXEMPT_ACTIONS: ReadonlySet<string> = new Set([");
    const exemptNames = [...stepUp.slice(setStart, stepUp.indexOf("]);", setStart)).split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n").matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string).sort();
    expect(exemptNames).toEqual(["activate_kill_switch", "cancel_task", "enable_finance_kill_switch", "freeze_connector", "pause_domain", "resolve_situation", "test_connector"]);
    const exempt = SAFETY_TIGHTENING_ACTIONS.filter((key) => exemptNames.includes(key.split(":")[1] as string));
    expect(exempt).toHaveLength(7);
    expect(SAFETY_TIGHTENING_ACTIONS.length - exempt.length).toBe(13);
  });

  it("§5 (dB2-5): de seks stopp-/avbrytelseshandlingene er BEVISST ikke brytere (en policy skal kunne begrense dem), og `finance_wallester:close_card` er et begrunnet unntak; hele ordlyden er låst", () => {
    const resolver = section(5);
    const six = ["comms:revoke_account", "executive:cancel_task", "finance_neonomics:revoke_consent", "finance:revoke_vendor_provider_binding", "finance:cancel_payment_intent", "finance_vipps:cancel_payment"];
    for (const key of six) {
      expect(isSafetySwitchAction(...(key.split(":") as [string, string])), `${key} er ikke en bryter`).toBe(false);
      expect(resolver, key).toContain(`\`${key}\``);
    }
    expect(isSafetySwitchAction("finance_wallester", "close_card")).toBe(false);
    for (const t of [
      "**Bevisste unntak fra bryterlisten (fiks-runde 3, dB2-5).** Seks handlinger som ligner på en stramming er BEVISST IKKE brytere, og det er et valg, ikke en glipp:",
      "En policy skal kunne begrense hvem som får stoppe en jobb, avbryte en betaling eller koble fra en konto; en bryterstatus ville gjort policyen virkningsløs for dem",
      "og legacy-reglene (klasse, eier og suverenitet, kill switch og verktøyets egen eier-sjekk) gjelder for dem uendret.",
      "Fjerne-/avslutte-familien (`clear`, `close`, `remove`, `reset`, `expire`, `end`) ga 13 nye treff i registervakten (dB2-2): én bryter (`situations:clear_autonomy_policy`) og tolv unntak",
      "`finance_wallester:close_card` (en irreversibel kortlukking er ingen bremse: kortbremsen er `freeze_card` og `unfreeze_card`, begge brytere)"
    ]) expect(resolver, t).toContain(t);
    // registervakten har nøyaktig disse seks i sin unntaksliste (kilden til begrunnelsene)
    const guard = read("apps/api/test/wpmc7-fix1-registry-guard.test.ts");
    for (const key of [...six, "finance_wallester:close_card"]) expect(guard, key).toContain(`"${key}":`);
  });

  it("§17 (fiks-runde 3): 76 mutanter, alle drept i sluttstatus; E04, K01 og K02 kjørt på nytt, G42 overlevde første kjøring og er forklart, og GT2 er en ren støyvakt (ekvivalent for avgjørelsen)", () => {
    const text = section(17);
    for (const t of [
      "**Fiks-runde 3** (delta-review 2, MERGE ETTER FIKSER: 0 HIGH, 1 MEDIUM, 2 LOW, 6 INFO): 76 mutanter, alle drept i sluttstatus, 0 overlevende uforklart.",
      "(2) 73 NYE mutanter mot det fiks-runde 3 la til eller endret:",
      "(E04: `sovereign: true` til `false` i CLI-ens eier-orakel; K01 og K02: typevaktene i `isSafetyTighteningAction` og `isSafetySwitchAction`)",
      "Én mutant overlevde første kjøring: G42 (kategorien til et nytt unntak, `gce:reset_instance`, byttet til en annen begrunnelse; kategoriene var kun sjekket for gyldighet, ikke for riktig tilordning).",
      "G42 og tre søskenmutanter (G66 til G68) er drept",
      "GT2 (`cls !== \"A\"` i `gate.ts`, fra fiks-runde 2) er etter dB-L1-fiksen kun en støyvakt i revisjonen: den hindrer en ekstra `authority.would_deny`-rad for en klasse A-lesing og endrer ikke AVGJØRELSEN",
      "så den er ekvivalent for avgjørelsen; mutanten er drept av en test som låser revisjonsradene, ikke av et utfall."
    ]) expect(text, t).toContain(t);
    // tabellradene for fiks-runde 3 summerer til 76 (og totalen 560 = 484 + 76, drepte 552 = 476 + 76)
    const rows = rowsStartingWith(text, /^\| fiks-runde 3: /);
    expect(rows.reduce((sum, r) => sum + Number(r[1]), 0)).toBe(76);
    expect(rows.reduce((sum, r) => sum + Number(r[2]), 0)).toBe(76);
    expect(560).toBe(484 + 76);
    expect(552).toBe(476 + 76);
    // koden gate.ts har fortsatt GT2-vilkåret dokumentet beskriver
    expect(read("modules/policy/src/authority-v2/gate.ts")).toContain('const safety = cls !== "A" && isSafetySwitchAction(toolCall.tool_id, toolCall.action);');
  });

  it("§18 (dB2-6): informasjonen fra delta-review 2 er hele setninger, og `core.ledgers` avviker allerede på main (ikke denne pakkens)", () => {
    const text = section(18);
    for (const sentence of [
      "**Informasjon fra delta-review 2 (fiks-runde 3):**",
      "kjedevakten leser kilden i pakkene som eier bryterne og ser ikke et gjennomslag som går via en injisert funksjon i stedet for `gateway.execute`.",
      "(b) Fingeravtrykket til `core.ledgers` i programindeksen avviker allerede på main (en av de syv kjente `contract_fingerprint_mismatch`-funnene der); det er ikke denne pakkens og er ikke rørt her.",
      "(c) `finance_wallester:close_card` (irreversibel kortlukking) og de seks stopp-/avbrytelseshandlingene i §5 er begrunnede unntak, ikke brytere (dB2-2 og dB2-5)."
    ]) expect(text, sentence).toContain(sentence);
    // pakken har ikke rørt `core.ledgers`-skallet: filene det dekker er ikke i denne pakkens `modules/policy`- eller kontraktfiler
    const shard = JSON.parse(read("config/program/components/core.ledgers.json")) as { contract: { files: string[] } };
    expect(shard.contract.files.some((file) => file.startsWith("packages/contracts/src/authority-v2") || file.startsWith("modules/policy/"))).toBe(false);
  });
});

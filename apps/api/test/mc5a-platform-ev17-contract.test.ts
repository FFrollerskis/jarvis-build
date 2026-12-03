import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildEv17Export, buildStaleReport, toEv17CredentialStates, type Ev17CredentialState, type PlatformSecretEntry } from "@jarvis/core";
import { assessCredential, type CredentialState } from "@jarvis/self-modification";

/**
 * WP-MC5a (K7, VT3): KONTRAKTEN mot EV-17 (Credential & Identity Self-Maintenance). Kjernens `Ev17CredentialState` er STRUKTURELT identisk med EV-17s `CredentialState` (core kan ikke importere self-modification;
 * denne testen er beviset - både som type og som atferd mot den ekte `assessCredential`). Selve koblingen i `apps/api/src/evolution-source.ts` er DEFERRED (WP-OPS2a rører samme fil): en test låser at den IKKE er
 * halvveis koblet, og runbooken (§7) har den nøyaktige kontraktsnoten for den som kobler den.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NOW = new Date("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

function entry(over: Partial<PlatformSecretEntry>): PlatformSecretEntry {
  return {
    platform_secret_id: "prod.x-token", environment: "prod", category: "dns", display_name: "X", purpose: "Y", owner_role: "platform_owner", storage: "platform_vault", vault_path: "/dns", vault_key: "X_TOKEN", legacy_ref: null,
    legacy_removed_at: null, allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", max_age_days_override: null, break_glass_policy: "none", status: "active", rotation_due_reason: null,
    last_rotated_at: ago(1), last_used_at: null, last_used_by_service: null, retired_at: null, version: 1, created_at: ago(30), updated_at: ago(1), created_by: "person:o", updated_by: "person:o", ...over
  };
}

describe("typekompatibilitet (kompileringsbevis) og atferd mot den ekte assessCredential", () => {
  it("Ev17CredentialState kan tilordnes CredentialState uten cast (og omvendt for de aktuelle feltene)", () => {
    const fromCore: Ev17CredentialState = { ref: "prod.x", kind: "api_key", expires_at: null, last_refresh_ok: null, scopes_granted: [], scopes_required: [], revoked: false };
    const asEv17: CredentialState = fromCore; // kompilerer kun hvis strukturene er kompatible
    const back: Ev17CredentialState = asEv17;
    expect(back).toEqual(fromCore);
  });

  it("D-klasse 29 dager gammel = ok; 30 dager (frist nådd) = expired; innen 24 t av fristen = expiring_soon; assessCredential forstår alle", () => {
    const states = toEv17CredentialStates([
      entry({ platform_secret_id: "prod.fresh", last_rotated_at: ago(10) }), entry({ platform_secret_id: "prod.soon", last_rotated_at: new Date(NOW.getTime() - 29.5 * DAY) }),
      entry({ platform_secret_id: "prod.late", last_rotated_at: ago(31) })
    ], NOW);
    const health = Object.fromEntries(states.map((s) => [s.ref, assessCredential(s, NOW).health]));
    expect(health).toEqual({ "prod.fresh": "ok", "prod.soon": "expiring_soon", "prod.late": "expired" });
    const late = assessCredential(states.find((s) => s.ref === "prod.late") as CredentialState, NOW);
    expect(late.needs).toBe("owner_alert"); // api_key utløper aldri «auto-fornyes»: eierens handling
    expect(late.auto_action).toBe("none");
  });

  it("en HENDELSE (status rotation_due: lekkasje) ser ut som utløpt for EV-17 selv om kalenderfristen ligger frem i tid", () => {
    const [s] = toEv17CredentialStates([entry({ status: "rotation_due", rotation_due_reason: "leak_suspected", last_rotated_at: ago(1) })], NOW);
    expect(assessCredential(s as CredentialState, NOW).health).toBe("expired");
  });

  it("special (root) har ingen kalenderfrist: kind=root, expires_at=null, health=ok; event_driven/provider_specific likeså (ingen blind kalender)", () => {
    const states = toEv17CredentialStates([
      entry({ platform_secret_id: "prod.root-a", risk_class: "special", rotation_policy: "runbook_only", storage: "host_env", vault_path: null, vault_key: null, last_rotated_at: ago(900) }),
      entry({ platform_secret_id: "prod.oauth-a", rotation_policy: "provider_specific", last_rotated_at: ago(900) })
    ], NOW);
    expect(states.find((s) => s.ref === "prod.root-a")).toMatchObject({ kind: "root", expires_at: null });
    for (const s of states) expect(assessCredential(s as CredentialState, NOW).health, s.ref).toBe("ok");
  });

  it("ikke levende (not_migrated, retired) er IKKE med: EV-17 skal ikke se noe som ikke er i bruk", () => {
    const states = toEv17CredentialStates([entry({ platform_secret_id: "prod.a", status: "not_migrated", last_rotated_at: null }), entry({ platform_secret_id: "prod.b", status: "retired", retired_at: ago(1) })], NOW);
    expect(states).toEqual([]);
  });
});

describe("filkontrakten er sanert og versjonert", () => {
  const entries = [entry({ platform_secret_id: "prod.a", legacy_ref: "JARVIS_X_TOKEN", last_rotated_at: ago(100) }), entry({ platform_secret_id: "prod.b", status: "not_migrated", last_rotated_at: null })];

  it("platform-ev17-states/v1: kun referanse og utløp; ingen pekere, navn, formål, tjenester eller legacy-navn", () => {
    const out = buildEv17Export(entries, NOW);
    expect(out.schema).toBe("platform-ev17-states/v1");
    expect(out.generated_at).toBe(NOW.toISOString());
    const text = JSON.stringify(out);
    for (const forbidden of ["vault_path", "vault_key", "legacy_ref", "JARVIS_X_TOKEN", "/dns", "X_TOKEN", "display_name", "purpose", "allowed_services", "platform-plane"]) expect(text, forbidden).not.toContain(forbidden);
  });

  it("platform-stale-report/v1: kun id/klasse/kategori/miljø/funntype/alvor/dager og tellinger", () => {
    const report = buildStaleReport(entries, NOW);
    expect(report.schema).toBe("platform-stale-report/v1");
    for (const f of report.findings) expect(Object.keys(f).sort()).toEqual(["category", "days", "environment", "kind", "platform_secret_id", "risk_class", "severity"]);
    const text = JSON.stringify(report);
    for (const forbidden of ["vault_path", "legacy_ref", "JARVIS_X_TOKEN", "display_name", "purpose", "allowed_services"]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("koblingen er DEFERRED (ikke halvveis): evolution-source.ts kjenner ikke plattformregisteret", () => {
  it("evolution-source.ts importerer ikke noe fra platform-secrets og leser ingen plattformfil/tabell; ingen api-fil utenom CLI/wiring/runtime refererer plattformtabellene", () => {
    const source = readFileSync(join(ROOT, "apps/api/src/evolution-source.ts"), "utf8");
    expect(source).not.toMatch(/platform[-_]secret|platform-ev17|platform-stale|PlatformSecret|toEv17CredentialStates/);
    for (const file of ["main.ts", "worker-main.ts", "server.ts"]) {
      expect(readFileSync(join(ROOT, `apps/api/src/${file}`), "utf8"), file).not.toMatch(/platform_secret_registry|platform_secret_audit|platform_rotation_policy|PlatformSecretRegistry|PlatformVault\b/);
    }
  });
});

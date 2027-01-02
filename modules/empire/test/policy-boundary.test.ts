import { IdentityContextSchema, type IdentityContext, type JsonValue } from "@jarvis/contracts";
import {
  InMemoryDeviceRegistry,
  InMemoryNonceStore,
  KillSwitch,
  PolicyGateway,
  type AuthorityConfig,
  type AuthorizationRequest,
  type PolicyAuditEvent
} from "@jarvis/policy";
import type { ToolExecuteRequest } from "@jarvis/tool-gateway";
import { describe, expect, it } from "vitest";
import type { EmpireGrant, NavigationProof } from "../src/index.ts";
import { Rng } from "./support/prng.ts";
import { issueGrant, makeWorld, verifyWith } from "./support/grant-fixtures.ts";
import { ROOT, readRepoFiles } from "./support/repo-scan.ts";

/**
 * K7(b) (E18, §24): en NAVIGASJONSGRANT blir aldri et rot-/selskapsverktøytoken. Negativ test mot Policy Gateway-grensen: en forespørsel som BARE bærer et EmpireGrant (eller et
 * verifisert navigasjonsbevis) nektes av den ekte `PolicyGateway` i `modules/policy` (som ikke endres), og et grant lagt ved som «godkjenning» eller blandet inn i en identitet endrer
 * aldri en avgjørelse til tillatelse. Tool Gateway tar kun `IdentityContext` (typesjekket her); begge portvokterne kjenner ikke pakken.
 */

async function grantAndProof(): Promise<{ grant: EmpireGrant; proof: NavigationProof }> {
  const world = makeWorld();
  const grant = issueGrant(world);
  const result = await verifyWith(world, grant);
  if (!result.ok) throw new Error(`forventet ok, fikk ${result.reason}`);
  return { grant, proof: result.proof };
}

const IDENTITY: IdentityContext = {
  person_id: "person-1",
  tenant_id: "tenant-1",
  memory_space_id: "home",
  session_id: "sess-1",
  device_id: "dev-1",
  channel: "web",
  auth_strength: "active"
};

function tool(capability_class: "A" | "B" | "C" | "D"): AuthorizationRequest["toolCall"] {
  return { tool_id: "files", action: "do_something", capability_class, parameters: { path: "x" } as Record<string, JsonValue> };
}

function makeGateway(): { gateway: PolicyGateway; audit: PolicyAuditEvent[] } {
  const audit: PolicyAuditEvent[] = [];
  const gateway = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(),
    nonces: new InMemoryNonceStore(),
    killSwitch: new KillSwitch(),
    auditSink: (event) => {
      audit.push(event);
    }
  });
  return { gateway, audit };
}

const CLASSES = ["A", "B", "C", "D"] as const;

describe("K7(b): en forespørsel som BARE bærer et EmpireGrant eller navigasjonsbevis nektes av Policy Gateway", () => {
  it.each(CLASSES.map((c) => [c] as const))("klasse %s: grantet som identitet gir DENY invalid_identity_context", async (capabilityClass) => {
    const { gateway, audit } = makeGateway();
    const { grant } = await grantAndProof();
    const result = await gateway.authorize({ identity: grant as never, toolCall: tool(capabilityClass) });
    expect(result.decision).toBe("DENY");
    expect(result.reason).toBe("invalid_identity_context");
    expect(audit.at(-1)).toMatchObject({ decision: "DENY", reason: "invalid_identity_context", tenant_id: "unknown", person_id: "unknown" });
  });

  it.each(CLASSES.map((c) => [c] as const))("klasse %s: det verifiserte navigasjonsbeviset som identitet gir DENY invalid_identity_context", async (capabilityClass) => {
    const { gateway } = makeGateway();
    const { proof } = await grantAndProof();
    const result = await gateway.authorize({ identity: proof as never, toolCall: tool(capabilityClass) });
    expect(result).toMatchObject({ decision: "DENY", reason: "invalid_identity_context" });
  });

  it("verken grantet eller beviset (eller noe som ligner) er en IdentityContext, og ingen av dem har feltene Policy Gateway leser", async () => {
    const { grant, proof } = await grantAndProof();
    expect(IdentityContextSchema.safeParse(grant).success).toBe(false);
    expect(IdentityContextSchema.safeParse(proof).success).toBe(false);
    for (const value of [grant, proof] as ReadonlyArray<object>) {
      for (const field of ["tenant_id", "person_id", "memory_space_id", "device_id", "channel", "approval", "parameters", "identity"]) {
        expect(field in value, field).toBe(false);
      }
    }
  });

  it("blandet inn i en ellers gyldig identitet avvises det (identiteten er .strict()): ingen ekstra bærer av autoritet", async () => {
    const { gateway } = makeGateway();
    const { grant, proof } = await grantAndProof();
    for (const carrier of [{ ...IDENTITY, ...grant }, { ...IDENTITY, ...proof }, { ...IDENTITY, empire_grant: grant }, { ...IDENTITY, navigation_proof: proof }, { ...IDENTITY, jti: grant.jti }]) {
      for (const capabilityClass of CLASSES) {
        const result = await gateway.authorize({ identity: carrier as never, toolCall: tool(capabilityClass) });
        expect(result, capabilityClass).toMatchObject({ decision: "DENY", reason: "invalid_identity_context" });
      }
    }
  });

  it("grantet lagt ved som godkjenning (approval) er ikke en signert godkjenning: klasse D nektes, også for en gyldig identitet", async () => {
    const { gateway } = makeGateway();
    const { grant, proof } = await grantAndProof();
    for (const approval of [grant, proof, { ...grant, signature: "x" }]) {
      const result = await gateway.authorize({ identity: IDENTITY, toolCall: tool("D"), approval });
      expect(result.decision).toBe("DENY");
      expect(result.reason).toMatch(/^class_d_/);
      expect(result.reason).not.toMatch(/^class_d_valid/);
    }
  });

  it("selv for en suveren eier (kontroll: uten approval er klasse D tillatt) gjør et medsendt grant at kallet MÅ verifisere som godkjenning og dermed nektes - et grant kan aldri gjøre noe lettere", async () => {
    const { grant, proof } = await grantAndProof();
    const authority: AuthorityConfig = { owner_person_id: IDENTITY.person_id, owner_tenants: [IDENTITY.tenant_id] };
    const sovereign = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority });
    const control = await sovereign.authorize({ identity: IDENTITY, toolCall: tool("D") });
    expect(control).toMatchObject({ decision: "ALLOW", reason: "class_d_sovereign_authority" });
    for (const approval of [grant, proof]) {
      const result = await sovereign.authorize({ identity: IDENTITY, toolCall: tool("D"), approval });
      expect(result.decision).toBe("DENY");
      expect(result.reason).toMatch(/^class_d_/);
    }
  });

  it("utsatt forbruk av nonce: et grant som approval gir verken ALLOW eller en commit-funksjon", async () => {
    const { grant } = await grantAndProof();
    const deferred = await makeGateway().gateway.authorize({ identity: IDENTITY, toolCall: tool("D"), approval: grant, deferNonceConsumption: true });
    expect(deferred.decision).toBe("DENY");
    expect(deferred.commit).toBeUndefined();
  });

  it("differensial: et grant som approval/ekstra felt endrer aldri en avgjørelse til tillatelse (klasse A-C er uendret, D er fortsatt DENY)", async () => {
    const { grant, proof } = await grantAndProof();
    for (const capabilityClass of CLASSES) {
      const without = await makeGateway().gateway.authorize({ identity: IDENTITY, toolCall: tool(capabilityClass) });
      for (const approval of [grant, proof]) {
        const withGrant = await makeGateway().gateway.authorize({ identity: IDENTITY, toolCall: tool(capabilityClass), approval });
        if (capabilityClass === "D") {
          expect(without.decision).toBe("DENY");
          expect(withGrant.decision).toBe("DENY");
        } else {
          expect(withGrant.decision).toBe(without.decision);
          expect(withGrant.reason).toBe(without.reason);
        }
      }
    }
  });

  it("egenskap (fast seed): ingen kombinasjon av grant-/bevisfelt som identitetsfelt gir ALLOW for klasse B-D (kun klasse A, som er ren lesing uten identitetskrav utover gyldig form)", async () => {
    const rng = new Rng(18);
    const { grant, proof } = await grantAndProof();
    const donors: Array<Record<string, unknown>> = [{ ...grant }, { ...proof }];
    const identityKeys = Object.keys(IDENTITY);
    const { gateway } = makeGateway();
    for (let i = 0; i < 300; i += 1) {
      const mutated: Record<string, unknown> = { ...IDENTITY };
      for (const key of identityKeys) {
        if (rng.float() < 0.35) {
          const donor = rng.pick(donors);
          const donorKeys = Object.keys(donor);
          mutated[key] = donor[rng.pick(donorKeys)];
        }
      }
      if (rng.float() < 0.4) mutated["jti"] = grant.jti;
      const capabilityClass = rng.pick(["B", "C", "D"] as const);
      const result = await gateway.authorize({ identity: mutated as never, toolCall: tool(capabilityClass) });
      const valid = IdentityContextSchema.safeParse(mutated).success;
      if (!valid) expect(result.reason).toBe("invalid_identity_context");
      // Selv en tilfeldig gyldig identitet gir ikke klasse C/D uten mandat/godkjenning: grantet bærer ingen slik autoritet.
      if (capabilityClass === "C") expect(result.decision).toBe("DENY");
      if (capabilityClass === "D") expect(result.decision).toBe("DENY");
    }
  });
});

/** Tokens som policy, gateway og kjernen aldri skal kjenne: grantet, navigasjonsbeviset og empire-/tier-epokene (uendret fra MCE0). */
const EMPIRE_ONLY_TOKENS = /(EmpireGrant|NavigationProof|empire_navigation_proof|@jarvis\/empire|entity_set_hash|empire_epoch)/;
/**
 * WP-MCE1: `tier_epoch` er en kolonne i det lagrede nivåregisteret (migrasjon 191, ORG_OWNED); nøyaktig DEN migrasjonen er unntatt FOR DETTE TOKENET. Ingen policy-, gateway-, identitets- eller annen kjernefil kjenner det,
 * og alle andre tokens er like strenge i migrasjonen som ellers.
 */
const TIER_EPOCH = /tier_epoch/;
const TIER_EPOCH_OWNERS: ReadonlySet<string> = new Set(["modules/core/src/db/migrations/191_entity_security_tiers.sql"]);
/** Eierfiler som ikke lenger finnes eller ikke lenger bærer `tier_epoch`: unntaket skal da fjernes. */
function staleTierEpochOwners(files: ReadonlyArray<{ readonly path: string; readonly text: string }>): string[] {
  const byPath = new Map(files.map((file) => [file.path, file.text] as const));
  return [...TIER_EPOCH_OWNERS].filter((path) => !TIER_EPOCH.test(byPath.get(path) ?? "")).sort();
}
/**
 * `membership_epoch` er en ANNEN sak enn grantet: WP-MC2 (migrasjon 160) eier `person_tenants.membership_epoch` i kjernen (medlemskapets egen, triggereide versjon; Empire-epokeboken SPEILER bare tallet).
 * Mønsteret fra MCE0 ble skrevet før kolonnen fantes og forbød tokenet overalt. Nøyaktig de to MC-2-eierfilene er nå unntatt FOR DETTE TOKENET; i alle andre filer (policy, tool-gateway, minne, kunnskap,
 * kontekst og resten av kjernen) er det like forbudt som før, og alle andre tokens er like strenge som før.
 */
const MEMBERSHIP_EPOCH = /membership_epoch/;
/**
 * WP-MC3 (HF3 MC-3, K2): `session_grants.membership_epoch` (migrasjon 162) er org-sesjonens binding til MC-2s epoke (`SessionGrantService` lagrer og sammenligner den; ingen ny teller). Nøyaktig to eierfiler til er derfor unntatt FOR DETTE TOKENET:
 * migrasjonen og `session-grant-service.ts` (den eneste kjernefilen som leser epoken for grants). Org-switch (`org-session-service.ts`), `identity-service.ts`, policy, tool-gateway, minne, kunnskap og kontekst er like strenge som før.
 */
/**
 * WP-MC7 (HF3 MC-7): godkjenning v2 binder godkjennerens medlemskapsepoke til engangsforbruket (`approver_epoch_changed`): `authority-v2-store.ts` er den ENESTE kjernefilen som leser og sammenligner `person_tenants.membership_epoch` for en godkjenning (ÉN setning mot
 * øyeblikksbildet; ingen ny teller). Den er derfor unntatt FOR DETTE TOKENET (og kun det); migrasjon 166 og policy-modulen (`modules/policy/src/authority-v2`) nevner det ikke og er like strenge som før.
 */
const MEMBERSHIP_EPOCH_OWNERS: ReadonlySet<string> = new Set([
  "modules/core/src/db/migrations/160_org_profile_membership_v2.sql",
  "modules/core/src/services/membership-service.ts",
  "modules/core/src/db/migrations/162_session_grant_org_binding.sql",
  "modules/core/src/services/session-grant-service.ts",
  "modules/core/src/services/authority-v2-store.ts"
]);
/** Eierfiler som ikke lenger finnes eller ikke lenger bærer `membership_epoch`: unntaket skal da fjernes. */
function staleMembershipEpochOwners(files: ReadonlyArray<{ readonly path: string; readonly text: string }>): string[] {
  const byPath = new Map(files.map((file) => [file.path, file.text] as const));
  return [...MEMBERSHIP_EPOCH_OWNERS].filter((path) => !MEMBERSHIP_EPOCH.test(byPath.get(path) ?? "")).sort();
}
/**
 * WP-MCE2: migrasjon 192 lagrer grantets engangspost, så kolonnene bærer settets hash og de fire epokene. NØYAKTIG den filen er unntatt for disse kolonnenavnene; kodetokens (kontrakt, bevis, pakkenavn) er like forbudt
 * der som ellers, og ingen policy-, gateway-, identitets- eller annen kjernefil kjenner kolonnenavnene.
 */
const GRANT_STORAGE_MIGRATION = "modules/core/src/db/migrations/192_empire_sessions.sql";
const GRANT_STORAGE_COLUMNS = ["entity_set_hash", "empire_epoch", "tier_epoch", "membership_epoch"] as const;
const GRANT_STORAGE_COLUMN_PATTERN = new RegExp(`\\b(${GRANT_STORAGE_COLUMNS.join("|")})\\b`, "g");
/** Kolonnenavn unntaket gir rom for men filen ikke lenger bærer: unntaket skal da snevres inn. */
function staleGrantStorageColumns(files: ReadonlyArray<{ readonly path: string; readonly text: string }>): string[] {
  const text = files.find((file) => file.path === GRANT_STORAGE_MIGRATION)?.text ?? "";
  return GRANT_STORAGE_COLUMNS.filter((column) => !new RegExp(`\\b${column}\\b`).test(text));
}
function boundaryViolations(files: ReadonlyArray<{ readonly path: string; readonly text: string }>): string[] {
  return files
    .filter((file) => {
      const text = file.path === GRANT_STORAGE_MIGRATION ? file.text.replace(GRANT_STORAGE_COLUMN_PATTERN, "") : file.text;
      return EMPIRE_ONLY_TOKENS.test(text) || (MEMBERSHIP_EPOCH.test(text) && !MEMBERSHIP_EPOCH_OWNERS.has(file.path)) || (TIER_EPOCH.test(text) && !TIER_EPOCH_OWNERS.has(file.path));
    })
    .map((file) => file.path);
}

describe("K7(b): Tool Gateway tar kun IdentityContext, og portvokterne kjenner ikke pakken", () => {
  it("typesjekk: verken EmpireGrant eller NavigationProof kan brukes som IdentityContext eller som identitet i en verktøyforespørsel", () => {
    // Disse linjene kompilerer BARE hvis typene er uforenlige: `@ts-expect-error` feiler typesjekken (`pnpm typecheck`) hvis noen gjør grantet/beviset tilordnelig.
    const asIdentity = (grant: EmpireGrant, proof: NavigationProof): void => {
      // @ts-expect-error et grant er ikke en IdentityContext
      const fromGrant: IdentityContext = grant;
      // @ts-expect-error et navigasjonsbevis er ikke en IdentityContext
      const fromProof: IdentityContext = proof;
      // @ts-expect-error et grant kan ikke være identiteten i en verktøyforespørsel
      const requestGrant: ToolExecuteRequest = { identity: grant, tool_id: "files", action: "do_something", parameters: {} };
      // @ts-expect-error et navigasjonsbevis kan ikke være identiteten i en verktøyforespørsel
      const requestProof: ToolExecuteRequest = { identity: proof, tool_id: "files", action: "do_something", parameters: {} };
      // @ts-expect-error et navigasjonsbevis kan ikke leveres som godkjenning av typen policy forventer (AuthorizationRequest.identity)
      const policyRequest: AuthorizationRequest = { identity: proof, toolCall: tool("A") };
      void [fromGrant, fromProof, requestGrant, requestProof, policyRequest];
    };
    expect(typeof asIdentity).toBe("function");
  });

  it("modules/policy og modules/tool-gateway (og core, minne, kunnskap) kjenner hverken EmpireGrant, navigasjonsbevis eller @jarvis/empire", () => {
    const files = readRepoFiles(["modules/policy/src", "modules/tool-gateway/src", "modules/core/src", "modules/memory/src", "modules/knowledge/src", "modules/context/src"]);
    expect(files.length).toBeGreaterThan(150);
    expect(boundaryViolations(files)).toEqual([]);
    // Unntaket er ikke utdatert: begge MC-2-eierfilene finnes fortsatt og bærer tokenet (ellers skal unntaket fjernes).
    expect(staleMembershipEpochOwners(files)).toEqual([]);
    expect(staleTierEpochOwners(files)).toEqual([]);
    expect(staleGrantStorageColumns(files)).toEqual([]);
    expect(ROOT.length).toBeGreaterThan(1);
  });

  it("negativ kontroll WP-MCE2: unntaket for migrasjon 192 gjelder kun de fire kolonnenavnene i den filen", () => {
    expect(boundaryViolations([{ path: GRANT_STORAGE_MIGRATION, text: "entity_set_hash text, membership_epoch bigint, tier_epoch bigint, empire_epoch bigint" }])).toEqual([]);
    expect(boundaryViolations([{ path: GRANT_STORAGE_MIGRATION, text: "-- et EmpireGrant" }])).toEqual([GRANT_STORAGE_MIGRATION]);
    const elsewhere = [
      { path: "modules/core/src/db/migrations/193_other.sql", text: "entity_set_hash text" },
      { path: "modules/core/src/services/other.ts", text: "const epoch = row.empire_epoch;" },
      { path: "modules/policy/src/x.ts", text: "const hash = row.entity_set_hash;" }
    ];
    expect(boundaryViolations(elsewhere)).toEqual(elsewhere.map((file) => file.path));
    expect(staleGrantStorageColumns([{ path: GRANT_STORAGE_MIGRATION, text: "entity_set_hash tier_epoch membership_epoch" }])).toEqual(["empire_epoch"]);
    expect(staleGrantStorageColumns([])).toEqual([...GRANT_STORAGE_COLUMNS]);
  });

  it("negativ kontroll: et empire-token eller membership_epoch i en tredje fil felles, og eierfilene er kun unntatt for membership_epoch", () => {
    const sample = [
      { path: "modules/policy/src/x.ts", text: "const epoch = row.membership_epoch;" },
      { path: "modules/core/src/services/other.ts", text: "membership_epoch" },
      { path: "modules/core/src/services/membership-service.ts", text: "membership_epoch" },
      { path: "modules/core/src/db/migrations/160_org_profile_membership_v2.sql", text: "ALTER TABLE person_tenants ADD COLUMN membership_epoch bigint" },
      { path: "modules/core/src/services/membership-service.ts", text: "EmpireGrant" },
      { path: "modules/tool-gateway/src/y.ts", text: "import { x } from \"@jarvis/empire\";" },
      { path: "modules/memory/src/z.ts", text: "const h = entity_set_hash; const t = tier_epoch; const e = empire_epoch;" },
      { path: "modules/core/src/services/clean.ts", text: "const membership = 1; // medlemskap" }
    ];
    expect(boundaryViolations(sample)).toEqual([
      "modules/policy/src/x.ts",
      "modules/core/src/services/other.ts",
      "modules/core/src/services/membership-service.ts",
      "modules/tool-gateway/src/y.ts",
      "modules/memory/src/z.ts"
    ]);
    // WP-MCE1: `tier_epoch` er unntatt KUN for migrasjon 191; alle andre tokens i den er fortsatt forbudt, og token i en annen fil felles.
    const tierOwner = "modules/core/src/db/migrations/191_entity_security_tiers.sql";
    expect(boundaryViolations([
      { path: tierOwner, text: "tier_epoch bigint NOT NULL" },
      { path: "modules/core/src/db/migrations/192_other.sql", text: "tier_epoch bigint" },
      { path: "modules/policy/src/policy-gateway.ts", text: "const e = grant.tier_epoch;" }
    ])).toEqual(["modules/core/src/db/migrations/192_other.sql", "modules/policy/src/policy-gateway.ts"]);
    expect(boundaryViolations([{ path: tierOwner, text: "tier_epoch bigint, empire_epoch bigint" }])).toEqual([tierOwner]);
    expect(staleTierEpochOwners([{ path: tierOwner, text: "tier_epoch" }])).toEqual([]);
    expect(staleTierEpochOwners([{ path: tierOwner, text: "ingenting her" }])).toEqual([tierOwner]);
    expect(staleTierEpochOwners([])).toEqual([tierOwner]);
    // Et utdatert unntak (eierfilen mangler eller bærer ikke lenger tokenet) meldes.
    const ownerA = "modules/core/src/db/migrations/160_org_profile_membership_v2.sql";
    const ownerB = "modules/core/src/services/membership-service.ts";
    const ownerC = "modules/core/src/db/migrations/162_session_grant_org_binding.sql";
    const ownerD = "modules/core/src/services/session-grant-service.ts";
    // WP-MC7: den femte eierfilen (godkjenning v2 binder godkjennerens medlemskapsepoke til engangsforbruket).
    const ownerE = "modules/core/src/services/authority-v2-store.ts";
    const all = [ownerA, ownerB, ownerC, ownerD, ownerE];
    const bearing = (paths: readonly string[]) => paths.map((path) => ({ path, text: "membership_epoch" }));
    expect(staleMembershipEpochOwners([{ path: ownerA, text: "membership_epoch" }, { path: ownerB, text: "ingenting her" }, ...bearing([ownerC, ownerD, ownerE])])).toEqual([ownerB]);
    expect(staleMembershipEpochOwners(bearing([ownerB, ownerC, ownerD, ownerE]))).toEqual([ownerA]);
    expect(staleMembershipEpochOwners(bearing([ownerA, ownerB, ownerD, ownerE]))).toEqual([ownerC]);
    expect(staleMembershipEpochOwners(bearing([ownerA, ownerB, ownerC, ownerE]))).toEqual([ownerD]);
    expect(staleMembershipEpochOwners(bearing([ownerA, ownerB, ownerC, ownerD]))).toEqual([ownerE]);
    expect(staleMembershipEpochOwners(bearing(all))).toEqual([]);
    // WP-MC3/WP-MC7: unntaket gjelder KUN de fem eierfilene; org-switch-tjenesten og identitetstjenesten (som også ligger i kjernen) er fortsatt forbudt for tokenet, og så er migrasjon 166 og policy-modulen.
    expect(boundaryViolations([
      { path: "modules/core/src/services/org-session-service.ts", text: "membership_epoch" },
      { path: "modules/core/src/services/identity-service.ts", text: "membership_epoch" },
      { path: "modules/core/src/db/migrations/166_approvals_v2.sql", text: "godkjennerens membership_epoch" },
      { path: "modules/policy/src/authority-v2/ports.ts", text: "readonly membership_epoch: number" },
      { path: ownerC, text: "ADD COLUMN membership_epoch bigint" },
      { path: ownerD, text: "SELECT pt.membership_epoch" },
      { path: ownerE, text: "AND pt.membership_epoch = $16::bigint" }
    ])).toEqual([
      "modules/core/src/services/org-session-service.ts",
      "modules/core/src/services/identity-service.ts",
      "modules/core/src/db/migrations/166_approvals_v2.sql",
      "modules/policy/src/authority-v2/ports.ts"
    ]);
    // ... og en empire-token felles også i eierfilene.
    expect(boundaryViolations([{ path: ownerD, text: "EmpireGrant" }])).toEqual([ownerD]);
    expect(boundaryViolations([{ path: ownerE, text: "EmpireGrant" }])).toEqual([ownerE]);
  });
});

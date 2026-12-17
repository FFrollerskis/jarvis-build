import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMS_PEPPER_REF, PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS, WEBHOOK_SECRET_REFS } from "@jarvis/comms";
import { clipRedacted, scanForSecrets } from "@jarvis/core";
import { OwnerControlsService } from "@jarvis/owner-controls";
import { CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, PERSONAL_SECRET_REFS } from "@jarvis/tool-gateway";
import { createFreezeTargetResolver, createRevokeTargetResolver, directReaderRefs, ownerControlTargetResolvers } from "../src/owner-control-targets.ts";
import { createOwnerControlsService, providerCredentialRefs } from "../src/provider-pause.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";

/**
 * WP-SECFIX3 (L1 c / L2): «utført» skal aldri bety at ingenting ble stanset.
 *  1. frys: en connector-REGISTER-id oversettes til verktøyene som håndhever den, et kjent alias (`git`) og begge Home Assistant-formene fryses, alt annet avvises med en kode som navngir gyldige mål;
 *  2. tilbakekall: en ref ingen kodevei leser avvises, en kjent ref svarer med hva som håndhever den;
 *  3. tjenesten skriver KUN etter vurderingen, og opphevelse er alltid tillatt;
 *  4. drift-vakter: hver bokstavelige hemmelighetslesing i kildekoden står i katalogen, og komposisjonsrøttene kobler både den revokasjonsbevisste leseren og målvurderingene.
 * Resolverne leser det ENE, delte verktøyregisteret (`productionClassCUniverse()` = alle flaggstyrte sett PÅ), samme kilde som drift-testen for runbookene.
 */
const SRC = resolve(import.meta.dirname, "../src");
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const universe = productionClassCUniverse();
const catalog = { tools: () => universe, env: {} as NodeJS.ProcessEnv };
const freeze = createFreezeTargetResolver(catalog);
const revoke = createRevokeTargetResolver(catalog);

const targetsOf = (id: string): string[] => {
  const r = freeze(id);
  if (!r.ok) throw new Error(`forventet gyldig frys-mål for ${id}, fikk ${r.code}`);
  return [...r.targets].sort();
};
const freezeCode = (id: string): string => {
  const r = freeze(id);
  if (r.ok) throw new Error(`forventet avslag for ${id}, fikk ${r.targets.join(",")}`);
  return r.code;
};
const revokeOk = (ref: string): string[] => {
  const r = revoke(ref);
  if (!r.ok) throw new Error(`forventet gyldig tilbakekall for ${ref}, fikk ${r.code}`);
  return [...r.enforced_by];
};
const revokeCode = (ref: string): string => {
  const r = revoke(ref);
  if (r.ok) throw new Error(`forventet avslag for ${ref}, fikk ${r.enforced_by.join(",")}`);
  return r.code;
};

describe("L2: frys-mål oversettes til det som håndheves, eller avvises", () => {
  it("connector-REGISTER-id-er oversettes til verktøyene de eier (samme oversettelse som kontrollsenteret bruker)", () => {
    expect(targetsOf("gmail")).toEqual(["email"]);
    expect(targetsOf("google_calendar")).toEqual(["calendar"]);
    expect(targetsOf("google_drive")).toEqual(["drive"]);
    expect(targetsOf("playwright")).toEqual(["browser"]);
    expect(targetsOf("zapier")).toEqual(["mcp_zapier"]);
    expect(targetsOf("wallester")).toEqual(["finance_wallester"]);
  });

  it("registrerte tool_id-er og connector-id-er håndhevelsen kan utlede (finance) godtas som de er", () => {
    for (const id of ["email", "calendar", "drive", "github", "dropbox", "browser", "telegram", "finance_wallester"]) expect(targetsOf(id), id).toEqual([id]);
    for (const id of ["fiken", "stripe", "vipps", "neonomics"]) expect(targetsOf(id), id).toEqual([id]);
  });

  it("home_assistant og home-assistant fryser BEGGE formene (verktøyet og connector-id-en)", () => {
    expect(targetsOf("home_assistant")).toEqual(["home-assistant", "home_assistant"]);
    expect(targetsOf("home-assistant")).toEqual(["home-assistant", "home_assistant"]);
  });

  it("git er et kjent alias for github (kodejobben spør policy med tool_id git)", () => {
    expect(targetsOf("git")).toEqual(["github"]);
    expect(targetsOf("github")).toEqual(["github"]);
  });

  it("eierverktøyet kan aldri fryses ut av sin egen frys", () => {
    expect(freezeCode("owner_controls")).toBe("freeze_target_not_stoppable:owner_controls");
  });

  it("ukjente mål avvises med en kode som navngir gyldige mål (ingenting skrives)", () => {
    expect(freezeCode("finnes_ikke")).toBe("unknown_freeze_target:finnes_ikke;valid=tool|connector|model:<p>");
    expect(freezeCode("")).toContain("unknown_freeze_target:");
  });

  it("en modellleverandør uten model:-prefiks gir hint om riktig mål; en ikke-bygd connector sier det", () => {
    expect(freezeCode("anthropic")).toBe("unknown_freeze_target:anthropic;use=model:anthropic");
    expect(freezeCode("openai")).toBe("unknown_freeze_target:openai;use=model:openai");
    expect(freezeCode("apple_music")).toBe("unknown_freeze_target:apple_music;connector_not_built");
  });

  it("model:-mål følger modellregisteret (uendret), og store bokstaver/ukjente navn avvises", () => {
    expect(targetsOf("model:anthropic")).toEqual(["model:anthropic"]);
    expect(freezeCode("model:Anthropic")).toBe("invalid_model_freeze_target:Anthropic");
    expect(freezeCode("model:finnes_ikke")).toBe("unknown_model_provider:finnes_ikke");
  });

  it("prototype-navn og spesialtegn gir avslag (aldri unntak), og feilkoden viser navnet avkortet og uten spesialtegn", () => {
    for (const bad of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) expect(freezeCode(bad), bad).toContain("unknown_freeze_target:");
    const long = freezeCode(`gmail ${"x".repeat(200)}<script>`);
    const shownId = long.slice("unknown_freeze_target:".length, long.indexOf(";"));
    expect(shownId.length).toBeLessThanOrEqual(14);
    expect(shownId).toMatch(/^[A-Za-z0-9_.:?-]+$/);
  });

  it("hvert bygde, fryseklart connector i registeret oversettes til minst ett registrert verktøy-mål (ingen godtatt no-op)", () => {
    const toolIds = new Set(universe.map((d) => d.tool_id));
    for (const def of CONNECTOR_REGISTRY) {
      if (def.category === "backlog" || def.category === "backlog_d64_gate" || def.category === "model_provider") continue;
      const result = freeze(def.id);
      if (!result.ok) continue; // en bygd connector uten verktøy i dette registeret avvises (testet under)
      expect(result.targets.length, def.id).toBeGreaterThan(0);
      for (const target of result.targets) expect(toolIds.has(target) || ["fiken", "stripe", "vipps", "neonomics", "home_assistant"].includes(target), `${def.id} -> ${target}`).toBe(true);
    }
  });

  it("alle registrerte verktøy (unntatt eierverktøyet) kan fryses, og hver gir seg selv som mål", () => {
    for (const toolId of new Set(universe.map((d) => d.tool_id))) {
      if (toolId === "owner_controls") continue;
      expect(targetsOf(toolId), toolId).toContain(toolId);
    }
  });
});

describe("L1 c: tilbakekall godtas bare for en ref en kodevei leser, og svaret sier hva som håndhever den", () => {
  it("en ref ingen kodevei kjenner avvises med egen kode (ingenting skrives)", () => {
    expect(revokeCode("JARVIS_FINNES_IKKE_TEST")).toBe("unknown_revoke_ref:JARVIS_FINNES_IKKE_TEST");
    expect(revokeCode("")).toContain("unknown_revoke_ref:");
    expect(revokeCode("__proto__")).toContain("unknown_revoke_ref:");
  });

  it("nøklene stemmegatewayen leser selv fra miljøet avvises ærlig (ikke meldt som utført)", () => {
    expect(revokeCode("JARVIS_DEEPGRAM_API_KEY")).toBe("revoke_ref_not_enforced:JARVIS_DEEPGRAM_API_KEY;voice_reads_env");
    expect(revokeCode("JARVIS_ELEVENLABS_API_KEY")).toBe("revoke_ref_not_enforced:JARVIS_ELEVENLABS_API_KEY;voice_reads_env");
  });

  it("feilkodene overlever transporten: høyst 68 tegn (tool_failed: og executive-gjennomslaget kutter ved 80) og uendret av scanForSecrets (aldri «[REDACTED:named_secret]»)", () => {
    const worst = [
      freezeCode("x".repeat(200)), freezeCode("anthropic"), freezeCode("apple_music"), freezeCode("owner_controls"), freezeCode("model:Anthropic"), freezeCode(`model:${"y".repeat(60)}`),
      revokeCode("JARVIS_FINNES_IKKE_TEST".padEnd(120, "X")), revokeCode("JARVIS_DEEPGRAM_API_KEY"), revokeCode("JARVIS_ELEVENLABS_API_KEY"), revokeCode("JARVIS_FINNES_IKKE_TOKEN")
    ];
    for (const code of worst) {
      expect(code.length, code).toBeLessThanOrEqual(68);
      expect(clipRedacted(`tool_failed:tool_failed:${code}`, 80), code).toBe(`tool_failed:tool_failed:${code}`.slice(0, 80));
      expect(scanForSecrets(code).text, code).toBe(code);
    }
  });

  it("en verktøy-ref og en sekundær connector-ref svarer at verktøyportene og leseren håndhever dem", () => {
    expect(revokeOk("JARVIS_DROPBOX_TOKEN")).toEqual(expect.arrayContaining(["tool_gateway", "secret_reader"]));
    expect(revokeOk("JARVIS_DROPBOX_REFRESH_TOKEN")).toEqual(expect.arrayContaining(["tool_gateway", "secret_reader"]));
    expect(revokeOk("JARVIS_MICROSOFT_REFRESH_TOKEN")).toEqual(expect.arrayContaining(["tool_gateway"]));
  });

  it("github-refs håndheves også av kodejobbens git-tilgang; modellnøkkelen av modellgatewayen og kodejobben, og OpenAI-nøkkelen sier at tale IKKE dekkes", () => {
    expect(revokeOk("JARVIS_GITHUB_TOKEN")).toEqual(expect.arrayContaining(["tool_gateway", "coding_job_git"]));
    expect(revokeOk("JARVIS_GITHUB_APP_PRIVATE_KEY")).toEqual(expect.arrayContaining(["coding_job_git"]));
    expect(revokeOk("ANTHROPIC_API_KEY")).toEqual(expect.arrayContaining(["model_gateway", "coding_job_model_key"]));
    expect(revokeOk("OPENAI_API_KEY")).toEqual(expect.arrayContaining(["model_gateway", "IKKE:voice_gateway_stt_tts"]));
  });

  it("direkte lesere (webhook-hemmeligheter, varslingsnøkkel, personlige refs) svarer at den revokasjonsbevisste leseren håndhever dem", () => {
    for (const ref of ["JARVIS_STRIPE_WEBHOOK_SECRET", "JARVIS_VIPPS_WEBHOOK_SECRET", "JARVIS_NEONOMICS_WEBHOOK_API_KEY", "JARVIS_PRODUCT_USAGE_WEBHOOK_SECRET", COMMS_PEPPER_REF, ...Object.values(WEBHOOK_SECRET_REFS), ...Object.values(PERSONAL_SECRET_REFS)]) {
      expect(revokeOk(ref), ref).toContain("secret_reader");
    }
  });

  it("OIDC-hemmeligheten (navnet kommer fra miljøet) godtas når den er konfigurert, og ellers ikke", () => {
    const withOidc = createRevokeTargetResolver({ tools: () => universe, env: { JARVIS_OIDC_CLIENT_SECRET_REF: "JARVIS_OIDC_TEST_CLIENT_REF" } });
    expect(withOidc("JARVIS_OIDC_TEST_CLIENT_REF").ok).toBe(true);
    expect(revokeCode("JARVIS_OIDC_TEST_CLIENT_REF")).toContain("unknown_revoke_ref");
  });

  it("den interne forretnings-tokenen godtas (tilbakekall virker, selvgjenoppretting er unntatt i gatewayen)", () => {
    expect(revokeOk("JARVIS_BUSINESS_INTERNAL_TOKEN")).toContain("tool_gateway");
  });

  it("HVER ref i registeret (bygde connectorer), hvert verktøys credential og finance-/comms-leverandørenes refs godtas med minst én håndhever", () => {
    const refs = new Set<string>();
    for (const def of CONNECTOR_REGISTRY) {
      if (def.category === "backlog" || def.category === "backlog_d64_gate") continue;
      for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) refs.add(ref);
    }
    for (const d of universe) refs.add(d.credential_ref);
    for (const ref of [...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS), ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS)]) refs.add(ref);
    for (const [, modelRefs] of providerCredentialRefs()) for (const ref of modelRefs) refs.add(ref);
    expect(refs.size).toBeGreaterThan(100);
    for (const ref of refs) {
      if (ref === "JARVIS_DEEPGRAM_API_KEY" || ref === "JARVIS_ELEVENLABS_API_KEY") continue; // avvist ærlig (testet over)
      expect(revokeOk(ref).length, ref).toBeGreaterThan(0);
    }
  });
});

describe("tjenesten skriver kun etter vurderingen; opphevelse er alltid tillatt", () => {
  function setup(targets = ownerControlTargetResolvers(catalog)) {
    const writes: string[] = [];
    const ownerControls = {
      freezeConnectorDurable: async (id: string) => { writes.push(`freeze:${id}`); },
      unfreezeConnectorDurable: async (id: string) => { writes.push(`unfreeze:${id}`); },
      revokeCredentialDurable: async (ref: string) => { writes.push(`revoke:${ref}`); },
      restoreCredentialDurable: async (ref: string) => { writes.push(`restore:${ref}`); }
    };
    const service = createOwnerControlsService({} as never, ownerControls as never, undefined, targets);
    return { service, writes };
  }

  it("frys av en register-id skriver de OVERSATTE målene og svarer hva som ble frosset", async () => {
    const { service, writes } = setup();
    expect(await service.freezeConnector("gmail", "test", "person-owner")).toEqual({ frozen_targets: ["email"] });
    expect(await service.freezeConnector("home_assistant", "test", "person-owner")).toEqual({ frozen_targets: ["home_assistant", "home-assistant"] });
    expect(await service.freezeConnector("git", "test", "person-owner")).toEqual({ frozen_targets: ["github"] });
    expect(writes).toEqual(["freeze:email", "freeze:home_assistant", "freeze:home-assistant", "freeze:github"]);
  });

  it("et avvist frys-mål kaster koden og skriver ingenting", async () => {
    const { service, writes } = setup();
    await expect(service.freezeConnector("anthropic", "test", "person-owner")).rejects.toThrow("unknown_freeze_target:anthropic;use=model:anthropic");
    await expect(service.freezeConnector("owner_controls", "test", "person-owner")).rejects.toThrow("freeze_target_not_stoppable:owner_controls");
    await expect(service.freezeConnector("finnes_ikke", "test", "person-owner")).rejects.toThrow("unknown_freeze_target:finnes_ikke");
    expect(writes).toEqual([]);
  });

  it("opphevelse fjerner både den rå id-en (en gammel rad uten virkning) og de oversatte målene", async () => {
    const { service, writes } = setup();
    expect(await service.unfreezeConnector("gmail", "person-owner")).toEqual({ unfrozen_targets: ["gmail", "email"] });
    expect(await service.unfreezeConnector("finnes_ikke", "person-owner")).toEqual({ unfrozen_targets: ["finnes_ikke"] });
    expect(writes).toEqual(["unfreeze:gmail", "unfreeze:email", "unfreeze:finnes_ikke"]);
  });

  it("tilbakekall av en kjent ref svarer enforced_by; en ukjent ref kaster og skriver ingenting", async () => {
    const { service, writes } = setup();
    expect((await service.revokeCredential("JARVIS_DROPBOX_REFRESH_TOKEN", "test", "person-owner")).enforced_by).toEqual(expect.arrayContaining(["tool_gateway"]));
    await expect(service.revokeCredential("JARVIS_FINNES_IKKE_TEST", "test", "person-owner")).rejects.toThrow("unknown_revoke_ref:JARVIS_FINNES_IKKE_TEST");
    await expect(service.revokeCredential("JARVIS_DEEPGRAM_API_KEY", "test", "person-owner")).rejects.toThrow("voice_reads_env");
    expect(writes).toEqual(["revoke:JARVIS_DROPBOX_REFRESH_TOKEN"]);
  });

  it("gjenoppretting (restore_credential) valideres aldri: en gammel ref kan alltid ryddes bort", async () => {
    const { service, writes } = setup();
    await service.restoreCredential("JARVIS_FINNES_IKKE_TEST", "person-owner");
    expect(writes).toEqual(["restore:JARVIS_FINNES_IKKE_TEST"]);
  });

  it("uten målvurderinger (interne bruk som ikke skriver kontroller) er oppførselen som før: validatoren alene, rå skriving", async () => {
    const writes: string[] = [];
    const ownerControls = { freezeConnectorDurable: async (id: string) => { writes.push(`freeze:${id}`); }, revokeCredentialDurable: async (ref: string) => { writes.push(`revoke:${ref}`); } };
    const service = createOwnerControlsService({} as never, ownerControls as never);
    expect(await service.freezeConnector("gmail", "t", "person-owner")).toEqual({ frozen_targets: ["gmail"] });
    await expect(service.freezeConnector("model:Anthropic", "t", "person-owner")).rejects.toThrow("invalid_model_freeze_target");
    expect(await service.revokeCredential("JARVIS_FINNES_IKKE_TEST", "t", "person-owner")).toEqual({ enforced_by: [] });
    expect(writes).toEqual(["freeze:gmail", "revoke:JARVIS_FINNES_IKKE_TEST"]);
  });

  it("en OwnerControlsService lages kun av fabrikken i provider-pause.ts (så målvurderingene aldri kan hoppes over av en ny konstruksjon)", () => {
    const offenders = sources(SRC).filter((f) => /new\s+OwnerControlsService\s*\(/.test(readFileSync(f, "utf8"))).map((f) => f.replace(SRC, "src"));
    expect(offenders).toEqual(["src/provider-pause.ts"]);
    expect(OwnerControlsService.name).toBe("OwnerControlsService");
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (["node_modules", "test", "dist"].includes(e.name) ? [] : sources(resolve(dir, e.name))) : e.name.endsWith(".ts") ? [resolve(dir, e.name)] : []));
}

describe("drift-vakt: hver hemmelighetslesing i kildekoden står i katalogen over refer som kan tilbakekalles", () => {
  const productionSources = [...sources(SRC), ...readdirSync(resolve(REPO_ROOT, "modules"), { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => {
    try { return sources(resolve(REPO_ROOT, "modules", e.name, "src")); } catch { return []; }
  })];

  const known = new Set<string>([
    ...CONNECTOR_REGISTRY.flatMap((c) => [...c.credential_refs, ...(c.optional_credential_refs ?? [])]),
    ...universe.map((d) => d.credential_ref),
    ...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS), ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS),
    ...[...providerCredentialRefs().values()].flat(),
    ...directReaderRefs({})
  ]);

  const literalRead = /(?:readSecretProvider|toolSecretProvider|secrets|secretProvider|readSecret|secretReader)\??\.get\(\s*["'`]([A-Z][A-Z0-9_]{4,})["'`]/g;

  it("hver bokstavelig lesing (`<leser>.get(\"REF\")`) er en ref registeret, et verktøy eller listen over direkte lesere kjenner", () => {
    const found = new Map<string, string[]>();
    for (const file of productionSources) for (const m of readFileSync(file, "utf8").matchAll(literalRead)) found.set(m[1] as string, [...(found.get(m[1] as string) ?? []), file.replace(REPO_ROOT, "")]);
    expect(found.size, "regexen må faktisk finne lesinger (ellers er vakten tom)").toBeGreaterThan(40);
    const unknown = [...found].filter(([ref]) => !known.has(ref)).map(([ref, files]) => `${ref} <- ${files.join(", ")}`);
    expect(unknown, "ny hemmelighetslesing utenfor katalogen: legg refen til connector-registeret eller til directReaderRefs i owner-control-targets.ts, ellers kan eieren aldri tilbakekalle den").toEqual([]);
  });

  it("hver lesing via en navngitt konstant bruker en konstant katalogen dekker", () => {
    const constantRead = /(?:readSecretProvider|toolSecretProvider|secrets|secretProvider|readSecret|secretReader|this\.secrets)\??\.get\(\s*([A-Z][A-Z0-9_]+)(?:\.[A-Za-z]+)?\s*[,)]/g;
    const covered = new Set(["COMMS_PEPPER_REF", "GITHUB_APP_PRIVATE_KEY_REF", "WEBHOOK_SECRET_REFS", "PERSONAL_SECRET_REFS", "BUSINESS_INTERNAL_CREDENTIAL_REF"]);
    const found = new Set<string>();
    for (const file of productionSources) for (const m of readFileSync(file, "utf8").matchAll(constantRead)) found.add(m[1] as string);
    expect([...found].filter((c) => !covered.has(c)), "ny konstant-basert hemmelighetslesing: legg refene til directReaderRefs og navngi konstanten her").toEqual([]);
    expect(found.size).toBeGreaterThan(0);
  });

  it("katalogen over direkte lesere inneholder alle kjente webhook-, varslings- og personlige refs", () => {
    const refs = directReaderRefs({});
    for (const ref of [...Object.values(WEBHOOK_SECRET_REFS), COMMS_PEPPER_REF, ...Object.values(PERSONAL_SECRET_REFS), "JARVIS_STRIPE_WEBHOOK_SECRET", "JARVIS_FIKEN_COMPANY_SLUG"]) expect(refs.has(ref), ref).toBe(true);
  });
});

describe("kildevakt: komposisjonsrøttene kobler den revokasjonsbevisste leseren og målvurderingene", () => {
  const main = readFileSync(resolve(SRC, "main.ts"), "utf8");
  const worker = readFileSync(resolve(SRC, "worker-main.ts"), "utf8");
  const exempt = "{ exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] }";

  it("api: ToolGateway og alle direkte lesere bruker den revokasjonsbevisste leseren (selvgjenopprettings-refen unntatt)", () => {
    expect(main).toContain(`const readSecretProvider = revocationAwareSecrets(githubAuth.secretProvider(baseSecretProvider), ownerControls, ${exempt});`);
    expect(main).toMatch(/new ToolGateway\(pool, policy, readSecretProvider, ownerControls,/);
  });

  it("worker: ToolGateway og kodejobbens git-tilgang bruker den revokasjonsbevisste leseren og connector-gruppen; vakthundens varsel har sin egen leser (fix1 F2, se wpsecfix3-watchdog-alert.test.ts)", () => {
    expect(worker).toContain(`const toolSecretProvider = revocationAwareSecrets(githubAuth.secretProvider(baseToolSecretProvider), ownerControls, ${exempt});`);
    expect(worker).toMatch(/new ToolGateway\(pool, policy, toolSecretProvider, ownerControls,/);
    expect(worker).toMatch(/isRevoked: \(ref\) => anyConnectorRefRevoked\(ownerControls, ref\)/);
    expect(worker).toContain("createWatchdogAlertSink({ source: githubAuth.secretProvider(baseToolSecretProvider), controls: ownerControls })");
    expect(worker).not.toContain("new WatchdogEmergencyAlertSink(");
  });

  it("api: eierverktøyet bygges med målvurderingene over det SAMME, lazy verktøyregisteret (ingen kopi som kan drive)", () => {
    expect(main).toContain('import { ownerControlTargetResolvers } from "./owner-control-targets.ts";');
    expect(main).toMatch(/createOwnerControlsService\(killSwitch, ownerControls, \{[\s\S]{0,400}?\}, ownerControlTargetResolvers\(\{ tools: \(\) => toolGateway\.list\(\), env: process\.env \}\)\)/);
  });

  it("verken api eller worker leser hemmeligheter rett fra basisleverandøren utenom innpakningen", () => {
    for (const [name, text] of [["main.ts", main], ["worker-main.ts", worker]] as const) {
      const rawReads = text.match(/\b(baseSecretProvider|baseToolSecretProvider)\.get\(/g) ?? [];
      expect(rawReads, name).toEqual([]);
    }
  });
});

import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMS_PEPPER_REF, PROVIDER_CREDENTIAL_REFS as COMMS_PROVIDER_CREDENTIAL_REFS, WEBHOOK_SECRET_REFS } from "@jarvis/comms";
import { clipRedacted, scanForSecrets } from "@jarvis/core";
import { OwnerControlsService } from "@jarvis/owner-controls";
import { CONNECTOR_REGISTRY, FINANCE_PROVIDER_CREDENTIAL_REFS, PERSONAL_SECRET_REFS } from "@jarvis/tool-gateway";
import { createFreezeTargetResolver, createRevokeTargetResolver, directReaderRefs, ownerControlTargetResolvers } from "../src/owner-control-targets.ts";
import { createOwnerControlsService, echoName, freezeTargetError, providerCredentialRefs } from "../src/provider-pause.ts";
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
    expect(freezeCode("model:Anthropic")).toBe("invalid_model_freeze_target:len=9"); // fix1 F3 (c): en blandet bokstavtype er ikke et navn, så den gjengis som lengde
    expect(freezeCode("model:finnes_ikke")).toBe("unknown_model_provider:finnes_ikke");
  });

  it("prototype-navn og spesialtegn gir avslag (aldri unntak), og feilkoden viser navnet avkortet og aldri med spesialtegn (fix1 F3 c: ikke navn-formede strenger gis som lengde)", () => {
    for (const bad of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) expect(freezeCode(bad), bad).toContain("unknown_freeze_target:");
    const pasted = `gmail ${"x".repeat(200)}<script>`;
    const long = freezeCode(pasted);
    expect(long).toBe(`unknown_freeze_target:len=${pasted.length};valid=tool|connector|model:<p>`);
    const shownId = long.slice("unknown_freeze_target:".length, long.indexOf(";"));
    expect(shownId.length).toBeLessThanOrEqual(14);
    expect(shownId).toMatch(/^[A-Za-z0-9_.:?=-]+$/);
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
      revokeCode("JARVIS_FINNES_IKKE_TEST".padEnd(120, "X")), revokeCode("JARVIS_DEEPGRAM_API_KEY"), revokeCode("JARVIS_ELEVENLABS_API_KEY"), revokeCode("JARVIS_FINNES_IKKE_TOKEN"),
      // fix1 F3: de nye kodene (rå lesing, lengde i stedet for innlimt tekst, lengste navn-formede ref og mål-id)
      revokeCode("JARVIS_WALLESTER_WEBHOOK_BASIC_PASSWORD"), revokeCode("JARVIS_GOOGLE_ADS_DEVELOPER_TOKEN"), revokeCode("A".repeat(64)), revokeCode("J".repeat(200)), freezeCode("a".repeat(64)), freezeCode(`model:${"a".repeat(64)}`)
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

/**
 * fix1 F3 (B L1-L3) og OT12: ærlige svar.
 *  (a) refs som leses rått (miljøet direkte, uten tilbakekallingsvakt) avvises med sann årsak (`read_raw_env`) i stedet for «ingen kodevei leser den»;
 *  (b) en ref som er håndhevet, men også har en lesevei tilbakekallet ikke når, svarer med en `IKKE:`-merking som sier hva som fortsatt virker;
 *  (c) avvisningskodene gjengir kun det som ser ut som et NAVN (store bokstaver for en ref, små for et mål-id), alt annet gis som lengde (`len=<n>`).
 */
const SHAPE_REF = /^[A-Z0-9_.:-]{3,64}$/;
const SHAPE_ID = /^[a-z0-9_.:-]{3,64}$/;
const RAW_ENV_REFS = ["JARVIS_WALLESTER_WEBHOOK_BASIC_USER", "JARVIS_WALLESTER_WEBHOOK_BASIC_PASSWORD", "JARVIS_GOOGLE_ADS_DEVELOPER_TOKEN"] as const;

/** Alle refs eierens tilbakekall kan treffe (bygde connectorer, verktøy, finance/comms, modellnøkler, direkte lesere): kilden til «ingen annen ref har en merking»-kontrollene. */
function acceptedRefs(): string[] {
  const refs = new Set<string>();
  for (const def of CONNECTOR_REGISTRY) {
    if (def.category === "backlog" || def.category === "backlog_d64_gate") continue;
    for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) refs.add(ref);
  }
  for (const d of universe) refs.add(d.credential_ref);
  for (const ref of [...Object.values(FINANCE_PROVIDER_CREDENTIAL_REFS), ...Object.values(COMMS_PROVIDER_CREDENTIAL_REFS)]) refs.add(ref);
  for (const [, modelRefs] of providerCredentialRefs()) for (const ref of modelRefs) refs.add(ref);
  for (const ref of directReaderRefs({})) refs.add(ref);
  return [...refs].filter((ref) => revoke(ref).ok).sort();
}

describe("fix1 F3 (a): refs som leses rått avvises ærlig med årsaken read_raw_env", () => {
  it("hver av dem svarer revoke_ref_not_enforced med årsak read_raw_env (ikke unknown_revoke_ref: refen LESES, den stoppes bare ikke)", () => {
    for (const ref of RAW_ENV_REFS) expect(revokeCode(ref), ref).toBe(`revoke_ref_not_enforced:${ref.slice(0, 28)};read_raw_env`);
  });

  it("koden overlever transporten: høyst 68 tegn og uendret av scanForSecrets", () => {
    for (const ref of RAW_ENV_REFS) {
      const code = revokeCode(ref);
      expect(code.length, code).toBeLessThanOrEqual(68);
      expect(clipRedacted(`tool_failed:${code}`, 80), code).toBe(`tool_failed:${code}`.slice(0, 80));
      expect(scanForSecrets(code).text, code).toBe(code);
    }
  });

  it("ingen annen kodevei eier dem (ingen connector, verktøy eller direkte leser): leser noen dem bak vakten senere, må oppføringen fjernes", () => {
    const owned = new Set<string>([...directReaderRefs({}), ...universe.map((d) => d.credential_ref), ...CONNECTOR_REGISTRY.flatMap((c) => [...c.credential_refs, ...(c.optional_credential_refs ?? [])])]);
    for (const ref of RAW_ENV_REFS) expect(owned.has(ref), `${ref} har fått en leser bak vakten: fjern den fra KNOWN_UNENFORCED`).toBe(false);
  });

  it("tjenesten kaster og skriver ingenting for dem, og gjenoppretting (rydding av en gammel rad) er fortsatt alltid tillatt", async () => {
    const writes: string[] = [];
    const ownerControls = { revokeCredentialDurable: async (ref: string) => { writes.push(`revoke:${ref}`); }, restoreCredentialDurable: async (ref: string) => { writes.push(`restore:${ref}`); } };
    const service = createOwnerControlsService({} as never, ownerControls as never, undefined, ownerControlTargetResolvers(catalog));
    for (const ref of RAW_ENV_REFS) {
      await expect(service.revokeCredential(ref, "test", "person-owner")).rejects.toThrow("read_raw_env");
      await service.restoreCredential(ref, "person-owner");
    }
    expect(writes).toEqual(RAW_ENV_REFS.map((ref) => `restore:${ref}`));
  });
});

describe("fix1 F3 (b): en delvis håndhevet ref sier hva som IKKE stoppes", () => {
  const PARTIAL: Readonly<Record<string, readonly string[]>> = {
    LANGFUSE_SECRET_KEY: ["IKKE:langfuse_trace_sink", "tool_gateway"],
    JARVIS_TELEGRAM_TOKEN: ["IKKE:running_telegram_poller", "secret_reader", "tool_gateway"],
    JARVIS_TELEGRAM_CHAT_ID: ["IKKE:running_telegram_poller", "secret_reader", "tool_gateway"],
    JARVIS_STRIPE_WEBHOOK_SECRET: ["IKKE:worker_webhook_reader", "secret_reader"],
    JARVIS_VIPPS_WEBHOOK_SECRET: ["IKKE:worker_webhook_reader", "secret_reader"],
    JARVIS_NEONOMICS_WEBHOOK_API_KEY: ["IKKE:worker_webhook_reader", "secret_reader"],
    // fix1 F10: OAuth-klientens id og hemmelighet leses av transporten utenom den revokasjonsbevisste leseren (hvelvet først, miljøet som reserve); kun gateway-gruppen stopper dem, så `secret_reader` oppgis ikke
    JARVIS_GOOGLE_CLIENT_ID: ["IKKE:google_oauth_client_reader", "tool_gateway"],
    JARVIS_GOOGLE_CLIENT_SECRET: ["IKKE:google_oauth_client_reader", "tool_gateway"],
    JARVIS_FIKEN_CLIENT_ID: ["IKKE:fiken_oauth_client_reader", "tool_gateway"],
    JARVIS_FIKEN_CLIENT_SECRET: ["IKKE:fiken_oauth_client_reader", "tool_gateway"]
  };

  it("hver av dem godtas, svarer nøyaktig hva som håndhever og hva som IKKE stoppes", () => {
    for (const [ref, expected] of Object.entries(PARTIAL)) expect([...revokeOk(ref)].sort(), ref).toEqual([...expected].sort());
  });

  it("ingen annen ref (blant alle godtatte) har en IKKE:-merking enn de festede (OpenAI-nøkkelen har sin egen, stemmegatewayen)", () => {
    const marked = acceptedRefs().filter((ref) => revokeOk(ref).some((v) => v.startsWith("IKKE:"))).sort();
    expect(marked).toEqual([...Object.keys(PARTIAL), "OPENAI_API_KEY"].sort());
  });

  it("merkingen er ALLTID i tillegg til en ekte håndhever (en delvis ref er aldri svart som uten virkning), og står sist", () => {
    for (const ref of [...Object.keys(PARTIAL), "OPENAI_API_KEY"]) {
      const answer = revokeOk(ref);
      const marks = answer.filter((v) => v.startsWith("IKKE:"));
      expect(marks.length, ref).toBe(1);
      expect(answer.length, ref).toBeGreaterThan(1);
      expect(answer[answer.length - 1], ref).toBe(marks[0]);
    }
  });
});

describe("fix1 F3 (c): avvisningskodene gjengir kun navn-formede strenger, ellers lengden", () => {
  /** Deterministisk tallgenerator: fuzzen skal kunne gjentas eksakt (samme tegn hver gang). */
  function lcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  const pick = (rnd: () => number, chars: string): string => chars[Math.floor(rnd() * chars.length)] as string;
  const word = (rnd: () => number, chars: string, length: number): string => Array.from({ length }, () => pick(rnd, chars)).join("");
  const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-";
  const LOWER = "abcdefghijklmnopqrstuvwxyz0123456789_.:-";
  const MIXED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.:-/ <>\"'\\\n\t\x00\x07\x1bÅøæ=;|,$%&*()[]{}~`!@#^+?";

  /** Et token-formet innlim (blandede store og små bokstaver, tall og skilletegn) bygd under kjøring: aldri en bokstavelig verdi i kilden. */
  function pasted(rnd: () => number, prefix: string, length: number): string {
    const body = word(rnd, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", length);
    return `${prefix}a${"Q"}${body.slice(2)}`;
  }

  const modelCode = (name: string): string => {
    const code = freezeTargetError(`model:${name}`);
    if (code === null) throw new Error(`forventet avslag for model:${name}`);
    return code;
  };

  it("echoName: ref-formen er store bokstaver, tall og _.:- (3 til 64 tegn); mål-id-formen er de samme tegnene med små bokstaver", () => {
    expect(echoName("JARVIS_X", "ref", 40)).toBe("JARVIS_X");
    expect(echoName("jarvis_x", "ref", 40)).toBe("len=8");
    expect(echoName("jarvis_x", "id", 14)).toBe("jarvis_x");
    expect(echoName("JARVIS_X", "id", 14)).toBe("len=8");
    expect(echoName("Jarvis_x", "id", 14)).toBe("len=8");
    expect(echoName("A1_.:-", "ref", 40)).toBe("A1_.:-");
    expect(echoName("a1_.:-", "id", 14)).toBe("a1_.:-");
  });

  it("grensene: 2 tegn gir lengde, 3 og 64 gjengis, 65 gir lengde; avkortingen gjelder først etter formtesten", () => {
    for (const [shape, ch] of [["ref", "A"], ["id", "a"]] as const) {
      expect(echoName(ch.repeat(2), shape, 40), shape).toBe("len=2");
      expect(echoName(ch.repeat(3), shape, 40), shape).toBe(ch.repeat(3));
      expect(echoName(ch.repeat(64), shape, 40), shape).toBe(ch.repeat(40));
      expect(echoName(ch.repeat(65), shape, 40), shape).toBe("len=65");
      expect(echoName("", shape, 40), shape).toBe("len=0");
    }
  });

  it("ethvert tegn utenfor formen gir lengde: mellomrom, linjeskift, kontrolltegn, skråstrek, anførselstegn, æøå og emoji", () => {
    for (const bad of [" ", "\n", "\t", "\x00", "\x07", "\x1b", "/", "\\", "\"", "'", "<", ">", "=", ";", "|", ",", "å", "Å", "😀", "é"]) {
      expect(echoName(`AB${bad}CD`, "ref", 40), JSON.stringify(bad)).toBe(`len=${`AB${bad}CD`.length}`);
      expect(echoName(`ab${bad}cd`, "id", 40), JSON.stringify(bad)).toBe(`len=${`ab${bad}cd`.length}`);
    }
    expect(echoName("ABCD\n", "ref", 40)).toBe("len=5"); // en avsluttende linjeskift er ikke et navn (JS-`$` matcher kun ved slutten)
  });

  it("frys, tilbakekall og modellnavn: et token-formet innlim står aldri i koden, bare lengden (ingen 6-tegns bit av det)", () => {
    const rnd = lcg(20_260_501);
    const samples = [pasted(rnd, "ghp_", 34), pasted(rnd, "sk-ant-api03-", 80), pasted(rnd, "xoxb-", 40), pasted(rnd, "eyJ", 120), pasted(rnd, "", 40), pasted(rnd, "AKIA", 16), pasted(rnd, "", 11)];
    for (const paste of samples) {
      expect(SHAPE_REF.test(paste) || SHAPE_ID.test(paste), paste.length.toString()).toBe(false);
      const codes = [freezeCode(paste), revokeCode(paste), modelCode(paste)];
      expect(codes[0], "frys").toBe(`unknown_freeze_target:len=${paste.length};valid=tool|connector|model:<p>`);
      expect(codes[1], "tilbakekall").toBe(`unknown_revoke_ref:len=${paste.length}`);
      expect(codes[2], "modell").toBe(`invalid_model_freeze_target:len=${paste.length}`);
      for (const code of codes) for (let i = 0; i + 6 <= paste.length; i += 1) expect(code.includes(paste.slice(i, i + 6)), `${code} inneholder ${i}`).toBe(false);
    }
  });

  it("fuzz: for 600 tilfeldige strenger er hver kode nøyaktig «navn avkortet» når formen passer og ellers «len=<n>» (alle fire kodene)", () => {
    const rnd = lcg(0x5eed5eed);
    let echoedRef = 0;
    let echoedId = 0;
    let masked = 0;
    for (let n = 0; n < 600; n += 1) {
      const kind = n % 3;
      const length = Math.floor(rnd() * 80);
      const s = word(rnd, kind === 0 ? UPPER : kind === 1 ? LOWER : MIXED, length);
      if (freeze(s).ok || s === "owner_controls" || s.startsWith("model:") || revoke(s).ok || /^(__proto__|constructor)$/.test(s)) continue;
      const expectedRef = SHAPE_REF.test(s) ? s.slice(0, 40) : `len=${s.length}`;
      const expectedId = SHAPE_ID.test(s) ? s.slice(0, 14) : `len=${s.length}`;
      expect(revokeCode(s), JSON.stringify(s)).toBe(`unknown_revoke_ref:${expectedRef}`);
      expect(freezeCode(s), JSON.stringify(s)).toBe(`unknown_freeze_target:${expectedId};valid=tool|connector|model:<p>`);
      const modelError = freezeTargetError(`model:${s}`);
      const invalidName = !/^[a-z0-9_]{1,40}$/.test(s);
      if (modelError !== null) expect(modelError, JSON.stringify(s)).toBe(`${invalidName ? "invalid_model_freeze_target" : "unknown_model_provider"}:${expectedId}`);
      if (SHAPE_REF.test(s)) echoedRef += 1;
      else if (SHAPE_ID.test(s)) echoedId += 1;
      else masked += 1;
    }
    expect(echoedRef, "fuzzen må treffe ref-formen").toBeGreaterThan(20);
    expect(echoedId, "fuzzen må treffe id-formen").toBeGreaterThan(20);
    expect(masked, "fuzzen må treffe det som maskeres").toBeGreaterThan(100);
  });

  it("avkortingene: ukjent ref 40 tegn, ikke-håndhevet ref 28, mål-id og modellnavn 14; navn lenger enn 64 tegn gjengis ikke i det hele tatt", () => {
    expect(revokeCode("A".repeat(64))).toBe(`unknown_revoke_ref:${"A".repeat(40)}`);
    expect(revokeCode("A".repeat(65))).toBe("unknown_revoke_ref:len=65");
    expect(freezeCode("a".repeat(64))).toBe(`unknown_freeze_target:${"a".repeat(14)};valid=tool|connector|model:<p>`);
    expect(freezeCode("a".repeat(65))).toBe("unknown_freeze_target:len=65;valid=tool|connector|model:<p>");
    expect(modelCode("a".repeat(20))).toBe(`unknown_model_provider:${"a".repeat(14)}`);
    expect(modelCode("a".repeat(50))).toBe(`invalid_model_freeze_target:${"a".repeat(14)}`);
    expect(modelCode("a".repeat(65))).toBe("invalid_model_freeze_target:len=65");
  });

  it("det som allerede var navn (kjente eksempler) gjengis som før, og små bokstaver i en modellnavn-feil gir lengde", () => {
    expect(freezeCode("finnes_ikke")).toBe("unknown_freeze_target:finnes_ikke;valid=tool|connector|model:<p>");
    expect(freezeCode("anthropic")).toBe("unknown_freeze_target:anthropic;use=model:anthropic");
    expect(freezeCode("apple_music")).toBe("unknown_freeze_target:apple_music;connector_not_built");
    expect(revokeCode("JARVIS_FINNES_IKKE_TEST")).toBe("unknown_revoke_ref:JARVIS_FINNES_IKKE_TEST");
    expect(modelCode("finnes_ikke")).toBe("unknown_model_provider:finnes_ikke");
    expect(modelCode("Anthropic")).toBe("invalid_model_freeze_target:len=9");
    expect(freezeCode("__proto__")).toBe("unknown_freeze_target:__proto__;valid=tool|connector|model:<p>");
    expect(revokeCode("__proto__")).toBe("unknown_revoke_ref:len=9");
  });
});

describe("fix1 F9 OT12: en ref bare en ikke-bygd (backlog) connector kjenner svares aldri som håndhevet", () => {
  it("hver slik ref avvises (unknown_revoke_ref), aldri «håndhevet via secret_reader»", () => {
    const built = new Set<string>(acceptedRefs());
    for (const ref of RAW_ENV_REFS) built.add(ref);
    const backlogOnly = [...new Set(CONNECTOR_REGISTRY.filter((c) => c.category === "backlog" || c.category === "backlog_d64_gate").flatMap((c) => [...c.credential_refs, ...(c.optional_credential_refs ?? [])]))].filter((ref) => !built.has(ref)).sort();
    expect(backlogOnly.length, "listen må faktisk ha backlog-refs (ellers er testen tom)").toBeGreaterThanOrEqual(5);
    expect(backlogOnly).toContain("JARVIS_APPLE_MUSIC_TOKEN");
    for (const ref of backlogOnly) {
      const answer = revoke(ref);
      expect(answer.ok, `${ref} ble svart som håndhevet`).toBe(false);
      expect(revokeCode(ref), ref).toBe(`unknown_revoke_ref:${ref.slice(0, 40)}`);
    }
  });
});

/**
 * fix1 F10 (A LOW-8): `enforced_by` skal bare nevne en håndhever som faktisk stopper refen.
 *  - modellnøklene leses av leverandøradapterne (og kodejobben) selv: ModelGateway-pausen og kodejobbens modellnøkkel-port stopper dem, aldri den revokasjonsbevisste leseren;
 *  - OAuth-klientens id og hemmelighet (Google, Fiken) leses av transporten utenom leseren: kun gateway-gruppen (hele connectoren nektes) stopper dem;
 *  - hver `IKKE:`-merking står mot en lesevei som finnes i kilden (en foreldet merking skjuler ellers at veien er lukket, eller at en ny er åpnet).
 */
describe("fix1 F10: enforced_by oppgir bare det som faktisk stopper refen", () => {
  it("modellnøklene: modellgatewayen (pausen) og kodejobbens modellnøkkel-port, aldri secret_reader (adapterne leser nøkkelen selv)", () => {
    expect(revokeOk("ANTHROPIC_API_KEY")).toEqual(["model_gateway", "coding_job_model_key"]);
    expect(revokeOk("GEMINI_API_KEY")).toEqual(["model_gateway"]);
    expect(revokeOk("OPENAI_API_KEY")).toEqual(["model_gateway", "IKKE:voice_gateway_stt_tts"]);
    let seen = 0;
    for (const [, refs] of providerCredentialRefs()) {
      for (const ref of refs) {
        seen += 1;
        expect(revokeOk(ref), ref).not.toContain("secret_reader");
      }
    }
    expect(seen, "modellregisteret må ha nøkler (ellers er løkken tom)").toBeGreaterThanOrEqual(6);
  });

  it("OAuth-klientens id og hemmelighet (Google, Fiken): kun gateway-gruppen stopper dem, svaret oppgir ikke secret_reader og sier hva som leses utenom leseren", () => {
    for (const ref of ["JARVIS_GOOGLE_CLIENT_ID", "JARVIS_GOOGLE_CLIENT_SECRET"]) expect(revokeOk(ref), ref).toEqual(["tool_gateway", "IKKE:google_oauth_client_reader"]);
    for (const ref of ["JARVIS_FIKEN_CLIENT_ID", "JARVIS_FIKEN_CLIENT_SECRET"]) expect(revokeOk(ref), ref).toEqual(["tool_gateway", "IKKE:fiken_oauth_client_reader"]);
  });

  it("det øvrige er uendret: connectorens refresh-token leses gjennom leseren, og github-refene beholder secret_reader og kodejobbens git-tilgang", () => {
    expect(revokeOk("JARVIS_GOOGLE_TOKEN")).toEqual(["tool_gateway", "secret_reader"]);
    expect(revokeOk("JARVIS_FIKEN_REFRESH_TOKEN")).toEqual(["tool_gateway", "secret_reader"]);
    expect(revokeOk("JARVIS_GITHUB_TOKEN")).toEqual(["tool_gateway", "secret_reader", "coding_job_git"]);
    expect(revokeOk("JARVIS_STRIPE_WEBHOOK_SECRET")).toEqual(["secret_reader", "IKKE:worker_webhook_reader"]);
  });

  /** Hver merking mot leseveien den beskriver: filen og teksten som viser at refen fortsatt leses utenom (eller bare én gang ved oppstart gjennom) leseren. */
  const MARKING_SOURCES: ReadonlyArray<{ marking: string; file: string; contains: readonly string[] }> = [
    { marking: "voice_gateway_stt_tts", file: "apps/voice-gateway/src/stt.ts", contains: ['process.env["OPENAI_API_KEY"]'] },
    { marking: "langfuse_trace_sink", file: "modules/model-gateway/src/trace.ts", contains: ['process.env["LANGFUSE_SECRET_KEY"]'] },
    { marking: "running_telegram_poller", file: "apps/api/src/main.ts", contains: ['(await readSecretProvider.get("JARVIS_TELEGRAM_TOKEN"))', "new TelegramCommandPoller(telegramToken, telegramChatId"] },
    { marking: "worker_webhook_reader", file: "apps/api/src/worker-main.ts", contains: ['process.env["JARVIS_STRIPE_WEBHOOK_SECRET"]', 'process.env["JARVIS_VIPPS_WEBHOOK_SECRET"]', 'process.env["JARVIS_NEONOMICS_WEBHOOK_API_KEY"]'] },
    { marking: "google_oauth_client_reader", file: "modules/tool-gateway/src/live-transports.ts", contains: ["googleClientSource ? googleClientSource(ref) : readEnvConfig(ref)"] },
    { marking: "fiken_oauth_client_reader", file: "modules/finance/src/fiken-transport.ts", contains: ['const clientId = process.env["JARVIS_FIKEN_CLIENT_ID"];', 'const clientSecret = process.env["JARVIS_FIKEN_CLIENT_SECRET"];'] }
  ];

  it("hver IKKE:-merking som resolveren kan svare står mot en lesevei som finnes i kilden (foreldet merking: fjern den; ny lesevei: merk den)", () => {
    const used = new Set<string>();
    for (const ref of acceptedRefs()) for (const v of revokeOk(ref)) if (v.startsWith("IKKE:")) used.add(v.slice("IKKE:".length));
    expect([...used].sort()).toEqual(MARKING_SOURCES.map((m) => m.marking).sort());
    for (const { marking, file, contains } of MARKING_SOURCES) {
      const text = readFileSync(resolve(REPO_ROOT, file), "utf8");
      for (const needle of contains) expect(text.includes(needle), `${marking}: «${needle}» står ikke lenger i ${file}`).toBe(true);
    }
  });
});

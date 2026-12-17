import { describe, expect, it } from "vitest";
import { readProductionSources, scanFrozenSurface, selfModificationMutators, type ScannedSource } from "../../src/frozen.ts";

/**
 * Skanneren EV-02 bruker for å vise at kodeveien til selvendring ikke finnes: prøvd mot syntetisk kildetekst (så den FEILER når en kodevei dukker opp, aldri en stille tom skanning)
 * og mot de ekte kildene (så den faktisk ser dem). At oppførselen er den samme i de ekte prosessene, bevises av flyten EV-02.
 */

const MUTATORS = ["SelfModificationService", "SelfModificationTransport", "selfModificationToolDefinitions", "HttpSelfModificationGithubClient"];
const source = (file: string, text: string): ScannedSource => ({ file, text });
const scan = (...files: ScannedSource[]) => scanFrozenSurface(files, MUTATORS);

describe("scanFrozenSurface: rene regler er lov, utførende deler gir funn", () => {
  it("en import av rene regler gir ingen funn og regnes som importør", () => {
    const result = scan(source("apps/api/src/ev0-boot.ts", 'import { ChangeLedger, isValidMinVersion, loadConstitution } from "@jarvis/self-modification";\n'));
    expect(result.findings).toEqual([]);
    expect(result.importers).toEqual(["apps/api/src/ev0-boot.ts"]);
  });

  it("importerer en fil tjenesten, transporten eller GitHub-klienten, er det et funn (også med alias, type-modifikator og flere linjer)", () => {
    const result = scan(
      source("apps/api/src/a.ts", 'import { SelfModificationService } from "@jarvis/self-modification";\n'),
      source("apps/api/src/b.ts", 'import { SelfModificationTransport as T } from "../../../modules/self-modification/src/index.ts";\n'),
      source("modules/x/src/c.ts", 'import {\n  ChangeLedger,\n  type HttpSelfModificationGithubClient,\n  selfModificationToolDefinitions\n} from "@jarvis/self-modification";\n'),
      source("modules/x/src/ok.ts", 'import { ChangeLedger } from "@jarvis/self-modification";\nimport { other } from "./other.ts";\n')
    );
    expect(result.findings).toEqual([
      "import:apps/api/src/a.ts:SelfModificationService",
      "import:apps/api/src/b.ts:SelfModificationTransport",
      "import:modules/x/src/c.ts:HttpSelfModificationGithubClient",
      "import:modules/x/src/c.ts:selfModificationToolDefinitions"
    ]);
  });

  it("namespace-import, re-eksport av alt og dynamisk import kan ikke følges navn for navn og er funn", () => {
    const result = scan(
      source("apps/api/src/ns.ts", 'import * as sm from "@jarvis/self-modification";\n'),
      source("modules/x/src/re.ts", 'export * from "@jarvis/self-modification";\n'),
      source("modules/x/src/dyn.ts", 'const mod = await import("@jarvis/self-modification");\n'),
      source("modules/x/src/req.ts", 'const mod = require("../../self-modification/src/index.ts");\n')
    );
    expect(result.findings).toEqual([
      "dynamic_import:modules/x/src/dyn.ts",
      "dynamic_import:modules/x/src/req.ts",
      "namespace_import:apps/api/src/ns.ts",
      "namespace_import:modules/x/src/re.ts"
    ]);
  });

  it("konstruksjon, verktøyregistrering og handlernøkler i api-et er funn; modulens egen kode og kommentarer er det ikke", () => {
    const result = scan(
      source("apps/api/src/main.ts", "const svc = new SelfModificationService(deps);\nnew TelegramCommandPoller(t, c, { approveSelfMod: async () => 'x', rejectSelfMod: async () => 'y' }, send);\n"),
      source("modules/x/src/reg.ts", 'const def = { tool_id: "self_modification", action: "propose_code_change" };\n'),
      source("modules/self-modification/src/service.ts", "export class SelfModificationService {}\nconst self = new SelfModificationService(deps);\n"),
      source("modules/tool-gateway/src/live-transports.ts", "approveSelfMod?(requestId: string): Promise<string>;\n"),
      source("apps/api/src/comment.ts", "// `SelfModificationService` konstrueres IKKE, og `/godkjenn` har ingen handler (selvendring er frosset).\n")
    );
    expect(result.findings).toEqual(["construct:apps/api/src/main.ts", "poller_handler:apps/api/src/main.ts", "tool_registration:modules/x/src/reg.ts"]);
  });
});

describe("de ekte kildene", () => {
  const files = readProductionSources();
  const mutators = selfModificationMutators();

  it("skanneren ser hele produksjonskoden, ikke tester eller avhengigheter", () => {
    const names = files.map((f) => f.file);
    expect(files.length).toBeGreaterThan(500);
    expect(names).toContain("apps/api/src/main.ts");
    expect(names).toContain("apps/api/src/worker-main.ts");
    expect(names).toContain("modules/tool-gateway/src/live-transports.ts");
    expect(names).toContain("modules/self-modification/src/service.ts");
    expect(names.filter((n) => n.includes("node_modules") || n.includes("/test/"))).toEqual([]);
  });

  it("de utførende eksportene leses fra modulen", () => {
    expect(mutators).toEqual(expect.arrayContaining(["SelfModificationService", "SelfModificationTransport", "selfModificationToolDefinitions", "HttpSelfModificationGithubClient", "ResolvingSelfModificationGithubClient"]));
    expect(mutators).not.toContain("ChangeLedger");
    expect(mutators).not.toContain("loadConstitution");
  });

  it("ingen produksjonskode utenfor modulen konstruerer tjenesten, registrerer verktøyene eller gir polleren handlere; importørene henter bare rene regler", () => {
    const result = scanFrozenSurface(files, mutators);
    expect(result.findings).toEqual([]);
    expect(result.importers).toEqual(expect.arrayContaining(["apps/api/src/ev0-boot.ts", "apps/api/src/evolution-source.ts", "apps/api/src/conversation.ts"]));
  });
});

import { agreementsClassCAdapters } from "@jarvis/agreements";
import { businessClassCAdapters } from "@jarvis/business";
import { commsClassCAdapters } from "@jarvis/comms";
import { growthClassCAdapters } from "@jarvis/growth";
import { operationsClassCAdapters } from "@jarvis/operations";
import { productClassCAdapters } from "@jarvis/product";
import { CLASS_C_PIPELINE_FLAG, createClassCPipeline, defaultClassCAdapters, parseClassCMode, redactVendorText, type ClassCPipeline } from "@jarvis/tool-gateway";

/**
 * WP-AUTH2a (JARVIS-014): ÉN felles kobling av klasse C-pipelinen for api OG worker (API/worker-parity: begge kaller denne, ingen kopi). Modus leses fra `JARVIS_CLASS_C_PIPELINE`:
 *   - `off` (standard, tom/usatt): INGEN option sendes til `ToolGateway` - gatewayen er identisk med main;
 *     verdien leses som de øvrige flerverdige modus-flaggene på main (`JARVIS_MODEL_ADVISOR` m.fl.): omsluttende blanke og store/små bokstaver spiller ingen rolle (` ENFORCE ` er `enforce`);
 *   - `observe` / `enforce`: pipelinen settes sammen av adaptere fra tool-gateway (GitHub, Drive) og fra domenemodulene som eier tilstanden (vekst, forretning; WP-AUTH2b: drift, produkt, kontrakt, kommunikasjon);
 *   - ALT annet KASTER (WP-SECFIX8 H1, som `assertRequestDigestModeValid`): en skrivefeil (`enforced`) skal stoppe oppstarten, aldri slå etterkontrollen stille av.
 * Et adapter-sett for en handling som ikke er registrert i denne prosessen er harmløst (`begin()` engasjerer kun for registrerte klasse C-handlinger med adapter).
 */
export interface ClassCWiring {
  /** Spres inn i `ToolGateway`-options: tom ved modus off. */
  options: { classCPipeline?: ClassCPipeline };
  /** Oppstartslogg (kun navn og modus), eller `null` når pipelinen er av. */
  log: Record<string, unknown> | null;
}

/**
 * A-L2: verdien som ble lest, til feilmeldingen. Kun synlige ASCII-tegn, kuttet til 24 og gjennom den felles hemmelighetsskanneren: en modus-skrivefeil skal være lett å se i loggen, men loggen er aldri en lekkasjevei
 * (en feilplassert hemmelighet i dette flagget blir `[REDACTED:...]`, og er uansett lengre enn 24 tegn).
 */
function receivedValue(raw: string): string {
  return redactVendorText(raw.replace(/[^\x20-\x7E]/g, "?"), 24);
}

export function createClassCWiring(env: Record<string, string | undefined>): ClassCWiring {
  const raw = env[CLASS_C_PIPELINE_FLAG];
  const { mode, invalid } = parseClassCMode(raw);
  if (invalid) {
    throw new Error(`jarvis_class_c_pipeline_invalid:${receivedValue(String(raw))} (forventet off, observe eller enforce; store/små bokstaver og omsluttende blanke er tillatt)`);
  }
  if (mode === "off") return { options: {}, log: null };
  const pipeline = createClassCPipeline({
    mode,
    adapters: [
      ...defaultClassCAdapters(), ...growthClassCAdapters(), ...businessClassCAdapters(),
      ...operationsClassCAdapters(), ...productClassCAdapters(), ...agreementsClassCAdapters(), ...commsClassCAdapters()
    ]
  });
  return { options: { classCPipeline: pipeline }, log: pipeline.describe() };
}

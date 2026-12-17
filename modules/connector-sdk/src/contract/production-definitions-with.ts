import {
  cloudControlToolDefinitions, firstWaveTools, homeAssistantTools,
  type CloudControlTransports, type ToolDefinition, type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * WP-I2a (kun `./testing`): SAMME definisjoner som hovedinngangens `productionConnectorDefinitions()`, men med mulighet for å legge inn transporter og de flaggstyrte utvidelsene. Brukes av `real_transport`-broen og oppskriftene til å bygge
 * produksjonens definisjoner MED de ekte transportene (og, for den strengeste modusen, klasse C-utvidelsene). Hovedinngangen har ingen slik variant: en produksjonskaller kan ikke legge inn en transport.
 *
 * Uten options er resultatet NØYAKTIG det hovedinngangens funksjon gir (de to listene holdes like av en test), så en ny verktøyfamilie må føres inn begge steder.
 */
export interface ProductionDefinitionOptions {
  /** Ekte transporter per verktøy-id i `firstWaveTools` (kun testbroen setter dem). */
  transports?: Partial<Record<string, ToolTransport>>;
  /** Ekte transporter for skymålene (`cloudflare` m.fl.). */
  cloudTransports?: CloudControlTransports;
  /** Soner Cloudflare-mutasjoner er tillatt for (eier-konfigurert produksjonsmål-autorisasjon). */
  cloudflareMutationZones?: ReadonlySet<string>;
  /** Registrer klasse C-utvidelsene (lesehandlinger for readback). Utelatt = følger `JARVIS_CLASS_C_PIPELINE` som i produksjon. */
  classCExtensions?: boolean;
}

export function productionConnectorDefinitionsWith(options: ProductionDefinitionOptions = {}): ToolDefinition[] {
  const firstWaveConfig: { classCExtensions?: boolean } = options.classCExtensions !== undefined ? { classCExtensions: options.classCExtensions } : {};
  const cloudConfig: { cloudflareMutationZones?: ReadonlySet<string> } = options.cloudflareMutationZones !== undefined ? { cloudflareMutationZones: options.cloudflareMutationZones } : {};
  return [...firstWaveTools(options.transports ?? {}, firstWaveConfig), ...homeAssistantTools(), ...cloudControlToolDefinitions(options.cloudTransports ?? {}, cloudConfig)];
}

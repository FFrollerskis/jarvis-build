// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { COMMS_PEPPER_REF, CommsStore, createContentHasher, type CommsConfig } from "@jarvis/comms";
import type { ConversationGraphService } from "@jarvis/conversation-graph";
import {
  AdminService, FakeTelephonyAdapter, InboundService, OutboundService, TelephonyStore, TelephonyTransport, parseTelephonyConfig, sweepTelephony, telephonyToolDefinitions, type TelephonyAdapter, type TelephonyConfig
} from "@jarvis/telephony";
import type { ToolDefinition, ToolGateway } from "@jarvis/tool-gateway";
import { readBrakeState, type BrakeReader } from "./kill-switch-brake.ts";
import type { ApiDeps } from "./server.ts";

/**
 * WP-JX5a: ÉN fabrikk for telefonidelen i api-prosessen. Alt er DORMANT og NOT VERIFIED:
 *  - uten `JARVIS_TELEPHONY=on` (eksakt; flagget fjernes av step-up-porten uten `enforce`) konstrueres ingenting: ingen verktøy, ingen ruter, ingen sveip, ingen oppstartslogg (identisk med main);
 *  - uten `JARVIS_TELEPHONY_PROVIDER` finnes ingen webhook-rute, og utsendelse feiler lukket (`telephony_provider_not_configured`); kun den falske leverandøren finnes, og den nektes i produksjon;
 *  - utgående verktøy (`check_queued_call`, `enqueue_call`, `place_call`) finnes KUN når kommunikasjonens utgående samtaler er på (outbound + kanal phone + JARVIS_COMMS_CALLS).
 * Ingen leverandør-SDK og ingen nettverkskall: leverandøren er en port bak `TelephonyAdapter`.
 */
export interface TelephonyRuntimeInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Kommunikasjonens ALLEREDE parsede konfigurasjon (`commsRuntime.config`, fra den step-up-portstyrte env-en): utgående regler, ringevindu og tak er ÉN kilde. */
  readonly commsConfig: CommsConfig;
  readonly pool: pg.Pool;
  readonly graph: ConversationGraphService;
  readonly secrets: { get(ref: string): Promise<string | null | undefined> };
  /** Den DELTE, durable nødbremsen (samme `KillSwitch` som Policy Gateway). Leses per operasjon; ikke koblet inn eller ulesbar = automatikken stopper (fail closed). `main.ts` setter den alltid. */
  readonly killSwitch?: BrakeReader;
  /** `true` i produksjon: den falske leverandøren nektes da ved oppstart. */
  readonly production: boolean;
  /** ALLE eierens tenants: egne numre og overføringssløyfer kontrolleres på tvers av dem. */
  readonly ownerTenants: readonly string[];
  readonly clock?: () => Date;
  readonly warn?: (event: Record<string, unknown>) => void;
}

export interface TelephonyRuntime {
  readonly config: TelephonyConfig;
  /** `telephony.*`-verktøyene (additionalTools). Tom liste uten flagg. */
  readonly tools: ToolDefinition[];
  /** Leverandøradapteren (`null` uten valgt leverandør); testene leser den falske leverandørens anrop her. */
  readonly adapter: TelephonyAdapter | null;
  /** `ApiDeps.telephony`, eller `undefined` når telefoni er av. `tenants` = eierens tenants (nummeret som ringes avgjør hvilken). */
  apiDeps(gateway: ToolGateway, tenants: readonly string[]): ApiDeps["telephony"] | undefined;
  /** Vedlikeholdssveipet (utløp, gjenoppretting, oppbevaring) - ringer aldri. Ved oppstart og deretter hvert 5. minutt. */
  startSweeps(tenants: readonly string[]): void;
}

const SWEEP_INTERVAL_MS = 5 * 60_000;

export function buildTelephonyRuntime(input: TelephonyRuntimeInput): TelephonyRuntime {
  const config = parseTelephonyConfig(input.env, { production: input.production });
  if (!config.enabled) return { config, tools: [], adapter: null, apiDeps: () => undefined, startSweeps: () => undefined };

  const clock = input.clock ?? (() => new Date());
  const store = new TelephonyStore(input.pool, { retentionDays: config.retention_days, clock });
  const comms = new CommsStore(input.pool, clock);
  const commsConfig = input.commsConfig;
  const calls = commsConfig.outbound && commsConfig.channels.has("phone") && commsConfig.calls;
  const secrets = { get: async (ref: string): Promise<string | null> => (await input.secrets.get(ref)) ?? null };
  const adapter: TelephonyAdapter | null = config.provider === "fake" ? new FakeTelephonyAdapter() : null;
  // Bremsen leses PER OPERASJON fra den durable bryteren; alt annet enn beviselig «av» stopper automatikken.
  const brakeClear = async (): Promise<boolean> => (await readBrakeState(input.killSwitch)) === "off";
  const warn = input.warn ? { warn: input.warn } : {};
  const admin = new AdminService(store, input.graph, input.ownerTenants);
  const outbound = calls
    ? new OutboundService({ store, comms, graph: input.graph, config: commsConfig, contentHasher: async () => createContentHasher(await secrets.get(COMMS_PEPPER_REF)), adapter, brakeClear, ownerTenants: input.ownerTenants, ...warn })
    : null;
  const tools = telephonyToolDefinitions({
    transport: new TelephonyTransport({ admin, outbound }),
    ...(outbound !== null ? { outbound: { credentialRefFor: (ctx, callId) => outbound.credentialRefFor(ctx, callId) } } : {})
  });
  // Kun flagg og leverandørnavn - aldri hemmeligheter, numre eller tenant-id-er.
  console.log(JSON.stringify({ msg: "telephony_enabled", status: "NOT_VERIFIED", provider: config.provider, outbound_calls: calls, retention_days: config.retention_days }));

  return {
    config, tools, adapter,
    apiDeps: (gateway, tenants) => ({
      ...(adapter !== null ? { webhook: new InboundService({ store, adapter, graph: input.graph, secrets, brakeClear, tenants, ...warn }) } : {}),
      action: { gateway }
    }),
    startSweeps: (tenants) => {
      const sweep = async (): Promise<void> => {
        for (const tenantId of tenants) {
          try {
            await sweepTelephony({ store, comms, provider: config.provider, ...warn }, tenantId);
          } catch (err) {
            input.warn?.({ msg: "telephony_sweep_failed", error: err instanceof Error ? err.message.slice(0, 80) : "unknown" });
          }
        }
      };
      void sweep();
      setInterval(() => void sweep(), SWEEP_INTERVAL_MS).unref();
    }
  };
}

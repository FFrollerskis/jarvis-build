import type { FakeWorld } from "../fake-world.ts";
import { registerBrave, type BraveFake } from "./brave.ts";
import { registerGithub, type GithubFake } from "./github.ts";
import { registerGoogle, type GoogleFake } from "./google.ts";
import { registerHeartbeat, type HeartbeatFake } from "./heartbeat.ts";
import { registerHomeAssistant, type HomeAssistantFake } from "./homeassistant.ts";
import { registerModel, type ModelFake } from "./model.ts";
import { registerSlack, type SlackFake } from "./slack.ts";
import { registerStripe, type StripeFake } from "./stripe.ts";
import { registerTelegram, type TelegramFake } from "./telegram.ts";
import { registerTwilio, type TwilioFake } from "./twilio.ts";

export { BRAVE_HOST, registerBrave, type BraveFake, type FakeWebResult } from "./brave.ts";
export { registerGithub, type GithubFake } from "./github.ts";
export { registerGoogle, type GoogleFake } from "./google.ts";
export { HEARTBEAT_PATH_PREFIX, registerHeartbeat, type FakeHeartbeatPing, type HeartbeatFake } from "./heartbeat.ts";
export { HA_PATH_PREFIX, registerHomeAssistant, type HomeAssistantFake } from "./homeassistant.ts";
export { registerModel, type ModelFake } from "./model.ts";
export { registerSlack, type SlackFake } from "./slack.ts";
export { registerStripe, type StripeFake } from "./stripe.ts";
export { registerTelegram, type TelegramFake } from "./telegram.ts";
export { registerTwilio, type TwilioFake } from "./twilio.ts";

/** Alle leverandør-fakes som finnes (en fil hver). En ny leverandør legges til her og i `VENDOR_HOSTS`. */
export const VENDOR_REGISTRARS = { model: registerModel, telegram: registerTelegram, google: registerGoogle, github: registerGithub, stripe: registerStripe, slack: registerSlack, twilio: registerTwilio, homeassistant: registerHomeAssistant, brave: registerBrave, heartbeat: registerHeartbeat } as const;

export interface WorldVendors {
  readonly model: ModelFake;
  readonly telegram: TelegramFake;
  readonly google: GoogleFake;
  readonly github: GithubFake;
  readonly stripe: StripeFake;
  readonly slack: SlackFake;
  readonly twilio: TwilioFake;
  readonly homeassistant: HomeAssistantFake;
  readonly brave: BraveFake;
  readonly heartbeat: HeartbeatFake;
}

export function registerAllVendors(world: FakeWorld): WorldVendors {
  return {
    model: world.register(registerModel),
    telegram: world.register(registerTelegram),
    google: world.register(registerGoogle),
    github: world.register(registerGithub),
    stripe: world.register(registerStripe),
    slack: world.register(registerSlack),
    twilio: world.register(registerTwilio),
    homeassistant: world.register(registerHomeAssistant),
    brave: world.register(registerBrave),
    heartbeat: world.register(registerHeartbeat)
  };
}

import type { FakeWorld } from "../fake-world.ts";
import { registerGithub, type GithubFake } from "./github.ts";
import { registerGoogle, type GoogleFake } from "./google.ts";
import { registerModel, type ModelFake } from "./model.ts";
import { registerTelegram, type TelegramFake } from "./telegram.ts";

export { registerGithub, type GithubFake } from "./github.ts";
export { registerGoogle, type GoogleFake } from "./google.ts";
export { registerModel, type ModelFake } from "./model.ts";
export { registerTelegram, type TelegramFake } from "./telegram.ts";

/** Alle leverandør-fakes som finnes (en fil hver). En ny leverandør legges til her og i `VENDOR_HOSTS`. */
export const VENDOR_REGISTRARS = { model: registerModel, telegram: registerTelegram, google: registerGoogle, github: registerGithub } as const;

export interface WorldVendors {
  readonly model: ModelFake;
  readonly telegram: TelegramFake;
  readonly google: GoogleFake;
  readonly github: GithubFake;
}

export function registerAllVendors(world: FakeWorld): WorldVendors {
  return {
    model: world.register(registerModel),
    telegram: world.register(registerTelegram),
    google: world.register(registerGoogle),
    github: world.register(registerGithub)
  };
}

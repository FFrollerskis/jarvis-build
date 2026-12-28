import { AsyncLocalStorage } from "node:async_hooks";

/**
 * WP-SECFIX32: rammen et ytre verktøykall gir sine nøstede `execute()`-kall (samme AsyncLocalStorage-mønster som `job-scope.ts`/`model-scope.ts`). Ender en nøstet SKRIVING med ukjent eller ubekreftet utfall, merkes rammen,
 * og feiler det ytre kallet etterpå, er også det ytre utfallet ukjent - uansett hvordan det ytre verktøyet pakker inn eller bytter ut feilteksten. Rammen bærer bare ett ja/nei, aldri data fra kallet.
 */
export interface EffectFrame {
  unconfirmedWrite: boolean;
}

const store = new AsyncLocalStorage<EffectFrame>();

/** Rammen til det pågående ytre kallet, eller `undefined` når kallet ikke er nøstet. */
export function currentEffectFrame(): EffectFrame | undefined {
  return store.getStore();
}

export function runWithEffectFrame<T>(frame: EffectFrame, fn: () => T): T {
  return store.run(frame, fn);
}

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * WP-SECFIX32: rammen ett gatewaykall gir det som skjer under det (samme AsyncLocalStorage-mønster som `job-scope.ts`/`model-scope.ts`), inkludert nøstede `execute()`-kall. Rammen bærer bare ja/nei, aldri data fra kallet.
 * Ender en nøstet SKRIVING med ukjent eller ubekreftet utfall, merkes rammen (`unconfirmedWrite`), og feiler det ytre kallet etterpå, er også det ytre utfallet ukjent - uansett hvordan det ytre verktøyet pakker inn eller bytter ut feilteksten.
 */
export interface EffectFrame {
  unconfirmedWrite: boolean;
  /** Noe KAN være endret i andre enden: en forespørsel har forlatt prosessen utenfor et innloggingssteg, eller en nøstet skriving er kjørt. */
  effectPossible?: boolean;
  /** Fristen gikk ut mens kallet ennå bare logget inn/hentet token, før noe kunne være endret (se `auth-step.ts`). */
  timedOutAuthenticating?: boolean;
  parent?: EffectFrame;
}

const store = new AsyncLocalStorage<EffectFrame>();
const authenticating = new AsyncLocalStorage<true>();

/** Rammen til det pågående kallet, eller `undefined` utenfor gatewayen. */
export function currentEffectFrame(): EffectFrame | undefined {
  return store.getStore();
}

export function runWithEffectFrame<T>(frame: EffectFrame, fn: () => T): T {
  const outer = store.getStore();
  if (outer !== undefined && outer !== frame) frame.parent = outer;
  return store.run(frame, fn);
}

/** Forespørsler sendt under `fn` henter bare en legitimasjon (token, innlogging, secret): de teller ikke som en mulig endring. */
export function runAsAuthentication<T>(fn: () => T): T {
  return authenticating.run(true, fn);
}

/** Kalles rett før noe sendes (`guardedFetch`, `financeFetch`) og før en nøstet skriving: merker det pågående kallet og alle kallene utenfor. */
export function noteOutboundEffect(): void {
  if (authenticating.getStore() === true) return;
  for (let frame = store.getStore(); frame !== undefined; frame = frame.parent) frame.effectPossible = true;
}

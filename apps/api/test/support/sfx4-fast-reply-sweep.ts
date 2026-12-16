/**
 * KUN TEST (WP-SECFIX4 flyttesten): lastes med `node --import <denne filen> ... main.ts`. Svar-sveipet i kommunikasjonsmodulen tikker hvert 30. minutt, og flyttesten kan ikke vente så lenge. Denne filen setter
 * NØYAKTIG det ene intervallet (30 minutter og en tikk-funksjon som kaller `reply()`) ned til noen sekunder; alle andre intervaller er uendret. Produksjonskoden har ingen slik bryter (ingen miljøvariabel, ingen
 * parameter): tidtakeren byttes utenfra, og selve sveipet, bremselesingen og koblingen i `main.ts` er de EKTE.
 */
const REPLY_SWEEP_INTERVAL_MS = 30 * 60_000;
const FAST_INTERVAL_MS = 3_000;

const realSetInterval = globalThis.setInterval;
const patched = (handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): ReturnType<typeof realSetInterval> => {
  const isReplySweep = delay === REPLY_SWEEP_INTERVAL_MS && typeof handler === "function" && /\breply\s*\(/.test(Function.prototype.toString.call(handler));
  return realSetInterval(handler, isReplySweep ? FAST_INTERVAL_MS : delay, ...args);
};
globalThis.setInterval = patched as unknown as typeof setInterval;

/** Feil med en LUKKET kode (aldri fritekst, aldri et nummer): trygg å vise til eieren og å logge. */
export class TelephonyError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "TelephonyError";
  }
}

// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

/**
 * WP-EX0b: filgrensesnittet til ekspertregister-CLI-en, skilt ut av prosess-inngangen (`expert-registry-main.ts` kjører ved import og kan ikke testes) slik at grensene kan bevises. Samme prinsipp som `authority-policy-io.ts`: en fil MÅ være en VANLIG fil (ikke en
 * enhet, en FIFO eller en katalog: en lesing av `/dev/zero` eller en FIFO kunne hengt prosessen eller fylt minnet) og høyst `maxBytes` byte; ellers kastes en lukket feil som CLI-en gjør om til «kunne ikke lese» (aldri stien eller systemfeilen i klartekst).
 * Ingen import av registerpakken her: filen kjenner kun filsystemet.
 */
export class FileLimitError extends Error {}

/** Leser en vanlig fil på høyst `maxBytes` byte (kontrollert på den ÅPNE filen, ikke på stien: ingen kappløp mellom kontroll og lesing). */
export function readRegularFile(path: string, maxBytes: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new FileLimitError("not_a_regular_file_or_too_large");
    const text = readFileSync(fd, "utf8");
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new FileLimitError("file_grew_past_limit");
    return text;
  } finally {
    closeSync(fd);
  }
}

/** Leser en strøm (stdin) med et hardt tak: passeres taket, kastes `FileLimitError` uten å lese resten (aldri en avkortet innlesing som ser komplett ut). */
export async function readStreamCapped(stream: AsyncIterable<unknown>, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buffer.length;
    if (total > maxBytes) throw new FileLimitError("stream_too_large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface NewFile {
  /** Skriver hele teksten og lukker filen. */
  write(text: string): void;
  /** Fjerner den tomme filen igjen (når utleveringen ikke ble noe av). */
  abort(): void;
}

/**
 * Oppretter en NY fil eksklusivt (`O_EXCL`: feiler hvis stien finnes, også som symbolsk lenke) med modus 0600. Kalles FØR utleveringen revisjonsføres, så en fil som ikke kan opprettes aldri gir en revisjonsrad om en utlevering som ikke skjedde.
 */
export function openNewFile(path: string): NewFile {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let open = true;
  return {
    write(text: string): void {
      const bytes = Buffer.from(text, "utf8");
      let offset = 0;
      try {
        while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      } finally {
        closeSync(fd);
        open = false;
      }
    },
    abort(): void {
      if (open) {
        closeSync(fd);
        open = false;
      }
      try {
        unlinkSync(path);
      } catch {
        /* best effort: filen er tom og ble opprettet av denne kjøringen */
      }
    }
  };
}

// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";

/**
 * WP-EX0b: filgrensesnittet til ekspertregister-CLI-en, skilt ut av prosess-inngangen (`expert-registry-main.ts` kjører ved import og kan ikke testes) slik at grensene kan bevises. Samme prinsipp som `authority-policy-io.ts`: en fil MÅ være en VANLIG fil (ikke en
 * enhet, en FIFO eller en katalog: en lesing av `/dev/zero` eller en FIFO kunne hengt prosessen eller fylt minnet) og høyst `maxBytes` byte; ellers kastes en lukket feil som CLI-en gjør om til «kunne ikke lese» (aldri stien eller systemfeilen i klartekst).
 * Innlesingen er AVGRENSET (aldri mer enn taket + 1 byte leses, uansett hva `fstat` sier: en procfs-fil oppgir størrelse 0 men gir data) og teksten dekodes STRENGT som UTF-8: en ugyldig bytefølge gir en lukket feil og blir aldri stille til U+FFFD (som ville endret
 * innholdet og dermed versjons-ID-en og karantenens sjekksum). Ingen import av registerpakken her: filen kjenner kun filsystemet.
 */
export class FileLimitError extends Error {}

/** Bytene er ikke gyldig UTF-8. Den lukkede koden `pack_not_utf8` er det CLI-en kjenner den igjen på (CLI-logikken importerer ikke denne filen). */
export class NotUtf8Error extends Error {
  readonly code = "pack_not_utf8";
}

/** Dekoder bytene strengt (`fatal`): en ugyldig sekvens kaster i stedet for å bli et erstatningstegn. En BOM beholdes i teksten (CLI-en fjerner den selv). */
function decodeStrict(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new NotUtf8Error("not_utf8");
  }
}

/** Leser `length` byte inn i `buffer` fra `offset` og gir antall byte lest (0 = slutten på filen). Overstyres kun av tester som teller lesingen. */
export type ChunkReader = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

const READ_CHUNK_BYTES = 65_536;
const readFromFd: ChunkReader = (fd, buffer, offset, length) => readSync(fd, buffer, offset, length, null);

/** Leser en vanlig fil på høyst `maxBytes` byte (kontrollert på den ÅPNE filen, ikke på stien: ingen kappløp mellom kontroll og lesing). */
export function readRegularFile(path: string, maxBytes: number, read: ChunkReader = readFromFd): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new FileLimitError("not_a_regular_file");
    // avgrenset lesing: taket + 1 byte (ett over taket er nok til å vite at filen er for stor); størrelsen `fstat` oppgir brukes aldri
    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < limit) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit - total));
      const n = read(fd, chunk, 0, chunk.length);
      if (n === 0) break;
      chunks.push(chunk.subarray(0, n));
      total += n;
    }
    if (total > maxBytes) throw new FileLimitError("pack_too_large");
    return decodeStrict(Buffer.concat(chunks, total));
  } finally {
    closeSync(fd);
  }
}

/** Leser en strøm (stdin) med et hardt tak: passeres taket, kastes `FileLimitError` uten å lese resten (aldri en avkortet innlesing som ser komplett ut). Dekodes strengt som UTF-8 etter at hele strømmen er lest (en flerbytesekvens kan være delt mellom delene). */
export async function readStreamCapped(stream: AsyncIterable<unknown>, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buffer.length;
    if (total > maxBytes) throw new FileLimitError("pack_too_large");
    chunks.push(buffer);
  }
  return decodeStrict(Buffer.concat(chunks, total));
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

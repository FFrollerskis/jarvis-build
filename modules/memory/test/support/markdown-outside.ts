/**
 * Testhjelper: deler en Markdown-tekst i linjene UTENFOR og INNE i kodeblokker, etter CommonMarks regel (en blokk lukkes kun av samme tegn, minst like mange, med inntil tre mellomrom foran og ingenting annet etter).
 * Brukes til å bevise at lagret tekst aldri havner utenfor en kodeblokk.
 */
export function splitFences(markdown: string): { outside: string[]; inside: string[]; unterminated: boolean } {
  const outside: string[] = [];
  const inside: string[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (open === null) {
      const start = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (start === null) outside.push(line);
      else open = { char: (start[1] as string)[0] as string, length: (start[1] as string).length };
      continue;
    }
    const end = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (end !== null && (end[1] as string)[0] === open.char && (end[1] as string).length >= open.length) open = null;
    else inside.push(line);
  }
  return { outside, inside, unterminated: open !== null };
}

/** Linjene en eksportfil har lov til å ha utenfor kodeblokker: overskrifter av faste ord og seksjonsnavn, radtallet, den faste forklaringen og tomme linjer. */
export const ALLOWED_OUTSIDE = /^(?:|# [A-Za-z0-9_.-]+|# Minne-eksport|## Rad \d+|## Filer|Rader: \d+\. Avkortet: (?:ja|nei)\.|Ingen rader\.|Enveis visning av den strukturerte eksporten \(aldri en skrivekilde\)\. All lagret tekst står i kodeblokker og tolkes ikke av en Markdown-leser\.)$/;

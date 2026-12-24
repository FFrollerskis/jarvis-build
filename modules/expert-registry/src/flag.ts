/**
 * WP-EX0b (LB7): flagget `JARVIS_EXPERTISE`. Kun nøyaktig `true` er PÅ; usatt, tom eller `false` er AV; ALT annet er ugyldig og nektes (aldri en stille av/på: `TRUE`, `1`, `yes`, `true ` og ` ` er ugyldige). Dette er bevisst strengere enn MC5b/MC6a.
 * Flagget leses kun av eier-CLI-en: api og worker leser det aldri (ingen forbruker finnes før EX1), så de er uendret med flagget av og på.
 */
export const EXPERTISE_FLAG_NAME = "JARVIS_EXPERTISE";

export type ExpertiseFlag = "on" | "off" | "invalid";

export function parseExpertiseFlag(env: Readonly<Record<string, string | undefined>>): ExpertiseFlag {
  const raw = env[EXPERTISE_FLAG_NAME];
  if (raw === undefined || raw === "" || raw === "false") return "off";
  if (raw === "true") return "on";
  return "invalid";
}

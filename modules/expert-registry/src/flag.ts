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

/**
 * WP-EX4: flagget `JARVIS_EXPERT_VERIFY` (verifikasjon, kilderettigheter og injeksjonsskann). Kun nøyaktig `on` er PÅ; usatt, tom eller `off` er AV; ALT annet (`true`, `1`, `ON`, `on ` ...) er ugyldig og nekter skrivende kommandoer og eksport -
 * en skrivefeil slår aldri porten av i stillhet. Leses av eier-CLI-en og av api-ens ekspertoppslag (der en ugyldig verdi nekter oppslaget).
 */
export const EXPERT_VERIFY_FLAG_NAME = "JARVIS_EXPERT_VERIFY";

export function parseExpertVerifyFlag(env: Readonly<Record<string, string | undefined>>): ExpertiseFlag {
  const raw = env[EXPERT_VERIFY_FLAG_NAME];
  if (raw === undefined || raw === "" || raw === "off") return "off";
  if (raw === "on") return "on";
  return "invalid";
}

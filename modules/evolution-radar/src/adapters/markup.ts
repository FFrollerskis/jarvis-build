/**
 * HTML -> tekst (WP-EV3: flyttet uendret fra `apps/api/src/evolution-radar.ts`, som re-eksporterer den; Atom-adapteren bruker den for `type="html"`). Ren funksjon, lineær på all inndata.
 */

/** Tekst som sendes til sikkerhetssonen kuttes alltid til dette (samme tak som `RadarItemSchema.body`). Kuttet gjøres på RÅ inndata, FØR enhver stripping. */
export const RADAR_TEXT_MAX_CHARS = 20_000;
/** Lengste «tagg» (`<` … `>`) som strippes. En `<` uten `>` innenfor dette er vanlig tekst, ikke en tagg som sluker resten av siden. */
const MAX_TAG_CHARS = 2_000;

/** ASCII-små bokstaver med uendret lengde (til forskjell fra `toLowerCase()`, som kan endre lengden og dermed flytte indeksene). */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/**
 * Enkel HTML→tekst: skript/stil/kommentarer fjernes helt, tagger blir mellomrom. Teksten er fortsatt UBETRODD (sonen sanerer og tester videre).
 *
 * M1 (gjennomgang av PR #313): den forrige regex-versjonen (`<(script|style)[\s\S]*?<\/\1>` og `<[^>]+>`) var KVADRATISK på fiendtlig inndata - `"<".repeat(190000)` blokkerte API-prosessen i 55 s (koden er synkron, så
 * `AbortSignal.timeout` hjelper ikke). Nå: (1) inndata kuttes til `maxChars` FØR noe annet, og (2) skanningen er LINEÆR - én gjennomgang, ingen regex med bakoverreferanser/overlappende kvantorer. Hver `indexOf` starter der
 * forrige slapp, og «finnes ikke mer» (`-1`) huskes, så en `<` som aldri lukkes ikke gir en ny søk til slutten av teksten for hver `<`. Uavsluttet skript/stil/kommentar strippes ikke som blokk (innholdet blir stående som tekst, slik
 * at sonen ser MER, ikke mindre); det er også derfor en `<` uten `>` innenfor `MAX_TAG_CHARS` er ren tekst.
 */
export function htmlToText(html: string, maxChars: number = RADAR_TEXT_MAX_CHARS): string {
  const src = html.length > maxChars ? html.slice(0, maxChars) : html;
  const lower = asciiLower(src);
  const n = src.length;
  const out: string[] = [];
  let i = 0;
  let textStart = 0;
  // Neste `>` på eller etter forrige søkeposisjon (-1 = det finnes ingen flere; -2 = ikke søkt ennå). Søkeposisjonen vokser bare, så en eldre treffposisjon `>= from` er fortsatt den første.
  let gt = -2;
  const nextGt = (from: number): number => {
    if (gt === -1) return -1;
    if (gt < from) gt = src.indexOf(">", from);
    return gt;
  };
  // Husker at en lukkende markør ikke finnes (ellers ville hver uavsluttet åpner søkt gjennom resten av teksten på nytt).
  const missing = { script: false, style: false, comment: false };
  const flush = (end: number): void => {
    if (end > textStart) out.push(src.slice(textStart, end));
  };
  const skip = (from: number, to: number): void => {
    flush(from);
    out.push(" ");
    i = to;
    textStart = to;
  };
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) break;
    i = lt + 1;
    const c = src.charAt(lt + 1);
    if (c === "!" && src.startsWith("!--", lt + 1) && !missing.comment) {
      // Søker fra `lt + 2`, så de tomme kommentarene `<!-->` og `<!--->` lukkes som i nettleseren (ellers kunne tekst etter dem skjules for sonen).
      const end = src.indexOf("-->", lt + 2);
      if (end !== -1) { skip(lt, end + 3); continue; }
      missing.comment = true;
    }
    const rawText = lower.startsWith("script", lt + 1) ? "script" : lower.startsWith("style", lt + 1) ? "style" : null;
    if (rawText !== null && /[\s/>]/.test(src.charAt(lt + 1 + rawText.length) || ">") && !missing[rawText]) {
      const close = lower.indexOf(`</${rawText}`, lt + 1 + rawText.length);
      if (close !== -1) {
        const g = nextGt(close + 2 + rawText.length);
        skip(lt, g !== -1 && g - close <= MAX_TAG_CHARS ? g + 1 : close + 2 + rawText.length);
        continue;
      }
      missing[rawText] = true;
    }
    // En tagg begynner med `<` + bokstav, `/`, `!` eller `?` (som i HTML-spesifikasjonen); `a < b` er tekst. Tagger lengre enn `MAX_TAG_CHARS` er også tekst.
    if (/[A-Za-z/!?]/.test(c)) {
      const g = nextGt(lt + 1);
      if (g !== -1 && g - lt <= MAX_TAG_CHARS) { skip(lt, g + 1); continue; }
    }
  }
  flush(n);
  return out.join("").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&");
}

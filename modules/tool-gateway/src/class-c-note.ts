/**
 * F-5 (fiksrunde 1): rollback-notatet kuttes ved 200 tegn (`class-c-pipeline.ts` `MAX_STRING`; et kuttet notat gir `rollback.complete = false` og taper slutten av anvisningen). Et adapternotat som tar med TEKST SOM IKKE ER VÅR EGEN
 * (en lenke, et nøkkelnavn, en revisjons-id fra leverandøren) bygger derfor to utgaver, en med teksten og en uten, og velger den første KUN når den er under budsjettet. Budsjettet (190) har margin under sladdegrensen (200).
 * Anvisningen står alltid først og er identisk i begge utgavene: den valgfrie teksten kan falle bort, aldri det eieren skal gjøre.
 */
export const CLASS_C_NOTE_BUDGET = 190;

/** Utgaven med valgfri tekst hvis den er under budsjettet, ellers utgaven uten. */
export const fitNote = (withDetail: string, withoutDetail: string): string => (withDetail.length <= CLASS_C_NOTE_BUDGET ? withDetail : withoutDetail);

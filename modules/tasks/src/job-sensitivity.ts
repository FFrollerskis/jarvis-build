import { DataSensitivitySchema, type DataSensitivity, type JobContract } from "@jarvis/contracts";
import { classifyContentSensitivity, maxSensitivity } from "@jarvis/model-gateway";

/** Teksten en modell kan lese i kontraktens prompt/tittel: strengen selv, eller strengene i hver del (base64-data i en bildedel er ikke tekst). Kontraktsdata er vilkårlig JSON. */
function promptTexts(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) promptTexts(item, out);
  else if (typeof value === "object" && value !== null) {
    const image = (value as { type?: unknown }).type === "image";
    for (const [key, child] of Object.entries(value)) if (!(image && key === "data")) promptTexts(child, out);
  }
  return out;
}

export interface JobSensitivity {
  /** Kontraktens eget, lesbare nivå (`input.data.sensitivity`), ellers `undefined`. */
  stated: DataSensitivity | undefined;
  /** Det høyeste av det oppgitte nivået (ulesbart = SECRET_RESTRICTED) og klassifiseringen av tittel, prompt og minnerom. */
  sensitivity: DataSensitivity;
  /** Tittelen og prompten slik en modell kan lese dem. */
  texts: string[];
}

/**
 * WP-SECFIX5b/13: nivået bak en jobb, det samme for executive-jobber og kodejobber: et oppgitt nivå senkes aldri, en jobb uten nivå er ikke dermed fri til sky, og et nivå som står der, men ikke kan leses,
 * regnes som det strengeste (fail-closed).
 */
export function jobSensitivity(contract: Pick<JobContract, "goal" | "allowed_memory_spaces" | "input">): JobSensitivity {
  const data = contract.input.data as { prompt?: unknown; sensitivity?: unknown };
  const stated = DataSensitivitySchema.safeParse(data.sensitivity);
  const unreadable = !stated.success && data.sensitivity !== undefined && data.sensitivity !== null;
  const texts = [...promptTexts(contract.goal), ...promptTexts(data.prompt)];
  const sensitivity = maxSensitivity(
    stated.success ? stated.data : unreadable ? "SECRET_RESTRICTED" : undefined,
    classifyContentSensitivity({ texts, memory_spaces: contract.allowed_memory_spaces }).sensitivity
  );
  return { stated: stated.success ? stated.data : undefined, sensitivity, texts };
}

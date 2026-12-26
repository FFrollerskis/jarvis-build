import { AI_SPEECH_PROCESSORS, aiSpeechKey, speechSensitivityForMemorySpace, type AiEgressPort, type AiEgressSubject, type AiVoiceEgressBlock } from "@jarvis/contracts";

/**
 * WP-MC6b: AI-grensens avgjørelse for en talesesjon. Voice Gateway har ingen database, så Core sender med autorisasjonen (og hver revalidering) hvilke eksterne taletjenester tenanten kan sende til for akkurat dette
 * minneområdet. Dataklassen følger samme regel som taleporten (D-122): `health` og ukjent område = S3, alt annet persondata (S2). Kun koder og id-er, aldri innhold.
 *
 * `AI_VOICE_AUDITED_KEYS` = de eksterne taletjenestene Voice Gateway faktisk komponerer (`apps/voice-gateway/src/main.ts`, låst av strukturvakten). Bare disse revideres ved autorisasjon; resten gir ellers en rad
 * om noe som aldri forsøkes.
 */
export const AI_VOICE_AUDITED_KEYS: readonly string[] = Object.freeze(["openai:stt", "openai:tts"]);

export async function voiceEgressBlock(port: AiEgressPort, subject: AiEgressSubject, memorySpace: string, options: { readonly audit: boolean }): Promise<AiVoiceEgressBlock> {
  const sensitivity = speechSensitivityForMemorySpace(memorySpace) ?? "SECRET_RESTRICTED";
  const services = new Map(Object.values(AI_SPEECH_PROCESSORS).map((entry) => [aiSpeechKey(entry), entry]));
  const decided = await Promise.all(
    [...services].map(async ([key, entry]) => {
      const check = { tenant_id: subject.tenant_id, provider_id: entry.provider_id, service: entry.service, locality: "external" as const, sensitivity };
      const verdict = options.audit && AI_VOICE_AUDITED_KEYS.includes(key) ? await port.authorize(check, subject, { surface: "voice_authorize" }) : await port.evaluate(check);
      return verdict.allowed ? key : null;
    })
  );
  return { mode: port.mode, allowed: decided.filter((key): key is string => key !== null).sort() };
}

import { dirname } from "node:path";
import { cleanRepoEnv } from "../../src/job-clean-repo.ts";

/**
 * Ekstra-env et kall fra kodejobben UTEN nettverk kan ha: ingen, de to faste git-graf-verdiene (arbeidskopien), eller isolasjonen til det rene repoet (`job-clean-repo.ts`; uthentingen i tillegg med stien til
 * avgrensningen klonen hadde). Aldri en credential og aldri en ekstra nøkkel: bruk `expect(credentialFreeEnvs(call.extraEnv)).toContainEqual(call.extraEnv)`.
 */
export function credentialFreeEnvs(env: Record<string, string> | undefined): Array<Record<string, string> | undefined> {
  const graph = { GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: "/dev/null" };
  const shallowFile = env?.["GIT_SHALLOW_FILE"] ?? "";
  const dir = dirname(shallowFile);
  if (!shallowFile.endsWith("/shallow") || !dir.includes("jarvis-clean-")) return [undefined, graph];
  const clean = cleanRepoEnv(dir);
  return [clean, { ...clean, JARVIS_SOURCE_SHALLOW: `${dir}/source-shallow` }];
}

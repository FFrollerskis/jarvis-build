/**
 * WP-AUTH2a: adapterne som eies av tool-gateway selv (leverandør-connectorer med eksisterende lese-handlinger). Domene-eide adaptere (vekst, forretning, drift, produkt, kontrakt, kommunikasjon) bor i sine egne moduler og settes sammen i
 * `apps/api/src/class-c-wiring.ts`. Dekningstabellen (alle klasse C-handlinger: dekket/utsatt) står i `class-c-coverage.ts`.
 * WP-AUTH2b: `statusMachineAdapter` er den felles fabrikken for domenenes `set_status`-adaptere (tilstandsmaskinen sendes inn av domenet). `vercel.upsert_env`, `github.comment_on_issue` og `drive.untrash` er lagt til (D-41);
 * de to siste bruker verktøy fra `class-c-extension-tools.ts` (registrert kun når pipelinen er på).
 */
import type { ClassCAdapter } from "./class-c-pipeline.ts";
import { driveClassCAdapters } from "./class-c-adapter-drive.ts";
import { githubCommentOnIssueAdapter, githubCreatePrAdapter } from "./class-c-adapter-github.ts";
import { vercelUpsertEnvAdapter } from "./class-c-adapter-vercel.ts";

export { githubCommentOnIssueAdapter, githubCreatePrAdapter } from "./class-c-adapter-github.ts";
export { vercelUpsertEnvAdapter } from "./class-c-adapter-vercel.ts";
export { driveClassCAdapters, driveCreateFileAdapter, driveCreateFolderAdapter, driveMoveAdapter, driveRenameAdapter, driveTrashAdapter, driveUntrashAdapter, driveUpdateContentAdapter } from "./class-c-adapter-drive.ts";
export { statusMachineAdapter, type StatusMachineSpec } from "./class-c-adapter-status-machine.ts";

export function defaultClassCAdapters(): ClassCAdapter[] {
  return [githubCreatePrAdapter, githubCommentOnIssueAdapter, vercelUpsertEnvAdapter, ...driveClassCAdapters()];
}

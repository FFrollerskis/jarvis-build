/**
 * WP-AUTH2a: adapterne som eies av tool-gateway selv (leverandør-connectorer med eksisterende lese-handlinger). Domene-eide adaptere (vekst, forretning, drift, produkt, kontrakt, kommunikasjon) bor i sine egne moduler og settes sammen i
 * `apps/api/src/class-c-wiring.ts`. Dekningstabellen (alle klasse C-handlinger: dekket/utsatt) står i `class-c-coverage.ts`.
 * WP-AUTH2b: `statusMachineAdapter` er den felles fabrikken for domenenes `set_status`-adaptere (tilstandsmaskinen sendes inn av domenet).
 */
import type { ClassCAdapter } from "./class-c-pipeline.ts";
import { driveClassCAdapters } from "./class-c-adapter-drive.ts";
import { githubCreatePrAdapter } from "./class-c-adapter-github.ts";

export { githubCreatePrAdapter } from "./class-c-adapter-github.ts";
export { driveClassCAdapters, driveCreateFileAdapter, driveCreateFolderAdapter, driveMoveAdapter, driveRenameAdapter, driveTrashAdapter, driveUpdateContentAdapter } from "./class-c-adapter-drive.ts";
export { statusMachineAdapter, type StatusMachineSpec } from "./class-c-adapter-status-machine.ts";

export function defaultClassCAdapters(): ClassCAdapter[] {
  return [githubCreatePrAdapter, ...driveClassCAdapters()];
}

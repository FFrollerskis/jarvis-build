/**
 * WP-AUTH2b: klasse C-adapter for `contract.set_status` (JARVIS_CANONICAL, D-71/D-64: Jarvis eier kontraktmodellen; ingen e-sign-leverandør er domeneeier). Den felles fabrikken (`statusMachineAdapter`, tool-gateway) med domenets EGEN
 * tilstandsmaskin (`canTransitionContract`/`CONTRACT_TRANSITIONS`: ingen LLM avgjør om en juridisk overgang er gyldig) og den eksisterende lesehandlingen `contract.get_contract`. Kontrakten har ingen lukketidsstempel-kolonne, så tilstanden er
 * kun status. Tjenesten har INGEN no-op-vern (også `draft -> draft` skriver og logger en hendelse), men statusen er uansett den samme etterpå. Kontraktens fritekst (tittel, motpart) leses aldri inn i bevis.
 */
import { statusMachineAdapter, type ClassCAdapter } from "@jarvis/tool-gateway";
import { CONTRACT_TRANSITIONS, canTransitionContract } from "./state-machine.ts";
import type { ContractStatus } from "./types.ts";

const STATUSES = Object.keys(CONTRACT_TRANSITIONS) as ContractStatus[];

export const contractSetStatusAdapter: ClassCAdapter = statusMachineAdapter<ContractStatus>({
  key: "contract.set_status",
  tool_id: "contract",
  id_field: "contract_id",
  read_action: "get_contract",
  noun: "contract",
  statuses: STATUSES,
  can_transition: canTransitionContract,
  transitions: CONTRACT_TRANSITIONS
});

export const agreementsClassCAdapters = (): ClassCAdapter[] => [contractSetStatusAdapter];

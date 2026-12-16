/**
 * WP-AUTH2b: klasse C-adapter for `product.set_status` (JARVIS_CANONICAL, D-64: Jarvis eier produktpunkt-modellen). Den felles fabrikken (`statusMachineAdapter`, tool-gateway) med domenets EGEN tilstandsmaskin
 * (`canTransitionProductItem`/`PRODUCT_ITEM_TRANSITIONS`) og den eksisterende lesehandlingen `product.get_item`. `shipped`/`declined`/`closed` setter lukketidspunktet (`closed_at`), og gjenåpning (til `new`) nullstiller det;
 * en uendret status er en no-op i tjenesten (verken `updated_at` eller lukketidspunkt røres), så `closed` er da uendret. Punktets fritekst (tittel, beskrivelse) leses aldri inn i bevis.
 */
import { statusMachineAdapter, type ClassCAdapter } from "@jarvis/tool-gateway";
import { PRODUCT_ITEM_TRANSITIONS, canTransitionProductItem } from "./state-machine.ts";
import type { ProductItemStatus } from "./types.ts";

const STATUSES = Object.keys(PRODUCT_ITEM_TRANSITIONS) as ProductItemStatus[];
const CLOSING: ReadonlySet<string> = new Set(["shipped", "declined", "closed"]);

export const productSetStatusAdapter: ClassCAdapter = statusMachineAdapter<ProductItemStatus>({
  key: "product.set_status",
  tool_id: "product",
  id_field: "item_id",
  read_action: "get_item",
  noun: "item",
  statuses: STATUSES,
  can_transition: canTransitionProductItem,
  transitions: PRODUCT_ITEM_TRANSITIONS,
  closing: CLOSING
});

export const productClassCAdapters = (): ClassCAdapter[] => [productSetStatusAdapter];

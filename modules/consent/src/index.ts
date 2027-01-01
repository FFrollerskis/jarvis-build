export * from "./types.ts";
export * from "./service.ts";
export * from "./enforcement-service.ts";
export * from "./transport.ts";
// WP-JX4b: oppdelingens restriktive kopier (injiseres i `BusinessMergeService` av komposisjonen).
export { recordSplitRestrictions, SPLIT_COPY_ORIGIN, type SplitRestriction, type SplitRestrictionInput } from "./merge-group.ts";

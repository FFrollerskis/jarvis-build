export interface CatalogEntry {
  readonly v: number;
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly set: string;
  readonly manifest_sha256: string | null;
  readonly detail: Record<string, unknown>;
  readonly prev: string;
  readonly hash: string;
}
export declare const CATALOG_FILE: string;
export declare function readCatalog(file: string): { entries: CatalogEntry[]; problems: Array<{ code: string; line: number | null }>; exists: boolean };

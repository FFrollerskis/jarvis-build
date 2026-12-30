export declare const SET_NAME_RE: RegExp;
export declare const AGE_MAGIC: Buffer;
export declare const MANIFEST_AGE: string;
export declare const LOCAL_MARKER: string;
/** Mønsteret for den lokale adapterens egne halvferdige kopier (`.incoming-<sett>-<8 hex>`). */
export declare const INCOMING_RE: RegExp;
export declare const STALE_INCOMING_MIN_MS: number;
/** Kopierer én fil fra et åpnet håndtak uten å følge symlenker; avviser alt som ikke stemmer med `expect` (forhåndssjekken) og fjerner da kopien. */
export declare function copyRegularNoFollow(src: string, dest: string, expect?: { size?: number; sha256?: string; ageHeader?: boolean; maxBytes?: number }): Promise<void>;
export declare class OffsiteError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}
export interface OffsiteSink {
  adapter: string;
  label: string;
  list(): Promise<string[]>;
  push(prepared: unknown): Promise<{ verification: string; files: number; bytes: number }>;
  verify(prepared: unknown): Promise<{ verification: string; files: number; bytes: number }>;
  fetch(name: string, destDir: string, options?: { maxBytes?: number }): Promise<string[]>;
  /** OPS2b A2: kun lokal sti og rclone; rsync_ssh har ingen `remove`. */
  remove?(name: string): Promise<{ removed: boolean }>;
}
export declare function createOffsiteSink(config: unknown, options?: Record<string, unknown>): OffsiteSink;
export declare function prepareSetForOffsite(setDir: string, options?: { recipient?: string; encryptManifest?: (args: { setDir: string; recipient: string }) => Promise<void> }): Promise<{ name: string; dir: string; files: Array<{ name: string; size: number; sha256: string }>; bytes: number; createdAt: string | null }>;
export declare function parseOffsiteConfig(env: NodeJS.ProcessEnv): unknown;
export declare function rclonePurgeArgs(args: { remote: string; setName: string }): string[];

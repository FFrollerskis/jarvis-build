/** Typer for testfixturen (brukes av DB-flyttesten i apps/api). */
export declare const CLI: string;
export declare const TENANT: string;
export declare const MIGRATIONS: string;
export declare function composeDoc(extra?: Record<string, unknown>, migrateEnv?: string[]): Record<string, unknown>;

export interface CliResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  all: string;
}

export interface FakeDockerState {
  images: Record<string, string>;
  applied: string[];
  containers: Record<string, Array<{ id: string; image: string; status: string; health: string; restarts: number; configFiles: string }>>;
  log: string[][];
  registerCalls: Array<{ args: string[]; image: string; ref: string; files: string[] }>;
  inject: Record<string, unknown>;
}

export interface World {
  dir: string;
  repo: string;
  stateDir: string;
  envFile: string;
  canary: string;
  env: Record<string, string>;
  firstSha: string;
  setEnv(extra: Record<string, string>): void;
  commit(files: Record<string, unknown>, message?: string): string;
  docker(): FakeDockerState;
  setDocker(mutate: (state: FakeDockerState) => void): void;
  inject(inject: Record<string, unknown>): void;
  run(args: string[], options?: { env?: Record<string, string> }): Promise<CliResult>;
  running(): Record<string, string | null>;
  containerIds(): Record<string, string | null>;
  tagged(ref: string): string | null;
  journal(): { op: string; phase: string; code?: string } | null;
  localLkg(): { current: { git_sha: string; release_id: string | null; images: Record<string, string> } } | null;
  writtenEverywhere(): string;
  startHost(): void;
  cleanup(): void;
}

export declare function createWorld(options?: {
  releaseEnv?: Record<string, string>;
  migrateEnv?: string[];
  registerEntry?: { entry: string; configDir?: string };
}): World;

export declare const EXIT: Readonly<{ OK: 0; USAGE: 1; CHECK_FAILED: 2; BUSY: 3; UNKNOWN: 4 }>;
export declare function main(argv?: string[], env?: NodeJS.ProcessEnv, injected?: Record<string, unknown>): Promise<number>;

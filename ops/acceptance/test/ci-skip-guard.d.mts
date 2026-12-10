export const CI_TEST_FILE: RegExp;
export const CI_TEST_ROOTS: readonly string[];
export function ciTestFiles(root: string): string[];
export function ciSkipFindings(root: string, files?: readonly string[]): string[];

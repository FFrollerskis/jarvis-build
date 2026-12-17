import { inspect } from "node:util";
import { vi } from "vitest";

/**
 * WP-MC8b (DA5): fanger ALT som koden skriver til `console.*` (log, info, warn, error, debug) uten å slippe det videre, slik at en test kan bevise hva som IKKE havner i loggen. Objekter og feil formateres med `util.inspect`
 * (dybde 8), så en `Error` kommer med melding, stack og `cause`; en kjede som bare sjekket `String(arg)` ville ha oversett det som faktisk skrives når et feilobjekt sendes til `console.error`.
 * Begrensning: skriving rett til `process.stdout/stderr` fanges ikke (produksjonskoden bruker `console.*`; den statiske vakten `mc8b-log-sinks.test.ts` teller kallene).
 */
export const CONSOLE_LEVELS = ["log", "info", "warn", "error", "debug"] as const;

export interface LogCapture {
  /** Alle fangede linjer, i rekkefølge. */
  lines(): string[];
  text(): string;
  /** Linjene som inneholder minst én av nålene (tom liste = ingen lekkasje). */
  leaks(needles: readonly string[]): string[];
  /** Linjer som er JSON med et `msg`-felt (produksjonskodens logglinjer), parset. */
  events(): Array<Record<string, unknown>>;
  reset(): void;
  stop(): void;
}

function format(args: readonly unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 8, breakLength: Infinity }))).join(" ");
}

export function captureConsole(): LogCapture {
  const captured: string[] = [];
  const spies = CONSOLE_LEVELS.map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]): void => {
      captured.push(format(args));
    })
  );
  return {
    lines: () => [...captured],
    text: () => captured.join("\n"),
    leaks: (needles) => captured.filter((line) => needles.some((needle) => line.includes(needle))),
    events: () => {
      const out: Array<Record<string, unknown>> = [];
      for (const line of captured) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed !== null && typeof parsed === "object" && "msg" in parsed) out.push(parsed as Record<string, unknown>);
        } catch {
          // ikke JSON: ikke en strukturert logglinje
        }
      }
      return out;
    },
    reset: () => {
      captured.length = 0;
    },
    stop: () => {
      for (const spy of spies) spy.mockRestore();
    }
  };
}

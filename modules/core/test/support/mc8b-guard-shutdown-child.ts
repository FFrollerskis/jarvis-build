// WP-MC8b fiksrunde 2 (F3): barneprosess for `mc8b-retrieval-guard-shutdown.test.ts`. EKTE prosess og EKTE signaler (ingen mock av Node): vakten bygges slik tjenestene bygger den
// (`RetrievalGuard.forPool`, eller standardvakten), men med en falsk pool som kun stempler revisjonsradene den får (ingen database). Konsollen (stderr) er vaktens egen.
// Argumenter: <modus> <utfil> [<signal>]. Hver hendelse skrives som «<tid> <navn>» i utfilen.
//   exit-default : standardvakt (kun konsollsink), ett brudd, `process.exit` i samme tikk (ingen timer, ingen drain)
//   exit-forpool : vakt fra `forPool`, ett brudd, `process.exit` i samme tikk
//   signal       : vakt fra `forPool` med en LANG samlingstid (kun nedstengingsdrainen kan sende det som holdes), ett kall som holdes + en rate-grense som gir en ventende oppsummering,
//                  så et signal til seg selv; prosessen holdes i live av et intervall (som en ekte tjeneste)
//   idle         : vakt fra `forPool`, ett brudd, og så INGENTING mer: prosessen skal gå ut av seg selv (timerne er `unref`'d)
//   plain-guards : standardvakt og vakt med egen sink, ett brudd hver; skriver antall SIGTERM-/SIGINT-lyttere på den ekte prosessen (en FERSK prosess uten tidligere registrering: skal være 0 og 0)
import { appendFileSync } from "node:fs";
import type pg from "pg";
import { RetrievalGuard } from "../../src/isolation/retrieval-guard.ts";

const [mode, out, signal] = process.argv.slice(2) as [string, string, string | undefined];
const stamp = (name: string): void => appendFileSync(out, `${Date.now()} ${name}\n`);
const foreign = (): Array<{ tenant_id: string }> => [{ tenant_id: "tenant-other" }];
const scope = (tenantId: string, extra: Record<string, string> = {}): { entry: string; tenantId: string } => ({ entry: "test:Entry.read", tenantId, ...extra });

// Parameterrekkefølgen i writeAudit: 0 tenant, 4 type, 6 reason.
const pool = {
  connect: async () => ({
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: never[]; rowCount: number }> => {
      if (/INSERT INTO audit_events/.test(sql)) stamp(`audit:${String(params[6])}:${String(params[0])}`);
      return { rows: [], rowCount: 0 };
    },
    release: (): void => undefined
  })
} as unknown as pg.Pool;

if (mode === "exit-default") {
  const guard = new RetrievalGuard();
  guard.admit(foreign(), scope("tenant-a"));
  process.exit(0);
} else if (mode === "exit-forpool") {
  const guard = RetrievalGuard.forPool(pool);
  guard.admit(foreign(), scope("tenant-a"));
  process.exit(0);
} else if (mode === "idle") {
  const guard = RetrievalGuard.forPool(pool);
  guard.admit(foreign(), scope("tenant-a"));
  stamp("idle_admitted");
} else if (mode === "plain-guards") {
  const plain = new RetrievalGuard();
  plain.admit(foreign(), scope("tenant-a"));
  const custom = new RetrievalGuard({ sink: { report: () => undefined } });
  custom.admit(foreign(), scope("tenant-b"));
  stamp(`listeners:${process.listenerCount("SIGTERM")}:${process.listenerCount("SIGINT")}`);
  process.exit(0);
} else if (mode === "signal") {
  const guard = RetrievalGuard.forPool(pool, { coalesceMs: 60_000, maxCoalesceMs: 60_000 });
  // organisasjon A: sju separate kall, hver sendt med en gang -> fem fulle rapporter + to holdt tilbake (oppsummeringen er ventende)
  for (let i = 0; i < 7; i += 1) {
    guard.admit(foreign(), scope("tenant-a", { sessionId: `s${i}` }));
    guard.flushCalls();
  }
  // organisasjon B: ett kall som holdes (samlingstiden er lang): kun nedstengingsdrainen sender det
  guard.admit(foreign(), scope("tenant-b"));
  setInterval(() => undefined, 1_000); // holder prosessen i live, som en ekte tjeneste
  stamp("ready");
  process.kill(process.pid, (signal ?? "SIGTERM") as NodeJS.Signals);
} else {
  throw new Error(`ukjent modus ${mode}`);
}

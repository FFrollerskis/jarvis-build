// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC13a K6 (DV7): SELVTEST av den uavhengige varslingskanalen («kanalvalg testes før produksjon»). Eieren kjører den selv, FØR flagget `JARVIS_MC_SECEVENTS` slås på og etter hver endring av mottaker eller nøkkel. Hele logikken ligger her
// (testet med en fake kanal, aldri mot en ekte leverandør); `security-channel-selftest-main.ts` er kun prosess-inngangen, `ops/nas/security-channel-selftest.sh` er kommandoen på NAS-en.
//
// KOMMANDOER (to, ingen annen):
//   status                      les konfigurasjonen fra miljøet og si om kanalen er klar (kanaltype eller feilkode); sender INGENTING
//   send                        tørrkjøring: samme som `status`, sier at ingenting ble sendt
//   send --confirm send-test    sender ÉT fast testvarsel til mottakeren og skriver resultatet
//
// UTDATA: én JSON-linje med lukkede felt (`ok`, `kind`, `code`, `tested_at`). Aldri mottaker, avsender, konto, nøkkel eller meldingstekst (verdiene er `RedactedValue`, feilene korte koder). Avslutningskode: 0 = klar/vellykket,
// 1 = ikke klar/mislyktes, 2 = feil bruk. Resultatet lagres ikke i databasen (det finnes ingen databasetilgang her); eieren tar vare på linjen i sin egen go-live-logg.
import { EnvAlertChannelConfigSource, runChannelSelfTest, type ChannelSelfTestResult, type IndependentAlertChannel } from "@jarvis/core";
import { createSecurityAlertChannel } from "./security-alert-channel.ts";

export const SECURITY_CHANNEL_SELFTEST_CONFIRM = "send-test";

export interface SecurityChannelSelfTestIo {
  out(line: string): void;
  err(line: string): void;
}

export interface SecurityChannelSelfTestDeps {
  env: Readonly<Record<string, string | undefined>>;
  io: SecurityChannelSelfTestIo;
  now?: () => number;
  /** Kun tester: en egen kanal (ellers den ekte, over de eksisterende adapterne). */
  channel?: IndependentAlertChannel;
}

const USAGE = "bruk: security-channel-selftest status | send [--confirm send-test]";

function line(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

export async function runSecurityChannelSelfTestCli(args: readonly string[], deps: SecurityChannelSelfTestDeps): Promise<number> {
  const { io } = deps;
  const command = args[0];
  if (command !== "status" && command !== "send") {
    io.err(USAGE);
    return 2;
  }
  let confirm: string | undefined;
  const rest = args.slice(1);
  if (command === "status" ? rest.length !== 0 : !(rest.length === 0 || (rest.length === 2 && rest[0] === "--confirm"))) {
    io.err(USAGE);
    return 2;
  }
  if (rest.length === 2) confirm = rest[1];

  // Klar? (kun lesing av miljøet; ingenting sendes).
  const resolved = await new EnvAlertChannelConfigSource(deps.env).resolve();
  if (resolved.status !== "configured") {
    io.out(line({ security_channel: { ready: false, status: resolved.status, code: "code" in resolved ? resolved.code : null } }));
    io.err("kanalen er ikke klar: se koden over og docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md");
    return 1;
  }
  const kind = resolved.config.kind;
  if (command === "status") {
    io.out(line({ security_channel: { ready: true, status: "configured", kind } }));
    return 0;
  }
  if (confirm !== SECURITY_CHANNEL_SELFTEST_CONFIRM) {
    io.out(line({ security_channel_selftest: { dry_run: true, kind, sent: false } }));
    io.err(`ingenting sendt (tørrkjøring). Legg til: --confirm ${SECURITY_CHANNEL_SELFTEST_CONFIRM}`);
    return confirm === undefined ? 0 : 2;
  }

  const channel = deps.channel ?? createSecurityAlertChannel({ env: deps.env, ...(deps.now === undefined ? {} : { now: deps.now }) });
  const result: ChannelSelfTestResult = await runChannelSelfTest({
    channel,
    record: (r) => {
      io.out(line({ security_channel_selftest: { ok: r.ok, kind: r.kind, code: r.code, tested_at: r.tested_at } }));
      return Promise.resolve();
    }
  });
  return result.ok ? 0 : 1;
}

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, cmdlineOf, defineSelfCheck, readProc, until, type ApiHandle, type ManagedProcess, type TenantSeed } from "../../../src/index.ts";
import { NODE_FLAGS } from "../../../src/paths.ts";
import { hardExitCleanupCount } from "../../../src/process-manager.ts";

/**
 * Harnessens selvkontroll: sluttkontrollen (`startupFailures`, `assertClean`, `scanLogs`) og kryss-tenant-rapporten (`isolationReport`) er limet alle
 * flyter lener seg på. En flyt er grønn også når limet ikke ser noe, så HVER detektor må vises å feile på en EKTE positiv: en feillinje i en ekte
 * prosesslogg (stdout og stderr, med og uten feilsuffiks), en kjent hemmelighet i en ekte logg, en ekte prosess som prøver utgående trafikk, og en
 * bevisst brutt RLS-policy. Første steg er den rene kontrollen (ingenting av dette finnes i en uberørt kjøring); resten forgifter systemet med vilje, i
 * rekkefølge, og er dermed flytens siste ord om hver detektor. Ikke en rad i flytmatrisen (matrisen er planens flyter og er lukket).
 */
const flow = defineSelfCheck();

const SUPPORT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "support");

describe(`${flow.id} sluttkontrollen og isolasjonsrapporten feiler på ekte positiver`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;

  let cleanupsBefore = 0;

  beforeAll(async () => {
    cleanupsBefore = hardExitCleanupCount();
    system = await System.create({ label: "selfcheck" });
    api = await system.startApi();
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
  });

  afterAll(async () => {
    try {
      await system?.stop();
      // En vanlig stopp tar bort nødoppryddingene den selv registrerte (tmp-mappen og databasen): ingenting står igjen å kjøre ved avslutning.
      expect(hardExitCleanupCount(), "nødoppryddinger som står igjen etter stopp").toBe(cleanupsBefore);
    } finally {
      flow.assertObligations();
    }
  });

  /** En hjelpeprosess under den ekte preloaden (egen prosessgruppe, egne logger), kun infra-env. */
  async function spawnProbe(name: string, script: string, phrase: string): Promise<ManagedProcess> {
    return system.procs.spawn({ name, service: "api", entry: script, entryPath: join(SUPPORT, script), env: system.db.infraEnv(), cwd: system.tmp, readiness: { phrase } });
  }

  flow.step("ren kontroll: en uberørt kjøring har ingen feillinjer, ingen egress, ingen hemmeligheter og ingen isolasjonsbrudd", async () => {
    expect(api.proc.alive()).toBe(true);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.checked.length).toBeGreaterThanOrEqual(100);
    for (const table of ["memory_spaces", "person_tenants", "tenants"]) expect(report.populated, `${table} har rader for begge tenantene`).toContain(table);
    // `proven` er de tabellene der begge tenantene ser egne rader (kontrollen er ikke tom); `blind` er resten av de kontrollerte (tomme eller usynlige for proben).
    // De er disjunkte, gir til sammen `checked`, og ingen bevist tabell er tom.
    for (const table of ["memory_spaces", "person_tenants", "tenants"]) expect(report.proven, `${table} er bevist i begge retninger`).toContain(table);
    expect(report.proven.filter((table) => report.blind.includes(table))).toEqual([]);
    expect([...report.proven, ...report.blind].sort()).toEqual([...report.checked].sort());
    expect(report.proven.filter((table) => !report.populated.includes(table))).toEqual([]);
    // `populated` er ikke «alt»: de fleste tabellene er tomme i en uberørt kjøring, og det er nettopp det `blind` sier ærlig.
    expect(report.populated.length).toBeLessThan(report.checked.length);
    // Med én tenant finnes det ingenting å lekke mellom: ingenting er bevist.
    const single = await system.rows.isolationReport([owner.tenantId]);
    expect(single.proven).toEqual([]);
    expect(single.blind).toEqual(single.checked);
    expect(await system.scanLogs()).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });

  flow.negative("hemmelighetene harnessen selv lager (databasepassord, billett, enhetsnøkkel, grant) er kanarier: en annen logg feller dem, CLI-ens egen (billetten) gjør det ikke, og de ekte loggene er rene", async () => {
    // FØR noen av stegene under forgifter loggene med vilje (et av dem registrerer en kanari som ER i api-loggen).
    const canaryRules = (source: string, text: string): string[] => system.scanner.scanText(source, text).map((finding) => finding.rule).filter((rule) => rule.startsWith("canary:"));
    expect(system.scanner.canaryNames()).toContain("db_runtime_password");
    expect(canaryRules("/x/logs/api.log", `lekket ${system.db.runtimePassword}`)).toEqual(["canary:db_runtime_password"]);

    const ticket = await system.db.issueEnrollmentTicket({ tenantId: owner.tenantId, personId: owner.personId, deviceId: "dev-selfcheck-ticket", kind: "api_client" });
    expect(canaryRules("/x/logs/api.log", `lekket ${ticket}`)).toEqual(["canary:enrollment_ticket:dev-selfcheck-ticket"]);
    expect(canaryRules("/x/logs/enroll-ticket-99.log", `vist for eieren ${ticket}`), "CLI-en som viser billetten er det eneste unntaket").toEqual([]);

    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-selfcheck" });
    const keyBody = device.key.privateKey.export({ type: "pkcs8", format: "pem" }).toString().split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join("");
    expect(keyBody.length).toBeGreaterThan(40);
    expect(canaryRules("/x/logs/worker.log", `lekket ${keyBody}`)).toEqual(["canary:device_key:dev-selfcheck"]);
    const grant = await device.authorize();
    expect(canaryRules("/x/logs/api.log", `lekket ${grant}`)).toEqual(["canary:grant:dev-selfcheck:1"]);

    // De ekte loggene (api, worker og CLI-ene som viste billettene) har ingen av dem.
    expect(await system.scanLogs()).toEqual([]);
  });

  flow.negative("startupFailures finner feillinjer i en EKTE prosesslogg, uansett kanal og navn, og en tillatelse virker kun etter regel", async () => {
    await spawnProbe("failer", "failure-lines-probe.mjs", "FAILURE_PROBE_READY");
    const failures = await system.startupFailures();
    const mine = failures.filter((line) => line.startsWith("failer: "));
    expect(mine.some((line) => line.includes('"zz_probe_failed"')), "stdout, mønsteret _failed").toBe(true);
    expect(mine.some((line) => line.includes('"drain_error"')), "stderr, suffikset _error (Q01: en brutt kø som bare logger drain_error)").toBe(true);
    expect(mine.some((line) => line.includes('"zz_unlisted_message"')), "stderr uten feilsuffiks: alt på stderr som ikke er tillatt er en feil").toBe(true);
    expect(mine.some((line) => line.includes("at fakeFrame")), "tekst som ikke er JSON på stderr").toBe(true);
    expect(mine.some((line) => line.includes('"zz_info_line"')), "en infolinje på stdout er ikke en feil").toBe(false);
    expect(mine.some((line) => line.includes("ev0_constitution_boot")), "profilens faste, smale tillatelse").toBe(false);
    expect(failures.filter((line) => !line.startsWith("failer: ")), "api-en er fortsatt ren").toEqual([]);

    expect(() => system.allowStderr({ msg: "zz_unlisted_message", reason: "kort" })).toThrow(/stderr_allow_needs_reason/);
    expect(() => system.allowStderr({ msg: " ", reason: "en lang nok begrunnelse for en tom melding" })).toThrow(/stderr_allow_needs_msg/);
    // Grensen: elleve tegn er for kort, blanke tegn teller ikke, tolv er nok.
    expect(() => system.allowStderr({ msg: "zz_boundary_message", reason: "x".repeat(11) })).toThrow(/stderr_allow_needs_reason/);
    expect(() => system.allowStderr({ msg: "zz_boundary_message", reason: " ".repeat(20) })).toThrow(/stderr_allow_needs_reason/);
    system.allowStderr({ msg: "zz_boundary_message", reason: "x".repeat(12) });
    system.allowStderr({ msg: "zz_unlisted_message", reason: "selvkontrollens egen prosess skriver denne linjen med vilje" });
    const afterFirst = (await system.startupFailures()).filter((line) => line.startsWith("failer: "));
    expect(afterFirst.some((line) => line.includes('"zz_unlisted_message"'))).toBe(false);
    expect(afterFirst.some((line) => line.includes('"drain_error"'))).toBe(true);

    system.allowStderr({ msg: "drain_error", match: { error: "noe-helt-annet" }, reason: "en regel med et annet felt skal ikke tillate denne linjen" });
    expect((await system.startupFailures()).some((line) => line.includes('"drain_error"')), "match-feltet må være likt").toBe(true);
    system.allowStderr({ msg: "drain_error", match: { error: "synthetic" }, reason: "selvkontrollens egen prosess skriver denne linjen med vilje" });
    const afterSecond = (await system.startupFailures()).filter((line) => line.startsWith("failer: "));
    expect(afterSecond.some((line) => line.includes('"drain_error"'))).toBe(false);
    expect(afterSecond.some((line) => line.includes('"zz_probe_failed"')), "en melding uten tillatelse blir stående").toBe(true);
  });

  flow.negative("en kjent hemmelighet (kanari) i en ekte prosesslogg feller scanLogs og assertClean", async () => {
    // «jarvis-api listening» står i den ekte api-loggen: som kanari er den en kjent hemmelighet som aldri skal stå i en logg.
    system.scanner.addCanary("zz_canary", "jarvis-api listening");
    const findings = await system.scanLogs();
    const hit = findings.find((finding) => finding.rule === "canary:zz_canary" && finding.source.endsWith("api.log"));
    expect(hit, JSON.stringify(findings)).toBeDefined();
    expect(hit?.count).toBeGreaterThan(0);
    await expect(system.assertClean()).rejects.toThrow(/hemmeligheter i prosesslogger:[\s\S]*canary:zz_canary/);
  });

  flow.negative("en ekte prosess som prøver utgående trafikk: egress-fil, collectEgress og assertClean feiler (blokkert OG logget, ikke probe)", async () => {
    const rogue = await spawnProbe("rogue", "rogue-egress-probe.mjs", "ROGUE_ATTEMPTED");
    const logged = readFileSync(rogue.egressFile, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; proc?: string; via?: string; host?: string; probe?: boolean });
    // Tre ekte forsøk: sokkel og fetch fra hovedtråden og en sokkel fra en worker-tråd (`<navn>#t<id>`; ingen IPC-kanal, hendelsen står bare i filen).
    expect(
      logged
        .filter((event) => event.type === "egress_blocked" && event.probe !== true)
        .map((event) => `${event.proc}:${event.via}:${event.host}`)
        .sort()
    ).toEqual(["rogue@1#t1:net:192.0.2.251", "rogue@1:fetch:rogue-selfcheck.invalid", "rogue@1:net:192.0.2.250"]);
    // Sluttkontrollen må vise ALLE tre, også tråd-hendelsen som bare filinnhentingen (collectEgress) kan gi den.
    const failure = await system.assertClean().then(
      () => undefined,
      (error: unknown) => String((error as Error).message)
    );
    expect(failure, "assertClean skulle ha feilet").toBeDefined();
    expect(failure).toMatch(/uventet utgående trafikk \(3\)/);
    for (const line of ["rogue@1 net 192.0.2.250:9", "rogue@1 fetch rogue-selfcheck.invalid", "rogue@1#t1 net 192.0.2.251:9"]) expect(failure, line).toContain(line);
  });

  flow.negative("assertClean feiler også på egress rapportert direkte til FakeWorld (limet System -> assertCleanState)", async () => {
    system.world.reportEgress({ proc: "zz@1", seq: 1, type: "egress_blocked", via: "net", host: "zz-control.invalid", port: 1 });
    await expect(system.assertClean()).rejects.toThrow(/uventet utgående trafikk \(4\)[\s\S]*zz@1 net zz-control\.invalid:1/);
  });

  flow.tenantProbe("isolationReport feller en bevisst brutt policy: en åpen lesepolicy gjør at hver tenant ser den andres rader", async () => {
    await system.db.adminPool.query("CREATE POLICY zz_selfcheck_open ON memory_spaces FOR SELECT USING (true)");
    try {
      const broken = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
      expect(broken.violations.some((violation) => violation.startsWith(`memory_spaces: sett som ${owner.tenantId} kom`) && violation.endsWith(`fra ${tenantB.tenantId}`))).toBe(true);
      expect(broken.violations.some((violation) => violation.startsWith(`memory_spaces: sett som ${tenantB.tenantId} kom`) && violation.endsWith(`fra ${owner.tenantId}`))).toBe(true);
      expect(broken.violations.every((violation) => violation.startsWith("memory_spaces:")), "kun den brutte tabellen er et brudd").toBe(true);
      // En tabell med brudd er aldri bevist (blind), selv om begge tenantene har rader der; den ellers like fulle tabellen `tenants` er det fortsatt.
      expect(broken.proven).not.toContain("memory_spaces");
      expect(broken.blind).toContain("memory_spaces");
      expect(broken.proven).toContain("tenants");
      // Positiv kontroll for «blind»: eieren har meldt inn en enhet og en billett i et tidligere steg, tenant B har ingen. Tabellene har rader (kontrollen er
      // ikke tom), men kun for den ene tenanten, så isolasjonen er ikke bevist i begge retninger.
      for (const table of ["devices", "device_enrollment_tickets"]) {
        expect(broken.populated, `${table} har rader (eierens enhet og billett)`).toContain(table);
        expect(broken.proven, `${table} har rader for kun én tenant`).not.toContain(table);
        expect(broken.blind).toContain(table);
      }
    } finally {
      await system.db.adminPool.query("DROP POLICY zz_selfcheck_open ON memory_spaces");
    }
  });

  flow.negative("en prosess som dør stille (SIGKILL av en ekte worker midt i flyten, SIGTERM utenfra, død før restart) gir en funnet feil, men aldri en prosess harnessen selv stoppet", async () => {
    const exits = async (name: string): Promise<string[]> => (await system.startupFailures()).filter((line) => line.startsWith(`${name}: process_exited_unexpectedly`));
    // 1. Den ekte worker-prosessen: ren mens den lever, og en stille SIGKILL-død er IKKE en feillinje i noen logg (kun `exitInfo`), men skal feile sluttkontrollen.
    const worker = await system.startWorker();
    expect(await exits("worker"), "en levende worker er ren").toEqual([]);
    expect(worker.exitInfo()).toBeUndefined();
    process.kill(worker.pid as number, "SIGKILL");
    expect(await worker.waitForExit(15_000)).toEqual({ code: null, signal: "SIGKILL" });
    expect(await exits("worker")).toEqual(["worker: process_exited_unexpectedly code=null signal=SIGKILL"]);
    expect((await system.startupFailures()).filter((line) => line.startsWith("worker: ") && !line.includes("process_exited_unexpectedly")), "ingen logglinje forklarer døden").toEqual([]);
    // 2. Tillatelsen krever en årsak og en kjent prosess, og gjelder kun den navngitte prosessen.
    const victimA = await spawnProbe("victim-a", "idle-probe.mjs", "IDLE_PROBE_READY");
    const victimB = await spawnProbe("victim-b", "idle-probe.mjs", "IDLE_PROBE_READY");
    process.kill(victimA.pid as number, "SIGTERM");
    process.kill(victimB.pid as number, "SIGKILL");
    await Promise.all([victimA.waitForExit(15_000), victimB.waitForExit(15_000)]);
    expect((await exits("victim-a"))[0]).toMatch(/^victim-a: process_exited_unexpectedly code=.* signal=SIGTERM$/);
    expect(await exits("victim-b")).toEqual(["victim-b: process_exited_unexpectedly code=null signal=SIGKILL"]);
    expect(() => system.allowProcessExit("worker", "kort")).toThrow(/process_exit_allow_needs_reason/);
    expect(() => system.allowProcessExit("worker", " ".repeat(30))).toThrow(/process_exit_allow_needs_reason/);
    expect(() => system.allowProcessExit("finnes-ikke", "en lang nok begrunnelse for en ukjent prosess")).toThrow(/process_unknown:finnes-ikke/);
    system.allowProcessExit("worker", "selvkontrollen dreper workeren med vilje for å vise at dødsfallet ble funnet");
    expect(await exits("worker"), "tillatt per navn").toEqual([]);
    expect(await exits("victim-a"), "en annen prosess er ikke tillatt").toHaveLength(1);
    // 3. Død først, restart etterpå: dødsfallet i første generasjon forsvinner ikke fordi prosessen kom opp igjen.
    await victimB.restart();
    expect(victimB.alive()).toBe(true);
    expect(await exits("victim-b"), "første generasjons død er fortsatt funnet").toEqual(["victim-b: process_exited_unexpectedly code=null signal=SIGKILL"]);
    // 4. Det harnessen selv stopper (stop(), også etter restart) er aldri en stille død.
    const polite = await spawnProbe("polite", "idle-probe.mjs", "IDLE_PROBE_READY");
    await polite.stop();
    expect(polite.exitInfo()?.signal).toBe("SIGTERM");
    await victimB.stop();
    expect(await exits("polite")).toEqual([]);
    expect(await exits("victim-b"), "stop() av andre generasjon legger ikke til noe").toHaveLength(1);
    expect(await exits("api"), "api-en lever og er urørt").toEqual([]);
    // En engangs-CLI som avsluttet med kode 0 (enroll/migrate) er ferdig, ikke død.
    expect((await system.startupFailures()).filter((line) => /^(migrate|enroll)-/.test(line))).toEqual([]);
  });

  flow.negative("allowRefusedCli gjelder kun eier-CLI-er: en api- eller prosessfeil kan aldri skjules med den, og tillatelsen krever en årsak", async () => {
    const reason = "selvkontrollen kjører eier-CLI-en uten argumenter med vilje";
    const before = new Set(system.procs.list().map((p) => p.spec.name));
    await expect(system.db.runAdminCli({ entry: "device-trust-main.ts", args: [] })).rejects.toThrow(/cli_failed:device-trust-main\.ts:exit=/);
    const cli = system.procs.list().find((p) => !before.has(p.spec.name)) as ManagedProcess;
    const failuresOf = async (name: string): Promise<string[]> => (await system.startupFailures()).filter((line) => line.startsWith(`${name}: `));
    expect(await failuresOf(cli.spec.name), "uten tillatelse er avslaget en funnet feil").not.toEqual([]);
    // `api`, en hjelpeprosess (tjenesten api) og ukjente navn avvises, og et avvist kall tillater ingenting.
    for (const name of ["api", "failer"]) expect(() => system.allowRefusedCli(name, reason)).toThrow(`cli_refusal_allow_only_for_cli:${name}`);
    expect(() => system.allowRefusedCli("finnes-ikke", reason)).toThrow(/process_unknown:finnes-ikke/);
    expect(() => system.allowRefusedCli(cli.spec.name, "kort")).toThrow(/cli_refusal_allow_needs_reason/);
    expect(await failuresOf(cli.spec.name)).not.toEqual([]);
    expect((await failuresOf("failer")).length, "hjelpeprosessens feil står fortsatt").toBeGreaterThan(0);
    system.allowRefusedCli(cli.spec.name, reason);
    expect(await failuresOf(cli.spec.name)).toEqual([]);
  });

  flow.negative("hard avslutning: SIGTERM mot en testløper midt i en kjøring (ekte Postgres + api) etterlater ingen api-gruppe, ingen Postgres, ingen datamappe og ingen tmp-mappe", async () => {
    interface Ready {
      readonly tmp: string;
      readonly pgDir: string;
      readonly postmaster: number;
      readonly api: number;
    }
    const alive = (pid: number): boolean => {
      const entry = readProc(pid);
      return entry !== undefined && entry.state !== "Z";
    };
    const driver = spawn(process.execPath, [...NODE_FLAGS, join(SUPPORT, "system-driver.ts")], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    driver.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    driver.stderr?.on("data", (d: Buffer) => (err += d.toString("utf8")));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => driver.once("exit", (code, signal) => done({ code, signal })));
    let ready: Ready | undefined;
    try {
      // initdb og migreringen skriver også til stdout: klarmeldingen er den ene linjen som er JSON med `ready`.
      const readyLine = (): Ready | undefined => {
        const line = out.split("\n").find((candidate) => candidate.startsWith('{"ready":true'));
        return line === undefined ? undefined : (JSON.parse(line) as Ready);
      };
      ready = await until("system_driver_ready", readyLine, 240_000, 200).catch((error: Error) => {
        throw new Error(`${error.message}\n${err.slice(-1500)}`);
      });
      expect(existsSync(ready.tmp), "tmp finnes mens kjøringen pågår").toBe(true);
      expect(existsSync(ready.pgDir), "datamappen finnes mens kjøringen pågår").toBe(true);
      expect(alive(ready.api) && alive(ready.postmaster), "api og postmaster lever mens kjøringen pågår").toBe(true);
      expect(cmdlineOf(ready.postmaster)?.includes(ready.pgDir), "postmasteren kjører mot nettopp denne datamappen").toBe(true);
      driver.kill("SIGTERM");
      expect(await exit, `driveren avsluttet ikke selv: ${err.slice(-500)}`).toEqual({ code: 143, signal: null });
      const target = ready;
      await until("everything_gone", () => (!alive(target.api) && !alive(target.postmaster) && !existsSync(target.pgDir) && !existsSync(target.tmp) ? true : undefined), 30_000, 100);
    } finally {
      driver.kill("SIGKILL");
      if (ready !== undefined) {
        // Rydding kun hvis testen feilet over: nummeret må fortsatt være våre prosesser (api-inngangen eller postgres mot denne datamappen).
        for (const pid of [ready.api, ready.postmaster]) {
          const args = cmdlineOf(pid);
          if (args === undefined || !args.some((arg) => arg === ready?.pgDir || arg.endsWith("main.ts"))) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // allerede borte
          }
        }
      }
    }
  });
});

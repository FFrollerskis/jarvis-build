/**
 * WP-EV8 del b: de rene byggeklossene i utføreren (hash av oppsettet, argumenter, årsakskoder, off-site-status, tilstandsmappen). Selve flyten testes i `release-exec-flow.test.mjs`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROLLBACK_REASONS as REGISTER_REASONS } from "../../../modules/self-modification/src/evolution/release-register.ts";
import { referencedRepoPaths } from "../lib/compose-guard.mjs";
import { canonicalConfig, configHash, offsiteStatus, servicesOf } from "../lib/engine.mjs";
import { createGit } from "../lib/git.mjs";
import { jsonLine, refusalCodes } from "../lib/register.mjs";
import { assertOutside, createState, UNFINISHED_PHASES } from "../lib/state.mjs";
import { parseArgs, ROLLBACK_REASONS } from "../release-exec.mjs";

const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ev8b-units-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("konfig-hash", () => {
  const config = { name: "p", services: { b: { environment: { Z: "1", A: "2" }, volumes: ["/srv/x/repo/data:/data"] }, a: { image: "i" } } };

  it("er uavhengig av nøkkelrekkefølge og av hvor commiten er eksportert", () => {
    const reordered = { services: { a: { image: "i" }, b: { volumes: ["/tmp/other/data:/data"], environment: { A: "2", Z: "1" } } }, name: "p" };
    expect(configHash(canonicalConfig(config, "/srv/x/repo"), "salt")).toBe(configHash(canonicalConfig(reordered, "/tmp/other"), "salt"));
    expect(canonicalConfig(config, "/srv/x/repo").services.b.volumes).toEqual(["<root>/data:/data"]);
  });

  it("endres av en annen verdi og en annen salt, og er alltid 64 hex-tegn uten verdiene i klartekst", () => {
    const hash = configHash(canonicalConfig(config, "/srv/x/repo"), "salt");
    const changed = JSON.parse(JSON.stringify(config));
    changed.services.b.environment.Z = "3";
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(configHash(canonicalConfig(changed, "/srv/x/repo"), "salt")).not.toBe(hash);
    expect(configHash(canonicalConfig(config, "/srv/x/repo"), "annen-salt")).not.toBe(hash);
  });

  it("skiller bygde, langtkjørende og øvrige tjenester; image-navnet følger prosjektet når compose ikke navngir det", () => {
    const services = servicesOf({
      name: "jarvis",
      services: { migrate: { build: {}, restart: "no" }, api: { build: {}, restart: "unless-stopped" }, tool: { build: {} }, postgres: { image: "pg", restart: "always" }, named: { build: {}, restart: "always", image: "reg/x" } }
    });
    expect(services.built).toEqual(["api", "migrate", "named", "tool"]);
    expect(services.longRunning).toEqual(["api", "named"]);
    expect(services.image("api")).toBe("jarvis-api");
    expect(services.image("named")).toBe("reg/x");
  });
});

describe("argumenter", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("godtar de fem kommandoene og gjentatte compose-filer", () => {
    expect(parseArgs(["status"]).command).toBe("status");
    expect(parseArgs(["discard-pending", "--release", ID, "--apply", "--confirm", "tenant-x"]).switches).toEqual(new Set(["apply"]));
    expect(parseArgs(["baseline", "--apply", "--confirm", "tenant-x", "--manual-baseline"]).switches).toEqual(new Set(["apply", "manual-baseline"]));
    expect(parseArgs(["deploy", "--release", ID, "--stage", "full", "--compose-file", "a.yml", "--compose-file", "b.yml"]).composeFiles).toEqual(["a.yml", "b.yml"]);
    expect(parseArgs(["rollback", "--reason", "security_alarm"]).flags.get("reason")).toBe("security_alarm");
  });

  it.each([
    [[]],
    [["slett"]],
    [["status", "--apply"]],
    [["status", "--confirm", "tenant-x"]],
    [["deploy", "--stage", "canary"]],
    [["deploy", "--release", ID]],
    [["deploy", "--release", "ikke-en-uuid", "--stage", "canary"]],
    [["deploy", "--release", ID, "--stage", "shadow"]],
    [["deploy", "--release", ID, "--stage", "canary", "--apply"]],
    [["deploy", "--release", ID, "--release", ID, "--stage", "canary"]],
    [["rollback", "--reason", "fordi"]],
    [["rollback", "--apply", "--confirm", "tenant x; rm -rf /"]],
    [["rollback", "--apply", "--confirm", "--repo"]],
    [["rollback", "ekstra"]],
    [["discard-pending"]],
    [["discard-pending", "--release", ID, "--apply"]],
    [["discard-pending", "--release", ID, "--reason", "owner_decision"]],
    [["discard-pending", "--release", ID, "--stage", "canary"]]
  ])("avviser %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });

  it("den lukkede listen over rollback-årsaker er nøyaktig registerets", () => {
    expect([...ROLLBACK_REASONS]).toEqual([...REGISTER_REASONS]);
  });
});

describe("svar fra registeret", () => {
  it("henter kun lukkede årsakskoder fra stderr (aldri fritekst, verdier eller stier)", () => {
    expect(refusalCodes("noe\navslått: kill_switch_active, freeze:constitution_unverified\n")).toEqual(["kill_switch_active", "freeze:constitution_unverified"]);
    expect(refusalCodes("utgivelsesplanet er av (x): release_plane_off\n")).toEqual(["release_plane_off"]);
    expect(refusalCodes("feil: Error (passord=hunter2 /home/x)\navslått: HEMMELIG verdi med mellomrom\n")).toEqual([]);
  });

  it("tar den SISTE JSON-linjen med riktig `msg` og ignorerer støy", () => {
    const stdout = `migrate_effective_db_user=x\n{"msg":"release_lkg","n":1}\n{ikke json\n{"msg":"annet"}\n{"msg":"release_lkg","n":2}\n`;
    expect(jsonLine(stdout, "release_lkg")).toMatchObject({ n: 2 });
    expect(jsonLine(stdout, "mangler")).toBeNull();
  });
});

describe("filer oppsettet viser til", () => {
  it("bind-kilder gjenkjennes både relativt og som absolutte stier under repoet (slik compose rendrer dem)", () => {
    const service = (source) => ({ services: { api: { volumes: [{ type: "bind", source, target: "/x" }] } } });
    expect(referencedRepoPaths(service("../../config/local/app.conf"), "infra/local")).toEqual(["config/local/app.conf"]);
    expect(referencedRepoPaths(service("<root>/config/local/app.conf"), "infra/local")).toEqual(["config/local/app.conf"]);
    expect(referencedRepoPaths(service("/utenfor/repoet"), "infra/local")).toEqual([]);
    expect(referencedRepoPaths({ services: { api: { volumes: [{ type: "volume", source: "data", target: "/x" }] } } }, "infra/local")).toEqual([]);
  });
});

describe("off-site-status", () => {
  const envFile = (text) => {
    const path = join(temp(), ".env");
    writeFileSync(path, text);
    return path;
  };

  it("uten valg: OFFSITE_NOT_CONFIGURED; kommenterte linjer teller ikke", () => {
    expect(offsiteStatus(envFile("# JARVIS_BACKUP_OFFSITE_LOCAL_DIR=/mnt/x\nANNET=1\n"), {})).toBe("OFFSITE_NOT_CONFIGURED");
    expect(offsiteStatus(join(temp(), "finnes-ikke"), {})).toBe("OFFSITE_NOT_CONFIGURED");
  });

  it("navngir adapteren uten å røpe verdien; prosessmiljøet vinner over env-filen; sitater og kommentarer håndteres som i compose", () => {
    const file = envFile('JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE="fjern:hemmelig-sti"   \n');
    expect(offsiteStatus(file, {})).toBe("OFFSITE_CONFIGURED (rclone)");
    expect(offsiteStatus(envFile("JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE=fjern:sti # min disk\n"), {})).toBe("OFFSITE_CONFIGURED (rclone)");
    expect(offsiteStatus(file, { JARVIS_BACKUP_OFFSITE_RCLONE_REMOTE: "" })).toBe("OFFSITE_NOT_CONFIGURED");
    expect(offsiteStatus(envFile("JARVIS_BACKUP_OFFSITE_LOCAL_DIR=relativ/sti\n"), {})).toBe("OFFSITE_CONFIG_INVALID");
  });
});

describe("tilstandsmappen", () => {
  it("kan aldri ligge inne i repoet, heller ikke via en symlenke", () => {
    const repo = temp();
    const outside = temp();
    symlinkSync(repo, join(outside, "lenke"));
    expect(() => assertOutside(repo, repo)).toThrow("state_dir_inside_repo");
    expect(() => assertOutside(join(repo, "var", "state"), repo)).toThrow("state_dir_inside_repo");
    expect(() => assertOutside(join(outside, "lenke", "state"), repo)).toThrow("state_dir_inside_repo");
    expect(() => assertOutside(join(outside, "state"), repo)).not.toThrow();
  });

  it.skipIf(process.platform === "win32")("mappen er privat (også en som fantes fra før), og salten kan bare leses av eieren", () => {
    const dir = join(temp(), "state");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const state = createState({ dir });
    state.ensure();
    state.salt();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "salt")).mode & 0o777).toBe(0o600);
  });

  it("lkg.json beholder tidligere LKG-er (nyeste først, uten duplikat) og en ødelagt fil gir tydelig feil", () => {
    const dir = temp();
    const state = createState({ dir });
    for (const sha of ["a", "b", "c", "b"]) state.writeLkg({ git_sha: sha });
    expect(state.lkg().current.git_sha).toBe("b");
    expect(state.lkg().previous.map((entry) => entry.git_sha)).toEqual(["c", "a"]);
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "lkg.json"), "{halv");
    expect(() => state.lkg()).toThrow("local_lkg_unreadable");
    writeFileSync(join(dir, "journal.json"), '{"version":2}');
    expect(() => state.journal()).toThrow("journal_unreadable");
    // Neste skriving tar historikken fra reservekopien, ikke fra den ødelagte filen.
    state.writeLkg({ git_sha: "d" });
    expect(state.lkg().previous.map((entry) => entry.git_sha)).toEqual(["b", "c", "a"]);
  });

  it("running.json: mislykkes skrivingen, fjernes den gamle (ukjent er tryggere enn feil); pending-filen må ha en liste", () => {
    const dir = temp();
    const state = createState({ dir });
    state.writeRunning({ source: "deploy", release_id: "r", git_sha: "a", images: { api: "sha256:1" }, tenant: "t" });
    expect(state.running().git_sha).toBe("a");
    expect(() => state.writeRunning({ source: "deploy", release_id: "r", git_sha: "b", images: { api: 1n }, tenant: "t" })).toThrow();
    expect(state.running()).toBeNull();

    expect(state.pending()).toEqual([]);
    writeFileSync(join(dir, "pending-rollback.json"), '{"version":1}');
    expect(() => state.pending()).toThrow("pending_rollback_unreadable");
  });

  it("en tilstandsmappe som ikke kan lages gir en tydelig kode, ikke en intern feil", () => {
    const dir = temp();
    writeFileSync(join(dir, "fil"), "x");
    expect(() => createState({ dir: join(dir, "fil", "state") }).ensure()).toThrow("state_dir_unwritable");
  });

  it("fasene der noe KAN være byttet, er nøyaktig disse", () => {
    expect(UNFINISHED_PHASES).toEqual(["migrating", "switching", "verifying", "recording", "rolling_back", "rollback_failed"]);
  });
});

describe.skipIf(process.platform === "win32")("git-eksporten av en commit", () => {
  function repository() {
    const repo = temp();
    const git = (args, input) => execFileSync("git", ["-C", repo, "-c", "user.name=ev8b-test", "-c", "user.email=ev8b@example.invalid", "-c", "commit.gpgsign=false", ...args], { input, encoding: "utf8" }).trim();
    git(["init", "-q"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(["add", "a.txt"]);
    git(["commit", "-q", "-m", "a"]);
    return { repo, git };
  }

  it("nekter symlenker, submoduler og tre-oppføringer som peker ut av mappen, og skriver ingenting utenfor", async () => {
    const { repo, git } = repository();
    const clean = git(["rev-parse", "HEAD"]);
    symlinkSync("a.txt", join(repo, "lenke"));
    git(["add", "lenke"]);
    git(["commit", "-q", "-m", "lenke"]);
    const withLink = git(["rev-parse", "HEAD"]);
    git(["rm", "-q", "lenke"]);
    git(["update-index", "--add", "--cacheinfo", `160000,${clean},submodul`]);
    git(["commit", "-q", "-m", "gitlink"]);
    const withSubmodule = git(["rev-parse", "HEAD"]);
    const blob = git(["hash-object", "-w", "--stdin"], "ut\n");
    const inner = git(["mktree", "--missing"], `100644 blob ${blob}\tutenfor.txt\n`);
    const escaping = git(["commit-tree", git(["mktree", "--missing"], `040000 tree ${inner}\t..\n`), "-m", "ut av mappen"]);

    const base = temp();
    for (const [label, sha] of [["symlenke", withLink], ["submodul", withSubmodule], ["ut-av-mappen", escaping]]) {
      await expect(createGit({ repo }).exportTree(sha, join(base, label)), label).rejects.toMatchObject({ code: "tree_entry_unsupported" });
    }
    expect(existsSync(join(base, "utenfor.txt"))).toBe(false);
    await createGit({ repo }).exportTree(clean, join(base, "ren"));
    expect(readFileSync(join(base, "ren", "a.txt"), "utf8")).toBe("a\n");
  });
});

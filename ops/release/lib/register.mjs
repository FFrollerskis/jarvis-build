/**
 * WP-EV8 del b: utførerens eneste vei til registeret og migratoren, via `migrate`-tjenesten (samme vei som `ops/nas/release.sh`). Register-kallene kjøres med det BETRODDE oppsettet (siste kjente
 * gode image og compose-fil), aldri med kandidaten: kandidaten kan dermed ikke svekke sin egen port. Utdata tolkes kun: det skrives aldri ut rått, og bare lukkede årsakskoder hentes fra stderr.
 */
export class RegisterError extends Error {
  constructor(code, reasons = []) {
    super(code);
    this.name = "RegisterError";
    this.code = code;
    this.reasons = reasons;
  }
}

const NODE_TS = ["node", "--experimental-transform-types"];
export const RELEASE_ENTRY = "apps/api/src/release-main.ts";
export const MIGRATE_ENTRY = "apps/api/src/migrate-main.ts";

const CODE = /^[a-z][a-z0-9_:/.-]{0,119}$/;

/** Årsakskodene CLI-en skriver til stderr (`avslått: a, b`, `...: release_plane_off`). Alt annet forkastes. */
export function refusalCodes(stderr) {
  const codes = [];
  for (const line of String(stderr).split("\n")) {
    const refused = /^avslått: (.+)$/.exec(line.trim());
    const tail = /: ((?:release|runtime)_[a-z0-9_]+)$/.exec(line.trim());
    for (const part of refused ? refused[1].split(", ") : tail ? [tail[1]] : []) if (CODE.test(part) && !codes.includes(part)) codes.push(part);
  }
  return codes;
}

/** Siste JSON-linje med `msg` lik den ventede, ellers null. */
export function jsonLine(stdout, msg) {
  const lines = String(stdout).split("\n").reverse();
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const value = JSON.parse(text);
      if (value?.msg === msg) return value;
    } catch {
      // ikke JSON: neste linje
    }
  }
  return null;
}

export function createRegister({ docker, trusted }) {
  const release = async (args, options = {}) => {
    const result = await docker.runOneShot(trusted(), "migrate", [...NODE_TS, RELEASE_ENTRY, ...args], options);
    if (result.timedOut) throw new RegisterError("register_timeout");
    return result;
  };
  const expectJson = (result, msg, codes = [0]) => {
    const value = jsonLine(result.stdout, msg);
    if (!codes.includes(result.code) || value === null) {
      const reasons = refusalCodes(result.stderr);
      throw new RegisterError(result.code === 2 ? "register_cli_usage" : reasons.length > 0 ? "register_refused" : "register_unavailable", reasons);
    }
    return value;
  };
  const ok = (result, code) => {
    if (result.code !== 0) throw new RegisterError(code, refusalCodes(result.stderr));
  };

  return {
    /**
     * Siste kjente gode utgivelse (med `releaseId`: den som ikke er utgivelsens egen commit). Med `confirm` stopper CLI-en en feil tenant-id før noe leses, og kun den lukkede koden for det blir `confirm_mismatch`:
     * exit 2 betyr også ugyldig flagg eller et eldre LKG-image uten kommandoen, og da må rollback kunne bruke den lokale kopien (som selv kontrollerer `--confirm`).
     */
    async lkg(releaseId, confirm) {
      const result = await release(["lkg", ...(releaseId ? ["--release", releaseId] : []), ...(confirm ? ["--confirm", confirm] : [])]);
      if (confirm && refusalCodes(result.stderr).includes("release_confirm_mismatch")) throw new RegisterError("confirm_mismatch");
      return expectJson(result, "release_lkg");
    },
    /** `change`: `{ diff, lkg }` - rå git-diff LKG..HEAD og LKG-commiten den gjelder (porten klassifiserer innholdet og krever samme LKG). */
    async preflight(releaseId, stage, confirm, change) {
      const args = ["preflight", "--release", releaseId, "--stage", stage, "--diff-stdin", "--expect-lkg", change.lkg, ...(confirm ? ["--confirm", confirm] : [])];
      return expectJson(await release(args, { input: change.diff }), "release_preflight", [0, 3]);
    },
    /** Skriv-før-handling: porten vurderes og registreres i samme transaksjon. */
    async gatedDeploy(releaseId, stage, confirm, change) {
      const args = ["record", "deploy", "--release", releaseId, "--stage", stage, "--gated", "--diff-stdin", "--expect-lkg", change.lkg, "--confirm", confirm];
      return expectJson(await release(args, { input: change.diff }), "release_deploy_gate", [0, 3]);
    },
    async recordManifest({ sha, releaseId, health, lkg = false, manualBaseline = false, manifest, confirm }) {
      const args = ["record", "manifest", "--sha", sha, ...(releaseId ? ["--release", releaseId] : []), "--health", health, ...(lkg ? ["--lkg"] : []), ...(manualBaseline ? ["--manual-baseline"] : []), "--manifest-stdin", "--confirm", confirm];
      ok(await release(args, { input: JSON.stringify(manifest) }), "record_manifest_failed");
    },
    async recordRollback(releaseId, reason, confirm) {
      ok(await release(["record", "rollback", "--release", releaseId, "--reason", reason, "--confirm", confirm]), "record_rollback_failed");
    },
    /** `migrate-main.ts --plan` (skrivebeskyttet) i det oppgitte oppsettet. */
    async plan(ctx) {
      const result = await docker.runOneShot(ctx, "migrate", [...NODE_TS, MIGRATE_ENTRY, "--plan"]);
      const value = jsonLine(result.stdout, "migration_plan");
      if ((result.code !== 0 && result.code !== 2) || value === null || !Array.isArray(value.pending) || !Array.isArray(value.unknown_applied) || !Array.isArray(value.checksum_mismatches)) {
        throw new RegisterError("migration_plan_unavailable");
      }
      return value;
    }
  };
}

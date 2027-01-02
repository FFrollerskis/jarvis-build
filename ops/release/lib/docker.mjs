import { run as runProcess } from "./exec.mjs";

/**
 * WP-EV8 del b: det utføreren gjør med Docker (via `docker compose` og `docker`). Porten har ingen egne meninger: den kjører kommandoer og returnerer id-er, tilstand og koder.
 *
 * HEMMELIGHETER: `compose config` gir det RENDREDE oppsettet med alle verdiene fra env-filen. Det holdes kun i minnet (til sammenligning og HMAC), skrives aldri ut og lagres aldri;
 * feil fra `config` gjengis aldri (bare en kode). `docker inspect` kalles kun med et smalt format (aldri hele objektet: miljøet i containeren er hemmelig).
 */
export class DockerError extends Error {
  constructor(code) {
    super(code);
    this.name = "DockerError";
    this.code = code;
  }
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
/** Nøyaktig feltene helsevurderingen trenger, `|`-adskilt; så compose sine etiketter for engangskjøring og hvilke compose-filer containeren ble laget med (ikke hemmelige). */
const STATE_FORMAT = '{{.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.RestartCount}}|{{.State.ExitCode}}|{{index .Config.Labels "com.docker.compose.oneoff"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}';

export function createDocker({ envFile, env = process.env, run = runProcess, binary = "docker" }) {
  const docker = async (args, options = {}) => {
    const result = await run(binary, args, { env, timeoutMs: 120_000, ...options });
    if (result.spawnError !== null) throw new DockerError("docker_not_available");
    return result;
  };
  /** `ctx`: compose-filer (i rekkefølge), prosjektnavn (valgfritt ved første lesing) og ekstra miljø. */
  const compose = (ctx, args, options = {}) =>
    docker(["compose", ...ctx.files.flatMap((f) => ["-f", f]), ...(ctx.project ? ["-p", ctx.project] : []), "--env-file", envFile, ...args],
      { ...options, env: { ...env, ...(ctx.env ?? {}), ...(options.env ?? {}) } });

  return {
    /** `interpolate: false`: uttrykkene står igjen (og `env_file` slås ikke inn), så nye vertsvariabler kan oppdages. */
    async config(ctx, { interpolate = true } = {}) {
      const result = await compose(ctx, ["config", ...(interpolate ? [] : ["--no-interpolate"]), "--format", "json"]);
      if (result.code !== 0) throw new DockerError("compose_config_failed");
      try {
        const parsed = JSON.parse(result.stdout.toString("utf8"));
        if (typeof parsed?.name !== "string" || parsed.services === null || typeof parsed.services !== "object") throw new Error("shape");
        return parsed;
      } catch {
        throw new DockerError("compose_config_unreadable");
      }
    },
    /** Bygger imagene (ingenting startes og ingen kjørende tag endres når override-filen gir egne image-navn). Loggen går til eierens terminal. */
    async build(ctx, services, { abortSignal, timeoutMs = 3_600_000 } = {}) {
      const result = await compose(ctx, ["build", ...services], { inherit: true, timeoutMs, abortSignal });
      return { ok: result.code === 0 && !result.timedOut && !result.aborted, aborted: result.aborted, timedOut: result.timedOut };
    },
    async imageId(ref) {
      const result = await docker(["image", "inspect", "--format", "{{.Id}}", ref]);
      const id = result.stdout.toString("utf8").trim();
      return result.code === 0 && IMAGE_ID.test(id) ? id : null;
    },
    async tag(source, target) {
      const result = await docker(["image", "tag", source, target]);
      if (result.code !== 0) throw new DockerError("image_tag_failed");
    },
    async containerIds(ctx, service) {
      const result = await compose(ctx, ["ps", "-a", "-q", service]);
      if (result.code !== 0) throw new DockerError("compose_ps_failed");
      const ids = result.stdout.toString("utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
      if (ids.some((id) => !CONTAINER_ID.test(id))) throw new DockerError("compose_ps_failed");
      return ids;
    },
    async containerState(id) {
      const result = await docker(["inspect", "--format", STATE_FORMAT, id]);
      if (result.code !== 0) return null;
      const [image, status, health, restarts, exitCode, oneoff, ...rest] = result.stdout.toString("utf8").trim().split("|");
      if (!IMAGE_ID.test(image ?? "")) return null;
      const configFiles = rest.join("|").split(",").map((f) => f.trim()).filter((f) => f !== "" && f !== "<no value>");
      return { image, status, health, restarts: Number(restarts), exitCode: Number(exitCode), oneoff: String(oneoff).toLowerCase() === "true", configFiles };
    },
    /** `--force-recreate`: tjenestene startes alltid på nytt med imaget taggen peker på NÅ. `--no-build`: aldri bygging her. */
    async up(ctx, services, { timeoutMs = 900_000 } = {}) {
      const result = await compose(ctx, ["up", "-d", "--no-build", "--no-deps", "--force-recreate", ...services], { inherit: true, timeoutMs });
      return { ok: result.code === 0 && !result.timedOut };
    },
    /** Engangskjøring i en tjeneste (`run --rm --no-deps -T`). Returnerer stdout/stderr til TOLKING (porten skriver dem aldri ut). */
    async runOneShot(ctx, service, command = [], { input, timeoutMs = 600_000 } = {}) {
      const result = await compose(ctx, ["run", "--rm", "--no-deps", "-T", service, ...command], { input, timeoutMs });
      return { code: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr, timedOut: result.timedOut };
    }
  };
}

import { posix } from "node:path";

/**
 * WP-EV8 del b: hva en commit får endre i compose-oppsettet uten å gå manuell vei. TILLATELISTE: på BYGDE tjenester kan bare `environment` endres (slik vanlige utgivelser skrur på flagg). Alle andre felt
 * styrer hva som kjøres, med hvilke rettigheter og ressurser, hvem som nås, hvor loggene går og hvordan helsen vurderes; andre tjenester, nettverk og volumer må være uendret.
 *
 * Utføreren gir funksjonene begge sidene to ganger: rendret med variablene bygg/migrate/up bruker, og uinterpolert (`config --no-interpolate`), der nye vertsvariabler og `env_file` er synlige.
 */
export const CHANGEABLE_SERVICE_KEYS = Object.freeze(["environment"]);
/** Utgivelsesplanet og konstitusjonspinnen i miljøet. */
const RELEASE_PLANE_ENV = /^(?:JARVIS_EV_|JARVIS_CONSTITUTION)/;
/** Variabler som endrer hvilken kode som lastes, hvor trafikken går eller om TLS kontrolleres. */
const LOADER_ENV = /^(?:LD_.*|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|BASH_ENV|ENV|PATH|.*_PROXY)$/i;
/** Utførerens egne imagenavn (betrodd register-image, LKG og kandidat): ingen commit får bruke dem. */
export const RESERVED_IMAGE_PREFIX = "localhost/jarvis-release/";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const unique = (values) => [...new Set(values)].sort();
const keysOf = (...objects) => [...new Set(objects.flatMap((o) => Object.keys(o ?? {})))];
const entriesOf = (config) => Object.entries(config.services ?? {});

/** Alt utenom de byggede tjenestene: andre tjenester, nettverk, volumer osv. (`x-`-felt er løst inn i tjenestene). */
function fixedParts(config) {
  const services = Object.fromEntries(entriesOf(config).filter(([, s]) => s?.build === undefined));
  const top = Object.fromEntries(Object.entries(config).filter(([key]) => key !== "services" && key !== "name" && !key.startsWith("x-")));
  return { services, top };
}

/** `views` = par av [LKG, kandidat] (rendret og uinterpolert). */
export function differingParts(views) {
  const out = [];
  for (const [before, after] of views) {
    const a = fixedParts(before);
    const b = fixedParts(after);
    for (const name of keysOf(a.services, b.services)) if (!same(a.services[name], b.services[name])) out.push(`tjeneste ${name}`);
    for (const key of keysOf(a.top, b.top)) if (!same(a.top[key], b.top[key])) out.push(`seksjonen ${key}`);
  }
  return unique(out);
}

/** Felt i bygde tjenester utenfor tillatelseslisten, og endrede laste-/nettvariabler. */
export function serviceChanges(views, built) {
  const out = [];
  for (const [before, after] of views) {
    for (const name of built) {
      const a = before.services[name] ?? {};
      const b = after.services[name] ?? {};
      for (const key of keysOf(a, b)) if (!CHANGEABLE_SERVICE_KEYS.includes(key) && !same(a[key], b[key])) out.push(`${name}.${key}`);
      for (const key of keysOf(a.environment, b.environment)) if (LOADER_ENV.test(key) && !same(a.environment?.[key], b.environment?.[key])) out.push(`${name}.environment.${key}`);
    }
  }
  return unique(out);
}

/** Endringer i utgivelsesplanets brytere eller konstitusjonspinnen, også når verdien i dag blir den samme. */
export function releasePlaneEnvChanges(views) {
  const out = [];
  for (const [before, after] of views) {
    for (const name of keysOf(before.services, after.services)) {
      const a = before.services[name]?.environment;
      const b = after.services[name]?.environment;
      for (const key of keysOf(a, b)) if (RELEASE_PLANE_ENV.test(key) && !same(a?.[key], b?.[key])) out.push(`${name}.environment.${key}`);
    }
  }
  return unique(out);
}

export function reservedImages(configs) {
  const out = [];
  for (const config of configs) {
    for (const [name, service] of entriesOf(config)) {
      if ([service?.image, ...(service?.build?.tags ?? [])].some((ref) => typeof ref === "string" && ref.includes(RESERVED_IMAGE_PREFIX))) out.push(name);
    }
  }
  return unique(out);
}

/** `$NAVN`/`${…}`-uttrykkene i en streng (`$$` er et vanlig dollartegn). */
function expressions(text) {
  const found = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "$") continue;
    if (text[i + 1] === "$") {
      i += 1;
      continue;
    }
    if (text[i + 1] === "{") {
      let depth = 0;
      let k = i + 1;
      for (; k < text.length; k += 1) {
        if (text[k] === "{") depth += 1;
        else if (text[k] === "}" && (depth -= 1) === 0) break;
      }
      found.push(text.slice(i, k + 1));
      i = k;
      continue;
    }
    const name = /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))?.[0];
    if (name) found.push(name);
  }
  return found;
}

/** Alle vertsvariabler oppsettet avhenger av, som «felt\u0000uttrykk» (listeindekser slås sammen; passthrough uten verdi er også en vertsvariabel). */
function hostVariables(value, path, out) {
  if (Array.isArray(value)) {
    for (const item of value) hostVariables(item, `${path}[]`, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (path === "" && key.startsWith("x-")) continue;
      const field = path === "" ? key : `${path}.${key}`;
      if (item === null && path.endsWith(".environment")) out.add(`${field}\u0000\${${key}}`);
      else hostVariables(item, field, out);
    }
  } else if (typeof value === "string") {
    for (const expression of expressions(value)) out.add(`${path}\u0000${expression}`);
  }
  return out;
}

/** Feltene der kandidaten bruker en vertsvariabel (eller et uttrykk) LKG ikke hadde på samme sted. */
export function newHostVariables(beforeRaw, afterRaw) {
  const before = hostVariables(beforeRaw, "", new Set());
  return unique([...hostVariables(afterRaw, "", new Set())].filter((entry) => !before.has(entry)).map((entry) => entry.split("\u0000")[0]));
}

/** Stien i repoet en verdi i den uinterpolerte rendringen peker på, eller `null` (utenfor repoet eller ingen sti). */
function repoPath(value, base) {
  if (typeof value !== "string" || value === "") return null;
  const path = value.split("\\").join("/");
  if (path.startsWith("<root>")) return path.slice("<root>".length).replace(/^\/+|\/+$/g, "");
  if (posix.isAbsolute(path) || /^[A-Za-z]:|\$|:\/\//.test(path)) return null;
  const joined = posix.join(base, path);
  if (joined === "..") return null;
  return joined.startsWith("../") ? null : joined.replace(/^\.$/, "");
}

/** Filer og mapper i repoet oppsettet leser ved bygg og kjøring (Dockerfile, seccomp-profil, env-/label-filer, monterte filer, configs/secrets). */
export function referencedRepoPaths(raw, composeDir) {
  const paths = new Set();
  const add = (value, base = composeDir) => {
    const path = repoPath(value, base);
    if (path !== null) paths.add(path);
  };
  for (const [, service] of entriesOf(raw)) {
    if (service?.build) {
      const context = repoPath(service.build.context ?? ".", composeDir);
      if (context !== null && service.build.dockerfile_inline === undefined) add(service.build.dockerfile ?? "Dockerfile", context);
    }
    for (const option of service?.security_opt ?? []) {
      const profile = /^seccomp[=:](.+)$/.exec(String(option))?.[1];
      if (profile && profile !== "unconfined") add(profile);
    }
    for (const file of [service?.env_file ?? []].flat()) add(typeof file === "string" ? file : file?.path);
    for (const file of [service?.label_file ?? []].flat()) add(file);
    for (const volume of service?.volumes ?? []) {
      const source = typeof volume === "string" ? volume.split(":")[0] : volume?.type === "bind" ? volume.source : null;
      if (typeof source === "string" && (source.startsWith(".") || source.startsWith("<root>"))) add(source);
    }
  }
  for (const section of ["configs", "secrets"]) for (const entry of Object.values(raw[section] ?? {})) add(entry?.file);
  return [...paths].sort();
}

/**
 * WP-OPS2b (B5): skanner for nedlastinger i Dockerfiler som ikke verifiseres, og avstemming mot en ratchet (`config/ci/unverified-downloads.json`).
 *
 * Hva «verifisert» betyr her: HVER nedlasting har sin egen kontroll. Målfilen (`-o`/`-O`/`>`/wget-navnet) må stå i en `echo "<64 hex eller $VAR>  <fil>" | sha256sum -c` (eller `shasum -a 256 -c`,
 * eller `printf`) ETTER nedlastingen i samme logiske linje, og en feil i kontrollen må stoppe linjen (bare `&&` etter den). `ADD --checksum=sha256:` verifiserer en ADD med nøyaktig én URL. En `git clone` er pinnet
 * når en `git checkout`/`reset`/`switch` til en 40-tegns commit i samme klonemappe følger. Alt annet (sjekksumfil, `||`, `;`, ukjent form) regnes som uverifisert. Skanneren kan IKKE se om sjekksummen
 * kommer fra oppstrøms eller er selvberegnet: en selvberegnet sjekksum er en pinning, ikke en verifisering, og må merkes slik i runbooken.
 * Ratchetten krymper bare: en NY uverifisert nedlasting feiler (må enten verifiseres eller føres inn med begrunnelse), og en oppføring som ikke lenger
 * finnes feiler som foreldet (fjern den). Ingen nettverk, ingen kjøring: ren tekstskanning.
 */

export const DOWNLOAD_KINDS = Object.freeze(["download", "git_clone"]);

const URL_RE = /https?:\/\/[^\s"'\\]+/gi;
const LOOPBACK = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i;
const COMMIT = /^[0-9a-f]{40}$/;
/** En linje i sjekksumformat: hash (64 hex eller en variabel) og filnavnet. */
const SUM_LINE = /^\s*(?:[0-9a-fA-F]{64}|\$\{?[A-Za-z_]\w*\}?)[ \t]+\*?(\S.*?)\s*$/;
/** `git clone`-flagg som tar et eget argument (argumentet er ikke URL-en eller mappen). */
const CLONE_VALUE_FLAGS = new Set(["-b", "--branch", "--depth", "-o", "--origin", "--reference", "-c", "--config", "-j", "--jobs", "--filter", "--separate-git-dir", "--template", "-u", "--upload-pack", "--shallow-since", "--shallow-exclude"]);

/** Logiske linjer (fortsettelseslinjer med `\` slått sammen; kommentar- og tomme linjer hoppet over) med 1-basert startlinje. */
export function logicalLines(text) {
  const out = [];
  let buffer = null;
  let start = 0;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (buffer === null) {
      buffer = "";
      start = i + 1;
    }
    const continued = /\\\s*$/.test(raw);
    buffer += (buffer === "" ? "" : " ") + raw.replace(/\\\s*$/, "").trim();
    if (!continued) {
      out.push({ line: start, text: buffer });
      buffer = null;
    }
  }
  if (buffer !== null) out.push({ line: start, text: buffer });
  return out;
}

const cleanUrl = (u) => u.replace(/[;|&)>,]+$/, "");

/** Enkel skalldeling av en kommandolinje: ord (sitater fjernet, variabler uendret) og operatorene `&& || ; | & ( )` og omdirigeringer. */
function shellTokens(line) {
  const tokens = [];
  let word = null;
  const flush = () => {
    if (word !== null) tokens.push({ word });
    word = null;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      const stop = close === -1 ? line.length : close;
      word = (word ?? "") + line.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      word ??= "";
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\" && '"\\$`'.includes(line[i + 1] ?? " ")) i++;
        word += line[i];
      }
    } else if (c === "\\" && i + 1 < line.length) word = (word ?? "") + line[++i];
    else if (c === " " || c === "\t") flush();
    else if ("&|;()<>".includes(c)) {
      // Et enkelt siffer rett foran en omdirigering er filbeskriveren (`2>&1`), ikke et argument.
      const fd = (c === ">" || c === "<") && /^\d$/.test(word ?? "") ? word : undefined;
      if (fd !== undefined) word = null;
      flush();
      const two = line.slice(i, i + 2);
      if (["&&", "||", ">>", "<<", ">&", "&>"].includes(two)) {
        tokens.push({ op: two, fd });
        i++;
      } else tokens.push({ op: c, fd });
    } else word = (word ?? "") + c;
  }
  flush();
  return tokens;
}

/** Kommandoene i en logisk Dockerfile-linje, og operatorene mellom dem med parentesdybde. */
function parseCommands(logical) {
  const body = logical.replace(/^\s*(?:ONBUILD\s+)?(?:HEALTHCHECK\s+(?:--\S+\s+)*CMD|RUN|CMD|ENTRYPOINT)\s+(?:--\S+\s+)*/i, "");
  const tokens = shellTokens(body);
  const commands = [];
  const ops = [];
  let depth = 0;
  let current = null;
  const end = () => {
    if (current !== null) commands.push(current);
    current = null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.word !== undefined) (current ??= { words: [], redirect: null, depth }).words.push(token.word);
    else if ([">", ">>", "<", "<<", ">&", "&>"].includes(token.op)) {
      if (tokens[i + 1]?.word !== undefined) {
        if (current !== null && token.op === ">" && (token.fd ?? "1") === "1") current.redirect = tokens[i + 1].word;
        i++;
      }
    } else {
      end();
      if (token.op === "(") depth++;
      else if (token.op === ")") depth--;
      ops.push({ op: token.op, depth, after: commands.length });
    }
  }
  end();
  return { commands, ops };
}

/** Stopper en feil i kommando `k` hele linjen? Ingen `||`, `;` eller `&` etter den på dens eget nivå eller utover, og den (eller gruppen rundt den) er ikke venstre side av et rør. */
function failureStops({ commands, ops }, k) {
  let level = commands[k].depth;
  let attached = true;
  for (const { op, depth, after } of ops) {
    if (after <= k) continue;
    if (op === ")" && depth < level) {
      level = depth;
      attached = true;
      continue;
    }
    if (depth === level && (["||", ";", "&"].includes(op) || (op === "|" && attached))) return false;
    attached = false;
  }
  return true;
}

const basename = (word) => word.split("/").pop();

/** Filnavnene en `echo`/`printf`-kommando gir i sjekksumformat. */
function sumFiles(words) {
  const [head, ...args] = words;
  let text;
  if (basename(head) === "echo") text = args.filter((a) => !/^-[neE]+$/.test(a)).join(" ");
  else if (basename(head) === "printf" && args.length > 0) {
    const values = args.slice(1);
    text = values.length === 0 ? args[0] : args[0].replace(/%s/g, () => values.shift() ?? "");
  } else return [];
  return text.split(/\n|\\n/).flatMap((line) => SUM_LINE.exec(line)?.slice(1, 2) ?? []);
}

/** `sha256sum -c` (eller `shasum -a 256 -c`) som leser fra røret. */
function isPipedCheck(parsed, k) {
  const [head, ...args] = parsed.commands[k].words;
  const tool = basename(head);
  if (tool !== "sha256sum" && !(tool === "shasum" && args.includes("256"))) return false;
  if (!args.some((a) => a === "--check" || /^-[a-z]*c[a-z]*$/.test(a))) return false;
  if (args.some((a) => !a.startsWith("-") && a !== "256")) return false;
  const before = parsed.ops.filter((o) => o.after === k);
  return before.length === 1 && before[0].op === "|" && failureStops(parsed, k);
}

/** URL-ene og målfilene for en `curl`- eller `wget`-kommando. `target: null` = ukjent mål (kan ikke verifiseres). */
function targetsOf({ words, redirect }, tool) {
  const urls = [];
  const outputs = [];
  let remoteName = false;
  let prefix = null;
  const flag = tool === "curl" ? { long: "--output", short: "o" } : { long: "--output-document", short: "O" };
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === flag.long || new RegExp(`^-[A-Za-z]*${flag.short}$`).test(word)) outputs.push(words[++i] ?? "");
    else if (word.startsWith(`${flag.long}=`)) outputs.push(word.slice(flag.long.length + 1));
    else if (new RegExp(`^-[A-Za-z]*${flag.short}.`).test(word)) outputs.push(word.slice(word.indexOf(flag.short) + 1));
    else if (tool === "curl" && (word.startsWith("--remote-name") || /^-[A-Za-z]*O[A-Za-z]*$/.test(word))) remoteName = true;
    else if (tool === "wget" && (word === "-P" || word === "--directory-prefix")) prefix = words[++i] ?? "";
    else if (tool === "wget" && word.startsWith("--directory-prefix=")) prefix = word.slice("--directory-prefix=".length);
    else urls.push(...(word.match(URL_RE) ?? []).map(cleanUrl));
  }
  return urls.map((url, i) => {
    let target = null;
    if (outputs.length > 0) target = outputs.length === urls.length ? outputs[i] : null;
    else if (redirect !== null) target = urls.length === 1 ? redirect : null;
    else if (tool === "wget" || remoteName) {
      const name = url.split(/[?#]/)[0].split("/").slice(3).pop();
      if (name) target = prefix === null ? name : `${prefix.replace(/\/$/, "")}/${name}`;
    }
    return { url, target };
  });
}

/** Nedlastingene i en linje, hver med egen verifisering: en kontroll av NETTOPP målfilen, etter nedlastingen og før noe annet skriver den. */
function downloadsIn(parsed) {
  const downloads = [];
  const checks = [];
  parsed.commands.forEach((command, k) => {
    const tool = command.words.map(basename).find((w) => w === "curl" || w === "wget");
    if (tool !== undefined) for (const d of targetsOf(command, tool)) downloads.push({ ...d, at: k });
    else if (isPipedCheck(parsed, k)) for (const file of sumFiles(parsed.commands[k - 1].words)) checks.push({ file, at: k });
  });
  return downloads.map((d) => ({
    url: d.url,
    verified: d.target !== null && checks.some((c) => c.file === d.target && c.at > d.at
      && !downloads.some((o) => o.target === d.target && o.at > d.at && o.at < c.at)
      && (d.target.startsWith("/") || !parsed.commands.slice(d.at + 1, c.at).some((x) => x.words[0] === "cd" || x.words[0] === "pushd")))
  }));
}

/** `git [-C dir] <underkommando> ...`: underkommandoen, `-C`-mappen og resten av argumentene (`null` for andre kommandoer). */
function gitCommand({ words }) {
  const start = words.findIndex((w) => basename(w) === "git");
  if (start === -1) return null;
  let i = start + 1;
  let dir = null;
  for (; words[i]?.startsWith("-"); i++) if (words[i] === "-C" || words[i] === "-c") { if (words[i] === "-C") dir = words[i + 1]; i++; }
  return { verb: words[i], dir, args: words.slice(i + 1) };
}

/** Klonene i en linje; `pinned` = en `checkout`/`reset`/`switch` til en full commit i NETTOPP den klonemappen følger. */
function clonesIn(parsed) {
  const clones = [];
  parsed.commands.forEach((command, k) => {
    const git = gitCommand(command);
    if (git?.verb !== "clone") return;
    const positional = [];
    for (let i = 0; i < git.args.length; i++) {
      if (CLONE_VALUE_FLAGS.has(git.args[i])) i++;
      else if (!git.args[i].startsWith("-")) positional.push(git.args[i]);
    }
    const url = cleanUrl(positional[0] ?? "");
    if (!/^https?:\/\//i.test(url)) return;
    clones.push({ url, dir: positional[1] ?? basename(url.replace(/\/+$/, "")).replace(/\.git$/, ""), at: k });
  });
  return clones.map((clone) => ({
    url: clone.url,
    pinned: parsed.commands.some((command, k) => {
      const git = gitCommand(command);
      if (k <= clone.at || !["checkout", "reset", "switch"].includes(git?.verb) || !git.args.some((a) => COMMIT.test(a))) return false;
      const cwd = git.dir ?? parsed.commands.slice(clone.at + 1, k).findLast((c) => c.words[0] === "cd")?.words[1];
      return cwd === clone.dir && failureStops(parsed, k);
    })
  }));
}

/** Alle `curl`/`wget`/`ADD <url>`/`git clone`-kilder i en Dockerfile: `{ kind, url, line, verified }` (en per `kind`+`url`; loopback-URL-er er ikke nedlastinger). */
export function scanDownloads(text) {
  const found = new Map();
  const add = (kind, url, line, verified) => {
    if (LOOPBACK.test(url)) return;
    const key = `${kind}\n${url}`;
    const prior = found.get(key);
    if (prior === undefined) found.set(key, { kind, url, line, verified });
    else if (!verified) prior.verified = false;
  };
  for (const { line, text: logical } of logicalLines(text)) {
    // ADD (også etter ONBUILD og i JSON-form): HVER URL er en egen nedlasting. `--checksum` gjelder én kilde, så den verifiserer bare en ADD med nøyaktig én URL.
    const addMatch = /^(?:ONBUILD\s+)?ADD\s+(.*)$/i.exec(logical);
    if (addMatch) {
      const urls = (addMatch[1].match(URL_RE) ?? []).map(cleanUrl);
      const flags = /^(?:--\S+\s+)*/.exec(addMatch[1])[0];
      const pinned = urls.length === 1 && /--checksum=sha256:[0-9a-f]{64}\b/i.test(flags);
      for (const url of urls) add("download", url, line, pinned);
      continue;
    }
    const parsed = parseCommands(logical);
    const claimed = new Set();
    for (const clone of clonesIn(parsed)) {
      claimed.add(clone.url);
      add("git_clone", clone.url, line, clone.pinned);
    }
    if (!/\b(?:curl|wget)\b/.test(logical)) continue;
    for (const download of downloadsIn(parsed)) {
      claimed.add(download.url);
      add("download", download.url, line, download.verified);
    }
    // En URL på en nedlastingslinje som ingen av delene over gjør rede for, regnes som en uverifisert nedlasting.
    for (const url of (logical.match(URL_RE) ?? []).map(cleanUrl)) if (!claimed.has(url)) add("download", url, line, false);
  }
  return [...found.values()];
}

/** `fil|kind|url`: ratchetens nøkkel (linjenummer er med vilje ikke med: en redigert Dockerfile skal ikke gi støy). */
export const downloadKey = (entry) => `${entry.file}|${entry.kind}|${entry.url}`;

/**
 * Avstemming: `found` = uverifiserte funn fra skanningen (`{file,kind,url}`), `entries` = ratchetens oppføringer. `unlisted` = nye uverifiserte kilder som mangler i ratchetten;
 * `stale` = oppføringer som ikke lenger finnes (fjern dem, ratchetten krymper); `duplicate` = samme nøkkel to ganger.
 */
export function reconcileRatchet(found, entries) {
  const listed = new Map();
  const duplicate = [];
  for (const e of entries) {
    const key = downloadKey(e);
    if (listed.has(key)) duplicate.push(key);
    listed.set(key, e);
  }
  const seen = new Set(found.map(downloadKey));
  return {
    unlisted: [...seen].filter((k) => !listed.has(k)).sort(),
    stale: [...listed.keys()].filter((k) => !seen.has(k)).sort(),
    duplicate: duplicate.sort()
  };
}

const ENTRY_KEYS = ["file", "kind", "url", "pinned_by", "status", "reason"];

/** Lukket form for en ratchet-oppføring og for hele filen. Tom liste = gyldig. */
export function ratchetProblems(doc) {
  const problems = [];
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return ["ratchet: ikke et objekt"];
  for (const key of Object.keys(doc)) if (!["schema", "comment", "entries"].includes(key)) problems.push(`ratchet: ukjent nøkkel ${JSON.stringify(key)}`);
  if (doc.schema !== "ci-unverified-downloads/v1") problems.push("ratchet: schema må være ci-unverified-downloads/v1");
  if (typeof doc.comment !== "string" || doc.comment.length < 40) problems.push("ratchet: comment mangler (minst 40 tegn)");
  if (!Array.isArray(doc.entries)) return [...problems, "ratchet: entries må være en liste"];
  doc.entries.forEach((e, i) => {
    const at = `entries[${i}]`;
    if (e === null || typeof e !== "object" || Array.isArray(e)) return problems.push(`${at}: ikke et objekt`);
    for (const key of Object.keys(e)) if (!ENTRY_KEYS.includes(key)) problems.push(`${at}: ukjent nøkkel ${JSON.stringify(key)}`);
    for (const key of ENTRY_KEYS) if (typeof e[key] !== "string" || e[key] === "") problems.push(`${at}: ${key} mangler`);
    if (!DOWNLOAD_KINDS.includes(e.kind)) problems.push(`${at}: kind må være en av ${DOWNLOAD_KINDS.join(", ")}`);
    if (e.status !== "PARTIAL") problems.push(`${at}: status må være PARTIAL (aldri VERIFIED)`);
    if (typeof e.reason === "string" && e.reason.length < 40) problems.push(`${at}: reason må begrunne i minst 40 tegn`);
    if (typeof e.url === "string" && !/^https:\/\//.test(e.url)) problems.push(`${at}: url må være https`);
  });
  return problems;
}

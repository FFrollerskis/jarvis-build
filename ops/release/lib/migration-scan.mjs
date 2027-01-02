/**
 * WP-EV8 del b: statisk skanner for migrasjonskompatibilitet. Spørsmålet er: kan KODEN fra siste kjente gode utgivelse (LKG) fortsatt kjøre mot databasen etter at de NYE migrasjonene er kjørt? Det er
 * forutsetningen for at en rollback (kun kode; migrasjoner rulles aldri tilbake) virker.
 *
 * TILLATELISTE, aldri sperreliste: en setning godtas bare når den gjenkjennes som additiv. Alt annet - også setningstyper skanneren ikke kjenner - er brytende. Ting opprettet i SAMME nye sett (som ikke
 * finnes fra før) er fritt: gammel kode vet ikke om dem.
 *
 * Det som KJØRES under migreringen må også være lesbart: kode skanneren ikke ser, kan slette eller endre data. Derfor er spørringer (CTAS, materialisert view, INSERT ... SELECT), UPDATE/DELETE og kall til
 * alt annet enn kjente, bivirkningsfrie innebygde funksjoner brytende, også når de treffer nye objekter. Bare `INSERT ... VALUES` med literaler og slike funksjoner i en NY tabell godtas.
 *
 * Kjent grense (dokumentert i runbooken): fremmednøkler fra nye objekter til `tenants`/`people` regnes ikke som brytende (rottabeller slettes ikke av systemet); andre FK til eksisterende tabeller uten
 * `ON DELETE CASCADE|SET NULL|SET DEFAULT` er brytende.
 */

export class SqlScanError extends Error {
  constructor(message) {
    super(message);
    this.name = "SqlScanError";
  }
}

const ROOT_TABLES = new Set(["tenants", "people"]);
const SESSION_SETTINGS = new Set(["lock_timeout", "statement_timeout", "idle_in_transaction_session_timeout", "client_min_messages", "check_function_bodies"]);
const CREATE_MODIFIERS = new Set(["global", "local", "temp", "temporary", "unlogged", "constraint", "materialized", "recursive"]);
const TRANSACTION_WORDS = new Set(["begin", "commit", "end", "rollback", "savepoint", "release", "start", "abort"]);

/** Innebygde funksjoner uten sideeffekter som ikke kjører annet innhold (`query_to_xml`, `nextval`, `set_config`, `dblink` o.l. står bevisst ikke her). */
const SAFE_FUNCTIONS = new Set([
  "abs", "age", "array_append", "array_cat", "array_length", "array_position", "array_remove", "array_to_string", "array_to_tsvector", "btrim", "cardinality", "ceil", "ceiling", "char_length", "clock_timestamp",
  "coalesce", "concat", "concat_ws", "current_date", "current_schema", "current_setting", "current_time", "current_timestamp", "date_part", "date_trunc", "decode", "encode", "extract", "floor", "format",
  "gen_random_uuid", "greatest", "hashtext", "hashtextextended", "initcap", "json_build_array", "json_build_object", "jsonb_array_length", "jsonb_build_array", "jsonb_build_object", "jsonb_typeof", "least",
  "left", "length", "localtime", "localtimestamp", "lower", "lpad", "ltrim", "make_date", "make_interval", "make_timestamptz", "md5", "mod", "now", "nullif", "num_nonnulls", "num_nulls", "octet_length",
  "overlay", "pg_current_xact_id", "plainto_tsquery", "position", "power", "random", "regexp_match", "regexp_replace", "repeat", "replace", "reverse", "right", "round", "rpad", "rtrim", "setweight", "sha224",
  "sha256", "sha384", "sha512", "sign", "split_part", "sqrt", "starts_with", "statement_timestamp", "string_to_array", "substr", "substring", "timezone", "to_char", "to_date", "to_json", "to_jsonb",
  "to_timestamp", "to_tsquery", "to_tsvector", "transaction_timestamp", "translate", "trim", "trunc", "txid_current", "unnest", "upper"
]);
/** Reserverte ord som aldri kan være et funksjonsnavn uten anførselstegn. */
const SYNTAX_WORDS = new Set([
  "all", "and", "any", "array", "as", "between", "both", "case", "cast", "check", "collate", "constraint", "default", "distinct", "else", "end", "except", "exists", "for", "foreign", "from", "group", "having",
  "in", "intersect", "lateral", "leading", "limit", "not", "null", "offset", "on", "or", "order", "primary", "references", "returning", "row", "select", "some", "symmetric", "then", "to", "trailing", "union", "unique",
  "using", "values", "when", "where", "window", "with"
]);
/** Ord som også kan være et funksjonsnavn: syntaks bare når ingen slik funksjon finnes. */
const SOFT_SYNTAX_WORDS = new Set(["by", "escape", "exclude", "filter", "hash", "identity", "ilike", "include", "is", "key", "like", "list", "nulls", "of", "over", "overlaps", "partition", "precision", "range", "set", "similar", "varying", "within", "zone"]);
/** Typenavn med typemodifikator (`numeric(10, 2)`). */
const MODIFIER_TYPES = new Set(["bit", "char", "character", "decimal", "float", "geography", "geometry", "halfvec", "interval", "numeric", "sparsevec", "time", "timestamp", "timestamptz", "timetz", "varbit", "varchar", "vector"]);
const INDEX_METHODS = new Set(["brin", "btree", "gin", "gist", "hash", "hnsw", "ivfflat", "spgist"]);
const QUERY_WORDS = new Set(["select", "table", "with"]);

const isWordStart = (c) => /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
const isWordChar = (c) => /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 127;

/** Leser til avsluttende anførselstegn; `doubled` = tegnet kan skrives dobbelt, `backslash` = E-streng. */
function readQuoted(sql, start, quote, backslash) {
  let i = start + 1;
  let value = "";
  while (i < sql.length) {
    const c = sql[i];
    if (backslash && c === "\\" && i + 1 < sql.length) {
      value += sql[i + 1];
      i += 2;
      continue;
    }
    if (c === quote) {
      if (sql[i + 1] === quote) {
        value += quote;
        i += 2;
        continue;
      }
      return { value, end: i + 1 };
    }
    value += c;
    i += 1;
  }
  throw new SqlScanError("unterminated quoted text");
}

/** @returns {Array<{type: "word"|"ident"|"string"|"dollar"|"number"|"punct", value: string, line: number}>} */
export function tokenizeSql(sql) {
  const text = String(sql).replace(/^\uFEFF/, "");
  if (text.includes("\u0000")) throw new SqlScanError("NUL character");
  const tokens = [];
  let i = 0;
  let line = 1;
  // PostgreSQL regner både LF og bart CR som linjeskift (en linjekommentar slutter ved begge).
  const isBreak = (k) => text[k] === "\n" || (text[k] === "\r" && text[k + 1] !== "\n");
  const countLines = (from, to) => {
    for (let k = from; k < to; k += 1) if (isBreak(k)) line += 1;
  };
  const push = (type, value, end) => {
    tokens.push({ type, value, line });
    countLines(i, end);
    i = end;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n" || c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      if (isBreak(i)) line += 1;
      i += 1;
      continue;
    }
    if (c === "-" && text[i + 1] === "-") {
      const end = /[\n\r]/g;
      end.lastIndex = i;
      i = end.exec(text)?.index ?? text.length;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      let depth = 1;
      let k = i + 2;
      while (k < text.length && depth > 0) {
        if (text[k] === "/" && text[k + 1] === "*") {
          depth += 1;
          k += 2;
        } else if (text[k] === "*" && text[k + 1] === "/") {
          depth -= 1;
          k += 2;
        } else k += 1;
      }
      if (depth > 0) throw new SqlScanError("unterminated comment");
      countLines(i, k);
      i = k;
      continue;
    }
    if (c === "'") {
      const { value, end } = readQuoted(text, i, "'", false);
      push("string", value, end);
      continue;
    }
    if (c === '"') {
      const { value, end } = readQuoted(text, i, '"', false);
      push("ident", value, end);
      continue;
    }
    if (c === "$") {
      const tag = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(text.slice(i))?.[0];
      if (tag) {
        const close = text.indexOf(tag, i + tag.length);
        if (close === -1) throw new SqlScanError("unterminated dollar quote");
        push("dollar", text.slice(i + tag.length, close), close + tag.length);
        continue;
      }
      push("punct", c, i + 1);
      continue;
    }
    if (isWordStart(c)) {
      let k = i + 1;
      while (k < text.length && isWordChar(text[k])) k += 1;
      const word = text.slice(i, k).toLowerCase();
      // `U&"..."` er en identifikator med unicode-escapes: navnet kan ikke leses her.
      if (word === "u" && text[k] === "&" && text[k + 1] === '"') throw new SqlScanError("unicode escaped identifier");
      // E'..' har omvendt skråstrek-escape; andre prefikser (B'..', X'..', U&'..') leses som vanlige strenger.
      if (word === "e" && text[k] === "'") {
        const { value, end } = readQuoted(text, k, "'", true);
        push("string", value, end);
        continue;
      }
      push("word", word, k);
      continue;
    }
    if (c >= "0" && c <= "9") {
      let k = i + 1;
      while (k < text.length && /[0-9.]/.test(text[k])) k += 1;
      push("number", text.slice(i, k), k);
      continue;
    }
    push("punct", c, i + 1);
  }
  return tokens;
}

/** Deler på `;` utenfor parenteser (strenger og dollarblokker er egne tokens). */
export function splitStatements(tokens) {
  const statements = [];
  let current = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === "punct") {
      if (token.value === "(") depth += 1;
      else if (token.value === ")") depth -= 1;
      else if (token.value === ";" && depth <= 0) {
        if (current.length > 0) statements.push(current);
        current = [];
        depth = 0;
        continue;
      }
    }
    current.push(token);
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

const w = (t, i) => (t[i]?.type === "word" ? t[i].value : null);
const isPunct = (t, i, ch) => t[i]?.type === "punct" && t[i].value === ch;
const isName = (token) => token?.type === "word" || token?.type === "ident";

/** `skjema.navn` eller `navn`; `public.` fjernes (samme objekt). */
function readName(t, i) {
  if (!isName(t[i])) return { name: null, next: i };
  const parts = [t[i].value];
  let k = i + 1;
  while (isPunct(t, k, ".") && isName(t[k + 1])) {
    parts.push(t[k + 1].value);
    k += 2;
  }
  if (parts.length > 1 && parts[0] === "public") parts.shift();
  return { name: parts.join("."), next: k };
}

const skipWords = (t, i, ...words) => (words.every((word, k) => w(t, i + k) === word) ? i + words.length : i);
const skipIfNotExists = (t, i) => skipWords(t, i, "if", "not", "exists");
const skipIfExists = (t, i) => skipWords(t, i, "if", "exists");

/** Indeksen til første `word` på parentesdybde 0 fra `from`, eller -1. */
function findWord(t, word, from = 0) {
  let depth = 0;
  for (let i = from; i < t.length; i += 1) {
    if (isPunct(t, i, "(")) depth += 1;
    else if (isPunct(t, i, ")")) depth -= 1;
    else if (depth === 0 && w(t, i) === word) return i;
  }
  return -1;
}

const hasSequence = (t, ...words) => t.some((_, i) => words.every((word, k) => w(t, i + k) === word));

/** Som `hasSequence`, men kun når sekvensen starter på parentesdybde 0. */
function hasTopSequence(t, ...words) {
  let depth = 0;
  for (let i = 0; i < t.length; i += 1) {
    if (isPunct(t, i, "(")) depth += 1;
    else if (isPunct(t, i, ")")) depth -= 1;
    else if (depth === 0 && words.every((word, k) => w(t, i + k) === word)) return true;
  }
  return false;
}

/** Deler tokens på komma på dybde 0. */
function splitCommas(t) {
  const parts = [[]];
  let depth = 0;
  for (const token of t) {
    if (token.type === "punct") {
      if (token.value === "(") depth += 1;
      else if (token.value === ")") depth -= 1;
      else if (token.value === "," && depth === 0) {
        parts.push([]);
        continue;
      }
    }
    parts[parts.length - 1].push(token);
  }
  return parts;
}

/** Indeksen til «)» som lukker «(» på `open`, eller -1. */
function closingParen(t, open) {
  let depth = 0;
  for (let i = open; i < t.length; i += 1) {
    if (isPunct(t, i, "(")) depth += 1;
    else if (isPunct(t, i, ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Bare navn og komma, f.eks. en kolonneliste. */
const isNameList = (t) => t.every((token) => isName(token) || (token.type === "punct" && token.value === ","));

/**
 * Kall (navn, eventuelt skjemakvalifisert, etterfulgt av «(») til noe annet enn en kjent, bivirkningsfri innebygd funksjon. Et eget funksjonsnavn kaster en innebygd til side.
 * PostgreSQL leser også `(uttrykk).fn` og `tabell.fn` som `fn(...)` (attributtnotasjon), så et navn etter et punktum som er en kjent funksjon er et kall.
 */
function unsafeCalls(t, ctx) {
  const calls = [];
  const known = (name) => ctx.existing.functions.has(name) || ctx.created.functions.has(name);
  for (let i = 0; i < t.length; i += 1) {
    const afterDot = isPunct(t, i - 1, ".");
    // Resten av en navnekjede er lest fra starten; et navn etter `)` eller `]` starter en egen.
    if (!isName(t[i]) || (afterDot && isName(t[i - 2]))) continue;
    const parts = [t[i].value];
    let k = i + 1;
    while (isPunct(t, k, ".") && isName(t[k + 1])) {
      parts.push(t[k + 1].value);
      k += 2;
    }
    // `::type` (to kolon; ett alene er grensen i en array-utsnitt), `CAST(x AS type)`, `REFERENCES tabell` er ikke kall.
    const notACall = (isPunct(t, i - 1, ":") && isPunct(t, i - 2, ":")) || w(t, i - 1) === "as" || w(t, i - 1) === "references";
    if (!isPunct(t, k, "(")) {
      if (!notACall) calls.push(...(afterDot ? parts : parts.slice(1)).filter(known));
      continue;
    }
    const name = parts[parts.length - 1];
    const plain = parts.length === 1 && t[i].type === "word";
    const own = known(name);
    if (plain && (SYNTAX_WORDS.has(name) || (!own && (SOFT_SYNTAX_WORDS.has(name) || MODIFIER_TYPES.has(name))))) continue;
    // `USING metode (...)` er ikke et kall.
    if (notACall || (w(t, i - 1) === "using" && INDEX_METHODS.has(name))) continue;
    const builtin = !own && (parts.length === 1 || (parts.length === 2 && parts[0] === "pg_catalog")) && SAFE_FUNCTIONS.has(name);
    if (!builtin) calls.push(parts.join("."));
  }
  return calls;
}

const runsCode = (object) => [{ kind: "function_call_during_migration", object }];

/** Fremmednøkler i setningen/handlingen: hver `references <tabell>` mot en eksisterende tabell uten CASCADE/SET NULL/SET DEFAULT er brytende. */
function fkFindings(t, ctx, object) {
  const findings = [];
  for (let i = 0; i < t.length; i += 1) {
    if (w(t, i) !== "references") continue;
    const { name, next } = readName(t, i + 1);
    if (name === null || ctx.created.relations.has(name) || ROOT_TABLES.has(name)) continue;
    // Resten av samme kolonne-/tabellbegrensning: til neste komma på dybden vi står på, eller lukkende parentes.
    let depth = 0;
    let soft = false;
    for (let k = next; k < t.length; k += 1) {
      if (isPunct(t, k, "(")) depth += 1;
      else if (isPunct(t, k, ")")) {
        if (depth === 0) break;
        depth -= 1;
      } else if (depth === 0 && isPunct(t, k, ",")) break;
      else if (w(t, k) === "on" && w(t, k + 1) === "delete" && (w(t, k + 2) === "cascade" || (w(t, k + 2) === "set" && (w(t, k + 3) === "null" || w(t, k + 3) === "default")))) soft = true;
    }
    if (!soft) findings.push({ kind: "fk_to_existing_table", object: object ?? name });
  }
  return findings;
}

function classifyCreate(t, ctx) {
  let i = 1;
  let orReplace = false;
  let unique = false;
  let materialized = false;
  if (w(t, i) === "or" && w(t, i + 1) === "replace") {
    orReplace = true;
    i += 2;
  }
  while (CREATE_MODIFIERS.has(w(t, i)) || w(t, i) === "unique") {
    if (w(t, i) === "unique") unique = true;
    if (w(t, i) === "materialized") materialized = true;
    i += 1;
  }
  const kind = w(t, i);
  i += 1;
  if (kind === "table") {
    const { name, next } = readName(t, skipIfNotExists(t, i));
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    if (!ctx.existing.relations.has(name)) {
      ctx.created.relations.add(name);
      ctx.created.tables.add(name);
    }
    // `CREATE TABLE ... AS <spørring>` kjører spørringen.
    if (findWord(t, "as", next) !== -1) return [{ kind: "data_or_function_call", object: name }];
    // En tabell med egne funksjoner eller LIKE kan kjøre kode ved innsetting.
    if (unsafeCalls(t.slice(next), ctx).length > 0 || t.some((token, k) => k > next && w(t, k) === "like" && (isPunct(t, k - 1, "(") || isPunct(t, k - 1, ",")))) ctx.tainted.add(name);
    const findings = [];
    const partition = findWord(t, "partition", next);
    const inherits = findWord(t, "inherits", next);
    if ((partition !== -1 && w(t, partition + 1) === "of") || inherits !== -1) findings.push({ kind: "partition_or_inherit", object: name });
    findings.push(...fkFindings(t.slice(next), ctx, name));
    return findings;
  }
  if (kind === "index") {
    let k = i;
    if (w(t, k) === "concurrently") k += 1;
    k = skipIfNotExists(t, k);
    const on = findWord(t, "on", k);
    if (on === -1) return [{ kind: "unknown_statement", object: null }];
    const { name, next } = readName(t, w(t, on + 1) === "only" ? on + 2 : on + 1);
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    const findings = unique && !ctx.created.relations.has(name) ? [{ kind: "unique_index_on_existing_table", object: name }] : [];
    // Indeksuttrykk og predikat beregnes for hver rad når indeksen bygges.
    if (unsafeCalls(t.slice(next), ctx).length > 0) findings.push(...runsCode(name));
    return findings;
  }
  if (kind === "function" || kind === "procedure") {
    const { name } = readName(t, i);
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    if (ctx.existing.functions.has(name)) return [{ kind: "function_redefined", object: name }];
    ctx.created.functions.add(name);
    return [];
  }
  if (kind === "trigger" || kind === "policy") {
    const on = findWord(t, "on", i);
    const { name, next } = on === -1 ? { name: null, next: 0 } : readName(t, on + 1);
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    if (ctx.created.relations.has(name)) {
      // En innsettingstrigger eller en policy med egen funksjon kjører ved INSERT.
      if (kind === "trigger" ? t.slice(i, on).some((token) => token.type === "word" && token.value === "insert") : unsafeCalls(t.slice(next), ctx).length > 0) ctx.tainted.add(name);
      return [];
    }
    if (kind === "trigger") return [{ kind: "trigger_on_existing_table", object: name }];
    return w(t, next) === "as" && w(t, next + 1) === "restrictive" ? [{ kind: "restrictive_policy", object: name }] : [];
  }
  if (kind === "view") {
    const { name } = readName(t, skipIfNotExists(t, i));
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    if (ctx.existing.relations.has(name)) return orReplace ? [{ kind: "view_redefined", object: name }] : materialized ? [{ kind: "data_or_function_call", object: name }] : [];
    ctx.created.relations.add(name);
    return materialized ? [{ kind: "data_or_function_call", object: name }] : [];
  }
  if (kind === "domain") {
    const { name, next } = readName(t, i);
    return unsafeCalls(t.slice(next), ctx).length > 0 ? runsCode(name) : [];
  }
  if (kind === "type" || kind === "sequence" || kind === "schema") return [];
  return [{ kind: "unknown_statement", object: null }];
}

/** Kolonnedefinisjonen etter `ADD [COLUMN] [IF NOT EXISTS] navn`. */
function columnFindings(t, ctx, table) {
  const findings = [];
  const identity = hasSequence(t, "as", "identity");
  const generated = hasSequence(t, "generated", "always", "as") && !identity;
  if (generated) findings.push({ kind: "generated_column", object: table });
  for (const word of ["check", "unique", "primary", "exclude"]) if (findWord(t, word) !== -1) findings.push({ kind: "constraint_on_existing_table", object: table });
  // `DEFAULT NULL` (også i parenteser) er ingen standardverdi: gamle skrivinger ville da satt NULL.
  let valueAt = findWord(t, "default") + 1;
  while (valueAt > 0 && isPunct(t, valueAt, "(")) valueAt += 1;
  const hasDefault = valueAt > 0 && w(t, valueAt) !== "null";
  if (hasTopSequence(t, "not", "null") && !hasDefault && !identity && !generated) findings.push({ kind: "not_null_without_default", object: table });
  findings.push(...fkFindings(t, ctx, table));
  // Med standardverdi OG referanse skriver gammel kode verdien inn og må bestå fremmednøkkelsjekken, også mot rottabellene.
  if (hasDefault && findWord(t, "references") !== -1) findings.push({ kind: "fk_to_existing_table", object: table });
  // Standardverdien beregnes for eksisterende rader når kolonnen legges til.
  if (unsafeCalls(t, ctx).length > 0) findings.push(...runsCode(table));
  return findings;
}

function alterTableAction(t, ctx, table) {
  const first = w(t, 0);
  if (first === "drop") return [{ kind: "drop", object: table }];
  if (first === "rename") return [{ kind: "rename", object: table }];
  if (ctx.created.relations.has(table)) {
    // Ny tabell i samme sett: alt annet enn det som rører andre objekter eller kjører egen kode er fritt.
    const moves = hasSequence(t, "set", "schema") || first === "attach" || first === "detach" || first === "inherit";
    if (moves) return [{ kind: "unknown_alter", object: table }];
    return [...fkFindings(t, ctx, table), ...(unsafeCalls(t, ctx).length > 0 ? runsCode(table) : [])];
  }
  if (first === "add") {
    let i = 1;
    if (["constraint", "check", "unique", "primary", "foreign", "exclude"].includes(w(t, i))) return [{ kind: "constraint_added", object: table }];
    if (w(t, i) === "column") i += 1;
    i = skipIfNotExists(t, i);
    if (!isName(t[i])) return [{ kind: "unknown_alter", object: table }];
    return columnFindings(t.slice(i + 1), ctx, table);
  }
  if (first === "alter") {
    let i = 1;
    if (w(t, i) === "column") i += 1;
    if (w(t, i) === "constraint" || !isName(t[i])) return [{ kind: "unknown_alter", object: table }];
    const rest = t.slice(i + 1);
    if (findWord(rest, "type") !== -1) return [{ kind: "type_change", object: table }];
    if (hasSequence(rest, "set", "not", "null")) return [{ kind: "not_null_added", object: table }];
    if (hasSequence(rest, "drop", "not", "null")) return [{ kind: "nullability_dropped", object: table }];
    if (hasSequence(rest, "set", "default") || hasSequence(rest, "drop", "default")) return [{ kind: "default_changed", object: table }];
    return [{ kind: "unknown_alter", object: table }];
  }
  if ((first === "enable" || first === "force" || first === "disable" || first === "no") && hasSequence(t, "row", "level", "security")) return [{ kind: "row_level_security", object: table }];
  if (first === "validate" && w(t, 1) === "constraint") return [];
  return [{ kind: "unknown_alter", object: table }];
}

function classifyAlter(t, ctx) {
  const target = w(t, 1);
  if (target === "table") {
    let i = skipIfExists(t, 2);
    if (w(t, i) === "only") i += 1;
    const { name, next } = readName(t, i);
    if (name === null) return [{ kind: "unknown_statement", object: null }];
    let k = next;
    if (isPunct(t, k, "*")) k += 1;
    return splitCommas(t.slice(k)).flatMap((action) => alterTableAction(action, ctx, name));
  }
  if (target === "function" || target === "procedure") {
    const { name } = readName(t, skipIfExists(t, 2));
    return name !== null && ctx.created.functions.has(name) ? [] : [{ kind: "function_altered", object: name }];
  }
  if (target === "type") {
    const { name } = readName(t, 2);
    if (hasSequence(t, "add", "value")) return [{ kind: "enum_value_added", object: name }];
    return [{ kind: findWord(t, "rename") !== -1 ? "rename" : "unknown_statement", object: name }];
  }
  return [{ kind: findWord(t, "rename") !== -1 ? "rename" : "unknown_statement", object: null }];
}

function classifyRevoke(t, ctx) {
  const on = findWord(t, "on");
  if (on === -1) return [{ kind: "revoke", object: null }];
  let i = on + 1;
  if (w(t, i) === "all") return [{ kind: "revoke", object: null }];
  const type = ["table", "sequence", "function", "procedure", "routine", "schema", "database", "type", "domain", "language"].includes(w(t, i)) ? w(t, i) : "table";
  if (w(t, i) === type) i += 1;
  const from = findWord(t, "from", i);
  if (from === -1) return [{ kind: "revoke", object: null }];
  const created = type === "function" || type === "procedure" || type === "routine" ? ctx.created.functions : type === "table" || type === "sequence" ? ctx.created.relations : null;
  const findings = [];
  for (const part of splitCommas(t.slice(i, from))) {
    const { name } = readName(part, 0);
    if (name === null || created === null || !created.has(name)) findings.push({ kind: "revoke", object: name });
  }
  return findings;
}

/** `INSERT INTO ny_tabell [(kolonner)] [OVERRIDING ..] {VALUES (..),.. | DEFAULT VALUES} [ON CONFLICT [(kolonner)] DO NOTHING]` med literaler og kjente funksjoner; alt annet kan kjøre kode eller skrive andre steder. */
function classifyInsert(t, ctx) {
  if (w(t, 1) !== "into") return [{ kind: "data_change", object: null }];
  const { name, next } = readName(t, 2);
  if (name === null || !ctx.created.tables.has(name)) return [{ kind: "data_change", object: name }];
  const opaque = [{ kind: "data_or_function_call", object: name }];
  if (ctx.tainted.has(name)) return opaque;
  let i = next;
  /** En parentes med bare navn og komma fra `i`; flytter `i` forbi den. */
  const skipNameList = () => {
    const close = closingParen(t, i);
    if (close === -1 || !isNameList(t.slice(i + 1, close))) return false;
    i = close + 1;
    return true;
  };
  if (isPunct(t, i, "(") && !skipNameList()) return opaque;
  if (w(t, i) === "overriding" && w(t, i + 2) === "value") i += 3;
  if (w(t, i) === "default" && w(t, i + 1) === "values") i += 2;
  else {
    if (w(t, i) !== "values") return opaque;
    do {
      i += 1;
      const close = isPunct(t, i, "(") ? closingParen(t, i) : -1;
      if (close === -1) return opaque;
      const row = t.slice(i + 1, close);
      if (row.some((token) => token.type === "word" && QUERY_WORDS.has(token.value)) || unsafeCalls(row, ctx).length > 0) return opaque;
      i = close + 1;
    } while (isPunct(t, i, ","));
  }
  if (w(t, i) === "on" && w(t, i + 1) === "conflict") {
    i += 2;
    if (isPunct(t, i, "(") && !skipNameList()) return opaque;
    if (w(t, i) === "on" && w(t, i + 1) === "constraint" && isName(t[i + 2])) i += 3;
    if (w(t, i) !== "do" || w(t, i + 1) !== "nothing") return opaque;
    i += 2;
  }
  return i === t.length ? [] : opaque;
}

/** @returns {Array<{kind: string, object: string|null}>} tom = additiv. */
function classifyStatement(t, ctx) {
  const first = w(t, 0);
  switch (first) {
    case "create":
      return classifyCreate(t, ctx);
    case "alter":
      return classifyAlter(t, ctx);
    case "drop": {
      let i = 1;
      while (isName(t[i]) && ["table", "index", "view", "materialized", "function", "procedure", "trigger", "policy", "type", "sequence", "schema", "constraint", "domain", "extension", "role"].includes(w(t, i))) i += 1;
      return [{ kind: "drop", object: readName(t, skipIfExists(t, i)).name }];
    }
    case "truncate":
      return [{ kind: "truncate", object: readName(t, skipWords(t, 1, "table")).name }];
    case "grant":
    case "comment":
    case "lock":
    case "analyze":
      return [];
    case "revoke":
      return classifyRevoke(t, ctx);
    case "set": {
      let i = 1;
      if (w(t, i) === "local" || w(t, i) === "session") i += 1;
      return SESSION_SETTINGS.has(w(t, i)) ? [] : [{ kind: "session_setting", object: w(t, i) }];
    }
    case "insert":
      return classifyInsert(t, ctx);
    case "update":
      return [{ kind: "data_change", object: readName(t, w(t, 1) === "only" ? 2 : 1).name }];
    case "delete":
      return [{ kind: "data_change", object: w(t, 1) === "from" ? readName(t, w(t, 2) === "only" ? 3 : 2).name : null }];
    case "select":
    case "with":
    case "values":
    case "table":
      return [{ kind: "data_or_function_call", object: null }];
    case "do":
      return [{ kind: "do_block", object: null }];
    default:
      if (first !== null && TRANSACTION_WORDS.has(first)) return [{ kind: "transaction_control", object: null }];
      return [{ kind: "unknown_statement", object: null }];
  }
}

const NAME = String.raw`(?:"[^"]*"|[a-z_%][a-z0-9_$%]*)`;
const RELATION_RE = new RegExp(String.raw`\b(?:table|view)\s+(?:if\s+not\s+exists\s+)?(?:if\s+exists\s+)?(?:only\s+)?(${NAME}(?:\s*\.\s*${NAME})?)`, "gi");
const FUNCTION_RE = new RegExp(String.raw`\b(?:function|procedure)\s+(?:if\s+not\s+exists\s+)?(?:if\s+exists\s+)?(${NAME}(?:\s*\.\s*${NAME})?)`, "gi");

const normalizeName = (raw) => {
  const parts = raw.split(".").map((p) => p.trim()).map((p) => (p.startsWith('"') ? p.slice(1, -1) : p.toLowerCase()));
  if (parts.length > 1 && parts[0] === "public") parts.shift();
  return parts.join(".");
};

/**
 * Eksisterende objekter OVERTILNÆRMES (også navn som bare står i en dynamisk streng i en DO-blokk): en feil her kan kun gi et falskt brytende-funn, aldri en falsk godkjenning. Kommentarer er borte.
 */
function existingObjects(oldFiles) {
  const relations = new Set();
  const functions = new Set();
  for (const file of oldFiles) {
    let text;
    try {
      text = tokenizeSql(file.sql).map((token) => token.value).join(" ");
    } catch {
      text = String(file.sql);
    }
    for (const m of text.matchAll(RELATION_RE)) relations.add(normalizeName(m[1]));
    for (const m of text.matchAll(FUNCTION_RE)) functions.add(normalizeName(m[1]));
  }
  return { relations, functions };
}

/**
 * @param {{ newFiles: Array<{name: string, sql: string}>, oldFiles: Array<{name: string, sql: string}> }} input
 * @returns {{ compatible: boolean, files: number, statements: number, breaking: Array<{file: string, line: number, kind: string, object: string|null}> }}
 */
export function scanMigrations({ newFiles, oldFiles }) {
  const ctx = { existing: existingObjects(oldFiles), created: { relations: new Set(), tables: new Set(), functions: new Set() }, tainted: new Set() };
  const breaking = [];
  let statements = 0;
  for (const file of [...newFiles].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    let parsed;
    try {
      parsed = splitStatements(tokenizeSql(file.sql));
    } catch (err) {
      if (!(err instanceof SqlScanError)) throw err;
      breaking.push({ file: file.name, line: 1, kind: "unparseable", object: null });
      continue;
    }
    statements += parsed.length;
    for (const statement of parsed) {
      const seen = new Set();
      for (const finding of classifyStatement(statement, ctx)) {
        const key = `${finding.kind}:${finding.object}`;
        if (seen.has(key)) continue;
        seen.add(key);
        breaking.push({ file: file.name, line: statement[0].line, kind: finding.kind, object: finding.object });
      }
    }
  }
  return { compatible: breaking.length === 0, files: newFiles.length, statements, breaking };
}

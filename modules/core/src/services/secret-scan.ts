import { SCAN_OVERLAP_CHARS, SCAN_WINDOW_CHARS, buildView, isWordChar, origEnd, origStart, squeezeView, windowStarts, type ScanView, type Squeezed } from "./secret-scan-view.ts";
import { classifyKey, isAuthCredential, isAuthPlaceholder, isBenignSecretValue, isKeyTailWord, keyWords, type KeyClass } from "./secret-scan-keys.ts";
import { CARD_MARKER, UNIT_BODY, cardDataRanges, type CardDataOptions } from "./secret-scan-card-data.ts";

/**
 * Del 3 (JARVIS-013/005) + WP-SEC2 (JARVIS-013/069, D-487): deterministisk hemmelighetsdeteksjon + redigering FØR tekst lagres (messages, minne, audit) eller sendes til en modell/leverandør. Mønsterbasert (ingen LLM) og
 * bevisst høy-presisjon: kjente token-formater, private nøkler, `NAVN=verdi` og `"navn":"verdi"` der navnet ser ut som en hemmelighet, `Authorization:`-/`Cookie:`-headere, «passord er …»-fraser og kortnumre (Luhn).
 * Kun VERDIEN fjernes; typen rapporteres (aldri innholdet). Dette er ikke en garanti mot alle hemmeligheter - uregistrerte formater og hex/base64 UTEN kontekst slipper gjennom (se docs/runbooks/WPSEC2_SECRET_SCAN.md).
 *
 * WP-SEC2 (K1-K6): mønstrene kjøres mot en normalisert VISNING (`secret-scan-view.ts`: NFKC per kodepunkt, usynlige tegn/kombinerende merker borte, fullbredde -> ASCII, liten homoglyf-tabell) og treffene brukes på
 * ORIGINALTEKSTEN via et indekskart: hele det opprinnelige spennet (også skjulte tegn midt i en nøkkel) erstattes av `[REDACTED:<type>]`. Tekst UTEN funn er BYTE-IDENTISK uendret. De prefiks-forankrede reglene (ghp_, sk-,
 * AKIA, xox, eyJ, -----BEGIN ...) kjøres i tillegg mot en KLEMT visning (blanke mellom to token-tegn fjernet) så en hemmelighet delt over mellomrom/linjeskift fanges. Inndata over `SCAN_WINDOW_CHARS` skannes i overlappende
 * vinduer (overlapp `SCAN_OVERLAP_CHARS`, minst 8 KiB).
 *
 * KJØRETID (fiks-runde 2, N1/N2 - retter fiks-runde 1 sin påstand «alt lineært, ingen ReDoS», som ikke var målt): reglene er regulære uttrykk i V8s backtracking-motor, så «lineær» er EMPIRI, ikke bevis. Målt og lukket: to KVADRATISKE
 * regler (`secret_blob` og `jwt`: en ubegrenset tegnklasse som kan starte inne i en lang løper av samme klasse) og en klemt-visning-form med stor konstant (`e y J\n`xN: 10-19 s/MB). Skaleringsfuzzen `wpsec2-fix2-scaling.test.ts` måler CPU-tid ved N og
 * 2N for 2 480 tilfeller (124 motiver x 10 skille x 2 haler) og feller forhold over 2,5. IKKE bevist: at ingen annen inngang er superlineær, og at konstanten er liten: «lineær» kan fortsatt bety sekunder per MiB på verste form (tall: docs/runbooks/WPSEC2_SECRET_SCAN.md §6).
 * WP-SECFIX12: flere kvadratiske former funnet og fjernet uten å endre treffene (miljøvariabel med KEY, uttalt kode, printf-plassholder og søk etter nøkkelslutt i sammenslåtte søsken), se `wpsecfix12-scan-scaling.test.ts`.
 *
 * Eksisterende API (`scanForSecrets`, `containsSecret`, `describeSecretFindings`) er uendret for kallere. Nye, additive: `scanSecretSpans`/`applySecretSpans` (spenn i originalkoordinater), `redactForLog`, og
 * `scanStructuredForSecrets` (secret-scan-structured.ts).
 */
export { SCAN_OVERLAP_CHARS, SCAN_WINDOW_CHARS };

export interface SecretFinding {
  kind: string;
  count: number;
}

export interface SecretScanResult {
  /** Teksten med hver funnet hemmelighet erstattet av `[REDACTED:<type>]`. */
  text: string;
  findings: SecretFinding[];
}

/** Et funn i ORIGINALtekstens koordinater (`[start, end)`, UTF-16). `order` = mønsterets prioritet (lavest vinner når to typer overlapper). */
export interface SecretSpan {
  start: number;
  end: number;
  kind: string;
  order: number;
}

export interface SecretScanOptions {
  /** Brukes av strukturert skanning (flere søsken limt sammen): en privat nøkkel uten avslutning gir INGEN spenn her (hver del skannes for seg), kun BEGIN..END på tvers av deler. */
  noUnterminatedKey?: boolean;
  /** `false`: utløp/sikkerhetskode ved kortnumre legges ikke til (strukturert skanning av objektfelt avgjør det selv, se `scanCardData`). */
  cardData?: boolean;
}

interface PatternDef {
  readonly kind: string;
  readonly re?: RegExp;
  /** Gruppen som redigeres (ellers hele treffet). Mønstre med gruppe MÅ ha `d`-flagget. */
  readonly group?: number;
  /** Gruppen som «eies» av dette mønsteret (vinner over senere mønstre). Standard: redigeringsgruppen. */
  readonly claim?: number;
  readonly skip?: (m: RegExpExecArray) => boolean;
  /** Et forkastet treff (`skip`) eier likevel området, så senere mønstre ikke redigerer deler av det (f.eks. «Bearer» i `Authorization: Bearer <token>`). */
  readonly claimOnSkip?: boolean;
  /** Etter et forkastet treff (`skip`) søkes det videre fra denne indeksen i stedet for treffets slutt: et forkastet treff skal ikke skjule et ekte treff som ligger inne i det forbrukte området (fiks-runde 1, A-L1). Må være større enn treffets start. */
  readonly resumeAfterSkip?: (m: RegExpExecArray) => number;
  readonly special?: "private_key";
  /** Verdien leses i kode rett etter treffet, ikke i regexen (se `spoken_code` og `codeValueEnd`). */
  readonly codeValue?: true;
  /** WP-SECFIX14: regelen legger bare til spenn. Den eier ingen tegn og forkastes ikke av eierskap, så ingen annen regel får mindre å si av den; spennene slås sammen (eldre typer beholder navnet). */
  readonly additive?: true;
  /** WP-SECFIX14: et tilleggsspenn (gruppen) fra samme treff, uten eierskap og uten å endre hvor søket fortsetter (se `KeyClass.base`). */
  readonly adds?: (m: RegExpExecArray) => boolean;
  /** Billig forhåndssjekk: uten dette kan regelen ikke treffe. */
  readonly guard?: RegExp;
}

// Leverandørfakta (token-formater) er `unverified` til offisiell dokumentasjon er lest (D-41). WP-SEC2: docs-vertene var utilgjengelige (nettverket blokkerte dem), så ALLE nye formater under er `unverified`.
const AUTH_SCHEME_WORDS = "Basic|Bearer|Digest|Negotiate|NTLM|Token|ApiKey|Api-Key|Bot|SSWS|OAuth|Splunk|GenieKey|Hawk|JWT|Key";
const SCHEME_ONLY = new RegExp(`^(?:${AUTH_SCHEME_WORDS}|AWS4-HMAC-SHA256)$`, "i");
const PLACEHOLDER = /^(?:true|false|null|none|undefined|n\/a|\*+|x+|\.{3,}|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[A-Za-z_]+%)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const startsWithMarker = (text: string): boolean => text.startsWith("[REDACTED");
/** `auth.js:41:11` i en stakksporing er en kildeplassering, ikke `NAVN: verdi` (WP-SEC2 K5: stakksporinger i en auth-modul ble tidligere redigert). */
/** `authentication_error: ANTHROPIC_API_KEY not set` er en feillinje, ikke `NAVN: verdi`: et navn som SLUTTER på error/failed/failure/exception/warning/message har aldri en hemmelighet som verdi (fiks-runde 1: `tasks.last_error` skannes nå, og en CLI-feil med et miljøvariabelnavn ble redigert). */
const ERROR_LABEL = /(?:^|[_.-])(?:error|errors|failed|failure|exception|warning|msg|message)\s*[:=]\s*["']?$/i;
const FILE_LOCATION = /\.(?:[cm]?[jt]sx?|py|java|go|rs|cs|rb|php|kt|swift|cc?|cpp|hh?|hpp|scala|sh)\s*:\s*\d+(?::\d+)*\)?[,;]?$/i;

/**
 * A-L9: `cond ? "api_key" : "short_lived_token"` er kode, ikke JSON: et JSON-nøkkelnavn følger aldri rett etter «?». N8 (fiks-runde 2): unntaket gjelder BARE når verdien ser ut som en identifikator (små bokstaver og understrek: `short_lived_token`,
 * `passphrase_required`): i en ternær er også den andre grenen en streng-literal med et navn. `ok? "password":"Hunter2Hunter2xyz"` (blandede bokstaver/sifre) og `x ? "api_key": "…"` med en tilfeldig verdi er ekte JSON-par og redigeres. Avveining: et passord av
 * kun små bokstaver og understrek rett etter en «?» går fortsatt forbi (sjeldent; sifre, store bokstaver, bindestrek og blanke gjør verdien til en ekte verdi).
 */
const TERNARY_BEFORE = /\?\s*$/;
const TERNARY_BRANCH_NAME = /^[a-z][a-z_]*[a-z]$/;
/** `"navn": "verdi"` (JSON-tekst): verdien redigeres når NAVNET er en hemmelighet (K3). Korte verdier under ikke-sterke navn (`"auth":"none"`) røres ikke, og heller ikke status-/plassholderverdier (`"password":"required"`, A-L9). */
function jsonPairSkipAs(m: RegExpExecArray, cls: KeyClass): boolean {
  const value = m[2] as string;
  if (value.length === 0 || startsWithMarker(value) || PLACEHOLDER.test(value)) return true;
  if (TERNARY_BRANCH_NAME.test(value) && TERNARY_BEFORE.test(m.input.slice(Math.max(0, m.index - 16), m.index))) return true;
  if (cls.authHeader) return !isAuthCredential(value); // `"authorization_header":"Basic …"` er en hemmelighet; `"auth_header":"X-Api-Key"` (et headernavn) er det ikke
  if (!cls.secret) return true;
  if (isBenignSecretValue(value, cls)) return true;
  return !cls.strong && value.length < 6;
}
const jsonPairSkip = (m: RegExpExecArray): boolean => {
  const cls = classifyKey(m[1] as string);
  return jsonPairSkipAs(m, cls.base ?? cls);
};
/** WP-SECFIX14: navn bare tilleggsregelen gjør hemmelige. */
const jsonPairAdds = (m: RegExpExecArray): boolean => {
  const cls = classifyKey(m[1] as string);
  return cls.base !== undefined && !jsonPairSkipAs(m, cls);
};
/** Skipper et forkastet JSON-par og fortsetter fra verdiens åpningsanførselstegn (`openLen` tegn før verdien): det kan være NESTE pars nøkkel (`"d":\n"password":"…"`). */
const resumeAtValueQuote = (openLen: number) => (m: RegExpExecArray): number => Math.max(m.index + 1, (m.indices?.[2]?.[0] ?? m.index + 1) - openLen);

/** K4: hex/base64 KUN med hemmelighetsord rett foran (aldri frittstående: hasher, digester, trace-id-er og UUID-er er overalt). */
/**
 * A-L9: ord rett foran nøkkelordet `key` som gjør en 40-/64-sifret heksverdi til en git-SHA/sjekksum (`commit key: <sha>`, `cache key: <digest>`), ikke en hemmelighet. N4 (fiks-runde 2): listen er SMAL og gjelder KUN selve ordet `key`. Den
 * første versjonen (`git|build|tree|parent|rev|sha|object|…` foran key/salt/hmac/seed/signature/token…) lot `build key: <64 hex>`, `git key: <40 hex>`, `digest hmac <64 hex>` og `tree seed <64 hex>` (reelle nøkler i CI-/byggkontekster) gå uredigert forbi.
 * Avveining: `git key: <sha>`/`sha key: <sha>` (en SHA kalt «nøkkel») redigeres nå; en tilfeldig hemmelighet kalt «build key» er sannsynligere enn en SHA kalt «git key».
 */
const GIT_CONTEXT = /(?:^|[^A-Za-z])(?:commit|cache|etag|checksum|digest)[ \t_-]{0,3}$/i;
const PLAIN_KEY_WORD = /^keys?\b/;
/** Verdiformen (felles for `secret_blob` og langnavn-regelen): hex må ha både sifre og A-F, base64 må være blandet bruk (sifre + små + store) uten for mange `/`/`-`/`_` og med minst 8 ulike tegn. `true` = ikke en hemmelighet. */
function blobShapeSkip(value: string): boolean {
  if (/^[0-9A-Fa-f]+$/.test(value)) return !(/\d/.test(value) && /[A-Fa-f]/.test(value));
  if (!(/\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value))) return true;
  const slashes = (value.match(/\//g) ?? []).length;
  const dashes = (value.match(/[-_]/g) ?? []).length;
  return slashes > value.length / 12 || dashes > value.length / 8 || new Set(value).size < 8;
}
function blobSkip(m: RegExpExecArray): boolean {
  const value = m[1] as string;
  if (startsWithMarker(value) || UUID.test(value)) return true;
  if ((value.length === 40 || value.length === 64) && /^[0-9A-Fa-f]+$/.test(value) && PLAIN_KEY_WORD.test(m[0]) && GIT_CONTEXT.test(m.input.slice(Math.max(0, m.index - 16), m.index))) return true;
  return blobShapeSkip(value);
}
/**
 * WP-HARD1 (SEC2b, N12): skip for langnavn-regelen (`m[1]` = navn + forbindelse, `m[2]` = verdien). Samme verdiform som `secret_blob`; en 40-/64-sifret heksverdi under et navn som ENDER på `commit|cache|etag|checksum|digest` + `key`
 * (`docker_build_layer_cache_key: <digest>`) er en sjekksum/git-SHA, ikke en hemmelighet (parallell til GIT_CONTEXT for det korte navnet). Forankret på navnets SLUTT (forbindelsen strippes først): et navn som bare INNEHOLDER `cache-key`
 * (`cache-key-encryption-signing-key: <hex>`) er fortsatt en hemmelighet og hoppes IKKE over (review B, L2).
 */
const LONG_NAME_GIT_CONTEXT = /(?:^|[_.-])(?:commit|cache|etag|checksum|digest)[_.-]keys?$/i;
/** Fjerner forbindelsen (`:`/`=`/`=>`/`is`/`er`), blanke og anførselstegn bak navnet, slik at skip-regelen forankres på SLUTTEN av selve navnet. */
const LONG_NAME_TAIL = /[ \t]*(?:(?:is|er|=>|[:=])[ \t]*)?["'`]?$/i;
function longNameBlobSkip(m: RegExpExecArray): boolean {
  const value = m[2] as string;
  if (startsWithMarker(value) || UUID.test(value)) return true;
  if ((value.length === 40 || value.length === 64) && /^[0-9A-Fa-f]+$/.test(value) && LONG_NAME_GIT_CONTEXT.test((m[1] as string).replace(LONG_NAME_TAIL, ""))) return true;
  return blobShapeSkip(value);
}

/** Tilfeldig kropp: både sifre, små og store bokstaver (base62). En vanlig identifikator/et ord har det aldri. */
const mixedRandom = (text: string): boolean => /\d/.test(text) && /[a-z]/.test(text) && /[A-Z]/.test(text);

/**
 * WP-SECFIX14: nøkkelnavn med ledd etter KEY (`encryption_key_v2`, `SIGNING_KEY_BASE64`, `stripe_live_key`, `service_role_key`, `…_KEY_ID`). Ledd som sier at verdien er en sti, en grense, et tidspunkt eller liknende
 * (`…_key_path`, `…_key_length`, `…_key_expires_at`) hopper over; korte ord teller bare etter et skille (`_at`), ellers ville `format` og `admin` truffet. Lineær: hvert forsøk leser høyst noen titalls tegn etter nøkkelordet.
 */
/** `=`, `:`, `=>` og `:=` mellom navn og verdi (verdien begynner da etter hele tegnet, så en allerede redigert verdi gjenkjennes). */
const ASSIGN_SIGN = "(?:=>|:=|[:=])";
const KEY_DETAIL =
  "path|paths|filepath|file|directory|prefix|length|size|bytes|count|type|name|names|version|days|seconds|minutes|hours|date|expires|expiry|expiresat|createdat|updatedat|rotatedat|rotation|algorithm|slots|script|field|column|actions|header|error|errors|missing|required|enabled|disabled|pattern|regex|" +
  "fingerprint|hash|digest|checksum|status|state|source|provider|label|format|hint|policy|limit|configured|exists|present|[_.-](?:at|min|max|len|dir|ref|uri|url|ttl|alg|mode|kind|last4)";
/** Ledd for miljø, kopi eller versjon mellom eieren og KEY (`signing_prod_key`, `apiStagingKey`). */
const KEY_COPY = "(?:(?:LIVE|TEST|TESTING|PROD|PRODUCTION|STAGING|STAGE|DEV|DEVELOPMENT|SANDBOX|QA|UAT|PREPROD|LOCAL|DEMO|BETA|OLD|NEW|CURRENT|PREVIOUS|PREV|NEXT|PRIMARY|SECONDARY|BACKUP|ROTATED|V?\\d{1,4})[_-]?)";
const NAMED_KEY = new RegExp(
  `(?:(?:(?<weak>SESSION|CLIENT|SERVICE|SHARED)|ENCRYPTION|ENCRYPT|SIGNING|MASTER|ACCESS|LICENSE|SERIAL|HMAC|WEBHOOK|BEARER|SSH|DEPLOY|GPG|PGP|JWT|CRYPTO|CIPHER)[_-]?${KEY_COPY}{0,3}|(?:API|PRIVATE)[_-]?${KEY_COPY}{1,3}|(?:STRIPE|SERVICE[_-]?ROLE)[A-Za-z0-9_.-]{0,24}?)KEY(?!WORD|BOARD|STROKE)(?![A-Za-z0-9_.-]{0,40}?(?:${KEY_DETAIL})(?![A-Za-z0-9_.-]))(?<tail>[A-Za-z0-9_.-]{0,64})\\s*${ASSIGN_SIGN}\\s*["'\`]?(?<value>[^\\s"'\`]{6,})`,
  "gid"
);
/** Miljøvariabler med store bokstaver: `…_KEY_<mer>` uansett forledd (`AWS_KEY_ID`, `PAYMENT_KEY_CURRENT`), unntatt de samme detaljleddene. */
const ENV_KEY_DETAIL =
  "PREFIX|PATH|PATHS|FILE|DIR|DIRECTORY|ROOT|NAME|NAMES|MAX|MIN|LEN|LENGTH|SIZE|BYTES|RE|REGEX|PATTERN|SCRIPT|SLOTS|COUNT|TTL|TYPE|ALG|ALGORITHM|URL|URI|REF|HEADER|FIELD|COLUMN|ACTIONS|ERROR|MISSING|REQUIRED|ENABLED|DISABLED|MODE|ROTATION|EXPIRES|EXPIRY|DAYS|SECONDS|MS|MINUTES|HOURS|DATE|AT|VERSION|FINGERPRINT|HASH|DIGEST|CHECKSUM|STATUS|STATE|SOURCE|PROVIDER|KIND|LABEL|FORMAT|HINT|POLICY|LIMIT|PRESENT|EXISTS|CONFIGURED|PREFIXES|FOOTER|DOMAIN|FRAGMENTS|DENY|SQL|MISMATCH|INVALID|ENV|SEPARATOR|CHARS|LIST|SET|MAP|FIELDS|PATTERNS";
// `GIT_CONFIG_KEY_0` er gits egen tabellform (navnet på en innstilling), ikke en nøkkel.
const ENV_KEY_TAIL = new RegExp(`(?<=[A-Z0-9])(?<!GIT_CONFIG)_KEY_(?!(?:[A-Z0-9]{1,32}_){0,6}(?:${ENV_KEY_DETAIL})(?![A-Z0-9_]))(?<tail>[A-Z0-9_]{1,64})\\s*${ASSIGN_SIGN}\\s*["'\`]?(?<value>[^\\s"'\`]{6,})`, "gd");

/** Et ledd (en sammenhengende klump av bokstaver og sifre) på minst 8 med begge deler. */
const randomPart = (value: string): boolean => value.split(/[^A-Za-z0-9]+/).some((part) => part.length >= 8 && /\d/.test(part) && /[A-Za-z]/.test(part));
/** Ser verdien tilfeldig ut: store, små og sifre i minst 12 tegn, eller et slikt ledd. */
const looksRandom = (value: string): boolean => {
  const solid = value.replace(/[^A-Za-z0-9]/g, "");
  return (solid.length >= 12 && mixedRandom(solid)) || randomPart(value);
};
/** Plassholdere (`${KEY}`, `<din nøkkel>`, `xxxxxx`) og typenavn i kode (`signingKey: string`) er ingen verdi. */
const TYPE_NAME = /^(?:string|number|boolean|object|unknown|undefined|Buffer|KeyObject|CryptoKey|Uint8Array)(?:\[\])?$/;
// Kodeuttrykk (kalles bare for verdier uten anførselstegn). Alle er forankret i begge ender av det de leser og har avgrensede ledd (lineært).
const CODE_LITERAL = /^(?:[[{(]|\/\^)/;
const CODE_CALL = /^[A-Za-z_$][\w$]{0,80}(?:\??\.[A-Za-z_$][\w$]{0,80}){0,8}!?\(/;
const CODE_MEMBER = /^[A-Za-z_$][\w$]{0,80}(?:\??\.[A-Za-z_$][\w$]{0,80}){1,8}!?$/;
/** En variabel (`accessKeyFromEnv`) eller konstant (`DEFAULT_SIGNING_KEY`). */
const CODE_VARIABLE = /^(?:[a-z]{1,60}(?:[A-Z][a-z]{0,60}){1,10}|[A-Z]{1,40}(?:_[A-Z0-9]{1,40}){1,12})$/;
/** En typeannotasjon etter `:` (`TestKey`, `KeyUsage[]`, `ReadonlySet<string>`). */
const CODE_TYPE = /^(?:[A-Z][a-z]{1,40}(?:[A-Z][a-z]{0,40}){1,8}|[A-Za-z]{1,60}(?=<|\[\]))(?:<\S{0,200})?(?:\[\]){0,4}$/;
/** Typenavn med tall etter `:`: bare kjente lengder og kurver, ellers ville et tilfeldig ord med sifre passert. */
const CODE_TYPE_SIZED = /^(?:(?:Uint8Clamped|BigInt64|BigUint64|Uint(?:8|16|32)|Int(?:8|16|32)|Float(?:32|64))Array|(?:Ed|X)(?:25519|448)(?:Private|Public)Key)(?:<\S{0,200})?(?:\[\]){0,4}$/;
/** Oppslag (`keys[0]`, `os.environ["X"]`, `Optional[str]`): et navn rett fulgt av `[`. */
const CODE_INDEX = /^[A-Za-z_$][\w$]{0,80}(?:\??\.[A-Za-z_$][\w$]{0,80}){0,8}(?:!|\?\.)?\[/;
/** Sti i et navnerom (`config::KEY`, `SigningKey::from_bytes(…)`). */
const CODE_SCOPE = /^[A-Za-z_$][\w$]{0,80}::/;
/** En filsti (`~/…`, `./…`, `../…`) eller et nøkkelfilnavn (`.pem`, `.key`, `.pub`). */
const CODE_FILE = /^(?:~\/|\.{1,2}\/)|\.(?:pem|key|pub)$/;
/** Ord i liten skrift med skilletegn mellom (`current-user`, `jarvis.session`): et navn, ikke en nøkkel. */
const SLUG = /^[a-z]{1,40}(?:[-_.:/][a-z]{1,40}){1,10}[-_.:/]?$/;

const isCodeExpression = (value: string, input: string, at: number): boolean => {
  if (CODE_LITERAL.test(value) || CODE_CALL.test(value) || (CODE_VARIABLE.test(value) && !looksRandom(value))) return true;
  if (CODE_INDEX.test(value) && !looksRandom(value)) return true;
  if ((CODE_SCOPE.test(value) || CODE_FILE.test(value)) && !randomPart(value)) return true;
  if (CODE_MEMBER.test(value)) return !value.split(/\??\./).some(looksRandom);
  let sign = at - 1;
  while (sign >= 0 && " \t".includes(input.charAt(sign))) sign -= 1;
  return input.charAt(sign) === ":" && (CODE_TYPE.test(value) || CODE_TYPE_SIZED.test(value));
};

/**
 * Tilleggsreglene for navn med KEY (`NAMED_KEY`/`ENV_KEY_TAIL`) hopper over det som ikke er en nøkkelverdi: plassholdere, typenavn og maler, kodeuttrykk uten anførselstegn, ledd bak KEY som ikke sier miljø eller versjon
 * (`_KEY_THEME`) med en verdi som ikke ser tilfeldig ut, og (bare for `session`/`client`/`service`/`shared` uten ledd bak) navn av ord. Skilletegn bak verdien teller ikke.
 */
const notKeyValue = (m: RegExpExecArray): boolean => {
  const groups = m.groups as Record<string, string | undefined>;
  const raw = groups["value"] as string;
  // Skilletegnene i slutten tas bakfra: et `[…]+$`-uttrykk ville prøvd fra hver posisjon i en lang rekke (kvadratisk).
  let end = raw.length;
  while (end > 0 && ";,.)".includes(raw.charAt(end - 1))) end -= 1;
  const value = raw.slice(0, end);
  if (PLACEHOLDER.test(value) || TYPE_NAME.test(value) || value.includes("${")) return true;
  const at = (m.indices as RegExpIndicesArray).groups?.["value"]?.[0] as number;
  if (!"\"'`".includes(m.input.charAt(at - 1)) && isCodeExpression(value, m.input, at)) return true;
  const tail = keyWords(groups["tail"] as string);
  if (!tail.every(isKeyTailWord)) return !looksRandom(value);
  return groups["weak"] !== undefined && tail.length === 0 && SLUG.test(value);
};

/**
 * En merket sikkerhetskode uten kort ved siden av: CVV/CVC/CCV, valgfrie fyllord, så et skilletegn (`:`, `=`, `>`, `|`, «er», «is») og tre eller fire sifre. Uten skilletegn er det vanlig tekst (`CVC 500 MNOK`); ved et kort
 * tas koden likevel av `secret-scan-card-data.ts`.
 */
const CVV_ALONE = new RegExp(
  "(?:(?:(?<![A-Za-z])|(?<=\\\\[nrt]))(?:[Cc][Vv][VvCc]|[Cc][Cc][Vv])|(?<=%5[Bb])[Cc][Vv][VvCc]|(?<=[a-z])C[Vv][VvCc])2?" +
    "(?:[ ._-]{0,2}(?:[Kk]oden?|[Cc]ode|[Nn]ummer(?:et)?|[Nn]umber|[Tt]all(?:et)?|[Nn]r\\.?))?(?:[ ]{0,3}\\([^()\\r\\n]{0,30}\\))?(?:[ ]+(?:din|ditt|mitt|min))?" +
    "(?:[ ]+(?:for|på|of|on|til)(?:[ ]+(?:the|your|my|this))?[ ]+(?:card|kort(?:et)?))?(?:%5[Dd]|\\])?[ \\t\"'\\\\)\\]*_]{0,4}" +
    "(?:(?:er|is)(?![a-zæøå])(?:[ \\t]{0,4}[:=]|[ \\t]{1,4})|[:=>|]{1,2})[ \\t\"'\\\\*_|]{0,6}(\\d{3,4})(?!\\d|[.,]\\d)",
  "dg"
);
const UNIT_AFTER = new RegExp(`^${UNIT_BODY}`, "i");
/** Et beløp, en mengde eller et årstall i en setning er ikke en kode (`CVC: 500 MNOK`, `CVC: 2019 var …`). */
const notCvvValue = (m: RegExpExecArray): boolean => {
  const value = m[1] as string;
  const end = (m.indices as RegExpIndicesArray)[1]?.[1] as number;
  const after = m.input.slice(end, end + 40);
  return UNIT_AFTER.test(after) || (/^(?:19|20)\d\d$/.test(value) && /^[ \t]{1,4}\p{L}/u.test(after));
};

const PATTERNS: ReadonlyArray<PatternDef> = [
  { kind: "private_key", special: "private_key" },
  // N1 (fiks-runde 2): header-segmentet er BEGRENSET (`{8,1024}`). Uten tak kan `eyJ` STARTE hvor som helst i `eyJ-eyJ-eyJ-…`, og hver start leser (og baktracker over) resten av løperen: kvadratisk (32 KB 303 ms, x4 per dobling).
  // Med taket koster hver start høyst ca. 1024 tegn (lineært; selve regexen 0,6 s/MB og hele skanningen ca. 1,4 s/MiB på verste kjente form `eyJ-`xN). Reviewerens variant (lookbehind `(?<![A-Za-z0-9_-]{24})` foran `eyJ`) er raskere (0,06 s/MB), men lot hvert JWT bak 24 eller flere tegn
  // av klassen (`<24+ tegn>-eyJ…`) gå uredigert forbi: et billig omgåelsestriks. Avveining: et header-segment over 1024 tegn (x5c-sertifikatkjeder i JWS-hoder; ikke legitimasjon) fanges ikke av denne regelen; vanlige JWT-hoder er 36-600 tegn (DPoP med RSA-nøkkel ca. 600).
  // Nyttelast og signatur er ubegrenset, men nås bare etter et gyldig `header.eyJ`, og hver løper (adskilt av punktum) leses høyst tre ganger.
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,1024}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { kind: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{10,}\b/g },
  { kind: "openai_key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { kind: "stripe_key", re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bwhsec_[A-Za-z0-9]{16,}\b/g },
  { kind: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "telegram_bot_token", re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { kind: "enrollment_ticket", re: /\benr_[A-Za-z0-9_-]{30,}\b/g },
  { kind: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi },
  // WP-SEC2 (K4), alle `unverified` (ikke lest i offisiell dokumentasjon; kjent offentlig praksis): SendGrid `SG.<22>.<43>`, npm `npm_<36>`, GitLab `gl<type>-<20+>`, Google OAuth (`ya29.`, `GOCSPX-`, `1//0`), Slack app-token `xapp-`, Hugging Face `hf_`.
  { kind: "sendgrid_key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g },
  { kind: "npm_token", re: /\bnpm_[A-Za-z0-9]{30,}\b/g },
  { kind: "gitlab_token", re: /\bgl(?:pat|dt|rt|ptt|ft|imt|agent|cbt|soat|oas)-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "google_oauth_token", re: /(?<![A-Za-z0-9_])(?:ya29\.[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{20,}|1\/\/0[A-Za-z0-9_-]{30,})/g },
  { kind: "slack_app_token", re: /\bxapp-\d-[A-Za-z0-9-]{20,}\b/g },
  { kind: "huggingface_token", re: /\bhf_[A-Za-z0-9]{30,}\b/g },
  // Fiks-runde 1 (review A, M4): connector-leverandørenes formater (docs/INTEGRATIONS.md: Notion, Linear, Sentry, Tavily, Groq, Atlassian, Brave, Twilio, Telnyx, HubSpot, Dropbox, Discord, Slack, Resend, Meta) FRITTSTÅENDE, uten nøkkelord foran
  // (eieren limer en nøkkel i chat uten «TOKEN=»). ALLE `unverified`: leverandørdokumentasjonen kunne ikke leses (ingen nett), formene er kjent offentlig praksis. Hver regel er STRENG (tegnklasse + minstelengde); der prefikset er kort
  // eller vanlig (`secret_`, `re_`, `BSA`, Discord) kreves en tilfeldig kropp (sifre og bokstaver) så en vanlig identifikator ikke treffes.
  { kind: "notion_token", re: /\b(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{40,})\b/g, skip: (m) => m[0].startsWith("secret_") && !mixedRandom(m[0].slice(7)) },
  { kind: "linear_token", re: /\blin_(?:api|oauth)_[A-Za-z0-9]{32,}\b/g },
  { kind: "sentry_token", re: /\bsntry[su]_[A-Za-z0-9+/=_-]{40,}/g },
  { kind: "tavily_key", re: /\btvly-[A-Za-z0-9_-]{28,}\b/g },
  { kind: "groq_key", re: /\bgsk_[A-Za-z0-9]{40,}\b/g },
  { kind: "atlassian_token", re: /\bATATT[A-Za-z0-9_=-]{60,}/g },
  { kind: "brave_key", re: /\bBSA[A-Za-z0-9_-]{27,}\b/g, skip: (m) => !(/\d/.test(m[0]) && /[A-Za-z]/.test(m[0].slice(3))) },
  { kind: "twilio_sid", re: /\b(?:SK|AC)[0-9a-f]{32}\b/g },
  { kind: "telnyx_key", re: /\bKEY0[A-Za-z0-9]{28,}(?:_[A-Za-z0-9]{16,})?\b/g },
  { kind: "hubspot_token", re: /\bpat-[a-z]{2}\d-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  { kind: "dropbox_token", re: /(?<![A-Za-z0-9_.-])sl\.[A-Za-z0-9_-]{100,}/g },
  { kind: "discord_bot_token", re: /\b[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}\b/g, skip: (m) => !mixedRandom(m[0]) },
  { kind: "webhook_url", re: /\b(?:https?:\/\/)?(?:hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{15,22}\/[A-Za-z0-9_-]{50,})/g },
  { kind: "resend_key", re: /\bre_[A-Za-z0-9_]{28,}\b/g, skip: (m) => !mixedRandom(m[0].slice(3)) },
  { kind: "meta_token", re: /\bEAA[A-Za-z0-9]{80,}\b/g },
  // age (prosjektets egen SOPS/age): bech32-alfabetet, `AGE-SECRET-KEY-1` + 58 tegn (50-70 godtatt fordi lengden er `unverified`). Den OFFENTLIGE nøkkelen (`age1…`) er ingen hemmelighet.
  { kind: "age_secret_key", re: /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{50,70}\b/gi },
  // Azure: `AccountKey=…`/`SharedAccessKey=…` i tilkoblingsstrenger og `sig=` i SAS-URL-er (`sv=<dato>&…&sig=…`). `unverified`.
  { kind: "azure_key", re: /\b(?:AccountKey|SharedAccessKey|PrimaryMasterKey|SecondaryMasterKey)\s*=\s*["']?([^\s;"']{16,})/gid, group: 1 },
  { kind: "azure_key", re: /\bsv=\d{4}-\d{2}-\d{2}[^\s"'<>]{0,600}?[?&;]sig=([A-Za-z0-9%+/=_-]{20,})/gd, group: 1 },
  // Gjennomgang av PR #316 (L-1): URL med passord i «bruker:passord@vert» (https://admin:…@…, postgres://u:…@db/…, redis://:pw@…, også tomt brukernavn). Kun PASSORDET fjernes (skjema, bruker og vert beholdes).
  // Begrenset (målt lineær i skaleringsfuzzen): skjemanavnet er begrenset (`{0,31}`), brukernavnet kan ikke inneholde «/», «:» eller «@», og passordet stopper ved «/», «@» eller mellomrom.
  { kind: "url_credentials", re: /(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]*:)([^\s/@]+)(?=@)/gid, group: 2 },
  // WP-SEC2 (K3): `Authorization: <skjema> <credential>` for ALLE skjemaer - kun credential redigeres, ikke «Bearer»/«Basic». Skjemaer med flere parametre (Digest, AWS4-HMAC-SHA256, Hawk, OAuth) redigeres til linjeslutt.
  // «Eier» (claim) er hele skjema+credential, så navn=verdi-mønsteret under ikke tar ordet «Bearer» (den gamle feilen: «Authorization: Bearer abc123» ble «[REDACTED] abc123»).
  { kind: "authorization_header", re: /\b(?:Proxy-)?Authorization["']?[ \t]*[:=][ \t]*["']?((?:Digest|AWS4-HMAC-SHA256|Hawk|OAuth)[ \t]+([^\r\n]{3,2000}))/gid, group: 2, claim: 1, claimOnSkip: true, skip: (m) => startsWithMarker(m[2] as string) },
  {
    kind: "authorization_header",
    re: new RegExp(`\\b(?:Proxy-)?Authorization["']?[ \\t]*[:=][ \\t]*["']?((?:(?:${AUTH_SCHEME_WORDS})[ \\t]+)?([^\\s"']{3,}))`, "gid"),
    group: 2,
    claim: 1,
    claimOnSkip: true,
    // A-L7: kun en REELL, lukket plassholderform er unntatt (`<token>`, `${TOKEN}`, `{{ token }}`, `...`); et ekte token som tilfeldigvis starter med `<`, `{`, `$`, `%` eller `[` redigeres.
    skip: (m) => {
      const credential = m[2] as string;
      if (startsWithMarker(credential) || SCHEME_ONLY.test(credential)) return true;
      const at = m.indices?.[2]?.[0];
      return at !== undefined && isAuthPlaceholder(m.input.slice(at, at + 140));
    }
  },
  // A-L1: «name=»-kravet står i REGEXEN (lookahead), ikke i skip: et godartet `Cookie: <prosa>` forbruker da ikke resten av linjen og skjuler ikke en ekte cookie senere på linjen (`Cookie: godkjent av styret og Cookie: sid=…`).
  { kind: "cookie_header", re: /\b(?:Set-)?Cookie[ \t]*:[ \t]*(?=[A-Za-z0-9_.~%+-]{1,64}=)([^\r\n]{1,2000})/gid, group: 1, skip: (m) => startsWithMarker(m[1] as string) },
  // WP-SEC2 (K3): JSON-tekstform `"navn": "verdi"` (anførselstegn mellom navn og kolon gjør at NAVN=verdi under ikke ser den), også enkle anførselstegn og dobbelt-escapet JSON (`\"navn\":\"verdi\"`).
  { kind: "named_secret", re: /"([^"\\\r\n]{1,80})"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\.)*)"/gd, group: 2, skip: jsonPairSkip, adds: jsonPairAdds, resumeAfterSkip: resumeAtValueQuote(1) },
  { kind: "named_secret", re: /'([^'\\\r\n]{1,80})'[ \t\r\n]*:[ \t\r\n]*'((?:[^'\\]|\\.)*)'/gd, group: 2, skip: jsonPairSkip, adds: jsonPairAdds, resumeAfterSkip: resumeAtValueQuote(1) },
  { kind: "named_secret", re: /\\"([^"\\\r\n]{1,80})\\"[ \t\r\n]*:[ \t\r\n]*\\"((?:[^"\\]|\\(?!"))*)\\"/gd, group: 2, skip: jsonPairSkip, adds: jsonPairAdds, resumeAfterSkip: resumeAtValueQuote(2) },
  // `NAVN=verdi` / `NAVN: verdi` der NAVN ser ut som en hemmelighet - kun verdien fjernes.
  // Gjennomgang av WP-A (D-451): prefikset/suffikset er BEGRENSET (`{0,64}`). Uten tak er `[A-Za-z0-9_.-]*` + `\b` kvadratisk på lange tekster uten nøkkelord: 64 KB «a.b.…» tok 5 s og 500 KB «lege-…» 143 s per klassifisering.
  { kind: "named_secret", re: /\b([A-Za-z0-9_.-]{0,64}(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH)[A-Za-z0-9_.-]{0,64}\s*[:=]\s*["']?)([^\s"']{6,})/gid, group: 2, skip: (m) => FILE_LOCATION.test(m[0]) || ERROR_LABEL.test(m[1] as string) },
  // Miljøvariabel-stil med KEY i navnet (STORE BOKSTAVER, så «monkey=...» ikke treffer): INFISICAL_ENCRYPTION_KEY=..., AKEY_ID=... Navnet slutter på `_KEY`, eller har `KEY_<mer>` rett etter en bokstav eller et siffer (`AWS_KEY_ID`, med
  // understrek på begge sider, treffes ikke av denne regelen). KEY-kravet står i en lookahead foran ETT sammenhengende navn (`[A-Z0-9_]*`), så navnet leses én gang: den tidligere formen med to ubegrensede ledd før KEY baktracket kvadratisk.
  { kind: "named_secret", re: /\b(?=[A-Z](?:[A-Z0-9]|_[A-Z0-9])*?(?:_KEY(?![A-Z0-9_])|KEY_[A-Z0-9_]))([A-Z][A-Z0-9_]*\s*[:=]\s*["']?)([^\s"']{6,})/gd, group: 2 },
  // Naturlig språk (norsk/engelsk): «passordet mitt er X», «password: X», «kodeord er X». Vanlige statusord etter «er» («passordet er sendt til deg», «password is required») er ikke hemmeligheter (D-451).
  { kind: "spoken_password", re: /\b(?:passord(?:et)?(?:\s+mitt)?|password|kodeord(?:et)?)(?:\s+(?:min|mi|mitt|di|ditt|din|vår))?\s*(?:er|is|[:=])\s*["']?(?!(?:sendt|satt|endret|påkrevd|krevd|riktig|feil|ugyldig|utløpt|glemt|nullstilt|required|invalid|incorrect|wrong|expired|set|sent|changed|reset|missing|empty|tomt|too|not)(?![A-Za-zæøåÆØÅ0-9]))([^\s"',.;]{4,})/gid, group: 1 },
  // Gjennomgang av WP-A (D-451): også bestemte former («PIN-koden er …») og BankID-/engangskoder. En kode har SIFFER; «engangskoden er sendt til deg» og «Pin er satt til høy» er ikke koder.
  // Lineær tid: regexen slutter der verdien begynner (verdien og sifferkravet leses i kode, `codeValueEnd`). Negativ lookahead foran nøkkelordet: et `pinkode`/`bankidkode`/`engangskode` som står i samme bokstavløp som et tidligere slikt
  // nøkkelord (`\b` faller ved æ/ø/å) kan ikke nå noe det tidligere ikke når, og leses ikke på nytt.
  { kind: "spoken_code", codeValue: true, re: /\b(?!(?=pinkode|bankidkode|engangskode)(?<=(?<![A-Za-z0-9_])(?:pin-?kode|bankid-?kode|engangskode)[a-zæøå]*?))(?:pin(?:-?kode[a-zæøå]*)?|bankid-?kode[a-zæøå]*|engangskode[a-zæøå]*)(?:\s+(?:min|mi|mitt|di|ditt|din|vår))?(?:\s+(?:fra|på|til|for)\s+[A-Za-zæøåÆØÅ-]{2,20}){0,2}\s*(?:er|is|[:=])\s*["']?(?=[^\s"',.;]{4})/gi },
  // WP-SEC2 (K4): hex (≥ 32) og base64 (≥ 32, blandet bruk av store/små bokstaver og sifre) KUN rett etter et hemmelighetsord («the signing secret is …», «key: …», «nøkkel …»). Frittstående hex/base64 røres ikke (hasher/digester/trace-id-er).
  // Fiks-runde 1 (A-M3): også norske BESTEMTE/SAMMENSATTE former («nøkkelen min er …», «tokenet er …», «hemmeligheten: …», «API-nøkkelen: …», «signeringsnøkkelen er …», «nøkler: …») - derfor uten venstre `\b` (sammensetninger) og med
  // valgfritt suffiks. UTEN lat venstre-prefiks: en variant med `{0,20}?` felte K6-ytelsestesten (3,6 s).
  // N1 (fiks-runde 2): `(?<![A-Za-z0-9+/_-]{24})` foran nøkkelordet = «ikke inne i en lang løper av blob-tegnklassen». Uten den kan `key` STARTE hvor som helst i `key-key-key-…===`: blob-delen `{32,}` leser hele resten av løperen, den avsluttende
  // `(?!…)` feiler (tredje `=`), og hver start baktracker O(N): kvadratisk (40 KB 1,7 s, x4 per dobling; likt for token/secret/password/passord/hemmelighet/AGE-SECRET-KEY-1 med `-` og `/`). Nå gir en løper høyst noen få starter (nøkkelord
  // innenfor de første 24 tegnene). Avveining: et nøkkelord rett etter 24 eller flere tegn av klassen (`<24+ tegn>_secret <blob>`) gir ikke treff her (`NAVN=verdi`-reglene dekker `…_secret: <blob>` fortsatt, og `i`-flagget der gjør dem skiftuavhengige).
  { kind: "secret_blob", re: /(?<![A-Za-z0-9+/_-]{24})(?:secret|key|token|password|passwd|passord|credential|hmac|salt|pepper|signature|seed|nøkkel|nøkl(?:er|ene)|hemmelighet)(?:s|en|et|er|ene)?\b(?:[ \t]{1,3}(?:min|mi|mitt|di|ditt|din|vår|my|our))?[ \t]{0,8}(?:(?:is|er|=>|[:=-])[ \t]{0,8})?["'`]?([0-9A-Fa-f]{32,}|[A-Za-z0-9+/_-]{32,}={0,2})(?![A-Za-z0-9+/_=-])/gid, group: 1, skip: blobSkip },
  // WP-HARD1 (SEC2b, N12): komplement til lookbehind-en over. `secret_blob` hopper bevisst over et nøkkelord bak >= 24 tegn av løperklassen (N1-vernet mot kvadratisk tid), og tapte dermed lange konfig-navn som
  // `database_encryption_master_key: <hex>`, `cloudflare_zone_signing_key = <base64>`, `…_hmac`/`…_salt`/`…_seed`/`…_pepper`. Denne regelen tar nøyaktig dem: NAVNET må starte der en løper starter (`(?<![A-Za-z0-9+/_.-])`: ÉN start pr løper, så
  // `key-key-key-…===` gir ikke O(N) starter), er 24-127 tegn av løperklassen (`[A-Za-z0-9+/_.-]`, samme klasse som lookbehind-en, så også `secret/data/prod/master_key`) rett FØR nøkkelordet (dekker 24-127 av tegnene foran nøkkelordet; lookbehind-en over dekker 0-23, og over 127 er den pinnede grensen), og nøkkelordet må stå SIST i navnet rett før verdien
  // (`:`/`=`/`=>`/`is`/`er` eller bare blank, som `secret_blob`). Prefikset er BEGRENSET (`{24,127}`): høyst ca. 100 baktrackingtrinn pr løper. Avveining (pinnet i `wphard1-sec2b-long-names.test.ts` (2)): et nøkkelord bak >= 128 tegn av løperklassen fanges IKKE av denne regelen, og heller ikke av `NAVN=verdi`-/nøkkelnavn-reglene (målt: `<130 tegn>_key: <hex>` lekker, også som JSON-nøkkel); kjente, praktisk talt ikke-forekommende navnelengder.
  { kind: "secret_blob", re: /(?<![A-Za-z0-9+/_.-])([A-Za-z0-9+/_.-]{24,127}(?:secret|key|token|password|passwd|passord|credential|hmac|salt|pepper|signature|seed|nøkkel|nøkl(?:er|ene)|hemmelighet)(?:s|en|et|er|ene)?\b[ \t]{0,8}(?:(?:is|er|=>|[:=])[ \t]{0,8})?["'`]?)([0-9A-Fa-f]{32,}|[A-Za-z0-9+/_-]{32,}={0,2})(?![A-Za-z0-9+/_=-])/gid, group: 2, skip: longNameBlobSkip },
  // WP-SECFIX14: nøkkelnavn med ledd etter KEY (se `NAMED_KEY`). Sist i listen, så de eldre typene beholder navnet når spennene slås sammen.
  { kind: "named_secret", additive: true, guard: /key/i, re: NAMED_KEY, group: 3, skip: notKeyValue },
  { kind: "named_secret", additive: true, guard: /_KEY_/, re: ENV_KEY_TAIL, group: 2, skip: notKeyValue },
  // WP-SECFIX14: magnetstripespor 1 (`B<nummer>^NAVN^utløp/data`): nummeret står limt til bokstaven, så hele sporet fjernes her.
  { kind: "card_data", additive: true, guard: /\^/, re: /(?<![A-Za-z0-9])(%?[Bb]\d{13,19}\^[^^\r\n]{2,26}\^\d{4,60})/dg, group: 1 },
  // En merket sikkerhetskode (CVV/CVC) er sensitiv også uten kortnummer ved siden av (kortnummernære felt for øvrig: `secret-scan-card-data.ts`).
  { kind: "card_data", additive: true, guard: /cv[vc]|ccv/i, re: CVV_ALONE, group: 1, skip: notCvvValue }
];

/** Tegnene som avslutter verdien i `spoken_code` (se `codeValueEnd`). */
const CODE_VALUE_END = /[\s"',.;]/;

/**
 * Dedikert kortnummerpass (Luhn) - kjøres sist. Regelen er IKKE utvidet i WP-SEC2 (kun innsnevret: en UUID er aldri et kortnummer, se `insideUuid`). WP-SECFIX14: i tillegg søkes kort skrevet slik kort skrives, eller i grupper på minst
 * fire sifre, fra HVERT sifferløp med utstedersiffer (`writtenCardsIn`), også når en annen regel har tatt begynnelsen: `CARD_RE` tar det lengste treffet og går forbi resten når Luhn ikke går opp.
 */
const CARD_RE = /\b(?:\d[ -]?){13,19}\b/g;
/** Utstedersifrene de store kortnettverkene bruker (2200-2204, 2221-2720, 30, 34-39, 4, 5, 6): kreves for nummer blant andre tall, så årstall, telefonlister og ordrenumre sjelden regnes som kort. */
const CARD_ISSUER = /^(?:4|5|6|3[04-9]|2(?:20[0-4]|22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720))/;
const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const isHexOrHyphen = (c: number): boolean => c === 0x2d || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/**
 * Et siffertreff som ligger inne i en UUID (`fin-pi-47015187-4988-4107-9302-…`) er ingen kortnummer: de første gruppene i en UUID kan bestå bare av sifre og (10 % av gangene) bestå Luhn. WP-SEC2 skanner mer tekst enn før
 * (feilårsaker i ledger/audit), og en UUID-id i en `tool_failed:possible_duplicate_of:<id>`-grunn ble tilfeldig til `[REDACTED:card_number]` (oppdaget av `modules/finance/test/wpf1-review-fixes.test.ts`).
 * Fiks-runde 1 (review B, M2): UUID-treffet må OVERLAPPE siffer-kandidaten. En UUID et sted i nabolaget (`kort 4111 1111 1111 1111 <uuid>`, `4111111111111111-<uuid>`, `<uuid>-4111111111111111`) gjør ikke kortet til en del av UUID-en.
 */
function insideUuid(text: string, start: number, end: number): boolean {
  let a = start;
  while (a > 0 && start - a < 40 && isHexOrHyphen(text.charCodeAt(a - 1))) a -= 1;
  let b = end;
  while (b < text.length && b - end < 40 && isHexOrHyphen(text.charCodeAt(b))) b += 1;
  for (const m of text.slice(a, b).matchAll(UUID_SHAPE)) {
    const us = a + (m.index ?? 0);
    if (us < end && us + m[0].length > start) return true;
  }
  return false;
}

/** Et enkeltstående tall som ER et kortnummer: 13-19 sifre, utstedersiffer og Luhn (brukes av den strukturerte skanningen på tallverdier). */
export function isCardNumber(digits: string): boolean {
  return /^\d{13,19}$/.test(digits) && CARD_ISSUER.test(digits) && luhnValid(digits);
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const KIND_IDS: ReadonlyMap<string, number> = (() => {
  const ids = new Map<string, number>();
  for (const p of PATTERNS) if (!ids.has(p.kind)) ids.set(p.kind, ids.size + 1);
  ids.set("card_number", ids.size + 1);
  return ids;
})();
/** Alle typer (`kind`) skanneren kan rapportere (regelenes typer pluss `card_number`). Skaleringsfuzzen (`wpsec2-fix2-scaling.test.ts`) krever minst ett adversarielt motiv per type, så en ny regel kan ikke komme uten å bli skalerings-testet. */
export const SECRET_KINDS: readonly string[] = [...KIND_IDS.keys()];
const KIND_ORDER: ReadonlyMap<string, number> = (() => {
  const order = new Map<string, number>();
  PATTERNS.forEach((p, i) => { if (!order.has(p.kind)) order.set(p.kind, i); });
  order.set("card_number", PATTERNS.length);
  return order;
})();
/** Lavest av alle: et `additive` spenn gir aldri et annet funn navnet (se `PatternDef.additive`). */
const ADDITIVE_ORDER = PATTERNS.length + 1;

// ---------------------------------------------------------------------------------------------------------------------
// Klemt visning (K2a): prefiks-forankrede regler som «vandrer» over blanke mellom token-tegn
// ---------------------------------------------------------------------------------------------------------------------

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isUpper = (c: number): boolean => c >= 0x41 && c <= 0x5a;
const isAlnum = (c: number): boolean => isDigit(c) || isUpper(c) || (c >= 0x61 && c <= 0x7a);
const isAlnumUnderscore = (c: number): boolean => isAlnum(c) || c === 0x5f;
const isAlnumDash = (c: number): boolean => isAlnum(c) || c === 0x2d;
const isAlnumDashUnderscore = (c: number): boolean => isAlnum(c) || c === 0x2d || c === 0x5f;
const isAlnumDashUnderscoreDot = (c: number): boolean => isAlnumDashUnderscore(c) || c === 0x2e;
const isUpperDigit = (c: number): boolean => isDigit(c) || isUpper(c);

interface SqueezeRule {
  readonly kind: string;
  readonly prefix: RegExp;
  readonly body: (c: number) => boolean;
  /** Minste kropp (tegn etter prefikset) for å godta et treff. */
  readonly min: number;
  readonly max: number;
  /**
   * FAST kroppslengde (`unverified`: ghp_ = 36, github_pat_ = 82, AKIA/ASIA = 16, npm_ = 36). Et delt token godtas KUN når den sammenslåtte kroppen er EKSAKT `fixed` tegn (aldri over): prosa etter et token som er ferdig, eller et
   * prefiks nevnt i en setning, gir da (nesten) aldri et treff. Et delt token av ikke-standard lengde fanges derfor ikke av klemt visning (det som står sammenhengende fanges fortsatt av det ordinære mønsteret): kjent gap.
   * Uten `fixed` (variable formater) krysses en blank-rekke kun mens kroppen er kortere enn `min` og neste fragment er langt (minst 8 tegn) eller ser ut som en token-hale (siffer/store bokstaver midt i), eller når kroppen allerede
   * er `min` eller lengre og fragmentet ser ut som en token-hale.
   */
  readonly fixed?: number;
  /** JWT: tre deler adskilt av punktum; en blank-rekke krysses også mens strukturen er ufullstendig (færre enn to punktum, eller en signatur under 8 tegn). */
  readonly jwt?: boolean;
  /** Treffet skal ikke ende midt i et fragment (AKIA har eksakt lengde). */
  readonly strictEnd?: boolean;
  /** JWT: sluttsjekk av strukturen mot dette mønsteret. */
  readonly validate?: RegExp;
}

/** Høyst så mange blank-rekker krysses i ett treff. */
const SQUEEZE_MAX_GAPS = 8;

const tokenTail = (fragment: string): boolean => /\d/.test(fragment) || /[A-Z]/.test(fragment.slice(1));

const SQUEEZE_RULES: ReadonlyArray<SqueezeRule> = [
  { kind: "jwt", prefix: /eyJ/g, body: isAlnumDashUnderscoreDot, min: 29, max: 4096, jwt: true, validate: /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { kind: "github_token", prefix: /gh[pousr]_/g, body: isAlnum, min: 20, max: 36, fixed: 36 },
  { kind: "github_token", prefix: /github_pat_/g, body: isAlnumUnderscore, min: 20, max: 82, fixed: 82 },
  { kind: "anthropic_key", prefix: /sk-ant-/g, body: isAlnumDashUnderscore, min: 10, max: 400 },
  { kind: "openai_key", prefix: /sk-(?:proj-)?/g, body: isAlnumDashUnderscore, min: 20, max: 400 },
  { kind: "slack_token", prefix: /xox[abprs]-/g, body: isAlnumDash, min: 10, max: 160 },
  { kind: "aws_access_key", prefix: /AKIA|ASIA/g, body: isUpperDigit, min: 16, max: 16, fixed: 16, strictEnd: true },
  { kind: "sendgrid_key", prefix: /SG\./g, body: isAlnumDashUnderscoreDot, min: 33, max: 120 },
  { kind: "npm_token", prefix: /npm_/g, body: isAlnum, min: 30, max: 36, fixed: 36 },
  { kind: "gitlab_token", prefix: /gl(?:pat|dt|rt|ptt|ft|imt|agent|cbt|soat|oas)-/g, body: isAlnumDashUnderscore, min: 20, max: 120 },
  { kind: "huggingface_token", prefix: /hf_/g, body: isAlnum, min: 30, max: 80 },
  // Fiks-runde 1 (A-L5): resten av token-familiene med et fast prefiks. `unverified` (lengdene: sk_live_ ≥ 16, whsec_ ≥ 16, xapp-<n>- ≥ 20, AIza = 35, telegram <8-10 siffer>:<35>, enr_ ≥ 30, ya29. ≥ 20).
  { kind: "stripe_key", prefix: /(?:sk|rk|pk)_(?:live|test)_/g, body: isAlnum, min: 16, max: 100 },
  { kind: "stripe_key", prefix: /whsec_/g, body: isAlnum, min: 16, max: 100 },
  { kind: "slack_app_token", prefix: /xapp-\d-/g, body: isAlnumDash, min: 20, max: 200 },
  { kind: "google_api_key", prefix: /AIza/g, body: isAlnumDashUnderscore, min: 35, max: 35, fixed: 35, strictEnd: true },
  { kind: "telegram_bot_token", prefix: /\d{8,10}:/g, body: isAlnumDashUnderscore, min: 35, max: 35, fixed: 35, strictEnd: true },
  { kind: "enrollment_ticket", prefix: /enr_/g, body: isAlnumDashUnderscore, min: 30, max: 200 },
  { kind: "google_oauth_token", prefix: /ya29\./g, body: isAlnumDashUnderscore, min: 20, max: 400 }
];
const SQUEEZE_LOOSE_PREFIX = /g\s*h\s*[pousr]\s*_|g\s*i\s*t\s*h\s*u\s*b\s*_\s*p\s*a\s*t|s\s*k\s*-|x\s*o\s*x|A\s*K\s*I\s*A|A\s*S\s*I\s*A|e\s*y\s*J|-(?:\s*-){4}\s*B\s*E\s*G\s*I\s*N|S\s*G\s*\.|n\s*p\s*m\s*_|g\s*l\s*[a-z]{2,5}\s*-|h\s*f\s*_|[spr]\s*k\s*_\s*(?:l\s*i\s*v\s*e|t\s*e\s*s\s*t)\s*_|w\s*h\s*s\s*e\s*c\s*_|x\s*a\s*p\s*p\s*-|A\s*I\s*z\s*a|(?:\d\s*){8}:|e\s*n\s*r\s*_|y\s*a\s*2\s*9\s*\./;
const PEM_SQUEEZED_HEADER = /-----BEGIN[A-Z0-9]*PRIVATEKEY(?:BLOCK)?-----/g;
const BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

/** Kortere tekst kan aldri gi treff (korteste regel er ca. 7 tegn). */
const MIN_MATCH_CHARS = 7;

interface WindowState {
  /** Forrige vindu endte inne i en privat nøkkel uten avslutning. */
  openKey: boolean;
  /** Original-indeks der den åpne nøkkelen begynte (BEGIN): ligger den i NESTE vindu også, tar vanlig BEGIN-skanning den, og vinduet starter ikke med en falsk «åpen nøkkel» (A-L2). */
  openAt: number;
}

/**
 * `raw` = identitetsvisning (A-M1): mønstrene kjøres mot RÅ vindustekst, med de ordgrensene den gamle skanneren så. Den normaliserte visningen fjerner skjulte tegn og folder fullbredde/homoglyfer, og da flytter `\b` seg
 * for et token som står inntil slike tegn (`abc<ZWSP>ghp_…`, `AKIA…<ZWSP>abc`, `ｘghp_…`). Er teksten ikke ren ASCII, kjøres derfor mønstrene også mot råteksten, og unionen av spennene brukes.
 */
function scanWindow(source: string, ws: number, we: number, isLast: boolean, state: WindowState, options: SecretScanOptions, out: SecretSpan[], raw = false): void {
  const view: ScanView = raw ? { text: source.slice(ws, we), map: null, base: ws, source } : buildView(source, ws, we);
  const text = view.text;
  const n = text.length;
  if (n < MIN_MATCH_CHARS) return;
  const claimed = new Uint8Array(n);
  let squeezed: Squeezed | null | undefined;
  const getSqueezed = (): Squeezed | null => {
    if (squeezed === undefined) squeezed = SQUEEZE_LOOSE_PREFIX.test(text) ? squeezeView(view) : null;
    return squeezed;
  };

  /**
   * Plasserer et treff og avgjør konflikter mellom typer (samme oppførsel som da mønstrene kjørte etter hverandre på en stadig mer redigert tekst):
   *  - et treff på HELE teksten (ingen gruppe: token-formater) forkastes hvis NOEN av tegnene allerede eies av en ANNEN type (et redigeringsmerke midt i teksten ville ødelagt treffet);
   *  - et treff med gruppe (`NAVN=verdi`, URL-passord ...) forkastes hvis VERDIEN BEGYNNER i et område en annen type eier («allerede redigert»), ellers redigeres hele verdien.
   * Samme type på samme sted (klemt visning, vinduoverlapp) slås sammen til ett spenn av `mergeSecretSpans`.
   */
  const place = (kind: string, redactStart: number, redactEnd: number, wholeMatch: boolean, claimStart: number = redactStart, claimEnd: number = redactEnd): void => {
    const kid = KIND_IDS.get(kind) as number;
    const order = KIND_ORDER.get(kind) as number;
    if (wholeMatch) {
      for (let i = claimStart; i < claimEnd; i += 1) {
        const c = claimed[i] as number;
        if (c !== 0 && c !== kid) return;
      }
    } else {
      const c = claimed[claimStart] as number;
      const r = claimed[redactStart] as number;
      if ((c !== 0 && c !== kid) || (r !== 0 && r !== kid)) return;
    }
    out.push({ start: origStart(view, redactStart), end: origEnd(view, redactEnd - 1), kind, order });
    for (let i = claimStart; i < claimEnd; i += 1) if (claimed[i] === 0) claimed[i] = kid;
  };

  // --- private nøkkelblokk (BEGIN ... END, eller til slutten av vinduet/teksten hvis den ikke avsluttes: fail-closed) ---
  const scanPrivateKeys = (): void => {
    let pos = 0;
    if (state.openKey && state.openAt >= ws) state.openKey = false; // A-L2: BEGIN ligger i DETTE vinduet også; den vanlige BEGIN-skanningen under tar den
    if (state.openKey) {
      state.openKey = false;
      END_RE.lastIndex = 0;
      const e = END_RE.exec(text);
      if (e !== null) {
        place("private_key", 0, e.index + e[0].length, true);
        pos = e.index + e[0].length;
      } else {
        place("private_key", 0, n, true);
        if (!isLast) state.openKey = true;
        return;
      }
    }
    while (pos < n) {
      BEGIN_RE.lastIndex = pos;
      const b = BEGIN_RE.exec(text);
      if (b === null) break;
      const header = b.index + b[0].length;
      END_RE.lastIndex = header;
      const e = END_RE.exec(text);
      if (e !== null) {
        place("private_key", b.index, e.index + e[0].length, true);
        pos = e.index + e[0].length;
        continue;
      }
      if (options.noUnterminatedKey === true) break; // ingen END etter denne overskriften: heller ingen etter en senere (et nytt søk per overskrift ga kvadratisk tid)
      place("private_key", b.index, n, true);
      if (!isLast) {
        state.openKey = true;
        state.openAt = origStart(view, b.index);
      }
      return;
    }
  };

  // --- klemt visning: PEM-header delt over blanke, og de prefiks-forankrede reglene ---
  const squeezePrivateKey = (): void => {
    const sq = getSqueezed();
    if (sq === null) return;
    let doneUntil = 0; // visningsindeks: overskrifter før dette ligger allerede i en plassert blokk (hindrer kvadratisk arbeid på gjentatte BEGIN uten END)
    PEM_SQUEEZED_HEADER.lastIndex = 0;
    for (let m = PEM_SQUEEZED_HEADER.exec(sq.text); m !== null; m = PEM_SQUEEZED_HEADER.exec(sq.text)) {
      const ps = m.index;
      const pe = ps + m[0].length;
      const vs = sq.map[ps] as number;
      if (vs < doneUntil) continue;
      let gaps = 0;
      for (let k = ps + 1; k < pe; k += 1) gaps += sq.gap[k] as number;
      if (gaps === 0 || (vs > 0 && isWordChar(text.charCodeAt(vs - 1)))) continue;
      const header = (sq.map[pe - 1] as number) + 1;
      END_RE.lastIndex = header;
      const e = END_RE.exec(text);
      if (e !== null) {
        place("private_key", vs, e.index + e[0].length, true);
        doneUntil = e.index + e[0].length;
        continue;
      }
      if (options.noUnterminatedKey === true) break; // som i `scanPrivateKeys`
      place("private_key", vs, n, true);
      if (!isLast) {
        state.openKey = true;
        state.openAt = origStart(view, vs);
      }
      return;
    }
  };
  /**
   * N2 (fiks-runde 2): `classEnd[i]` = første indeks >= i i den klemte teksten som IKKE er et JWT-segmenttegn (`[A-Za-z0-9_-]`; `n` hvis det ikke finnes noe). Bygges lat (én gang per vindu, O(n)) og brukes av `jwtShapeFits`.
   */
  let jwtClassEnd: Int32Array | undefined;
  const jwtShapeFits = (t: string, ps: number, limit: number): boolean => {
    const n = t.length;
    if (jwtClassEnd === undefined) {
      jwtClassEnd = new Int32Array(n + 1);
      jwtClassEnd[n] = n;
      for (let i = n - 1; i >= 0; i -= 1) jwtClassEnd[i] = isAlnumDashUnderscore(t.charCodeAt(i)) ? (jwtClassEnd[i + 1] as number) : i;
    }
    const end = jwtClassEnd;
    if (ps + 3 > n) return false;
    const d1 = end[ps + 3] as number; // slutten av header-segmentet (etter «eyJ»)
    if (d1 - (ps + 3) < 8 || t.charCodeAt(d1) !== 0x2e || !t.startsWith("eyJ", d1 + 1) || d1 + 4 > n) return false;
    const d2 = end[d1 + 4] as number; // slutten av nyttelast-segmentet (etter «eyJ»)
    if (d2 - (d1 + 4) < 8 || t.charCodeAt(d2) !== 0x2e || d2 + 1 > n) return false;
    return (end[d2 + 1] as number) - (d2 + 1) >= 8 && d2 + 1 + 8 - ps <= limit; // minst 8 signaturtegn, alt innenfor rekkevidden til én skanning
  };

  const squeezeKind = (kind: string): void => {
    const sq = getSqueezed();
    if (sq === null) return;
    for (const rule of SQUEEZE_RULES) {
      if (rule.kind !== kind) continue;
      const t = sq.text;
      rule.prefix.lastIndex = 0;
      // N2: stigende peker mot neste blank-rekke i den klemte teksten (hver indeks passeres høyst én gang per regel: O(n) totalt).
      let gapAt = 0;
      const nextGap = (from: number): number => {
        if (gapAt < from) gapAt = from;
        while (gapAt < t.length && sq.gap[gapAt] === 0) gapAt += 1;
        return gapAt;
      };
      for (let m = rule.prefix.exec(t); m !== null; m = rule.prefix.exec(t)) {
        const ps = m.index;
        const pe = ps + m[0].length;
        const vs = sq.map[ps] as number;
        if (vs > 0 && isWordChar(text.charCodeAt(vs - 1))) continue; // prefikset henger sammen med et ord foran det
        // N2: to forhåndssjekker som BARE forkaster forsøk som uansett ville endt i `continue` under (samme utfall, uten å lese opptil `rule.max` tegn per prefiks):
        //  (a) ingen blank-rekke innenfor rekkevidde -> `gaps === 0` (et sammenhengende token er det ordinære mønsterets sak);
        //  (b) JWT: strukturen header.nyttelast.signatur (8+ tegn per segment, «eyJ» først i de to første) finnes ikke i den klemte teksten -> `validate` ville feilet. Uten disse leste hvert av N/4 prefikser opptil 4096 tegn (`e y J\n`xN: 10-19 s/MB).
        if (nextGap(ps + 1) >= Math.min(t.length, pe + rule.max)) continue;
        if (rule.jwt === true && !jwtShapeFits(t, ps, pe - ps + rule.max)) continue;
        let gaps = 0;
        for (let k = ps + 1; k < pe; k += 1) gaps += sq.gap[k] as number;
        // Et token skrevet med mellomrom mellom HVERT tegn («g h p _ x x x»): etter to enkelttegn-fragmenter i rad krysses enkelttegn-fragmenter så lenge kroppen får plass.
        let tinyRun = gaps >= 2 ? gaps : 0;
        let bigGaps = 0;
        let j = pe;
        let body = 0;
        let dots = 0;
        let sig = 0;
        while (j < t.length && body < rule.max) {
          const code = t.charCodeAt(j);
          if (!rule.body(code)) break;
          if (sq.gap[j] === 1) {
            if (bigGaps >= SQUEEZE_MAX_GAPS) break;
            let k = j;
            while (k < t.length && k - j < rule.max && rule.body(t.charCodeAt(k)) && (k === j || sq.gap[k] === 0)) k += 1;
            const fragLen = k - j;
            let cross: boolean;
            if (rule.fixed !== undefined) cross = body + fragLen <= rule.fixed;
            else if (fragLen === 1 && tinyRun >= 2) cross = body + 1 <= rule.max;
            else if (rule.jwt === true) cross = body + fragLen <= rule.max && (dots < 2 || sig < 8 || tokenTail(t.slice(j, k)));
            else cross = body + fragLen <= rule.max && (body < rule.min ? fragLen >= 8 || tokenTail(t.slice(j, k)) : tokenTail(t.slice(j, k)));
            if (!cross) break;
            gaps += 1;
            if (fragLen === 1) tinyRun += 1;
            else {
              tinyRun = 0;
              bigGaps += 1;
            }
          }
          if (code === 0x2e) {
            dots += 1;
            sig = 0;
          } else if (dots >= 2) sig += 1;
          j += 1;
          body += 1;
        }
        if (gaps === 0 || body < rule.min) continue;
        if (rule.fixed !== undefined && body !== rule.fixed) continue;
        if (rule.strictEnd === true && j < t.length && rule.body(t.charCodeAt(j)) && sq.gap[j] === 0) continue;
        let end = j;
        if (rule.validate !== undefined) {
          const v = rule.validate.exec(t.slice(ps, j));
          if (v === null) continue;
          end = ps + v[0].length;
        }
        place(kind, vs, (sq.map[end - 1] as number) + 1, true);
        rule.prefix.lastIndex = Math.max(end, ps + 1);
      }
    }
  };

  /**
   * Slutten på verdien som begynner i `vs` (løpet til neste blank, anførselstegn, komma, punktum eller semikolon), eller null uten siffer i løpet. Sifferkravet sto før som en lookahead i regexen, som leste resten av løpet ved hver
   * baktracking og hver start (kvadratisk); tabellene bygges én gang per vindu. Uten siffer gir heller ingen annen deling fra samme start et treff (verdien blir et utsnitt av det samme løpet, eller bare bokstaver).
   */
  let runs: { end: Int32Array; digit: Int32Array } | undefined;
  const codeValueEnd = (vs: number): number | null => {
    if (runs === undefined) {
      runs = { end: new Int32Array(n + 1).fill(n), digit: new Int32Array(n + 1).fill(n) };
      for (let i = n - 1; i >= 0; i -= 1) {
        runs.end[i] = CODE_VALUE_END.test(text.charAt(i)) ? i : (runs.end[i + 1] as number);
        runs.digit[i] = isDigit(text.charCodeAt(i)) ? i : (runs.digit[i + 1] as number);
      }
    }
    const end = runs.end[vs] as number;
    return (runs.digit[vs] as number) < end ? end : null;
  };

  const squeezedKinds = new Set(SQUEEZE_RULES.map((r) => r.kind));
  if (!raw) {
    scanPrivateKeys();
    squeezePrivateKey();
  }

  for (let p = 0; p < PATTERNS.length; p += 1) {
    const def = PATTERNS[p] as PatternDef;
    if (def.special === "private_key") continue;
    // De prefiks-forankrede reglene for en type kjøres rett ETTER siste ordinære mønster av den typen (prioritet).
    const next = PATTERNS[p + 1];
    const re = def.re as RegExp;
    re.lastIndex = 0;
    for (let m = def.guard === undefined || def.guard.test(text) ? re.exec(text) : null; m !== null; m = re.exec(text)) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (def.codeValue === true) {
        const vs = m.index + m[0].length;
        const ve = codeValueEnd(vs);
        re.lastIndex = ve ?? m.index + 1; // uten verdi søkes det videre fra neste tegn, som når regexen selv forkastet starten
        if (ve !== null && !text.startsWith("[REDACTED", vs)) place(def.kind, vs, ve, false);
        continue;
      }
      if (def.adds !== undefined && def.adds(m)) {
        const g = m.indices?.[def.group as number];
        if (g !== undefined) out.push({ start: origStart(view, g[0]), end: origEnd(view, g[1] - 1), kind: def.kind, order: ADDITIVE_ORDER });
      }
      if (def.skip !== undefined && def.skip(m)) {
        if (def.resumeAfterSkip !== undefined) re.lastIndex = Math.max(m.index + 1, Math.min(re.lastIndex, def.resumeAfterSkip(m)));
        if (def.claimOnSkip === true && def.claim !== undefined) {
          const c = m.indices?.[def.claim];
          if (c !== undefined) {
            const kid = KIND_IDS.get(def.kind) as number;
            for (let i = c[0]; i < c[1]; i += 1) if (claimed[i] === 0) claimed[i] = kid;
          }
        }
        continue;
      }
      if (def.group === undefined) {
        place(def.kind, m.index, m.index + m[0].length, true);
        continue;
      }
      const g = m.indices?.[def.group];
      if (g === undefined) continue;
      if (text.startsWith("[REDACTED", g[0])) continue; // allerede redigert (idempotent)
      if (def.additive === true) {
        out.push({ start: origStart(view, g[0]), end: origEnd(view, g[1] - 1), kind: def.kind, order: ADDITIVE_ORDER });
        continue;
      }
      const c = def.claim === undefined ? undefined : m.indices?.[def.claim];
      place(def.kind, g[0], g[1], false, c === undefined ? g[0] : c[0], c === undefined ? g[1] : c[1]);
    }
    if (squeezedKinds.has(def.kind) && (next === undefined || next.kind !== def.kind)) squeezeKind(def.kind);
  }

  // Kortnumre: 13-19 sifre (med mellomrom/bindestrek) som består Luhn.
  CARD_RE.lastIndex = 0;
  for (let m = CARD_RE.exec(text); m !== null; m = CARD_RE.exec(text)) {
    const digits = m[0].replace(/[ -]/g, "");
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) continue;
    if (insideUuid(text, m.index, m.index + m[0].length)) continue;
    place("card_number", m.index, m.index + m[0].length, true);
  }
  // WP-SECFIX14: og kort skrevet blant andre tall (CVV/utløp bak, korte tall foran) og i grupper en annen regel har tatt begynnelsen av, fra hvert sifferløp.
  for (const span of writtenCardsIn(view, Number.POSITIVE_INFINITY, (at) => claimed[at] !== 0 && claimed[at] !== KIND_IDS.get("card_number"))) out.push(span);
  // A-M1: ikke-ASCII tekst får ett pass til mot råteksten (se `scanWindow`-kommentaren); spennene er i originalkoordinater i begge passene.
  if (!raw && view.map !== null) scanWindow(source, ws, we, isLast, { openKey: false, openAt: 0 }, options, out, true);
}

/** Alle funn i `input`, i originalens koordinater (ikke slått sammen). Vinduer og overlapp: se `SCAN_WINDOW_CHARS`/`SCAN_OVERLAP_CHARS`. */
export function scanSecretSpans(input: string, options: SecretScanOptions = {}): SecretSpan[] {
  const out: SecretSpan[] = [];
  const length = input.length;
  if (length < MIN_MATCH_CHARS) return out;
  const state: WindowState = { openKey: false, openAt: 0 };
  if (length <= SCAN_WINDOW_CHARS) scanWindow(input, 0, length, true, state, options, out);
  else {
    const starts = windowStarts(input, length);
    for (let w = 0; w < starts.length; w += 1) {
      const ws = starts[w] as number;
      const we = Math.min(length, ws + SCAN_WINDOW_CHARS);
      scanWindow(input, ws, we, we >= length, state, options, out);
    }
  }
  if (options.cardData !== false) {
    // WP-SECFIX14: utløp og sikkerhetskode ved kortnumrene som er funnet (og ved kortmerker som alt står i teksten).
    const cards = out.filter((span) => span.kind === "card_number");
    if (cards.length > 0 || input.includes(CARD_MARKER)) for (const span of scanCardData(input, cards)) out.push(span);
  }
  return out;
}

/** Utløp og sikkerhetskoder ved `cards` (og ved kortmerker i teksten), som spenn med typen `card_data` og lavest prioritet. Se `secret-scan-card-data.ts`. */
export function scanCardData(input: string, cards: readonly SecretSpan[], options: CardDataOptions = {}): SecretSpan[] {
  return cardDataRanges(input, cards, options).map((range) => ({ start: range.start, end: range.end, kind: "card_data", order: ADDITIVE_ORDER }));
}

/** Slik et kortnummer skrives: sammenhengende, i firergrupper (siste gruppe kan være kortere), 4-6-4, 4-6-5 eller 4-4-5, med mellomrom eller bindestrek mellom gruppene. Sifre i en UUID (8-4-4-4-12) kan aldri passe. */
const CARD_WRITTEN = /^(?:\d{13,19}|(?:\d{4}[ -]){3,4}\d{1,4}|\d{4}[ -](?:\d{6}[ -]\d{4,5}|\d{4}[ -]\d{5}))$/;

/** Sifferløpene i `text` med ordgrense på begge sider (som `\b\d+\b`), uten et objekt per løp: tekst med hundretusenvis av korte tall skal ikke belaste minnehåndteringen. */
function digitRuns(text: string): { starts: number[]; ends: number[] } {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < text.length; ) {
    if (!isDigit(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < text.length && isDigit(text.charCodeAt(j))) j += 1;
    // Et bokstavelig `\n`, `\r` eller `\t` (serialisert tekst) foran tallet er et skille, selv om bokstaven er et ordtegn.
    const escaped = i > 1 && text.charCodeAt(i - 2) === 0x5c && "nrt".includes(text.charAt(i - 1));
    if (!(i > 0 && isWordChar(text.charCodeAt(i - 1)) && !escaped) && !(j < text.length && isWordChar(text.charCodeAt(j)))) {
      starts.push(i);
      ends.push(j);
    }
    i = j;
  }
  return { starts, ends };
}
/** Tallrekken (kortgrupper, dato, klokkeslett, desimaltall) fortsetter etter dette punktet: ett mellomrom eller skilletegn av alle slag (råteksten er ikke normalisert), gjerne med usynlige tegn rundt, og så et siffer. */
const SEQUENCE_GOES_ON = /^\p{Cf}*[\p{Zs}\p{Pd}\u{2212}.,:/\u{ff0c}\u{ff0e}\u{ff0f}\u{ff1a}]\p{Cf}*\d/u;

/**
 * Kortnumre skrevet slik kort skrives, lett etter fra HVERT sifferløp som starter før `startBefore`. `CARD_RE` tar det lengste treffet fra hvert startpunkt og går forbi alt i det når Luhn ikke går opp, så et ekte kort etter (eller i
 * forlengelsen av) et annet tall blir ikke prøvd. Fra hvert startpunkt brukes det lengste nummeret som er skrevet som et kort og består Luhn; et som starter inne i et allerede funnet, må dessuten stå sist i tallrekken (ellers er det et
 * utsnitt av en lengre rekke, f.eks. kortet pluss et årstall). For tekst rundt et annet funn (gatewayens redigering); skanningen av hele teksten er uendret.
 *
 * Søker som den skanningen i deteksjonsvisningen (faste mellomrom, usynlige tegn, fullbredde sifre …) og i råteksten når de er ulike; spennene er i originalens koordinater og kan overlappe.
 */
export function scanWrittenCards(input: string, startBefore = input.length): SecretSpan[] {
  const view = buildView(input, 0, input.length);
  const out = writtenCardsIn(view, startBefore);
  if (view.map === null) return out;
  const found = new Set(out.map((span) => `${span.start}:${span.end}`));
  const raw = writtenCardsIn({ text: input, map: null, base: 0, source: input }, startBefore);
  return [...out, ...raw.filter((span) => !found.has(`${span.start}:${span.end}`))];
}

/** Grupper på minst fire sifre (4-4-8, 8-8, 6-13 …). Brukes bare av deteksjonspasset (`taken` gitt). */
const GROUPS_OF_FOUR = /^\d{4,}(?:[ -]\d{4,}){0,4}$/;

/** Ord foran en tallrekke som sier at den kan være et kort eller en hemmelighet. */
const CARD_CONTEXT = /kort|card|pan\b|visa|master ?card|amex|diners|passord|password|secret|token|authorization|key|nøkkel|\bpin/i;
/** Så mange sifre foran et kort, og så mange sifre og grupper bak, kan tall ved ett kort være (radnummer eller årstall foran; utløp og kode bak). */
const ROW_LEAD_DIGITS = 6;
const ROW_TAIL_DIGITS = 10;
const ROW_TAIL_GROUPS = 3;
/** Så mange tall på høyst tre sifre må stå foran et utsnitt før det regnes som en del av en blandet liste (porter o.l.). En rekke av bare firesifrede tall kan ikke skilles fra et kort. */
const LIST_SHORT_BEFORE = 7;

/** Grupperinger utover `CARD_WRITTEN` som et kort også kan skrives i (8-8, 4-12, 4-4-8, 6-10, 6-13, 10-6, 4-6-6). */
const CARD_GROUPED = /^(?:\d{8}[ -]\d{8}|\d{4}[ -]\d{12}|\d{4}[ -]\d{4}[ -]\d{8}|\d{6}[ -](?:\d{10}|\d{13})|\d{10}[ -]\d{6}|\d{4}[ -]\d{6}[ -]\d{6})$/;

/**
 * En rekke er sifferløp skilt med ett mellomrom eller én bindestrek. Sier om et kort fra løp `i` til og med `j` kan tas i deteksjonspasset. Ved tvil tas det: rekken starter med kortet eller det står rett etter et annet, eller det er
 * skrevet slik et kort skrives (unntatt et utsnitt inne i en blandet liste med mange korte tall foran). Ellers: få tall rundt, eller et kort-, navn- eller PIN-ord foran. Unntak: så lenge det ikke er funnet et kort lenger foran i teksten,
 * tas firesifrede tall som stiger med 1-100 fra gruppe til gruppe (fortløpende id-er, porter, postnumre) bare når de står først i rekken. Lineær: høyst noen titalls tegn per prøve.
 */
function rowFilter(text: string, starts: readonly number[], ends: readonly number[]): (i: number, j: number) => boolean {
  const count = starts.length;
  const first = new Int32Array(count);
  const last = new Int32Array(count);
  const before = new Int32Array(count);
  const total = new Int32Array(count);
  const shorts = new Int32Array(count);
  for (let from = 0; from < count; ) {
    let to = from;
    let sum = 0;
    let short = 0;
    for (;;) {
      first[to] = from;
      before[to] = sum;
      shorts[to] = short;
      if ((ends[to] as number) - (starts[to] as number) <= 3) short += 1;
      sum += (ends[to] as number) - (starts[to] as number);
      if (to + 1 >= count || (starts[to + 1] as number) !== (ends[to] as number) + 1 || !" -".includes(text.charAt(ends[to] as number))) break;
      to += 1;
    }
    for (let k = from; k <= to; k += 1) {
      last[k] = to;
      total[k] = sum;
    }
    from = to + 1;
  }
  const context = new Map<number, boolean>();
  const accepted = new Uint8Array(count);
  const size = (k: number): number => (ends[k] as number) - (starts[k] as number);
  /** Firesifrede grupper midt i en blandet liste: mange korte tall foran, og minst to firesifrede tall rett foran og ett rett bak. */
  const listSlice = (i: number, j: number): boolean => {
    if ((shorts[i] as number) < LIST_SHORT_BEFORE) return false;
    const four = (k: number): boolean => first[k] === first[i] && size(k) === 4;
    for (let k = i; k <= j; k += 1) if (size(k) !== 4) return false;
    return four(i - 2) && four(i - 1) && four(j + 1);
  };
  /** Bare firesifrede grupper, hver 1-100 høyere enn den forrige. */
  const rising = (i: number, j: number): boolean => {
    let previous = 0;
    for (let k = i; k <= j; k += 1) {
      if (size(k) !== 4) return false;
      const value = Number(text.slice(starts[k] as number, ends[k] as number));
      if (k > i && (value - previous < 1 || value - previous > 100)) return false;
      previous = value;
    }
    return true;
  };
  const fits = (i: number, j: number): boolean => {
    if (before[i] === 0 || accepted[i - 1] === 1) return true;
    const candidate = text.slice(starts[i] as number, ends[j] as number);
    if ((CARD_WRITTEN.test(candidate) || CARD_GROUPED.test(candidate)) && !listSlice(i, j)) return true;
    const tail = (total[i] as number) - (before[j] as number) - ((ends[j] as number) - (starts[j] as number));
    if ((before[i] as number) <= ROW_LEAD_DIGITS && tail <= ROW_TAIL_DIGITS && (last[i] as number) - j <= ROW_TAIL_GROUPS) return true;
    const head = first[i] as number;
    let found = context.get(head);
    if (found === undefined) {
      const at = starts[head] as number;
      found = CARD_CONTEXT.test(text.slice(Math.max(0, at - 60), at));
      context.set(head, found);
    }
    return found;
  };
  let carded = false;
  return (i, j) => {
    const ok = fits(i, j);
    if (ok) accepted[j] = 1;
    // En fortløpende rekke meldes bare når den står først, eller når et kort alt er funnet i teksten (tallene etter kan da være utløp og kode). Et kort som står rett etter en rekke, regnes fortsatt som «rett etter et annet».
    const reported = ok && (carded || before[i] === 0 || !rising(i, j));
    carded ||= reported;
    return reported;
  };
}

/**
 * `taken` (WP-SECFIX14, skannerens eget deteksjonspass): kort begynner med et utstedersiffer, grupper på minst fire sifre regnes også, UUID-er hoppes over og alle treff tas (overlapp slås sammen; heller litt for mye enn en rest
 * igjen). `taken(i)` sier om en annen regel har tatt tegnet `i`: et treff som begynner der (en kode limt til et kort), droppes når et annet treff begynner utenfor og dekker resten av det.
 */
function writtenCardsIn(view: ScanView, startBefore: number, taken?: (at: number) => boolean): SecretSpan[] {
  const { text } = view;
  const detect = taken !== undefined;
  const { starts, ends } = digitRuns(text);
  const fits = detect ? rowFilter(text, starts, ends) : () => true;
  const found: Array<{ start: number; end: number }> = [];
  let covered = 0;
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] as number;
    if (origStart(view, start) >= startBefore) break;
    // Alle skrivemåtene begynner med minst fire sifre og et utstedersiffer: andre løp prøves ikke (billig og lineært på tekst med mange korte tall).
    if (detect && !((ends[i] as number) - start >= 4 && CARD_ISSUER.test(text.slice(start, ends[i] as number)))) continue;
    let digits = "";
    let end = -1;
    for (let j = i; j < starts.length; j += 1) {
      const runEnd = ends[j] as number;
      // Mer enn ett tegn mellom to grupper: ikke samme nummer (hvilket tegn det er, avgjør CARD_WRITTEN).
      if (j > i && (starts[j] as number) > (ends[j - 1] as number) + 1) break;
      digits += text.slice(starts[j] as number, runEnd);
      if (digits.length > 19) break;
      // Alle skrivemåtene har minst 13 sifre.
      const candidate = text.slice(start, runEnd);
      const written = CARD_WRITTEN.test(candidate) || (detect && digits.length >= 13 && GROUPS_OF_FOUR.test(candidate));
      if (written && luhnValid(digits) && !(detect && insideUuid(text, start, runEnd)) && fits(i, j)) end = runEnd;
    }
    if (end === -1 || (!detect && start < covered && SEQUENCE_GOES_ON.test(text.slice(end, end + 6)))) continue;
    covered = end;
    found.push({ start, end });
  }
  const order = KIND_ORDER.get("card_number") as number;
  const out: SecretSpan[] = [];
  for (let i = 0; i < found.length; i += 1) {
    const { start, end } = found[i] as (typeof found)[number];
    let sewn = false;
    if (taken?.(start) === true) {
      // Første siffer den andre regelen ikke har tatt: det neste treffet må begynne der eller før, ellers ville sifre mellom dem blitt stående.
      let open = start;
      while (open < end && (taken(open) || !isDigit(text.charCodeAt(open)))) open += 1;
      for (let j = i + 1; j < found.length && !sewn; j += 1) {
        const next = found[j] as (typeof found)[number];
        if (next.start >= end) break;
        sewn = next.end >= end && next.start <= open && !taken(next.start);
      }
    }
    if (!sewn) out.push({ start: origStart(view, start), end: origEnd(view, end - 1), kind: "card_number", order });
  }
  return out;
}

/** Slår sammen overlappende spenn (samme type også når de bare tangerer) og beholder typen med høyest prioritet. */
export function mergeSecretSpans(spans: readonly SecretSpan[]): SecretSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const merged: SecretSpan[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && (s.start < last.end || (s.start === last.end && s.kind === last.kind))) {
      if (s.end > last.end) last.end = s.end;
      if (s.order < last.order) {
        last.kind = s.kind;
        last.order = s.order;
      }
    } else merged.push({ ...s });
  }
  return merged;
}

/**
 * WP-H3 (Q-64 pkt 8): en valgfri, prosess-lokal observatør som kalles med ANTALL fjernede forekomster hver gang en tekst faktisk ble redigert (aldri med innhold). Brukes av worker-registeret til å telle skannerens fjerninger. Ikke satt = ingenting
 * skjer (identisk med før). Observatøren kan aldri påvirke skanningen: et unntak svelges, og den kalles etter at resultatet er bestemt.
 */
export type SecretScanObserver = (info: { redactions: number }) => void;
let secretScanObserver: SecretScanObserver | undefined;

/** Setter (eller fjerner med `undefined`) den ene prosess-observatøren. */
export function setSecretScanObserver(observer: SecretScanObserver | undefined): void {
  secretScanObserver = observer;
}

/**
 * WP-H3: samme observatør, kalt av den STRUKTURERTE skanneren (`secret-scan-structured.ts`) for fjerninger den utfører uten å gå via `applySecretSpans` (sammenslåtte søsken-spenn og verdier under hemmelige nøkkelnavn) - uten dette ville
 * telleren bare sett enkeltstrenger og gått glipp av revisjons-, outbox- og eksportveiene. Ingen observatør satt = ingenting skjer; observatøren kan aldri påvirke skanningen.
 */
export function notifySecretScanRedactions(redactions: number): void {
  if (secretScanObserver === undefined || !Number.isInteger(redactions) || redactions <= 0) return;
  try {
    secretScanObserver({ redactions });
  } catch {
    /* telling skal aldri kunne påvirke redigeringen */
  }
}

/** Bytter hvert (sammenslått) spenn i `input` med `[REDACTED:<type>]` og teller funn per type (i prioritetsrekkefølge). */
export function applySecretSpans(input: string, spans: readonly SecretSpan[]): SecretScanResult {
  const merged = mergeSecretSpans(spans);
  if (merged.length === 0) return { text: input, findings: [] };
  if (secretScanObserver !== undefined) {
    try {
      secretScanObserver({ redactions: merged.length });
    } catch {
      /* telling skal aldri kunne påvirke redigeringen */
    }
  }
  const parts: string[] = [];
  const counts = new Map<string, { count: number; order: number }>();
  let last = 0;
  for (const s of merged) {
    parts.push(input.slice(last, s.start), `[REDACTED:${s.kind}]`);
    last = s.end;
    const entry = counts.get(s.kind);
    if (entry === undefined) counts.set(s.kind, { count: 1, order: s.order });
    else entry.count += 1;
  }
  parts.push(input.slice(last));
  const findings = [...counts.entries()].sort((a, b) => a[1].order - b[1].order).map(([kind, v]) => ({ kind, count: v.count }));
  return { text: parts.join(""), findings };
}

export function scanForSecrets(input: string): SecretScanResult {
  const spans = scanSecretSpans(input);
  return spans.length === 0 ? { text: input, findings: [] } : applySecretSpans(input, spans);
}

export function containsSecret(input: string): boolean {
  return scanForSecrets(input).findings.length > 0;
}

/** Kort, menneskelig beskrivelse av funnene (kun typer - aldri verdier). */
export function describeSecretFindings(findings: SecretFinding[]): string {
  return findings.map((f) => (f.count > 1 ? `${f.kind} ×${f.count}` : f.kind)).join(", ");
}

/**
 * WP-SEC2 (K7b): «skann FØRST, kutt etterpå». Kuttes en tekst før skanning, kan en hemmelighet som krysser kuttgrensen bli igjen som et halvt token som ikke lenger matcher noe mønster. Alle steder som lagrer eller viser en
 * tekst kuttet til en grense bruker denne (eller skanner hele teksten selv).
 */
export function clipRedacted(text: string, max: number): string {
  return scanForSecrets(text).text.slice(0, Math.max(0, max));
}

/**
 * WP-SEC2 (K7d): ÉN felles loggredaksjon for driftstekst (`incidents/redact.ts` og `tool-gateway/docker-transport.ts` hadde hver sin kopi av disse mønstrene). De lokale formene (`Bearer <hva som helst>`, hele
 * `Authorization:`-linjen, `NAVN=verdi` der navnet har TOKEN/KEY/SECRET/PASSWORD/PASSWD/CREDENTIAL) er bevart, og resultatet går alltid gjennom sentralen til slutt - så redaksjonen er aldri svakere enn `scanForSecrets`.
 * Navneprefikset/-suffikset er BEGRENSET (`{0,64}`, som i sentralen): uten tak er `[A-Z0-9_]*` + nøkkelord kvadratisk på lange løper. Mønstrene må ikke skille mellom sifre (se `cardRemains`).
 */
const LOG_LOCAL_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string; /** Billig forhåndssjekk: mønsteret kan ikke treffe uten dette (hopper over det dyre mønsteret på tekst som ikke har noe å redigere). */ guard: RegExp }> = [
  { re: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: "Bearer [REDACTED]", guard: /bearer/i },
  { re: /Authorization:\s*.*/gi, replacement: "Authorization: [REDACTED]", guard: /authorization:/i },
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/g, replacement: "[REDACTED_GITHUB_TOKEN]", guard: /gh[pousr]_/ },
  { re: /sk-ant-[A-Za-z0-9\-_]{10,}/g, replacement: "[REDACTED_ANTHROPIC_KEY]", guard: /sk-ant-/ },
  // Fiks-runde 1 (review B, L7): forhåndssjekken (`guard`) hopper over dette mønsteret når teksten verken har `:` eller `=`. Fiks-runde 2 (målt, retter fiks-runde 1 som kalte det «super-lineært»): MED ett `:`/`=` er mønsteret LINEÆRT (forhold 2,0 ved dobling)
  // men har STOR konstant (`{0,64}` + nøkkelord + `{0,64}` per startposisjon): «KEY»xN + `:` tar ca. 4-6 s/MiB CPU. 8 MB (docker-loggenes tak per linje) er ikke målt; ekstrapolert 30-50 s. KJENT, DEFERRED (se runbook §6).
  { re: /((?:[A-Z0-9_]{0,64}(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]{0,64})\s*[:=]\s*)(\S+)/gi, replacement: "$1[REDACTED]", guard: /[:=]/ }
];

function applyLogPatterns(text: string): string {
  let result = text;
  for (const { re, replacement, guard } of LOG_LOCAL_PATTERNS) if (guard.test(result)) result = result.replace(re, replacement);
  return result;
}

/** Tegn fra det private området, ett per type, brukt i kopien i `cardRemains`. */
const PRIVATE_USE = 0xe000;

/**
 * Det som står igjen i `local` (etter de lokale mønstrene) av kortene og kortdataene `cards` i originalen `text`. Mønstrene skiller ikke mellom sifre, så brukt på en kopi der hvert slikt siffer er byttet med et annet, gir de en like lang
 * tekst som bare skiller seg fra `local` i tegnene som står igjen. Andre tegn utenfor ASCII (brede sifre o.l.) byttes med tegn fra det private området.
 */
function cardRemains(text: string, local: string, cards: readonly SecretSpan[]): SecretSpan[] {
  // Uten kort spares et ekstra pass av de lokale mønstrene.
  if (cards.length === 0) return [];
  let marked = "";
  let at = 0;
  for (const { start, end, kind } of mergeSecretSpans(cards)) {
    const step = kind === "card_number" ? 1 : 2;
    marked += text.slice(at, start) + text.slice(start, end).replace(/[0-9]|[^ -~\s]/g, (c) => (c >= "0" && c <= "9" ? String((Number(c) + step) % 10) : String.fromCharCode(PRIVATE_USE + step)));
    at = end;
  }
  const other = applyLogPatterns(marked + text.slice(at));
  const out: SecretSpan[] = [];
  for (let i = 0; i < local.length; i += 1) {
    const code = other.charCodeAt(i);
    if (code === local.charCodeAt(i)) continue;
    const step = code > PRIVATE_USE ? code - PRIVATE_USE : (code - local.charCodeAt(i) + 10) % 10;
    const kind = step === 1 ? "card_number" : "card_data";
    const last = out[out.length - 1];
    // Grupper i samme nummer slås sammen til ett spenn.
    if (last !== undefined && last.kind === kind && /^[ ./-]{0,3}$/.test(local.slice(last.end, i))) last.end = i + 1;
    else out.push({ start: i, end: i + 1, kind, order: step === 1 ? (KIND_ORDER.get("card_number") as number) : ADDITIVE_ORDER });
  }
  return out;
}

/** Kort og kortdata bestemmes av originalteksten: det som står igjen av dem etter de lokale mønstrene, redigeres sammen med sentralens funn. */
export function redactLogText(text: string): string {
  const local = applyLogPatterns(text);
  if (local === text) return scanForSecrets(text).text;
  const cards = scanSecretSpans(text).filter((span) => span.kind === "card_number" || span.kind === "card_data");
  return applySecretSpans(local, [...scanSecretSpans(local), ...cardRemains(text, local, cards)]).text;
}

// eslint-disable-next-line no-control-regex -- kontrolltegn i en loggmelding er nettopp det som skal bort
const LOG_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
/**
 * Øvre grense for hvor mye av en loggverdi som skannes. Fiks-runde 1 (review B, L3): 64 KB var for lavt - et token bak en stor skjult blokk (`[REDACTED:private_key] ghp_…`) ble kuttet midt i, og et halvt token sto igjen i utdata. 8 MiB er det
 * største en transport leverer (docker-logger: 8 MB per linje), så i praksis skannes ALT FØR kuttet. Arbeidet vokser lineært med lengden (målt på 8 MiB: ca. 0,6-1,4 s CPU for ASCII-logg/norsk prosa; verste adversarielle former er flere sekunder PER MiB, se runbook §6),
 * og alt kjører synkront på hendelsesløkken. Over taket gjelder kutt-før-skann fortsatt (kjent, dokumentert grense).
 */
const LOG_SCAN_MAX_CHARS = 8 * 1024 * 1024;

/**
 * WP-SEC2 (K7c): felles redaksjon for FEILTEKST/loggmeldinger som kan komme fra en leverandør/HTTP/underprosess (`console.error(...)` med `err.message`). Tar en `Error`, en streng eller en hvilken som helst verdi;
 * skanner for hemmeligheter FØRST (på inntil `LOG_SCAN_MAX_CHARS`), fjerner kontrolltegn (én linje, ingen logginjeksjon) og kutter SIST til `max` tegn. Aldri en kastet feil.
 */
export function redactForLog(value: unknown, max = 300): string {
  let text: string;
  try {
    if (value instanceof Error) text = `${value.name}: ${value.message}`;
    else if (typeof value === "string") text = value;
    else text = JSON.stringify(value) ?? String(value);
  } catch {
    text = "[uleselig verdi]";
  }
  const scanned = scanForSecrets(text.length > LOG_SCAN_MAX_CHARS ? text.slice(0, LOG_SCAN_MAX_CHARS) : text).text;
  return scanned.replace(LOG_CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, Math.max(0, max));
}

import { TENANT_ID_PATTERN } from "@jarvis/contracts";

/**
 * WP-MC8b (HF3 MC-8 del b, DA3): objektnøkkel-policy for et FREMTIDIG objektlager. Ren og leverandørfri (regel 3, D-64): ingen SDK, ingen filsystem, ingen nettverk. DORMANT/`BUILT_UNWIRED`:
 * ingen produksjonskode bruker den ennå (vision-snapshots har egen nøkkelform, se `modules/vision/src/snapshots.ts`); å velge et objektlager er en D-64-sak som eieren avgjør.
 *
 * Nøkkelen er ALLTID `org/<org_id>/<data_class>/<segment>[/<segment>...]`. Det finnes ingen måte å lage en tenant-uavhengig nøkkel på, og ingen måte å lese en tenant ut av en nøkkel som
 * ikke har den formen. Policyen REPARERER aldri: en nøkkel som ikke allerede er kanonisk avvises (ingen stille trimming, ingen sammenslåing av `//`, ingen Unicode-normalisering som kan
 * gjøre to ulike tegnfølger like). Segmenter er kun ASCII små bokstaver, tall, `.`, `_` og `-`:
 *  - ingen stor/liten-kollisjon (`Org-A` og `org-a` ville blitt samme katalog på et case-insensitivt lager: derfor avvises store bokstaver i stedet for å bli foldet),
 *  - ingen Unicode-triks (heltallsprikker U+FF0E, `‥`, RTL-overstyring, nullbredde-tegn, kombinerende tegn, NFC/NFD-varianter): alt utenfor ASCII-hviteliste avvises,
 *  - ingen kontrolltegn/NUL/linjeskift, ingen `%` (ingen prosentkoding å dekode feil), ingen `\\`, ingen `:`, ingen mellomrom,
 *  - ingen `.`/`..`-segment, ingen tomt segment (`//`, ledende/avsluttende `/`), ingen segment som starter eller slutter med `.` (skjulte filer, avkortede etterfølgende punktum),
 *  - lengdegrenser på hele nøkkelen og på hvert segment.
 */

export const OBJECT_KEY_ROOT = "org";
export const OBJECT_KEY_MAX_LENGTH = 512;
export const OBJECT_KEY_MAX_SEGMENTS = 16;
export const OBJECT_SEGMENT_MAX_LENGTH = 128;
const DATA_CLASS_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;
const SEGMENT_PATTERN = /^[a-z0-9_-](?:[a-z0-9._-]*[a-z0-9_-])?$/;

export type ObjectKeyErrorCode =
  | "key_not_string"
  | "key_too_long"
  | "key_not_canonical"
  | "key_wrong_root"
  | "key_too_many_segments"
  | "org_invalid"
  | "org_mismatch"
  | "data_class_invalid"
  | "data_class_not_allowed"
  | "segment_empty"
  | "segment_traversal"
  | "segment_invalid"
  | "segment_too_long"
  | "path_required"
  | "prefix_mismatch";

export class ObjectKeyError extends Error {
  readonly code: ObjectKeyErrorCode;
  constructor(code: ObjectKeyErrorCode) {
    super(`object_key_invalid:${code}`);
    this.name = "ObjectKeyError";
    this.code = code;
  }
}

export interface ObjectKeyParts {
  org_id: string;
  data_class: string;
  /** Segmentene under `org/<org_id>/<data_class>/` (minst ett). */
  segments: readonly string[];
}

export interface ObjectKeyPolicyOptions {
  /** Lukket liste over tillatte dataklasser. Utelatt = enhver gyldig form (`[a-z][a-z0-9_]{0,47}`). */
  allowedDataClasses?: readonly string[];
}

export class ObjectKeyPolicy {
  private readonly allowed: ReadonlySet<string> | undefined;

  constructor(options: ObjectKeyPolicyOptions = {}) {
    this.allowed = options.allowedDataClasses === undefined ? undefined : new Set(options.allowedDataClasses);
  }

  private orgOf(orgId: unknown): string {
    if (typeof orgId !== "string" || !TENANT_ID_PATTERN.test(orgId)) throw new ObjectKeyError("org_invalid");
    return orgId;
  }

  private classOf(dataClass: unknown): string {
    if (typeof dataClass !== "string" || !DATA_CLASS_PATTERN.test(dataClass)) throw new ObjectKeyError("data_class_invalid");
    if (this.allowed !== undefined && !this.allowed.has(dataClass)) throw new ObjectKeyError("data_class_not_allowed");
    return dataClass;
  }

  private segmentOf(segment: unknown): string {
    if (typeof segment !== "string" || segment.length === 0) throw new ObjectKeyError("segment_empty");
    // `.`, `..` og alt med to punktum på rad (`a..b`) avvises: ingen tolkning av segmentet kan bli en katalogtraversering.
    if (/^\.+$/.test(segment) || segment.includes("..")) throw new ObjectKeyError("segment_traversal");
    if (segment.length > OBJECT_SEGMENT_MAX_LENGTH) throw new ObjectKeyError("segment_too_long");
    if (!SEGMENT_PATTERN.test(segment)) throw new ObjectKeyError("segment_invalid");
    return segment;
  }

  /** Bygger den kanoniske nøkkelen. `path` er enten en `/`-skilt streng eller en liste segmenter; tomt segment, `.`/`..` og alt utenfor hvitelisten avvises. */
  build(input: { org_id: string; data_class: string; path: string | readonly string[] }): string {
    const org = this.orgOf(input.org_id);
    const dataClass = this.classOf(input.data_class);
    const segments = typeof input.path === "string" ? input.path.split("/") : [...input.path];
    if (segments.length === 0 || (segments.length === 1 && segments[0] === "")) throw new ObjectKeyError("path_required");
    if (segments.length > OBJECT_KEY_MAX_SEGMENTS - 3) throw new ObjectKeyError("key_too_many_segments");
    const clean = segments.map((s) => this.segmentOf(s));
    const key = [OBJECT_KEY_ROOT, org, dataClass, ...clean].join("/");
    if (key.length > OBJECT_KEY_MAX_LENGTH) throw new ObjectKeyError("key_too_long");
    return key;
  }

  /** Prefikset (uten avsluttende `/`) for en org + dataklasse, eventuelt med et delprefiks. Brukes som `object_prefix` i et tilgangskrav. */
  prefix(input: { org_id: string; data_class: string; path?: string | readonly string[] }): string {
    const org = this.orgOf(input.org_id);
    const dataClass = this.classOf(input.data_class);
    const segments = input.path === undefined ? [] : typeof input.path === "string" ? (input.path === "" ? [] : input.path.split("/")) : [...input.path];
    if (segments.length > OBJECT_KEY_MAX_SEGMENTS - 3) throw new ObjectKeyError("key_too_many_segments");
    const clean = segments.map((s) => this.segmentOf(s));
    const prefix = [OBJECT_KEY_ROOT, org, dataClass, ...clean].join("/");
    if (prefix.length > OBJECT_KEY_MAX_LENGTH) throw new ObjectKeyError("key_too_long");
    return prefix;
  }

  /** Leser en nøkkel tilbake til delene sine. Avviser alt som ikke allerede er kanonisk (`build(parse(k)) === k` for hver gyldig nøkkel). */
  parse(key: unknown): ObjectKeyParts {
    if (typeof key !== "string") throw new ObjectKeyError("key_not_string");
    if (key.length > OBJECT_KEY_MAX_LENGTH) throw new ObjectKeyError("key_too_long");
    const parts = key.split("/");
    if (parts[0] !== OBJECT_KEY_ROOT) throw new ObjectKeyError("key_wrong_root");
    if (parts.length < 4) throw new ObjectKeyError("path_required");
    if (parts.length > OBJECT_KEY_MAX_SEGMENTS) throw new ObjectKeyError("key_too_many_segments");
    const org = this.orgOf(parts[1]);
    const dataClass = this.classOf(parts[2]);
    const segments = parts.slice(3).map((s) => this.segmentOf(s));
    const rebuilt = [OBJECT_KEY_ROOT, org, dataClass, ...segments].join("/");
    if (rebuilt !== key) throw new ObjectKeyError("key_not_canonical");
    return { org_id: org, data_class: dataClass, segments };
  }

  /** Hører nøkkelen til EXACT denne orgen? Sammenligner org-SEGMENTET (aldri `startsWith`: `org/t-a` er ikke prefiks for `org/t-ab/...`). Kaster ved ugyldig nøkkel eller annen org. */
  assertBelongsToOrg(key: unknown, orgId: string): ObjectKeyParts {
    const expected = this.orgOf(orgId);
    const parsed = this.parse(key);
    if (parsed.org_id !== expected) throw new ObjectKeyError("org_mismatch");
    return parsed;
  }

  /** Ligger nøkkelen under prefikset (segment for segment)? Begge må være kanoniske og i samme org. */
  assertUnderPrefix(key: unknown, prefix: string): ObjectKeyParts {
    const parsedKey = this.parse(key);
    const prefixParts = prefix.split("/");
    if (prefixParts[0] !== OBJECT_KEY_ROOT || prefixParts.length < 3) throw new ObjectKeyError("key_wrong_root");
    const org = this.orgOf(prefixParts[1]);
    const dataClass = this.classOf(prefixParts[2]);
    const tail = prefixParts.slice(3).map((s) => this.segmentOf(s));
    if ([OBJECT_KEY_ROOT, org, dataClass, ...tail].join("/") !== prefix) throw new ObjectKeyError("key_not_canonical");
    if (parsedKey.org_id !== org || parsedKey.data_class !== dataClass) throw new ObjectKeyError("prefix_mismatch");
    if (parsedKey.segments.length < tail.length || tail.some((s, i) => parsedKey.segments[i] !== s)) throw new ObjectKeyError("prefix_mismatch");
    return parsedKey;
  }
}

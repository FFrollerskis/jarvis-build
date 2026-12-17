import { createPublicKey, generateKeyPairSync, verify, webcrypto, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { buildDeviceProofMessage, deviceKeyDigestFromPem, deviceProofBrowserSource } from "@jarvis/contracts";
import { FakeDocument, FakeIndexedDb } from "./support/fake-dom.ts";

/**
 * WP-SECFIX2 (F4-4, F1-5): LOGIKKBEVIS for det delte nøkkelskriptet `apps/web/device-key.js` i en vm-kontekst (fake IndexedDB, WebCrypto Ed25519 fra Node). Den EKTE nettleseren (Chromium) bevises i
 * `secfix2-device-key-browser.test.ts`; her dekkes alle grener som en ekte nettleser ikke lar seg tvinge inn i (lagring som feiler midt i flyttingen, to faner som starter samtidig, ødelagt eldre nøkkel).
 * Bevist: nøkkelen er IKKE eksporterbar; en eldre JWK i localStorage flyttes med samme offentlige nøkkel og slettes FØRST etter bekreftet signering; hver feil beholder den gamle oppførselen med en synlig melding;
 * beviset signerer den domeneskilte meldingen (aldri den rå challengen) med nøyaktig de bytene tjenerens byggefunksjon gir.
 */
const KEY_SCRIPT = readFileSync(new URL("../../web/device-key.js", import.meta.url), "utf8");
const LEGACY = "jarvis.devicekey";
type Key = webcrypto.CryptoKey;

interface Loaded { privateKey: Key; publicKey: Key; publicKeyPem: string; legacy: boolean; migrated: boolean; notice: string | null }
interface KeyApi {
  loadOrCreate(): Promise<Loaded>;
  signChallenge(privateKey: Key, deviceId: string, purpose: string, enrolledKeySha256?: string): Promise<{ challenge: string; signature: string }>;
  publicKeyPem(publicKey: Key): Promise<string>;
  getNotice(): string | null;
  storageKeys: { legacy: string; database: string; store: string; record: string };
}

interface Tab {
  readonly key: KeyApi;
  readonly storage: Map<string, string>;
  readonly idb: FakeIndexedDb;
  readonly document: FakeDocument;
  readonly fetchCalls: Array<{ path: string; body: Record<string, unknown> }>;
  readonly context: vm.Context;
  readonly removals: Array<{ recordPresent: boolean }>;
}

interface TabOptions {
  storage?: Map<string, string>;
  idb?: FakeIndexedDb;
  /** `removeItem` kaster. */
  removeThrows?: boolean;
  /** `removeItem` gjør ingenting (men kaster ikke). */
  removeNoop?: boolean;
  challenge?: string;
  challengeStatus?: number;
  /** Erstatter `crypto` i siden (se `cryptoWithFailingVerify`). */
  cryptoOverride?: unknown;
}

/** En `crypto` der de første `failures` kallene til `subtle.verify` gir `false` (alt annet er ekte WebCrypto): lar en test tvinge selvtesten av nøkkelparet til å feile uten en ødelagt nøkkel (Node avviser en JWK med feil `d`). */
function cryptoWithFailingVerify(failures: number): unknown {
  let remaining = failures;
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, prop) {
      if (prop === "verify") {
        return async (...args: Parameters<typeof target.verify>): Promise<boolean> => {
          if (remaining > 0) {
            remaining -= 1;
            return false;
          }
          return target.verify(...args);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
  return {
    subtle,
    getRandomValues: <T extends ArrayBufferView>(array: T): T => {
      webcrypto.getRandomValues(array as unknown as Uint8Array);
      return array;
    }
  };
}

function openTab(options: TabOptions = {}): Tab {
  const storage = options.storage ?? new Map<string, string>();
  const idb = options.idb ?? new FakeIndexedDb();
  const document = new FakeDocument("<html><body></body></html>");
  const fetchCalls: Tab["fetchCalls"] = [];
  const removals: Tab["removals"] = [];
  const context = vm.createContext({
    document,
    indexedDB: idb,
    crypto: options.cryptoOverride ?? webcrypto,
    TextEncoder,
    btoa,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => {
        removals.push({ recordPresent: idb.record() !== undefined });
        if (options.removeThrows === true) throw new Error("storage_denied");
        if (options.removeNoop !== true) storage.delete(k);
      }
    },
    fetch: async (path: string, init?: { body?: string }) => {
      fetchCalls.push({ path, body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
      const status = options.challengeStatus ?? 200;
      return { ok: status >= 200 && status < 300, status, json: async () => ({ challenge: options.challenge ?? "chal-test-0001" }) };
    }
  });
  vm.runInContext(deviceProofBrowserSource(), context);
  vm.runInContext(KEY_SCRIPT, context);
  return { key: vm.runInContext("JarvisDeviceKey", context) as KeyApi, storage, idb, document, fetchCalls, context, removals };
}

/** En eldre nøkkel slik forrige sideversjon lagret den: JWK av en eksporterbar privatnøkkel (Chromium legger til `ext` og `key_ops`). */
function legacyKey(): { keys: { publicKey: KeyObject; privateKey: KeyObject }; json: string; pem: string } {
  const keys = generateKeyPairSync("ed25519");
  const jwk = { ...keys.privateKey.export({ format: "jwk" }), ext: true, key_ops: ["sign"] };
  return { keys, json: JSON.stringify(jwk), pem: keys.publicKey.export({ type: "spki", format: "pem" }).toString() };
}

const verifyWith = (publicKey: KeyObject, message: string, signatureB64: string): boolean => verify(null, Buffer.from(message, "utf8"), publicKey, Buffer.from(signatureB64, "base64"));
const errorOf = async (promise: Promise<unknown>): Promise<(Error & { code?: string }) | null> => promise.then(() => null, (e: unknown) => e as Error & { code?: string });

describe("ny nøkkel: lages ikke-eksporterbar i IndexedDB og aldri i localStorage", () => {
  it("første lasting: Ed25519, extractable=false, post i IndexedDB, ingenting i localStorage", async () => {
    const tab = openTab();
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: false, migrated: false, notice: null });
    expect(loaded.privateKey.extractable).toBe(false);
    expect(loaded.privateKey.algorithm.name).toBe("Ed25519");
    expect(loaded.privateKey.usages).toEqual(["sign"]);
    expect(tab.storage.size).toBe(0);
    const record = tab.idb.record();
    expect(record?.["privateKey"]).toBe(loaded.privateKey);
    expect(record?.["publicKeyPem"]).toBe(loaded.publicKeyPem);
    expect(createPublicKey(loaded.publicKeyPem).asymmetricKeyType).toBe("ed25519");
    expect(loaded.publicKeyPem).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n$/);
  });

  it("selve nøkkelen kan ikke leses ut: exportKey (jwk, pkcs8, raw) kaster InvalidAccessError, også for et XSS-skript i samme side", async () => {
    const tab = openTab();
    const { privateKey } = await tab.key.loadOrCreate();
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["jwk", () => webcrypto.subtle.exportKey("jwk", privateKey)],
      ["pkcs8", () => webcrypto.subtle.exportKey("pkcs8", privateKey)],
      ["raw", () => webcrypto.subtle.exportKey("raw", privateKey)]
    ];
    for (const [format, attempt] of attempts) {
      const err = await errorOf(attempt());
      expect(err, format).not.toBeNull();
      // Node kaller feilen `InvalidAccessException`, nettleserne `InvalidAccessError` (sistnevnte bevises i Chromium-testen).
      expect(err?.name, format).toMatch(/^InvalidAccess(Error|Exception)$/);
    }
    // Den offentlige nøkkelen er eksporterbar (SPKI) - den er ikke hemmelig og trengs for innrullering.
    expect(await tab.key.publicKeyPem((await tab.key.loadOrCreate()).publicKey)).toContain("BEGIN PUBLIC KEY");
  });

  it("neste sidelasting (ny fane, samme lagring) får SAMME nøkkel: ingen ny nøkkel lages", async () => {
    const first = openTab();
    const a = await first.key.loadOrCreate();
    const second = openTab({ storage: first.storage, idb: first.idb });
    const b = await second.key.loadOrCreate();
    expect(b.publicKeyPem).toBe(a.publicKeyPem);
    expect(b.migrated).toBe(false);
    expect(first.idb.rows.get("keys")?.size).toBe(1);
  });

  it("samtidige kall i samme side deler ETT oppslag (samme resultat, én nøkkel)", async () => {
    const tab = openTab();
    const [a, b] = await Promise.all([tab.key.loadOrCreate(), tab.key.loadOrCreate()]);
    expect(b).toBe(a);
    expect(tab.idb.rows.get("keys")?.size).toBe(1);
  });

  it("to faner som starter samtidig lager aldri hver sin nøkkel: taperen bruker vinnerens", async () => {
    const idb = new FakeIndexedDb();
    const storage = new Map<string, string>();
    const tabs = [openTab({ idb, storage }), openTab({ idb, storage })];
    const [a, b] = await Promise.all(tabs.map((t) => t.key.loadOrCreate()));
    expect((a as Loaded).publicKeyPem).toBe((b as Loaded).publicKeyPem);
    expect(idb.record()?.["publicKeyPem"]).toBe((a as Loaded).publicKeyPem);
    expect(idb.rows.get("keys")?.size).toBe(1);
  });
});

describe("flytting fra localStorage: samme offentlige nøkkel, sletting først etter bekreftet signering", () => {
  it("en eldre JWK flyttes: samme offentlige nøkkel (fingeravtrykk), ikke-eksporterbar, localStorage tom, signaturen verifiserer mot den gamle offentlige nøkkelen", async () => {
    const legacy = legacyKey();
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: false, migrated: true, notice: null });
    expect(loaded.publicKeyPem).toBe(legacy.pem);
    expect(deviceKeyDigestFromPem(loaded.publicKeyPem)).toBe(deviceKeyDigestFromPem(legacy.pem));
    expect(loaded.privateKey.extractable).toBe(false);
    expect(tab.storage.has(LEGACY)).toBe(false);
    expect(tab.storage.size).toBe(0);
    expect(tab.idb.record()).toMatchObject({ publicKeyPem: legacy.pem, migrated_from: "localStorage" });
    expect(tab.document.getElementById("device-key-notice")).toBeNull();
    // Den flyttede nøkkelen beviser fortsatt for den GAMLE offentlige nøkkelen (ingen ny innrullering).
    const proof = await tab.key.signChallenge(loaded.privateKey, "web-1", "session");
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "session", challenge: proof.challenge }), proof.signature)).toBe(true);
    const err = await errorOf(webcrypto.subtle.exportKey("jwk", loaded.privateKey));
    expect(err?.name).toMatch(/^InvalidAccess(Error|Exception)$/);
  });

  it("rekkefølgen: localStorage-oppføringen slettes først når den beskyttede nøkkelen ligger i IndexedDB", async () => {
    const legacy = legacyKey();
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]) });
    await tab.key.loadOrCreate();
    expect(tab.removals).toEqual([{ recordPresent: true }]);
  });

  it("neste lasting etter vellykket flytting: ingen eldre nøkkel å rydde, samme nøkkel, ingen melding", async () => {
    const legacy = legacyKey();
    const first = openTab({ storage: new Map([[LEGACY, legacy.json]]) });
    await first.key.loadOrCreate();
    const second = openTab({ storage: first.storage, idb: first.idb });
    const again = await second.key.loadOrCreate();
    expect(again).toMatchObject({ migrated: false, legacy: false, notice: null, publicKeyPem: legacy.pem });
    expect(second.removals).toEqual([]);
  });

  it("IndexedDB-skriving feiler (kvote): INGEN sletting, den gamle nøkkelen brukes som før med melding, og ingen post ligger igjen", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    idb.failAdd = "QuotaExceededError";
    const tab = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(tab.key.getNotice()).toBe(loaded.notice);
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
    expect(tab.removals).toEqual([]);
    expect(idb.record()).toBeUndefined();
    const proof = await tab.key.signChallenge(loaded.privateKey, "web-1", "session");
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "session", challenge: proof.challenge }), proof.signature)).toBe(true);
    const banner = tab.document.getElementById("device-key-notice");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toBe(loaded.notice);
  });

  it("den eldre nøkkelen må signere og verifisere FØR noe skrives til IndexedDB: består den ikke selvtesten, ligger det ingen post der, ingenting slettes, og den gamle oppførselen brukes med melding", async () => {
    const legacy = legacyKey();
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]), cryptoOverride: cryptoWithFailingVerify(1) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(tab.idb.record(), "ingen post skal skrives før selvtesten har bestått").toBeUndefined();
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
    expect(tab.removals).toEqual([]);
  });

  it("kontroll: uten den tvungne feilen består selvtesten og flyttingen går gjennom (samme oppsett)", async () => {
    const legacy = legacyKey();
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]), cryptoOverride: cryptoWithFailingVerify(0) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: false, migrated: true, publicKeyPem: legacy.pem });
    expect(tab.idb.record()).toMatchObject({ publicKeyPem: legacy.pem });
    expect(tab.storage.has(LEGACY)).toBe(false);
  });

  it("IndexedDB kan ikke åpnes og en eldre nøkkel finnes: gammel oppførsel med melding, oppføringen urørt", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    idb.failOpen = true;
    const tab = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("tillater ikke beskyttet nøkkellagring");
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
  });

  it("sletting av oppføringen kaster: den gamle nøkkelen brukes med melding; neste lasting rydder (samme nøkkel i begge) og melder flyttingen ferdig", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    const first = openTab({ idb, removeThrows: true, storage: new Map([[LEGACY, legacy.json]]) });
    const a = await first.key.loadOrCreate();
    expect(a).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(a.notice).toContain("kunne ikke flyttes");
    expect(first.storage.get(LEGACY)).toBe(legacy.json);
    expect(idb.record()?.["publicKeyPem"]).toBe(legacy.pem);
    const second = openTab({ idb, storage: first.storage });
    const b = await second.key.loadOrCreate();
    expect(b).toMatchObject({ legacy: false, migrated: true, notice: null, publicKeyPem: legacy.pem });
    expect(second.storage.has(LEGACY)).toBe(false);
  });

  it("sletting som stille ikke har effekt avvises: oppføringen finnes fortsatt, så flyttingen regnes som mislykket (aldri «ferdig» uten bevis)", async () => {
    const legacy = legacyKey();
    const tab = openTab({ removeNoop: true, storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
  });

  it("en beskyttet nøkkel finnes og den eldre er en ANNEN nøkkel: den beskyttede brukes, den eldre slettes IKKE, og konflikten meldes", async () => {
    const idb = new FakeIndexedDb();
    const first = openTab({ idb });
    const protectedKey = await first.key.loadOrCreate();
    const other = legacyKey();
    const tab = openTab({ idb, storage: new Map([[LEGACY, other.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded.publicKeyPem).toBe(protectedKey.publicKeyPem);
    expect(loaded.notice).toContain("ikke den samme nøkkelen");
    expect(tab.storage.get(LEGACY)).toBe(other.json);
    expect(tab.removals).toEqual([]);
  });

  it("ødelagt eldre nøkkel (ugyldig JSON eller feil form): en ny beskyttet nøkkel lages, den ødelagte slettes IKKE, og meldingen sier at enheten må rulles inn på nytt", async () => {
    for (const broken of ["{ikke-json", JSON.stringify({ kty: "RSA", n: "x", e: "AQAB" }), JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "AAAA" }), "[]", "null0"]) {
      const tab = openTab({ storage: new Map([[LEGACY, broken]]) });
      const loaded = await tab.key.loadOrCreate();
      expect(loaded.privateKey.extractable, broken).toBe(false);
      expect(loaded.legacy, broken).toBe(false);
      expect(loaded.notice, broken).toContain("ødelagt");
      expect(tab.storage.get(LEGACY), broken).toBe(broken);
      expect(tab.removals, broken).toEqual([]);
      expect(tab.idb.record()?.["publicKeyPem"], broken).toBe(loaded.publicKeyPem);
    }
  });

  /** En privatnøkkel i den ytre WebCrypto-verdenen som IKKE hører til noen av de eldre nøklene i testen: lagres i stedet for den riktige for å simulere en lagring som leverer feil post. */
  async function unrelatedPrivateKey(): Promise<Key> {
    return webcrypto.subtle.importKey("jwk", JSON.parse(legacyKey().json), { name: "Ed25519" }, false, ["sign"]);
  }

  it("den LAGREDE nøkkelen leses tilbake og må signere før noe slettes: en lagret privatnøkkel som ikke hører til den offentlige gir INGEN sletting, og den gamle nøkkelen brukes med melding", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    const wrong = await unrelatedPrivateKey();
    // Samme offentlige nøkkel og samme PEM som ble lagt inn: kun signeringsprøven av den lagrede nøkkelen kan oppdage feilen.
    idb.rewriteAdd = (record) => ({ ...record, privateKey: wrong });
    const tab = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
    expect(tab.removals).toEqual([]);
    const proof = await tab.key.signChallenge(loaded.privateKey, "web-1", "session");
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "session", challenge: proof.challenge }), proof.signature)).toBe(true);
  });

  it("den lagrede posten må være den som ble flyttet: en ANNEN offentlig nøkkel (PEM) etter tilbakelesing gir INGEN sletting, selv når nøkkelparet i posten signerer fint", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    const otherPem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    idb.rewriteAdd = (record) => ({ ...record, publicKeyPem: otherPem });
    const tab = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    const loaded = await tab.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(tab.storage.get(LEGACY)).toBe(legacy.json);
    expect(tab.removals).toEqual([]);
  });

  it("en beskyttet nøkkel som ikke signerer, med en gammel kopi av SAMME nøkkel (neste lasting etter en flytting som ga en ubrukelig post): kopien slettes IKKE og er den som brukes, med melding", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    const wrong = await unrelatedPrivateKey();
    idb.rewriteAdd = (record) => ({ ...record, privateKey: wrong });
    const first = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    await first.key.loadOrCreate();
    // Posten ligger nå i IndexedDB med en privatnøkkel som ikke passer; den gamle kopien er fortsatt der.
    idb.rewriteAdd = null;
    expect(idb.record()?.["privateKey"]).toBe(wrong);
    const second = openTab({ idb, storage: first.storage });
    const loaded = await second.key.loadOrCreate();
    expect(loaded).toMatchObject({ legacy: true, migrated: false, publicKeyPem: legacy.pem });
    expect(loaded.notice).toContain("kunne ikke flyttes");
    expect(second.storage.get(LEGACY)).toBe(legacy.json);
    expect(second.removals).toEqual([]);
    // Enheten er ikke mistet: den gamle nøkkelen signerer, og signaturen verifiserer mot den offentlige nøkkelen enheten er innrullert med.
    const proof = await second.key.signChallenge(loaded.privateKey, "web-1", "session");
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "session", challenge: proof.challenge }), proof.signature)).toBe(true);
  });
});

describe("IndexedDB utilgjengelig uten eldre nøkkel: ingen reserve som lagrer en eksporterbar nøkkel", () => {
  it("laster kaster en norsk feil med kode, viser banner, og ingenting lagres noe sted", async () => {
    const idb = new FakeIndexedDb();
    idb.failOpen = true;
    const tab = openTab({ idb });
    const err = await errorOf(tab.key.loadOrCreate());
    expect(err?.code).toBe("device_key_store_unavailable");
    expect(err?.message).toContain("IndexedDB");
    expect(tab.storage.size).toBe(0);
    expect(idb.record()).toBeUndefined();
    expect(tab.document.getElementById("device-key-notice")?.textContent).toBe(err?.message);
    expect(tab.key.getNotice()).toBe(err?.message);
  });

  it("IndexedDB finnes ikke i det hele tatt (typeof indexedDB === 'undefined')", async () => {
    const tab = openTab();
    const missing = vm.createContext({ document: tab.document, crypto: webcrypto, TextEncoder, btoa, localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
    vm.runInContext(deviceProofBrowserSource(), missing);
    vm.runInContext(KEY_SCRIPT, missing);
    const api = vm.runInContext("JarvisDeviceKey", missing) as KeyApi;
    const err = await errorOf(api.loadOrCreate());
    expect(err?.code).toBe("device_key_store_unavailable");
  });
});

describe("det eksporterte objektet", () => {
  it("er frosset (også lagringsnøklene): en annen side-kode kan ikke bytte ut loadOrCreate eller signChallenge", () => {
    const tab = openTab();
    expect(Object.isFrozen(tab.key)).toBe(true);
    expect(Object.isFrozen(tab.key.storageKeys)).toBe(true);
    const before = { load: tab.key.loadOrCreate, sign: tab.key.signChallenge };
    for (const name of ["loadOrCreate", "signChallenge"] as const) {
      try {
        (tab.key as unknown as Record<string, unknown>)[name] = () => null;
      } catch {
        // streng modus kaster; sloppy modus gjør ingenting. Begge er greit så lenge verdien er uendret.
      }
    }
    expect(tab.key.loadOrCreate).toBe(before.load);
    expect(tab.key.signChallenge).toBe(before.sign);
  });
});

describe("banneret", () => {
  it("ett element (#device-key-notice, role=alert) som gjenbrukes, med CSSOM-stil og kun textContent", async () => {
    const legacy = legacyKey();
    const idb = new FakeIndexedDb();
    idb.failAdd = "QuotaExceededError";
    const tab = openTab({ idb, storage: new Map([[LEGACY, legacy.json]]) });
    await tab.key.loadOrCreate();
    await tab.key.loadOrCreate();
    const banners = tab.document.body.children.filter((c) => c.id === "device-key-notice");
    expect(banners).toHaveLength(1);
    expect(banners[0]?.getAttribute("role")).toBe("alert");
    expect(banners[0]?.style["position"]).toBe("fixed");
    expect(banners[0]?.children).toHaveLength(0);
  });
});

describe("signChallenge: signerer den domeneskilte meldingen, aldri den rå challengen", () => {
  it.each(["session", "voice_session"] as const)("formål %s: forespørselen er {device_id, purpose}; signaturen verifiserer mot meldingen tjenerens byggefunksjon gir, og IKKE mot den rå challengen", async (purpose) => {
    const legacy = legacyKey();
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]), challenge: "chal-0b1c2d3e-4f5a-6789-abcd-ef0123456789" });
    const { privateKey } = await tab.key.loadOrCreate();
    const proof = await tab.key.signChallenge(privateKey, "web-abc", purpose);
    expect(tab.fetchCalls).toEqual([{ path: "/devices/challenge", body: { device_id: "web-abc", purpose } }]);
    expect(proof.challenge).toBe("chal-0b1c2d3e-4f5a-6789-abcd-ef0123456789");
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose, challenge: proof.challenge }), proof.signature)).toBe(true);
    expect(verifyWith(legacy.keys.publicKey, proof.challenge, proof.signature)).toBe(false);
    // Et annet formål gir en annen melding: samme signatur duger ikke der.
    const other = purpose === "session" ? "voice_session" : "session";
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: other, challenge: proof.challenge }), proof.signature)).toBe(false);
  });

  it("formål enroll: meldingen bærer nøkkelavtrykket (SHA-256 av SPKI DER); en annen nøkkel eller manglende avtrykk gir en annen melding", async () => {
    const legacy = legacyKey();
    const fresh = generateKeyPairSync("ed25519");
    const freshPem = fresh.publicKey.export({ type: "spki", format: "pem" }).toString();
    const digest = deviceKeyDigestFromPem(freshPem);
    const tab = openTab({ storage: new Map([[LEGACY, legacy.json]]), challenge: "chal-enroll-0001" });
    const { privateKey } = await tab.key.loadOrCreate();
    const proof = await tab.key.signChallenge(privateKey, "web-abc", "enroll", digest);
    expect(tab.fetchCalls[0]?.body).toEqual({ device_id: "web-abc", purpose: "enroll" });
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "enroll", challenge: proof.challenge, enrolled_key_sha256: digest }), proof.signature)).toBe(true);
    const otherDigest = deviceKeyDigestFromPem(legacy.pem);
    expect(verifyWith(legacy.keys.publicKey, buildDeviceProofMessage({ purpose: "enroll", challenge: proof.challenge, enrolled_key_sha256: otherDigest }), proof.signature)).toBe(false);
    // enroll uten (eller med ugyldig) avtrykk, og andre formål MED avtrykk, avvises FØR nettverkskallet: ingen utfordring brennes.
    expect((await errorOf(tab.key.signChallenge(privateKey, "web-abc", "enroll")))?.message).toBe("device_proof_key_digest_invalid");
    expect((await errorOf(tab.key.signChallenge(privateKey, "web-abc", "enroll", "ABC")))?.message).toBe("device_proof_key_digest_invalid");
    expect((await errorOf(tab.key.signChallenge(privateKey, "web-abc", "session", digest)))?.message).toBe("device_proof_key_digest_invalid");
    expect(tab.fetchCalls).toHaveLength(1);
  });

  it("ugyldig formål avvises FØR noe nettverkskall (ingen utfordring bortkastet)", async () => {
    const tab = openTab();
    const { privateKey } = await tab.key.loadOrCreate();
    for (const bad of ["login", "", "SESSION", "session ", "session\nenroll", "__proto__"]) {
      const err = await errorOf(tab.key.signChallenge(privateKey, "web-abc", bad));
      expect(err?.message, JSON.stringify(bad)).toBe("device_proof_purpose_invalid");
    }
    expect(await errorOf(tab.key.signChallenge(privateKey, "web-abc", undefined as unknown as string))).not.toBeNull();
    expect(tab.fetchCalls).toEqual([]);
  });

  it("serveren avviser utfordringen (429): kaster med statuskoden, ingen signatur lages", async () => {
    const tab = openTab({ challengeStatus: 429 });
    const { privateKey } = await tab.key.loadOrCreate();
    const err = await errorOf(tab.key.signChallenge(privateKey, "web-abc", "session"));
    expect(err?.message).toBe("devices/challenge: 429");
  });

  it("meldingsbyggeren i siden er den samme kildeteksten som tjenerens (samme bytes for alle tre formål)", () => {
    const tab = openTab();
    const digest = "a".repeat(64);
    for (const input of [{ purpose: "session", challenge: "chal-1" }, { purpose: "voice_session", challenge: "chal-2" }, { purpose: "enroll", challenge: "chal-3", enrolled_key_sha256: digest }]) {
      const inPage = vm.runInContext(`JarvisDeviceProof.buildDeviceProofMessage(${JSON.stringify(input)})`, tab.context) as string;
      expect(inPage).toBe(buildDeviceProofMessage(input as Parameters<typeof buildDeviceProofMessage>[0]));
    }
  });
});

/** Koden uten kommentarer (skriptet har ingen `/*` eller `//` inne i strenger): kildevaktene skal se på det som KJØRER, ikke på tekst som nevner et forbudt kall. */
const CODE = KEY_SCRIPT.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("kildevakt for nøkkelskriptet", () => {
  it("ingen HTML-innsetting, ingen eval, ingen eksport av privatnøkkelen, ingen eksporterbar nøkkel, ingen \\u-escape", () => {
    expect(CODE).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|\beval\s*\(|new\s+Function\s*\(/);
    // Kun SPKI (offentlig nøkkel) eksporteres; aldri jwk/pkcs8/raw av privatnøkkelen.
    const exports = [...CODE.matchAll(/exportKey\(\s*"([a-z0-9]+)"/g)].map((m) => m[1]);
    expect(exports).toEqual(["spki"]);
    // Alle nøkler som lages eller importeres for SIGNERING er ikke-eksporterbare.
    expect([...CODE.matchAll(/generateKey\([^)]*\)/g)].map((m) => m[0])).toEqual(['generateKey({ name: "Ed25519" }, false, ["sign", "verify"])']);
    const imports = [...CODE.matchAll(/importKey\(([^;]*?)\);/g)].map((m) => m[1] ?? "");
    expect(imports).toHaveLength(3);
    expect(imports.filter((i) => i.includes('"sign"'))).toHaveLength(2);
    for (const i of imports.filter((x) => x.includes('"sign"'))) expect(i).toMatch(/\{ name: "Ed25519" \}, false, \["sign"\]/);
    for (const i of imports.filter((x) => x.includes('"verify"'))) expect(i).toMatch(/\{ name: "Ed25519" \}, true, \["verify"\]/);
    expect(KEY_SCRIPT).not.toContain(["\\", "u"].join(""));
    // Kan settes inn i en <script> uten å bryte ut av den.
    expect(KEY_SCRIPT).not.toMatch(/<\/script|<!--/i);
  });

  it("nøkkelen skrives aldri til localStorage av skriptet (kun lesing og sletting av den eldre oppføringen)", () => {
    expect(CODE).not.toMatch(/localStorage\.setItem/);
    expect(CODE).not.toMatch(/sessionStorage/);
    expect([...CODE.matchAll(/localStorage\.(\w+)/g)].map((m) => m[1]).sort()).toEqual(["getItem", "getItem", "removeItem", "removeItem"]);
  });
});

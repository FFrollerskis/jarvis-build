/* exported JarvisDeviceKey */
// WP-SECFIX2 (F4-4 + F1-5): ÉN delt, innebygd funksjon for nettleserens enhetsnøkkel (Ed25519) og enhetsbeviset. Filen serveres ikke som egen ressurs (CSP tillater kun nonce-skript): `renderStaticPage()` i
// `apps/api/src/server.ts` setter den inn i hver side som bruker nøkkelen (stedfortrederen JARVIS_DEVICE_KEY_SCRIPT, en HTML-kommentar i siden), rett etter `JarvisDeviceProof` (den delte meldingsbyggeren fra `packages/contracts`).
//
//   - Nøkkelen er en IKKE-EKSPORTERBAR `CryptoKey` i IndexedDB (`extractable: false`): siden kan signere, men ingen skriptkode (heller ikke en XSS) kan lese ut selve nøkkelen med `crypto.subtle.exportKey`.
//   - En eldre nøkkel som JWK i `localStorage["jarvis.devicekey"]` flyttes ved første lasting: importeres med `extractable: false`, lagres i IndexedDB, signering bekreftes (også etter å ha lest nøkkelen tilbake),
//     og FØRST DA slettes localStorage-oppføringen. Samme offentlige nøkkel, ingen ny innrullering. Feiler noe underveis beholdes den gamle oppførselen og siden viser en tydelig melding: aldri stille tap av enheten.
//   - Finnes ikke IndexedDB (og ingen gammel nøkkel), lages ingen nøkkel: det finnes ingen reserve som lagrer en eksporterbar nøkkel.
//   - Signaturen er over den domeneskilte meldingen (`JarvisDeviceProof.buildDeviceProofMessage`), aldri den rå challengen; formålet (`session`, `voice_session`) oppgis av siden og bindes ved utstedelsen.
// Ingen `innerHTML`, ingen `eval`, ingen inline stil (banneret bruker CSSOM). Regler og rollback: `docs/runbooks/WPSECFIX2_DEVICE_PROOF_PURPOSE.md`.
const JarvisDeviceKey = (() => {
  "use strict";

  const LEGACY_STORAGE_KEY = "jarvis.devicekey";
  const DB_NAME = "jarvis-device-key";
  const DB_VERSION = 1;
  const STORE = "keys";
  const RECORD_ID = "device";

  const MESSAGES = Object.freeze({
    store_unavailable: "Beskyttet nøkkellagring (IndexedDB) er ikke tilgjengelig i denne nettleseren eller dette vinduet (privat vindu eller blokkert nettstedsdata?). Enheten kan ikke brukes til innlogging her, og ingen nøkkel er lagret.",
    legacy_unavailable: "Nettleseren tillater ikke beskyttet nøkkellagring (IndexedDB) her. Enhetsnøkkelen ligger fortsatt i den gamle lagringen og siden fungerer som før, men nøkkelen er ikke beskyttet mot eksport.",
    migration_failed: "Enhetsnøkkelen kunne ikke flyttes til nettleserens beskyttede lagring (IndexedDB). Den ligger fortsatt i den gamle lagringen og siden fungerer som før, men nøkkelen er ikke beskyttet mot eksport. Last siden på nytt; vedvarer feilen, er nettleseren ikke egnet for denne enheten.",
    conflict: "Det finnes både en beskyttet enhetsnøkkel og en eldre nøkkel i den gamle lagringen, og de er ikke den samme nøkkelen. Den beskyttede nøkkelen brukes; den eldre er ikke slettet. Rull enheten inn på nytt hvis innloggingen feiler.",
    legacy_corrupt: "Den gamle enhetsnøkkelen i nettleseren er ødelagt og kan ikke brukes. Den er ikke slettet. En ny, beskyttet nøkkel er laget; enheten må rulles inn på nytt (ny innrulleringsbillett).",
    legacy_cleanup_failed: "Den beskyttede enhetsnøkkelen virker, men den gamle kopien i nettleserens vanlige lagring kunne ikke slettes. Last siden på nytt; vedvarer feilen, bør nettstedsdata for denne siden tømmes (enheten må da rulles inn på nytt)."
  });

  let lastNotice = null;
  let inflight = null;

  function base64FromBuffer(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  /** SPKI DER til PEM, 64 tegn per linje og avsluttende linjeskift: samme form som serveren lagrer og som Swift-klienten sender. */
  function pemFromSpki(spkiBuffer) {
    const lines = base64FromBuffer(spkiBuffer).match(/.{1,64}/g) || [];
    return "-----BEGIN PUBLIC KEY-----\n" + lines.join("\n") + "\n-----END PUBLIC KEY-----\n";
  }

  async function publicKeyPem(publicKey) {
    return pemFromSpki(await crypto.subtle.exportKey("spki", publicKey));
  }

  function showNotice(text) {
    lastNotice = text;
    try {
      if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") return;
      let banner = document.getElementById("device-key-notice");
      if (!banner) {
        banner = document.createElement("div");
        banner.setAttribute("id", "device-key-notice");
        banner.setAttribute("role", "alert");
        banner.style.position = "fixed";
        banner.style.left = "0";
        banner.style.right = "0";
        banner.style.top = "0";
        banner.style.zIndex = "2147483647";
        banner.style.padding = "10px 16px";
        banner.style.background = "#7a1f1f";
        banner.style.color = "#ffffff";
        banner.style.font = "14px/1.4 system-ui, sans-serif";
        banner.style.borderBottom = "2px solid #ffffff";
        document.body.appendChild(banner);
      }
      banner.textContent = text;
    } catch {
      // Visningen er best effort: teksten ligger også i returverdien (`notice`) og i `getNotice()`.
    }
  }

  function storeUnavailableError(cause) {
    // Banneret vises også her: sidens egen feilvisning kan skjule årsaken, og eieren skal alltid få vite hvorfor enheten ikke kan brukes.
    showNotice(MESSAGES.store_unavailable);
    const err = new Error(MESSAGES.store_unavailable);
    err.code = "device_key_store_unavailable";
    if (cause !== undefined) err.cause = cause;
    return err;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined" || indexedDB === null) {
        reject(new Error("indexeddb_unavailable"));
        return;
      }
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("indexeddb_open_failed"));
      request.onblocked = () => reject(new Error("indexeddb_blocked"));
    });
  }

  function readRecord(db) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).get(RECORD_ID);
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error || request.error || new Error("indexeddb_read_failed"));
      tx.onabort = () => reject(tx.error || request.error || new Error("indexeddb_read_aborted"));
    });
  }

  /** Legger posten inn KUN hvis ingen finnes (`add`): to sider som starter samtidig kan aldri lage hver sin nøkkel. Svarer `added` eller `exists`. */
  function addRecord(db, record) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      let exists = false;
      const request = tx.objectStore(STORE).add(record);
      request.onerror = (event) => {
        if (request.error && request.error.name === "ConstraintError") {
          exists = true;
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        }
      };
      tx.oncomplete = () => resolve(exists ? "exists" : "added");
      tx.onerror = () => reject(tx.error || request.error || new Error("indexeddb_write_failed"));
      tx.onabort = () => {
        if (exists || (tx.error && tx.error.name === "ConstraintError")) resolve("exists");
        else reject(tx.error || request.error || new Error("indexeddb_write_aborted"));
      };
    });
  }

  /** Bekrefter at nøkkelparet faktisk signerer og verifiserer: en nøkkel som ikke virker skal aldri erstatte en som virker. */
  async function selfTest(privateKey, publicKey) {
    const data = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, data);
    if (!(await crypto.subtle.verify({ name: "Ed25519" }, publicKey, signature, data))) throw new Error("device_key_selftest_failed");
  }

  function parseLegacy() {
    let raw = null;
    try {
      raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    } catch {
      return null;
    }
    if (raw === null || raw === "") return null;
    try {
      const jwk = JSON.parse(raw);
      if (jwk && jwk.kty === "OKP" && jwk.crv === "Ed25519" && typeof jwk.x === "string" && typeof jwk.d === "string") return { jwk };
    } catch {
      // faller ned til «ødelagt»
    }
    return { corrupt: true };
  }

  async function publicKeyFromJwk(jwk) {
    return crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, true, ["verify"]);
  }

  function fromRecord(record) {
    if (!record || !record.privateKey || !record.publicKey || typeof record.publicKeyPem !== "string") throw new Error("device_key_record_invalid");
    return { privateKey: record.privateKey, publicKey: record.publicKey, publicKeyPem: record.publicKeyPem, legacy: false, migrated: false, notice: null };
  }

  /** Gammel oppførsel: nøkkelen fra localStorage brukes som før (importert uten eksportrett i minnet; selve JWK-en ligger fortsatt i localStorage), med en synlig melding. */
  async function legacyFallback(jwk, messageKey) {
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const publicKey = await publicKeyFromJwk(jwk);
    showNotice(MESSAGES[messageKey]);
    return { privateKey, publicKey, publicKeyPem: await publicKeyPem(publicKey), legacy: true, migrated: false, notice: MESSAGES[messageKey] };
  }

  function legacyEntryGone() {
    try {
      return localStorage.getItem(LEGACY_STORAGE_KEY) === null;
    } catch {
      return false;
    }
  }

  /** Den beskyttede nøkkelen finnes allerede og en gammel kopi ligger igjen: samme nøkkel gir sletting av kopien (etter signeringsprøve), en annen nøkkel gir melding og ingen sletting, og en beskyttet nøkkel som ikke signerer gir at den gamle kopien beholdes og brukes. */
  async function reconcileLegacy(key, legacy) {
    if (legacy.corrupt) {
      showNotice(MESSAGES.legacy_corrupt);
      return { ...key, notice: MESSAGES.legacy_corrupt };
    }
    const legacyPem = await publicKeyPem(await publicKeyFromJwk(legacy.jwk));
    if (legacyPem !== key.publicKeyPem) {
      showNotice(MESSAGES.conflict);
      return { ...key, notice: MESSAGES.conflict };
    }
    try {
      await selfTest(key.privateKey, key.publicKey);
    } catch {
      // Den beskyttede kopien av SAMME nøkkel signerer ikke: den gamle kopien er den eneste som virker, så den beholdes og BRUKES (aldri stille tap av enheten).
      return legacyFallback(legacy.jwk, "migration_failed");
    }
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (!legacyEntryGone()) throw new Error("legacy_entry_not_removed");
      return { ...key, migrated: true };
    } catch {
      showNotice(MESSAGES.legacy_cleanup_failed);
      return { ...key, notice: MESSAGES.legacy_cleanup_failed };
    }
  }

  async function migrateLegacy(db, legacy) {
    try {
      const privateKey = await crypto.subtle.importKey("jwk", legacy.jwk, { name: "Ed25519" }, false, ["sign"]);
      const publicKey = await publicKeyFromJwk(legacy.jwk);
      await selfTest(privateKey, publicKey);
      const pem = await publicKeyPem(publicKey);
      const outcome = await addRecord(db, { id: RECORD_ID, privateKey, publicKey, publicKeyPem: pem, created_at: new Date().toISOString(), migrated_from: "localStorage" });
      // Les tilbake fra IndexedDB og bevis at DEN lagrede nøkkelen signerer og er den samme offentlige nøkkelen, før noe slettes.
      const stored = fromRecord(await readRecord(db));
      if (outcome === "exists") return await reconcileLegacy(stored, legacy);
      await selfTest(stored.privateKey, stored.publicKey);
      if (stored.publicKeyPem !== pem) throw new Error("device_key_migration_public_key_mismatch");
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (!legacyEntryGone()) throw new Error("legacy_entry_not_removed");
      return { ...stored, migrated: true };
    } catch {
      return legacyFallback(legacy.jwk, "migration_failed");
    }
  }

  async function createFresh(db) {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    const pem = await publicKeyPem(pair.publicKey);
    const outcome = await addRecord(db, { id: RECORD_ID, privateKey: pair.privateKey, publicKey: pair.publicKey, publicKeyPem: pem, created_at: new Date().toISOString() });
    if (outcome === "exists") return fromRecord(await readRecord(db));
    return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicKeyPem: pem, legacy: false, migrated: false, notice: null };
  }

  async function load() {
    lastNotice = null;
    const legacy = parseLegacy();
    let db = null;
    try {
      db = await openDb();
    } catch (err) {
      if (legacy !== null && legacy.jwk) return legacyFallback(legacy.jwk, "legacy_unavailable");
      throw storeUnavailableError(err);
    }
    try {
      const existing = await readRecord(db);
      if (existing) {
        const key = fromRecord(existing);
        return legacy === null ? key : await reconcileLegacy(key, legacy);
      }
      if (legacy !== null && legacy.jwk) return await migrateLegacy(db, legacy);
      const fresh = await createFresh(db);
      if (legacy !== null && legacy.corrupt) {
        showNotice(MESSAGES.legacy_corrupt);
        return { ...fresh, notice: MESSAGES.legacy_corrupt };
      }
      return fresh;
    } catch (err) {
      if (err && err.code === "device_key_store_unavailable") throw err;
      if (legacy !== null && legacy.jwk) return legacyFallback(legacy.jwk, "migration_failed");
      throw storeUnavailableError(err);
    } finally {
      db.close();
    }
  }

  /**
   * Henter (eller lager) enhetsnøkkelen. Samtidige kall i samme side deler ett oppslag. Resultat: `{ privateKey, publicKey, publicKeyPem, legacy, migrated, notice }`;
   * `notice` er en synlig melding (også vist som banner) når noe krever eierens oppmerksomhet. Kaster en feil med norsk tekst og `code: "device_key_store_unavailable"` når nøkkelen ikke kan lagres trygt.
   */
  function loadOrCreate() {
    if (inflight === null) {
      inflight = load().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  /**
   * Enhetsbeviset for ett formål: ber serveren om en nonce FOR formålet (`/devices/challenge` krever `purpose`) og signerer den domeneskilte meldingen. `purpose` er `session` (innlogging/step-up),
   * `voice_session` (talesiden) eller `enroll`; for `enroll` må `enrolledKeySha256` (SHA-256 hex av den nye nøkkelens SPKI DER) oppgis. Den rå challengen signeres ALDRI.
   */
  async function signChallenge(privateKey, deviceId, purpose, enrolledKeySha256) {
    if (!JarvisDeviceProof.isDeviceProofPurpose(purpose)) throw new Error("device_proof_purpose_invalid");
    // Kombinasjonen formål/nøkkelavtrykk valideres FØR nettverkskallet: en feil kombinasjon skal ikke brenne en utfordring.
    if (purpose === "enroll" ? !JarvisDeviceProof.isDeviceProofKeyDigest(enrolledKeySha256) : enrolledKeySha256 !== undefined) throw new Error("device_proof_key_digest_invalid");
    const res = await fetch("/devices/challenge", {
      method: "POST",
      // Frist på 15 s: et kall uten svar avbrytes, så det ikke holder en forbindelse til serveren åpen (nettleseren har få per origin, og mange slike stopper hele origin).
      signal: typeof AbortSignal === "function" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15000) : undefined,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: deviceId, purpose })
    });
    if (!res.ok) throw new Error("devices/challenge: " + res.status);
    const { challenge } = await res.json();
    const input = enrolledKeySha256 === undefined ? { purpose, challenge } : { purpose, challenge, enrolled_key_sha256: enrolledKeySha256 };
    const message = JarvisDeviceProof.buildDeviceProofMessage(input);
    const signature = base64FromBuffer(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(message)));
    return { challenge, signature };
  }

  return Object.freeze({
    loadOrCreate,
    signChallenge,
    publicKeyPem,
    getNotice: () => lastNotice,
    storageKeys: Object.freeze({ legacy: LEGACY_STORAGE_KEY, database: DB_NAME, store: STORE, record: RECORD_ID })
  });
})();

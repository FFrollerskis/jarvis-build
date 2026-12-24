import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEVICE_PROOF_DOMAIN, DEVICE_PROOF_PURPOSES } from "@jarvis/contracts";

/**
 * WP-SECFIX2 (F1-5, punkt L3): STATISK VAKT mot at noen klient i repoet signerer den RÅ challengen. Enhetsbeviset er en signatur over den domeneskilte meldingen (`jarvis.device-proof.v1`, formål, challenge, og for `enroll` nøkkelavtrykket),
 * bygget av DEN ENE delte funksjonen (`buildDeviceProofMessage` i `packages/contracts`). En klient som fortsatt signerer den rå challengen ville bli nektet av serveren (ingen kompatibilitetsflagg, L4), men en ny klient skal ikke
 * kunne snike seg inn med den gamle oppførselen uten at en test feiler her.
 *
 * Tre ting: (1) HVILKE filer i repoet som snakker med `/devices/challenge` er en LUKKET liste (tjeneren, nøkkelskriptet for nettsidene, Swift-klienten og testharnessens enhetshjelper); en ny klient må legges til HER, bevisst. (2) Hver av dem bruker den delte
 * meldingsbyggeren og sender `purpose`. (3) Ingen klientkode signerer en rå challenge. Hver detektor har en POSITIV KONTROLL (syntetisk kode som SKAL felles), så en vakt som ikke lenger ser noe aldri blir stille grønn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SCAN_ROOTS = ["apps", "packages", "modules", "ops", "infra", "scripts", "tools"] as const;
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".html", ".swift", ".sh", ".py", ".kt", ".java"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage", "test", "tests", "__tests__", "fixtures"]);

interface Source { readonly path: string; readonly text: string }

function walk(dir: string, out: string[] = []): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      const ext = entry.name.slice(entry.name.lastIndexOf("."));
      if (EXTENSIONS.has(ext) && !/\.(test|spec)\.[a-z]+$/.test(entry.name)) out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** Kode uten kommentarer: HTML-kommentarer, blokkommentarer og linjekommentarer som starter i kolonne 0 eller etter blank (så `://` i en adresse ikke regnes som kommentar). */
function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

const sources: Source[] = SCAN_ROOTS.flatMap((r) => walk(join(ROOT, r))).map((file) => ({ path: relative(ROOT, file).split(sep).join("/"), text: readFileSync(file, "utf8") }));
const code = (path: string): string => stripComments((sources.find((s) => s.path === path) as Source).text);

/** Kode som kaller `/devices/challenge` (JS/TS/HTML: strengen med skråstrek; Swift: uten ledende skråstrek). `/devices/challenge/verify` (fjernet rute) regnes ikke her. */
const CHALLENGE_ROUTE = /["'`]\/?devices\/challenge["'`]/;
/** Den rå challengen blir til byte som signeres: JS `encode(challenge)`/`Buffer.from(challenge`, Swift `signature(for: Data(challenge...))`, Node `sign(null, Buffer.from(challenge...`. */
function signsRawChallenge(text: string): boolean {
  return /\b(?:encode|from)\(\s*(?:[A-Za-z_$][\w$]*\.)?(?:challenge|nonce)\b/.test(text)
    || /signature\(\s*for:\s*Data\(\s*(?:[A-Za-z_]\w*\.)*(?:challenge|nonce)\b/.test(text)
    || /\bsign\([^;]*\bchallenge\b[^;]*\)/.test(text) && !/buildDeviceProofMessage|signDeviceProof|DeviceProof\.message/.test(text);
}

/**
 * De ENESTE filene (utenom tester) som får kalle `/devices/challenge`: tjeneren selv, det delte nøkkelskriptet for nettsidene, Swift-klienten og testharnessens enhetshjelper (`modules/system`, kun test: den bruker den delte signeringsfunksjonen `signDeviceProof`,
 * og skanningen under (ingen rå signering) gjelder den også).
 */
const ALLOWED_CHALLENGE_CALLERS = [
  "apps/api/src/server.ts",
  "apps/mobile/Sources/JarvisKit/JarvisClient.swift",
  "apps/web/device-key.js",
  "modules/system/src/owner-device.ts"
] as const;

describe("L3: hvilke klienter snakker med /devices/challenge (lukket liste)", () => {
  it("skanningen ser repoet (positiv kontroll: kjente filer finnes i skannet)", () => {
    const paths = new Set(sources.map((s) => s.path));
    for (const known of ["apps/api/src/server.ts", "apps/web/device-key.js", "apps/web/control.html", "apps/mobile/Sources/JarvisKit/JarvisClient.swift", "packages/contracts/src/device-proof-message.js"]) {
      expect(paths.has(known), known).toBe(true);
    }
    expect(sources.length).toBeGreaterThan(300);
  });

  it("kun de fire listede filene kaller /devices/challenge i kode (ingen nettside, skript, CLI eller annen app gjør det selv)", () => {
    const callers = sources.filter((s) => CHALLENGE_ROUTE.test(stripComments(s.text))).map((s) => s.path).sort();
    expect(callers).toEqual([...ALLOWED_CHALLENGE_CALLERS]);
  });

  it("detektoren: en syntetisk nettside eller et skript som kaller ruten felles", () => {
    expect(CHALLENGE_ROUTE.test(stripComments(`<script>fetch("/devices/challenge", { method: "POST" })</script>`))).toBe(true);
    expect(CHALLENGE_ROUTE.test(stripComments(`let r = await post("devices/challenge", body: [:])`))).toBe(true);
    expect(CHALLENGE_ROUTE.test(stripComments(`// fetch("/devices/challenge")\n/* "/devices/challenge" */`))).toBe(false);
  });
});

describe("L3: ingen klient signerer den rå challengen", () => {
  const clientFiles = sources.filter((s) => s.path.startsWith("apps/web/") || s.path.startsWith("apps/mobile/") || ALLOWED_CHALLENGE_CALLERS.includes(s.path as (typeof ALLOWED_CHALLENGE_CALLERS)[number]));

  it("ingen klientfil (nettsidene, nøkkelskriptet, Swift-appene) signerer en rå challenge", () => {
    expect(clientFiles.length).toBeGreaterThanOrEqual(8);
    for (const file of clientFiles) expect(signsRawChallenge(stripComments(file.text)), file.path).toBe(false);
  });

  it("detektoren: den GAMLE klientkoden (nettleser, Swift, Node) felles", () => {
    const oldWeb = `const signature = base64FromBuffer(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, new TextEncoder().encode(challenge)));`;
    const oldSwift = `let signature = try key.signature(for: Data(challenge.challenge.utf8)).base64EncodedString()`;
    const oldNode = `const signature = sign(null, Buffer.from(challenge, "utf8"), privateKey).toString("base64");`;
    for (const sample of [oldWeb, oldSwift, oldNode]) expect(signsRawChallenge(stripComments(sample)), sample).toBe(true);
    // Nye former felles IKKE (de signerer en melding).
    expect(signsRawChallenge(stripComments(`const m = buildDeviceProofMessage({ purpose, challenge }); sign(null, Buffer.from(m), k)`))).toBe(false);
    expect(signsRawChallenge(stripComments(`let message = try DeviceProof.message(purpose: purpose, challenge: c); try key.signature(for: Data(message.utf8))`))).toBe(false);
  });

  it("de fem nettsidene (WP-UI1: også eierflaten) har ingen egen nøkkelkode: ingen WebCrypto-nøkkelkall, ingen localStorage-nøkkel, ingen egen /devices/challenge", () => {
    for (const page of ["index", "dashboard", "control", "voice", "owner"]) {
      const text = stripComments(readFileSync(join(ROOT, "apps", "web", `${page}.html`), "utf8"));
      expect(text, page).not.toMatch(/crypto\.subtle\.(sign|generateKey|importKey|exportKey)/);
      expect(text, page).not.toContain("jarvis.devicekey");
      expect(text, page).not.toMatch(/devices\/challenge/);
    }
  });

  it("hver side som bruker nøkkelen setter inn de delte skriptene ÉN gang, FØR sitt eget skript, og signerer for riktig formål", () => {
    const expected: Record<string, string> = { index: "session", dashboard: "session", control: "session", voice: "voice_session", owner: "session" };
    for (const [page, purpose] of Object.entries(expected)) {
      const html = readFileSync(join(ROOT, "apps", "web", `${page}.html`), "utf8");
      const placeholder = "<!--JARVIS_DEVICE_KEY_SCRIPT-->";
      expect(html.split(placeholder).length - 1, page).toBe(1);
      const firstScript = html.indexOf("<script>");
      expect(html.indexOf(placeholder), page).toBeGreaterThan(-1);
      expect(html.indexOf(placeholder), page).toBeLessThan(firstScript);
      const calls = [...html.matchAll(/JarvisDeviceKey\.signChallenge\(([^)]*)\)/g)].map((m) => m[1]);
      expect(calls, page).toEqual([`privateKey, deviceId, "${purpose}"`]);
      expect(html, page).toContain("JarvisDeviceKey.loadOrCreate()");
    }
  });

  it("skallet (command.html) og ingen annen nettside enn de fem (WP-UI1: også owner.html) bruker nøkkelskriptet eller meldingsbyggeren", () => {
    for (const page of readdirSync(join(ROOT, "apps", "web")).filter((f) => f.endsWith(".html") && !["index.html", "dashboard.html", "control.html", "voice.html", "owner.html"].includes(f))) {
      const html = readFileSync(join(ROOT, "apps", "web", page), "utf8");
      expect(html, page).not.toContain("JARVIS_DEVICE_KEY_SCRIPT");
      expect(stripComments(html), page).not.toMatch(/JarvisDeviceKey|JarvisDeviceProof/);
    }
  });
});

describe("L3: nøkkelskriptet og Swift-klienten bruker den delte meldingen og sender formålet", () => {
  it("nettskriptet: formålet valideres mot den delte listen, sendes i forespørselen, og signaturen er over den bygde meldingen", () => {
    const text = code("apps/web/device-key.js");
    expect(text).toContain("JarvisDeviceProof.isDeviceProofPurpose(purpose)");
    expect(text).toMatch(/body:\s*JSON\.stringify\(\{\s*device_id:\s*deviceId,\s*purpose\s*\}\)/);
    expect(text).toContain("JarvisDeviceProof.buildDeviceProofMessage(input)");
    expect(text).toMatch(/crypto\.subtle\.sign\(\{ name: "Ed25519" \}, privateKey, new TextEncoder\(\)\.encode\(message\)\)/);
    expect([...text.matchAll(/crypto\.subtle\.sign\(/g)]).toHaveLength(2); // selvtesten (tilfeldige byte) og beviset
  });

  it("Swift: domenet og formålene er de samme som kontraktene, formålet sendes, og signaturen er over den bygde meldingen", () => {
    const text = code("apps/mobile/Sources/JarvisKit/JarvisClient.swift");
    expect(text).toContain(`public static let domain = "${DEVICE_PROOF_DOMAIN}"`);
    const cases = [...text.matchAll(/case\s+(\w+)\s*=\s*"([a-z_]+)"/g)].map((m) => m[2]);
    expect(cases).toEqual([...DEVICE_PROOF_PURPOSES]);
    expect(text).toContain(`"purpose": purpose.rawValue`);
    expect(text).toContain("try key.signature(for: Data(message.utf8)).base64EncodedString()");
    expect(text).toContain("let message = try DeviceProof.message(purpose: purpose, challenge: challenge.challenge, enrolledKeyDigest: enrolledKeyDigest)");
    // Linjerekkefølgen i meldingen er den samme som kontraktenes (domene, formål, challenge, eventuelt nøkkelavtrykk), atskilt med ETT linjeskift.
    expect(text).toContain("var lines = [domain, purpose.rawValue, challenge]");
    expect(text).toContain(`lines.joined(separator: "\\n")`);
    // Challenge-/avtrykksreglene er de samme som kontraktenes.
    expect(text).toContain("bytes.count <= 256 && bytes.allSatisfy { $0 >= 0x21 && $0 <= 0x7e }");
    expect(text).toContain("bytes.count == 64 && bytes.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }");
    // Innrullering med en eksisterende enhet er for formålet `enroll`, bundet til den NYE nøkkelens avtrykk; innlogging er `session`.
    expect(text).toContain("signChallenge(key: authorizingKey, deviceId: authorizingDeviceId, purpose: .enroll, enrolledKeyDigest: enrolledKeyDigest)");
    expect(text).toContain("signChallenge(key: key, purpose: .session)");
    // Den døde `proveDevice` (kalte den fjernede /devices/challenge/verify) er borte, og ingen signering skjer uten formål.
    expect(text).not.toContain("proveDevice");
    expect(text).not.toContain("devices/challenge/verify");
    expect([...text.matchAll(/signChallenge\(/g)].length).toBe(3); // definisjon + to kall
  });

  it("Swift: SPKI DER-prefikset for avtrykket er det samme som for PEM-en klienten registrerer", () => {
    const text = code("apps/mobile/Sources/JarvisKit/JarvisClient.swift");
    const prefix = "0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00";
    expect([...text.matchAll(new RegExp(`Data\\(\\[${prefix}\\]\\)`, "g"))].length).toBe(2); // publicKeyPem og DeviceProof.ed25519SpkiPrefix
    expect(text).toContain("der.count == 44, der.prefix(12) == ed25519SpkiPrefix");
  });

  it("testharnessens enhetshjelper (modules/system): formålet sendes i forespørselen, og signaturen er over den bygde meldingen (den delte funksjonen), aldri over den rå challengen", () => {
    const text = code("modules/system/src/owner-device.ts");
    const squash = (value: string | undefined): string => (value ?? "").replace(/\s+/g, " ").trim();
    // det eneste kallet mot /devices/challenge i filen sender enheten og formålet `session` (formålet er påkrevd av serveren)
    expect([...text.matchAll(/post\(\s*"\/devices\/challenge"\s*,\s*\{([^}]*)\}\s*\)/g)].map((m) => squash(m[1]))).toEqual(['device_id: this.deviceId, purpose: "session"']);
    // og beviset er signert over meldingen for samme formål; ingen rå signering (verken `sign(` eller `sign` importert fra node:crypto)
    expect([...text.matchAll(/signDeviceProof\(([^)]*)\)/g)].map((m) => squash(m[1]))).toEqual(['this.key.privateKey, { purpose: "session", challenge }']);
    expect(text).not.toMatch(/\bsign\(/);
    expect(text).not.toMatch(/\bsign\b[^;]*from\s+"node:crypto"/);
  });

  it("testvektorfilen finnes, dekker alle tre formål og nevnes av meldingsbyggeren (Swift-porten låses mot den)", () => {
    const vectors = JSON.parse(readFileSync(join(ROOT, "packages", "contracts", "test", "device-proof-vectors.json"), "utf8")) as { domain: string; valid: Array<{ input: { purpose: string } }>; rejected: unknown[] };
    expect(vectors.domain).toBe(DEVICE_PROOF_DOMAIN);
    expect(new Set(vectors.valid.map((v) => v.input.purpose))).toEqual(new Set(DEVICE_PROOF_PURPOSES));
    expect(vectors.rejected.length).toBeGreaterThanOrEqual(10);
    expect(readFileSync(join(ROOT, "packages", "contracts", "src", "device-proof-message.js"), "utf8")).toContain("device-proof-vectors.json");
    expect(readFileSync(join(ROOT, "apps", "mobile", "Sources", "JarvisKit", "JarvisClient.swift"), "utf8")).toContain("device-proof-vectors.json");
  });
});

describe("L3: tjenersiden verifiserer kun den domeneskilte meldingen", () => {
  it("DeviceService bygger meldingen med den delte funksjonen og verifiserer aldri den rå challengen", () => {
    const text = stripComments(readFileSync(join(ROOT, "modules", "core", "src", "services", "device-service.ts"), "utf8"));
    expect(text).toContain("buildDeviceProofMessage(");
    expect(text).not.toMatch(/\bverify\([^;]*Buffer\.from\(\s*challenge\b/);
    expect(text).not.toMatch(/\bverify\([^;]*\bchallenge\b[^;]*,\s*[a-z]*[Kk]ey/);
  });
});

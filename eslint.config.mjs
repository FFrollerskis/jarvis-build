// Minimal flat config: anbefalte regler for TypeScript, ingen stilregler utover det.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }]
    }
  },
  {
    // WP-SECFIX2: nettleserskript (klassisk skript, ikke modul) som `renderStaticPage()` setter inn i de statiske sidene; de deler globaler med sidens eget skript og med den delte meldingsbyggeren (`JarvisDeviceProof`).
    files: ["apps/web/**/*.js"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "script",
      globals: {
        document: "readonly",
        localStorage: "readonly",
        indexedDB: "readonly",
        crypto: "readonly",
        fetch: "readonly",
        TextEncoder: "readonly",
        btoa: "readonly",
        AbortSignal: "readonly",
        JarvisDeviceProof: "readonly"
      }
    }
  },
  {
    // Ikke-produkt infrastruktur (D-126): ops/-worker og -supervisor er ren
    // Node-ESM (.mjs) som kjøres direkte på hosten, uten TypeScript-byggesteg.
    files: ["ops/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly"
      }
    }
  },
  {
    // SYS1a: preloaden (`modules/system/src/preload/sys-preload.mjs`) er ren Node-ESM som node laster med `--import`
    // i de spawnede test-prosessene (kun testmiljø), uten byggesteg.
    files: ["modules/system/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        Headers: "readonly",
        performance: "readonly",
        Request: "readonly",
        Response: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly"
      }
    }
  }
);

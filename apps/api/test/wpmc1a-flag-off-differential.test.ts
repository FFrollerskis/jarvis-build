import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createApiServer } from "../src/server.ts";
import type { OidcApiDeps } from "../src/oidc-routes.ts";
import { LIMIT_SEQUENCES, PROBES, runProbes, type ProbeRun } from "./support/wpmc1a-flag-off-probes.ts";

/**
 * WP-MC1a: JARVIS_OIDC AV (uten `deps.oidc`) er ATFERDSLIKT main. Sonde-svarene (status, alle ikke-flyktige headere, normalisert kropp) fra denne grenens `createApiServer` uten `deps.oidc` sammenlignes med et OPPTAK av
 * MAINs `apps/api/src/server.ts` (`fixtures/wpmc1a-main-baseline.json`). Opptaket er gjort med de samme sondene (`support/wpmc1a-flag-off-probes.ts`) slik: `git archive <main> apps/api/src apps/api/package.json apps/web` til en mappe
 * utenfor repoet, `apps/api/node_modules` lenket til arbeidstreets, og sondene kjørt mot MAINs `server.ts` med `node --experimental-transform-types` (skriptet leser `createApiServer` fra main-kopien og `runProbes` fra denne
 * grenen). Endres sondelisten, må opptaket gjøres på nytt; testen under feiler da (nøklene må være like).
 * Testen er IKKE vakuøs: samme sonder mot en server MED `deps.oidc` gir andre svar (kontrolltest nederst), så en utilsiktet aktivering ville blitt oppdaget.
 */
const baseline = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/wpmc1a-main-baseline.json", import.meta.url)), "utf8")) as ProbeRun & { recorded_from: string; main_commit: string };

describe("flagg AV: atferdslik main (differensial mot opptak)", () => {
  it("opptaket dekker nøyaktig dagens sondeliste og peker på en main-commit", () => {
    expect(baseline.recorded_from).toBe("origin/main");
    expect(baseline.main_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(baseline.single)).toEqual(PROBES.map((p) => p.name));
    expect(Object.keys(baseline.limits)).toEqual(LIMIT_SEQUENCES.map((s) => s.name));
    for (const sequence of LIMIT_SEQUENCES) expect(baseline.limits[sequence.name]).toHaveLength(sequence.times);
  });

  it("alle OIDC-adresser og nabo-adresser svarer NØYAKTIG som main (404, samme headere og kropp), og de strenge grensene er uendret", async () => {
    const run = await runProbes((deps) => createApiServer(deps as never));
    expect(run.single).toEqual(baseline.single);
    expect(run.limits).toEqual(baseline.limits);
  });

  it("main-opptaket viser det som skal bevares: ingen OIDC-rute, ingen ny streng grense (6 kall = 6 x 404), og en eksisterende streng rute kuttes fortsatt (429)", () => {
    for (const name of ["6 x get /auth/oidc/start", "6 x get /auth/oidc/callback"]) expect((baseline.limits[name] ?? []).map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect((baseline.limits["6 x post /devices/challenge (eksisterende streng rute)"] ?? []).map((r) => r.status)).toEqual([404, 404, 404, 429, 429, 429]);
  });
});

describe("kontrolltest: sondene oppdager en aktivering (testen er ikke vakuøs)", () => {
  const stub: OidcApiDeps = {
    login: {
      start: async () => ({ ok: true as const, authorizationUrl: "https://idp.example.test/authorize?state=s", bindingSecret: "B".repeat(43), ttlSeconds: 300 }),
      complete: async () => ({ ok: false as const, category: "callback_invalid" as const, code: "x" })
    },
    redirectUris: ["http://127.0.0.1:3010/auth/oidc/callback"],
    cookie: { name: "jarvis_oidc_bind", path: "/auth/oidc", secure: false },
    issuer: "https://idp.example.test",
    links: { createLink: async () => ({ ok: false as const, reason: "not_authorized" as const }), revokeLink: async () => ({ ok: false as const, reason: "not_authorized" as const }), listForPerson: async () => ({ ok: false as const, reason: "not_authorized" as const }), auditMalformedRequest: async () => undefined }
  };

  it("med deps.oidc satt avviker minst start, callback, koblingsrute og den strenge grensen fra main-opptaket", async () => {
    const on = await runProbes((deps) => createApiServer(deps as never), { oidc: stub });
    expect(on.single["get /auth/oidc/start"]?.status).toBe(302);
    expect(on.single["get /auth/oidc/callback med code og state"]?.status).toBe(400);
    expect(on.single["post /owner/identity-links med eier-grant"]?.status).not.toBe(404);
    expect(on.limits["6 x get /auth/oidc/start"]?.map((r) => r.status).slice(3)).toEqual([429, 429, 429]);
    expect(on.single).not.toEqual(baseline.single);
    expect(on.limits).not.toEqual(baseline.limits);
    // en rute som IKKE er OIDC er uendret også med flagget på (ingen sidevirkning på naboer)
    expect(on.single["get /ukjent"]).toEqual(baseline.single["get /ukjent"]);
    expect(on.single["post /devices/challenge uten enhetstjeneste"]).toEqual(baseline.single["post /devices/challenge uten enhetstjeneste"]);
    expect(on.limits["6 x post /devices/challenge (eksisterende streng rute)"]).toEqual(baseline.limits["6 x post /devices/challenge (eksisterende streng rute)"]);
  });
});

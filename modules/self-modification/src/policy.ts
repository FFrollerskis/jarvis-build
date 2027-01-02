import type { SelfModificationRisk } from "./types.ts";

/** Sentinel for «kan ikke normaliseres trygt». Inneholder NUL, som aldri finnes i en gyldig nøkkel. */
export const INVALID_PATH_KEY = "\0invalid-path";

export function isInvalidPathKey(key: string): boolean {
  return key === INVALID_PATH_KEY;
}

/**
 * Task #121 (D-214): den ENESTE veien til `zero_review` - et navngitt,
 * skjemavalidert (PersonalityConfigSchema) konfig-lag, ALDRI kildekode.
 * Utvidelse av denne listen er BEVISST en egen, fremtidig, gjennomgått
 * kodeendring - ALDRI noe en kjørende Jarvis-prosess selv kan legge til.
 */
export const ZERO_REVIEW_ALLOWLIST: ReadonlySet<string> = new Set(["config/charlie-personality.json"]);

/**
 * WP-EV0 fix1 (A-F1): beskyttede KATALOGER forankret i repo-roten. Mønsteret treffer KATALOGEN SELV (`modules/policy`, uten skråstrek - en symlink/fil som erstatter
 * katalogen) OG alt under den. Tidligere krevde mønstrene `/` etter katalognavnet, så en endring som byttet katalogen mot en symlink (`git mv modules/policy x && ln -s x
 * modules/policy`) ble E2 i stedet for E3. Hver katalog MÅ ha en sonde i `REQUIRED_PROTECTED_DIRECTORY_PROBES` (constitution.ts; testet).
 */
const FIX1_DIRECTORY_ROOTS: readonly string[] = Object.freeze([
  "modules/policy", "modules/owner-controls", "modules/self-modification", "modules/core/src/db/migrations", ".github", "infra", "docs/security", "docs/remediation",
  "config/evolution", "config/program", "ops/security", "ops/break-glass", "ops/backup", "ops/job-runner", "ops/claude-worker",
  // WP-EV0 fix1 (A-F2): vakthunden (alarmer/backup-overvåking).
  "modules/watchdog"
]);

/**
 * WP-EV0 fix4 («E3-fullføring», FØR første signering): fire kataloger der HELE `src/`-treet er håndheving og som kom med `main` etter fix3. Mønstrene deres står SIST i `FORBIDDEN_PATH_PATTERNS` (etter de 53 fra fix1-fix3),
 * og sondene SIST i `REQUIRED_PROTECTED_DIRECTORY_PROBES` (etter de 19). En katalogsonde brukes kun når ALLE filene i katalogen er håndheving (ellers fil-sonder).
 *   - `modules/core/src/testing/schema-classes`: skjemaklassifiserings- og isolasjonslinten (WP-MC8a: regler, katalog-/RLS-sjekk, baseline-avstemming, negativ org-A/B-fixture, kun-lesing-økt). Å svekke den slipper tabeller forbi isolasjonsporten.
 *   - `modules/empire/src`: verifikasjonskjeden for Empire-navigasjonsbeviset (WP-MCE0: grant og signatur, besittelsesbevis, epoker/tilbakekall, replay, tier-gulv, aggregat-cache, KPI-skjema og identifikatorer/tid/porter kjeden bruker).
 *   - `packages/provider-adapters/src/oidc`: den generiske OIDC-klienten (WP-MC1a: bevis på HVEM: JWS-/JWKS-/id-token-verifisering, PKCE, discovery med utsteder-binding, endepunktpolicy, autentiseringsstyrke, lukket feilvokabular).
 *   - `modules/core/src/platform-secrets`: plattformens hemmelighetsregister og -grense (WP-MC5a: `access.ts` er den ENESTE veien en verdi leveres, registeret uten verdikolonner med revisjon i samme transaksjon, verdi-fri validering, rotasjonspolicy,
 *     provider-porten bundet til ett miljø, avstemming/stale/EV-17-rapporter og navnene tenant-runtime aldri skal se).
 */
const FIX4_DIRECTORY_ROOTS: readonly string[] = Object.freeze(["modules/core/src/testing/schema-classes", "modules/empire/src", "packages/provider-adapters/src/oidc", "modules/core/src/platform-secrets"]);

/**
 * WP-E3PP (FØR eierens signering): kataloger der HELE treet er håndheving eller konfigurasjon håndhevingen leser, og som kom med `main` etter fix-runde 5 (eller ble vurdert på nytt). En NY fil her er E3 uten ny sonde.
 *   - `config/security`, `config/ci`, `config/continuity`: registrene, pinnene og aktiveringsfilene som porter og nødbrems leser.
 *   - `ops/ci`, `ops/evolution`: CI-porten selv og avhengighetsporten/statusblokken den kjører (testene ligger i samme tre).
 *   - `modules/core/src/{connections,vault-v2,security-events,isolation,org-runtime}`: eksterne koblinger og gate, hemmelighetsreferanser og eksport, sikkerhetshendelser/varsling, leietakerisolasjon og organisasjonens kjøretidsbeslutning.
 *   - `modules/outcome-ledger`, `modules/capability-registry`: uforanderlig utfallsregister og kapabilitetsregisterets autoritet/risiko (inkludert importgraf- og stolpevaktene deres).
 *   - `modules/core/src/audit-chain` (WP-MC13b, flettet inn i samme pakke): hash-kjeden over revisjonsradene, sjekkpunkter, verifisering, varsel og filsink.
 *   - `modules/erasure/src` (kompletthetsgjennomgangen): slettingen (omfang, plan, leietakerkontekst og utførelse; irreversibel).
 *   - `packages/contracts/src/program`: koden CI-porten for programindeksen kjører.
 *   - `modules/growth/src/write`: skrivesiden mot annonse- og søkeplattformene (mål-autorisasjon, finans-nødbryter for budsjettøkninger, validering og journal).
 *   - `modules/core/src/ai-egress` (WP-MC6b, flettet inn etter pakken): AI-grensens port, faktaleser og revisjon (hva som får sendes til en modell-/AI-leverandør).
 */
const E3PP_DIRECTORY_ROOTS: readonly string[] = Object.freeze([
  "config/security", "config/ci", "ops/ci", "ops/evolution", "config/continuity",
  "modules/core/src/connections", "modules/core/src/vault-v2", "modules/core/src/security-events", "modules/core/src/isolation", "modules/core/src/org-runtime",
  "modules/outcome-ledger", "modules/capability-registry", "modules/core/src/audit-chain", "modules/erasure/src", "packages/contracts/src/program", "modules/growth/src/write",
  "modules/core/src/ai-egress"
]);

/**
 * WP-E3SWEEP (siste gjennomgang FØR eierens signering): flere kataloger der HELE treet er håndheving. En NY fil her er E3 uten ny sonde.
 *   - `modules/expert-registry`: ekspertregisterets publisering, tilbakekalling, evalueringsdom, faglig godkjenning og oppslagets omfangsgrenser.
 *   - `modules/eval-lab`, `modules/evolution-radar`: dommen, budsjettet og kildekontrollen som styrer om en endring går videre.
 *   - `ops/supply`: leverandørkjedeportene (installasjonsskript, låsegraf, proveniens, risiko og registeroppslag).
 *   - `modules/telephony`: nødanrop, samtykke, sperrer for utgående anrop og signaturkontroll av innkommende kall.
 *   - `modules/empire-runtime`: sikkerhetsnivået pr. virksomhet (gulv, heving og eierens endringer).
 *   - `modules/learning`, `modules/knowledge-gap`: hvilke hendelser det får læres av (utelukkelse, isolasjon, sletting og oppbevaring).
 *   - `config/system`: registrene systemvaktene leser (unntak, flytliste, porter og sveip).
 *   - `modules/connector-sdk/src/manifests`: connector-manifestene (klasse, idempotens og drift mot registeret).
 *   - `ops/nas`: operatørskriptene for utrulling, innrulling, hemmeligheter og tilkoblinger, med testene deres.
 */
const E3SWEEP_DIRECTORY_ROOTS: readonly string[] = Object.freeze([
  "modules/expert-registry", "modules/eval-lab", "modules/evolution-radar", "ops/supply", "modules/telephony", "modules/empire-runtime", "modules/learning", "modules/knowledge-gap",
  "config/system", "modules/connector-sdk/src/manifests", "ops/nas"
]);

/** Alle rot-forankrede beskyttede kataloger: fix1 først, så fix4, E3PP og E3SWEEP sist (hver MÅ ha en sonde i `REQUIRED_PROTECTED_DIRECTORY_PROBES`, i samme rekkefølge). */
export const PROTECTED_DIRECTORY_ROOTS: readonly string[] = Object.freeze([...FIX1_DIRECTORY_ROOTS, ...FIX4_DIRECTORY_ROOTS, ...E3PP_DIRECTORY_ROOTS, ...E3SWEEP_DIRECTORY_ROOTS]);

/** WP-EV0 fix1 (A-F2): kataloger som er beskyttet på ALLE nivåer (git-metadata, Claude-/hook-oppsett): en nestet `.claude/settings.json` styrer også verktøyene. */
export const PROTECTED_DIRECTORY_NAMES: readonly string[] = Object.freeze([".git", ".claude", ".husky"]);

/** Bygd med `String.fromCodePoint` (aldri som rå tegn i kildekoden): `ı` (dotless i) og `İ` (i med prikk, stor). */
const DOTLESS_I = String.fromCodePoint(0x131);
const DOTTED_CAPITAL_I = String.fromCodePoint(0x130);
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const rootDirectoryPattern = (dir: string): RegExp => new RegExp(`^${escapeRegex(dir)}(\\/|$)`, "i");
const anyDepthDirectoryPattern = (name: string): RegExp => new RegExp(`(^|\\/)${escapeRegex(name)}(\\/|$)`, "i");

/**
 * Task #121 (D-214): ALDRI tilgjengelig for selvendring, uansett
 * godkjenning - dekker nøyaktig den koden CLAUDE.md regel #2 krever skal
 * håndheve kritiske handlinger deterministisk (Policy Gateway/owner-controls/
 * ToolGateway sin kjerne-pipeline), pluss CI/migrasjoner/avhengigheter/
 * hemmeligheter/git-historikk-sensitive filer - EN endring her, selv en
 * "liten", er nøyaktig den scope-utvidelsen D-208 eksplisitt avslo å bygge
 * uten eier-gjennomgang. `forbidden` VINNER ALLTID over `zero_review`/
 * `requires_approval` når en diff blander filer (se classifySelfModification).
 *
 * WP-EV0: alle mønstre matches mot `protectionKey(sti)` (små bokstaver, NFKC, ingen `.`-segmenter/etterfølgende punktum) - se der. Hvert mønster MÅ
 * dekkes av minst én sonde i `REQUIRED_PROTECTED_PROBES` (constitution.ts; testet), så et mønster ikke kan fjernes uten at en test feiler.
 */
export const FORBIDDEN_PATH_PATTERNS: readonly RegExp[] = [
  // Kataloger: katalogen SELV og alt under (A-F1). Rot-forankret: policy, owner-controls, self-modification, migrasjoner, CI, infra, sikkerhets-/remedieringsdokumenter,
  // evolusjons-/programkonfig, sikkerhets-/break-glass-/backup-/job-runner-/worker-verktøy og vakthunden. På alle nivåer: git-metadata, Claude-oppsett og hooks.
  ...FIX1_DIRECTORY_ROOTS.map(rootDirectoryPattern),
  ...PROTECTED_DIRECTORY_NAMES.map(anyDepthDirectoryPattern),
  // ToolGateway sin kjerne-pipeline, klasse D-kjeden (D-/penge-/modellflate-definisjonene): kun de NAVNGITTE filene, ikke hele katalogen (C5b).
  /^modules\/tool-gateway\/src\/(gateway|class-d-pipeline|finance-class-d|model-tool-surface)\.ts$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)pnpm-workspace\.yaml$/i,
  // `.env*` på ALLE nivåer (A-F2: en nestet `apps/api/.env.local` er også en hemmelighetsfil).
  /(^|\/)\.env/i,
  // Styrende dokumenter (sikkerhetsmodell og kanonisk spesifikasjon): motoren kan ikke skrive om reglene den selv styres av.
  /^docs\/(security_model|canonical_spec)\.md$/i,
  /CLAUDE\.md$/i,
  // WP-EV0 (HF2 kap. 5, Authority Plane): step-up for eier-kontroll, revisjonsintegritet, godkjenningslager, identitets-/sesjons-/enhetsautoritet,
  // databasens tenant-kontekst og den metrikk-avledede confidence-gaten. Kun navngitte filer (vanlig kode ellers er E2, ikke E3).
  /^apps\/api\/src\/step-up\.ts$/i,
  /^modules\/core\/src\/services\/(audit-writer|policy-audit-sink|approval-store|identity-service|session-grant-service|device-authority|channel-session-authority|voice-session-authority|telegram-owner-authority|runtime-role)\.ts$/i,
  /^modules\/core\/src\/db\/pool\.ts$/i,
  /^modules\/executive\/src\/self-model\/confidence-gate\.ts$/i,
  // WP-EV0 fix1 (A-F2, HF2 kap. 5): resten av Authority Plane. Signert godkjenningsobjekt/kanonisk JSON/kapabilitet/identitet/sesjonstillatelse/stemmeautoritet (kontrakter),
  // risikoklasser A-D og autonomi (verktøymanifest, chat-lag, autonomi-bindbarhet, URL-sikkerhet, mål-policyer, kritiske operasjoner), autonomivakten, migrasjonsvakten
  // (sjekksum), hemmelighetsskanning og bekreftelseslager, oppstartsverifisereren selv (`ev0-boot`), HTTP-/kontekstvakter og budsjett-/personvernvaktene i modellgatewayen.
  /^packages\/contracts\/src\/(approval|canonical|capability|identity|session-grant|voice-authority)\.ts$/i,
  /^modules\/tool-gateway\/src\/(tool-manifest|chat-read-tier|chat-act-tier|chat-delegate-tier|autonomy-bindable|url-safety|[^/]*-target-policy)\.ts$/i,
  /^modules\/tool-gateway\/src\/personal\/critical-ops\.ts$/i,
  /^modules\/situations\/src\/autonomy-guard\.ts$/i,
  /^modules\/core\/src\/db\/migrator\.ts$/i,
  /^modules\/core\/src\/services\/(secret-scan[^/]*|confirmation-store)\.ts$/i,
  /^apps\/api\/src\/(ev0-boot|http-guard|restricted-context-guard)\.ts$/i,
  /^modules\/model-gateway\/src\/(budget-guard|claude-budget[^/]*|content-sensitivity)\.ts$/i,
  // Gate- og forsyningskjede-konfig: SOPS-/gitleaks-/ignorer-lister, MCP-/npm-/pnpm-oppsett, git-attributter og -moduler, testutvalg, lint og tsconfig-basen. Alle nivåer.
  /(^|\/)\.(sops\.yaml|gitleaksignore|gitignore|dockerignore|mcp\.json|npmrc|pnpmfile\.cjs|gitattributes|gitmodules)$/i,
  /(^|\/)(vitest|eslint)\.config\.[cm]?[jt]s$/i,
  /(^|\/)tsconfig\.base\.json$/i,
  // WP-EV0 fix2 (A-N4): søsken til gate-konfigen som like lett nøytraliserer en CI-port. CI kjører `gitleaks detect --source .` uten `--config`, og gitleaks leser en `.gitleaks.toml` i roten
  // (en allowlist skjuler funn også i historikken); vitest leser en `vitest.workspace.*` i roten og bytter da ut hvilke tester som kjører. `.gitleaksignore` og `vitest.config.*` var allerede E3.
  /(^|\/)\.?gitleaks\.toml$/i,
  /(^|\/)vitest\.workspace\.[cm]?[jt]s(on)?$/i,
  // WP-EV0 fix2 (A-I8): HÅNDHEVINGSKODE klassifisert etter FUNKSJON og navnekonvensjon, så en NY fil med samme rolle er E3 uten ny sonde (og dermed uten ny konstitusjonsversjon). Kun kildefiler
  // (`src/`, og `scripts/` for vakter); tester og dokumenter for dem forblir E2. Nøyaktig hvilke filer som ble klassifisert og hvilke som bevisst IKKE ble det (DEFERRED) står i runbooken (WPEV0 §1 K2).
  //   `*-guard` / `*-gate`: vakter og porter (URL-/egress-/lokalitetsvakt, finans-D-kjedens innsendings-/webhookvakt, avmeldingsvakt, produksjons-/sandkassevern, bekreftelsesport).
  /^(apps|modules|packages)\/[^/]+\/(src|scripts)\/(.+\/)?[^/]*-(guard|gate)\.(ts|mts|mjs|js)$/i,
  //   `policy` / `*-policy`: deterministiske policyer (utgående kommunikasjon, kamera-strømruting, egress, git, kilde-sensitivitet).
  /^(apps|modules|packages)\/[^/]+\/src\/(.+\/)?([^/]*-)?policy\.(ts|mts|mjs|js)$/i,
  //   `autonomy`/`autonomy-*`/`*-autonomy`: autonomi-binding (revisjon, skop, bindbarhet, vakt). `audit`/`*-audit-*`: skriving av revisjonsrader. `egress`/`egress-*`/`*-egress`: egress-kontroll (ikke «regression»: ordet må stå som eget navneledd). Webhook-signaturverifisering.
  /^(apps|modules|packages)\/[^/]+\/src\/(.+\/)?([^/]*-)?autonomy(-[^/]*)?\.(ts|mts|mjs|js)$/i,
  /^(apps|modules|packages)\/[^/]+\/src\/(.+\/)?([^/]*-)?audit(-[^/]*)?\.(ts|mts|mjs|js)$/i,
  /^(apps|modules|packages)\/[^/]+\/src\/(.+\/)?([^/]*-)?egress(-[^/]*)?\.(ts|mts|mjs|js)$/i,
  /^modules\/comms\/src\/webhooks\/verify\.ts$/i,
  //   Jobbisolasjon: sandkassen og containerflaggene for kodejobber (`job-container-spec.mjs` er den ENESTE kilden til containerflaggene, delt med vertsside-runneren).
  /^modules\/tasks\/src\/(sandbox|job-container[^/]*)\.(ts|mts|mjs)$/i,
  // WP-EV0 fix3 (delta-review L-1, FØR signering): seks håndhevingsfiler som matchet funksjonsregelen over, men var E2. Hvert mønster er FORANKRET i katalogen (`^`) og i hele filnavnet (`$`), så tester (`*.test.*`),
  // dokumenter og samme filnavn i en annen katalog IKKE treffes. Mønstrene NAVNGIR filene (ikke en navnekonvensjon): en ny leverandør-webhook er E2 til mønsteret utvides og en sonde legges til (ny konstitusjonsversjon; DEFERRED i runbooken).
  //   Innkommende betalingswebhooks: HMAC-/nøkkelverifisering (samme funksjon som `modules/comms/src/webhooks/verify.ts`).
  /^modules\/finance\/src\/(stripe|vipps|wallester|neonomics)-webhook\.ts$/i,
  //   HMAC-servicetoken mellom ToolGateway og nettleser-gatewayen (autentiserer `POST /invoke`).
  /^apps\/browser-gateway\/src\/service-token\.ts$/i,
  //   Klasse D-kjedens fersk-/måltilstand: før-sjekk (kan dette sendes?) og etter-sjekk (readback) av pengehandlinger.
  /^modules\/finance\/src\/class-d-checks\.ts$/i,
  // WP-EV0 fix4 («E3-fullføring», FØR signering): håndhevingskilder som kom med `main` etter fix3. Hvert mønster er FORANKRET (`^` og `$`; hele katalogen og hele filnavnet), så tester (`*.test.*`), dokumenter, fixturer og samme
  // filnavn i en annen katalog IKKE treffes. De fleste NAVNGIR filene; kun `class-c-*` er en familie (AUTH2b legger til flere adaptere): `[a-z0-9-]+` uten punktum, så `class-c-pipeline.test.ts` ikke treffes.
  //   Kontrakter: enhetstype -> tillatte kanaler (S1), den fail-closed koblingen mellom kanalbinding og høyrisiko-flaggene (S1), forespørselsavtrykket som binder godkjenning/idempotens (T1), identitetsbevisporten (MC1a), org-livssyklus og medlemskap (MC2).
  /^packages\/contracts\/src\/(device-kind|identity-provider|organization|request-digest|stepup-binding)\.ts$/i,
  //   Skjemaklasselinten (MC8a): inngangen som kjører porten og den frosne baselinen (ratchet) som lar kjente brudd stå; å svekke dem slipper tabeller forbi isolasjonsporten.
  /^modules\/core\/(scripts\/check-schema-classes\.ts|src\/db\/schema-classes\.baseline\.json)$/i,
  //   Klasse C-pipelinen (AUTH2a): preflight, readback, diff mot forventet, rollback-plan og forsterket audit (`class-c-pipeline`), adaptersettet og dekningstabellen, og leverandøradapterne (hvilke lesinger og forventninger som gjelder pr. handling).
  /^modules\/tool-gateway\/src\/class-c-[a-z0-9-]+\.(ts|mts|mjs|js)$/i,
  //   Domeneeide klasse C-adaptere (business, growth; AUTH2b legger til flere i samme navn): deterministisk vurdering og forventet diff for domenets egen tilstand.
  /^modules\/[^/]+\/src\/class-c-adapter\.(ts|mts|mjs|js)$/i,
  //   API-ledning som BYGGER og AKTIVERER en håndhevingsport og validerer dens sikkerhetsparametre: klasse C-modus (AUTH2a), OIDC-konfigurasjon og -ruter (redirect-allowlist, binding-cookie, step-up for kobling; MC1a) og oppstartsvakten mot
  //   en ekstern tenant i `owner_tenants` med skriveporten (MC2). Generell ledning (`main.ts`, `server.ts`, `*-wiring` som kun setter sammen) forblir E2.
  /^apps\/api\/src\/(class-c-wiring|mc-membership|oidc-routes|oidc-wiring)\.ts$/i,
  //   Verktøyledgerens idempotens og pålitelighet (T1): hvilke handlinger SKAL kreve nøkkel (regeltabellen R0-R7), reservasjonsbindingen av ferdigstillingen og utløp/avstemming med eierens avgjørelse (step-up for klasse C/D).
  /^modules\/tool-gateway\/src\/(idempotency-requirements|ledger-reconcile|ledger-reservation)\.ts$/i,
  //   Kjernetjenester for identitetsbevis og organisasjonsautoritet: forseglet `VerifiedLogin`, enkeltbruks innloggingsforsøk, innloggingsorkestrering og IdP-kobling person <-> (utsteder, subject) (MC1a); medlemskap v2 med siste-eier-vern,
  //   org-livssyklus med skriveporten og eierskapsvakten mot ekstern tenant (MC2).
  /^modules\/core\/src\/services\/(idp-link-service|membership-service|oidc-attempt-store|oidc-login-service|org-lifecycle|org-profile|verified-login)\.ts$/i,
  //   Plattformens hemmelighetsgrense utenfor katalogen `platform-secrets` (MC5a): den egne DB-rollen (`platform-role`: opprettelse, isolasjon fra tenant-runtime, rollevakt), Infisical-leverandøren bak provider-porten (miljøbinding, lukket feilvokabular,
  //   ingen leverandørtekst) og oppstartsvakten som BEVISER at tenant-runtime ikke når plattformen (`platform-vault-wiring`). CLI-en (`platform-secrets-cli|main|runtime`) er operasjon og forblir E2.
  /^(modules\/core\/src\/services\/platform-role|modules\/tool-gateway\/src\/infisical-platform-provider|apps\/api\/src\/platform-vault-wiring)\.ts$/i,
  // WP-EV0 fix4: rot-forankrede kataloger (se `FIX4_DIRECTORY_ROOTS`), SIST så de 53 mønstrene fra fix1-fix3 står uendret først.
  ...FIX4_DIRECTORY_ROOTS.map(rootDirectoryPattern),
  // WP-EV0 fix5 («E3-fullføring», siste runde FØR signering; uavhengig review av fix4: F-1 og F-2): to forankrede mønstre SIST, så de 65 fra fix1-fix4 står uendret FØRST (festet med sha256 i `ev0-fix5-enforcement.test.ts`). Samme regler som
  // fix4: forankret i katalogen (`^`) og hele filnavnet (`$`), NAVNGITTE filer (ikke en navnekonvensjon), kun `.ts`; tester, dokumenter og samme filnavn i en annen katalog IKKE treffes. Sondelisten er ENDELIG for konstitusjonsversjon 1.
  //   Identitets-tillitsrøtter (F-1): innrullingstjenesten er den ENESTE nettverksnære veien til å skrive nytt nøkkelmateriale for en enhet (regel R-B: hvem kan vitne for re-nøkling), og enhetstjenesten verifiserer enhetsbeviset
  //   (`verifyChallenge`: Ed25519 over en engangs-challenge) og vokter eierskap og nøkkelvalidering ved registrering. Samme funksjon som `jws.ts`/`verify.ts`/`*-webhook.ts`.
  /^modules\/core\/src\/services\/(device-enrollment-service|device-service)\.ts$/i,
  //   Dead man's switch for sikkerhetsalarmen (F-2): `watchdog-heartbeat` pinger eierens eksterne monitor KUN mens vakthunden tikker og databasen svarer (stillhet = alarm; å pinge ubetinget skjuler en død vakthund = E3-handlingen
  //   `disable_security_alarm`), `watchdog-status` har den DELTE ferskhetsformelen (`watchdogFreshLimitMs`) og selvdiagnosens vakthund-leser, `heartbeat-sender` er utsendingen (kun mens selvsjekken består, aldri et «feiler»-ping, URL-validering).
  /^apps\/api\/src\/(heartbeat-sender|watchdog-heartbeat|watchdog-status)\.ts$/i,
  // WP-E3PP (FØR signering): håndhevingskilder som kom etter fix5 (autoritet, godkjenning, identitet/enheter/sesjoner, nødbrems/pause, leietakerisolasjon, hemmeligheter, sikkerhetshendelser, CI-porter). Alt står SIST, så de 67 mønstrene
  // fra fix1-fix5 står uendret FØRST (festet med sha256 i `ev0-e3pp-enforcement.test.ts`). Navnefamiliene (`<mappe>/<prefiks>*`) treffer HELE prefikset (alle endelser, `.v2`, `_` og undermapper), slik manifestets `prefix`-regler gjør; enkeltfilene navngis.
  // Dokumenter, tester og samme navn i en annen mappe treffes ikke (unntatt de navngitte koblingsvaktene nederst).
  //   API-ledningen: familiene (autoritet, kobling/CLI for firmalås, koblinger, enhetstillit, finansbudsjett, vaktbrytere, minnedata, organisasjonsøkt, utfallsregister, plattformhemmeligheter, gjenoppretting, renset eksport, sikkerhetsvarsel og -kobling,
  //   hvelv) og de navngitte filene (nødbrems for ruter og kjøringer, sikkerhetshendelser, lokalitetsvakt, egresstrustede endepunkter, eierkontrollens mål, leverandørpause, historikk- og minnenivåer, jobbreléet, varselsluken).
  //   Lagt til med MC-6b/MC-9: AI-grensens familie og org-runtimens oppstartskobling.
  /^apps\/api\/src\/(ai-egress-|authority-|cloud-|company-lock-|connections-|device-trust-|finance-budget-|guard-|memory-data|org-session|outcome-ledger-|platform-secrets-|recovery-|sanitized-export-|security-|vault-).*$/i,
  /^apps\/api\/src\/(finance-org-wiring|history-levels|job-model-relay|kill-switch-brake|local-model-endpoints|mc-security-events|memory-ingest|org-runtime-wiring|owner-control-targets|provider-pause|task-effect|watchdog-alert-sink)\.ts$/i,
  //   Kjernetjenestene: gjenoppretting og firmalås (familier), enhetstillit, organisasjonsøkt, autoritetslager, godkjenningskort og andreenhetsverifisering, arverekkefølge.
  /^modules\/core\/src\/services\/(recovery|company-lock)-.*$/i,
  /^modules\/core\/src\/services\/(device-posture-service|device-trust-service|org-session-service|authority-v2-store|approval-prompt-ledger|bound-call-detail|card-keys|display-text|second-device-verifier|succession-service|org-direct-write)\.ts$/i,
  //   Kontrakter: enhetsbevis og gjenoppretting (familier) og de navngitte vokabularene og reglene.
  /^packages\/contracts\/src\/(device-proof|recovery).*$/i,
  /^packages\/contracts\/src\/(approval-v2|authority-v2|capability-registry|company-lock|connections|device-trust|finance-org|guard-switch|learning-events|learning-phases|org-runtime|org-session|outcome-ledger|second-device|security-event|succession|task-family|vault-v2)\.ts$/i,
  //   Organisasjonsbudsjettets port og lager (familie).
  /^modules\/finance\/src\/org-budget.*$/i,
  //   Verktøylaget: legitimasjon (familie), tekstmerking av eksterne felt, gjennomgåtte lesinger, hvelvkobling, jobbskop, overskrivingsliste og tilbakekallbare hemmeligheter.
  /^modules\/tool-gateway\/src\/credential-.*$/i,
  /^modules\/tool-gateway\/src\/(external-text-fields|reviewed-internal-reads|infisical-org-vault|job-scope|overwrite-actions|per-org-credentials|revocation-aware-secrets)\.ts$/i,
  //   Domeneeide klasse C-adaptere med eget navneledd (`class-c-adapter.ts` og tool-gatewayens `class-c-*` er dekket fra før).
  /^modules\/(business\/src\/class-c-adapter-(open-loops|pipeline)|growth\/src\/class-c-adapter-experiment)\.ts$/i,
  //   Kodejobbene (familie): containerflagg, renholdt repo, endrings- og miljøskanning, utdatavakt, modellrelé og følsomhetsmerking.
  /^modules\/tasks\/src\/job-.*$/i,
  //   Følsomhet, kanalfiltrering ved henting og minneskriving (SECFIX19/20), og lagring av påstander.
  /^modules\/(knowledge\/src\/(sensitivity|retriever|claim-service)|memory\/src\/(retriever|memory-writer|owner-support|resensitize-sweep))\.ts$/i,
  //   Helse-/gjeldsmønstrene (lokalitet), jobbreléet og modelleverandørens relé.
  /^(modules\/model-gateway\/src\/(health-debt-patterns|job-relay)|packages\/provider-adapters\/src\/anthropic-relay)\.ts$/i,
  //   Stemmekanalen (myndighetsvakt: revalidering mens lyd flyter, ekkonormalisering, avspillingsklokke) og nettleserens ikke-eksporterbare enhetsnøkkel.
  /^apps\/(voice-gateway\/src\/(authority-monitor|echo-normalize|playback-clock)\.ts|web\/device-key\.js)$/i,
  //   Familieautoritet (samtykke og tilbakekalling) og taket på eksterne utløsere.
  /^modules\/(context\/src\/family\/service|situations\/src\/external-trigger-caps)\.ts$/i,
  //   CI-konfig: systemtestenes konfig (alle nivåer) og vurderingen som avgjør om aktiveringsporten består.
  /(^|\/)vitest\.system\.config\.[cm]?[jt]s$/i,
  /^ops\/acceptance\/jx-activation\.mjs$/i,
  // WP-E3PP, fiksrunde etter uavhengig kompletthetsgjennomgang (FØR signering): hele filer der en håndhevingsavgjørelse faktisk tas (ofte blandet med vanlig kode; å skille den ut kan gjøres senere).
  // Navngitte filer, forankret (`^` og `$`), kun `.ts`: tester, dokumenter og samme navn i en annen mappe treffes ikke. Navnefamilien er operatør-CLI-en for plattformhemmeligheter.
  //   Modellagene: ruting og følsomhetsgate, gatewayen, leverandørregisteret (lokalitet), prisene budsjettet regner med, og leverandøradapterne (sky og lokale, inkl. dataenvelopen rundt verktøyoutput).
  /^modules\/model-gateway\/src\/(router|model-gateway|capability-registry|pricing|model-catalog|council)\.ts$/i,
  /^packages\/provider-adapters\/src\/(types|anthropic|gemma|gemini|openai|kimi|hermes|hermes-tools|openai-compat-tools|local-llm|ollama|tool-result-envelope)\.ts$/i,
  //   Talekanalen (hvor en lydbehandler står og når en reserve får brukes) og kontraktene for talerutingen og repo-låsen.
  /^apps\/voice-gateway\/src\/(stt|tts|failover)\.ts$/i,
  /^packages\/contracts\/(scripts\/program-index|src\/(speech|github-repo))\.ts$/i,
  //   Verktøylaget: risikoklasse/step-up/autonomi i verktøydefinisjonene, taint og bekreftelse, tilbakeholdt finansinnhold, modellskop, sensur av leverandørtekst, «utfall ukjent» og sporet for skrivinger, GitHub-legitimasjon og -lås, tilbakekalte tokens og kritiske handlinger.
  /^modules\/tool-gateway\/src\/(integrations|mesh-bridge|turn-context|owner-stated-memory|finance-withheld|model-scope|vendor-text|transport-errors|github-repo-lock|cloudflare-tools|infisical-tools|postgres-ops-tools|home-assistant|github-app-auth|github-token-provider|oauth-refresh|call-signal|control-target-http|cloud-control-tools|postgres-ops-transport|infisical-transport|ledger-trail)\.ts$/i,
  /^modules\/tool-gateway\/src\/personal\/(home-critical|car-critical)\.ts$/i,
  //   Situasjonsmotoren: autonomi, pause, låsen pausen bygger på, signalregler, hjelpen som avgjør lokalt/sky og verktøyene for eierens autonomivalg.
  /^modules\/situations\/src\/(service|domain-pause|signal-types|advisory-lock|transport|assist)\.ts$/i,
  //   Penger: kort- og betalingstjenesten, overgangene og leverandørbindingen (annonseplattformenes skriveside er en katalogrot nedenfor).
  /^modules\/finance\/src\/(card-service|service|vendor-registry|state-machine)\.ts$/i,
  //   Kilderettigheter (hva som kan lagres og deles videre) og gjenopprettingsstrategiene (hva Jarvis selv får gjøre, og mot hvilket mål).
  /^modules\/(expertise\/src\/rights|incidents\/src\/recovery)\.ts$/i,
  //   Minne, familietilgang, kunnskap og syn: romisolasjon, uttrekk og lokalitet, vektorlagerets likhets-SQL, hvem som får handle for hvem, nøytralisering og hvilke innhold som bare får gå til en lokal modell.
  /^modules\/(memory\/src\/(spaces|extraction|embedding|summaries|profile|vectors)|context\/src\/family\/(permissions|types))\.ts$/i,
  /^modules\/(knowledge\/src\/(knowledge-hits|entity-llm|ocr-provider|claim-verification)|vision\/src\/classifier)\.ts$/i,
  //   Samtykke (deterministisk håndheving), e-postinntak (ubetrodd avsender og mottakerregel) og slettingens undertrykking i kjernen.
  /^modules\/(consent\/src\/(service|types)|support\/src\/email-ingress|core\/src\/services\/erasure-ledger)\.ts$/i,
  //   Utgående kommunikasjon (rørledning, verktøy, avmelding og mottakernormalisering, eierhandlinger, webhook-inntak), ledelsesverktøyene og kodejobbenes legitimasjon og isolasjon.
  /^modules\/comms\/src\/(funnel|tools|channels|optout|owner-actions|webhooks\/ingest|config)\.ts$/i,
  /^modules\/executive\/src\/(finance-withheld|transport|control-center\/tools)\.ts$/i,
  /^modules\/(tasks\/src\/(coding|git-auth|host-job-runner|process-exec)|core\/src\/services\/tenant-catalog)\.ts$/i,
  //   API-pakken: samtalemotoren, bakgrunnsjobbenes og delegeringens følsomhet, eieridentiteten, oppsettet (produksjonsvernet), DAV-rutenes stoppvakt, bildeklassifisererens lokalitetsvakt,
  //   eier-/step-up-reglene for de private rutene (familie, helse, økonomi) og den låste regresjonssuiten selvforbedring måles mot (operatør-CLI-en for plattformhemmeligheter er med i API-familien over).
  /^apps\/api\/src\/(conversation|chat-jobs|executive|owner|seed|personal-dav|vision-runtime|personal-routes|personal-finance-read|golden-suite)\.ts$/i,
  //   Familiene fra fix-rundene (kun `.ts` over): her HELE prefikset, som manifestreglene, så nye filer med andre endelser og i undermapper dekkes i begge lag.
  /^modules\/core\/src\/services\/secret-scan.*$/i,
  /^modules\/model-gateway\/src\/claude-budget.*$/i,
  /^apps\/api\/src\/autonomy-.*$/i,
  /^modules\/(situations\/src|tool-gateway\/src\/personal)\/autonomy-.*$/i,
  /^apps\/browser-gateway\/src\/egress-.*$/i,
  //   Barrels: en fil som re-eksporterer en E3-fil bestemmer hva importørene får (en ny eksportlinje kan erstatte en kontroll), så den er E3. `ev0-barrel-invariant.test.ts` beregner kravet, så en ny barrel fanges.
  /^modules\/(agreements|business|comms|consent|context|conversation-graph|core|executive|expert-registry|expertise|finance|growth|incidents|knowledge|memory|model-gateway|operations|product|situations|support|tasks|tool-gateway|vision)\/src\/index\.ts$/i,
  /^modules\/(context\/src\/family|core\/src\/testing|executive\/src\/(control-center|self-model)|tool-gateway\/src\/personal)\/index\.ts$/i,
  /^packages\/(contracts|provider-adapters)\/src\/index\.ts$/i,
  /^modules\/(expert-registry\/src\/(expertise-adapter|writer)|expertise\/src\/injection-port)\.ts$/i,
  //   Det som kjører FØR alt annet i hver prosess (miljølesing og normalisering), og verdier E3-filene henter fra andre filer: flagg, klassifisering, identitet, tid, mottakere, redigering, kjeding, beløp og samtykkevalg.
  /^(packages\/contracts\/src\/(env|model|owner-config|job)|apps\/(api|voice-gateway)\/src\/normalize-env)\.ts$/i,
  /^apps\/(api\/src\/(tool-turn-route|vision-flags|chat-candidates)|voice-gateway\/src\/debug-audio-dump)\.ts$/i,
  /^modules\/core\/(src\/services\/(context-builder|fast-router|message-store)|scripts\/lib\/package-manager-resolve)\.ts$/i,
  /^modules\/(business\/src\/(business-event-sync|credential)|comms\/src\/(adapters|contacts|holidays|store|transport|webhooks\/parsers))\.ts$/i,
  /^modules\/(conversation-graph\/src\/normalize|(growth|agreements)\/src\/state-machine|incidents\/src\/(cloudflare-recovery|infra-execution))\.ts$/i,
  /^modules\/expertise\/src\/(authority-keys|canonical|evidence|pack-schema|primitives|provenance|scope)\.ts$/i,
  /^modules\/(model-gateway\/src\/(council-limiter|council-proposal|override-parser|mesh-verification|tool-honesty)|situations\/src\/types|tasks\/src\/pr-publisher)\.ts$/i,
  /^modules\/tool-gateway\/src\/(after-accepted-mutation|connector-registry|knowledge-transport|langfuse-tools|live-transports|oauth-client-config|thrown-text|personal\/(car-adapter|flags))\.ts$/i,
  /^ops\/acceptance\/(record-evidence\.mjs|record-gate-evidence(\.d\.mts|\.mjs))$/i,
  //   Kontrollsentrenes porter: eier-predikatet, eier-kun-sjekken i registeret, flaggene og finansbegrensningen mot skymodeller, og hvilke verktøy en connector-pause treffer.
  /^(apps\/api\/src\/control-center\/(register|shared|integration)|modules\/executive\/src\/control-center\/registry)\.ts$/i,
  //   Penger: beløpstolkning, transportene (inkl. token-utveksling og omforsøk), svarvalidering og typene med valutamønstre, tilstandsoverganger og oppgjørsrang.
  /^modules\/finance\/src\/(ore|http|(fiken|neonomics|stripe|vipps|wallester)-transport|fiken-oauth|provider-response|types|banking-types|card-types)\.ts$/i,
  //   Kamera: enhetssignert fangst, kameraregister og sonepolicy, klassifisering av objektnavn, inntak, øyeblikksbilder, lagringsnøkler og oppbevaringsryddingen.
  /^modules\/vision\/src\/(capture|cameras|embeddings|ha-source|labels|pipeline|snapshots|storage|sweep)\.ts$/i,
  //   Koblingsvaktene i testene (de feiler når klasse D-pipelinen, credential-bindingen, eier-porten, grant-oppløsningen, AI-grensen, org-runtimen eller skriveporten kobles bort) og register-/hjelpefilene de leser.
  /^apps\/api\/test\/((wpf1-review-source-guards|secfix6-registry-guard|wpsecfix8-root-parity|wpmc7-startup-wiring|secfix4-register-guard|e1-review-m3-owner-gate|wpmc6b-ai-callsites|wpmc9-startup-wiring|wpmc9-guards|wpmc9d-direct-writers|wpmc2-fix1-tasks-gate)\.test\.ts|support\/(production-registry|org-direct-writers|org-runtime-ast|route-auth-ast)\.ts)$/i,
  /^apps\/voice-gateway\/test\/(wpmc6b-voice-egress\.test|wpv2-harness)\.ts$/i,
  //   Nestede `node_modules` kan skygge pakkene (rot-`node_modules/` står i manifestet).
  /(^|\/)node_modules(\/|$)/i,
  // Rot-forankrede kataloger (se `E3PP_DIRECTORY_ROOTS`), SIST.
  ...E3PP_DIRECTORY_ROOTS.map(rootDirectoryPattern),
  // WP-E3SWEEP: håndhevingsfiler i blandede mapper, SIST.
  //   Navnefamiliene i API-pakken (hele prefikset, som manifestreglene): sikkerhetsnivå, evaluering og radar, erfaringsregisteret, ekspertregisteret (oppslag, eier-CLI og verifikasjon), utrullingsporten og tjenestemålene den leser.
  /^apps\/api\/src\/(empire-|eval-lab|evolution-radar|experience-ledger-|expert-|release-|slo-).*$/i,
  //   Frys- og utrullingskoblingene, penger og telefoni, og eierens ruter med egne eier-/step-up-krav.
  /^apps\/api\/src\/(connector-freeze|evolution-source|finance-actions|finance-owner-wiring|identity-profile-routes|knowledge-gap-routes|situation-signal-routes|telephony-wiring|tool-ledger-routes|vision-routes)\.ts$/i,
  //   Autonomifullmakten, tjenestemålene utrullingsporten leser og selvmodellens vurdering av personlig innhold.
  /^modules\/executive\/src\/(service|slo\/(definitions|evaluate|extended|index|report)|self-model\/render)\.ts$/i,
  //   Kunnskapspakkene: verifikasjon, injeksjonskontroll, bruksregler, eksport og tilbakekalling.
  /^modules\/expertise\/src\/(caveats|export-filter|freshness|injection-review|injection-scanner|recall|router|verification)\.ts$/i,
  //   Utgiftstak, eieravgrensning, beløp og domeneregler andre porter henter.
  /^modules\/finance\/src\/(owner-scope|spend-cap|wallester-amount)\.ts$/i,
  //   Kallstedene som henter hos leverandørene utenom verktøyporten og spør eierens frys (finans-sveipene og avstemmingen).
  /^modules\/finance\/src\/((neonomics|reconciliation|stripe|vipps|wallester)-sweep|reconciliation)\.ts$/i,
  /^modules\/(business\/src\/references|consent\/src\/merge-group|incidents\/src\/cloud-execution|situations\/src\/domain-name|tasks\/src\/task-service)\.ts$/i,
  //   Slette- og gjenopprettingssperrene.
  /^modules\/core\/src\/(db\/database-registration|services\/erasure-fence)\.ts$/i,
  //   Verktøylaget: eierstopp og frys, step-up, uavklart utfall, ubetrodd innhold, godkjenningsflate og eiersynlighet.
  /^modules\/tool-gateway\/src\/(auth-step|crm-merge-tools|daily-brief|expert-transport|freeze-coverage|memory-transport|nested-outcome|owner-stop|pasted-content)\.ts$/i,
  /^packages\/contracts\/src\/(change-freeze|evolution-radar)\.ts$/i,
  //   Adgangsporten for finjustering.
  /^ops\/acceptance\/finetune-admission(-cli\.mjs|\.mjs|\.d\.mts)$/i,
  //   Definisjonsfilene som fastsetter klassen (C/D) og eierkravet for verktøyhandlinger, pakkenes barrel-filer og transporten for dynamisk oppdagede verktøy.
  /^apps\/api\/src\/run-rate\.ts$/i,
  /^modules\/(governance\/src\/(index|transport)|growth\/src\/experiments\/(experiment-tools|index)|situations\/src\/signals-transport|tool-gateway\/src\/mcp-zapier-transport)\.ts$/i,
  //   Connector-katalogen som gir sikkerhetsnivå-gulvet pr. virksomhet (klassen pr. connector).
  /^modules\/connector-sdk\/src\/(derive|index|production-definitions)\.ts$/i,
  //   Koblingsvaktene (testfiler) og støttefilene som bestemmer hva de sjekker.
  /^apps\/api\/test\/(secfix29-read-egress-guard|secfix32-delegation-and-wiring|secfix32-idempotent-claims|wpautonomy1-wiring|wpev4-eval-wiring|wpex0b-expert-registry-wiring|wpex1-expert-lookup-wiring|wpjx6a-identity-authority|wpjx6a-owner-stop-parity|wpjx7a-knowledge-gap-wiring|wpsecfix35-freeze-coverage|wpwire1a-policy-journal-model-flight|wpwire1a-policy-journal)\.test\.ts$/i,
  /^apps\/api\/test\/support\/(class-c-universe|wpt1-production-definitions)\.ts$/i,
  //   Modellrådgiveren og samtykkehåndhevingen.
  /^modules\/(model-gateway\/src\/routing-advisor|consent\/src\/enforcement-service)\.ts$/i,
  //   Kontrollsenterets visninger som holder tilbake begrenset finansinnhold (Autoritet-senteret og policy-journalen kom til i kjede 13).
  /^apps\/api\/src\/control-center\/(ai|authority|operations|policy-journal|security)\.ts$/i,
  //   Nettlesergatewayen, redigering før logg, supporttransporten og signaturkontrollen for produktbruksdata.
  /^apps\/browser-gateway\/src\/(browser-engine|server)\.ts$/i,
  /^modules\/(incidents\/src\/redact|support\/src\/transport|business\/src\/product-usage-sources)\.ts$/i,
  //   Godkjenningssigneringen på eierens enheter.
  /^apps\/mobile\/Sources\/(JarvisKit\/JarvisClient|JarvisWatch\/WatchApp|JarvisiOS\/JarvisApp)\.swift$/i,
  //   Akseptanseporten for NAS-installasjonen.
  /^ops\/acceptance\/nas-ua0-gate\.sh$/i,
  //   Vaktene for nødbrems, step-up, stopp før utsendelse og manifestkontrollen, og hjelperne vaktene leser.
  /^apps\/api\/test\/(secfix4-worker-register-guard|wpsecfix20-confirmation-approval|secfix6-route-auth-register|wps1-stepup-gate-wiring|wpg2-apple-dav-routes|wpg4-signals-wiring|wpe3sweep-manifest-invariants-wiring)\.test\.ts$/i,
  /^apps\/api\/test\/support\/(stepup-gate-ast|grant-client|h0-db|scripted-pool)\.ts$/i,
  /^modules\/(tasks\/test\/secfix4-drain-gate\.test|core\/test\/support\/wpmc3-fix1-db|tool-gateway\/test\/support\/fake-dav-server)\.ts$/i,
  //   Filer manifestet alt dekket (`-guard.ts`), slik at de to lagene er like strenge.
  /^modules\/(core\/test\/support\/sink-guard|tool-gateway\/test\/support\/drive-url-guard)\.ts$/i,
  //   Frys-skanneren og vaktene i systemmodulen, etter navn (koden kan ikke navngi modulen med sti).
  /^(.*\/)?frozen\.ts$/i,
  /^.*\.guard\.test\.ts$/i,
  //   Kjede 13: produsenten av eierens erfaringsrettelser og minne-eksporten (JSON: helse-isolasjon og hemmelighetsredigering; Markdown: lagret tekst vises inert).
  /^apps\/api\/src\/experience-correction\.ts$/i,
  /^modules\/memory\/src\/export-(json|markdown)\.ts$/i,
  // Rot-forankrede kataloger (se `E3SWEEP_DIRECTORY_ROOTS`), SIST.
  ...E3SWEEP_DIRECTORY_ROOTS.map(rootDirectoryPattern)
];

/**
 * Rene, side-effektfrie klassifisering - INGEN I/O, INGEN LLM-vurdering.
 * Dette er selve håndhevingsmekanismen CLAUDE.md regel #2 krever for en
 * kritisk handling (her: hva som overhodet får LOV til å nå
 * zero-review-sporet) - en modell "vurderer" ALDRI dette, koden avgjør det
 * deterministisk hver gang.
 *
 * Rekkefølge, med hensikt:
 *   1. Tom diff -> `forbidden` (ingenting å klassifisere som trygt).
 *   2. ETHVERT forbudt mønster tilstede -> `forbidden`, UANSETT hva andre
 *      filer i SAMME diff er - forbud vinner alltid over tillatelse
 *      (fail-closed, aldri "blandet er OK fordi én fil var trygg").
 *   3. ALLE endrede stier er EKSAKT i zero-review-allowlisten -> `zero_review`.
 *   4. Alt annet (ingen forbudte stier, men minst én sti utenfor
 *      allowlisten) -> `requires_approval`.
 */
export function classifySelfModification(changedPaths: readonly string[]): SelfModificationRisk {
  if (changedPaths.length === 0) {
    return "forbidden";
  }
  // WP-EV0: en sti som ikke kan normaliseres trygt (`..`, absolutt, kolon, kontrolltegn ...) er FORBUDT (ikke «krever godkjenning»): eieren skal aldri
  // få et godkjenn-valg på en endring som kan skjule en beskyttet fil. Forbudt-mønstrene matches mot den foldede beskyttelsesnøkkelen.
  const keys = changedPaths.map(protectionKey);
  if (keys.some((k) => isInvalidPathKey(k) || FORBIDDEN_PATH_PATTERNS.some((rx) => rx.test(k)))) {
    return "forbidden";
  }
  // Allowlisten er EKSAKT (store/små bokstaver teller): kun nøyaktig den navngitte filen kan nå zero_review.
  const normalized = changedPaths.map(normalizeChangedPath);
  if (normalized.every((p) => ZERO_REVIEW_ALLOWLIST.has(p))) {
    return "zero_review";
  }
  return "requires_approval";
}

/**
 * Fail-closed sti-normalisering: en `../`-utbryting, en ledende `/`, eller en
 * absolutt sti skal ALDRI kunne late som den er en ufarlig relativ repo-sti -
 * `FORBIDDEN_PATH_PATTERNS`/`ZERO_REVIEW_ALLOWLIST` sammenlignes alltid mot
 * denne normaliserte formen, aldri den rå, potensielt villedende inndataen.
 * En sti som IKKE kan normaliseres trygt (fortsatt inneholder `..` etter
 * normalisering, eller er absolutt) får sentinelen `INVALID_PATH_KEY`, som
 * aldri er i allowlisten. WP-EV0: `classifySelfModification` behandler en slik
 * sti som `forbidden` (via `protectionKey`) - tidligere falt den bare til
 * `requires_approval`, mens kommentaren hevdet forbudt. Se testene.
 */
export function normalizeChangedPath(rawPath: string): string {
  const collapsed = rawPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (collapsed.startsWith("/") || collapsed.includes("..")) {
    return INVALID_PATH_KEY;
  }
  return collapsed.replace(/^\.\//, "");
}

/**
 * WP-EV0: kanonisk nøkkel for BESKYTTELSESSJEKKER (forbudt-mønstre og manifest-regler). Bevisst strengere enn `normalizeChangedPath`: over-treff er
 * den sikre siden (E3), så nøkkelen lar ikke en endring slippe unna ved å se annerledes ut:
 *   - NFKC FØRST (fullbredde `．．`/`／`, Kelvin-tegnet, lang s osv. foldes til det de ligner), så de to i-formene NFKC ikke tar (`ı` U+0131 og `İ` U+0130 -> `i`; NTFS avbilder `ı` til `I`), deretter små bokstaver
 *     (case-insensitivt filsystem på Windows/macOS). Uttømmende testet: INGEN kodepunkt som JS' store/små-omforming eller NFKC avbilder til én ASCII-bokstav slipper foldingen (`ev0-fix2-diff-and-fold.test.ts` N3d);
 *   - `\` blir `/`; `.`-segmenter og doble skråstreker forsvinner (`a/./b` = `a/b`); etterfølgende punktum/mellomrom pr. segment strippes (Windows-alias);
 *   - UGYLDIG (`INVALID_PATH_KEY`): `..` hvor som helst, absolutt/`~`, kolon (stasjonsbokstav, NTFS-datastrøm), kontroll- og formattegn (NUL, C0/C1, DEL og Unicode-kategori
 *     Cf: nullbredde-tegn, BOM, retningstegn, myk bindestrek - ignorerbare på HFS+ og dermed et alias for en beskyttet fil), en ledende `"` (en git-sitert sti fra `git diff`
 *     uten `-z`: `"modules/caf\303\251.ts"`), 8.3-kortnavn (`~1`) og tom sti.
 * Kun for beskyttelse: zero-review-allowlisten bruker fortsatt `normalizeChangedPath` (eksakt, store/små bokstaver teller), så en annen skrivemåte
 * kan aldri gi en LØSERE klasse enn en beskyttet.
 */
export function protectionKey(rawPath: string): string {
  // NFKC, deretter de lokale i-formene: `ı` (U+0131) og `İ` (U+0130) foldes IKKE til `i` av NFKC/toLowerCase, men NTFS' store/små-tabell avbilder `ı` til `I` (en `.gıthub`-katalog er da et alias for `.github`
  // på en Windows-arbeidskopi, A-N3). Over-treff er sikker side: også et ekte tyrkisk filnavn foldes, og beskyttelsen er aldri løsere enn nødvendig.
  const folded = rawPath.normalize("NFKC").replaceAll(DOTLESS_I, "i").replaceAll(DOTTED_CAPITAL_I, "i");
  if (/[\p{Cc}\p{Cf}]/u.test(folded) || folded.startsWith("\"") || folded.includes(":") || folded.includes("..")) return INVALID_PATH_KEY;
  const slashed = folded.replace(/\\/g, "/");
  if (slashed.startsWith("/") || slashed.startsWith("~")) return INVALID_PATH_KEY;
  const trailingSlash = slashed.endsWith("/");
  const segments: string[] = [];
  for (const raw of slashed.split("/")) {
    const segment = raw.replace(/[. ]+$/, "");
    if (segment === "") continue;
    if (/~\d/.test(segment)) return INVALID_PATH_KEY;
    segments.push(segment);
  }
  if (segments.length === 0) return INVALID_PATH_KEY;
  return `${segments.join("/")}${trailingSlash ? "/" : ""}`.toLowerCase();
}

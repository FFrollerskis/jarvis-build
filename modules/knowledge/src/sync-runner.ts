import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { withMemoryTransaction, type EmbeddingProvider } from "@jarvis/memory";
import type { LlmPassReport } from "./entity-llm.ts";
import { KnowledgeRetentionService } from "./retention.ts";
import type { ConfiguredKnowledgeSource } from "./source-config.ts";
import type { KnowledgeSource } from "./source.ts";
import { KnowledgeSyncService, type KnowledgeEntityIndexPort, type SyncReport } from "./sync.ts";
import type { KnowledgeSyncStateOptions } from "./sync-state.ts";

/**
 * WP-D1 (UA-2, JARVIS-032): kjører de konfigurerte kunnskapskildene (`JARVIS_KNOWLEDGE_SOURCES`) periodisk i worker-prosessen. DVALE som standard: uten kilder gjør `start()` ingenting (ingen timer, ingen
 * database- eller nettverkstilgang). Hver kilde synkes via den ordinære `KnowledgeSyncService` (kilden lister, tjenesten eier identitet/dedupe/tombstone - en feilet listing tombstoner aldri noe), med
 * kildens egen sensitivitetspolicy og oppbevaringsfrist, deterministisk entitetsindeksering og (valgfritt, AV som standard) det modellassisterte entitetspasset.
 *
 * SIKKERHET OG DRIFT:
 *  - Tenant og rom kommer fra den konfigurerte kilden (som igjen er bundet til eierens tenant), aldri fra innholdet kilden leverer.
 *  - `preflight` (f.eks. «ligger den sanne roten fortsatt innenfor allowlisten», «finnes Drive-credentialen») avgjør FØR hver synk om kilden kan kjøres nå. En kilde som ikke kan det hoppes over (loggført,
 *    prøves igjen neste runde) - aldri en synk som kan se ut som «alt er slettet».
 *  - Ingen overlapp: en kilde som fortsatt synkes startes ikke på nytt, og høyst `maxConcurrent` kilder går samtidig (Drive er tregt av hensyn til API-begrenseren og skal ikke blokkere lokale kilder).
 *    En kilde hvis utløpte innhold slettes (se under) synkes heller ikke samtidig.
 *  - Omstart: tidsplanen holdes kun i minnet, men den PLANLAGTE første synken etter en omstart hoppes over når kilden ble synket innenfor intervallet (siste `last_synced_at` i databasen) - en worker som
 *    oppdateres/starter flere ganger skal ikke skanne hele Drive på nytt hver gang (API-kvoten). `runNow` kjører alltid.
 *  - En feil i én kilde (eller i oppbevarings-/modellpasset) stopper aldri de andre eller løkka; ved feil prøves kilden igjen etter høyst 30 minutter.
 *  - Loggene bærer kun kilde-id, kildetype, rom, tall og en kort (avkortet) feilmelding fra koden/databasen - aldri filnavn, tittel eller innhold fra dokumentene.
 *  - WP-SECFIX4b: `shouldRun` er en valgfri port (utelatt = alltid) som worker-main kobler til nødbremsen: stengt port = ingen kilde starter i den runden, og kildene tas igjen på første tikk etter at porten åpner. En synk som allerede kjører stoppes ikke.
 *    Oppbevaringsslettingen (`retention_days`) kjører LIKEVEL med stengt port: sletting av utløpt innhold reduserer risiko og berører ingen tredjepart. Den bruker kun databasen (ingen kildebygging, `preflight`, synk, embeddinger eller modellpass),
 *    og kjører straks ved første stengte runde, deretter høyst hvert `HELD_PURGE_EVERY_MS` (30 min) så lenge porten er stengt.
 *    Hver kildes sletting går for seg, men høyst `HELD_PURGE_MAX_CONCURRENT` (2) går samtidig på tvers av kildene (hver holder en tilkobling); resten står i kø i samme runde og starter når en plass blir ledig. `tick()` og `runNow` venter aldri på køen.
 *    Køen fullføres også etter at porten har åpnet (da slettes en køet kilde selv om siste synk mislyktes); `stop()` forkaster den.
 *    Løkka og `runNow` (`purge_in_progress`) hopper over KUN en kilde hvis sletting faktisk går: en kilde i kø synkes som vanlig (har den en synk i gang når turen kommer, hoppes slettingen over).
 *    Slettingen venter høyst `HELD_PURGE_LOCK_TIMEOUT_MS` (10 s) på hver databaselås (`lock_timeout`, kun i slettingens egne transaksjoner; synkens sletting er uendret). Utløper den, rulles batchen tilbake, `knowledge_source_purge_failed`
 *    logges og kilden tas neste runde. Entitetsrader deles mellom kilder: uten grensen ville en blokkert sletting også stanset andre kilders synk. Med den venter de på en varig lås høyst omtrent grensen per forsøk (den gjelder hver enkelt lås),
 *    men en annen kildes sletting kan selv nå grensen og bli utsatt til neste runde. Slettingen etter en synk har ingen grense og kan holde de samme radene mens den venter (eldre atferd).
 *    En sletting kan likevel henge uten å vente på en lås (død tilkobling). Varer den lenger enn `sourceTimeoutMs`, logges `knowledge_source_purge_overdue` og `idle()` venter ikke lenger på den. Rest: den kan ikke avbrytes og beholder plassen
 *    sin til den er ferdig (to slike utsetter de andres sletting så lenge de henger, uten egen logg for dem i kø), og kilden synkes ikke før den er ferdig. Grensen gjelder ikke synken: en kildes egen synk kan fortsatt hope seg opp mot en
 *    varig lås på dens egne dokumenter og da også holde entitetsrader andre kilder deler (eldre atferd), og en synk vakthunden har gitt opp regnes ikke som pågående, så den kan i teorien overlappe en senere sletting eller synk av samme kilde.
 */
export type SyncRunOutcome =
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string }
  | { status: "synced"; report: SyncReport; purged: number; llm?: LlmPassReport };

export interface KnowledgeSyncRunnerDeps {
  pool: pg.Pool;
  embeddings: EmbeddingProvider;
  sources: readonly ConfiguredKnowledgeSource[];
  /** Bygger kildeobjektet (typisk `registry.build(...)` med ToolGateway/identitet/OCR der kilden trenger dem). Kaster => synken feiler (logges), ingenting skrives. */
  buildSource(source: ConfiguredKnowledgeSource, identity: IdentityContext): KnowledgeSource;
  identityFor(source: ConfiguredKnowledgeSource): IdentityContext;
  /** `null`/utelatt = kan kjøres. En streng = kilden hoppes over denne runden (kort årsakskode, aldri en verdi fra innholdet). */
  preflight?: ((source: ConfiguredKnowledgeSource) => Promise<string | null>) | undefined;
  /** Deterministisk entitetsindeksering inne i synk-transaksjonen. */
  entityIndexer?: KnowledgeEntityIndexPort | undefined;
  /** Det modellassisterte entitetspasset (AV som standard: utelatt = ingen modellkall). */
  llmPass?: { run(identity: IdentityContext, space: ConfiguredKnowledgeSource["memory_space"], options: { limit?: number; source?: { source_type: string; source_instance_id: string } }): Promise<LlmPassReport> } | undefined;
  now?: (() => Date) | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** Hvor ofte løkka ser etter forfalte kilder. Standard 30 s. */
  tickMs?: number | undefined;
  /** Ventetid før første synk etter oppstart (la workeren bli ferdig med oppstarten), og forskyvning mellom kildene. */
  firstRunDelayMs?: number | undefined;
  staggerMs?: number | undefined;
  /** Høyst så mange kilder samtidig. Standard 2. */
  maxConcurrent?: number | undefined;
  /**
   * Gjennomgang av PR #325 (funn 2): maks tid én kilde kan bruke på én synk før plassen frigis (standard 20 min). En kilde som henger (en NAS-monteringen som står, en fil som blokkerer) skal aldri holde en av de få
   * samtidige plassene til workeren restartes. Den hengende kjøringen kan ikke avbrytes, men regnes som feilet (`source_sync_timeout`) og prøves igjen om høyst 30 min.
   */
  sourceTimeoutMs?: number | undefined;
  /**
   * WP-SECFIX4b: valgfri port for «kjør denne runden?» (worker-main kobler den til nødbremsen via `underBrake`). Spørres ÉN gang ved starten av hvert `tick()` og før `runNow` (ikke for en kilde under sletting); utelatt = alltid (uendret atferd for alle andre bruk).
   * Svarer porten ikke nøyaktig `true` (`false`, et annet svar, en feil eller en synkron kast), starter INGEN kilde i denne runden (fail closed): tidsplanen røres ikke, så kildene er fortsatt forfalt og tas igjen på første tikk etter at
   * porten åpner (uten omstart). Kun sletting av utløpt innhold (`retention_days`) kjører da (se klassens hode). Porten må selv ha en frist (`underBrake` har det). Den avbryter ikke en synk som allerede kjører. Modulen kjenner ikke bremsen:
   * den får bare en funksjon.
   */
  shouldRun?: (() => Promise<boolean>) | undefined;
  /**
   * WP-UA2a: synk-tilstand (`JARVIS_KNOWLEDGE_SYNC_STATE`). Utelatt = AV (standard): synkene er byte-like før pakken og verken tabellen `knowledge_sync_state` eller kolonnen `source_version` berøres. Satt = hver synk bruker porten (versjonsgenvei,
   * tvungen full lesing, én synk om gangen per kildeinstans, tilstand committet i samme transaksjon som dokumentene). En synk som ble stoppet av tilstanden (`busy`/`conflict`/`unavailable`) prøves igjen om høyst 30 minutter.
   */
  syncState?: KnowledgeSyncStateOptions | undefined;
}

const FAILURE_RETRY_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
export const DEFAULT_SOURCE_TIMEOUT_MS = 20 * MINUTE_MS;
/** Hvor ofte utløpt innhold slettes mens porten er stengt (første stengte runde sletter straks). */
export const HELD_PURGE_EVERY_MS = 30 * MINUTE_MS;
/** Høyst så mange slettinger av utløpt innhold går samtidig mens porten er stengt (hver holder én databasetilkobling); resten står i kø. */
export const HELD_PURGE_MAX_CONCURRENT = 2;
/** Maks ventetid på hver lås i slettingen mens porten er stengt (`PurgeOptions.lockTimeoutMs`): en blokkert sletting gir opp og slipper de delte entitetsradene i stedet for å stanse andre kilder. */
export const HELD_PURGE_LOCK_TIMEOUT_MS = 10_000;

export interface SyncRunnerStatusEntry {
  id: string;
  kind: string;
  memory_space: string;
  next_due_at: string | null;
  last_outcome: SyncRunOutcome["status"] | null;
  last_run_at: string | null;
}

export class KnowledgeSyncRunner {
  private readonly sync: KnowledgeSyncService;
  private readonly retention: KnowledgeRetentionService;
  private readonly nextDue = new Map<string, number>();
  private readonly lastOutcome = new Map<string, { status: SyncRunOutcome["status"]; at: number }>();
  private readonly inFlight = new Map<string, Promise<SyncRunOutcome>>();
  /** Kilder der «synket nylig»-sjekken mot databasen er gjort (høyst én gang per kilde per oppstart). */
  private readonly resumeChecked = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Slettinger av utløpt innhold som FAKTISK går (høyst `HELD_PURGE_MAX_CONCURRENT`). Løkka og `runNow` hopper over KUN disse kildene. Verdien løses når slettingen er ferdig ELLER fristen er ute (det `idle()` venter på); nøkkelen fjernes først når slettingen faktisk er ferdig. */
  private readonly purging = new Map<string, Promise<void>>();
  /** Slettinger som venter på ledig plass, i tur. Ikke startet, så kilden regnes ikke som under sletting. */
  private readonly purgeQueue = new Map<string, { source: ConfiguredKnowledgeSource; days: number }>();
  /** Tidligste tidspunkt for neste runde med slettinger mens porten er stengt. */
  private heldPurgeNotBefore = 0;
  private readonly clock: () => Date;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly tickMs: number;
  private readonly firstRunDelayMs: number;
  private readonly staggerMs: number;
  private readonly maxConcurrent: number;
  private readonly sourceTimeoutMs: number;

  constructor(private readonly deps: KnowledgeSyncRunnerDeps) {
    this.sync = new KnowledgeSyncService(deps.pool, deps.embeddings);
    this.retention = new KnowledgeRetentionService(deps.pool);
    this.clock = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
    this.tickMs = Math.max(1_000, Math.floor(deps.tickMs ?? 30_000));
    this.firstRunDelayMs = Math.max(0, Math.floor(deps.firstRunDelayMs ?? 20_000));
    this.staggerMs = Math.max(0, Math.floor(deps.staggerMs ?? 10_000));
    this.maxConcurrent = Math.min(Math.max(Math.floor(deps.maxConcurrent ?? 2), 1), 8);
    this.sourceTimeoutMs = Math.max(10, Math.floor(deps.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS));
  }

  get sourceCount(): number {
    return this.deps.sources.length;
  }

  /** Starter løkka. Uten kilder: ingenting skjer (dvale). Kan kalles flere ganger (idempotent). */
  start(): void {
    if (this.timer !== undefined || this.deps.sources.length === 0) return;
    const start = this.clock().getTime();
    this.deps.sources.forEach((source, index) => this.nextDue.set(source.id + "\u0000" + source.memory_space, start + this.firstRunDelayMs + index * this.staggerMs));
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    // Det som alt står i kø forkastes, og slettinger som går får gå ferdig. Et tikk som allerede venter på porten når stop() kalles, kan likevel stille nye slettinger i kø og starte dem etterpå (ingen produksjonskode kaller stop()).
    this.purgeQueue.clear();
  }

  private keyOf(source: ConfiguredKnowledgeSource): string {
    return `${source.id}\u0000${source.memory_space}`;
  }

  private purgeKeyOf(source: ConfiguredKnowledgeSource): string {
    return `${source.config.tenant_id}\u0000${this.keyOf(source)}`; // tenant først (cache-registeret: SCOPE_KEYED)
  }

  private isPurging(source: ConfiguredKnowledgeSource): boolean {
    return this.purging.has(this.purgeKeyOf(source));
  }

  /** Starter alle forfalte kilder (opp til samtidighetsgrensen) uten å vente på dem. Bruk `idle()` for å vente. */
  async tick(): Promise<void> {
    if (this.deps.shouldRun !== undefined && !(await this.permitted())) {
      this.beginHeldPurge(); // porten er stengt: ingen kilde starter, tidsplanen er urørt (tas igjen når porten åpner), men utløpt innhold slettes
      return;
    }
    const now = this.clock().getTime();
    for (const source of this.deps.sources) {
      if (this.inFlight.size >= this.maxConcurrent) break;
      const key = this.keyOf(source);
      if (this.inFlight.has(key) || this.isPurging(source)) continue; // aldri synk og sletting av samme kilde samtidig
      if ((this.nextDue.get(key) ?? Number.POSITIVE_INFINITY) > now) continue;
      // Første gang kilden er forfalt etter oppstart: ble den allerede synket innenfor intervallet (før omstarten), utsettes den til intervallet er gått.
      await this.deferIfRecentlySynced(source);
      // (en stengt runde kan ha startet slettingen av kilden mens vi ventet på databasen)
      if (this.isPurging(source) || (this.nextDue.get(key) ?? Number.POSITIVE_INFINITY) > now) continue;
      void this.launch(source);
    }
  }

  /** Porten `shouldRun`: kun et nøyaktig `true` slipper runden gjennom; `false`, annet svar, feil og synkron kast holder den tilbake (fail closed). Ingenting fra porten logges her (porten eier sin egen logg). */
  private async permitted(): Promise<boolean> {
    const gate = this.deps.shouldRun;
    if (gate === undefined) return true;
    try {
      return (await gate()) === true;
    } catch {
      return false;
    }
  }

  /**
   * Sletting av utløpt innhold mens porten er stengt. KUN databasen (identitet, rom, kildetype og instans kommer fra den konfigurerte kilden, samme felter synken lagrer under): ingen kildebygging, `preflight`, synk, embeddinger eller modellpass,
   * og synkens tidsplan røres ikke. Slettingene stilles i kø og ventes ikke på her: en kilde med en synk (den sletter selv når den er ferdig) eller en sletting i gang stilles ikke i kø, og en som alt står i kø beholder plassen sin.
   * Oppbevaringstjenesten svikter lukket (ugyldig frist = ingen sletting), og en feil stopper ikke de andre kildene.
   */
  private beginHeldPurge(): void {
    const now = this.clock().getTime();
    const due = this.deps.sources.flatMap((source) =>
      source.retention_days !== undefined && !this.inFlight.has(this.keyOf(source)) && !this.isPurging(source) ? [{ source, days: source.retention_days }] : []);
    if (due.length === 0 || now < this.heldPurgeNotBefore) return;
    this.heldPurgeNotBefore = now + HELD_PURGE_EVERY_MS;
    for (const entry of due) this.purgeQueue.set(this.purgeKeyOf(entry.source), entry);
    this.startQueuedPurges();
  }

  /** Starter slettinger fra køen til alle plasser er tatt. Har kilden en synk i gang når turen kommer, hoppes den over (neste stengte runde tar den igjen). */
  private startQueuedPurges(): void {
    for (const [tenantKey, { source, days }] of this.purgeQueue) {
      if (this.purging.size >= HELD_PURGE_MAX_CONCURRENT) return;
      this.purgeQueue.delete(tenantKey);
      if (!this.inFlight.has(this.keyOf(source))) this.startHeldPurge(source, days);
    }
  }

  /** Én sletting for én kilde. Etter `sourceTimeoutMs` logges den som forsinket og ventes ikke lenger på; den kan ikke avbrytes, så kilden regnes som under sletting, og plassen er opptatt, til den er ferdig. */
  private startHeldPurge(source: ConfiguredKnowledgeSource, days: number): void {
    const tags = { source_id: source.id, kind: source.kind, memory_space: source.memory_space };
    const tenantKey = this.purgeKeyOf(source);
    let release: () => void = () => undefined;
    const waitable = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(() => {
      this.log({ msg: "knowledge_source_purge_overdue", ...tags, after_ms: this.sourceTimeoutMs });
      release();
    }, this.sourceTimeoutMs);
    timer.unref?.();
    this.purging.set(tenantKey, waitable);
    void this.purgeOne(source, days, tags).finally(() => {
      clearTimeout(timer);
      this.purging.delete(tenantKey);
      this.startQueuedPurges(); // plassen er ledig (før `release`, så `idle()` ser den neste)
      release();
    });
  }

  private async purgeOne(source: ConfiguredKnowledgeSource, days: number, tags: Record<string, string>): Promise<void> {
    try {
      const ref = { source_type: source.config.source_type, source_instance_id: source.config.source_instance_id };
      const result = await this.retention.purgeExpired(this.deps.identityFor(source), source.memory_space, ref, days, { now: this.clock(), lockTimeoutMs: HELD_PURGE_LOCK_TIMEOUT_MS });
      if (result.documents > 0) this.log({ msg: "knowledge_source_purged_while_held_back", ...tags, purged: result.documents });
    } catch {
      this.log({ msg: "knowledge_source_purge_failed", ...tags });
    }
  }

  private async deferIfRecentlySynced(source: ConfiguredKnowledgeSource): Promise<void> {
    const key = this.keyOf(source);
    if (this.resumeChecked.has(key)) return;
    this.resumeChecked.add(key);
    try {
      const last = await this.lastSyncedAt(source);
      if (last !== null) {
        const next = last.getTime() + source.sync_interval_minutes * MINUTE_MS;
        if (next > (this.nextDue.get(key) ?? 0)) this.nextDue.set(key, next);
      }
    } catch {
      // Uten tilstand (databasen utilgjengelig): kjør som planlagt - synk-tjenesten feiler da selv, lukket.
    }
  }

  /** Siste synketidspunkt for kildeinstansen i rommet (RLS som app-rolle), eller `null` når den aldri har lagret et dokument. */
  private async lastSyncedAt(source: ConfiguredKnowledgeSource): Promise<Date | null> {
    const identity = this.deps.identityFor(source);
    return withMemoryTransaction(this.deps.pool, identity.tenant_id, [source.memory_space], async (client) => {
      const result = await client.query(
        "SELECT max(last_synced_at) AS at FROM knowledge_documents WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4",
        [identity.tenant_id, source.memory_space, source.config.source_type, source.config.source_instance_id]
      );
      const at = (result.rows[0] as { at: Date | null } | undefined)?.at;
      return at instanceof Date ? at : null;
    });
  }

  /** Venter til alle pågående synker og slettinger av utløpt innhold er ferdige, også dem køen starter underveis. En sletting som har vart lenger enn `sourceTimeoutMs` ventes det ikke på (den går videre i bakgrunnen), og heller ikke på køen bak to slike (se klassens hode). */
  async idle(): Promise<void> {
    const awaited = new Set<Promise<unknown>>(); // hvert løfte ventes på én gang: en forsinket sletting (verdien er løst, nøkkelen står) gir ingen runddans
    for (;;) {
      const waiting = [...this.inFlight.values(), ...this.purging.values()].filter((promise) => !awaited.has(promise));
      if (waiting.length === 0) return;
      for (const promise of waiting) awaited.add(promise);
      await Promise.allSettled(waiting);
    }
  }

  /** Kjører én kilde nå (ellers samme vei som løkka). Pågår den allerede, returneres den pågående kjøringen. En kilde under sletting svarer straks `purge_in_progress`; porten spørres sist, rett før synken startes, så svaret er ferskt. */
  runNow(sourceId: string, memorySpace?: string): Promise<SyncRunOutcome> {
    const source = this.deps.sources.find((s) => s.id === sourceId && (memorySpace === undefined || s.memory_space === memorySpace));
    if (source === undefined) return Promise.resolve({ status: "skipped", reason: "unknown_source" });
    if (this.deps.shouldRun === undefined) return this.launch(source); // uten port finnes ingen slettinger her
    if (this.isPurging(source)) return Promise.resolve({ status: "skipped", reason: "purge_in_progress" });
    return this.permitted().then((allowed): SyncRunOutcome | Promise<SyncRunOutcome> => {
      if (!allowed) return { status: "skipped", reason: "held_back" };
      // (en stengt runde kan ha startet slettingen av kilden mens porten ble spurt)
      return this.isPurging(source) ? { status: "skipped", reason: "purge_in_progress" } : this.launch(source);
    });
  }

  status(): SyncRunnerStatusEntry[] {
    return this.deps.sources.map((source) => {
      const key = this.keyOf(source);
      const due = this.nextDue.get(key);
      const last = this.lastOutcome.get(key);
      return {
        id: source.id, kind: source.kind, memory_space: source.memory_space,
        next_due_at: due === undefined ? null : new Date(due).toISOString(),
        last_outcome: last?.status ?? null, last_run_at: last === undefined ? null : new Date(last.at).toISOString()
      };
    });
  }

  private launch(source: ConfiguredKnowledgeSource): Promise<SyncRunOutcome> {
    const key = this.keyOf(source);
    const running = this.inFlight.get(key);
    if (running !== undefined) return running;
    const promise = this.withWatchdog(source, this.runSource(source))
      .then((outcome) => {
        const now = this.clock().getTime();
        this.lastOutcome.set(key, { status: outcome.status, at: now });
        const intervalMs = source.sync_interval_minutes * MINUTE_MS;
        // `delta_more` (WP-UA2a pkt 5): en inkrementell kilde stoppet på sidetaket og har flere endringer: fortsett innen samme korte frist som etter en feil i stedet for å vente hele intervallet.
        const retryable =
          outcome.status === "failed" ||
          outcome.status === "skipped" ||
          (outcome.status === "synced" && (outcome.report.error_class !== undefined || outcome.report.sync_state !== undefined || outcome.report.delta_more === true));
        this.nextDue.set(key, now + (retryable ? Math.min(intervalMs, FAILURE_RETRY_MS) : intervalMs));
        return outcome;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  /** Frigir plassen når en synk tar for lang tid (se `sourceTimeoutMs`). Den hengende kjøringen får fortsette i bakgrunnen, men utfallet er «feilet» og neste forsøk planlegges som ved enhver feil. */
  private withWatchdog(source: ConfiguredKnowledgeSource, run: Promise<SyncRunOutcome>): Promise<SyncRunOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<SyncRunOutcome>((resolve) => {
      timer = setTimeout(() => {
        this.log({ msg: "knowledge_source_timeout", source_id: source.id, kind: source.kind, memory_space: source.memory_space, after_ms: this.sourceTimeoutMs });
        resolve({ status: "failed", error: "source_sync_timeout" });
      }, this.sourceTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([run, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  private async runSource(source: ConfiguredKnowledgeSource): Promise<SyncRunOutcome> {
    const tags = { source_id: source.id, kind: source.kind, memory_space: source.memory_space };
    try {
      const reason = (await this.deps.preflight?.(source)) ?? null;
      if (reason !== null) {
        this.log({ msg: "knowledge_source_skipped", ...tags, reason });
        return { status: "skipped", reason };
      }
      const identity = this.deps.identityFor(source);
      const built = this.deps.buildSource(source, identity);
      const report = await this.sync.sync(identity, source.memory_space, built, {
        policy: source.policy,
        ...(source.retention_days !== undefined ? { retention_days: source.retention_days } : {}),
        now: this.clock(),
        ...(this.deps.entityIndexer ? { entity_indexer: this.deps.entityIndexer } : {}),
        ...(this.deps.syncState !== undefined ? { sync_state: this.deps.syncState } : {})
      });
      const ref = { source_type: built.source_type, source_instance_id: built.source_instance_id };
      // En synk som tilstanden stoppet (`busy`/`conflict`/`unavailable`) har ikke skrevet noe: ingen oppbevaringsopprydding og ingen modellpass på bakgrunn av den.
      const deferred = report.sync_state !== undefined;
      let purged = 0;
      if (source.retention_days !== undefined && report.error_class === undefined && report.failed === 0 && !deferred) {
        try {
          const result = await this.retention.purgeExpired(identity, source.memory_space, ref, source.retention_days, { now: this.clock() });
          purged = result.documents;
        } catch {
          this.log({ msg: "knowledge_source_purge_failed", ...tags });
        }
      }
      let llm: LlmPassReport | undefined;
      if (this.deps.llmPass !== undefined && report.error_class === undefined && !deferred) {
        try {
          llm = await this.deps.llmPass.run(identity, source.memory_space, { source: ref, limit: 5 });
        } catch {
          this.log({ msg: "knowledge_source_entity_llm_failed", ...tags });
        }
      }
      this.log({ msg: deferred ? "knowledge_source_sync_deferred" : report.error_class === undefined ? "knowledge_source_synced" : "knowledge_source_sync_degraded", ...tags, ...report, purged, ...(llm ? { llm } : {}) });
      return { status: "synced", report, purged, ...(llm ? { llm } : {}) };
    } catch (err) {
      // Kun en kort feilmelding fra koden vår: bygging av kilden og synk-oppsett (per-dokument-feil logges av synk-tjenesten med hash av id, aldri filnavn).
      const error = (err as Error).message.slice(0, 200);
      this.log({ msg: "knowledge_source_failed", ...tags, error });
      return { status: "failed", error };
    }
  }
}

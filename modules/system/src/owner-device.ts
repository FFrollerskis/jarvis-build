import { createHash, type KeyObject } from "node:crypto";
import { deviceKeyDigestFromPem, signDeviceProof } from "@jarvis/contracts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "../../../apps/api/test/support/grant-client.ts";
import type { SecretSink } from "./log-scanner.ts";
import type { SystemDb, TenantSeed } from "./system-db.ts";

export interface HttpResult {
  readonly status: number;
  readonly text: string;
  /** Parset JSON-kropp, eller undefined for ikke-JSON. */
  readonly body: unknown;
  readonly contentType: string;
}

export interface SseEvent {
  readonly event: string;
  readonly data: unknown;
}

export interface ChatResult extends HttpResult {
  /** Satt kun for SSE-kall (`Accept: text/event-stream`). */
  readonly events: readonly SseEvent[];
}

async function toResult(res: Response): Promise<HttpResult> {
  const text = await res.text();
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, text, body, contentType: res.headers.get("content-type") ?? "" };
}

export function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split("\n\n")) {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length === 0) continue;
    const raw = data.join("\n");
    try {
      events.push({ event, data: JSON.parse(raw) });
    } catch {
      events.push({ event, data: raw });
    }
  }
  return events;
}

/**
 * En ekte eier-enhet: eget Ed25519-nøkkelpar, innrullert via den ekte veien (CLI-billett + `/devices/register`), og `/session/authorize`
 * med signert utfordring (grant-klienten fra apps/api/test/support). Ingen identitetsfelt sendes noen gang i en kontrollrute: kun grant.
 */
/** Base64-kroppen til en privatnøkkel (PEM uten overskrifter og linjeskift): den delen som ville stått i en logg hvis nøkkelen lekket. */
function pemBody(key: KeyObject): string {
  return key.export({ type: "pkcs8", format: "pem" }).toString().split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join("");
}

/** Kort merke for en nøkkel (av den offentlige delen): gjør kanarinavnet unikt per nøkkel når samme enhets-id har hatt flere. */
function keyTag(key: TestDeviceKey): string {
  return createHash("sha256").update(key.publicKeyPem).digest("hex").slice(0, 8);
}

/**
 * Enhetstypene en innrullingsbillett kan tildele (serveren setter typen ved innrulling; klienten kan ikke velge den). Skrevet ut her med vilje og IKKE importert fra
 * produksjonskontrakten: en flyt som sammenligner mot tabellen den tester skal ikke få forventningen sin derfra, og CLI-en avviser en ukjent type høylytt.
 */
export type OwnerDeviceKind = "iphone" | "mac" | "windows" | "web_browser" | "watch" | "voice_gateway" | "telegram_gateway" | "api_client" | "service";

/** Svaret fra et forsøk på `/session/authorize`: en grant, eller avslaget slik klienten ser det (status + tekst), aldri et unntak. */
export type AuthorizeOutcome = { readonly ok: true; readonly grant: string } | { readonly ok: false; readonly status: number; readonly text: string };

export class OwnerDevice {
  readonly baseUrl: string;
  readonly tenant: TenantSeed;
  readonly deviceId: string;
  readonly key: TestDeviceKey;
  readonly #secrets: SecretSink | undefined;
  #grant: string | undefined;
  /** Delt mellom søsken (`via`): kanarinavnene må være unike per enhet, ellers ville en grant fra den ene overskrevet kanariet til den andre. */
  #grantCount: { n: number } = { n: 0 };

  private constructor(baseUrl: string, tenant: TenantSeed, deviceId: string, key: TestDeviceKey, secrets?: SecretSink) {
    this.baseUrl = baseUrl;
    this.tenant = tenant;
    this.deviceId = deviceId;
    this.key = key;
    this.#secrets = secrets;
  }

  /** En grant er en bærer-hemmelighet: den skal aldri stå i en prosesslogg, så hver utstedte grant meldes som kanari (kun verdien i minnet). */
  #noteGrant(grant: unknown): void {
    if (typeof grant === "string") this.#secrets?.addCanary(`grant:${this.deviceId}:${(this.#grantCount.n += 1)}`, grant);
  }

  /**
   * SAMME enhet (samme nøkkel, samme identitet) mot en ANNEN api-prosess på samme database: for flyter som kjører to api-prosesser med ulik konfigurasjon (for eksempel `observe` og
   * `enforce`). Søskenet har sin egen grant-tilstand, men deler kanari-telleren, så hver grant det mintes fortsatt meldes som kanari under et unikt navn.
   */
  via(baseUrl: string): OwnerDevice {
    const sibling = new OwnerDevice(baseUrl, this.tenant, this.deviceId, this.key, this.#secrets);
    sibling.#grantCount = this.#grantCount;
    return sibling;
  }

  /** Utsteder en grant via den kanoniske veien og melder den som kanari: ALLE grants som mintes av en enhet går gjennom her. */
  async #mint(request: Parameters<typeof mintGrant>[1]): Promise<string> {
    const grant = await mintGrant(this.baseUrl, request, this.key);
    this.#noteGrant(grant);
    return grant;
  }

  /**
   * Billett fra den ekte CLI-en, registrering mot den kjørende api-prosessen. Enhetsnøkkelen og grantene meldes som kanarier (billetten gjør databasen selv).
   * `kind` er enhetstypen eieren velger på billetten (standard `api_client`, eierens egne skript/CLI-klienter); serveren setter typen fra billetten, ikke fra klienten.
   */
  static async enroll(input: { baseUrl: string; db: SystemDb; tenant: TenantSeed; deviceId: string; kind?: OwnerDeviceKind }): Promise<OwnerDevice> {
    const key = generateDeviceKey();
    input.db.secrets.addCanary(`device_key:${input.deviceId}`, pemBody(key.privateKey));
    const ticket = await input.db.issueEnrollmentTicket({ tenantId: input.tenant.tenantId, personId: input.tenant.personId, deviceId: input.deviceId, kind: input.kind ?? "api_client" });
    const device = new OwnerDevice(input.baseUrl, input.tenant, input.deviceId, key, input.db.secrets);
    const res = await device.registerWithTicket(ticket);
    if (res.status !== 200) throw new Error(`device_register_failed:${res.status}:${res.text.slice(0, 300)}`);
    return device;
  }

  /**
   * Enheten FØR innrulling: eget nøkkelpar (privatnøkkelen meldes som kanari), ukjent for serveren til `registerWithTicket` lykkes. `key` gir en ny
   * enhets-id med en eksisterende nøkkel (for eksempel en tilbakekalt nøkkel under et annet navn).
   */
  static candidate(input: { baseUrl: string; db: SystemDb; tenant: TenantSeed; deviceId: string; key?: TestDeviceKey }): OwnerDevice {
    const key = input.key ?? generateDeviceKey();
    input.db.secrets.addCanary(`device_key:${input.deviceId}:${keyTag(key)}`, pemBody(key.privateKey));
    return new OwnerDevice(input.baseUrl, input.tenant, input.deviceId, key, input.db.secrets);
  }

  /** SAMME enhets-id, person og tenant med en NY nøkkel (rotasjon); deler kanari-telleren, så eldre grants beholder egne kanarier. Ikke registrert ennå. */
  rekeyed(): OwnerDevice {
    const key = generateDeviceKey();
    this.#secrets?.addCanary(`device_key:${this.deviceId}:${keyTag(key)}`, pemBody(key.privateKey));
    const sibling = new OwnerDevice(this.baseUrl, this.tenant, this.deviceId, key, this.#secrets);
    sibling.#grantCount = this.#grantCount;
    return sibling;
  }

  /** `/devices/register` med en eierbillett for DENNE enhetens nøkkel: svaret er status og kropp (også et avslag), aldri et unntak. */
  async registerWithTicket(ticket: string): Promise<HttpResult> {
    return this.post("/devices/register", {
      tenant_id: this.tenant.tenantId,
      person_id: this.tenant.personId,
      device: { device_id: this.deviceId, public_key_pem: this.key.publicKeyPem },
      enrollment: { kind: "enrollment_ticket", ticket }
    });
  }

  /**
   * Denne innrullerte enheten VITNER for `candidate` (`device_proof`-innrulling uten billett): utfordring for formålet `enroll`, og signaturen er
   * bundet til den NYE nøkkelen. Svaret er status og kropp (også et avslag), aldri et unntak.
   */
  async vouchFor(candidate: OwnerDevice): Promise<HttpResult> {
    const issued = await this.post("/devices/challenge", { device_id: this.deviceId, purpose: "enroll" });
    const challenge = (issued.body as { challenge?: unknown } | undefined)?.challenge;
    if (typeof challenge !== "string") return issued;
    const signature = signDeviceProof(this.key.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(candidate.key.publicKeyPem) });
    return this.post("/devices/register", {
      tenant_id: candidate.tenant.tenantId,
      person_id: candidate.tenant.personId,
      device: { device_id: candidate.deviceId, public_key_pem: candidate.key.publicKeyPem },
      enrollment: { kind: "device_proof", authorizing_device_id: this.deviceId, challenge, signature }
    });
  }

  /** En enhet serveren aldri har sett (ingen billett, ingen registrering): negativ probe mot challenge/authorize. */
  static unenrolled(input: { baseUrl: string; tenant: TenantSeed; deviceId: string }): OwnerDevice {
    return new OwnerDevice(input.baseUrl, input.tenant, input.deviceId, generateDeviceKey());
  }

  /** Samme enhets-id og tenant som en innrullert enhet, men med en annen privatnøkkel: en etterligner som ikke kan signere utfordringen. */
  static impostorOf(real: OwnerDevice): OwnerDevice {
    return new OwnerDevice(real.baseUrl, real.tenant, real.deviceId, generateDeviceKey(), real.#secrets);
  }

  get grantToken(): string | undefined {
    return this.#grant;
  }

  /**
   * `/devices/challenge` -> signert utfordring -> `/session/authorize` (kanonisk vei). `channel` er kanalen KLIENTEN påstår (standard `api`): serveren avgjør om enhetens type
   * tillater den. Setter enhetens egen grant (den `chat()` bruker som standard).
   */
  async authorize(options: { channel?: string; memorySpace?: string } = {}): Promise<string> {
    // `memory_space` er rommets art («personal»/«business»), ikke rad-id-en: tenantens rom slås opp server-side fra tenant + art.
    this.#grant = await this.#mint({ device_id: this.deviceId, person_id: this.tenant.personId, tenant_id: this.tenant.tenantId, memory_space: options.memorySpace ?? "personal", channel: options.channel ?? "api" });
    return this.#grant;
  }

  /** Som `authorize`, men et avslag er svaret (status + tekst), aldri et unntak, og enhetens egen grant røres ikke: kalleren holder grantet selv (flere kanaler samtidig). */
  async tryAuthorize(options: { channel?: string; memorySpace?: string } = {}): Promise<AuthorizeOutcome> {
    return this.#tryMint({ device_id: this.deviceId, person_id: this.tenant.personId, tenant_id: this.tenant.tenantId, memory_space: options.memorySpace ?? "personal", channel: options.channel ?? "api" });
  }

  /**
   * Negativ probe: samme enhet (samme nøkkel) ber om en grant for en ANNEN tenant/person. Svaret er avslaget (status + tekst), aldri et unntak;
   * lykkes det mot all forventning, returneres grantet slik at testen kan feile med det.
   */
  async tryAuthorizeAs(other: TenantSeed): Promise<AuthorizeOutcome> {
    return this.#tryMint({ device_id: this.deviceId, person_id: other.personId, tenant_id: other.tenantId, memory_space: "personal", channel: "api" });
  }

  async #tryMint(request: Parameters<typeof mintGrant>[1]): Promise<AuthorizeOutcome> {
    try {
      return { ok: true, grant: await this.#mint(request) };
    } catch (error) {
      const match = /^mintGrant_(?:challenge_)?failed:(\d+):([\s\S]*)$/.exec((error as Error).message);
      if (match === null) throw error;
      return { ok: false, status: Number(match[1]), text: match[2] ?? "" };
    }
  }

  /**
   * Negativ probe: SAMME signerte utfordring sendes to ganger til `/session/authorize`. Utfordringen er engangs: første kall skal gi et grant, andre
   * kall skal avvises (replay). Returnerer begge svarene; kallene setter ikke enhetens eget grant.
   */
  async replayChallenge(): Promise<{ first: HttpResult; second: HttpResult }> {
    // WP-SECFIX2 (F1-5): beviset er bundet til formålet og signeres over den domeneskilte meldingen (samme delte funksjon som `mintGrant`), aldri over den rå challengen.
    const issued = await this.post("/devices/challenge", { device_id: this.deviceId, purpose: "session" });
    const challenge = (issued.body as { challenge?: unknown } | undefined)?.challenge;
    if (typeof challenge !== "string") throw new Error(`challenge_failed:${issued.status}:${issued.text.slice(0, 200)}`);
    const signature = signDeviceProof(this.key.privateKey, { purpose: "session", challenge });
    const request = {
      channel: "api",
      person_id: this.tenant.personId,
      tenant_id: this.tenant.tenantId,
      device_id: this.deviceId,
      memory_space: "personal",
      device_proof: { challenge, signature }
    };
    const first = await this.post("/session/authorize", request);
    this.#noteGrant(((first.body as { grant?: { grant_token?: unknown } } | undefined)?.grant ?? {}).grant_token);
    const second = await this.post("/session/authorize", request);
    return { first, second };
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<HttpResult> {
    return toResult(await fetch(`${this.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(30_000) }));
  }

  async post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
    return toResult(
      await fetch(`${this.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
    );
  }

  /** `/chat` med grant (standard: enhetens egen). `grant: null` utelater grant helt (negativ test). `sse: true` ber om en SSE-strøm. */
  async chat(message: string, options: { sse?: boolean; grant?: string | null; provider?: string } = {}): Promise<ChatResult> {
    const grant = options.grant === undefined ? (this.#grant ?? (await this.authorize())) : options.grant;
    const body: Record<string, unknown> = { message, ...(grant === null ? {} : { grant_token: grant }), ...(options.provider !== undefined ? { provider: options.provider } : {}) };
    const res = await this.post("/chat", body, options.sse === true ? { accept: "text/event-stream" } : {});
    return { ...res, events: options.sse === true ? parseSse(res.text) : [] };
  }
}

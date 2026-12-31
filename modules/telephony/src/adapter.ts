import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { E164_PATTERN, type TelephonyProviderName } from "./contract.ts";

/**
 * WP-JX5a: LEVERANDØRPORTEN. Leverandøren er kun transport: den signerer og leverer hendelser, tar imot instruksjoner og ringer opp. All tilstand, ruting, kø og alle regler er Jarvis' egne
 * (`JARVIS_CANONICAL`, D-64). Ekte Twilio-/Telnyx-adapter er JX5c (ekstern); her finnes KUN `FakeTelephonyAdapter`, ingen leverandør-SDK, ingen nettverkskall, ingen nøkler.
 *
 * Instruksjonene har bevisst ingen «ta opp»-variant: opptak krever en egen personvernport (L7).
 */
export const TELEPHONY_WEBHOOK_SECRET_REF = "JARVIS_TELEPHONY_WEBHOOK_SECRET";

const Id = z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/);
const Common = { event_id: Id, provider_call_id: Id, service_number: z.string().regex(E164_PATTERN) };

/** Strenge former: ukjente felt avvises. `remote_number` er en FRI streng fra leverandøren (innringer-ID kan være hva som helst) og normaliseres eller forkastes av tjenesten; den lagres aldri rå. */
export const ProviderEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("incoming_call"), ...Common, remote_number: z.string().max(200).nullable() }).strict(),
  z.object({ type: z.literal("speech"), ...Common, utterance: z.string().max(20_000) }).strict(),
  z.object({ type: z.literal("status"), ...Common, status: z.enum(["ringing", "answered", "completed", "failed", "busy", "no_answer", "canceled"]) }).strict(),
  z.object({ type: z.literal("transfer_result"), ...Common, result: z.enum(["completed", "failed"]) }).strict()
]);
export type ProviderEvent = z.infer<typeof ProviderEventSchema>;

export type Instruction =
  | { readonly kind: "say"; readonly text: string }
  | { readonly kind: "gather_speech" }
  | { readonly kind: "transfer"; readonly to: string }
  | { readonly kind: "hangup" };

export interface RenderedInstructions {
  readonly content_type: string;
  readonly body: string;
}

export interface WebhookRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly rawBody: Buffer;
}

export interface PlaceCallInput {
  readonly from: string;
  readonly to: string;
  readonly script: string;
  /** Vår egen idempotensnøkkel per anrop (leverandøren KAN bruke den; vi stoler aldri på at den gjør det). */
  readonly idempotency_key: string;
}

export interface TelephonyAdapter {
  readonly provider: TelephonyProviderName;
  verifyWebhook(request: WebhookRequest, secret: string, now: Date): boolean;
  /** `null` = ikke en hendelse vi forstår (avvises uten spor). */
  parseEvent(rawBody: Buffer): ProviderEvent | null;
  renderInstructions(instructions: readonly Instruction[]): RenderedInstructions;
  /** Kaster `TelephonyRejectedError` når leverandøren beviselig IKKE ringte; enhver annen feil er ukjent utfall med mindre den beviselig oppstod før sending. */
  placeCall(input: PlaceCallInput, credential: string): Promise<{ provider_call_id: string }>;
}

export class TelephonyRejectedError extends Error {
  readonly code: string;
  constructor(code: string) {
    const safe = /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : "rejected";
    super(`telephony_provider_rejected:${safe}`);
    this.name = "TelephonyRejectedError";
    this.code = safe;
  }
}

export class TelephonyOutcomeUnknownError extends Error {
  constructor() {
    super("outcome_unknown:telephony_provider");
    this.name = "TelephonyOutcomeUnknownError";
  }
}

const SIGNATURE_TOLERANCE_SECONDS = 300;

function header(headers: WebhookRequest["headers"], name: string): string | null {
  const value = headers[name];
  return typeof value === "string" ? value : null;
}

const hmacHex = (secret: string, timestamp: string, rawBody: Buffer): string => createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");

/** Hjelper for tester og lokale øvelser: nøyaktig de overskriftene `FakeTelephonyAdapter.verifyWebhook` godtar. */
export function signFakeWebhook(secret: string, rawBody: Buffer, now: Date): Record<string, string> {
  const timestamp = String(Math.floor(now.getTime() / 1000));
  return { "x-telephony-timestamp": timestamp, "x-telephony-signature": hmacHex(secret, timestamp, rawBody) };
}

export type FakeDialBehaviour = "accept" | "reject" | "unknown" | "crash";

export interface FakeDial extends PlaceCallInput {
  readonly credential: string;
}

/** Falsk leverandør: HMAC-signerte JSON-hendelser, JSON-instruksjoner og en programmerbar oppringing. Ringer ALDRI noen. */
export class FakeTelephonyAdapter implements TelephonyAdapter {
  readonly provider = "fake" as const;
  readonly dials: FakeDial[] = [];
  behaviour: FakeDialBehaviour = "accept";

  verifyWebhook(request: WebhookRequest, secret: string, now: Date): boolean {
    const timestamp = header(request.headers, "x-telephony-timestamp");
    const signature = header(request.headers, "x-telephony-signature");
    if (timestamp === null || signature === null || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) return false;
    if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
    return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(hmacHex(secret, timestamp, request.rawBody), "hex"));
  }

  parseEvent(rawBody: Buffer): ProviderEvent | null {
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    const parsed = ProviderEventSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  }

  renderInstructions(instructions: readonly Instruction[]): RenderedInstructions {
    return { content_type: "application/json", body: JSON.stringify({ instructions }) };
  }

  async placeCall(input: PlaceCallInput, credential: string): Promise<{ provider_call_id: string }> {
    this.dials.push({ ...input, credential });
    if (this.behaviour === "reject") throw new TelephonyRejectedError("fake_rejected");
    if (this.behaviour === "unknown") throw new TelephonyOutcomeUnknownError();
    if (this.behaviour === "crash") throw new Error("fake_transport_failure");
    return { provider_call_id: `fake-${randomUUID()}` };
  }
}

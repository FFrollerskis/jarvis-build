/**
 * WP-SECFIX7 (M1/M2): det kodejobben vet om modellreléet. Selve reléet (billetter, porter, leverandørkall) bor i worker-prosessen (`apps/api/src/job-model-relay.ts`); tasks-pakken kjenner kun porten under og
 * preflighten som beviser fra SANDKASSEN at reléet er eneste vei til modellen.
 */
import type { IdentityContext } from "@jarvis/contracts";
import { MODEL_RELAY_HOST, MODEL_RELAY_TICKET_PATTERN, MODEL_VENDOR_DOMAIN } from "./job-container-spec.mjs";
import type { ExecResult } from "./sandbox.ts";

export interface CodingModelRelaySession {
  /** Kortlevd, jobb-bundet billett (`jrt_…`): sandboxens `ANTHROPIC_API_KEY`, kun på agentens egne kall. Aldri en leverandørnøkkel. */
  readonly ticket: string;
  /** Den ene modellen billetten gjelder for; gis agenten eksplisitt. */
  readonly model: string;
  /** Trekker billetten tilbake og avbryter pågående kall. Idempotent; kaster aldri. */
  close(): Promise<void>;
}

export interface CodingModelRelay {
  /** Utsteder en billett. Kaster `job_model_relay_refused:<kode>` når en port (brems, pause, budsjett, kredit) er stengt. */
  open(input: { task_id: string; identity: IdentityContext; budget_ore: number }): Promise<CodingModelRelaySession>;
}

export { MODEL_RELAY_TICKET_PATTERN };

/** Leverandørverten sandboxen ikke skal ha direkte tunnel til (preflighten krever avslag). */
export const MODEL_VENDOR_API_HOST = `api.${MODEL_VENDOR_DOMAIN}`;
export const MODEL_RELAY_PREFLIGHT_TIMEOUT_MS = 30_000;

/**
 * Kjøres som `node -e <skript> <json>` i sandkassen (med billetten i env). To prøver gjennom den samme egress-proxyen som agenten bruker: POST til reléets helsesti skal gi 204 (nås, og billetten godtas), og CONNECT til
 * leverandøren skal gi 403 (direkte tunnel er stengt). Skriver KUN statuskoder og en fast ordliste: hverken billetten, proxyadressen eller noe svarinnhold skrives ut.
 */
export const MODEL_RELAY_PREFLIGHT_SCRIPT: string = String.raw`"use strict";
const http = require("node:http");
const cfg = JSON.parse(process.argv[1]);
const out = [];
let proxy;
try { proxy = new URL(process.env.HTTP_PROXY || process.env.http_proxy || ""); } catch (error) { proxy = undefined; }
const attempt = (options, event) => new Promise((resolve) => {
  let settled = false;
  const done = (value) => { if (!settled) { settled = true; resolve(value); } };
  const req = http.request(Object.assign({ host: proxy.hostname, port: proxy.port || 80, agent: false }, options));
  req.setTimeout(cfg.timeout, () => { done(0); req.destroy(); });
  req.on("error", () => done(0));
  req.on(event, (res, socket) => { if (socket) socket.destroy(); else res.resume(); done(res.statusCode || 0); });
  req.end();
});
(async () => {
  if (!proxy) { process.stdout.write("NOPROXY\n"); return; }
  const health = await attempt({ method: "POST", path: "http://" + cfg.host + "/relay/health", headers: { host: cfg.host, "x-api-key": process.env.ANTHROPIC_API_KEY || "", "content-length": "0", connection: "close" } }, "response");
  const tunnel = await attempt({ method: "CONNECT", path: cfg.vendor + ":443", headers: { host: cfg.vendor + ":443" } }, "connect");
  out.push("HEALTH:" + health, "CONNECT:" + tunnel, "DONE");
  process.stdout.write(out.join("\n") + "\n");
})();
`;

/**
 * Stopper jobben FØR agenten dersom reléet ikke kan nås med billetten, eller dersom leverandøren fortsatt kan nås direkte (vertssiden mangler `model_relay`-seksjonen, eller proxyen er eldre). Alt annet enn det eksakte
 * svaret er en feil (`job_model_relay_unavailable`), aldri «trolig greit».
 */
export async function assertModelRelayReady(exec: (command: string, args: string[], timeoutMs: number) => ExecResult | Promise<ExecResult>): Promise<void> {
  let result: ExecResult;
  try {
    result = await exec("node", ["-e", MODEL_RELAY_PREFLIGHT_SCRIPT, JSON.stringify({ host: MODEL_RELAY_HOST, vendor: MODEL_VENDOR_API_HOST, timeout: 10_000 })], MODEL_RELAY_PREFLIGHT_TIMEOUT_MS);
  } catch {
    throw new Error("job_model_relay_unavailable");
  }
  const lines = String(result.stdout ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const health = /^HEALTH:(\d{1,3})$/.exec(lines[0] ?? "")?.[1];
  const tunnel = /^CONNECT:(\d{1,3})$/.exec(lines[1] ?? "")?.[1];
  if (result.code !== 0 || lines.length !== 3 || lines[2] !== "DONE" || health === undefined || tunnel === undefined) throw new Error("job_model_relay_unavailable");
  if (health !== "204") throw new Error(`job_model_relay_unavailable health=${health}`);
  if (tunnel !== "403") throw new Error(`job_model_relay_unavailable vendor_connect=${tunnel}`);
}

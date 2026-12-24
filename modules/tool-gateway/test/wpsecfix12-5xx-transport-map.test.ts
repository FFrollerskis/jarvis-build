import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { GceTransport } from "../src/gce-transport.ts";
import {
  DiscordTransport, GithubTransport, GmailTransport, GoogleDriveTransport, GoogleVeoTransport, HiggsfieldTransport, KlingTransport, MakeTransport,
  MicrosoftOutlookTransport, OpenAIImagesTransport, resetGoogleAccessTokenCache, RunwayTransport, SlackTransport, TelnyxTransport, TwilioTransport, WhatsAppTransport
} from "../src/live-transports.ts";
import { McpZapierTransport } from "../src/mcp-zapier-transport.ts";
import { mutationServerErrorStatus } from "../src/transport-errors.ts";
import type { ToolTransport } from "../src/gateway.ts";

/**
 * WP-SECFIX12 R1: kartet over skrivende transporter for ikke-idempotente klasse C/D-handlinger. Hver ekte transport kjøres mot en falsk leverandør som svarer 503 på selve mutasjonen (tokenbytte og lesinger svarer 200), og feilen den
 * kaster skal leses som en 5xx på mutasjonen (`outcome_unknown:http_503` i gatewayen). Cloudflare, Infisical og gatewayflyten testes i `wpsecfix12-5xx-outcome-unknown.test.ts`.
 */
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fixed = (value: string) => async (): Promise<string> => value;
const identity: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-sf12m", memory_space_id: "personal", session_id: "sess-sf12m", device_id: "dev-pc", channel: "api", auth_strength: "active" };

interface Case { readonly name: string; readonly transport: () => ToolTransport; readonly action: string; readonly parameters: Record<string, JsonValue>; readonly credential?: string }

const github = (): ToolTransport => new GithubTransport();
const repo = "example-org/example-repo";
const CASES: readonly Case[] = [
  { name: "github.comment_on_issue", transport: github, action: "comment_on_issue", parameters: { repo, issue_number: "1", body: "hei" } },
  { name: "github.rerun_workflow_run", transport: github, action: "rerun_workflow_run", parameters: { repo, run_id: "1" } },
  { name: "github.cancel_workflow_run", transport: github, action: "cancel_workflow_run", parameters: { repo, run_id: "1" } },
  { name: "github.dispatch_workflow", transport: github, action: "dispatch_workflow", parameters: { repo, workflow_id: "ci.yml", ref: "main" } },
  { name: "github.merge_pr", transport: github, action: "merge_pr", parameters: { repo, pr_number: "1" } },
  { name: "github.delete_branch", transport: github, action: "delete_branch", parameters: { repo, branch: "feature/x" } },
  { name: "gce.reset_instance", transport: () => new GceTransport("test-project", 10), action: "reset_instance", parameters: { zone: "europe-north1-a", instance_name: "vm-1" } },
  { name: "mcp_zapier.call_tool", transport: () => new McpZapierTransport(), action: "call_tool", parameters: { tool_name: "demo" }, credential: "https://mcp.example.test/mcp" },
  { name: "email.send", transport: () => new GmailTransport("owner@example.test"), action: "send", parameters: { to: "a@example.test", subject: "s", body: "b" } },
  { name: "drive.create_file", transport: () => new GoogleDriveTransport("owner@example.test"), action: "create_file", parameters: { name: "n", content: "c" } },
  { name: "drive.create_folder", transport: () => new GoogleDriveTransport("owner@example.test"), action: "create_folder", parameters: { name: "n" } },
  { name: "drive.create_permission", transport: () => new GoogleDriveTransport("owner@example.test"), action: "create_permission", parameters: { file_id: "f1", role: "reader", type: "user", email_address: "a@example.test" } },
  { name: "microsoft_outlook.send_mail", transport: () => new MicrosoftOutlookTransport(), action: "send_mail", parameters: { to: "a@example.test", subject: "s", body: "b" } },
  { name: "slack.notify", transport: () => new SlackTransport(), action: "notify", parameters: { channel: "C1", message: "m" } },
  { name: "discord.notify", transport: () => new DiscordTransport(), action: "notify", parameters: { channel_id: "1", message: "m" } },
  { name: "twilio.notify", transport: () => new TwilioTransport(fixed("ACtest"), fixed("+4790000000")), action: "notify", parameters: { to: "+4790000001", message: "m" } },
  { name: "whatsapp.notify", transport: () => new WhatsAppTransport(fixed("123")), action: "notify", parameters: { to: "+4790000001", message: "m" } },
  { name: "telnyx.notify", transport: () => new TelnyxTransport(fixed("+4790000000")), action: "notify", parameters: { to: "+4790000001", message: "m" } },
  { name: "make.run_scenario", transport: () => new MakeTransport(fixed("https://eu1.make.example.test")), action: "run_scenario", parameters: { scenario_id: "1" } },
  { name: "openai_images.generate_image", transport: () => new OpenAIImagesTransport(), action: "generate_image", parameters: { prompt: "p" } },
  { name: "runway.generate_video", transport: () => new RunwayTransport(), action: "generate_video", parameters: { promptImage: "https://example.test/a.png" } },
  { name: "kling.generate_video", transport: () => new KlingTransport(fixed("access")), action: "generate_video", parameters: { image_url: "https://example.test/a.png" } },
  { name: "google_veo.generate_video", transport: () => new GoogleVeoTransport(), action: "generate_video", parameters: { prompt: "p" } },
  { name: "higgsfield.generate_video", transport: () => new HiggsfieldTransport(fixed("key-id")), action: "generate_video", parameters: { model_path: "m1", prompt: "p" } }
];

beforeEach(() => {
  vi.stubEnv("JARVIS_GOOGLE_CLIENT_ID", "test-client-id");
  vi.stubEnv("JARVIS_GOOGLE_CLIENT_SECRET", ["test", "client", "secret"].join("-"));
  resetGoogleAccessTokenCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetGoogleAccessTokenCache();
});

describe("R1: hver skrivende transport i kartet gir en 5xx på mutasjonen", () => {
  it.each(CASES)("$name", async ({ transport, action, parameters, credential }) => {
    const mutations: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/token")) return json({ access_token: "fake-access-token", expires_in: 3600 });
      if ((init?.method ?? "GET") === "GET") return json({});
      mutations.push(`${init!.method} ${url.pathname}`);
      return json({ message: "unavailable" }, 503);
    });
    let thrown: unknown;
    try {
      await transport().invoke(action, parameters, credential ?? "fake-credential-for-test", { identity });
    } catch (err) {
      thrown = err;
    }
    expect(mutations, "selve mutasjonen skal være sendt nøyaktig én gang").toHaveLength(1);
    expect(mutationServerErrorStatus(thrown)).toBe(503);
  });
});

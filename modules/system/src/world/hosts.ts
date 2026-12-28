/**
 * Kjente leverandørverter i produksjonskoden (skannet fra `apps/api/src`, `modules/<x>/src`, `packages/<x>/src`, voice-/browser-gateway).
 *
 * `vendor` er id-en til FakeWorld-leverandøren som svarer for verten; `null` = kjent ekstern vert uten fake ennå: preloaden BLOKKERER og
 * LOGGER et kall dit, og testen feiler via `world.unexpectedEgress()`. En fake legges til ved å opprette EN fil i `vendors/` og sette
 * `vendor` her (vakt: hosts.guard.test.ts krever at tabellen og de registrerte leverandørene stemmer og at hver produksjonsvert er klassifisert).
 *
 * SYS1a fakes: `model` (OpenAI-kompatibel `/v1/chat/completions`: OpenAI, Kimi, Hermes + lokale URL-er rett mot FakeWorld) og `telegram` (Bot API).
 * SYS2a fakes: `google` (token-utveksling, Gmail- og Calendar-lesing) og `github` (REST-lesing: repo-metadata, pull requests, issues).
 * WP-MC7b: `stripe` (kun refusjonsveien).
 * WP-SYS5: `slack` og `twilio` (kun comms-adapternes sendevei).
 * WP-SYS9: `brave` (kun websøk). Home Assistant er eierens egen enhetsbuss uten ekstern vert (stiprefikset `/ha/`).
 * Resten er planlagt for SYS1b og senere (se docs/runbooks/SYSTEM_FLOWS.md, «Begrensninger»).
 */
export interface KnownHost {
  readonly vendor: string | null;
  readonly source: string;
}

const model = (source: string): KnownHost => ({ vendor: "model", source });
const google = (source: string): KnownHost => ({ vendor: "google", source });
const github = (source: string): KnownHost => ({ vendor: "github", source });
const todo = (source: string): KnownHost => ({ vendor: null, source });

export const VENDOR_HOSTS: Readonly<Record<string, KnownHost>> = {
  // Modeller (packages/provider-adapters; apps/api/src/main.ts adapter-oppsett)
  "api.openai.com": model("OpenAiAdapter /v1/chat/completions"),
  "api.moonshot.ai": model("KimiAdapter /v1/chat/completions"),
  "inference-api.nousresearch.com": model("HermesAdapter /v1/chat/completions"),
  "api.anthropic.com": todo("AnthropicAdapter /v1/messages (SYS1b)"),
  "generativelanguage.googleapis.com": todo("GeminiAdapter/GemmaHostedAdapter :generateContent (SYS1b)"),
  // Meldinger og varsler (modules/tool-gateway live-transports, modules/comms)
  "api.telegram.org": { vendor: "telegram", source: "TelegramTransport + Telegram-poller" },
  "slack.com": { vendor: "slack", source: "comms SlackAdapter (send, slett, history/replies); SlackTransport (notify) bruker samme chat.postMessage" },
  "discord.com": todo("comms adapters"),
  "api.twilio.com": { vendor: "twilio", source: "comms TwilioSmsAdapter (Messages.json); resten er ikke modellert" },
  "api.telnyx.com": todo("comms/sms"),
  "graph.facebook.com": todo("WhatsApp/Meta Graph"),
  "graph.microsoft.com": todo("Microsoft Graph"),
  "login.microsoftonline.com": todo("Microsoft OAuth"),
  // Google (OAuth + tjenester). Fake (SYS2a): token-utveksling, Gmail- og Calendar-lesing; Drive m.fl. på www.googleapis.com er uhåndtert og feiler flyten.
  "www.googleapis.com": google("Calendar events.list (lesing); Drive og resten er ikke modellert"),
  "oauth2.googleapis.com": google("Google OAuth token (refresh_token)"),
  "gmail.googleapis.com": google("Gmail messages.list/get (lesing)"),
  "sheets.googleapis.com": todo("Sheets"),
  "maps.googleapis.com": todo("Maps"),
  "people.googleapis.com": google("People connections.list (lesing); søk og skriving er ikke modellert"),
  "googleads.googleapis.com": todo("Google Ads (growth)"),
  "searchconsole.googleapis.com": todo("Search Console (growth)"),
  "analyticsadmin.googleapis.com": todo("Analytics Admin (growth)"),
  "mybusiness.googleapis.com": todo("Business Profile (growth)"),
  "mybusinessbusinessinformation.googleapis.com": todo("Business Profile info (growth)"),
  "compute.googleapis.com": todo("GCE (infra)"),
  // Utvikling, drift og infrastruktur
  "api.github.com": github("GitHub REST (tool-gateway GithubTransport, knowledge)"),
  "api.vercel.com": todo("Vercel (infra)"),
  "api.cloudflare.com": todo("Cloudflare (infra)"),
  "sentry.io": todo("Sentry (incidents)"),
  "api.linear.app": todo("Linear"),
  "api.notion.com": todo("Notion"),
  "api.trello.com": todo("Trello"),
  "api.todoist.com": todo("Todoist"),
  "api.dropboxapi.com": todo("Dropbox"),
  "content.dropboxapi.com": todo("Dropbox content"),
  "api.hubapi.com": todo("HubSpot (CRM)"),
  "mcp.zapier.com": todo("Zapier MCP"),
  "eu1.make.com": todo("Make"),
  // Finans og betaling
  "api.stripe.com": { vendor: "stripe", source: "StripeTransport (refusjon: POST/GET /v1/refunds; resten er ikke modellert)" },
  "fiken.no": todo("Fiken OAuth"),
  "api.fiken.no": todo("Fiken API"),
  "api.vipps.no": todo("Vipps"),
  "apitest.vipps.no": todo("Vipps test"),
  "api.neonomics.io": todo("Neonomics"),
  "sandbox.neonomics.io": todo("Neonomics sandbox"),
  // Søk, medier og vekst
  "api.tavily.com": todo("Tavily søk"),
  "api.search.brave.com": { vendor: "brave", source: "BraveSearchTransport web_search (nyhetssøk er ikke modellert)" },
  "api.exa.ai": todo("Exa søk"),
  "api.spotify.com": todo("Spotify"),
  "accounts.spotify.com": todo("Spotify OAuth"),
  "api.linkedin.com": todo("LinkedIn"),
  "business-api.tiktok.com": todo("TikTok"),
  "api.dev.runwayml.com": todo("Runway (media)"),
  "api.klingai.com": todo("Kling (media)"),
  "api.higgsfield.ai": todo("Higgsfield (media)"),
  // Tale (voice-gateway; WebSocket, SYS1b)
  "api.deepgram.com": todo("Deepgram STT (voice-gateway)"),
  "api.elevenlabs.io": todo("ElevenLabs TTS (voice-gateway)")
};

/**
 * URL-lignende strenger i produksjonskoden som IKKE er utgående kall (lenker i kanoniske URI-er, dokumentasjonsreferanser, plassholdere
 * og eksempel-/test-verter i kommentarer). Skal ikke vokse for å «skjule» en ekte vert: en ekte vert hører hjemme i `VENDOR_HOSTS`.
 */
export const NON_EGRESS_HOSTS: readonly string[] = [
  "github.com",
  "mail.google.com",
  "drive.google.com",
  "docs.google.com",
  "modelcontextprotocol.io",
  "code.claude.com",
  // dokumentasjonskilder i kapabilitetsrevisjonen for klasse C-adapterne (`modules/tool-gateway/src/class-c-coverage.ts`): lenker i begrunnelsestekster, ingen utgående kall
  "developers.google.com",
  "docs.github.com",
  "docs.slack.dev",
  "vercel.com",
  "jarvis.internal",
  "homeassistant.local",
  "example.com",
  "evil.example",
  // eksempelopprinnelse i dokumentasjonskommentarer for opprinnelsespolicyen i Voice Gateway (`apps/voice-gateway/src/origin-policy.ts`, `server.ts`): ingen utgående kall
  "jarvis.example.test",
  "allowed.test",
  "quarantine.invalid",
  "x.no",
  "www.x.no",
  "vg.no",
  "www.vg.no",
  // XML-navnerommet i Atom-adapteren (`modules/evolution-radar/src/adapters/atom.ts`): en identifikator som sammenlignes, aldri en adresse som hentes
  "www.w3.org"
];

/** host -> leverandør-id for de registrerte leverandørene (sendes til preloaden; alt annet utenfor loopback blokkeres). */
export function routesFor(vendors: readonly { readonly id: string; readonly hosts: readonly string[] }[]): Record<string, string> {
  const routes: Record<string, string> = {};
  for (const vendor of vendors) {
    for (const host of vendor.hosts) {
      if (Object.hasOwn(routes, host)) throw new Error(`world_host_claimed_twice:${host}`);
      routes[host] = vendor.id;
    }
  }
  return routes;
}

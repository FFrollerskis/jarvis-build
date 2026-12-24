import type { ConnectorManifest } from "../manifest.ts";
import { CLOUDFLARE_MANIFEST } from "./cloudflare.ts";
import { GITHUB_MANIFEST } from "./github.ts";
import { STRIPE_MANIFEST } from "./stripe.ts";

export { CLOUDFLARE_MANIFEST, GITHUB_MANIFEST, STRIPE_MANIFEST };
export { SKELETON_BASELINE_FROZEN } from "./skeleton-frozen.ts";

/**
 * WP-I (D-472): de håndskrevne (`full`) manifestene. De tre REFERANSECONNECTORENE (GitHub, Cloudflare fra WP-E1, Stripe fra WP-F1) viser mønsteret; alle andre registeroppføringer har et avledet `skeleton`
 * (`deriveSkeletonManifests`). En ny connector legger sitt fulle manifest til HER (CI-vakten feiler om en manifestfil i denne mappen mangler i listen) og i `modules/tool-gateway/src/connector-registry.ts`.
 */
export const FULL_MANIFESTS: readonly ConnectorManifest[] = [GITHUB_MANIFEST, CLOUDFLARE_MANIFEST, STRIPE_MANIFEST];

/**
 * SKELETON-BASELINEN (review M5): de BYGDE registeroppføringene (kategori ikke backlog) som i dag bare har et avledet `skeleton` og ikke et fullt manifest. Et skeleton avledes automatisk for hver registeroppføring,
 * så «ingen manifest» kan aldri oppstå - derfor kunne vakten ikke fange at en NY connector ble lagt til uten et gjennomgått manifest. Baselinen gjør det til en bevisst handling (samme idé som baselinen i D-396-vakten):
 *  - en NY bygd registeroppføring må få et FULLT manifest (legg det til i `FULL_MANIFESTS`). Å legge id-en til HER er ikke lenger en utvei (WP-I2a): `skeleton_baseline_grew` feiler når en id ikke står i den frosne kopien
 *    (`./skeleton-frozen.ts`), og den kopien er låst av en pinne i `test/guard.test.ts` og kan bare utvides med en navngitt D-beslutning;
 *  - baselinen kan bare krympe: når en connector får et fullt manifest, SKAL den fjernes herfra (ellers feiler vakten), og en oppføring som ikke lenger finnes i registeret eller er backlog feiler også.
 * Backlog-oppføringer (ikke bygget) trenger ingen oppføring; i det øyeblikket de bygges (kategori endres) må de få et fullt manifest (baselinen er frosset).
 * Arbeidslisten for å tømme baselinen er `unknown_fields_by_connector` i vaktens rapport.
 */
export const SKELETON_BASELINE: readonly string[] = [
  "anthropic", "brave_search", "discord", "dropbox", "exa", "fiken", "gemini", "gmail", "google_calendar", "google_drive", "google_maps", "google_places", "google_routes", "google_sheets", "google_veo", "grafana",
  "higgsfield", "home_assistant", "hubspot", "jira", "kling", "linear", "make", "microsoft_outlook", "n8n", "neonomics", "notion", "onedrive", "openai", "openai_images", "pipedrive", "playwright", "prometheus",
  "runway", "sentry", "slack", "spotify", "tavily", "telegram", "telnyx", "todoist", "trello", "twilio", "vercel", "vipps", "wallester", "whatsapp", "zapier"
];

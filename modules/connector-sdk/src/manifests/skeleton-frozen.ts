/**
 * FROSSET ØVRE GRENSE for skeleton-baselinen (WP-I2a, vakt 3a; runbook WPI2_CONNECTOR_SDK_COMPLETION).
 *
 * `SKELETON_BASELINE` (`./index.ts`) er de BYGDE registeroppføringene som i dag bare har et avledet skeleton. Den skal bare krympe, men før var det en ren konvensjon: å legge en id til gjorde
 * `built_connector_unreviewed` grønn uten at noe stoppet det. Denne filen er en committet KOPI av id-ene slik de sto da konvensjonen ble gjort håndhevet. Vakten (`skeleton_baseline_grew`) feiler når baselinen
 * inneholder en id som ikke står her, så en NY connector kan ikke lenger snike seg inn som «bare skeleton»: den må ha et fullt manifest (`FULL_MANIFESTS`).
 *
 * Regler for denne filen:
 *  - Den skal ALDRI vokse. En id som får et fullt manifest fjernes fra `SKELETON_BASELINE`; den kan stå igjen her (listen er en øvre grense, ikke en speiling) eller fjernes herfra også.
 *  - Å legge en id til her krever en NAVNGITT D-beslutning (ADR-001 §2.1: eieren navngir regelen som endres) og en bevisst endring av pinnen i `test/guard.test.ts` (antall og sha256 over de sorterte id-ene).
 *    Pinnen er det som gjør at «legg den til begge steder» ikke går stille.
 *  - Filen er en ren konstant uten logikk og uten import.
 */
export const SKELETON_BASELINE_FROZEN: readonly string[] = [
  "anthropic", "brave_search", "discord", "dropbox", "exa", "fiken", "gemini", "gmail", "google_calendar", "google_drive", "google_maps", "google_places", "google_routes", "google_sheets", "google_veo", "grafana",
  "higgsfield", "home_assistant", "hubspot", "jira", "kling", "linear", "make", "microsoft_outlook", "n8n", "neonomics", "notion", "onedrive", "openai", "openai_images", "pipedrive", "playwright", "prometheus",
  "runway", "sentry", "slack", "spotify", "tavily", "telegram", "telnyx", "todoist", "trello", "twilio", "vercel", "vipps", "wallester", "whatsapp", "zapier"
];

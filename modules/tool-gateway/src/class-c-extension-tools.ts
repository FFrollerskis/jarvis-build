import { z } from "zod";
import type { JsonValue } from "@jarvis/contracts";
import { CLASS_C_PIPELINE_FLAG, parseClassCMode } from "./class-c-pipeline.ts";
import type { ToolDefinition, ToolTransport } from "./gateway.ts";
import { GITHUB_NUMERIC_ID_PATTERN } from "./url-safety.ts";

/**
 * WP-AUTH2b (D-41 / D-64): NYE verktøy som klasse C-adapterne trenger - lesehandlinger som gir en ekte readback, og handlinger som gjør en rollback-plan utførbar i stedet for en manuell prosedyre.
 * De er `DORMANT`: ingen kjører med flagget AV, og registeret er da IDENTISK med main (differensialtestene `wph1-flag-off-selection-baseline` og `wph2-flag-off-main-parity` er uendret).
 *
 * REGISTRERING (ingen krok i `main.ts`/`worker-main.ts`, som er hotspots): `firstWaveTools()` legger disse til på SLUTTEN av listen (før `additionalTools`) KUN når `classCExtensionsEnabled()` er sann - dvs. når
 * `JARVIS_CLASS_C_PIPELINE` er `observe` eller `enforce` (ukjent verdi = `off`, samme tolkning som `createClassCWiring`). API og worker kaller begge `firstWaveTools()` og leser samme miljøvariabel, så de får samme sett (API/worker-parity).
 * En test kan overstyre med `firstWaveTools(..., { classCExtensions: true|false })`.
 *
 * Verktøyene står IKKE i `CHAT_ACT_TIER`/`CHAT_READ_TIER`: chatten får dem ikke uten en egen eier-beslutning (fail-lukket). De er åpne for de øvrige veiene (eierruter, delegerte jobber) etter vanlig policy og kapabilitetsklasse.
 *
 *   - `github.get_issue_comment` (klasse A): `GET /repos/{eier}/{repo}/issues/comments/{id}`. Returnerer KUN id, issue-nummer, lenke og avtrykk av teksten (`{sha256_12, length}`), ALDRI selve kommentarteksten
 *     (innhold leses aldri tilbake til bevis). En fullverdig lesing av kommentarer (`list_issue_comments`) er en egen, utsatt kapabilitet (DEFERRED, se runbooken).
 *   - `drive.untrash` (klasse C): `PATCH /drive/v3/files/{id}` med `{"trashed": false}` (samme kall som `trash`, motsatt verdi). Gjør `drive.trash` reverserbar: rollback-planen for `trash` er et ferdig kall mot denne handlingen.
 */
export function classCExtensionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return parseClassCMode(env[CLASS_C_PIPELINE_FLAG]).mode !== "off";
}

const record = (shape: z.ZodRawShape) => z.object(shape).strict() as unknown as z.ZodType<Record<string, JsonValue>>;

/** Nøklene (`tool_id.action`) til verktøyene i dette settet (brukes av vakter og runbook-test). */
export const CLASS_C_EXTENSION_TOOL_KEYS: readonly string[] = ["github.get_issue_comment", "drive.untrash"];

export function classCExtensionTools(transport: (key: string) => ToolTransport): ToolDefinition[] {
  return [
    {
      tool_id: "github", action: "get_issue_comment", description: "Les én issue-/PR-kommentar (id, issue-nummer, lenke og avtrykk av teksten; aldri selve teksten) - readback for comment_on_issue",
      input_schema: record({ repo: z.string(), comment_id: z.string().regex(GITHUB_NUMERIC_ID_PATTERN) }), capability_class: "A",
      scopes: ["repo:read"], reversible: true, rollback_procedure: "ingen (lesing)",
      idempotent_external: true, timeout_ms: 10_000, rate_limit_per_minute: 60,
      credential_ref: "JARVIS_GITHUB_TOKEN", output_trust: "untrusted", transport: transport("github")
    },
    {
      tool_id: "drive", action: "untrash", description: "Gjenopprett en Drive-fil/mappe fra papirkurven (trashed=false; valgfri expected_head_revision_id-precondition)",
      input_schema: record({ file_id: z.string(), expected_head_revision_id: z.string().optional() }),
      capability_class: "C", scopes: ["drive.write"], reversible: true,
      rollback_procedure: "legg filen tilbake i papirkurven (drive.trash)", idempotent_external: true,
      timeout_ms: 10_000, rate_limit_per_minute: 30, credential_ref: "JARVIS_GOOGLE_TOKEN",
      output_trust: "internal", transport: transport("drive"), preflight_action: "get_metadata"
    }
  ];
}

/**
 * Parametre som uttrykker MOTTAKER/MÅL/BELØP (for visning + eksplisitt binding; hele parameter-settet hashes uansett). Egen fil (WP-SECFIX1) så både `confirmation-store.ts` og `bound-call-detail.ts` bruker NØYAKTIG de samme listene
 * uten en importsyklus.
 */
export const CARD_RECIPIENT_KEYS: readonly string[] = ["to", "recipient", "recipients", "channel", "channel_id", "chat_id", "phone", "number"];
export const CARD_TARGET_KEYS: readonly string[] = ["repo", "spreadsheet_id", "document_id", "file_id", "folder_id", "url", "base_url", "workflow_id", "scenario_id", "container", "instance", "card_id", "payment_id", "issue_number", "pr_number"];
export const CARD_AMOUNT_KEYS: readonly string[] = ["amount", "amount_ore", "amount_minor", "value", "limit_ore"];

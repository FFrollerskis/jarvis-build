import type { IdentityContext, VaultV2Mode } from "@jarvis/contracts";
import { clipUtf16Safe } from "@jarvis/core";
import { FinanceAlertChannelNotConfiguredError, type FinanceAlertNotifier } from "@jarvis/finance";
import type { ToolGateway } from "@jarvis/tool-gateway";

/** Utfallene `telegram.notify` gir når kanalen mangler oppsett, og hemmeligheten hvert av dem leste (begge gis før noe sendes). */
const CHANNEL_SECRET_BY_REASON: ReadonlyMap<string, string> = new Map([
  ["credential_unavailable", "JARVIS_TELEGRAM_TOKEN"],
  ["tool_failed:telegram_chat_id_not_configured", "JARVIS_TELEGRAM_CHAT_ID"]
]);

/**
 * Finansavstemmingens varsel til EIEREN (WP-F1): eierens Telegram via ToolGateway (policy, kill switch, frys og revisjon gjelder). Et nektet eller feilet kall KASTER, slik at tjenesten aldri regner
 * varselet som sendt (det blir stående til neste kjøring). Sveipet leverer varselet utenfor org-konteksten, fordi det bærer eierens identitet. `identity` er en funksjon: identiteten bygges senere
 * i oppstarten enn tjenesten. «Ikke satt opp» meldes kun når kilden SVARTE at hemmeligheten mangler: et hvelv som ikke svarer gir de samme utfallene og er en vanlig feil.
 * Med org-hvelvet i `enforce` (`vaultMode`, fra komposisjonen) kan `credential_unavailable` være et AVSLAG (registrert ref nektet eller uleselig) som `secretPresence`
 * ikke ser (den måler bare den eldre leseren): da er det alltid en vanlig feil, aldri «ikke satt opp».
 */
export function financeAlertNotifier(
  gateway: Pick<ToolGateway, "execute" | "secretPresence">, identity: () => IdentityContext, vaultMode: VaultV2Mode
): FinanceAlertNotifier {
  return {
    async notify({ run_id, text }) {
      const sent = await gateway.execute({
        identity: identity(), tool_id: "telegram", action: "notify", parameters: { message: clipUtf16Safe(text, 3900) }, idempotency_key: `finance-reconcile:${run_id}`
      });
      if (sent.ok) return;
      const secret = CHANNEL_SECRET_BY_REASON.get(sent.reason);
      // Hvelv-oppslaget gjelder KUN gatewayens credential (`credential_unavailable`); chat-id-en leser transporten selv fra den eldre leseren, så der måler `secretPresence` sant.
      const possiblyDenied = vaultMode === "enforce" && sent.reason === "credential_unavailable";
      if (secret !== undefined && !possiblyDenied && (await gateway.secretPresence(secret)) === false) throw new FinanceAlertChannelNotConfiguredError(`notify_not_configured:${sent.reason}`);
      throw new Error(`notify_failed:${sent.reason}`);
    }
  };
}

import type { IdentityContext } from "@jarvis/contracts";
import { clipUtf16Safe } from "@jarvis/core";
import type { FinanceAlertNotifier } from "@jarvis/finance";
import type { ToolGateway } from "@jarvis/tool-gateway";

/**
 * Finansavstemmingens varsel til EIEREN (WP-F1): eierens Telegram via ToolGateway (policy, kill switch, frys og revisjon gjelder). Et nektet eller feilet kall KASTER, slik at tjenesten aldri regner
 * varselet som sendt (det blir stående til neste kjøring). Sveipet leverer varselet utenfor org-konteksten, fordi det bærer eierens identitet. `identity` er en funksjon: identiteten bygges senere
 * i oppstarten enn tjenesten.
 */
export function financeAlertNotifier(gateway: Pick<ToolGateway, "execute">, identity: () => IdentityContext): FinanceAlertNotifier {
  return {
    async notify({ run_id, text }) {
      const sent = await gateway.execute({
        identity: identity(), tool_id: "telegram", action: "notify", parameters: { message: clipUtf16Safe(text, 3900) }, idempotency_key: `finance-reconcile:${run_id}`
      });
      if (!sent.ok) throw new Error(`notify_failed:${sent.reason}`);
    }
  };
}

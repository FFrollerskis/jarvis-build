import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { RetrievalGuard } from "../isolation/retrieval-guard.ts";
import { MessageStore, type StoredMessage } from "./message-store.ts";

export interface ConversationContext {
  history: StoredMessage[];
  open_tasks: Array<{ task_id: string; goal: string; status: string }>;
}

/** WP-MC8b: valgfrie avhengigheter. Utelatt `guard` = standardvakten (konsoll + revisjonsrad) på samme pool. */
export interface ContextBuilderOptions {
  guard?: RetrievalGuard;
}

/**
 * Context Builder v1 (fase 3-avgrensning): sesjonshistorikk + strukturerte
 * oppslag under tenant-RLS. Space-autorisasjonen er validert av
 * IdentityService før konteksten bygges; hybridminne kommer i fase 4.
 */
export class ContextBuilder {
  private readonly messages: MessageStore;
  private readonly guard: RetrievalGuard;

  constructor(
    private readonly pool: pg.Pool,
    options: ContextBuilderOptions = {}
  ) {
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
    // `MessageStore.history` er bevisst IKKE koblet til vakten: dens SQL-tekst og spørringsrekkefølge er pinnet som flagg-AV-paritet mot main (`wpn1-message-store-sql.test.ts`), og raden bærer ingen tenant-kolonne.
    // Registrert som `RLS_ONLY` (PARTIAL) i `config/security/retrieval-register.json`, med forslag om å oppdatere det pinnede grunnlaget.
    this.messages = new MessageStore(pool);
  }

  async build(identity: IdentityContext, historyLimit = 20): Promise<ConversationContext> {
    const history = await this.messages.history(identity, historyLimit);
    // WP-MC8b (DA2): oppgavespørringen har ingen eksplisitt tenant-betingelse (kun RLS). `tenant_id` hentes med, hver rad valideres FØR retur (fail-closed), og kolonnen fjernes igjen (uendret radform).
    const openTasks = await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      client.query(
        `SELECT task_id, tenant_id, goal, status FROM tasks
         WHERE status IN ('created', 'running') ORDER BY created_at DESC LIMIT 10`
      )
    );
    const own = this.guard.admit(openTasks.rows as Array<ConversationContext["open_tasks"][number] & { tenant_id: string }>, {
      entry: "core:ContextBuilder.build#open_tasks",
      tenantId: identity.tenant_id,
      actorPersonId: identity.person_id,
      sessionId: identity.session_id
    });
    return {
      history,
      open_tasks: own.map((row) => ({ task_id: row.task_id, goal: row.goal, status: row.status }))
    };
  }
}

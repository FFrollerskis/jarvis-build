import type pg from "pg";

/**
 * WP-MC9 del a, fiksrunde 1 (F3, F5): en REN pool-fake uten database for fan-out-sveipene. Den svarer på nøyaktig det `listAllTenantIds` og `withTenantTransaction` trenger (tenantkatalogen, `BEGIN`, `set_config`, `COMMIT`)
 * og på romlistingen (`listTenantMemorySpaces`: `SELECT DISTINCT space FROM memory_spaces`), slik at en test kan styre hva et sveip ser uten at noe annet enn sveipets egen kode kjører. Kun testhjelper.
 */
export interface FakeTenantPool {
  readonly pool: pg.Pool;
  /** Tenantene romlistingen ble kjørt for, i rekkefølge (en tenant hvis kropp aldri nådde romlistingen står ikke her). */
  readonly listed: string[];
}

export interface FakeTenantPoolOptions {
  /** Katalogen `jarvis_list_*_tenant_ids` gir (standard `t-a` og `t-b`). */
  readonly tenants?: readonly string[];
  /** Romlistingen per tenant: en liste gir disse spacene, en feil gjør at selve romlistingen feiler for tenanten (standard: ingen spaces). */
  readonly spaces?: (tenantId: string) => readonly string[] | Error;
}

export function fakeTenantPool(options: FakeTenantPoolOptions = {}): FakeTenantPool {
  const listed: string[] = [];
  const tenants = options.tenants ?? ["t-a", "t-b"];
  const spaces = options.spaces ?? ((): readonly string[] => []);
  const client = (): unknown => ({
    query: async (text: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
      if (text.includes("FROM memory_spaces")) {
        const tenant = String(params?.[0]);
        listed.push(tenant);
        const answer = spaces(tenant);
        if (answer instanceof Error) throw answer;
        return { rows: answer.map((space) => ({ space })) };
      }
      return { rows: [] };
    },
    release: (): void => undefined
  });
  const pool = {
    query: async (): Promise<{ rows: Array<{ tenant_id: string }> }> => ({ rows: tenants.map((tenant_id) => ({ tenant_id })) }),
    connect: async (): Promise<unknown> => client()
  };
  return { pool: pool as unknown as pg.Pool, listed };
}

/** En pool som aldri skal røres: ethvert oppslag på den (`query`, `connect`, ...) noteres og kaster. Viser at et sveip stoppet FØR det leste noe. */
export function untouchablePool(): { readonly pool: pg.Pool; readonly touched: string[] } {
  const touched: string[] = [];
  const pool = new Proxy(
    {},
    {
      get(_target, prop): () => never {
        touched.push(String(prop));
        return (): never => {
          throw new Error(`pool_touched:${String(prop)}`);
        };
      }
    }
  );
  return { pool: pool as unknown as pg.Pool, touched };
}

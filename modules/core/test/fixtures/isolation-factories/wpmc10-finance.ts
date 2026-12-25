import type { RowFactory } from "@jarvis/core/testing";

/** WP-MC10 (migrasjon 178): `finance_budgets` mot den STRENGE databasen (alle CHECK/FK/triggere på; hver rad er et nytt budsjett med versjon 1). */
export const strict: Record<string, RowFactory> = {
  finance_budgets: async (a) => {
    await a.seedParent("tenants", { tenant_id: a.tenant, name: `Tenant ${a.tenant}`, kind: "business" });
    return {
      tenant_id: a.tenant, budget_id: `iso-${a.seq}`, version: 1, period: "month", currency: "NOK", hard_limit_minor: 1, status: "active", created_by: "system:iso"
    };
  }
};

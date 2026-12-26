import { describe, expect, it } from "vitest";
import type { HealthCheck } from "@jarvis/watchdog";
import { AUDIT_CHAIN_FIRST_ROUND_DEADLINE_MS, registerAfterFirstRound, type AuditChainWiring } from "../src/audit-chain-wiring.ts";

/**
 * WP-MC13b: vakthundsjekken for revisjonskjeden registreres etter første runde, og senest etter en frist (en hengt runde skal synes).
 */
const check: HealthCheck = { name: "audit_chain", runbook: "x", run: async () => ({ ok: true, severity: "info", message: "" }) };
const wiring = (begin: () => Promise<void>): AuditChainWiring => ({ monitor: { begin } as unknown as AuditChainWiring["monitor"], check });

describe("registrering av revisjonssjekken", () => {
  it("registreres når første runde er ferdig", async () => {
    let finish: () => void = () => undefined;
    const registered: HealthCheck[] = [];
    const done = registerAfterFirstRound(wiring(() => new Promise<void>((resolve) => { finish = resolve; })), (c) => registered.push(c), 60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(registered).toEqual([]);
    finish();
    await done;
    expect(registered).toEqual([check]);
  });

  it("registreres likevel etter fristen når første runde henger", async () => {
    const registered: HealthCheck[] = [];
    await registerAfterFirstRound(wiring(() => new Promise<void>(() => undefined)), (c) => registered.push(c), 30);
    expect(registered).toEqual([check]);
    expect(AUDIT_CHAIN_FIRST_ROUND_DEADLINE_MS).toBe(60_000);
  });
});

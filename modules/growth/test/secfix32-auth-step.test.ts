import { describe, expect, it } from "vitest";
import { isFromNonMutatingCall } from "@jarvis/tool-gateway";
import { GrowthWriteTransportBase, type Auth, type OpSpec } from "../src/write/tool-factory.ts";

/** WP-SECFIX32: skrivetransportene autentiserer (token, developer-token, secrets) før noe leses eller skrives. En feil der er aldri et ukjent utfall. */
class BrokenAuth extends GrowthWriteTransportBase {
  protected readonly label = "probe";
  protected readonly ops: ReadonlyMap<string, OpSpec> = new Map([["pause", { action: "pause", description: "test", shape: {}, risk: "C", targetParam: "id", stateAction: "state", scopes: [], post: () => true } satisfies OpSpec]]);
  applied = 0;

  constructor() {
    super({});
  }

  protected async authenticate(): Promise<Auth> {
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  }

  protected async readState(): Promise<null> {
    return null;
  }

  protected async applyWrite(): Promise<Record<string, never>> {
    this.applied += 1;
    return {};
  }
}

describe("WP-SECFIX32: growth-skriving", () => {
  it("en feil i innloggingen merkes som før skrivingen, og ingenting skrives", async () => {
    const transport = new BrokenAuth();
    const err = await transport.invoke("pause", { id: "1" }, "test").then(() => undefined, (e: unknown) => e);
    expect(isFromNonMutatingCall(err)).toBe(true);
    expect(transport.applied).toBe(0);
  });
});

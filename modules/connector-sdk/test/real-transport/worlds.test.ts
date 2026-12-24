import { describe, expect, it } from "vitest";
import { createCloudflareWorld, createGithubWorld, type GithubWorld, type ProviderWorld, type WorldRequest } from "../../src/testing.ts";

/**
 * WP-I2a: de to falske leverandørene slik broen møter dem. Hver verden eier sin egen tilstand, og her prøves det hver av dem lover ut fra det transportene forutsetter: tilstandsskiftene, avvisningene, tellerne (`effects`) og
 * `snapshot()` som rollback-sjekken sammenligner. Ren funksjon: ingen database, ingen gateway og ingen nettverk (verdenen kalles direkte).
 */

interface Reply { readonly status: number; readonly body: Record<string, unknown> }
type Send = (method: string, path: string, options?: { query?: string; body?: unknown }) => Promise<Reply>;

/** En avsender mot én verden: bygger forespørselen slik broen gjør (kropp som tekst og parset), og parser svaret. */
function senderTo(world: ProviderWorld): Send {
  let seq = 0;
  return async (method, path, options = {}) => {
    seq += 1;
    const request: WorldRequest = {
      seq, method, path, query: options.query ?? "", headers: {}, originalHost: null,
      bodyText: options.body === undefined ? "" : JSON.stringify(options.body), json: options.body
    };
    const response = await world.handle(request);
    if (response === undefined) throw new Error(`verdenen kjenner ikke forespørselen: ${method} ${path}`);
    return { status: response.status, body: response.body === undefined || response.body === "" ? {} : (JSON.parse(response.body) as Record<string, unknown>) };
  };
}

interface PullView { number: number; state: string; merged: boolean; merge_commit_sha: string | null; reviewers: string[] }
const pullsOf = (world: ProviderWorld): PullView[] => (world.snapshot() as unknown as { pulls: PullView[] }).pulls;
const pullOf = (world: ProviderWorld, number: string): PullView | undefined => pullsOf(world).find((p) => p.number === Number(number));
const repoPath = (world: GithubWorld, rest: string): string => `/repos/${world.fixtures.repo}${rest}`;

describe("den falske GitHub-leverandøren: tilstandsskiftene transporten forutsetter", () => {
  it("en merget PR er lukket og merget (i svarene og i `snapshot()`), merge-commit er satt, og handlingen telles som nøyaktig én effekt", async () => {
    const world = createGithubWorld();
    const send = senderTo(world);
    const n = world.fixtures.mergeable_pr_number;
    const before = await send("GET", repoPath(world, `/pulls/${n}`));
    expect(before.body["state"]).toBe("open");
    expect(before.body["merged"]).toBe(false);
    expect(pullOf(world, n)).toMatchObject({ state: "open", merged: false, merge_commit_sha: null });

    const merge = await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} });
    expect(merge.status).toBe(200);
    expect(merge.body["merged"]).toBe(true);
    expect(typeof merge.body["sha"]).toBe("string");

    const after = await send("GET", repoPath(world, `/pulls/${n}`));
    expect(after.body["state"]).toBe("closed");
    expect(after.body["merged"]).toBe(true);
    expect(after.body["merge_commit_sha"]).toBe(merge.body["sha"]);
    expect(pullOf(world, n)).toMatchObject({ state: "closed", merged: true, merge_commit_sha: merge.body["sha"] });
    expect(world.effects("github.merge_pr")).toBe(1);
    expect(world.effects()).toBe(1);
  });

  it("en PR som allerede er merget kan ikke merges igjen: avvist uten ny effekt, og merge-commit endres ikke", async () => {
    const world = createGithubWorld();
    const send = senderTo(world);
    const n = world.fixtures.mergeable_pr_number;
    const first = await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} });
    expect(first.status).toBe(200);
    const again = await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} });
    expect(again.status).toBe(405);
    expect(world.effects("github.merge_pr")).toBe(1);
    expect(pullOf(world, n)?.merge_commit_sha).toBe(first.body["sha"]);
  });

  it("en lukket PR som ikke er merget kan heller ikke merges", async () => {
    const world = createGithubWorld();
    const send = senderTo(world);
    const n = world.fixtures.pr_number;
    expect((await send("PATCH", repoPath(world, `/pulls/${n}`), { body: { state: "closed" } })).status).toBe(200);
    expect((await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} })).status).toBe(405);
    expect(world.effects("github.merge_pr")).toBe(0);
    expect(pullOf(world, n)).toMatchObject({ state: "closed", merged: false });
  });

  it("reviewere som er forespurt står i `snapshot()` (rollback-sjekken sammenligner den), og en gjentatt forespørsel er en ny effekt men ingen ny tilstand", async () => {
    const world = createGithubWorld();
    const send = senderTo(world);
    const n = world.fixtures.pr_number;
    const reviewer = "sample-reviewer";
    expect(pullOf(world, n)?.reviewers).toEqual([]);
    expect(JSON.stringify(world.snapshot())).not.toContain(reviewer);

    const first = await send("POST", repoPath(world, `/pulls/${n}/requested_reviewers`), { body: { reviewers: [reviewer] } });
    expect(first.status).toBe(201);
    expect(first.body["requested_reviewers"]).toEqual([{ login: reviewer }]);
    expect(pullOf(world, n)?.reviewers).toEqual([reviewer]);
    expect(JSON.stringify(world.snapshot())).toContain(reviewer);

    const stateAfterFirst = JSON.stringify(world.snapshot());
    await send("POST", repoPath(world, `/pulls/${n}/requested_reviewers`), { body: { reviewers: [reviewer] } });
    expect(JSON.stringify(world.snapshot())).toBe(stateAfterFirst);
    expect(world.effects("github.request_reviewers")).toBe(2);
  });

  it("`provision` gjenåpner den merget eksempel-PR-en og gjenskaper den slettede branchen (og rører ikke noe annet), `resetToBaseline` gir grunntilstanden", async () => {
    const world = createGithubWorld();
    const send = senderTo(world);
    const baseline = JSON.stringify(world.snapshot());
    const n = world.fixtures.mergeable_pr_number;
    const doomed = encodeURIComponent(world.fixtures.doomed_branch);

    await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} });
    expect((await send("DELETE", repoPath(world, `/git/refs/heads/${doomed}`))).status).toBe(204);
    expect((await send("GET", repoPath(world, `/git/refs/heads/${doomed}`))).status).toBe(404);
    const consumed = JSON.stringify(world.snapshot());
    expect(consumed).not.toBe(baseline);

    world.provision();
    expect(pullOf(world, n)).toMatchObject({ state: "open", merged: false, merge_commit_sha: null });
    expect((await send("GET", repoPath(world, `/git/refs/heads/${doomed}`))).status).toBe(200);
    expect(world.effects("github.merge_pr")).toBe(1);
    expect(world.effects("github.delete_branch")).toBe(1);

    await send("PUT", repoPath(world, `/pulls/${n}/merge`), { body: {} });
    world.resetToBaseline();
    expect(JSON.stringify(world.snapshot())).toBe(baseline);
    expect(world.effects("github.merge_pr")).toBe(2);
  });
});

describe("den falske Cloudflare-leverandøren: avvisningene transporten forutsetter", () => {
  const BASE = "/client/v4";
  const dnsOf = (world: ProviderWorld): Array<{ type: string; name: string; content: string }> => (world.snapshot() as unknown as { dns: Array<{ type: string; name: string; content: string }> }).dns;
  const codesOf = (reply: Reply): number[] => (reply.body["errors"] as Array<{ code: number }>).map((e) => e.code);

  it("en DNS-post med samme type, navn og innhold som en eksisterende avvises uten effekt; ny innhold opprettes én gang, og en gjentakelse avvises", async () => {
    const world = createCloudflareWorld();
    const send = senderTo(world);
    const path = `${BASE}/zones/${world.fixtures.zone_id}/dns_records`;
    const existing = { type: "A", name: `host.${world.fixtures.zone_name}`, content: "192.0.2.10", ttl: 300 };
    const baselineCount = dnsOf(world).length;

    const duplicate = await send("POST", path, { body: existing });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body["success"]).toBe(false);
    expect(codesOf(duplicate)).toEqual([9006]);
    expect(world.effects("cloudflare.create_dns_record")).toBe(0);
    expect(dnsOf(world)).toHaveLength(baselineCount);

    const fresh = { ...existing, content: "192.0.2.77" };
    const created = await send("POST", path, { body: fresh });
    expect(created.status).toBe(200);
    expect(created.body["success"]).toBe(true);
    expect(world.effects("cloudflare.create_dns_record")).toBe(1);
    expect(dnsOf(world)).toHaveLength(baselineCount + 1);

    const repeated = await send("POST", path, { body: fresh });
    expect(repeated.status).toBe(400);
    expect(codesOf(repeated)).toEqual([9006]);
    expect(world.effects("cloudflare.create_dns_record")).toBe(1);
    expect(dnsOf(world)).toHaveLength(baselineCount + 1);
  });

  it("revisjonsloggen krever både `since` og `before`: mangler en av dem, er forespørselen ugyldig; med begge får den svar", async () => {
    const world = createCloudflareWorld();
    const send = senderTo(world);
    const path = `${BASE}/accounts/${world.fixtures.account_id}/logs/audit`;
    for (const query of ["", "since=2026-01-01T00:00:00Z", "before=2026-01-02T00:00:00Z"]) {
      const reply = await send("GET", path, { query });
      expect(reply.status, `query «${query}»`).toBe(400);
      expect(codesOf(reply)).toEqual([9005]);
    }
    const both = await send("GET", path, { query: "since=2026-01-01T00:00:00Z&before=2026-01-02T00:00:00Z" });
    expect(both.status).toBe(200);
    expect(both.body["success"]).toBe(true);
    expect(Array.isArray(both.body["result"])).toBe(true);
  });

  it("leserutene endrer ingenting og teller ikke som effekt", async () => {
    const world = createCloudflareWorld();
    const send = senderTo(world);
    const before = JSON.stringify(world.snapshot());
    expect((await send("GET", `${BASE}/zones/${world.fixtures.zone_id}`)).status).toBe(200);
    expect((await send("GET", `${BASE}/zones/${world.fixtures.zone_id}/dns_records`)).status).toBe(200);
    expect((await send("GET", `${BASE}/user/tokens/verify`)).status).toBe(200);
    expect(JSON.stringify(world.snapshot())).toBe(before);
    expect(world.effects()).toBe(0);
  });
});

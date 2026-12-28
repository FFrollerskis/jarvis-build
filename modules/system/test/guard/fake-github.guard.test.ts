import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * GitHub-fakens kontrakt (SYS2a): formen er den GithubTransport i modules/tool-gateway/src/live-transports.ts sender og leser (repo-metadata, pull request-liste, enkelt-PR, issues),
 * og ALT annet er uhåndtert (404 + uventet utgående trafikk). Autorisasjonsheaderen er maskert av FakeWorld før leverandøren ser den: fakes krever kun at den er til stede.
 * Verdiene her er komponert i testen og ligner ikke en ekte leverandør-nøkkel. Hva som er bekreftet mot GitHubs dokumentasjon og hva som ikke er, står i github.ts.
 */
let world: FakeWorld;
let vendors: WorldVendors;

const HOST = "api.github.com";
const SLUG = "sys-fake-org/sys-fake-repo";

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
/** `unexpectedEgress()` er kumulativt for hele filen: de håndterte rutene måler kun det de selv la til. */
let egressBefore = 0;
beforeEach(() => {
  egressBefore = world.unexpectedEgress().length;
  vendors.github.reset();
  vendors.github.setRepo(SLUG, {
    description: "syntetisk repo",
    pulls: [
      { number: 7, title: "Åpen PR en", headRef: "feature/en" },
      { number: 8, title: "Utkast", headRef: "feature/to", draft: true },
      { number: 3, title: "Lukket PR", headRef: "fix/tre", state: "closed", merged: true, mergeable: true, mergeableState: "clean" }
    ],
    issues: [
      { number: 11, title: "Feil i oppstart" },
      { number: 7, title: "Åpen PR en", isPull: true }
    ]
  });
});

const call = (path: string, init: { method?: string; auth?: boolean; userAgent?: string; host?: string } = {}) =>
  fetch(`${world.url}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "x-sys-original-host": init.host ?? HOST,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": init.userAgent ?? "jarvis",
      ...(init.auth === false ? {} : { authorization: "Bearer composed-at-runtime" })
    }
  });

describe("GitHub-fake: pull requests", () => {
  it("lister åpne PR-er som standard, med feltene transporten leser, og teller kallet med headerne klienten sendte", async () => {
    const res = await call(`/repos/${SLUG}/pulls?state=open&per_page=50`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.map((p) => p["number"])).toEqual([7, 8]);
    expect(body[0]).toMatchObject({ number: 7, title: "Åpen PR en", state: "open", draft: false, head: { ref: "feature/en" }, base: { ref: "main" }, html_url: `https://github.com/${SLUG}/pull/7` });
    expect(typeof (body[0]?.["head"] as { sha: string }).sha).toBe("string");
    expect(body[0], "listeelementene har ikke de detaljerte feltene (NOT VERIFIED mot GitHub)").not.toHaveProperty("mergeable");
    expect(vendors.github.requests).toEqual([
      { seq: expect.any(Number), repo: SLUG, route: "pulls", query: "state=open&per_page=50", accept: "application/vnd.github+json", apiVersion: "2022-11-28", userAgent: "jarvis", authorizationPresent: true }
    ]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("filtrerer på state (open/closed/all, standard open), og avviser en ukjent state med 422", async () => {
    const numbers = async (query: string) => ((await (await call(`/repos/${SLUG}/pulls${query}`)).json()) as Array<{ number: number }>).map((p) => p.number);
    expect(await numbers("")).toEqual([7, 8]);
    expect(await numbers("?state=closed")).toEqual([3]);
    expect(await numbers("?state=all")).toEqual([7, 8, 3]);
    const bad = await call(`/repos/${SLUG}/pulls?state=draft`);
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { message: string }).message).toBe("Validation Failed");
  });

  it("holder per_page (standard 30, tak 100) og bruker standarden for ugyldige verdier", async () => {
    const many = Array.from({ length: 120 }, (_unused, i) => ({ number: 100 + i, title: `PR ${i}`, headRef: `b/${i}` }));
    vendors.github.setRepo(SLUG, { pulls: many });
    const count = async (query: string) => ((await (await call(`/repos/${SLUG}/pulls${query}`)).json()) as unknown[]).length;
    expect(await count("")).toBe(30);
    expect(await count("?per_page=5")).toBe(5);
    expect(await count("?per_page=500")).toBe(100);
    expect(await count("?per_page=0")).toBe(30);
    expect(await count("?per_page=abc")).toBe(30);
  });

  it("gir enkelt-PR med merged/mergeable/mergeable_state, og 404 for en ukjent PR i et kjent repo (håndtert, ikke uventet)", async () => {
    const res = await call(`/repos/${SLUG}/pulls/3`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ number: 3, state: "closed", merged: true, mergeable: true, mergeable_state: "clean" });
    const missing = await call(`/repos/${SLUG}/pulls/999`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { message: string }).message).toBe("Not Found");
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });
});

describe("GitHub-fake: repo-metadata og issues", () => {
  it("gir repo-metadata og issues med pull_request-nøkkelen kun på PR-ene", async () => {
    const meta = (await (await call(`/repos/${SLUG}`)).json()) as Record<string, unknown>;
    expect(meta).toEqual({ full_name: SLUG, description: "syntetisk repo", updated_at: expect.any(String), default_branch: "main" });
    const issues = (await (await call(`/repos/${SLUG}/issues?state=open&per_page=20`)).json()) as Array<Record<string, unknown>>;
    expect(issues.map((i) => i["number"])).toEqual([11, 7]);
    expect(issues[0]).not.toHaveProperty("pull_request");
    expect(issues[1]).toHaveProperty("pull_request");
    expect(vendors.github.requests.map((r) => r.route)).toEqual(["meta", "issues"]);
  });
});

describe("GitHub-fake: auth og klientheadere", () => {
  it("krever authorization (401) og en ikke-tom user-agent (403), og teller også de avviste kallene", async () => {
    const noAuth = await call(`/repos/${SLUG}/pulls`, { auth: false });
    expect(noAuth.status).toBe(401);
    const noUserAgent = await call(`/repos/${SLUG}/pulls`, { userAgent: " " });
    expect(noUserAgent.status).toBe(403);
    // HTTP trimmer mellomrom rundt en headerverdi: «user-agent: » kommer som en tom streng.
    expect(vendors.github.requests.map((r) => [r.authorizationPresent, r.userAgent])).toEqual([
      [false, "jarvis"],
      [true, ""]
    ]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });
});

describe("GitHub-fake: kontroller (feil og hold)", () => {
  it("failNext svarer med den statusen én gang (med valgfrie headere), deretter normalt", async () => {
    vendors.github.failNext(503, { "retry-after": "1" });
    const failed = await call(`/repos/${SLUG}/pulls`);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("1");
    expect((await call(`/repos/${SLUG}/pulls`)).status).toBe(200);
    expect(vendors.github.requests).toHaveLength(2);
  });

  it("holdNext forsinker neste svar (én gang) og avviser verdier utenfor 0-60 s", async () => {
    vendors.github.holdNext(250);
    const started = Date.now();
    expect((await call(`/repos/${SLUG}/pulls`)).status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
    const second = Date.now();
    expect((await call(`/repos/${SLUG}/pulls`)).status).toBe(200);
    expect(Date.now() - second).toBeLessThan(240);
    expect(() => vendors.github.holdNext(60_001)).toThrow(/github_hold_out_of_range/);
    expect(() => vendors.github.holdNext(-1)).toThrow(/github_hold_out_of_range/);
  });
});

describe("GitHub-fake: Actions-kjøringer (kun for repoer med runs)", () => {
  const RUNS_SLUG = "sys/actions";
  beforeEach(() => {
    vendors.github.setRepo(RUNS_SLUG, {
      runs: [
        { id: 1000, conclusion: "success", createdAt: "2026-01-01T10:00:00Z" },
        { id: 1001, conclusion: "failure", createdAt: "2026-01-02T10:00:00Z" },
        { id: 1002, conclusion: "success", headBranch: "feature", createdAt: "2026-01-03T10:00:00Z" }
      ]
    });
  });

  it("lister kjøringer nyeste først med feltene transporten leser, filtrert på branch og status", async () => {
    const all = await call(`/repos/${RUNS_SLUG}/actions/runs?per_page=20`);
    expect(all.status).toBe(200);
    const body = (await all.json()) as { total_count: number; workflow_runs: Array<Record<string, unknown>> };
    expect([body.total_count, body.workflow_runs.map((r) => r["id"])]).toEqual([3, [1002, 1001, 1000]]);
    expect(body.workflow_runs[1]).toMatchObject({ name: "ci", status: "completed", conclusion: "failure", head_branch: "main", html_url: `https://github.com/${RUNS_SLUG}/actions/runs/1001`, created_at: "2026-01-02T10:00:00Z" });
    const main = (await (await call(`/repos/${RUNS_SLUG}/actions/runs?branch=main&status=success`)).json()) as { workflow_runs: Array<{ id: number }> };
    expect(main.workflow_runs.map((r) => r.id)).toEqual([1000]);
    expect(vendors.github.requests.map((r) => r.route)).toEqual(["runs", "runs"]);
  });

  it("gir én kjøring, og 404 (håndtert) for en ukjent kjøring", async () => {
    const found = await call(`/repos/${RUNS_SLUG}/actions/runs/1001`);
    expect([found.status, ((await found.json()) as { conclusion: string }).conclusion]).toEqual([200, "failure"]);
    const before = world.unexpectedEgress().length;
    expect((await call(`/repos/${RUNS_SLUG}/actions/runs/9999`)).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(before);
    expect(vendors.github.requests.map((r) => r.route)).toEqual(["run", "run"]);
  });

  it("gir commit for en kjørings head_sha (proveniens), og 404 for en ukjent sha", async () => {
    const sha = `${"b".repeat(36)}1001`;
    const found = await call(`/repos/${RUNS_SLUG}/commits/${sha}`);
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({ sha, commit: { message: "sys commit for run 1001", author: { name: "sys-fake", date: "2026-01-02T10:00:00Z" } } });
    expect((await call(`/repos/${RUNS_SLUG}/commits/${"c".repeat(40)}`)).status).toBe(404);
    expect(vendors.github.requests.map((r) => r.route)).toEqual(["commit", "commit"]);
  });

  it("jobber, skrivekall og ukjente parametre er fortsatt uhåndtert", async () => {
    const before = world.unexpectedEgress().length;
    expect((await call(`/repos/${RUNS_SLUG}/actions/runs/1001/jobs`)).status).toBe(404);
    expect((await call(`/repos/${RUNS_SLUG}/actions/runs/1001`, { method: "DELETE" })).status).toBe(404);
    expect((await call(`/repos/${RUNS_SLUG}/actions/runs?page=2`)).status).toBe(404);
    expect(world.unexpectedEgress().length - before).toBe(3);
  });
});

describe("GitHub-fake: PR-opprettelse (kun for repoer med headPushed)", () => {
  const PULL_SLUG = "sys/writable";
  const HEADERS = { authorization: "Bearer sys-fake", "user-agent": "sys-guard" };
  const create = (body: unknown, headers: Record<string, string> = HEADERS) =>
    fetch(`${world.url}/repos/${PULL_SLUG}/pulls`, { method: "POST", headers: { ...headers, "content-type": "application/json", "x-sys-original-host": "api.github.com" }, body: JSON.stringify(body) });
  beforeEach(() => {
    vendors.github.setRepo(PULL_SLUG, { headPushed: (head) => head === "jarvis/x" });
  });

  it("oppretter én PR, avviser en duplikat for samme head/base med 422, og krever authorization og feltene", async () => {
    const pull = { title: "t", head: "jarvis/x", base: "main", body: "b" };
    const first = await create(pull);
    expect([first.status, ((await first.json()) as { number: number }).number]).toEqual([201, 1]);
    const again = await create(pull);
    expect([again.status, ((await again.json()) as { message: string }).message]).toEqual([422, "Validation Failed"]);
    expect((await create(pull, { "user-agent": "sys-guard" })).status).toBe(401);
    expect((await create({ title: "t" })).status).toBe(422);
    expect(vendors.github.createdPulls).toEqual([{ repo: PULL_SLUG, number: 1, title: "t", head: "jarvis/x", base: "main", body: "b" }]);
  });

  it("uten User-Agent eller med en head-gren som ikke er pushet opprettes ingen PR, og hvert kall logges", async () => {
    // `fetch` setter selv en User-Agent hvis headeren utelates: en tom verdi er det nærmeste et kall «uten» kommer.
    expect((await create({ title: "t", head: "jarvis/x", base: "main" }, { authorization: HEADERS.authorization, "user-agent": "" })).status).toBe(403);
    const unpushed = await create({ title: "t", head: "jarvis/ikke-pushet", base: "main" });
    expect([unpushed.status, (await unpushed.json()) as unknown]).toEqual([422, { message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }] }]);
    expect(vendors.github.createdPulls).toEqual([]);
    expect(vendors.github.requests.map((r) => [r.repo, r.route, r.authorizationPresent, r.userAgent])).toEqual([
      [PULL_SLUG, "create_pull", true, ""],
      [PULL_SLUG, "create_pull", true, "sys-guard"]
    ]);
  });

  it("andre skrivekall er fortsatt uhåndtert", async () => {
    const before = world.unexpectedEgress().length;
    expect((await call(`/repos/${PULL_SLUG}/pulls/1`, { method: "PATCH" })).status).toBe(404);
    expect((await call(`/repos/${PULL_SLUG}`, { method: "POST" })).status).toBe(404);
    expect(world.unexpectedEgress().length - before).toBe(2);
  });
});

describe("GitHub-fake: alt annet er uhåndtert", () => {
  it("skrivekall, ukjente repoer, ukjente ruter og ukjente query-parametre gir 404 og uventet utgående trafikk", async () => {
    const before = world.unexpectedEgress().length;
    expect((await call(`/repos/${SLUG}/pulls`, { method: "POST" })).status).toBe(404);
    expect((await call(`/repos/${SLUG}/pulls/7`, { method: "PUT" })).status).toBe(404);
    expect((await call(`/repos/${SLUG}`, { method: "DELETE" })).status).toBe(404);
    expect((await call("/repos/andre/repo/pulls")).status).toBe(404);
    expect((await call(`/repos/${SLUG}/actions/runs`)).status).toBe(404);
    expect((await call(`/repos/${SLUG}/pulls?state=open&page=2`)).status).toBe(404);
    expect((await call(`/repos/${SLUG}?x=1`)).status).toBe(404);
    expect(world.unexpectedEgress().slice(before).map((e) => e.kind)).toEqual(Array.from({ length: 7 }, () => "unhandled_world_request"));
    expect(vendors.github.requests, "uhåndterte kall registreres ikke som modellerte").toEqual([]);
  });

  it("er registrert for api.github.com og reset() nullstiller kallene og repoene", async () => {
    expect(vendors.github.repo(SLUG)).toBeDefined();
    await call(`/repos/${SLUG}`);
    expect(vendors.github.requests).toHaveLength(1);
    vendors.github.reset();
    expect(vendors.github.requests).toEqual([]);
    expect(vendors.github.repo(SLUG)).toBeUndefined();
    const before = world.unexpectedEgress().length;
    expect((await call(`/repos/${SLUG}`)).status).toBe(404);
    expect(world.unexpectedEgress().length - before).toBe(1);
  });
});

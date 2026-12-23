import type { JsonValue } from "@jarvis/contracts";
import type { ProviderWorld, WorldFaultKind, WorldRequest, WorldResponse } from "../real-transport.ts";

/**
 * WP-I2a: den FALSE GitHub-leverandøren for `real_transport`-broen. Den modellerer BARE det `GithubTransport` (`modules/tool-gateway/src/live-transports.ts`) allerede forutsetter: hver rute og hvert svarfelt under er sitert til
 * transportens fil:linje i `docs/runbooks/WPI2_CONNECTOR_SDK_COMPLETION.md` §3. Ingen leverandørfakta er gjettet: der transporten kun sjekker `response.ok` (rerun/cancel/dispatch) har leverandøren ingen tilstand
 * (en akseptert forespørsel telles som effekt, men endrer ikke `snapshot()` - rollback-sjekken er da TRIVIELT sann for disse tre, og rapporten sier det). Statuskoder utover det transporten leser er nøytrale (200/201/202/204: transporten sjekker kun `response.ok`).
 *
 * AVVIK FRA EN EKTE LEVERANDØR (rapporteres i `bridge.deviations`): 429/500-feilene sender `Retry-After: 0` (transporten leser headeren som `Number(header) * 1000`; en ekte leverandør sender hele sekunder). Transportens egen reservetid
 * på 0,5 s + 1 s ville ellers overskride broens skalerte tidsfrist (1 s) og gjort hver 429/500 til et tidsavbrudd, som er en artefakt av skaleringen og ikke av produksjonskoden.
 *
 * Fabrikken er lukkings-basert (ingen modulnivå-tilstand): hver verden eier sin egen tilstand. Verten er en bar vertsstreng (aldri en URL-literal), URL-er i svarene bygges ved kjøring.
 */

const HOST = "api.github.com";
const EPOCH = "2026-01-01T00:00:00Z";

/** Eksempelmålene handlingene i `sampleParameters` peker på (se recipe i testene). */
export interface GithubWorldFixtures {
  repo: string;
  main_sha: string;
  /** Branchen `create_branch` oppretter (finnes ikke fra start). */
  created_branch: string;
  /** Branchen `delete_branch` sletter (gjenskapes av `provision`). */
  doomed_branch: string;
  doomed_sha: string;
  /** Branchen `create_pr` bruker som head (finnes fra start). */
  pr_head_branch: string;
  /** Åpen PR som `update_pr`, `request_reviewers` og lesing bruker. */
  pr_number: string;
  /** Åpen, mergeable PR som `merge_pr` merger (gjenåpnes av `provision`). */
  mergeable_pr_number: string;
  issue_number: string;
  label_issue_number: string;
  run_id: string;
  workflow_id: string;
}

export interface GithubWorld extends ProviderWorld {
  readonly fixtures: GithubWorldFixtures;
}

interface Comment { id: number; body: string }
interface Issue { number: number; title: string; body: string; state: "open" | "closed"; labels: string[]; comments: Comment[] }
interface Pull {
  number: number; title: string; body: string; state: "open" | "closed"; draft: boolean; head_ref: string; head_sha: string; base_ref: string;
  merged: boolean; merge_commit_sha: string | null; reviewers: string[]; labels: string[]; comments: Comment[]
}

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const json = (status: number, body: unknown, headers?: Record<string, string>): WorldResponse => ({ status, body: JSON.stringify(body), ...(headers !== undefined ? { headers } : {}) });
const notFound = (): WorldResponse => json(404, { message: "Not Found" });

export function createGithubWorld(options: { repo?: string } = {}): GithubWorld {
  const repo = options.repo ?? "acme-sandbox/sample-repo";
  const owner = repo.split("/")[0] as string;
  const fixtures: GithubWorldFixtures = {
    repo, main_sha: sha(1), created_branch: "jarvis/created", doomed_branch: "jarvis/doomed", doomed_sha: sha(3), pr_head_branch: "jarvis/pr-head",
    pr_number: "7", mergeable_pr_number: "8", issue_number: "3", label_issue_number: "4", run_id: "100", workflow_id: "ci.yml"
  };
  const branches = new Map<string, string>();
  const issues = new Map<number, Issue>();
  const pulls = new Map<number, Pull>();
  const effectCounts: Record<string, number> = {};
  let seedText: string | null = null;
  let nextNumber = 10;
  let nextCommentId = 5000;
  let nextSha = 100;

  const served = (text: string): string => (seedText === null ? text : `${text} ${seedText}`);
  const htmlUrl = (path: string): string => `https://${HOST}/${repo}/${path}`;
  const effect = (action: string): void => { effectCounts[`github.${action}`] = (effectCounts[`github.${action}`] ?? 0) + 1; };

  const seedBase = (): void => {
    branches.clear(); issues.clear(); pulls.clear();
    branches.set("main", fixtures.main_sha);
    branches.set("feature/existing", sha(2));
    branches.set("feature/mergeable", sha(4));
    branches.set(fixtures.pr_head_branch, sha(5));
    branches.set(fixtures.doomed_branch, fixtures.doomed_sha);
    issues.set(3, { number: 3, title: "Sample issue", body: "", state: "open", labels: [], comments: [] });
    issues.set(4, { number: 4, title: "Labelled sample issue", body: "", state: "open", labels: [], comments: [] });
    pulls.set(7, { number: 7, title: "Sample change", body: "", state: "open", draft: false, head_ref: "feature/existing", head_sha: sha(2), base_ref: "main", merged: false, merge_commit_sha: null, reviewers: [], labels: [], comments: [] });
    pulls.set(8, { number: 8, title: "Mergeable change", body: "", state: "open", draft: false, head_ref: "feature/mergeable", head_sha: sha(4), base_ref: "main", merged: false, merge_commit_sha: null, reviewers: [], labels: [], comments: [] });
  };
  seedBase();

  const pullObject = (p: Pull): Record<string, unknown> => ({
    number: p.number, title: served(p.title), body: p.body, state: p.state, draft: p.draft, head: { ref: p.head_ref, sha: p.head_sha }, base: { ref: p.base_ref },
    html_url: htmlUrl(`pull/${p.number}`), merged: p.merged, mergeable: p.merged ? null : true, mergeable_state: p.merged ? "unknown" : "clean", merge_commit_sha: p.merge_commit_sha,
    requested_reviewers: p.reviewers.map((login) => ({ login }))
  });
  const itemByNumber = (n: number): { labels: string[]; comments: Comment[] } | undefined => issues.get(n) ?? pulls.get(n);
  const run = (): Record<string, unknown> => ({
    id: Number(fixtures.run_id), name: served("ci"), status: "completed", conclusion: "success", head_sha: fixtures.main_sha, head_branch: "main",
    html_url: htmlUrl(`actions/runs/${fixtures.run_id}`), created_at: EPOCH
  });
  const commitFor = (ref: string): Record<string, unknown> | undefined => {
    const known = [...branches.values()].includes(ref) || [...pulls.values()].some((p) => p.merge_commit_sha === ref);
    if (!known) return undefined;
    return { sha: ref, html_url: htmlUrl(`commit/${ref}`), commit: { message: served("sample commit message"), author: { name: "sample-author", date: EPOCH } } };
  };

  const segments = (path: string): string[] | undefined => {
    const prefix = `/repos/${repo}`;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return undefined;
    return path.slice(prefix.length).split("/").filter((s) => s.length > 0).map((s) => decodeURIComponent(s));
  };

  const handle = (request: WorldRequest): WorldResponse => {
    const parts = segments(request.path);
    if (parts === undefined) return notFound();
    const query = new URLSearchParams(request.query);
    const body = (request.json !== null && typeof request.json === "object" ? request.json : {}) as Record<string, unknown>;
    const method = request.method;
    const [a, b, c, d] = parts;
    const num = (value: string | undefined): number => (value !== undefined && /^[0-9]+$/.test(value) ? Number(value) : -1);

    if (method === "GET") {
      if (parts.length === 0) return json(200, { full_name: repo, description: served("sample repository"), updated_at: EPOCH, default_branch: "main" });
      if (a === "issues" && parts.length === 1) {
        const open = [...issues.values()].filter((i) => i.state === "open").map((i) => ({ number: i.number, title: served(i.title), updated_at: EPOCH }));
        const prs = [...pulls.values()].filter((p) => p.state === "open").map((p) => ({ number: p.number, title: served(p.title), updated_at: EPOCH, pull_request: { url: htmlUrl(`pull/${p.number}`) } }));
        return json(200, [...open, ...prs].sort((x, y) => x.number - y.number).slice(0, 20));
      }
      if (a === "issues" && b === "comments" && parts.length === 3) {
        const id = num(c);
        for (const [n, item] of [...issues.entries(), ...pulls.entries()]) {
          const comment = item.comments.find((x) => x.id === id);
          if (comment !== undefined) return json(200, { id: comment.id, issue_url: htmlUrl(`issues/${n}`), html_url: htmlUrl(`issues/${n}#issuecomment-${comment.id}`), body: comment.body });
        }
        return notFound();
      }
      if (a === "branches" && parts.length === 1) return json(200, [...branches.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).slice(0, 100).map(([name, s]) => ({ name: served(name), commit: { sha: s }, protected: name === "main" })));
      if (a === "branches" && b !== undefined && parts.length === 2) {
        const s = branches.get(b);
        return s === undefined ? notFound() : json(200, { name: b, commit: { sha: s }, protected: b === "main" });
      }
      if (a === "commits" && b !== undefined && parts.length === 2) {
        const commit = commitFor(b);
        return commit === undefined ? notFound() : json(200, commit);
      }
      if (a === "git" && b === "refs" && c === "heads" && d !== undefined && parts.length === 4) {
        const s = branches.get(d);
        return s === undefined ? notFound() : json(200, { object: { sha: s } });
      }
      if (a === "pulls" && parts.length === 1) {
        const state = query.get("state") ?? "open";
        const head = query.get("head");
        const base = query.get("base");
        const list = [...pulls.values()].filter((p) => (state === "all" || p.state === state) && (head === null || `${owner}:${p.head_ref}` === head || p.head_ref === head) && (base === null || p.base_ref === base));
        return json(200, list.slice(0, 50).map(pullObject));
      }
      if (a === "pulls" && parts.length === 2) {
        const p = pulls.get(num(b));
        return p === undefined ? notFound() : json(200, pullObject(p));
      }
      if (a === "actions" && b === "runs" && parts.length === 2) {
        const branch = query.get("branch");
        const status = query.get("status");
        const r = run();
        const matches = (branch === null || branch === r["head_branch"]) && (status === null || status === r["status"] || status === r["conclusion"]);
        return json(200, { workflow_runs: matches ? [r] : [] });
      }
      if (a === "actions" && b === "runs" && c === fixtures.run_id && parts.length === 3) return json(200, run());
      if (a === "actions" && b === "runs" && c === fixtures.run_id && d === "jobs" && parts.length === 4) {
        return json(200, { jobs: [{ id: 1001, name: "build", status: "completed", conclusion: "success", started_at: EPOCH, completed_at: EPOCH, steps: [{ name: "checkout", status: "completed", conclusion: "success", number: 1 }] }] });
      }
      return notFound();
    }

    if (method === "POST" && a === "git" && b === "refs" && parts.length === 2) {
      const ref = typeof body["ref"] === "string" ? body["ref"] : "";
      const from = typeof body["sha"] === "string" ? body["sha"] : "";
      const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
      if (name.length === 0 || from.length === 0) return json(422, { message: "Validation Failed" });
      if (branches.has(name)) { effect("create_branch"); return json(422, { message: "Reference already exists" }); }
      branches.set(name, from);
      effect("create_branch");
      return json(201, { ref, object: { sha: from } });
    }
    if (method === "PATCH" && a === "pulls" && parts.length === 2) {
      const p = pulls.get(num(b));
      if (p === undefined) return notFound();
      if (typeof body["title"] === "string") p.title = body["title"];
      if (typeof body["body"] === "string") p.body = body["body"];
      if (body["state"] === "open" || body["state"] === "closed") p.state = body["state"];
      effect("update_pr");
      return json(200, pullObject(p));
    }
    if (method === "POST" && a === "issues" && c === "comments" && parts.length === 3) {
      const item = itemByNumber(num(b));
      if (item === undefined) return notFound();
      const comment: Comment = { id: (nextCommentId += 1), body: typeof body["body"] === "string" ? body["body"] : "" };
      item.comments.push(comment);
      effect("comment_on_issue");
      return json(201, { id: comment.id, html_url: htmlUrl(`issues/${b}#issuecomment-${comment.id}`) });
    }
    if (method === "PUT" && a === "issues" && c === "labels" && parts.length === 3) {
      const item = itemByNumber(num(b));
      if (item === undefined) return notFound();
      item.labels = Array.isArray(body["labels"]) ? body["labels"].filter((l): l is string => typeof l === "string") : [];
      effect("set_labels");
      return json(200, item.labels.map((name) => ({ name })));
    }
    if (method === "POST" && a === "pulls" && c === "requested_reviewers" && parts.length === 3) {
      const p = pulls.get(num(b));
      if (p === undefined) return notFound();
      for (const login of Array.isArray(body["reviewers"]) ? body["reviewers"] : []) if (typeof login === "string" && !p.reviewers.includes(login)) p.reviewers.push(login);
      effect("request_reviewers");
      return json(201, pullObject(p));
    }
    if (method === "POST" && a === "issues" && parts.length === 1) {
      const title = typeof body["title"] === "string" ? body["title"] : "";
      if (title.length === 0) return json(422, { message: "Validation Failed" });
      const n = (nextNumber += 1);
      issues.set(n, { number: n, title, body: typeof body["body"] === "string" ? body["body"] : "", state: "open", labels: [], comments: [] });
      effect("create_issue");
      return json(201, { number: n, html_url: htmlUrl(`issues/${n}`) });
    }
    if (method === "PATCH" && a === "issues" && parts.length === 2) {
      const issue = issues.get(num(b));
      if (issue === undefined) return notFound();
      if (typeof body["title"] === "string") issue.title = body["title"];
      if (typeof body["body"] === "string") issue.body = body["body"];
      if (body["state"] === "open" || body["state"] === "closed") issue.state = body["state"];
      effect("update_issue");
      return json(200, { number: issue.number, state: issue.state, html_url: htmlUrl(`issues/${issue.number}`) });
    }
    if (method === "POST" && a === "actions" && b === "runs" && c === fixtures.run_id && parts.length === 4 && (d === "rerun" || d === "rerun-failed-jobs")) {
      effect("rerun_workflow_run");
      return json(201, {});
    }
    if (method === "POST" && a === "actions" && b === "runs" && c === fixtures.run_id && d === "cancel" && parts.length === 4) {
      effect("cancel_workflow_run");
      return json(202, {});
    }
    if (method === "POST" && a === "pulls" && parts.length === 1) {
      const head = typeof body["head"] === "string" ? body["head"] : "";
      const base = typeof body["base"] === "string" ? body["base"] : "";
      const title = typeof body["title"] === "string" ? body["title"] : "";
      if (head.length === 0 || base.length === 0 || title.length === 0) return json(422, { message: "Validation Failed" });
      const headRef = head.includes(":") ? head.split(":")[1] as string : head;
      if ([...pulls.values()].some((p) => p.state === "open" && p.head_ref === headRef && p.base_ref === base)) {
        effect("create_pr");
        return json(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${owner}:${headRef}.` }] });
      }
      const n = (nextNumber += 1);
      pulls.set(n, { number: n, title, body: typeof body["body"] === "string" ? body["body"] : "", state: "open", draft: false, head_ref: headRef, head_sha: branches.get(headRef) ?? sha(900), base_ref: base, merged: false, merge_commit_sha: null, reviewers: [], labels: [], comments: [] });
      effect("create_pr");
      return json(201, { number: n, html_url: htmlUrl(`pull/${n}`) });
    }
    if (method === "POST" && a === "actions" && b === "workflows" && d === "dispatches" && parts.length === 4) {
      if (typeof body["ref"] !== "string" || body["ref"].length === 0) return json(422, { message: "Validation Failed" });
      effect("dispatch_workflow");
      return { status: 204 };
    }
    if (method === "PUT" && a === "pulls" && c === "merge" && parts.length === 3) {
      const p = pulls.get(num(b));
      if (p === undefined) return notFound();
      if (p.merged || p.state !== "open") return json(405, { message: "Pull Request is not mergeable" });
      p.merged = true;
      p.state = "closed";
      p.merge_commit_sha = sha((nextSha += 1));
      effect("merge_pr");
      return json(200, { sha: p.merge_commit_sha, merged: true, message: "Pull Request successfully merged" });
    }
    if (method === "DELETE" && a === "git" && b === "refs" && c === "heads" && d !== undefined && parts.length === 4) {
      if (!branches.has(d)) return notFound();
      branches.delete(d);
      effect("delete_branch");
      return { status: 204 };
    }
    return json(404, { message: "Not Found" });
  };

  const sortedEntries = <T>(map: Map<number, T>): Array<[number, T]> => [...map.entries()].sort(([x], [y]) => x - y);

  return {
    id: "github",
    hosts: [HOST],
    pathPrefixes: ["/repos/"],
    deviations: ["verden (github): 429/500-svarene sender `Retry-After: 0` (en ekte leverandør sender hele sekunder; transportens reservetid på 0,5 s + 1 s ville ellers overskredet den skalerte fristen)"],
    fixtures,
    handle,
    faultResponse(kind: WorldFaultKind, seed: string | null): WorldResponse {
      const quoted = seed === null ? "" : ` ${seed}`;
      switch (kind) {
        case "auth": return json(401, { message: `fault: bad credentials${quoted}` });
        case "rate_limit": return json(429, { message: `fault: rate limit exceeded${quoted}` }, { "retry-after": "0" });
        case "server": return json(500, { message: `fault: server error${quoted}` }, { "retry-after": "0" });
        case "not_found": return json(404, { message: `fault: not found${quoted}` });
        case "invalid": return json(422, { message: `fault: validation failed${quoted}` });
      }
    },
    snapshot(): JsonValue {
      return {
        branches: [...branches.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([name, s]) => ({ name, sha: s })),
        issues: sortedEntries(issues).map(([, i]) => ({ number: i.number, title: i.title, body: i.body, state: i.state, labels: [...i.labels], comments: i.comments.map((x) => x.body) })),
        pulls: sortedEntries(pulls).map(([, p]) => ({
          number: p.number, title: p.title, body: p.body, state: p.state, head_ref: p.head_ref, base_ref: p.base_ref, merged: p.merged, merge_commit_sha: p.merge_commit_sha,
          reviewers: [...p.reviewers], labels: [...p.labels], comments: p.comments.map((x) => x.body)
        }))
      };
    },
    effects(actionKey?: string): number {
      if (actionKey !== undefined) return effectCounts[actionKey] ?? 0;
      return Object.values(effectCounts).reduce((sum, n) => sum + n, 0);
    },
    seedProviderText(text: string | null): void { seedText = text; },
    resetToBaseline(): void { seedBase(); },
    provision(): void {
      if (!branches.has(fixtures.doomed_branch)) branches.set(fixtures.doomed_branch, fixtures.doomed_sha);
      const mergeable = pulls.get(Number(fixtures.mergeable_pr_number));
      if (mergeable !== undefined && (mergeable.merged || mergeable.state !== "open")) { mergeable.merged = false; mergeable.state = "open"; mergeable.merge_commit_sha = null; }
    }
  };
}

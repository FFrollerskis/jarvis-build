import type { FakeWorld } from "../fake-world.ts";
import type { Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * GitHub REST, KUN lesevei: repo-metadata, pull request-liste og enkelt-PR, og issues. Formen er tatt fra GithubTransport og `githubHeaders` i
 * modules/tool-gateway/src/live-transports.ts (`read_repo_meta`, `list_pull_requests`, `get_pull_request`, `read_issues`), ikke gjettet. Fakens jobb er å bevise
 * VÅR side av kontrakten (hva transporten sender og leser), aldri å påstå hva GitHub faktisk gjør: en grønn hermetisk kjøring er ikke VERIFIED.
 *
 * Modellert (det koden vår sender/leser):
 * - `GET /repos/{eier}/{repo}` -> `{ full_name, description, updated_at, default_branch }`.
 * - `GET /repos/{eier}/{repo}/pulls?state&per_page` -> liste av `{ number, title, state, draft, head: { ref, sha }, base: { ref }, html_url }`.
 * - `GET /repos/{eier}/{repo}/pulls/{n}` -> samme felt pluss `merged`, `mergeable`, `mergeable_state`.
 * - `GET /repos/{eier}/{repo}/issues?state&per_page` -> liste av `{ number, title, updated_at, pull_request? }`.
 * - Hvert kall må ha `authorization` (verdien er maskert av FakeWorld: fakes kan bare kreve at den ER til stede) og en ikke-tom `user-agent`.
 *
 * Bekreftet mot dokumentasjonen (lest 2026-12-17; lesingen gir en sammenfattet gjengivelse av siden, så sitatene er ordrett fra den gjengivelsen og ikke kontrollert mot rå HTML):
 * - https://docs.github.com/en/rest/pulls/pulls?apiVersion=2022-11-28: «Lists pull requests in a specified repository.»; `state`: «Either `open`, `closed`, or `all` to filter by
 *   state.» (standard open); `per_page`: «The number of results per page (max 100).» (standard 30); svaret: «Array of `Pull Request Simple`:» med number, title, state, head.ref,
 *   head.sha, base.ref, html_url og valgfri draft; dokumenterte statuser «200 - OK», «304 - Not modified», «422 - Validation failed, or the endpoint has been spammed.».
 * - https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api?apiVersion=2022-11-28: «Most GitHub REST API endpoints specify that you should pass an
 *   `Accept` header with a value of `application/vnd.github+json`.»; «All API requests must include a valid `User-Agent` header.»; «Note that in most cases you can use
 *   `Authorization: Bearer` or `Authorization: token` to pass a token.»
 *
 * NOT VERIFIED (modellert etter koden eller sunn fornuft, ikke etter dokumentasjonen): statuskode og meldingstekst for manglende `authorization` (401) og manglende `user-agent`
 * (403); 404-formen for ukjent PR; at `merged`/`mergeable`/`mergeable_state` mangler i listeelementene (vi sender dem kun i enkelt-PR-svaret; transporten tåler begge deler);
 * formen på issues-listen (`pull_request`-nøkkelen) og repo-metadata; `content-type`; fravær av rate-limit-headere (fakes sender ingen); `page`-parameteren (ikke modellert).
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): ALLE skrivekall (POST/PUT/PATCH/DELETE: PR, merge, kommentar, workflow dispatch), grener, commits,
 * Actions, ukjente repoer, ukjente query-parametre og alt annet enn de fire rutene over.
 */
export const GITHUB_API_HOST = "api.github.com";

const REPO_ROUTE = /^\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(\/pulls|\/pulls\/(\d+)|\/issues)?$/;
const DEFAULT_PER_PAGE = 30;
const MAX_PER_PAGE = 100;
const MAX_HOLD_MS = 60_000;
const FIXED_TIME = "2026-01-01T00:00:00Z";

export interface FakeGithubPull {
  readonly number: number;
  readonly title: string;
  readonly state?: "open" | "closed";
  readonly draft?: boolean;
  readonly headRef: string;
  readonly headSha?: string;
  readonly baseRef?: string;
  /** Kun i enkelt-PR-svaret. */
  readonly merged?: boolean;
  readonly mergeable?: boolean | null;
  readonly mergeableState?: string;
}

export interface FakeGithubIssue {
  readonly number: number;
  readonly title: string;
  readonly updatedAt?: string;
  /** true = elementet er en pull request (issues-listen blander dem, og transporten leser `pull_request`). */
  readonly isPull?: boolean;
}

export interface FakeGithubRepo {
  readonly description?: string | null;
  readonly updatedAt?: string;
  readonly defaultBranch?: string;
  readonly pulls?: readonly FakeGithubPull[];
  readonly issues?: readonly FakeGithubIssue[];
}

export type FakeGithubRoute = "meta" | "pulls" | "pull" | "issues";

/** Hva en modellert forespørsel bar med seg (det transporten vår faktisk sender). */
export interface FakeGithubRequest {
  readonly seq: number;
  readonly repo: string;
  readonly route: FakeGithubRoute;
  readonly query: string;
  readonly accept: string | undefined;
  readonly apiVersion: string | undefined;
  readonly userAgent: string | undefined;
  /** Verdien er maskert av FakeWorld; kun tilstedeværelsen kan kontrolleres. */
  readonly authorizationPresent: boolean;
}

export class GithubFake {
  /** Alle modellerte forespørsler (også de som ble avvist av auth-/validerings-sjekkene), i ankomstrekkefølge. */
  readonly requests: FakeGithubRequest[] = [];
  readonly #repos = new Map<string, FakeGithubRepo>();
  #failure: { status: number; headers: Readonly<Record<string, string>> } | undefined;
  #holdMs = 0;

  /** Registrerer (eller erstatter) et repo `eier/navn` med innhold. Ukjente repoer er uhåndtert (404 og uventet utgående trafikk). */
  setRepo(slug: string, repo: FakeGithubRepo = {}): this {
    this.#repos.set(slug, repo);
    return this;
  }

  repo(slug: string): FakeGithubRepo | undefined {
    return this.#repos.get(slug);
  }

  /** Neste modellerte forespørsel svarer med denne statusen (én gang); `headers` kan f.eks. være `{ "retry-after": "1" }`. */
  failNext(status: number, headers: Readonly<Record<string, string>> = {}): void {
    this.#failure = { status, headers };
  }

  /** Neste modellerte forespørsel får svaret holdt tilbake i `ms` (én gang, tak 60 s): klienten er «midt i kallet» så lenge. */
  holdNext(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_HOLD_MS) throw new Error(`github_hold_out_of_range:${ms}`);
    this.#holdMs = ms;
  }

  takeFailure(): { status: number; headers: Readonly<Record<string, string>> } | undefined {
    const failure = this.#failure;
    this.#failure = undefined;
    return failure;
  }

  takeHold(): number {
    const ms = this.#holdMs;
    this.#holdMs = 0;
    return ms;
  }

  reset(): void {
    this.requests.length = 0;
    this.#repos.clear();
    this.#failure = undefined;
    this.#holdMs = 0;
  }
}

const json = (status: number, value: unknown, extra: Readonly<Record<string, string>> = {}, delayMs = 0): WorldResponse => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...extra },
  body: JSON.stringify(value),
  ...(delayMs > 0 ? { delayMs } : {})
});

function pullItem(slug: string, pull: FakeGithubPull, detailed: boolean): Record<string, unknown> {
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state ?? "open",
    draft: pull.draft ?? false,
    head: { ref: pull.headRef, sha: pull.headSha ?? `${"a".repeat(36)}${String(pull.number).padStart(4, "0")}` },
    base: { ref: pull.baseRef ?? "main" },
    html_url: `https://github.com/${slug}/pull/${pull.number}`,
    ...(detailed ? { merged: pull.merged ?? false, mergeable: pull.mergeable ?? null, mergeable_state: pull.mergeableState ?? "unknown" } : {})
  };
}

function perPage(params: URLSearchParams): number {
  const raw = Number(params.get("per_page"));
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_PER_PAGE;
  return Math.min(raw, MAX_PER_PAGE);
}

/** Ukjente query-parametre er uhåndtert (en endring i transporten skal vise seg som en rød flyt, ikke ignoreres stille). */
const onlyParams = (params: URLSearchParams, allowed: readonly string[]): boolean => [...params.keys()].every((key) => allowed.includes(key));

export function registerGithub(world: FakeWorld): GithubFake {
  const fake = new GithubFake();
  const vendor: Vendor = {
    id: "github",
    hosts: [GITHUB_API_HOST],
    pathPrefixes: [],
    handle(request: WorldRequest): WorldResponse | undefined {
      if (request.method !== "GET") return undefined;
      const match = REPO_ROUTE.exec(request.path);
      if (match === null) return undefined;
      const slug = match[1] as string;
      const suffix = match[2];
      const repo = fake.repo(slug);
      if (repo === undefined) return undefined;
      const query = request.query.startsWith("?") ? request.query.slice(1) : request.query;
      const params = new URLSearchParams(query);
      const route: FakeGithubRoute = suffix === undefined ? "meta" : suffix === "/pulls" ? "pulls" : suffix === "/issues" ? "issues" : "pull";
      if (!onlyParams(params, route === "pulls" || route === "issues" ? ["state", "per_page"] : [])) return undefined;
      fake.requests.push({
        seq: request.seq,
        repo: slug,
        route,
        query,
        accept: request.headers["accept"],
        apiVersion: request.headers["x-github-api-version"],
        userAgent: request.headers["user-agent"],
        authorizationPresent: (request.headers["authorization"] ?? "") !== ""
      });
      const holdMs = fake.takeHold();
      const failure = fake.takeFailure();
      if (failure !== undefined) return json(failure.status, { message: "sys_fake_github_failure" }, failure.headers, holdMs);
      if ((request.headers["authorization"] ?? "") === "") return json(401, { message: "Requires authentication" }, {}, holdMs);
      if ((request.headers["user-agent"] ?? "").trim() === "") return json(403, { message: "Request forbidden by administrative rules. Please make sure your request has a User-Agent header." }, {}, holdMs);
      if (route === "meta") {
        return json(200, { full_name: slug, description: repo.description ?? null, updated_at: repo.updatedAt ?? FIXED_TIME, default_branch: repo.defaultBranch ?? "main" }, {}, holdMs);
      }
      if (route === "pull") {
        const found = (repo.pulls ?? []).find((pull) => pull.number === Number(match[3]));
        return found === undefined ? json(404, { message: "Not Found" }, {}, holdMs) : json(200, pullItem(slug, found, true), {}, holdMs);
      }
      const state = params.get("state") ?? "open";
      if (state !== "open" && state !== "closed" && state !== "all") return json(422, { message: "Validation Failed" }, {}, holdMs);
      if (route === "pulls") {
        const pulls = (repo.pulls ?? []).filter((pull) => state === "all" || (pull.state ?? "open") === state).slice(0, perPage(params));
        return json(200, pulls.map((pull) => pullItem(slug, pull, false)), {}, holdMs);
      }
      // Issues: modellen har ingen tilstand per issue (transporten ber alltid om `state=open`), så listen er den samme for alle gyldige tilstander. PR-ene i `pulls` teller ikke som issues her.
      const issues = (repo.issues ?? []).slice(0, perPage(params));
      return json(
        200,
        issues.map((issue) => ({
          number: issue.number,
          title: issue.title,
          updated_at: issue.updatedAt ?? FIXED_TIME,
          ...(issue.isPull === true ? { pull_request: { html_url: `https://github.com/${slug}/pull/${issue.number}` } } : {})
        })),
        {},
        holdMs
      );
    }
  };
  world.addVendor(vendor);
  return fake;
}

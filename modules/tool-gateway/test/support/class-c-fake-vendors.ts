/**
 * WP-AUTH2a (K3): tilstandsfulle falske leverandører (GitHub REST og Google Drive v3) som en erstatning for global `fetch` - slik at de EKTE transportene (`GithubTransport`, `GoogleDriveTransport`) og de EKTE
 * produksjonsdefinisjonene kjøres uendret, uten nettverk. Kun endepunktene transportene faktisk bruker er implementert, og formene er de samme som transportene tolker. Feil kan injiseres per endepunkt.
 *
 * Fiks-runde 1 (B-M1, B-L2, B-L3, B-M2): fakene MODELLERER nå leverandørsemantikken adapterne må tåle, slik at testene kan SE avvik i stedet for å være enige med adapteren om en antakelse ingen leverandør deler:
 *   - Drive: aliaset `root` aksepteres der en mappe-id godtas, men leverandøren returnerer ALLTID den kanoniske rot-id-en (aldri strengen `root`) - IKKE VERIFISERT mot ekte Drive uten nett;
 *   - Drive: `ignoreTrash` (svarer OK uten å legge i papirkurv) og `trashOnMove` (flytting legger også filen i papirkurv) for mutanthullene D06/D19;
 *   - GitHub: duplikat-PR gir den DOKUMENTERTE 422-formen (`message: "Validation Failed"`, detaljen i `errors[].message`) som standard (`duplicateStyle: "legacy"` gir den gamle toppnivåmeldingen) - IKKE VERIFISERT mot ekte GitHub;
 *   - GitHub: `head` kan ha kryss-fork-formen `eier:gren` (PR-oppsummeringen har da kun grennavnet i `head.ref`), og en head/base som ikke finnes gir 422.
 */
import { vi } from "vitest";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export interface FakePr {
  number: number; title: string; state: "open" | "closed"; draft: boolean;
  /** Grennavnet (`head.ref` i PR-oppsummeringen) - aldri med eier-prefiks. */
  head: string;
  /** Eieren av head-repoet når PR-en kommer fra en fork (`eier:gren`); `null`/utelatt = samme repo. */
  headOwner?: string | null;
  base: string; merged: boolean; body: string | null;
}

export class FakeGithub {
  readonly branches = new Map<string, string>([["main", "sha-main"], ["feature/x", "sha-feature"]]);
  /** Grener i fork-repoer (`eier:gren`) - kun disse godtas som kryss-fork-head. */
  readonly forkBranches = new Set<string>(["forkeier:feature/x"]);
  readonly prs: FakePr[] = [];
  readonly requests: string[] = [];
  nextNumber = 1;
  /** Injiserte feil: `"METHOD /path-fragment"` -> HTTP-status. */
  failures = new Map<string, number>();
  /** Som `failures`, men KUN første treff (forsinket replikering: lesingen rett etter skrivingen gir 404, den neste lykkes). */
  failOnce = new Map<string, number>();
  /** En «løgnaktig» leverandør: PR-en opprettes med en annen base enn bedt om. */
  forceBase: string | null = null;
  /** En leverandør som oppretter PR-en som utkast (draft) selv om det ikke ble bedt om. */
  forceDraft = false;
  /**
   * `documented`: `{message: "Validation Failed", errors: [{message: "A pull request already exists for ..."}]}` (GitHubs dokumenterte form); `legacy`: «already exists» i toppnivå-`message`;
   * `opaque`: en 422 uten noen gjenkjennelig ordlyd (oppslaget via liste-API-et må likevel finne den eksisterende PR-en).
   */
  duplicateStyle: "documented" | "legacy" | "opaque" = "documented";
  /** WP-AUTH2b: kjente issue-/PR-numre (en kommentar på et ukjent nummer gir 404) og lagrede kommentarer. */
  readonly issues = new Set<number>([7]);
  readonly comments = new Map<number, { id: number; issue: number; body: string }>();
  nextCommentId = 9001;
  /** WP-AUTH2b: POST svarer 201 med en id, men kommentaren lagres ikke (en leverandør som ikke oppfyller kallet / forsinket replikering uten retry). */
  ignoreComment = false;
  /** WP-AUTH2b: kommentaren lagres under et ANNET issue enn det som ble bedt om (en leverandør som lyver om målet). */
  commentOnIssue: number | null = null;
  /** WP-AUTH2b: leverandøren normaliserer teksten (CRLF til LF, trimmer): avtrykket av den lagrede teksten er et annet enn av den innsendte. */
  normalizeBody = false;
  /** Fiksrunde 1 (F-4): en fiendtlig/feilaktig `html_url` i stedet for GitHubs egen adresse (kommentar-POST/-GET og PR-svar). `null` = realistisk adresse (`https://github.com/<eier>/<repo>/...`, som GitHub gir). */
  htmlUrlOverride: string | null = null;

  handle(url: URL, init: RequestInit): Response | null {
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (url.host !== "api.github.com" || m === null) return null;
    const method = (init.method ?? "GET").toUpperCase();
    const rest = m[3] ?? "";
    const repoOwner = m[1]!;
    this.requests.push(`${method} ${rest}${url.search}`);
    for (const [key, status] of this.failures) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${rest}${url.search}`.includes(frag.join(" "))) return json(status, { message: "injected_failure" });
    }
    for (const [key, status] of this.failOnce) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${rest}${url.search}`.includes(frag.join(" "))) {
        this.failOnce.delete(key);
        return json(status, { message: "injected_failure_once" });
      }
    }
    // GitHub gir `html_url` som `https://github.com/<eier>/<repo>/pull/<nummer>` (PR) og `.../issues/<nummer>#issuecomment-<id>` (kommentar); `htmlUrlOverride` simulerer en annen/fiendtlig verdi.
    const prUrl = (n: number): string => this.htmlUrlOverride ?? `https://github.com/${repoOwner}/${m[2]}/pull/${n}`;
    const commentUrl = (issue: number, id: number): string => this.htmlUrlOverride ?? `https://github.com/${repoOwner}/${m[2]}/issues/${issue}#issuecomment-${id}`;
    const view = (pr: FakePr) => ({
      number: pr.number, title: pr.title, state: pr.state, draft: pr.draft, head: { ref: pr.head, sha: this.branches.get(pr.head) ?? "sha-unknown", label: `${pr.headOwner ?? repoOwner}:${pr.head}` }, base: { ref: pr.base },
      html_url: prUrl(pr.number), merged: pr.merged, mergeable: null, mergeable_state: null
    });
    let b = /^\/branches\/(.+)$/.exec(rest);
    if (b !== null && method === "GET") {
      const name = decodeURIComponent(b[1]!);
      const sha = this.branches.get(name);
      return sha === undefined ? json(404, { message: "Branch not found" }) : json(200, { name, commit: { sha }, protected: false });
    }
    if (rest === "/pulls" && method === "GET") {
      const head = url.searchParams.get("head");
      const base = url.searchParams.get("base");
      const list = this.prs.filter((p) => p.state === (url.searchParams.get("state") ?? "open") && (head === null || `${p.headOwner ?? repoOwner}:${p.head}` === head) && (base === null || p.base === base));
      return json(200, list.map(view));
    }
    if (rest === "/pulls" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { title: string; head: string; base: string; body?: string };
      const colon = body.head.indexOf(":");
      const headOwner = colon >= 0 ? body.head.slice(0, colon) : null;
      const headRef = colon >= 0 ? body.head.slice(colon + 1) : body.head;
      const sameRepo = headOwner === null || headOwner === repoOwner;
      const headExists = sameRepo ? this.branches.has(headRef) : this.forkBranches.has(body.head);
      const invalid = (field: string): Response => json(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", field, code: "invalid" }], documentation_url: "https://docs.github.example.invalid/rest/pulls/pulls", status: "422" });
      if (!headExists) return invalid("head");
      if (!this.branches.has(body.base)) return invalid("base");
      if (this.prs.some((p) => p.state === "open" && p.head === headRef && (p.headOwner ?? null) === (sameRepo ? null : headOwner) && p.base === body.base)) {
        if (this.duplicateStyle === "documented") {
          return json(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${headOwner ?? repoOwner}:${headRef}.` }], documentation_url: "https://docs.github.example.invalid/rest/pulls/pulls", status: "422" });
        }
        if (this.duplicateStyle === "opaque") return json(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "Ugyldig kombinasjon" }], status: "422" });
        return json(422, { message: "Validation Failed: A pull request already exists for this head and base" });
      }
      const pr: FakePr = { number: this.nextNumber++, title: body.title, state: "open", draft: this.forceDraft, head: headRef, headOwner: sameRepo ? null : headOwner, base: this.forceBase ?? body.base, merged: false, body: body.body ?? null };
      this.prs.push(pr);
      return json(201, { number: pr.number, html_url: prUrl(pr.number) });
    }
    // WP-AUTH2b: kommentarer (`POST /issues/{n}/comments` skriver, `GET /issues/comments/{id}` leser)
    b = /^\/issues\/(\d+)\/comments$/.exec(rest);
    if (b !== null && method === "POST") {
      const issue = Number(b[1]);
      if (!this.issues.has(issue)) return json(404, { message: "Not Found" });
      const text = (JSON.parse(String(init.body)) as { body: string }).body;
      const id = this.nextCommentId++;
      if (!this.ignoreComment) this.comments.set(id, { id, issue: this.commentOnIssue ?? issue, body: this.normalizeBody ? text.replace(/\r\n/g, "\n").trim() : text });
      return json(201, { id, html_url: commentUrl(this.commentOnIssue ?? issue, id) });
    }
    b = /^\/issues\/comments\/(\d+)$/.exec(rest);
    if (b !== null && method === "GET") {
      const comment = this.comments.get(Number(b[1]));
      if (comment === undefined) return json(404, { message: "Not Found" });
      return json(200, { id: comment.id, issue_url: `https://api.github.example.invalid/repos/${repoOwner}/${m[2]}/issues/${comment.issue}`, html_url: commentUrl(comment.issue, comment.id), body: comment.body });
    }
    b = /^\/pulls\/(\d+)$/.exec(rest);
    if (b !== null) {
      const pr = this.prs.find((p) => p.number === Number(b![1]));
      if (pr === undefined) return json(404, { message: "Not Found" });
      if (method === "GET") return json(200, view(pr));
      if (method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as { state?: "open" | "closed"; title?: string };
        if (patch.state !== undefined) pr.state = patch.state;
        if (patch.title !== undefined) pr.title = patch.title;
        return json(200, view(pr));
      }
    }
    return json(404, { message: `fake_github_unhandled ${method} ${rest}` });
  }
}

/**
 * `driveId` satt = filen ligger i en DELT stasjon: leverandøren svarer 404 på et kall uten `supportsAllDrives=true` (Googles guide for delte stasjoner; fiksrunde 3, M2).
 * `capabilities` (fiksrunde 3, L7): kun de to feltene Jarvis ber om; utelatt felt = fakeen svarer `true`. Settes et av dem til `false`, svarer fakeen 403 på en `trash`/`untrash` (som leverandøren for en bruker uten rett).
 * `explicitlyTrashed`: utelatt = lik `trashed`; `false` sammen med `trashed: true` modellerer en fil som ligger i papirkurven KUN fordi en forelder gjør det (Googles beskrivelse av feltet).
 */
export interface FakeFile {
  id: string; name: string; mimeType: string; trashed: boolean; parents: string[]; headRevisionId: string | null; modifiedTime: string; content: string; driveId?: string;
  capabilities?: { canTrash?: boolean; canUntrash?: boolean }; explicitlyTrashed?: boolean;
}

/** Den KANONISKE id-en til rotmappen (My Drive). Aliaset `root` aksepteres av leverandøren, men svarene bærer alltid denne. */
export const FAKE_DRIVE_ROOT_ID = "0Aroot-canonical-id";

export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  readonly requests: string[] = [];
  private seq = 1;
  private clock = 0;
  failures = new Map<string, number>();
  /** Som `failures`, men KUN første treff (forsinket replikering). */
  failOnce = new Map<string, number>();
  /** `rename` svarer OK men endrer ingenting (en leverandør som ikke oppfyller kallet). */
  ignoreRename = false;
  /** `trash` svarer OK men legger ikke filen i papirkurven (en leverandør som ikke oppfyller kallet). */
  ignoreTrash = false;
  /** Flytting legger OGSÅ filen i papirkurven (en uventet bivirkning som `trashed unchanged` må fange). */
  trashOnMove = false;
  /** Filer får aldri revisjons-ID (Google-egne dokumenttyper). */
  noRevisions = false;
  /** `files.create` svarer OK, men oppretter en vanlig fil i stedet for en mappe (en leverandør som ikke oppfyller kallet; WP-AUTH2b). */
  ignoreFolderType = false;
  /** `untrash` (`trashed: false`) svarer OK men gjenoppretter ikke filen (en leverandør som ikke oppfyller kallet; WP-AUTH2b). */
  ignoreUntrash = false;
  /** Gjenoppretting flytter OGSÅ filen til rotmappen (en uventet bivirkning som `parents unchanged` må fange; WP-AUTH2b). */
  moveToRootOnUntrash = false;

  constructor() {
    this.put({ id: FAKE_DRIVE_ROOT_ID, name: "Min disk", mimeType: "application/vnd.google-apps.folder", parents: [] });
    this.put({ id: "folder-a", name: "Mappe A", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_DRIVE_ROOT_ID] });
    this.put({ id: "folder-b", name: "Mappe B", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_DRIVE_ROOT_ID] });
    this.put({ id: "file-1", name: "rapport.txt", mimeType: "text/plain", parents: ["folder-a"], content: "gammelt innhold" });
    this.put({ id: "note-1", name: "notat.txt", mimeType: "text/plain", parents: ["folder-a"], content: "x" });
  }

  put(file: Partial<FakeFile> & Pick<FakeFile, "id" | "name" | "mimeType" | "parents">): FakeFile {
    const full: FakeFile = { trashed: false, headRevisionId: this.noRevisions ? null : `rev-${(this.seq += 1)}`, modifiedTime: this.stamp(), content: "", ...file };
    this.files.set(full.id, full);
    return full;
  }

  private stamp(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, (this.clock += 1))).toISOString();
  }

  private touch(file: FakeFile, newRevision: boolean): void {
    file.modifiedTime = this.stamp();
    if (newRevision && !this.noRevisions) file.headRevisionId = `rev-${(this.seq += 1)}`;
  }

  /** Aliaset `root` oppløses til den kanoniske rot-id-en (overalt der en fil-/mappe-id godtas); alt annet er uendret. */
  private canonical(id: string): string {
    return id === "root" ? FAKE_DRIVE_ROOT_ID : id;
  }

  handle(url: URL, init: RequestInit): Response | null {
    const method = (init.method ?? "GET").toUpperCase();
    if (url.host === "oauth2.googleapis.com") return json(200, { access_token: "fake-access-token", expires_in: 3600 });
    if (url.host !== "www.googleapis.com") return null;
    this.requests.push(`${method} ${url.pathname}${url.search}`);
    for (const [key, status] of this.failures) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${url.pathname}${url.search}`.includes(frag.join(" "))) return json(status, { error: "injected_failure" });
    }
    for (const [key, status] of this.failOnce) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${url.pathname}${url.search}`.includes(frag.join(" "))) {
        this.failOnce.delete(key);
        return json(status, { error: "injected_failure_once" });
      }
    }
    /**
     * Leverandørens delvise svar (`fields`): `explicitlyTrashed` og `capabilities(...)` kommer KUN med når kallet ber om dem (og kun de underfeltene som er bedt om), som hos Drive. De syv grunnfeltene er alltid med (som før).
     * En fil uten `capabilities` svarer `true` på begge (ukjent hos fakeen), så eksisterende flyter er uendret.
     */
    const view = (f: FakeFile) => {
      const fields = url.searchParams.get("fields") ?? "";
      const asked = (/capabilities\(([^)]*)\)/.exec(fields)?.[1] ?? "").split(",").filter((x) => x !== "");
      const capabilities: Record<string, boolean> = {};
      if (asked.includes("canTrash")) capabilities["canTrash"] = f.capabilities?.canTrash ?? true;
      if (asked.includes("canUntrash")) capabilities["canUntrash"] = f.capabilities?.canUntrash ?? true;
      return {
        id: f.id, name: f.name, mimeType: f.mimeType, trashed: f.trashed, parents: f.parents, headRevisionId: f.headRevisionId, modifiedTime: f.modifiedTime,
        ...(fields.includes("explicitlyTrashed") ? { explicitlyTrashed: f.explicitlyTrashed ?? f.trashed } : {}),
        ...(asked.length > 0 ? { capabilities } : {})
      };
    };
    /** En fil i en delt stasjon finnes ikke for et kall uten `supportsAllDrives=true` (som hos leverandøren). */
    const hiddenWithoutAllDrives = (file: FakeFile | undefined): boolean => file?.driveId !== undefined && url.searchParams.get("supportsAllDrives") !== "true";
    let m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (m !== null) {
      const file = this.files.get(this.canonical(decodeURIComponent(m[1]!)));
      if (file === undefined || hiddenWithoutAllDrives(file)) return json(404, { error: "not_found" });
      if (method === "GET") return json(200, view(file));
      if (method === "PATCH") {
        const body = init.body !== undefined && init.body !== null && init.body !== "" ? (JSON.parse(String(init.body)) as { name?: string; trashed?: boolean }) : {};
        // L7: en bruker uten rett til å legge i/gjenopprette fra papirkurven får 403 fra leverandøren når kallet ville ENDRE tilstanden (kapabiliteten er `false`), og ingenting endres. At en uendret tilstand (en no-op) går igjennom
        // er en ANTAKELSE i fakeen (hva ekte Drive svarer er `NOT VERIFIED`).
        if ((body.trashed === true && !file.trashed && file.capabilities?.canTrash === false) || (body.trashed === false && file.trashed && file.capabilities?.canUntrash === false)) return json(403, { error: { code: 403, status: "PERMISSION_DENIED" } });
        if (body.name !== undefined && !this.ignoreRename) file.name = body.name;
        if (body.trashed !== undefined && !(this.ignoreTrash && body.trashed) && !(this.ignoreUntrash && !body.trashed)) file.trashed = body.trashed;
        if (body.trashed === false && this.moveToRootOnUntrash) file.parents = [FAKE_DRIVE_ROOT_ID];
        const add = url.searchParams.get("addParents");
        if (add !== null) {
          const remove = (url.searchParams.get("removeParents") ?? "").split(",").filter((x) => x !== "").map((x) => this.canonical(x));
          file.parents = [...file.parents.filter((p) => !remove.includes(p)), this.canonical(add)];
          if (this.trashOnMove) file.trashed = true;
        }
        this.touch(file, false);
        return json(200, { id: file.id, name: file.name, parents: file.parents, trashed: file.trashed });
      }
    }
    m = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (m !== null && method === "PATCH") {
      const file = this.files.get(this.canonical(decodeURIComponent(m[1]!)));
      if (file === undefined || hiddenWithoutAllDrives(file)) return json(404, { error: "not_found" });
      file.content = String(init.body ?? "");
      this.touch(file, true);
      return json(200, { id: file.id, name: file.name, headRevisionId: file.headRevisionId });
    }
    if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
      const text = String(init.body ?? "");
      const metaJson = /content-type: application\/json[^\r\n]*\r\n\r\n(\{[^\r\n]*\})\r\n/i.exec(text)?.[1] ?? "{}";
      const meta = JSON.parse(metaJson) as { name?: string; mimeType?: string; parents?: string[] };
      const file = this.put({ id: `new-${this.seq += 1}`, name: meta.name ?? "uten navn", mimeType: meta.mimeType ?? "text/plain", parents: (meta.parents ?? [FAKE_DRIVE_ROOT_ID]).map((p) => this.canonical(p)) });
      return json(200, { id: file.id, name: file.name, mimeType: file.mimeType, headRevisionId: file.headRevisionId });
    }
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      // WP-AUTH2b: `drive.create_folder` (metadata-only `files.create` with a JSON body; no upload).
      const meta = (init.body !== undefined && init.body !== null && init.body !== "" ? JSON.parse(String(init.body)) : {}) as { name?: string; mimeType?: string; parents?: string[] };
      const file = this.put({
        id: `new-${this.seq += 1}`, name: meta.name ?? "uten navn", mimeType: this.ignoreFolderType ? "text/plain" : meta.mimeType ?? "application/vnd.google-apps.folder",
        parents: (meta.parents ?? [FAKE_DRIVE_ROOT_ID]).map((p) => this.canonical(p))
      });
      return json(200, { id: file.id, name: file.name, mimeType: file.mimeType, parents: file.parents });
    }
    return json(404, { error: `fake_drive_unhandled ${method} ${url.pathname}` });
  }
}

export interface FakeEnvVar { id: string; key: string; value: string; type: string; target: string[]; updatedAt: number }

/** De tre dokumenterte svarformene til `GET /v10/projects/{idOrName}/env` (OpenAPI `filterProjectEnvs`, lest 2026-12-16) pluss to former leverandøren ikke dokumenterer (for fail-lukket-testene). */
export type FakeEnvListShape = "envs_pagination" | "array" | "envs_hidden" | "bare_envs";

/**
 * WP-AUTH2b: en tilstandsfull falsk Vercel (kun `GET /v10/projects/{id}/env` og `POST /v10/projects/{id}/env?upsert=true`, de to endepunktene `VercelTransport` bruker for `list_env`/`upsert_env`). Fiksrunde 3: listen
 * leses nå fra v10 (v9-stien gir 404, så en regresjon feiler høyt), og svarformen kan velges (`listShape`: de tre dokumenterte formene). Formen er den transporten tolker (`envs[]` med `id`, `key`, `type`, `target`, `updatedAt`;
 * `created` + `failed` ved upsert). Listen returnerer BEVISST også `value` (leverandøren sender den i listesvaret, og feltet er påkrevd i skjemaet): transporten skal fjerne den, og testene viser at verdien aldri når beviset.
 * Upsert-semantikken er en ANTAKELSE (samme nøkkel erstattes, ellers opprettes en ny): IKKE VERIFISERT mot ekte Vercel.
 */
export class FakeVercel {
  readonly projects = new Set<string>(["prj_synthetic"]);
  readonly envs: FakeEnvVar[] = [];
  readonly requests: string[] = [];
  /** De parsede JSON-kroppene til alle upsert-POST-er (for å vise NØYAKTIG hva transporten sendte: type, mål, ingen `visibility`). */
  readonly upserts: Array<Record<string, unknown>> = [];
  private seq = 0;
  private clock = 0;
  failures = new Map<string, number>();
  /** Som `failures`, men KUN første treff (forsinket replikering). */
  failOnce = new Map<string, number>();
  /** Svarformen til listen (standard: `{envs, pagination}` med `next: null`, som leverandøren dokumenterer for en fullstendig liste). */
  listShape: FakeEnvListShape = "envs_pagination";
  /** `pagination.next` for formen `envs_pagination` (et tall = flere sider finnes). */
  paginationNext: number | null = null;
  /** `hiddenProductionEnvCount` for formen `envs_hidden`. */
  hiddenProductionEnvCount = 0;
  /** Overstyrer HELE listesvaret (en ukjent/ødelagt form). `undefined` = bruk `listShape`. */
  rawListBody: unknown = undefined;
  /** Radene får feltet `visibility` (`secret` for `sensitive`/`secret`, ellers `config`), som i leverandørens nyere Config/Secret-modell. */
  withVisibility = false;
  /** Lar upsert svare 201 men med denne `failed`-listen (og lagre ingenting): en delvis/total avvisning hos leverandøren. `null` = ingen. */
  failedOnUpsert: unknown[] | null = null;
  /** Overstyrer HELE 201-svaret til upsert (f.eks. uten `failed`, eller med en `failed` som ikke er en liste). `undefined` = det normale svaret. */
  rawUpsertBody: unknown = undefined;
  /** Lar upsert svare med denne HTTP-feilen (og lagre ingenting), med leverandørens feilkode og en fritekst-melding som BEVISST inneholder den innsendte verdien (den skal aldri nå feilkoden). */
  refuseUpsert: { status: number; code: string } | null = null;
  /** upsert svarer OK men lagrer ingenting (en leverandør som ikke oppfyller kallet). */
  ignoreUpsert = false;
  /** upsert fjerner OGSÅ denne andre nøkkelen (en uventet bivirkning som `others.*` må fange). */
  dropOtherOnUpsert: string | null = null;
  /** upsert lagrer kun det første målet av de ønskede (en leverandør som ikke dekker alle mål). */
  keepFirstTargetOnly = false;
  /** upsert lagrer denne typen uansett hva som ble bedt (f.eks. `encrypted` = lesbar Config selv om en hemmelighet ble bedt). Overstyrer `storeAsPlain`. */
  storeAsType: string | null = null;
  /** upsert lagrer `plain` selv om en beskyttet type ble bedt (en leverandør som ikke beskytter verdien): en hemmelighet ville stått lesbar. */
  storeAsPlain = false;
  /** upsert på en EKSISTERENDE nøkkel flytter ikke `updatedAt` (en leverandør som ikke bumper tidsstempelet ved en uendret/ignorert skriving). */
  keepUpdatedAt = false;
  /** Første lesing ETTER en vellykket skriving gir denne statusen (forsinket replikering), deretter går alt som normalt. */
  failFirstReadAfterWrite: number | null = null;
  /** ALLE lesinger etter en vellykket skriving gir denne statusen (leverandøren nekter lesing etter skriving). */
  failReadsAfterWrite: number | null = null;
  private wrote = false;

  constructor() {
    this.add("OTHER_ONE", ["production"]);
    this.add("OTHER_TWO", ["production", "preview", "development"]);
  }

  add(key: string, target: string[], value = "annen-verdi", type = "encrypted"): FakeEnvVar {
    const env: FakeEnvVar = { id: `env-${(this.seq += 1)}`, key, value, type, target, updatedAt: this.stamp() };
    this.envs.push(env);
    return env;
  }

  private stamp(): number {
    return Date.UTC(2026, 0, 1, 0, 0, (this.clock += 1));
  }

  handle(url: URL, init: RequestInit): Response | null {
    if (url.host !== "api.vercel.com") return null;
    const method = (init.method ?? "GET").toUpperCase();
    this.requests.push(`${method} ${url.pathname}${url.search}`);
    for (const [key, status] of this.failures) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${url.pathname}${url.search}`.includes(frag.join(" "))) return json(status, { error: { code: "injected_failure" } });
    }
    for (const [key, status] of this.failOnce) {
      const [fm, ...frag] = key.split(" ");
      if (fm === method && `${url.pathname}${url.search}`.includes(frag.join(" "))) {
        this.failOnce.delete(key);
        return json(status, { error: { code: "injected_failure_once" } });
      }
    }
    const m = /^\/v(9|10)\/projects\/([^/]+)\/env$/.exec(url.pathname);
    if (m === null) return json(404, { error: { code: `fake_vercel_unhandled ${method} ${url.pathname}` } });
    if (!this.projects.has(decodeURIComponent(m[2]!))) return json(404, { error: { code: "not_found" } });
    // Fiksrunde 3 (M1): listen leses fra `GET /v10/projects/{id}/env` (`filterProjectEnvs`). v9-stien er IKKE implementert her (404 under), så en transport som fortsatt bruker den feiler høyt.
    if (method === "GET" && m[1] === "10") {
      if (this.wrote && this.failReadsAfterWrite !== null) return json(this.failReadsAfterWrite, { error: { code: "injected_read_after_write" } });
      if (this.wrote && this.failFirstReadAfterWrite !== null) {
        const status = this.failFirstReadAfterWrite;
        this.failFirstReadAfterWrite = null;
        return json(status, { error: { code: "injected_first_read_after_write" } });
      }
      if (this.rawListBody !== undefined) return json(200, this.rawListBody);
      const rows = this.envs.map((e) => ({
        id: e.id, key: e.key, value: e.value, type: e.type, target: e.target, updatedAt: e.updatedAt, securityIssues: [],
        ...(this.withVisibility ? { visibility: e.type === "sensitive" || e.type === "secret" ? "secret" : "config" } : {})
      }));
      if (this.listShape === "array") return json(200, rows);
      if (this.listShape === "envs_hidden") return json(200, { envs: rows, hiddenProductionEnvCount: this.hiddenProductionEnvCount });
      if (this.listShape === "bare_envs") return json(200, { envs: rows });
      return json(200, { envs: rows, pagination: { count: rows.length, next: this.paginationNext, prev: null } });
    }
    if (method === "POST" && m[1] === "10" && url.searchParams.get("upsert") === "true") {
      this.wrote = true;
      const body = JSON.parse(String(init.body)) as { key: string; value: string; type: string; target: string[] };
      this.upserts.push(body as unknown as Record<string, unknown>);
      if (this.refuseUpsert !== null) return json(this.refuseUpsert.status, { error: { code: this.refuseUpsert.code, message: `avvist verdi ${body.value}` } });
      if (this.failedOnUpsert !== null) return json(201, { created: [], failed: this.failedOnUpsert });
      if (this.rawUpsertBody !== undefined) return json(201, this.rawUpsertBody);
      const target = this.keepFirstTargetOnly ? body.target.slice(0, 1) : body.target;
      const type = this.storeAsType ?? (this.storeAsPlain ? "plain" : body.type);
      let created: FakeEnvVar;
      if (this.ignoreUpsert) {
        created = { id: `env-${(this.seq += 1)}`, key: body.key, value: body.value, type, target, updatedAt: this.stamp() };
      } else {
        const existing = this.envs.find((e) => e.key === body.key);
        if (existing !== undefined) Object.assign(existing, { value: body.value, type, target, ...(this.keepUpdatedAt ? {} : { updatedAt: this.stamp() }) });
        created = existing ?? this.add(body.key, target, body.value, type);
      }
      if (this.dropOtherOnUpsert !== null) {
        const index = this.envs.findIndex((e) => e.key === this.dropOtherOnUpsert);
        if (index >= 0) this.envs.splice(index, 1);
      }
      // `failed` er et PÅKREVD felt i 201-svaret (OpenAPI `createProjectEnv`): tom liste = alt gikk bra.
      return json(201, { created: { id: created.id, key: created.key }, failed: [] });
    }
    return json(404, { error: { code: `fake_vercel_unhandled ${method} ${url.pathname}${url.search}` } });
  }
}

/** Installerer en global `fetch` som ruter til de falske leverandørene; alt annet er en testfeil (aldri ekte nettverk). Returnerer en funksjon som fjerner stubben. */
export function installFakeVendors(vendors: { github?: FakeGithub; drive?: FakeDrive; vercel?: FakeVercel }): () => void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const response = vendors.github?.handle(url, init) ?? vendors.drive?.handle(url, init) ?? vendors.vercel?.handle(url, init) ?? null;
    if (response === null) throw new Error(`uventet_nettverkskall_i_test:${url.host}`);
    return response;
  }));
  return () => vi.unstubAllGlobals();
}

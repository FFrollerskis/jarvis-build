import type { JsonValue } from "@jarvis/contracts";
import { GithubTransport } from "@jarvis/tool-gateway";
import { GITHUB_MANIFEST } from "../../src/manifests/github.ts";
import { createGithubWorld, productionConnectorDefinitionsWith, type BridgeCompensation, type GithubWorld } from "../../src/testing.ts";
import type { BridgeRecipe, GatewayMode } from "./support.ts";

/**
 * WP-I2a: GitHub-oppskriften for `real_transport`-broen: den EKTE `GithubTransport` (uten rate limit-kontroller, som i alle transport-tester) og produksjonens `github`-definisjoner mot den falske leverandøren (`createGithubWorld`).
 * Eksempelparametrene peker på eksempelmålene verdenen har (`world.fixtures`); kompensasjonene er manifestets egne `compensating_action` (hver er et NYTT kall gjennom den samme gatewayen).
 */

interface Snapshot {
  branches: Array<{ name: string; sha: string }>;
  issues: Array<{ number: number; title: string; labels: string[] }>;
  pulls: Array<{ number: number; title: string }>;
}

const asSnapshot = (value: JsonValue): Snapshot => value as unknown as Snapshot;
const str = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");
const dataOf = (data: JsonValue | null): Record<string, JsonValue> => (data !== null && typeof data === "object" && !Array.isArray(data) ? data : {});

export function githubRecipe(world: GithubWorld = createGithubWorld()): BridgeRecipe {
  const f = world.fixtures;
  const repo = f.repo;
  const sampleParameters: Record<string, Record<string, JsonValue>> = {
    "github.get_branch": { repo, branch: "main" },
    "github.get_commit": { repo, ref: f.main_sha },
    "github.get_pull_request": { repo, pr_number: f.pr_number },
    "github.get_workflow_run": { repo, run_id: f.run_id },
    "github.list_branches": { repo },
    "github.list_pull_requests": { repo },
    "github.list_workflow_jobs": { repo, run_id: f.run_id },
    "github.list_workflow_runs": { repo },
    "github.read_issues": { repo },
    "github.read_repo_meta": { repo },
    "github.cancel_workflow_run": { repo, run_id: f.run_id },
    "github.comment_on_issue": { repo, issue_number: f.issue_number, body: "contract comment" },
    "github.create_branch": { repo, branch: f.created_branch, from_sha: f.main_sha },
    "github.create_issue": { repo, title: "contract issue" },
    "github.create_pr": { repo, branch: f.pr_head_branch, title: "contract pull request" },
    "github.delete_branch": { repo, branch: f.doomed_branch },
    "github.dispatch_workflow": { repo, workflow_id: f.workflow_id, ref: "main" },
    "github.merge_pr": { repo, pr_number: f.mergeable_pr_number },
    "github.request_reviewers": { repo, pr_number: f.pr_number, reviewers: ["sample-reviewer"] },
    "github.rerun_workflow_run": { repo, run_id: f.run_id },
    "github.set_labels": { repo, issue_number: f.label_issue_number, labels: ["contract-label"] },
    "github.update_issue": { repo, issue_number: f.issue_number, title: "contract issue update" },
    "github.update_pr": { repo, pr_number: f.pr_number, title: "contract pull request update" }
  };
  const compensations: Record<string, BridgeCompensation> = {
    "github.create_branch": ({ parameters }) => ({ action: "github.delete_branch", parameters: { repo, branch: str(parameters["branch"]) } }),
    "github.create_issue": ({ data }) => ({ action: "github.update_issue", parameters: { repo, issue_number: str(dataOf(data)["number"]), state: "closed" } }),
    "github.create_pr": ({ data }) => ({ action: "github.update_pr", parameters: { repo, pr_number: str(dataOf(data)["number"]), state: "closed" } }),
    "github.delete_branch": ({ parameters, before }) => {
      const prior = asSnapshot(before).branches.find((b) => b.name === str(parameters["branch"]));
      return prior === undefined ? null : { action: "github.create_branch", parameters: { repo, branch: prior.name, from_sha: prior.sha } };
    },
    "github.set_labels": ({ parameters, before }) => {
      const prior = asSnapshot(before).issues.find((i) => String(i.number) === str(parameters["issue_number"]));
      return prior === undefined ? null : { action: "github.set_labels", parameters: { repo, issue_number: str(parameters["issue_number"]), labels: prior.labels } };
    },
    "github.update_issue": ({ parameters, before }) => {
      const prior = asSnapshot(before).issues.find((i) => String(i.number) === str(parameters["issue_number"]));
      return prior === undefined ? null : { action: "github.update_issue", parameters: { repo, issue_number: str(parameters["issue_number"]), title: prior.title } };
    },
    "github.update_pr": ({ parameters, before }) => {
      const prior = asSnapshot(before).pulls.find((p) => String(p.number) === str(parameters["pr_number"]));
      return prior === undefined ? null : { action: "github.update_pr", parameters: { repo, pr_number: str(parameters["pr_number"]), title: prior.title } };
    },
    "github.cancel_workflow_run": () => ({ action: "github.rerun_workflow_run", parameters: { repo, run_id: f.run_id } }),
    "github.dispatch_workflow": () => ({ action: "github.cancel_workflow_run", parameters: { repo, run_id: f.run_id } }),
    "github.rerun_workflow_run": () => ({ action: "github.cancel_workflow_run", parameters: { repo, run_id: f.run_id } })
  };
  return {
    manifest: GITHUB_MANIFEST,
    world,
    transportClasses: [GithubTransport],
    definitions: (mode: GatewayMode) => productionConnectorDefinitionsWith({ transports: { github: new GithubTransport() }, classCExtensions: mode === "strictest" }).filter((d) => d.tool_id === "github"),
    credentialRef: "JARVIS_GITHUB_TOKEN",
    sampleParameters,
    compensations,
    // `github.delete_branch` har `step_up_required` (enhetssignert økt fra en eier-kanal): uten signerte identiteter nektes hver sletting før transporten. Nektelsen av en for svak økt vises i `bridge-safety.test.ts`.
    authStrength: "signed",
    deviations: ["oppskrift (github): alle identiteter kjører med auth_strength `signed` (enhetssignert økt), så step-up-sperren på `github.delete_branch` utøves aldri av kittet, og `proven` dekker ikke step-up for denne connectoren"]
  };
}

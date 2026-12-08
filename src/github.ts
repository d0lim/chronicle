import { Brand, Context, Data, type Effect } from "effect"
import type { DispatchOutcome, Millis, Repo, Run, Target } from "./domain.ts"

export type IssueNumber = Brand.Branded<number, "IssueNumber">
export const IssueNumber = Brand.nominal<IssueNumber>()
export type CommentId = Brand.Branded<number, "CommentId">
export const CommentId = Brand.nominal<CommentId>()

export class GitHubError extends Data.TaggedError("GitHubError")<{
  readonly op: string
  readonly status: number | undefined
  readonly message: string
}> {}

// Inactive covers a missing file and a disabled workflow. Chronicle stays silent for those instead of
// recording a failed backfill every slot.
export type Workflow =
  | { readonly _tag: "Active"; readonly source: string; readonly changedAt: Millis }
  | { readonly _tag: "Inactive"; readonly reason: "missing" | "disabled" }

// `mine` is true when Chronicle's own identity authored it. The identity itself never leaves this module.
export interface Issue {
  readonly number: IssueNumber
  readonly body: string
  readonly mine: boolean
}

export interface Comment {
  readonly id: CommentId
  readonly body: string
  readonly mine: boolean
}

export interface NewIssue {
  readonly title: string
  readonly body: string
  readonly labels: ReadonlyArray<string>
}

export interface GitHubShape {
  readonly workflow: (target: Target) => Effect.Effect<Workflow, GitHubError>
  readonly runs: (target: Target, since: Millis) => Effect.Effect<ReadonlyArray<Run>, GitHubError>
  // Never retried: a retry after an ambiguous failure could create a second run (R4).
  readonly dispatch: (target: Target) => Effect.Effect<DispatchOutcome, GitHubError>
  readonly issues: (repo: Repo, label: string) => Effect.Effect<ReadonlyArray<Issue>, GitHubError>
  readonly createIssue: (repo: Repo, issue: NewIssue) => Effect.Effect<IssueNumber, GitHubError>
  readonly comments: (repo: Repo, issue: IssueNumber, since: Millis) => Effect.Effect<ReadonlyArray<Comment>, GitHubError>
  readonly createComment: (repo: Repo, issue: IssueNumber, body: string) => Effect.Effect<CommentId, GitHubError>
  readonly updateComment: (repo: Repo, id: CommentId, body: string) => Effect.Effect<void, GitHubError>
}

export class GitHub extends Context.Service<GitHub, GitHubShape>()("chronicle/GitHub") {}

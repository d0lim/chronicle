import { Clock, Effect, Layer } from "effect"
import { type Repo, type Run, RunId, type Target, targetLabel } from "../src/domain.ts"
import { CommentId, GitHub, GitHubError, type GitHubShape, IssueNumber } from "../src/github.ts"

interface FakeComment {
  readonly id: CommentId
  body: string
  updatedAt: number
}

interface FakeIssue {
  readonly number: IssueNumber
  readonly title: string
  readonly body: string
  readonly labels: ReadonlyArray<string>
  readonly comments: Array<FakeComment>
}

export interface FakeRepoSpec {
  readonly workflows: Readonly<Record<string, { readonly yaml: string; readonly changedAt: string }>>
}

// In-memory GitHub storage behind the real service tag, so the real parser, reconciler and ledger codec run on top.
export const makeFakeGitHub = (spec: FakeRepoSpec) => {
  const runs = new Map<string, Array<Run>>()
  const calls = new Map<string, Array<{ readonly at: number; readonly accepted: boolean }>>()
  const rejections = new Map<string, { readonly status: number; readonly message: string }>()
  const disabled = new Set<string>()
  const loseNextResponse = new Set<string>()
  const failNextWrite = new Set<string>()
  const issues = new Map<string, Array<FakeIssue>>()
  let nextRun = 20_000_000_000
  let nextIssue = 1
  let nextComment = 1

  const repoKey = (repo: Repo) => `${repo.owner}/${repo.name}`
  const listOf = <A>(map: Map<string, Array<A>>, key: string) => {
    const list = map.get(key) ?? []
    map.set(key, list)
    return list
  }
  const write = (repo: Repo, op: string): Effect.Effect<void, GitHubError> =>
    failNextWrite.delete(repoKey(repo)) ? Effect.fail(new GitHubError({ op, status: 502, message: "Bad Gateway" })) : Effect.void
  const ledgerIssue = (t: Target) => issues.get(repoKey(t.repo))?.find((i) => i.title === `Chronicle ledger: ${t.workflow}`)

  const shape: GitHubShape = {
    workflow: (target) =>
      Effect.sync(() => {
        const wf = spec.workflows[targetLabel(target)]
        if (!wf) return { _tag: "Inactive", reason: "missing" } as const
        if (disabled.has(targetLabel(target))) return { _tag: "Inactive", reason: "disabled" } as const
        return { _tag: "Active", source: wf.yaml, changedAt: Date.parse(wf.changedAt) } as const
      }),
    runs: (target, since) => Effect.sync(() => listOf(runs, targetLabel(target)).filter((r) => r.createdAt >= since)),
    dispatch: (target) =>
      Effect.gen(function* () {
        const key = targetLabel(target)
        const at = yield* Clock.currentTimeMillis
        const rejection = rejections.get(key)
        listOf(calls, key).push({ at, accepted: !rejection })
        if (rejection) return { _tag: "Rejected", ...rejection } as const
        const id = RunId(nextRun++)
        const url = `https://github.com/${repoKey(target.repo)}/actions/runs/${id}`
        listOf(runs, key).push({ id, url, createdAt: at, origin: "chronicle" })
        if (loseNextResponse.delete(key)) return yield* new GitHubError({ op: "dispatch", status: undefined, message: "socket hang up" })
        return { _tag: "Created", run: { id, url } } as const
      }),
    issues: (repo, label) =>
      Effect.sync(() =>
        listOf(issues, repoKey(repo))
          .filter((i) => i.labels.includes(label))
          .map((i) => ({ number: i.number, body: i.body, mine: true })),
      ),
    createIssue: (repo, issue) =>
      write(repo, "createIssue").pipe(
        Effect.map(() => {
          const number = IssueNumber(nextIssue++)
          listOf(issues, repoKey(repo)).push({ number, ...issue, comments: [] })
          return number
        }),
      ),
    comments: (repo, number, since) =>
      Effect.sync(() =>
        (listOf(issues, repoKey(repo)).find((i) => i.number === number)?.comments ?? [])
          .filter((c) => c.updatedAt >= since)
          .map((c) => ({ id: c.id, body: c.body, mine: true })),
      ),
    createComment: (repo, number, body) =>
      Effect.gen(function* () {
        yield* write(repo, "createComment")
        const updatedAt = yield* Clock.currentTimeMillis
        const id = CommentId(nextComment++)
        listOf(issues, repoKey(repo))
          .find((i) => i.number === number)!
          .comments.push({ id, body, updatedAt })
        return id
      }),
    updateComment: (repo, id, body) =>
      Effect.gen(function* () {
        yield* write(repo, "updateComment")
        const updatedAt = yield* Clock.currentTimeMillis
        const comment = listOf(issues, repoKey(repo))
          .flatMap((i) => i.comments)
          .find((c) => c.id === id)!
        comment.body = body
        comment.updatedAt = updatedAt
      }),
  }

  return {
    layer: Layer.succeed(GitHub)(shape),
    scheduleRun: (target: Target, iso: string) => {
      const id = RunId(nextRun++)
      listOf(runs, targetLabel(target)).push({
        id,
        url: `https://github.com/${repoKey(target.repo)}/actions/runs/${id}`,
        createdAt: Date.parse(iso),
        origin: "schedule",
      })
    },
    dispatchCalls: (target: Target) => calls.get(targetLabel(target)) ?? [],
    runs: (target: Target) => runs.get(targetLabel(target)) ?? [],
    issueCount: (repo: Repo) => issues.get(repoKey(repo))?.length ?? 0,
    ledgerComments: (target: Target) => ledgerIssue(target)?.comments.map((c) => c.body) ?? [],
    editLedgerComment: (target: Target, index: number, edit: (body: string) => string) => {
      const comment = ledgerIssue(target)!.comments[index]!
      comment.body = edit(comment.body)
    },
    rejectDispatches: (target: Target, status: number, message: string) => rejections.set(targetLabel(target), { status, message }),
    disableWorkflow: (target: Target) => disabled.add(targetLabel(target)),
    loseNextDispatchResponse: (target: Target) => loseNextResponse.add(targetLabel(target)),
    failNextLedgerWrite: (target: Target) => failNextWrite.add(repoKey(target.repo)),
  }
}

export type FakeGitHub = ReturnType<typeof makeFakeGitHub>

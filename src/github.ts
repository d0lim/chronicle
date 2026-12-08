import { createPrivateKey, createSign } from "node:crypto"
import { Brand, Clock, Context, Data, Effect, Layer, Option, Redacted, Schedule, Schema } from "effect"
import { Headers, HttpClient, HttpClientRequest } from "effect/http"
import { type Auth, Settings } from "./config.ts"
import { type DispatchOutcome, type Millis, type Repo, type Run, RunId, type Target } from "./domain.ts"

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

const API_VERSION = "2026-03-10"
const REQUEST_TIMEOUT = "30 seconds"
const TOKEN_REFRESH_MARGIN = 5 * 60_000
const CACHE_IDLE_LIMIT = 2 * 3_600_000
const ERROR_MESSAGE_LIMIT = 500
// GitHub served a list that missed an issue created three seconds earlier (sandbox, 2026-12-08), so
// lists can lag behind writes. Reads merge this process's own writes for a while; restarts fall
// back to GitHub alone, which by then has caught up.
const OWN_WRITE_TTL = 10 * 60_000

export const appJwt = (appId: string, privateKeyPem: string, now: Millis): string => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const iat = Math.floor(now / 1000) - 60
  const iss = /^\d+$/.test(appId) ? Number(appId) : appId
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat, exp: iat + 600, iss })}`
  // node:crypto, because GitHub issues PKCS#1 keys and WebCrypto only imports PKCS#8.
  const signature = createSign("RSA-SHA256").update(unsigned).sign(createPrivateKey(privateKeyPem))
  return `${unsigned}.${signature.toString("base64url")}`
}

interface Reply {
  readonly status: number
  readonly headers: Headers.Headers
  readonly text: string
}

type Method = "GET" | "POST" | "PATCH"

interface ExchangeOptions {
  readonly body?: unknown
  readonly accept?: string
  readonly etag?: string
}

type Exchange = (op: string, method: Method, url: string, authorization: string, options?: ExchangeOptions) => Effect.Effect<Reply, GitHubError>

interface Page {
  readonly text: string
  readonly next: string | undefined
}

const WireWorkflow = Schema.Struct({ state: Schema.String, path: Schema.String, updated_at: Schema.String })
const WireCommits = Schema.Array(Schema.Struct({ commit: Schema.Struct({ committer: Schema.Struct({ date: Schema.String }) }) }))
const WireRepo = Schema.Struct({ default_branch: Schema.String })
const WireLogin = Schema.Struct({ login: Schema.String })
const WireRun = Schema.Struct({
  id: Schema.Number,
  event: Schema.String,
  created_at: Schema.String,
  html_url: Schema.String,
  actor: Schema.NullOr(WireLogin),
})
const WireRuns = Schema.Struct({ workflow_runs: Schema.Array(WireRun) })
const WireDispatch = Schema.Struct({ workflow_run_id: Schema.Number, html_url: Schema.String })
const WireIssue = Schema.Struct({
  number: Schema.Number,
  body: Schema.NullOr(Schema.String),
  user: Schema.NullOr(WireLogin),
  pull_request: Schema.optional(Schema.Unknown),
})
const WireComment = Schema.Struct({ id: Schema.Number, body: Schema.String, user: Schema.NullOr(WireLogin) })
const WireCreated = Schema.Struct({ id: Schema.Number })
const WireIssueCreated = Schema.Struct({ number: Schema.Number })
const WireApp = Schema.Struct({ slug: Schema.String })
const WireInstallation = Schema.Struct({ id: Schema.Number })
const WireAccessToken = Schema.Struct({ token: Schema.String, expires_at: Schema.String })

const decode =
  <S extends Schema.Decoder<unknown>>(schema: S, op: string) =>
  (text: string): Effect.Effect<S["Type"], GitHubError> =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError((e) => new GitHubError({ op, status: undefined, message: `unexpected response: ${e.message}` })),
    ) as Effect.Effect<S["Type"], GitHubError>

const errorMessage = (text: string): string => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string") {
      return parsed.message.slice(0, ERROR_MESSAGE_LIMIT)
    }
  } catch {}
  return text.slice(0, ERROR_MESSAGE_LIMIT)
}

const isoSeconds = (t: Millis) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z")

const retryable = (e: GitHubError) => e.status === undefined || e.status === 429 || e.status >= 500

const idempotent = <A>(effect: Effect.Effect<A, GitHubError>) =>
  effect.pipe(Effect.retry({ schedule: Schedule.exponential("1 second"), times: 2, while: retryable }))

const rateLimited = (res: Reply) =>
  res.status === 429 ||
  (res.status === 403 && (Headers.get(res.headers, "x-ratelimit-remaining").pipe(Option.contains("0")) || Headers.has(res.headers, "retry-after")))

const make = Effect.gen(function* () {
  const { auth, apiUrl } = yield* Settings
  const client = yield* HttpClient.HttpClient
  const etags = new Map<string, { etag: string; page: Page; usedAt: number }>()
  const own = ownWrites()

  const exchange: Exchange = (op, method, url, authorization, options = {}) => {
    let request = HttpClientRequest.make(method)(url.startsWith("http") ? url : `${apiUrl}${url}`, {
      headers: {
        authorization,
        accept: options.accept ?? "application/vnd.github+json",
        "x-github-api-version": API_VERSION,
        "user-agent": "chronicle",
        ...(options.etag ? { "if-none-match": options.etag } : {}),
      },
    })
    if (options.body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, options.body)
    return client.execute(request).pipe(
      Effect.flatMap((res) => Effect.map(res.text, (text): Reply => ({ status: res.status, headers: res.headers, text }))),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((e) => new GitHubError({ op, status: undefined, message: e.message })),
      Effect.tap((res) =>
        Effect.logDebug("github request").pipe(
          Effect.annotateLogs({
            op,
            method,
            status: res.status,
            rateUsed: Option.getOrElse(Headers.get(res.headers, "x-ratelimit-used"), () => ""),
            rateRemaining: Option.getOrElse(Headers.get(res.headers, "x-ratelimit-remaining"), () => ""),
          }),
        ),
      ),
    )
  }

  const credentials = auth._tag === "Token" ? tokenCredentials(auth.token, exchange) : appCredentials(auth, exchange)

  const failure = (op: string, res: Reply) => new GitHubError({ op, status: res.status, message: errorMessage(res.text) })

  const authorized = (op: string, repo: Repo, method: Method, url: string, options?: ExchangeOptions) =>
    Effect.gen(function* () {
      const res = yield* exchange(op, method, url, `Bearer ${yield* credentials.token(repo)}`, options)
      if (res.status === 401) credentials.forget(repo)
      return res
    })

  // A 304 replays the cached body and costs no rate limit. Correctness never depends on this cache.
  const get = (op: string, repo: Repo, url: string, accept?: string): Effect.Effect<Page | undefined, GitHubError> =>
    idempotent(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        for (const [key, cached] of etags) if (now - cached.usedAt > CACHE_IDLE_LIMIT) etags.delete(key)
        const key = `${accept ?? ""} ${url}`
        const cached = etags.get(key)
        const res = yield* authorized(op, repo, "GET", url, { ...(accept ? { accept } : {}), ...(cached ? { etag: cached.etag } : {}) })
        if (res.status === 304 && cached) {
          cached.usedAt = now
          return cached.page
        }
        if (res.status === 404) return undefined
        if (res.status !== 200) return yield* failure(op, res)
        const page: Page = {
          text: res.text,
          next: Option.getOrUndefined(Headers.get(res.headers, "link").pipe(Option.flatMapNullishOr((l) => /<([^>]+)>;\s*rel="next"/.exec(l)?.[1]))),
        }
        const etag = Headers.get(res.headers, "etag")
        if (Option.isSome(etag)) etags.set(key, { etag: etag.value, page, usedAt: now })
        return page
      }),
    )

  const getFound = (op: string, repo: Repo, url: string, accept?: string) =>
    Effect.flatMap(get(op, repo, url, accept), (page) =>
      page ? Effect.succeed(page) : Effect.fail(new GitHubError({ op, status: 404, message: `${url} not found` })),
    )

  const getPages = <A>(op: string, repo: Repo, url: string, items: (text: string) => Effect.Effect<ReadonlyArray<A>, GitHubError>) =>
    Effect.gen(function* () {
      const all: Array<A> = []
      let next: string | undefined = url
      while (next !== undefined) {
        const page: Page = yield* getFound(op, repo, next)
        all.push(...(yield* items(page.text)))
        next = page.next
      }
      return all
    })

  const send = (op: string, repo: Repo, method: "POST" | "PATCH", url: string, body: unknown, expected: number) =>
    Effect.flatMap(authorized(op, repo, method, url, { body }), (res) =>
      res.status === expected ? Effect.succeed(res.text) : Effect.fail(failure(op, res)),
    )

  const base = (repo: Repo) => `/repos/${repo.owner}/${repo.name}`
  const workflowUrl = (t: Target) => `${base(t.repo)}/actions/workflows/${encodeURIComponent(t.workflow)}`

  const shape: GitHubShape = {
    workflow: (target) =>
      Effect.gen(function* () {
        const meta = yield* get("workflow", target.repo, workflowUrl(target))
        if (!meta) return { _tag: "Inactive", reason: "missing" } as const
        const wf = yield* decode(WireWorkflow, "workflow")(meta.text)
        if (wf.state !== "active") return { _tag: "Inactive", reason: "disabled" } as const
        const commits = yield* getFound("commits", target.repo, `${base(target.repo)}/commits?${new URLSearchParams({ path: wf.path, per_page: "1" })}`)
        const committed = (yield* decode(WireCommits, "commits")(commits.text))[0]?.commit.committer.date
        const contents = yield* get("contents", target.repo, `${base(target.repo)}/contents/${wf.path}`, "application/vnd.github.raw+json")
        if (!contents) return { _tag: "Inactive", reason: "missing" } as const
        // The later of the two: overshooting only forgives a few old drops, undershooting would
        // back-judge old slots against a new cron.
        const changedAt = Math.max(Date.parse(wf.updated_at), committed ? Date.parse(committed) : 0)
        return { _tag: "Active", source: contents.text, changedAt } as const
      }),

    runs: (target, since) =>
      Effect.gen(function* () {
        const login = yield* credentials.login
        const url = `${workflowUrl(target)}/runs?${new URLSearchParams({ created: `>=${isoSeconds(since)}`, per_page: "100" })}`
        const runs = yield* getPages("runs", target.repo, url, (text) => Effect.map(decode(WireRuns, "runs")(text), (p) => p.workflow_runs))
        const listed = runs.flatMap((r): Array<Run> => {
          const origin = r.event === "schedule" ? "schedule" : r.event === "workflow_dispatch" && r.actor?.login === login ? "chronicle" : undefined
          return origin ? [{ id: RunId(r.id), url: r.html_url, createdAt: Date.parse(r.created_at), origin }] : []
        })
        const mine = (yield* own.runs(target)).filter((r) => r.createdAt >= since)
        return mergeBy(listed, mine, (r) => r.id)
      }),

    dispatch: (target) =>
      Effect.gen(function* () {
        const repo = yield* getFound("repo", target.repo, base(target.repo))
        const { default_branch } = yield* decode(WireRepo, "repo")(repo.text)
        const res = yield* authorized("dispatch", target.repo, "POST", `${workflowUrl(target)}/dispatches`, {
          body: { ref: default_branch, return_run_details: true },
        })
        if (res.status === 200) {
          const created = yield* decode(WireDispatch, "dispatch")(res.text)
          yield* own.addRun(target, {
            id: RunId(created.workflow_run_id),
            url: created.html_url,
            createdAt: yield* Clock.currentTimeMillis,
            origin: "chronicle",
          })
          return { _tag: "Created", run: { id: RunId(created.workflow_run_id), url: created.html_url } } as const
        }
        // 401 and rate limiting say nothing about the workflow, so they stay retryable on the next tick.
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && !rateLimited(res)) {
          return { _tag: "Rejected", status: res.status, message: errorMessage(res.text) } as const
        }
        return yield* failure("dispatch", res)
      }),

    issues: (repo, label) =>
      Effect.gen(function* () {
        const login = yield* credentials.login
        const url = `${base(repo)}/issues?${new URLSearchParams({ labels: label, state: "all", per_page: "100" })}`
        const issues = yield* getPages("issues", repo, url, decode(Schema.Array(WireIssue), "issues"))
        const listed = issues
          .filter((i) => i.pull_request === undefined)
          .map((i): Issue => ({ number: IssueNumber(i.number), body: i.body ?? "", mine: i.user?.login === login }))
        return mergeBy(listed, yield* own.issues(repo, label), (i) => i.number)
      }),

    createIssue: (repo, issue) =>
      send("createIssue", repo, "POST", `${base(repo)}/issues`, issue, 201).pipe(
        Effect.flatMap(decode(WireIssueCreated, "createIssue")),
        Effect.map((i) => IssueNumber(i.number)),
        Effect.tap((number) =>
          Effect.forEach(issue.labels, (label) => own.addIssue(repo, label, { number, body: issue.body, mine: true }), {
            discard: true,
          }),
        ),
      ),

    comments: (repo, issue, since) =>
      Effect.gen(function* () {
        const login = yield* credentials.login
        const url = `${base(repo)}/issues/${issue}/comments?${new URLSearchParams({ since: isoSeconds(since), per_page: "100" })}`
        const comments = yield* getPages("comments", repo, url, decode(Schema.Array(WireComment), "comments"))
        const listed = comments.map((c): Comment => ({ id: CommentId(c.id), body: c.body, mine: c.user?.login === login }))
        return yield* own.comments(repo, issue, listed)
      }),

    createComment: (repo, issue, body) =>
      send("createComment", repo, "POST", `${base(repo)}/issues/${issue}/comments`, { body }, 201).pipe(
        Effect.flatMap(decode(WireCreated, "createComment")),
        Effect.map((c) => CommentId(c.id)),
        Effect.tap((id) => own.writeComment(repo, issue, id, body)),
      ),

    updateComment: (repo, id, body) =>
      idempotent(send("updateComment", repo, "PATCH", `${base(repo)}/issues/comments/${id}`, { body }, 200)).pipe(
        Effect.tap(() => own.writeComment(repo, undefined, id, body)),
        Effect.asVoid,
      ),
  }
  return shape
})


const repoKey = (repo: Repo) => `${repo.owner}/${repo.name}`
const targetKey = (t: Target) => `${repoKey(t.repo)}/${t.workflow}`

const mergeBy = <A, K>(listed: ReadonlyArray<A>, mine: ReadonlyArray<A>, key: (a: A) => K): Array<A> => {
  const seen = new Set(listed.map(key))
  return [...listed, ...mine.filter((a) => !seen.has(key(a)))]
}

const ownWrites = () => {
  const lists = new Map<string, Array<{ readonly value: unknown; readonly at: Millis }>>()
  const bodies = new Map<CommentId, { readonly body: string; readonly at: Millis }>()
  const add = (key: string, value: unknown) =>
    Effect.map(Clock.currentTimeMillis, (at) => void lists.set(key, [...(lists.get(key) ?? []), { value, at }]))
  const recent = <A>(key: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const kept = (lists.get(key) ?? []).filter((w) => now - w.at < OWN_WRITE_TTL)
      lists.set(key, kept)
      return kept.map((w) => w.value as A)
    })
  return {
    addRun: (target: Target, run: Run) => add(`runs ${targetKey(target)}`, run),
    runs: (target: Target) => recent<Run>(`runs ${targetKey(target)}`),
    addIssue: (repo: Repo, label: string, issue: Issue) => add(`issues ${repoKey(repo)} ${label}`, issue),
    issues: (repo: Repo, label: string) => recent<Issue>(`issues ${repoKey(repo)} ${label}`),
    writeComment: (repo: Repo, issue: IssueNumber | undefined, id: CommentId, body: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis
        bodies.set(id, { body, at })
        if (issue !== undefined) yield* add(`comments ${repoKey(repo)}#${issue}`, id)
      }),
    // A comment body this process wrote recently beats a listed body that may predate the write.
    comments: (repo: Repo, issue: IssueNumber, listed: ReadonlyArray<Comment>) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const fresh = (id: CommentId) => {
          const b = bodies.get(id)
          return b && now - b.at < OWN_WRITE_TTL ? b.body : undefined
        }
        const revised = listed.map((c) => ({ ...c, body: fresh(c.id) ?? c.body }))
        const created = (yield* recent<CommentId>(`comments ${repoKey(repo)}#${issue}`)).flatMap((id): Array<Comment> => {
          const body = fresh(id)
          return body === undefined ? [] : [{ id, body, mine: true }]
        })
        return mergeBy(revised, created, (c) => c.id)
      }),
  }
}

interface Credentials {
  readonly token: (repo: Repo) => Effect.Effect<string, GitHubError>
  readonly login: Effect.Effect<string, GitHubError>
  readonly forget: (repo: Repo) => void
}

const expectStatus = <S extends Schema.Decoder<unknown>>(op: string, schema: S, expected = 200) => (res: Reply) =>
  res.status === expected
    ? decode(schema, op)(res.text)
    : Effect.fail(new GitHubError({ op, status: res.status, message: errorMessage(res.text) }))

const memo = <A>(effect: Effect.Effect<A, GitHubError>): Effect.Effect<A, GitHubError> => {
  let value: Option.Option<A> = Option.none()
  return Effect.suspend(() =>
    Option.isSome(value) ? Effect.succeed(value.value) : Effect.tap(effect, (a) => Effect.sync(() => (value = Option.some(a)))),
  )
}

const tokenCredentials = (token: Redacted.Redacted, exchange: Exchange): Credentials => {
  const bearer = `Bearer ${Redacted.value(token)}`
  return {
    token: () => Effect.succeed(Redacted.value(token)),
    login: memo(Effect.flatMap(exchange("login", "GET", "/user", bearer), expectStatus("login", WireLogin)).pipe(Effect.map((u) => u.login))),
    forget: () => {},
  }
}

const appCredentials = (auth: Extract<Auth, { _tag: "App" }>, exchange: Exchange): Credentials => {
  // Operators often paste a PEM into an env var with literal "\n" sequences.
  const pem = Redacted.value(auth.privateKey).replace(/\\n/g, "\n")
  const jwt = Effect.map(Clock.currentTimeMillis, (now) => `Bearer ${appJwt(auth.appId, pem, now)}`)
  const installations = new Map<string, number>()
  const tokens = new Map<number, { readonly token: string; readonly expiresAt: Millis }>()
  const installation = (repo: Repo) =>
    Effect.gen(function* () {
      const known = installations.get(repoKey(repo))
      if (known !== undefined) return known
      const res = yield* exchange("installation", "GET", `/repos/${repo.owner}/${repo.name}/installation`, yield* jwt)
      const { id } = yield* expectStatus("installation", WireInstallation)(res)
      installations.set(repoKey(repo), id)
      return id
    })

  return {
    token: (repo) =>
      Effect.gen(function* () {
        const id = yield* installation(repo)
        const now = yield* Clock.currentTimeMillis
        const cached = tokens.get(id)
        if (cached && now < cached.expiresAt - TOKEN_REFRESH_MARGIN) return cached.token
        const res = yield* exchange("accessToken", "POST", `/app/installations/${id}/access_tokens`, yield* jwt)
        const created = yield* expectStatus("accessToken", WireAccessToken, 201)(res)
        tokens.set(id, { token: created.token, expiresAt: Date.parse(created.expires_at) })
        return created.token
      }),
    login: memo(
      Effect.flatMap(jwt, (bearer) => exchange("app", "GET", "/app", bearer)).pipe(
        Effect.flatMap(expectStatus("app", WireApp)),
        Effect.map((app) => `${app.slug}[bot]`),
      ),
    ),
    forget: (repo) => {
      const id = installations.get(repoKey(repo))
      if (id !== undefined) tokens.delete(id)
    },
  }
}

export class GitHub extends Context.Service<GitHub, GitHubShape>()("chronicle/GitHub") {
  static readonly layer = Layer.effect(this, make)
}

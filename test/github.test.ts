import { afterEach, describe, expect, test } from "bun:test"
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto"
import { Effect, Layer, Redacted, Result } from "effect"
import { FetchHttpClient } from "effect/http"
import { defaultTiming, parseTarget, Settings } from "../src/config.ts"
import { RunId } from "../src/domain.ts"
import { appJwt, CommentId, GitHub, type GitHubShape, IssueNumber } from "../src/github.ts"

const target = Result.getOrThrow(parseTarget("d0lim/billing/sync.yml"))

describe("App JWT", () => {
  for (const type of ["pkcs1", "pkcs8"] as const) {
    test(`signs RS256 claims GitHub accepts with a ${type} key`, () => {
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type, format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      })
      const now = Date.parse("2026-12-08T10:00:00Z")
      const [header, payload, signature] = appJwt("123456", privateKey, now).split(".")
      const json = (part: string | undefined) => JSON.parse(Buffer.from(part!, "base64url").toString())
      expect(json(header)).toEqual({ alg: "RS256", typ: "JWT" })
      expect(json(payload)).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: 123456 })
      const signed = verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), createPublicKey(privateKey), Buffer.from(signature!, "base64url"))
      expect(signed).toBe(true)
    })
  }
})

interface Seen {
  readonly method: string
  readonly path: string
  readonly ifNoneMatch: string | null
  readonly authorization: string | null
}

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => server?.stop(true))

const serve = (handler: (req: Request, url: URL) => Response) => {
  const seen: Array<Seen> = []
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      seen.push({
        method: req.method,
        path: url.pathname + url.search,
        ifNoneMatch: req.headers.get("if-none-match"),
        authorization: req.headers.get("authorization"),
      })
      if (url.pathname === "/user") return Response.json({ login: "chronicle-bot" })
      if (url.pathname === "/repos/d0lim/billing") return Response.json({ default_branch: "main" }, { headers: { etag: '"repo"' } })
      return handler(req, url)
    },
  })
  const settings = Layer.succeed(Settings)({
    targets: [target],
    timing: defaultTiming,
    auth: { _tag: "Token", token: Redacted.make("t0ken") },
    apiUrl: `http://localhost:${server.port}`,
  })
  const run = <A, E>(f: (gh: GitHubShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* f(yield* GitHub)
      }).pipe(Effect.provide(GitHub.layer.pipe(Layer.provide([settings, FetchHttpClient.layer])))),
    )
  return { seen, run }
}

const dispatches = (seen: ReadonlyArray<Seen>) => seen.filter((s) => s.method === "POST" && s.path.endsWith("/dispatches"))

describe("dispatch", () => {
  test("a 200 with run details is Created with the run link", async () => {
    const gh = serve(() => Response.json({ workflow_run_id: 42, run_url: "x", html_url: "https://github.com/d0lim/billing/actions/runs/42" }))
    expect(await gh.run((g) => g.dispatch(target))).toEqual({
      _tag: "Created",
      run: { id: RunId(42), url: "https://github.com/d0lim/billing/actions/runs/42" },
    })
    expect(gh.seen.find((s) => s.path.endsWith("/dispatches"))?.authorization).toBe("Bearer t0ken")
  })

  test("a 4xx about the workflow is Rejected with GitHub's message", async () => {
    const gh = serve(() => Response.json({ message: "Workflow does not have 'workflow_dispatch' trigger" }, { status: 422 }))
    expect(await gh.run((g) => g.dispatch(target))).toEqual({
      _tag: "Rejected",
      status: 422,
      message: "Workflow does not have 'workflow_dispatch' trigger",
    })
  })

  for (const [name, response] of [
    ["a 500", () => new Response("oops", { status: 500 })],
    ["a 429", () => new Response("slow down", { status: 429 })],
    ["a rate-limited 403", () => Response.json({ message: "rate limit" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } })],
    ["a 401", () => Response.json({ message: "Bad credentials" }, { status: 401 })],
  ] as const) {
    test(`${name} is a GitHubError and the POST is sent exactly once`, async () => {
      const gh = serve(response)
      const error = await gh.run((g) => Effect.flip(g.dispatch(target)))
      expect(error._tag).toBe("GitHubError")
      expect(dispatches(gh.seen)).toHaveLength(1)
    })
  }
})

describe("reads", () => {
  test("an unchanged workflow is revalidated with its ETag and the cached file is reused", async () => {
    const gh = serve((req, url) => {
      if (url.pathname.endsWith("/actions/workflows/sync.yml")) {
        return Response.json({ state: "active", path: ".github/workflows/sync.yml", updated_at: "2026-12-08T14:44:01.000+09:00" })
      }
      if (url.pathname.endsWith("/commits")) return Response.json([{ commit: { committer: { date: "2026-12-08T05:50:00Z" } } }])
      if (req.headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } })
      return new Response('on:\n  schedule:\n    - cron: "*/15 * * * *"\n', { headers: { etag: '"v1"' } })
    })
    const [first, second] = await gh.run((g) => Effect.all([g.workflow(target), g.workflow(target)]))
    expect(first).toEqual({ _tag: "Active", source: 'on:\n  schedule:\n    - cron: "*/15 * * * *"\n', changedAt: Date.parse("2026-12-08T05:50:00Z") })
    expect(second).toEqual(first)
    expect(gh.seen.filter((s) => s.path.includes("/contents/") && s.ifNoneMatch === '"v1"').length).toBeGreaterThan(0)
  })

  test("a disabled or missing workflow is Inactive", async () => {
    const disabled = serve(() => Response.json({ state: "disabled_manually", path: ".github/workflows/sync.yml", updated_at: "2026-12-08T05:00:00Z" }))
    expect(await disabled.run((g) => g.workflow(target))).toEqual({ _tag: "Inactive", reason: "disabled" })
    server?.stop(true)
    const missing = serve(() => Response.json({ message: "Not Found" }, { status: 404 }))
    expect(await missing.run((g) => g.workflow(target))).toEqual({ _tag: "Inactive", reason: "missing" })
  })

  test("runs keep schedule runs and Chronicle's own dispatches across pages", async () => {
    const run = (id: number, event: string, login: string) => ({
      id,
      event,
      created_at: `2026-12-08T10:${String(id).padStart(2, "0")}:00Z`,
      html_url: `https://github.com/d0lim/billing/actions/runs/${id}`,
      actor: { login },
    })
    const gh = serve((_, url) => {
      if (url.searchParams.get("page") === "2") return Response.json({ workflow_runs: [run(3, "workflow_dispatch", "chronicle-bot")] })
      return Response.json(
        { workflow_runs: [run(1, "schedule", "d0lim"), run(2, "workflow_dispatch", "d0lim"), run(4, "push", "d0lim")] },
        { headers: { link: `<${url.origin}${url.pathname}?page=2>; rel="next"` } },
      )
    })
    const runs = await gh.run((g) => g.runs(target, Date.parse("2026-12-08T10:00:00Z")))
    expect(runs.map((r) => `${r.id} ${r.origin}`)).toEqual(["1 schedule", "3 chronicle"])
    expect(gh.seen.find((s) => s.path.includes("/runs?"))?.path).toContain("created=%3E%3D2026-12-08T10%3A00%3A00Z")
  })

  test("a transient 5xx on a read is retried", async () => {
    let calls = 0
    const gh = serve(() => (calls++ === 0 ? new Response("oops", { status: 502 }) : Response.json([])))
    expect(await gh.run((g) => g.issues(target.repo, "chronicle-ledger"))).toEqual([])
    expect(calls).toBe(2)
  })
})

describe("reads after this process's own writes", () => {
  const staleGitHub = () =>
    serve((req, url) => {
      if (req.method === "POST" && url.pathname.endsWith("/dispatches")) {
        return Response.json({ workflow_run_id: 77, run_url: "x", html_url: "https://github.com/d0lim/billing/actions/runs/77" })
      }
      if (req.method === "POST" && url.pathname.endsWith("/issues")) return Response.json({ number: 5 }, { status: 201 })
      if (req.method === "POST" && url.pathname.endsWith("/comments")) return Response.json({ id: 900 }, { status: 201 })
      if (req.method === "PATCH") return Response.json({ id: 901 })
      if (url.pathname.endsWith("/runs")) return Response.json({ workflow_runs: [] })
      if (url.pathname.endsWith("/issues/5/comments")) {
        return Response.json([{ id: 901, body: "old body", user: { login: "chronicle-bot" } }])
      }
      return Response.json([])
    })

  test("a dispatched run shows up even when GitHub's run list lags", async () => {
    const gh = staleGitHub()
    const runs = await gh.run((g) => Effect.andThen(g.dispatch(target), g.runs(target, 0)))
    expect(runs).toEqual([
      expect.objectContaining({ id: RunId(77), url: "https://github.com/d0lim/billing/actions/runs/77", origin: "chronicle" }),
    ])
  })

  test("a created ledger issue shows up even when GitHub's issue list lags", async () => {
    const gh = staleGitHub()
    const issues = await gh.run((g) =>
      Effect.andThen(
        g.createIssue(target.repo, { title: "Chronicle ledger: sync.yml", body: "marker", labels: ["chronicle-ledger"] }),
        g.issues(target.repo, "chronicle-ledger"),
      ),
    )
    expect(issues).toEqual([{ number: IssueNumber(5), body: "marker", mine: true }])
  })

  test("created and edited comments read back with the bodies just written", async () => {
    const gh = staleGitHub()
    const comments = await gh.run((g) =>
      Effect.gen(function* () {
        const issue = yield* g.createIssue(target.repo, { title: "t", body: "b", labels: ["chronicle-ledger"] })
        yield* g.createComment(target.repo, issue, "new day")
        yield* g.updateComment(target.repo, CommentId(901), "old body\n- appended")
        return yield* g.comments(target.repo, issue, 0)
      }),
    )
    expect(comments.map((c) => [c.id, c.body])).toEqual([
      [CommentId(901), "old body\n- appended"],
      [CommentId(900), "new day"],
    ])
  })
})

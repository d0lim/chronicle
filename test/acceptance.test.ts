import { describe, expect, test } from "bun:test"
import { Duration, Layer, Option, Redacted, Result } from "effect"
import { tick } from "../src/chronicle.ts"
import { defaultTiming, parseTarget, Settings } from "../src/config.ts"
import type { Target, Timing } from "../src/domain.ts"
import { COMMENT_LIMIT, parseDayComment } from "../src/ledger.ts"
import { type FakeGitHub, makeFakeGitHub } from "./fake-github.ts"
import { captureLogs } from "./logs.ts"
import { runAt } from "./run.ts"
import { workflow } from "./workflow.ts"

const target = (spec: string): Target => Result.getOrThrow(parseTarget(spec))
const sync = target("d0lim/billing/sync.yml")
const daily = target("d0lim/billing/daily.yml")
const report = target("d0lim/billing/report.yml")
const deploy = target("d0lim/billing/deploy.yml")
const backup = target("d0lim/infra/backup.yml")

const tickAt = (fake: FakeGitHub, iso: string, targets: readonly [Target, ...Array<Target>], timing: Timing = defaultTiming) => {
  const settings = Layer.succeed(Settings)({ targets, timing, auth: { _tag: "Token", token: Redacted.make("test") }, apiUrl: "http://fake" })
  return runAt(iso, tick, Layer.mergeAll(fake.layer, settings, captureLogs().layer))
}

const ledgerText = (fake: FakeGitHub, t: Target) => fake.ledgerComments(t).join("\n")

describe("acceptance", () => {
  test("AE1: an original created inside grace means no dispatch and no ledger", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" } } })
    fake.scheduleRun(sync, "2026-12-08T10:17:00Z")
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync])
    expect(fake.dispatchCalls(sync)).toHaveLength(0)
    expect(fake.issueCount(sync.repo)).toBe(0)
  })

  test("AE2: a missed slot is dispatched once and logged in today's comment with the run link", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" } } })
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync])
    await tickAt(fake, "2026-12-08T10:22:00Z", [sync])
    expect(fake.dispatchCalls(sync)).toHaveLength(1)
    expect(fake.ledgerComments(sync)).toHaveLength(1)
    expect(ledgerText(fake, sync)).toContain(`10:15 missed. Backfilled: [run ${fake.runs(sync)[0]!.id}](${fake.runs(sync)[0]!.url})`)
  })

  test("AE3: a late original after a backfill is left alone and logged with its delay", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/daily.yml": { yaml: workflow(["15 10 * * *"]), changedAt: "2026-12-08T00:00:00Z" } } })
    await tickAt(fake, "2026-12-08T10:21:00Z", [daily])
    fake.scheduleRun(daily, "2026-12-08T18:00:00Z")
    await tickAt(fake, "2026-12-08T18:01:00Z", [daily])
    await tickAt(fake, "2026-12-08T18:02:00Z", [daily])
    expect(fake.dispatchCalls(daily)).toHaveLength(1)
    expect(ledgerText(fake, daily)).toContain("10:15 original arrived late at 18:00 (+7h 45m)")
    expect(ledgerText(fake, daily).match(/arrived late/g)).toHaveLength(1)
  })

  test("AE4: after a 3 hour stop, every missed slot is recorded and only the latest is dispatched", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T09:50:00Z" } } })
    fake.scheduleRun(sync, "2026-12-08T10:00:30Z")
    await tickAt(fake, "2026-12-08T10:06:00Z", [sync])
    await tickAt(fake, "2026-12-08T13:06:00Z", [sync])
    await tickAt(fake, "2026-12-08T13:07:00Z", [sync])
    expect(fake.dispatchCalls(sync).map((d) => new Date(d.at).toISOString())).toEqual(["2026-12-08T13:06:00.000Z"])
    expect(ledgerText(fake, sync).match(/ missed\. Not backfilled/g)).toHaveLength(11)
    expect(ledgerText(fake, sync)).toContain("13:00 missed. Backfilled")
  })

  test("AE5: a rejected dispatch is recorded once and never retried for that slot", async () => {
    const fake = makeFakeGitHub({
      workflows: { "d0lim/billing/report.yml": { yaml: workflow(["*/15 * * * *"], { dispatch: false }), changedAt: "2026-12-08T10:10:00Z" } },
    })
    fake.rejectDispatches(report, 422, "Workflow does not have 'workflow_dispatch' trigger")
    await tickAt(fake, "2026-12-08T10:21:00Z", [report])
    await tickAt(fake, "2026-12-08T10:22:00Z", [report])
    expect(fake.dispatchCalls(report)).toHaveLength(1)
    expect(ledgerText(fake, report)).toContain("10:15 missed. Backfill failed: 422 Workflow does not have 'workflow_dispatch' trigger")
  })

  test("AE6: an unlisted workflow gets no call and no ledger", async () => {
    const fake = makeFakeGitHub({
      workflows: {
        "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" },
        "d0lim/billing/deploy.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" },
      },
    })
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync])
    expect(fake.dispatchCalls(deploy)).toHaveLength(0)
    expect(fake.ledgerComments(deploy)).toEqual([])
    expect(fake.dispatchCalls(sync)).toHaveLength(1)
  })

  test("a disabled workflow gets no call and no ledger", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" } } })
    fake.disableWorkflow(sync)
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync])
    expect(fake.dispatchCalls(sync)).toHaveLength(0)
    expect(fake.issueCount(sync.repo)).toBe(0)
  })
})

describe("crash points", () => {
  test("a lost dispatch response is credited next tick, not dispatched again", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" } } })
    fake.loseNextDispatchResponse(sync)
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync])
    expect(fake.ledgerComments(sync)).toEqual([])
    await tickAt(fake, "2026-12-08T10:22:00Z", [sync])
    expect(fake.dispatchCalls(sync)).toHaveLength(1)
    expect(ledgerText(fake, sync)).toContain(`10:15 missed. Backfilled: [run ${fake.runs(sync)[0]!.id}]`)
  })

  test("a failed ledger write is repaired next tick without a second dispatch, and other targets carry on", async () => {
    const fake = makeFakeGitHub({
      workflows: {
        "d0lim/billing/sync.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" },
        "d0lim/infra/backup.yml": { yaml: workflow(["*/15 * * * *"]), changedAt: "2026-12-08T10:10:00Z" },
      },
    })
    fake.failNextLedgerWrite(sync)
    await tickAt(fake, "2026-12-08T10:21:00Z", [sync, backup])
    expect(ledgerText(fake, backup)).toContain("10:15 missed. Backfilled")
    await tickAt(fake, "2026-12-08T10:22:00Z", [sync, backup])
    expect(fake.dispatchCalls(sync)).toHaveLength(1)
    expect(fake.dispatchCalls(backup)).toHaveLength(1)
    expect(ledgerText(fake, sync)).toContain("10:15 missed. Backfilled")
  })

  test("a */5 workflow backfilled all day keeps every comment under the limit", async () => {
    const fake = makeFakeGitHub({ workflows: { "d0lim/billing/sync.yml": { yaml: workflow(["*/5 * * * *"]), changedAt: "2026-12-07T23:58:00Z" } } })
    const timing = { ...defaultTiming, grace: Duration.minutes(2) }
    const first = Date.parse("2026-12-08T00:03:00Z")
    for (let i = 0; i < 288; i++) await tickAt(fake, new Date(first + i * 300_000).toISOString(), [sync], timing)
    const comments = fake.ledgerComments(sync)
    expect(fake.dispatchCalls(sync)).toHaveLength(288)
    expect(comments.length).toBeGreaterThan(1)
    for (const body of comments) expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT)
    const entries = comments.flatMap((body) => Option.getOrThrow(parseDayComment(body)).entries)
    expect(entries.filter((e) => e._tag === "Backfilled")).toHaveLength(288)
    expect(new Set(entries.map((e) => e.slot)).size).toBe(288)
  }, 60_000)
})

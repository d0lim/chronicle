import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { type Backfilled, type Entry, RunId, Slot, type Target, WorkflowFile } from "../src/domain.ts"
import * as Ledger from "../src/ledger.ts"
import { COMMENT_LIMIT, parseDayComment, renderDayComment, UtcDay } from "../src/ledger.ts"
import { makeFakeGitHub } from "./fake-github.ts"
import { captureLogs } from "./logs.ts"
import { runAt } from "./run.ts"

const sync: Target = { repo: { owner: "d0lim", name: "billing" }, workflow: WorkflowFile("sync.yml") }
const slot = (iso: string) => Slot(Date.parse(iso))
const backfilled = (iso: string, id: number): Backfilled => ({
  _tag: "Backfilled",
  slot: slot(iso),
  run: { id: RunId(id), url: `https://github.com/d0lim/billing/actions/runs/${id}` },
})

const recordAt = (fake: ReturnType<typeof makeFakeGitHub>, iso: string, entries: ReadonlyArray<Entry>, layer = Layer.empty) =>
  runAt(
    iso,
    Effect.gen(function* () {
      const ledger = yield* Ledger.open(sync, Date.parse(iso) - 86_400_000)
      yield* ledger.record(entries, Date.parse(iso))
    }),
    Layer.merge(fake.layer, layer),
  )

const indexAt = (fake: ReturnType<typeof makeFakeGitHub>, iso: string) =>
  runAt(
    iso,
    Ledger.open(sync, Date.parse(iso) - 86_400_000).pipe(Effect.map((l) => l.index)),
    fake.layer,
  )

describe("day comment codec", () => {
  test("render then parse yields the same comment, even with hostile messages", () => {
    const entries: ReadonlyArray<Entry> = [
      backfilled("2026-12-08T10:15:00Z", 1),
      { _tag: "BackfillFailed", slot: slot("2026-12-08T10:30:00Z"), status: 422, message: "bad --> input\n<!-- x --> --!>" },
      { _tag: "Missed", slot: slot("2026-12-07T23:45:00Z") },
      {
        _tag: "LateOriginal",
        slot: slot("2026-12-08T10:15:00Z"),
        run: { id: RunId(2), url: "https://github.com/d0lim/billing/actions/runs/2" },
        arrivedAt: Date.parse("2026-12-08T18:00:00Z"),
      },
    ]
    const comment = { day: UtcDay("2026-12-08"), part: 2, entries }
    const body = renderDayComment(comment)
    expect(parseDayComment(body)).toEqual(Option.some(comment))
    expect(body.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(entries.length)
    expect(body.match(/-->/g)).toHaveLength(1 + entries.length)
  })

  test("lines read as sentences with UTC times", () => {
    const body = renderDayComment({
      day: UtcDay("2026-12-08"),
      part: 1,
      entries: [
        { _tag: "Missed", slot: slot("2026-12-07T23:45:00Z") },
        backfilled("2026-12-08T10:15:00Z", 7),
        {
          _tag: "LateOriginal",
          slot: slot("2026-12-08T10:15:00Z"),
          run: { id: RunId(8), url: "https://github.com/d0lim/billing/actions/runs/8" },
          arrivedAt: Date.parse("2026-12-08T18:00:00Z"),
        },
      ],
    })
    expect(body).toContain("- 12-07 23:45 missed. Not backfilled.")
    expect(body).toContain("- 10:15 missed. Backfilled: [run 7](https://github.com/d0lim/billing/actions/runs/7)")
    expect(body).toContain("- 10:15 original arrived late at 18:00 (+7h 45m): [run 8](https://github.com/d0lim/billing/actions/runs/8)")
  })

  test("a body without a day header is not a day comment", () => {
    expect(parseDayComment("Thanks, Chronicle!")).toEqual(Option.none())
  })
})

describe("ledger", () => {
  test("the first record creates the issue, and a second open reads the entries back", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    await recordAt(fake, "2026-12-08T10:21:00Z", [backfilled("2026-12-08T10:15:00Z", 1)])
    expect(fake.issueCount(sync.repo)).toBe(1)
    const index = await indexAt(fake, "2026-12-08T10:22:00Z")
    expect(index.verdicts.get(slot("2026-12-08T10:15:00Z"))).toEqual(backfilled("2026-12-08T10:15:00Z", 1))
    expect(index.claimedRuns.has(RunId(1))).toBe(true)
  })

  test("recording nothing creates no issue", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    await recordAt(fake, "2026-12-08T10:21:00Z", [])
    expect(fake.issueCount(sync.repo)).toBe(0)
  })

  test("entries of one UTC day append to that day's comment, and a new day starts a new one", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    await recordAt(fake, "2026-12-08T10:21:00Z", [backfilled("2026-12-08T10:15:00Z", 1)])
    await recordAt(fake, "2026-12-08T10:36:00Z", [backfilled("2026-12-08T10:30:00Z", 2)])
    await recordAt(fake, "2026-12-09T00:06:00Z", [backfilled("2026-12-09T00:00:00Z", 3)])
    const [first, second] = fake.ledgerComments(sync)
    expect(fake.ledgerComments(sync)).toHaveLength(2)
    expect(first).toContain("**2026-12-08 (UTC)**")
    expect(first).toContain("10:15 missed. Backfilled")
    expect(first).toContain("10:30 missed. Backfilled")
    expect(second).toContain("**2026-12-09 (UTC)**")
    expect(second).toContain("00:00 missed. Backfilled")
  })

  test("appending keeps a note a human added to the comment", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    await recordAt(fake, "2026-12-08T10:21:00Z", [backfilled("2026-12-08T10:15:00Z", 1)])
    fake.editLedgerComment(sync, 0, (body) => `${body}\n\n> Looked into this, GitHub incident.`)
    await recordAt(fake, "2026-12-08T10:36:00Z", [backfilled("2026-12-08T10:30:00Z", 2)])
    const [body] = fake.ledgerComments(sync)
    expect(body).toContain("> Looked into this, GitHub incident.")
    expect(body!.indexOf("10:30 missed")).toBeGreaterThan(body!.indexOf("Looked into this"))
  })

  test("a day past the comment limit continues in a new part that reads back whole", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    const start = Date.parse("2026-12-08T00:00:00Z")
    const many = Array.from({ length: 400 }, (_, i) => backfilled(new Date(start + i * 60_000).toISOString(), 20_000_000_000 + i))
    await recordAt(fake, "2026-12-08T10:21:00Z", many.slice(0, 300))
    await recordAt(fake, "2026-12-08T10:22:00Z", many.slice(300))
    const comments = fake.ledgerComments(sync)
    expect(comments.length).toBeGreaterThan(1)
    for (const body of comments) expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT)
    expect(comments[1]).toContain("part=2")
    const index = await indexAt(fake, "2026-12-08T10:23:00Z")
    expect(index.verdicts.size).toBe(400)
  })

  test("every recorded entry is also one JSON log line", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    const logs = captureLogs()
    await recordAt(
      fake,
      "2026-12-08T10:21:00Z",
      [
        { _tag: "Missed", slot: slot("2026-12-08T10:00:00Z") },
        backfilled("2026-12-08T10:15:00Z", 1),
        { _tag: "BackfillFailed", slot: slot("2026-12-08T10:16:00Z"), status: 422, message: "no trigger" },
      ],
      logs.layer,
    )
    expect(logs.lines.filter((l) => l.message === "ledger").map((l) => l.annotations)).toEqual([
      { target: "d0lim/billing/sync.yml", kind: "Missed", slot: "2026-12-08T10:00:00.000Z" },
      {
        target: "d0lim/billing/sync.yml",
        kind: "Backfilled",
        slot: "2026-12-08T10:15:00.000Z",
        run: 1,
        runUrl: "https://github.com/d0lim/billing/actions/runs/1",
      },
      { target: "d0lim/billing/sync.yml", kind: "BackfillFailed", slot: "2026-12-08T10:16:00.000Z", status: 422, error: "no trigger" },
    ])
  })

  test("a failed write logs nothing for the entries it did not store", async () => {
    const fake = makeFakeGitHub({ workflows: {} })
    const logs = captureLogs()
    fake.failNextLedgerWrite(sync)
    await expect(recordAt(fake, "2026-12-08T10:21:00Z", [backfilled("2026-12-08T10:15:00Z", 1)], logs.layer)).rejects.toThrow()
    expect(logs.lines.filter((l) => l.message === "ledger")).toEqual([])
  })
})

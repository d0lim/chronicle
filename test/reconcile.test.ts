import { describe, expect, test } from "bun:test"
import { Duration, Option, Result } from "effect"
import { type Entry, type Run, RunId, Slot } from "../src/domain.ts"
import { indexEntries } from "../src/ledger.ts"
import { reconcile } from "../src/reconcile.ts"
import { parseSchedule } from "../src/schedule.ts"
import { workflow } from "./workflow.ts"

const timing = { tick: Duration.seconds(60), grace: Duration.minutes(5), lookback: Duration.hours(24) }
const slot = (iso: string) => Slot(Date.parse(iso))
const run = (id: number, iso: string, origin: Run["origin"]): Run => ({
  id: RunId(id),
  url: `https://github.com/d0lim/billing/actions/runs/${id}`,
  createdAt: Date.parse(iso),
  origin,
})
const ref = (r: Run) => ({ id: r.id, url: r.url })

const plan = (
  now: string,
  cron: string,
  { runs = [], ledger = [], since = "2026-12-08T00:00:00Z" }: { runs?: Array<Run>; ledger?: Array<Entry>; since?: string } = {},
) =>
  reconcile(Date.parse(now), timing, {
    schedule: Result.getOrThrow(parseSchedule(workflow([cron]), Date.parse(since))),
    runs,
    ledger: indexEntries(ledger),
  })

const nothing = { dispatch: Option.none(), record: [] }

describe("reconcile", () => {
  test("AE1: an original created inside grace needs nothing", () => {
    expect(plan("2026-12-08T10:21:00Z", "15 10 * * *", { runs: [run(1, "2026-12-08T10:17:00Z", "schedule")] })).toEqual(nothing)
  })

  test("AE2: a missed slot is dispatched, and its recorded backfill is final", () => {
    expect(plan("2026-12-08T10:21:00Z", "15 10 * * *")).toEqual({ dispatch: Option.some(slot("2026-12-08T10:15:00Z")), record: [] })
    const backfill = run(9, "2026-12-08T10:21:00Z", "chronicle")
    const ledger: Array<Entry> = [{ _tag: "Backfilled", slot: slot("2026-12-08T10:15:00Z"), run: ref(backfill) }]
    expect(plan("2026-12-08T10:22:00Z", "15 10 * * *", { runs: [backfill], ledger })).toEqual(nothing)
  })

  test("a slot is not judged until grace and the settle margin have passed", () => {
    expect(plan("2026-12-08T10:20:20Z", "15 10 * * *")).toEqual(nothing)
  })

  test("AE3: a late original after a backfill is recorded once with its arrival", () => {
    const backfill = run(9, "2026-12-08T10:21:00Z", "chronicle")
    const original = run(10, "2026-12-08T18:00:00Z", "schedule")
    const ledger: Array<Entry> = [{ _tag: "Backfilled", slot: slot("2026-12-08T10:15:00Z"), run: ref(backfill) }]
    const lateOriginal: Entry = {
      _tag: "LateOriginal",
      slot: slot("2026-12-08T10:15:00Z"),
      run: ref(original),
      arrivedAt: original.createdAt,
    }
    expect(plan("2026-12-08T18:01:00Z", "15 10 * * *", { runs: [backfill, original], ledger })).toEqual({
      dispatch: Option.none(),
      record: [lateOriginal],
    })
    expect(plan("2026-12-08T18:02:00Z", "15 10 * * *", { runs: [backfill, original], ledger: [...ledger, lateOriginal] })).toEqual(nothing)
  })

  test("AE4: after a 3 hour stop, earlier missed slots are recorded and only the latest is dispatched", () => {
    const p = plan("2026-12-08T13:06:00Z", "*/15 * * * *", {
      since: "2026-12-08T09:50:00Z",
      runs: [run(1, "2026-12-08T10:00:30Z", "schedule")],
    })
    expect(p.dispatch).toEqual(Option.some(slot("2026-12-08T13:00:00Z")))
    const missed = Array.from({ length: 11 }, (_, i): Entry => ({ _tag: "Missed", slot: Slot(Date.parse("2026-12-08T10:15:00Z") + i * 900_000) }))
    expect(p.record).toEqual(missed)
  })

  test("a late original seen before the slot is judged stops the dispatch", () => {
    const original = run(3, "2026-12-08T10:21:00Z", "schedule")
    expect(plan("2026-12-08T10:22:00Z", "15 10 * * *", { runs: [original] })).toEqual({
      dispatch: Option.none(),
      record: [
        { _tag: "Missed", slot: slot("2026-12-08T10:15:00Z") },
        { _tag: "LateOriginal", slot: slot("2026-12-08T10:15:00Z"), run: ref(original), arrivedAt: original.createdAt },
      ],
    })
  })

  test("a Chronicle run with no ledger line is claimed instead of dispatching again", () => {
    const orphan = run(9, "2026-12-08T10:21:00Z", "chronicle")
    expect(plan("2026-12-08T10:22:00Z", "15 10 * * *", { runs: [orphan] })).toEqual({
      dispatch: Option.none(),
      record: [{ _tag: "Backfilled", slot: slot("2026-12-08T10:15:00Z"), run: ref(orphan) }],
    })
  })

  test("an orphaned run is credited to the slot that was due when it was dispatched", () => {
    const orphan = run(9, "2026-12-08T10:06:00Z", "chronicle")
    expect(plan("2026-12-08T10:11:00Z", "*/5 * * * *", { since: "2026-12-08T09:58:00Z", runs: [orphan] })).toEqual({
      dispatch: Option.none(),
      record: [
        { _tag: "Backfilled", slot: slot("2026-12-08T10:00:00Z"), run: ref(orphan) },
        { _tag: "Missed", slot: slot("2026-12-08T10:05:00Z") },
      ],
    })
  })

  test("a late backfill of the previous slot covers the next one", () => {
    const backfill = run(7, "2026-12-08T10:15:30Z", "chronicle")
    const ledger: Array<Entry> = [{ _tag: "Backfilled", slot: slot("2026-12-08T10:00:00Z"), run: ref(backfill) }]
    expect(plan("2026-12-08T10:21:00Z", "*/15 * * * *", { since: "2026-12-08T09:50:00Z", runs: [backfill], ledger })).toEqual({
      dispatch: Option.none(),
      record: [{ _tag: "Missed", slot: slot("2026-12-08T10:15:00Z") }],
    })
  })

  test("a rejected backfill is never retried", () => {
    const ledger: Array<Entry> = [{ _tag: "BackfillFailed", slot: slot("2026-12-08T10:15:00Z"), status: 422, message: "no trigger" }]
    expect(plan("2026-12-08T10:40:00Z", "15 10 * * *", { ledger })).toEqual(nothing)
  })

  test("a cron edit hides slots and runs from before the file changed", () => {
    const oldCronRun = run(4, "2026-12-08T12:08:00Z", "schedule")
    expect(plan("2026-12-08T12:09:00Z", "30 * * * *", { since: "2026-12-08T12:07:00Z", runs: [oldCronRun] })).toEqual(nothing)
  })
})

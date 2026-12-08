import { describe, expect, test } from "bun:test"
import { Option, Result } from "effect"
import { parseSchedule, type Schedule, slotAtOrBefore, slotsBetween } from "../src/schedule.ts"
import { workflow } from "./workflow.ts"

const schedule = (crons: ReadonlyArray<string | { cron: string; zone: string }>, since = 0): Schedule =>
  Result.getOrThrow(parseSchedule(workflow(crons), since))

const slots = (s: Schedule, from: string, to: string) =>
  slotsBetween(s, Date.parse(from), Date.parse(to)).map((t) => new Date(t).toISOString())

const rejects = (yaml: string) => expect(Result.isFailure(parseSchedule(yaml, 0))).toBe(true)

describe("GitHub cron dialect", () => {
  test("rejects syntax GitHub does not accept", () => {
    rejects(workflow(["@daily"]))
    rejects(workflow(["0 0 L * *"]))
    rejects(workflow(["0 0 * * 5#3"]))
    rejects(workflow(["0 0 ? * *"]))
    rejects(workflow(["0 0 12 * * *"]))
    rejects(workflow(["0 0 * *"]))
    rejects(workflow(["61 * * * *"]))
  })

  test("rejects a cron more frequent than GitHub's 5 minute minimum", () => {
    rejects(workflow(["* * * * *"]))
    rejects(workflow(["0,2 * * * *"]))
    rejects(workflow(["0,58 * * * *"]))
  })

  test("rejects an unknown timezone", () => {
    rejects(workflow([{ cron: "0 9 * * *", zone: "Mars/Olympus" }]))
  })

  test("accepts month and weekday names", () => {
    expect(slots(schedule(["0 12 * JAN,dec sun"]), "2026-12-01T00:00:00Z", "2026-12-14T00:00:00Z")).toEqual([
      "2026-12-06T12:00:00.000Z",
      "2026-12-13T12:00:00.000Z",
    ])
  })

  test("a workflow without on.schedule has no slots", () => {
    const s = Result.getOrThrow(parseSchedule("on:\n  workflow_dispatch:\njobs: {}\n", 0))
    expect(slotsBetween(s, 0, Date.parse("2026-12-08T00:00:00Z"))).toEqual([])
    expect(slotAtOrBefore(s, Date.parse("2026-12-08T00:00:00Z"))).toEqual(Option.none())
  })

  test("the slot set is the union of every entry, without duplicates", () => {
    expect(slots(schedule(["0 * * * *", "30 * * * *", "0 */2 * * *"]), "2026-12-08T10:00:00Z", "2026-12-08T11:30:00Z")).toEqual([
      "2026-12-08T10:00:00.000Z",
      "2026-12-08T10:30:00.000Z",
      "2026-12-08T11:00:00.000Z",
      "2026-12-08T11:30:00.000Z",
    ])
  })
})

describe("time zones", () => {
  const ny = (cron: string) => schedule([{ cron, zone: "America/New_York" }])

  test("a spring-forward gap runs at the transition instant, as GitHub documents", () => {
    expect(slots(ny("30 2 * * *"), "2027-03-13T00:00:00Z", "2027-03-15T23:59:00Z")).toEqual([
      "2027-03-13T07:30:00.000Z",
      "2027-03-14T07:00:00.000Z",
      "2027-03-15T06:30:00.000Z",
    ])
  })

  test("every nonexistent wall time in the gap collapses into one slot", () => {
    expect(slots(ny("*/15 * * * *"), "2027-03-14T06:30:00Z", "2027-03-14T07:30:00Z")).toEqual([
      "2027-03-14T06:30:00.000Z",
      "2027-03-14T06:45:00.000Z",
      "2027-03-14T07:00:00.000Z",
      "2027-03-14T07:15:00.000Z",
      "2027-03-14T07:30:00.000Z",
    ])
  })

  test("a fall-back fold runs the repeated wall time once, at the earlier instant", () => {
    expect(slots(ny("30 1 * * *"), "2027-11-07T00:00:00Z", "2027-11-07T23:59:00Z")).toEqual(["2027-11-07T05:30:00.000Z"])
    expect(slots(ny("*/30 * * * *"), "2027-11-07T04:30:00Z", "2027-11-07T07:30:00Z")).toEqual([
      "2027-11-07T04:30:00.000Z",
      "2027-11-07T05:00:00.000Z",
      "2027-11-07T05:30:00.000Z",
      "2027-11-07T07:00:00.000Z",
      "2027-11-07T07:30:00.000Z",
    ])
  })

  test("Lord Howe's 30 minute shift maps a gap time to the transition instant", () => {
    const s = schedule([{ cron: "0 2 * * *", zone: "Australia/Lord_Howe" }])
    expect(slots(s, "2027-10-01T00:00:00Z", "2027-10-05T00:00:00Z")).toEqual([
      "2027-10-01T15:30:00.000Z",
      "2027-10-02T15:30:00.000Z",
      "2027-10-03T15:00:00.000Z",
      "2027-10-04T15:00:00.000Z",
    ])
  })

  test("weekdays are judged in the entry's zone", () => {
    const s = schedule([{ cron: "0 9 * * 1-5", zone: "Asia/Seoul" }])
    expect(slots(s, "2026-12-04T00:00:00Z", "2026-12-08T23:00:00Z")).toEqual([
      "2026-12-04T00:00:00.000Z",
      "2026-12-07T00:00:00.000Z",
      "2026-12-08T00:00:00.000Z",
    ])
  })
})

describe("slotAtOrBefore", () => {
  test("finds the latest slot at or before an instant, across the gap", () => {
    const s = schedule([{ cron: "30 2 * * *", zone: "America/New_York" }])
    const at = (iso: string) => Option.map(slotAtOrBefore(s, Date.parse(iso)), (t) => new Date(t).toISOString())
    expect(at("2027-03-14T07:00:00Z")).toEqual(Option.some("2027-03-14T07:00:00.000Z"))
    expect(at("2027-03-14T06:59:00Z")).toEqual(Option.some("2027-03-13T07:30:00.000Z"))
  })

  test("never returns a slot from before the file changed", () => {
    const s = schedule(["0 * * * *"], Date.parse("2026-12-08T10:30:00Z"))
    expect(slotAtOrBefore(s, Date.parse("2026-12-08T10:45:00Z"))).toEqual(Option.none())
    expect(slots(s, "2026-12-08T09:00:00Z", "2026-12-08T12:00:00Z")).toEqual(["2026-12-08T11:00:00.000Z", "2026-12-08T12:00:00.000Z"])
  })
})

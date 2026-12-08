import { Duration, Option } from "effect"
import type { Backfilled, BackfillFailed, DispatchOutcome, Entry, LateOriginal, Millis, Run, Slot, Timing } from "./domain.ts"
import type { LedgerIndex } from "./ledger.ts"
import { type Schedule, slotAtOrBefore, slotsBetween } from "./schedule.ts"

export interface Observation {
  readonly schedule: Schedule
  readonly runs: ReadonlyArray<Run>
  readonly ledger: LedgerIndex
}

export interface Plan {
  readonly dispatch: Option.Option<Slot>
  readonly record: ReadonlyArray<Entry>
}

export interface Window {
  readonly start: Millis
  readonly settledThrough: Millis
}

// Absorbs run-list visibility lag, so a run GitHub created just inside grace is seen before the slot is judged.
const SETTLE_MARGIN = 30_000
const HOUR = 3_600_000

// `start` is floored to the hour so list URLs stay identical for an hour and conditional GETs hit.
export const windowAt = (now: Millis, timing: Timing): Window => ({
  start: Math.floor((now - Duration.toMillis(timing.lookback)) / HOUR) * HOUR,
  settledThrough: now - Duration.toMillis(timing.grace) - SETTLE_MARGIN,
})

export const reconcile = (now: Millis, timing: Timing, { schedule, runs, ledger }: Observation): Plan => {
  const grace = Duration.toMillis(timing.grace)
  const window = windowAt(now, timing)
  const settled = slotsBetween(schedule, window.start, window.settledThrough)
  const byAge = [...runs].sort((a, b) => a.createdAt - b.createdAt)

  const onTime = new Set<Slot>()
  const late: Array<LateOriginal> = []
  for (const run of byAge) {
    if (run.origin !== "schedule") continue
    const slot = slotAtOrBefore(schedule, run.createdAt)
    if (Option.isNone(slot)) continue
    if (run.createdAt - slot.value <= grace) onTime.add(slot.value)
    else if (!ledger.lateRuns.has(run.id)) {
      late.push({ _tag: "LateOriginal", slot: slot.value, run: { id: run.id, url: run.url }, arrivedAt: run.createdAt })
    }
  }

  const open = settled.filter((s) => !onTime.has(s) && !ledger.verdicts.has(s))

  // A Chronicle run belongs to the slot that was due when it was dispatched. Attribution only labels
  // ledger lines; it never decides whether to dispatch.
  const claims = new Map<Slot, Run>()
  for (const run of byAge) {
    if (run.origin !== "chronicle" || ledger.claimedRuns.has(run.id)) continue
    const due = windowAt(run.createdAt, timing).settledThrough
    const slot = open.findLast((s) => s <= due && !claims.has(s))
    if (slot !== undefined) claims.set(slot, run)
  }

  // The dispatch guard is evidence, not attribution: any run created at or after the latest settled
  // slot means the work already ran after it, whether that run is a lost-response dispatch, a late
  // backfill of an earlier slot, or a late original seen after a restart.
  const latest = settled.at(-1)
  const ranSince = latest !== undefined && runs.some((r) => r.createdAt >= latest)

  let dispatch = Option.none<Slot>()
  const record: Array<Entry> = []
  for (const slot of open) {
    const claim = claims.get(slot)
    if (claim) record.push({ _tag: "Backfilled", slot, run: { id: claim.id, url: claim.url } })
    else if (slot === latest && !ranSince) dispatch = Option.some(slot)
    else record.push({ _tag: "Missed", slot })
  }
  return { dispatch, record: [...record, ...late].sort((a, b) => a.slot - b.slot) }
}

export const settleDispatch = (slot: Slot, outcome: DispatchOutcome): Backfilled | BackfillFailed =>
  outcome._tag === "Created"
    ? { _tag: "Backfilled", slot, run: outcome.run }
    : { _tag: "BackfillFailed", slot, status: outcome.status, message: outcome.message }

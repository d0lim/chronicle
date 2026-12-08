import { Clock, Duration, Effect, Option, Result, Schedule as EffectSchedule } from "effect"
import { Settings } from "./config.ts"
import { type Entry, type Target, targetLabel } from "./domain.ts"
import { GitHub, type GitHubError } from "./github.ts"
import * as Ledger from "./ledger.ts"
import { reconcile, settleDispatch, windowAt } from "./reconcile.ts"
import { parseSchedule } from "./schedule.ts"

// Dispatch first, ledger second. Every crash point leaves evidence the next tick reads, so nothing
// here survives between ticks.
export const tickTarget = (target: Target): Effect.Effect<void, GitHubError, GitHub | Settings> =>
  Effect.gen(function* () {
    const { timing } = yield* Settings
    const gh = yield* GitHub
    const now = yield* Clock.currentTimeMillis
    const window = windowAt(now, timing)

    const workflow = yield* gh.workflow(target)
    if (workflow._tag === "Inactive") return yield* Effect.logDebug("target inactive").pipe(Effect.annotateLogs({ reason: workflow.reason }))
    const schedule = parseSchedule(workflow.source, workflow.changedAt)
    if (Result.isFailure(schedule)) {
      return yield* Effect.logWarning("workflow schedule unreadable").pipe(Effect.annotateLogs({ reason: schedule.failure.message }))
    }

    const runs = yield* gh.runs(target, window.start)
    const ledger = yield* Ledger.open(target, window.start)
    const plan = reconcile(now, timing, { schedule: schedule.success, runs, ledger: ledger.index })

    const settled: ReadonlyArray<Entry> = yield* Option.match(plan.dispatch, {
      onNone: () => Effect.succeed([]),
      onSome: (slot) =>
        gh.dispatch(target).pipe(
          Effect.map((outcome) => [settleDispatch(slot, outcome)]),
          // No entry: the next tick finds the run if GitHub made one, and dispatches again if not.
          Effect.catchTag("GitHubError", (e) =>
            Effect.logWarning("dispatch unconfirmed").pipe(Effect.annotateLogs({ status: e.status ?? "none", error: e.message }), Effect.as([])),
          ),
        ),
    })

    yield* ledger.record([...plan.record, ...settled], now)
  }).pipe(Effect.annotateLogs({ target: targetLabel(target) }))

export const tick: Effect.Effect<void, never, GitHub | Settings> = Effect.gen(function* () {
  const { targets } = yield* Settings
  yield* Effect.forEach(
    targets,
    (target) =>
      tickTarget(target).pipe(
        Effect.catchCause((cause) => Effect.logError("tick failed", cause).pipe(Effect.annotateLogs({ target: targetLabel(target) }))),
      ),
    { discard: true },
  )
})

// Spacing, not a fixed rate: a slow tick delays the next one instead of overlapping it.
export const run: Effect.Effect<void, never, GitHub | Settings> = Effect.gen(function* () {
  const { targets, timing } = yield* Settings
  yield* Effect.logInfo("chronicle started").pipe(
    Effect.annotateLogs({
      targets: targets.map(targetLabel).join(","),
      tick: Duration.format(timing.tick),
      grace: Duration.format(timing.grace),
      lookback: Duration.format(timing.lookback),
    }),
  )
  yield* tick.pipe(Effect.repeat(EffectSchedule.spaced(timing.tick)))
})

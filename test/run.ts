import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"

export const runAt = <A, E, R>(iso: string, effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(iso))
      return yield* effect
    }).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
  )

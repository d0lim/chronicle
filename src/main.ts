import { BunRuntime } from "@effect/platform-bun"
import { Config, Effect, Layer, Logger, References } from "effect"
import { FetchHttpClient } from "effect/http"
import { run } from "./chronicle.ts"
import { Settings } from "./config.ts"
import { GitHub } from "./github.ts"

const App = GitHub.layer.pipe(Layer.provideMerge(Settings.layer), Layer.provide(FetchHttpClient.layer))

const Logging = Layer.mergeAll(
  Logger.layer([Logger.consoleJson]),
  Layer.effect(
    References.MinimumLogLevel,
    Effect.gen(function* () {
      return yield* Config.Literals(["Trace", "Debug", "Info", "Warn", "Error"], "CHRONICLE_LOG_LEVEL").pipe(Config.withDefault("Info"))
    }),
  ),
)

run.pipe(
  Effect.provide(App),
  Effect.tapCause((cause) => Effect.logFatal("chronicle stopped", cause)),
  Effect.provide(Logging),
  (program) => BunRuntime.runMain(program, { disableErrorReporting: true }),
)

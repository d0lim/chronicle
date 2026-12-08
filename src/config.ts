import { Config, Context, Data, Duration, Effect, Layer, Option, Redacted, Result, Schema } from "effect"
import type { NonEmptyReadonlyArray } from "effect/Array"
import YAML from "yaml"
import { type Target, type Timing, WorkflowFile } from "./domain.ts"

export type Auth =
  | { readonly _tag: "App"; readonly appId: string; readonly privateKey: Redacted.Redacted }
  | { readonly _tag: "Token"; readonly token: Redacted.Redacted }

export interface SettingsShape {
  readonly targets: NonEmptyReadonlyArray<Target>
  readonly timing: Timing
  readonly auth: Auth
  readonly apiUrl: string
}

export class ConfigInvalid extends Data.TaggedError("ConfigInvalid")<{ readonly message: string }> {}

export const defaultTiming: Timing = {
  tick: Duration.seconds(60),
  grace: Duration.minutes(5),
  lookback: Duration.hours(24),
}

export const parseTarget = (spec: string): Result.Result<Target, ConfigInvalid> => {
  const match = /^([\w.-]+)\/([\w.-]+)\/([\w.-]+\.ya?ml)$/.exec(spec.trim())
  return match
    ? Result.succeed({ repo: { owner: match[1]!, name: match[2]! }, workflow: WorkflowFile(match[3]!) })
    : Result.fail(new ConfigInvalid({ message: `target must be owner/repo/file.yml, got "${spec}"` }))
}

const SettingsFile = Schema.Struct({
  targets: Schema.Array(Schema.String),
  timing: Schema.optional(
    Schema.Struct({
      tick: Schema.optional(Schema.String),
      grace: Schema.optional(Schema.String),
      lookback: Schema.optional(Schema.String),
    }),
  ),
})

export const parseSettingsFile = (
  text: string,
): Result.Result<Pick<SettingsShape, "targets" | "timing">, ConfigInvalid> => {
  const fail = (message: string) => Result.fail(new ConfigInvalid({ message }))
  let raw: unknown
  try {
    raw = YAML.parse(text)
  } catch (e) {
    return fail(`config is not valid YAML: ${String(e)}`)
  }
  const file = Schema.decodeUnknownResult(SettingsFile)(raw)
  if (Result.isFailure(file)) return fail(`config must have a targets list and optional timing strings: ${file.failure.message}`)

  const targets: Array<Target> = []
  const seen = new Set<string>()
  for (const spec of file.success.targets) {
    const target = parseTarget(spec)
    if (Result.isFailure(target)) return Result.fail(target.failure)
    if (seen.has(spec.trim())) return fail(`target "${spec}" is listed twice`)
    seen.add(spec.trim())
    targets.push(target.success)
  }
  const [first, ...rest] = targets
  if (!first) return fail("config lists no targets")

  const timing: Record<keyof Timing, Duration.Duration> = { ...defaultTiming }
  for (const key of ["tick", "grace", "lookback"] as const) {
    const value = file.success.timing?.[key]
    if (value === undefined) continue
    const parsed = Duration.fromInput(value as Duration.Input)
    if (Option.isNone(parsed)) return fail(`timing.${key} must look like "5 minutes", got "${value}"`)
    timing[key] = parsed.value
  }
  if (Duration.toMillis(timing.tick) < 1000) return fail("timing.tick must be at least 1 second")
  if (Duration.toMillis(timing.grace) >= Duration.toMillis(timing.lookback)) return fail("timing.grace must be shorter than timing.lookback")
  return Result.succeed({ targets: [first, ...rest], timing })
}

const optionalString = (name: string) => Config.option(Config.String(name))

const loadAuth = Effect.gen(function* () {
  const appId = yield* optionalString("GITHUB_APP_ID")
  const key = yield* Config.option(Config.Redacted("GITHUB_APP_PRIVATE_KEY"))
  const keyFile = yield* optionalString("GITHUB_APP_PRIVATE_KEY_FILE")
  const token = yield* Config.option(Config.Redacted("GITHUB_TOKEN"))
  const invalid = (message: string) => Effect.fail(new ConfigInvalid({ message }))

  if (Option.isNone(appId)) {
    if (Option.isSome(key) || Option.isSome(keyFile)) return yield* invalid("GITHUB_APP_PRIVATE_KEY needs GITHUB_APP_ID")
    if (Option.isSome(token)) return { _tag: "Token", token: token.value } satisfies Auth
    return yield* invalid("set GITHUB_APP_ID with GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_FILE, or GITHUB_TOKEN for development")
  }
  if (Option.isSome(token)) return yield* invalid("set either the GitHub App variables or GITHUB_TOKEN, not both")
  if (Option.isSome(key) === Option.isSome(keyFile)) {
    return yield* invalid("set exactly one of GITHUB_APP_PRIVATE_KEY and GITHUB_APP_PRIVATE_KEY_FILE")
  }
  const privateKey = Option.isSome(key)
    ? key.value
    : Redacted.make(
        yield* Effect.tryPromise({
          try: () => Bun.file(Option.getOrThrow(keyFile)).text(),
          catch: (e) => new ConfigInvalid({ message: `cannot read GITHUB_APP_PRIVATE_KEY_FILE: ${String(e)}` }),
        }),
      )
  return { _tag: "App", appId: appId.value, privateKey } satisfies Auth
})

const load = Effect.gen(function* () {
  const path = yield* Config.String("CHRONICLE_CONFIG").pipe(Config.withDefault("./chronicle.yaml"))
  const text = yield* Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: (e) => new ConfigInvalid({ message: `cannot read config file ${path}: ${String(e)}` }),
  })
  const file = yield* Effect.fromResult(parseSettingsFile(text))
  const auth: Auth = yield* loadAuth
  const apiUrl = yield* Config.String("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com"))
  return { ...file, auth, apiUrl: apiUrl.replace(/\/+$/, "") } satisfies SettingsShape
})

export class Settings extends Context.Service<Settings, SettingsShape>()("chronicle/Settings") {
  static readonly layer = Layer.effect(this, load)
}

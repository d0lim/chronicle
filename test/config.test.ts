import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigProvider, Duration, Effect, Redacted, Result } from "effect"
import { parseSettingsFile, Settings } from "../src/config.ts"

const dir = mkdtempSync(join(tmpdir(), "chronicle-config-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const configFile = join(dir, "chronicle.yaml")
writeFileSync(configFile, "targets:\n  - d0lim/billing/sync.yml\n")

const errorOf = (text: string) => {
  const result = parseSettingsFile(text)
  return Result.isFailure(result) ? result.failure.message : "accepted"
}

describe("config file", () => {
  test("targets and timing parse, with defaults for omitted timing", () => {
    const settings = Result.getOrThrow(parseSettingsFile("targets:\n  - d0lim/billing/sync.yml\n  - d0lim/infra/nightly.yaml\ntiming:\n  grace: 2 minutes\n"))
    expect(settings.targets.map((t) => `${t.repo.owner}/${t.repo.name}/${t.workflow}`)).toEqual(["d0lim/billing/sync.yml", "d0lim/infra/nightly.yaml"])
    expect(Duration.toMillis(settings.timing.grace)).toBe(120_000)
    expect(Duration.toMillis(settings.timing.tick)).toBe(60_000)
    expect(Duration.toMillis(settings.timing.lookback)).toBe(86_400_000)
  })

  test("invalid files are rejected with a reason", () => {
    expect(errorOf("targets: []\n")).toContain("no targets")
    expect(errorOf("targets:\n  - d0lim/billing\n")).toContain("owner/repo/file.yml")
    expect(errorOf("targets:\n  - a/b/c.yml\n  - a/b/c.yml\n")).toContain("twice")
    expect(errorOf("targets:\n  - a/b/c.yml\ntiming:\n  grace: soon\n")).toContain("timing.grace")
    expect(errorOf("targets:\n  - a/b/c.yml\ntiming:\n  grace: 2 hours\n  lookback: 1 hour\n")).toContain("shorter")
  })
})

describe("credentials", () => {
  const load = (env: Record<string, string>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return (yield* Settings).auth
      }).pipe(
        Effect.provide(Settings.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ CHRONICLE_CONFIG: configFile, ...env }))),
        Effect.result,
      ),
    )

  test("GITHUB_TOKEN selects token auth", async () => {
    const auth = Result.getOrThrow(await load({ GITHUB_TOKEN: "t0ken" }))
    expect(auth._tag === "Token" && Redacted.value(auth.token)).toBe("t0ken")
  })

  test("an App key can come from a file", async () => {
    const keyFile = join(dir, "app.pem")
    writeFileSync(keyFile, "-----BEGIN RSA PRIVATE KEY-----\n")
    const auth = Result.getOrThrow(await load({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_FILE: keyFile }))
    expect(auth._tag === "App" && Redacted.value(auth.privateKey)).toBe("-----BEGIN RSA PRIVATE KEY-----\n")
  })

  test("App and token credentials are mutually exclusive, and one is required", async () => {
    expect(Result.isFailure(await load({ GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "k", GITHUB_TOKEN: "t" }))).toBe(true)
    expect(Result.isFailure(await load({ GITHUB_APP_ID: "1" }))).toBe(true)
    expect(Result.isFailure(await load({}))).toBe(true)
  })
})

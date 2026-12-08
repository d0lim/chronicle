import { type Brand, Cron, Data, Option, Result } from "effect"
import YAML from "yaml"
import { type Millis, Slot } from "./domain.ts"

// Effect Cron is only ever given the zone "UTC". With a real zone it disagrees with GitHub across
// spring-forward and can throw in `prev`. Each entry's cron is evaluated on a wall-clock timeline
// instead: a WallMillis is a zone's local fields encoded as if they were UTC.
type WallMillis = Brand.Branded<number, "WallMillis">

interface CronEntry {
  readonly expression: string
  readonly zone: string
  readonly wall: Cron.Cron
}

// Slots before `since` (the workflow file's last change) belong to an older version of the file, so a
// cron edit never back-judges the lookback window against the new expression (R2).
export interface Schedule {
  readonly entries: ReadonlyArray<CronEntry>
  readonly since: Millis
}

export class ScheduleError extends Data.TaggedError("ScheduleError")<{ readonly message: string }> {}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// Wider than any real DST shift, so a wall time just outside the window can still map inside it.
const WALL_MARGIN = 3 * HOUR
const GITHUB_MIN_INTERVAL_MINUTES = 5

export const parseSchedule = (workflowYaml: string, since: Millis): Result.Result<Schedule, ScheduleError> => {
  let doc: unknown
  try {
    doc = YAML.parse(workflowYaml)
  } catch (e) {
    return Result.fail(new ScheduleError({ message: `workflow file is not valid YAML: ${String(e)}` }))
  }
  const on = isRecord(doc) ? doc["on"] : undefined
  const raw = isRecord(on) ? on["schedule"] : undefined
  if (raw === undefined || raw === null) return Result.succeed({ entries: [], since })
  if (!Array.isArray(raw)) return Result.fail(new ScheduleError({ message: "on.schedule must be a list" }))

  const entries: Array<CronEntry> = []
  for (const item of raw) {
    const entry = parseEntry(item)
    if (Result.isFailure(entry)) return Result.fail(entry.failure)
    entries.push(entry.success)
  }
  return Result.succeed({ entries, since })
}

const parseEntry = (item: unknown): Result.Result<CronEntry, ScheduleError> => {
  const fail = (message: string) => Result.fail(new ScheduleError({ message }))
  if (!isRecord(item) || typeof item["cron"] !== "string") return fail("each on.schedule entry needs a cron string")
  const expression = item["cron"].trim()
  const zone = item["timezone"] ?? "UTC"
  if (typeof zone !== "string" || !isTimeZone(zone)) return fail(`unknown timezone "${String(zone)}"`)
  // Effect Cron also accepts a leading seconds field. GitHub does not.
  if (expression.split(/\s+/).length !== 5) return fail(`cron "${expression}" must have exactly 5 fields`)
  const parsed = Cron.parse(expression, "UTC")
  if (Result.isFailure(parsed)) return fail(`cron "${expression}" is invalid: ${parsed.failure.message}`)
  const wall = parsed.success
  if (shortestGapMinutes(wall) < GITHUB_MIN_INTERVAL_MINUTES) {
    return fail(`cron "${expression}" runs more often than every ${GITHUB_MIN_INTERVAL_MINUTES} minutes, which GitHub does not run`)
  }
  try {
    Cron.next(wall, 0)
  } catch {
    return fail(`cron "${expression}" never fires`)
  }
  return Result.succeed({ expression, zone, wall })
}

// Effect Cron represents a `*` field as an empty set.
const shortestGapMinutes = (cron: Cron.Cron): number => {
  if (cron.minutes.size === 0) return 1
  const minutes = [...cron.minutes].sort((a, b) => a - b)
  const hours = cron.hours
  const consecutiveHours = hours.size === 0 || [...hours].some((h) => hours.has((h + 1) % 24))
  let gap = Infinity
  for (let i = 1; i < minutes.length; i++) gap = Math.min(gap, minutes[i]! - minutes[i - 1]!)
  if (consecutiveHours) gap = Math.min(gap, minutes[0]! + 60 - minutes[minutes.length - 1]!)
  return gap
}

export const slotsBetween = (schedule: Schedule, from: Millis, to: Millis): ReadonlyArray<Slot> => {
  const lo = Math.max(from, schedule.since)
  const found = new Set<number>()
  if (lo > to) return []
  for (const { wall, zone } of schedule.entries) {
    const wallEnd = toWall(to, zone) + WALL_MARGIN
    for (const w of Cron.sequence(wall, toWall(lo, zone) - WALL_MARGIN - 1)) {
      if (w.getTime() > wallEnd) break
      const t = toInstant(w.getTime() as WallMillis, zone)
      if (t >= lo && t <= to) found.add(t)
    }
  }
  return [...found].sort((a, b) => a - b).map(Slot)
}

export const slotAtOrBefore = (schedule: Schedule, t: Millis): Option.Option<Slot> => {
  let latest = -Infinity
  for (const { wall, zone } of schedule.entries) {
    let w = Cron.prev(wall, toWall(t, zone) + WALL_MARGIN + 1)
    while (toInstant(w.getTime() as WallMillis, zone) > t) w = Cron.prev(wall, w)
    latest = Math.max(latest, toInstant(w.getTime() as WallMillis, zone))
  }
  return latest >= schedule.since ? Option.some(Slot(latest)) : Option.none()
}

const formatters = new Map<string, Intl.DateTimeFormat>()

const formatter = (zone: string): Intl.DateTimeFormat => {
  let f = formatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
    formatters.set(zone, f)
  }
  return f
}

const isTimeZone = (zone: string): boolean => {
  try {
    formatter(zone)
    return true
  } catch {
    return false
  }
}

const toWall = (t: Millis, zone: string): WallMillis => {
  if (zone === "UTC") return t as WallMillis
  const p: Record<string, string> = {}
  for (const part of formatter(zone).formatToParts(t)) p[part.type] = part.value
  return Date.UTC(+p["year"]!, +p["month"]! - 1, +p["day"]!, +p["hour"]!, +p["minute"]!, +p["second"]!) as WallMillis
}

const offset = (t: Millis, zone: string): number => toWall(t, zone) - t

// A day either side spans any single transition; a wall time encoded as UTC can sit up to 14 h from its instant.
// Gap: the transition instant, matching GitHub's documented "2:30 runs at 3:00".
// Fold: the earlier occurrence, once. GitHub does not document fold behavior.
const toInstant = (w: WallMillis, zone: string): Millis => {
  if (zone === "UTC") return w
  const before = w - offset(w - DAY, zone)
  const after = w - offset(w + DAY, zone)
  const valid = [before, after].filter((c) => toWall(c, zone) === w)
  if (valid.length > 0) return Math.min(...valid)
  let lo = Math.min(before, after)
  let hi = Math.max(before, after)
  const offsetBefore = offset(lo, zone)
  while (hi - lo > MINUTE) {
    const mid = lo + Math.floor((hi - lo) / (2 * MINUTE)) * MINUTE
    if (offset(mid, zone) === offsetBefore) lo = mid
    else hi = mid
  }
  return hi
}

const isRecord = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null && !Array.isArray(u)

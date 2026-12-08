import { Brand, Effect, Option, Schema } from "effect"
import { type Entry, type Millis, RunId, Slot, type SlotVerdict, type Target, targetLabel } from "./domain.ts"
import { type CommentId, GitHub, type GitHubError, type GitHubShape, type IssueNumber } from "./github.ts"

export type UtcDay = Brand.Branded<string, "UtcDay">
export const UtcDay = Brand.nominal<UtcDay>()

export interface LedgerIndex {
  readonly verdicts: ReadonlyMap<Slot, SlotVerdict>
  readonly lateRuns: ReadonlySet<RunId>
  readonly claimedRuns: ReadonlySet<RunId>
}

export interface LedgerHandle {
  readonly index: LedgerIndex
  readonly record: (entries: ReadonlyArray<Entry>, now: Millis) => Effect.Effect<void, GitHubError>
}

export interface DayComment {
  readonly day: UtcDay
  readonly part: number
  readonly entries: ReadonlyArray<Entry>
}

const LABEL = "chronicle-ledger"
// GitHub caps a comment body at 65536 characters.
export const COMMENT_LIMIT = 60_000
const HUMAN_TEXT_LIMIT = 200

// `since` is the evaluation window start. Any entry about a slot or run in the window was written after it.
export const open = (target: Target, since: Millis): Effect.Effect<LedgerHandle, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub
    const marker = issueMarker(target)
    const issue = (yield* gh.issues(target.repo, LABEL))
      .filter((i) => i.mine && i.body.includes(marker))
      .sort((a, b) => a.number - b.number)[0]
    const days: Array<DayPart> = []
    if (issue) {
      for (const c of yield* gh.comments(target.repo, issue.number, since)) {
        if (!c.mine) continue
        const parsed = parseDayComment(c.body)
        if (Option.isSome(parsed)) days.push({ ...parsed.value, id: c.id, body: c.body })
      }
    }
    return {
      index: indexEntries(days.flatMap((d) => d.entries)),
      record: (entries, now) => record(gh, target, issue?.number, days, entries, now),
    }
  })

// The first entry per key wins, so duplicates from a crashed continuation write are harmless.
export const indexEntries = (entries: Iterable<Entry>): LedgerIndex => {
  const verdicts = new Map<Slot, SlotVerdict>()
  const lateRuns = new Set<RunId>()
  const claimedRuns = new Set<RunId>()
  for (const entry of entries) {
    if (entry._tag === "LateOriginal") {
      lateRuns.add(entry.run.id)
      continue
    }
    if (verdicts.has(entry.slot)) continue
    verdicts.set(entry.slot, entry)
    if (entry._tag === "Backfilled") claimedRuns.add(entry.run.id)
  }
  return { verdicts, lateRuns, claimedRuns }
}

interface DayPart extends DayComment {
  readonly id: CommentId
  readonly body: string
}

type CommentWrite =
  | { readonly _tag: "Update"; readonly id: CommentId; readonly body: string; readonly entries: ReadonlyArray<Entry> }
  | { readonly _tag: "Create"; readonly body: string; readonly entries: ReadonlyArray<Entry> }

// Lines are appended to the stored text, never re-rendered, so a human note in the comment survives.
// Each write logs its own entries once it lands (R11), so a failure midway logs only what was written.
const record = (
  gh: GitHubShape,
  target: Target,
  existing: IssueNumber | undefined,
  days: ReadonlyArray<DayPart>,
  entries: ReadonlyArray<Entry>,
  now: Millis,
): Effect.Effect<void, GitHubError> =>
  Effect.gen(function* () {
    if (entries.length === 0) return
    const issue =
      existing ??
      (yield* gh.createIssue(target.repo, {
        title: `Chronicle ledger: ${target.workflow}`,
        body: issueBody(target),
        labels: [LABEL],
      }))
    for (const write of planAppend(days, utcDay(now), entries)) {
      if (write._tag === "Update") yield* gh.updateComment(target.repo, write.id, write.body)
      else yield* gh.createComment(target.repo, issue, write.body)
      yield* Effect.forEach(write.entries, (e) => Effect.logInfo("ledger").pipe(Effect.annotateLogs(logFields(target, e))), {
        discard: true,
      })
    }
  })

const planAppend = (days: ReadonlyArray<DayPart>, day: UtcDay, entries: ReadonlyArray<Entry>): ReadonlyArray<CommentWrite> => {
  const writes: Array<CommentWrite> = []
  const pending = entries.map((entry) => ({ entry, line: renderLine(day, entry) }))
  const last = days.filter((d) => d.day === day).sort((a, b) => b.part - a.part)[0]
  const fill = (body: string, force: boolean) => {
    const taken: Array<Entry> = []
    while (pending.length > 0) {
      const next = `${body}\n${pending[0]!.line}`
      if (next.length > COMMENT_LIMIT && !(force && taken.length === 0)) break
      body = next
      taken.push(pending.shift()!.entry)
    }
    return { body, taken }
  }
  if (last) {
    const { body, taken } = fill(last.body.trimEnd(), false)
    if (taken.length > 0) writes.push({ _tag: "Update", id: last.id, body, entries: taken })
  }
  let part = last?.part ?? 0
  while (pending.length > 0) {
    part += 1
    const { body, taken } = fill(header(day, part), true)
    writes.push({ _tag: "Create", body, entries: taken })
  }
  return writes
}

export const renderDayComment = (comment: DayComment): string =>
  [header(comment.day, comment.part), ...comment.entries.map((e) => renderLine(comment.day, e))].join("\n")

export const parseDayComment = (body: string): Option.Option<DayComment> => {
  const [first = "", ...rest] = body.split(/\r?\n/)
  const head = /^<!-- chronicle:day (\d{4}-\d{2}-\d{2}) part=(\d+) -->$/.exec(first.trim())
  if (!head) return Option.none()
  const entries: Array<Entry> = []
  for (const line of rest) {
    const json = [...line.matchAll(/<!-- chronicle:e (\{[^>]*\}) -->/g)].at(-1)?.[1]
    if (json === undefined) continue
    const entry = Option.flatMap(decodeMarker(json), fromMarker)
    if (Option.isSome(entry)) entries.push(entry.value)
  }
  return Option.some({ day: UtcDay(head[1]!), part: Number(head[2]), entries })
}

const header = (day: UtcDay, part: number): string =>
  `<!-- chronicle:day ${day} part=${part} -->\n**${day} (UTC)${part > 1 ? `, part ${part}` : ""}**\n`

const issueMarker = (target: Target): string => `<!-- chronicle:ledger ${targetLabel(target)} -->`

const issueBody = (target: Target): string =>
  [
    issueMarker(target),
    `Chronicle records here every scheduled run of \`${target.workflow}\` that GitHub did not create, and what Chronicle did about it.`,
    "One comment per UTC day. Times are UTC.",
  ].join("\n\n")

const utcDay = (t: Millis): UtcDay => UtcDay(new Date(t).toISOString().slice(0, 10))

const clock = (day: UtcDay, t: Millis): string => {
  const iso = new Date(t).toISOString()
  return iso.slice(0, 10) === day ? iso.slice(11, 16) : `${iso.slice(5, 10)} ${iso.slice(11, 16)}`
}

const delay = (ms: number): string => {
  const total = Math.floor(ms / 60_000)
  const parts = [
    [Math.floor(total / 1440), "d"],
    [Math.floor(total / 60) % 24, "h"],
    [total % 60, "m"],
  ] as const
  return `+${parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).join(" ") || "0m"}`
}

// The visible text must never open or close an HTML comment, or it would hide the marker that follows it.
const humanText = (s: string): string =>
  s.replace(/\s+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, HUMAN_TEXT_LIMIT)

const runLink = (run: { readonly id: RunId; readonly url: string }) => `[run ${run.id}](${run.url})`

const renderLine = (day: UtcDay, entry: Entry): string => {
  const at = clock(day, entry.slot)
  const text = (() => {
    switch (entry._tag) {
      case "Missed":
        return `${at} missed. Not backfilled.`
      case "Backfilled":
        return `${at} missed. Backfilled: ${runLink(entry.run)}`
      case "BackfillFailed":
        return `${at} missed. Backfill failed: ${entry.status} ${humanText(entry.message)}`
      case "LateOriginal":
        return `${at} original arrived late at ${clock(day, entry.arrivedAt)} (${delay(entry.arrivedAt - entry.slot)}): ${runLink(entry.run)}`
    }
  })()
  // JSON can only hold `<` or `>` inside strings, so escaping them keeps a message from closing the marker early.
  const json = JSON.stringify(toMarker(entry)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
  return `- ${text} <!-- chronicle:e ${json} -->`
}

const Marker = Schema.Union([
  Schema.Struct({ v: Schema.Literal(1), t: Schema.Literal("Missed"), slot: Schema.String }),
  Schema.Struct({ v: Schema.Literal(1), t: Schema.Literal("Backfilled"), slot: Schema.String, run: Schema.Number, url: Schema.String }),
  Schema.Struct({
    v: Schema.Literal(1),
    t: Schema.Literal("BackfillFailed"),
    slot: Schema.String,
    status: Schema.Number,
    message: Schema.String,
  }),
  Schema.Struct({
    v: Schema.Literal(1),
    t: Schema.Literal("LateOriginal"),
    slot: Schema.String,
    run: Schema.Number,
    url: Schema.String,
    arrived: Schema.String,
  }),
])
type Marker = typeof Marker.Type

const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Marker))

const iso = (t: Millis) => new Date(t).toISOString()

const toMarker = (entry: Entry): Marker => {
  const slot = iso(entry.slot)
  switch (entry._tag) {
    case "Missed":
      return { v: 1, t: "Missed", slot }
    case "Backfilled":
      return { v: 1, t: "Backfilled", slot, run: entry.run.id, url: entry.run.url }
    case "BackfillFailed":
      return { v: 1, t: "BackfillFailed", slot, status: entry.status, message: entry.message }
    case "LateOriginal":
      return { v: 1, t: "LateOriginal", slot, run: entry.run.id, url: entry.run.url, arrived: iso(entry.arrivedAt) }
  }
}

const fromMarker = (m: Marker): Option.Option<Entry> => {
  const slotMs = Date.parse(m.slot)
  if (Number.isNaN(slotMs)) return Option.none()
  const slot = Slot(slotMs)
  switch (m.t) {
    case "Missed":
      return Option.some({ _tag: "Missed", slot })
    case "Backfilled":
      return Option.some({ _tag: "Backfilled", slot, run: { id: RunId(m.run), url: m.url } })
    case "BackfillFailed":
      return Option.some({ _tag: "BackfillFailed", slot, status: m.status, message: m.message })
    case "LateOriginal": {
      const arrivedAt = Date.parse(m.arrived)
      if (Number.isNaN(arrivedAt)) return Option.none()
      return Option.some({ _tag: "LateOriginal", slot, run: { id: RunId(m.run), url: m.url }, arrivedAt })
    }
  }
}

const logFields = (target: Target, entry: Entry): Record<string, string | number> => {
  const base = { target: targetLabel(target), kind: entry._tag, slot: iso(entry.slot) }
  switch (entry._tag) {
    case "Missed":
      return base
    case "Backfilled":
      return { ...base, run: entry.run.id, runUrl: entry.run.url }
    case "BackfillFailed":
      return { ...base, status: entry.status, error: entry.message }
    case "LateOriginal":
      return {
        ...base,
        run: entry.run.id,
        runUrl: entry.run.url,
        arrived: iso(entry.arrivedAt),
        delayMinutes: Math.floor((entry.arrivedAt - entry.slot) / 60_000),
      }
  }
}

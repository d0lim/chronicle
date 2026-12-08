import { Brand, type Duration } from "effect"

export type Millis = number

// Branded so a run's creation time can never be passed where a slot is expected.
export type Slot = Brand.Branded<number, "Slot">
export const Slot = Brand.nominal<Slot>()

export type RunId = Brand.Branded<number, "RunId">
export const RunId = Brand.nominal<RunId>()

export type WorkflowFile = Brand.Branded<string, "WorkflowFile">
export const WorkflowFile = Brand.nominal<WorkflowFile>()

export interface Repo {
  readonly owner: string
  readonly name: string
}

export interface Target {
  readonly repo: Repo
  readonly workflow: WorkflowFile
}

export const targetLabel = (t: Target): string => `${t.repo.owner}/${t.repo.name}/${t.workflow}`

export interface RunRef {
  readonly id: RunId
  readonly url: string
}

// github.ts drops every other run, including manual dispatches by humans.
export interface Run extends RunRef {
  readonly createdAt: Millis
  readonly origin: "schedule" | "chronicle"
}

export type Entry = Missed | Backfilled | BackfillFailed | LateOriginal
export type SlotVerdict = Missed | Backfilled | BackfillFailed

export interface Missed {
  readonly _tag: "Missed"
  readonly slot: Slot
}

export interface Backfilled {
  readonly _tag: "Backfilled"
  readonly slot: Slot
  readonly run: RunRef
}

export interface BackfillFailed {
  readonly _tag: "BackfillFailed"
  readonly slot: Slot
  readonly status: number
  readonly message: string
}

export interface LateOriginal {
  readonly _tag: "LateOriginal"
  readonly slot: Slot
  readonly run: RunRef
  readonly arrivedAt: Millis
}

// Only definitive answers. A timeout, 5xx or 429 is a GitHubError, so it can never become a ledger fact.
export type DispatchOutcome =
  | { readonly _tag: "Created"; readonly run: RunRef }
  | { readonly _tag: "Rejected"; readonly status: number; readonly message: string }

export interface Timing {
  readonly tick: Duration.Duration
  readonly grace: Duration.Duration
  readonly lookback: Duration.Duration
}

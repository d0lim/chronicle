import type { Entry, RunId, Slot, SlotVerdict } from "./domain.ts"

export interface LedgerIndex {
  readonly verdicts: ReadonlyMap<Slot, SlotVerdict>
  readonly lateRuns: ReadonlySet<RunId>
  readonly claimedRuns: ReadonlySet<RunId>
}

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

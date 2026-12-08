import { Logger } from "effect"

export interface LogLine {
  readonly message: unknown
  readonly level: string
  readonly annotations: Readonly<Record<string, unknown>>
}

export const captureLogs = () => {
  const lines: Array<LogLine> = []
  const layer = Logger.layer([
    Logger.map(Logger.formatJson, (line) => {
      lines.push(JSON.parse(line))
    }),
  ])
  return { lines, layer }
}

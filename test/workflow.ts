export const workflow = (
  crons: ReadonlyArray<string | { readonly cron: string; readonly zone: string }>,
  options: { readonly dispatch?: boolean } = {},
): string =>
  [
    "on:",
    "  schedule:",
    ...crons.flatMap((c) =>
      typeof c === "string" ? [`    - cron: "${c}"`] : [`    - cron: "${c.cron}"`, `      timezone: ${c.zone}`],
    ),
    ...(options.dispatch === false ? [] : ["  workflow_dispatch:"]),
    "jobs:",
    "  run:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo hi",
  ].join("\n")

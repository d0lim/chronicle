# Chronicle

Chronicle runs your GitHub Actions workflows when GitHub drops their `schedule` runs.
You list the workflows. For each scheduled time that GitHub did not run, Chronicle calls `workflow_dispatch` once and records the miss in an issue in that repository.

GitHub documents that `schedule` runs can be delayed or dropped under load.
Chronicle is a bridge until that stops happening.
It runs on your own infrastructure, authenticates as a GitHub App you own, and sends your credentials only to the GitHub API.
It never cancels a run and never edits a workflow file.

## Check that a workflow can be backfilled

A workflow is a good target when all of these hold:

- It has `on.schedule` and `on.workflow_dispatch`.
- Its `workflow_dispatch` trigger has no required inputs.
- It is safe to run twice. GitHub can still deliver a late `schedule` run after Chronicle has already dispatched one, and Chronicle leaves that late run alone.

Chronicle calls a missing `workflow_dispatch` trigger or a required input a failed backfill and records GitHub's error. It does not change the workflow.

Do not list a workflow whose manual run means something different from its scheduled run, such as a workflow that deploys when started by hand.

## Set up Chronicle

1. Create a GitHub App in your organization or account settings.
   Turn off the webhook. Chronicle never receives webhooks and needs no public address.
2. Give the App these repository permissions:
   - **Actions** set to read and write. Chronicle lists runs and calls `workflow_dispatch`.
   - **Contents** set to read-only. Chronicle reads the workflow file to learn its cron entries.
   - **Issues** set to read and write. Chronicle writes the ledger issue.
   - **Metadata** set to read-only. GitHub adds this one automatically.
3. Generate a private key for the App and note its App ID.
4. Install the App on every repository that holds a target workflow.
5. Write `chronicle.yaml`. Start from [`chronicle.example.yaml`](chronicle.example.yaml):

   ```yaml
   targets:
     - your-org/billing/sync-ledger.yml
     - your-org/infra/nightly-backup.yaml
   ```

6. Run exactly one instance:

   ```sh
   docker build -t chronicle .
   docker run -d --name chronicle --restart unless-stopped \
     -e GITHUB_APP_ID=123456 \
     -e GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/app.pem \
     -v "$PWD/app.pem:/run/secrets/app.pem:ro" \
     -v "$PWD/chronicle.yaml:/app/chronicle.yaml:ro" \
     chronicle
   ```

   Without Docker, install Bun 1.4 and run `bun install --production`, then `bun run src/main.ts`.

Run only one instance. Two instances that overlap can both dispatch the same slot before either sees the other's run.

## Configuration reference

`chronicle.yaml` has two keys.

| Key | Default | Meaning |
| --- | --- | --- |
| `targets` | required | List of `owner/repo/file.yml`. The file is the workflow's file name under `.github/workflows/`. |
| `timing.tick` | `60 seconds` | Time between the end of one check and the start of the next. |
| `timing.grace` | `5 minutes` | A `schedule` run created this long after its slot still counts as on time. |
| `timing.lookback` | `24 hours` | How far back each check judges slots. Keep it longer than any outage you expect. |

Timing values are durations such as `90 seconds`, `5 minutes`, or `24 hours`.

Chronicle reads these environment variables.

| Variable | Meaning |
| --- | --- |
| `CHRONICLE_CONFIG` | Path to the config file. Default `./chronicle.yaml`. |
| `GITHUB_APP_ID` | The App ID or client ID. |
| `GITHUB_APP_PRIVATE_KEY` | The App's PEM private key. A key with literal `\n` sequences also works. |
| `GITHUB_APP_PRIVATE_KEY_FILE` | Path to the PEM file. Set this or `GITHUB_APP_PRIVATE_KEY`, not both. |
| `GITHUB_TOKEN` | A personal token for local development. It cannot be combined with the App variables. |
| `GITHUB_API_URL` | API base URL. Default `https://api.github.com`. |
| `CHRONICLE_LOG_LEVEL` | `Trace`, `Debug`, `Info`, `Warn`, or `Error`. Default `Info`. `Debug` logs every GitHub request with its rate-limit headers. |

With `GITHUB_TOKEN`, Chronicle treats every manual dispatch by that token's user as its own.
Use the token only in a sandbox.

## Read the ledger

Chronicle creates one issue per target the first time it has something to record.
The issue is titled `Chronicle ledger: <file>` and labeled `chronicle-ledger`.
Subscribe to it to get GitHub notifications for misses.

Chronicle writes one comment per UTC day and appends that day's records to it.
GitHub keeps every edit in the comment's history.
A day that passes 60,000 characters continues in a second comment.
All times are UTC.

```
2026-12-08 (UTC)

- 10:00 missed. Not backfilled.
- 10:15 missed. Backfilled: run 19876543210
- 10:15 original arrived late at 18:00 (+7h 45m): run 19876551234
- 10:30 missed. Backfill failed: 422 Workflow does not have 'workflow_dispatch' trigger
```

Each line also carries a hidden HTML comment with the record as JSON.
Chronicle reads those markers back on the next check.
You can add notes to a day comment, and Chronicle keeps them when it appends.

Chronicle prints the same records to stdout as JSON lines:

```json
{"message":"ledger","level":"INFO","annotations":{"target":"your-org/billing/sync-ledger.yml","kind":"Backfilled","slot":"2026-12-08T10:15:00.000Z","run":19876543210,"runUrl":"https://github.com/your-org/billing/actions/runs/19876543210"}}
```

## How Chronicle decides

Chronicle keeps no database.
Every minute it reads three things for each target: the workflow file, the workflow's recent runs, and the ledger issue.
A restart loses nothing.

A slot is a time the workflow's cron entries name.
Chronicle judges a slot once `grace` plus 30 seconds have passed since it.

- If GitHub created a `schedule` run within `grace` of the slot, the slot ran on time. Chronicle records nothing.
- If the ledger already has a record for the slot, Chronicle does nothing more.
- If the slot is the latest one judged, and no `schedule` run or Chronicle run was created since that slot, Chronicle dispatches once.
- Every other unrecorded slot is recorded as missed and not backfilled.

After an outage, Chronicle therefore dispatches only the latest slot and records the rest.
Most scheduled jobs bring something up to date, and one run does that.

A `schedule` run that arrives after its grace window is recorded as a late original, with its delay.
Chronicle does not cancel it.

The dispatch request is never retried within a check.
If the request times out, the next check reads the run list.
A run that GitHub created counts as the backfill. If GitHub created no run, Chronicle dispatches again.

### Cron entries, time zones, and edits

Chronicle reads `on.schedule` from the workflow file on the default branch.
It accepts GitHub's cron format: five fields with `*`, `,`, `-`, `/`, and month and weekday names.
It skips a workflow whose cron asks for runs less than 5 minutes apart and logs a warning. GitHub never runs a workflow more often than every 5 minutes, so Chronicle would otherwise dispatch every minute.

Each entry's `timezone` applies to that entry.
When a time does not exist because clocks move forward, the slot is at the moment of the change, as GitHub documents.
When a time happens twice because clocks move back, Chronicle uses the first occurrence only. GitHub does not document this case.

When you edit a workflow file, Chronicle judges only slots after the edit.
It never checks the past `lookback` against a cron that was not yet in force.

## Known limits

- **Frequent crons blur which slot a run belongs to.** GitHub's run carries no slot. Chronicle credits a `schedule` run to the latest slot at or before its creation time. For a `*/15` cron, a run for 10:15 that arrives at 10:32 counts as an on-time run for 10:30, and 10:15 is judged on its own.
- **Keep `grace` well below the shortest interval between slots.** A backfill for one slot that runs after the next slot also covers the next slot, so that slot is recorded as not backfilled. With a `*/5` cron and the default 5-minute grace, every other slot is covered this way.
- **Records older than `lookback` are lost.** After an outage longer than `lookback`, the oldest missed slots are never recorded.
- **Manual runs do not count.** A person who runs the workflow by hand does not stop Chronicle from backfilling a missed slot.
- **The run list can lag.** Chronicle reads runs right after a restart. If GitHub has not yet listed a run that Chronicle dispatched just before the restart, Chronicle can dispatch the same slot a second time.

## Remove Chronicle

1. Stop the container or process.
2. Uninstall the GitHub App from your repositories, then delete the App.

Chronicle leaves only the ledger issues behind.
It asked nothing of your workflows except a `workflow_dispatch` trigger, which you can keep or remove.

## Develop Chronicle

```sh
bun install
bun run typecheck
bun test
```

Tests run the real cron parser, reconciler, and ledger format against an in-memory GitHub.

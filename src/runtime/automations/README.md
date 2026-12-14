# Ramo automations (ported from OpenCode)

Ramo's automations framework is a port of OpenCode's automations
(sst/opencode, `dev` branch), not a from-scratch design. the owner’s rule for
this harness is to port proven code before making it ourselves, and
OpenCode's semantics were the proven shape: a scheduled script runs with
**no model call**, and only returns a prompt to the model when it decides
something is worth acting on.

## Ported from OpenCode

| OpenCode source | What was ported |
| --- | --- |
| `packages/schema/src/automation.ts` | Trigger/action shapes (`at`, `every`, `cron`; `prompt`, `code` actions), the code return contract `nothing \| { state?, done?, send? }` with excess keys rejected, `input = { state, now, runs, args }`, `aut_` ids, status/outcome literals (`active/paused/done`, `fired/late/skipped/disabled/failed/expired`). |
| `packages/core/src/automation.ts` | Scheduler semantics: `following()` slot math (missed slots skipped, `every` keeps phase, cron strictly-after), min intervals (code 15s, prompt 1m), late marking after 60s, expiry, disabled-config retry after 1h, failed-delivery retry after 5m, run counting, leader election so only one process ticks. |
| `packages/core/src/automation/code.ts` | Runner limits: 30s timeout, 32 KiB bounded output (`boundedOutput`/`handoffOutput` kept), tools named in the program must exist or the run is *skipped* (`unavailable`), delivery failure commits neither state nor done. |
| `packages/core/src/automation/sql.ts` | The runtime field set (`status`, `next_due_at`, `run_count`, `failures`, `last_run_at`, `last_outcome`, `last_output`, `retry_at`, `state`) — stored per entry as `runtime` in JSON instead of SQLite columns. |
| `packages/codemode` (concept) | Confined script execution: only bridged tools + captured console, no ambient host access. |

## How the Ramo wiring differs

- **Storage:** one JSON file, `%APPDATA%\Ramo\work\automations.json`,
  instead of OpenCode's SQLite `automation` table. Entries are hand-editable;
  the scheduler re-reads the file each tick and merges runtime fields back
  by id without clobbering edits.
- **Scripts:** OpenCode stores code inline in the DB row. Ramo accepts
  inline `action.code` **or** `action.script` (a path resolved in
  `%APPDATA%\Ramo\work\automations\`, or absolute).
- **Sandbox:** Node `vm` instead of CodeMode. No `require`, `process`,
  `fetch`, or filesystem handles inside; `console.*` is captured into
  `lastOutput`. Code generation (`eval`, `Function`) is disabled.
- **Tools:** OpenCode runs its tool/MCP catalog statically referenced as
  `tools.<ns>.<tool>(...)`. Ramo's worker tools live inside the kernel
  worker process, so the automation host bridges a small read-only set
  directly: `tools.diskSpace(path)`, `tools.fileExists(path)`,
  `tools.stat(path)`, `tools.readText(path, maxBytes)`, `tools.listDir(path)`,
  resolved relative to the automation's directory. Unknown tool names make
  the run *skipped*, as in OpenCode.
- **Prompt delivery:** OpenCode admits a prompt into the creating session
  (or a fresh subagent child). Ramo opens/prompts a dedicated per-automation
  kernel session (`automation-<id>`, assistant workspace, shared memory on)
  through the same `WorkService` both windows use, and reuses its session id.
- **Leader lease:** OpenCode uses a SQLite lease. Ramo uses an
  `automations.lock` file (pid + heartbeat, 45s staleness) so exactly one of
  the desktop app / web gateway ticks, whichever is running.
- **Not ported (yet):** `event` triggers (MCP push delivery) and `shell`
  actions. Config entries using them are skipped with a warning. Cron uses
  a 5-field local implementation (minute granularity, Vixie dom/dow OR,
  ~5-year search so leap days resolve); DST gap/fold slots step forward an
  hour like OpenCode's `nextCron`.

## Running it

Both hosts start the scheduler when they boot (desktop `main.cjs`, web
`server.cjs`); it ticks every 5s and only the lease leader runs due
automations. The browser gateway also exposes:

- `GET /api/automations` — list with runtime state.
- `POST /api/automations/run` `{ "id": "..." }` — run one automation now,
  leaving its schedule unchanged.

## Example (proof, not installed by default)

`examples/disk-space-check.js` + `example-automations.json`: every hour it
reads free space on `C:` via `tools.diskSpace`, logs the numbers, returns
nothing while space is healthy (zero tokens), and returns a `send` prompt
only when free space drops under the threshold. To try it: copy
`example-automations.json` to `%APPDATA%\Ramo\work\automations.json` and
`examples/disk-space-check.js` to `%APPDATA%\Ramo\work\automations\`, then
open the desktop app or the web gateway (or `POST /api/automations/run`).
The framework tests (`tests/automations.test.mjs`) run the same example
script both ways — healthy (no prompt, no model) and low (one prompt) —
against a fake delivery host.

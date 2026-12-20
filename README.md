# pi-swarm

`/swarm <task>` makes your Pi chat the coordinator of parallel, named Pi sessions on one shared board. This native extension targets the [Antigravity (`agy`) CLI workflow](https://antigravity.google/docs/swarm.md), not the app's Graph/replay UI. No `agy` required.

**Preview · quota heavy.** Each working agent spends your provider quota. Waiting workers make no model calls.

## Run locally

Use Pi 1.10.0 (Node.js 22.19+) with a tool-capable model selected via `/model`. From your project, choose one:

```sh
pi -e /absolute/path/to/pi-swarm                     # once, no build
pi install --local /absolute/path/to/pi-swarm && pi  # persist for this trusted project
```

Omit `--local` for a personal install. Workers use `pi` on `PATH` or the executable specified by `PI_SWARM_PI`. Use interactive Pi or long-lived RPC (text snapshots and UI requests), not `pi -p`.

## Start and steer

```text
/swarm Add tests for dates.ts and prices.ts. Assign one worker per file and a verifier to review both diffs and run npm test.
/swarm Investigate slow startup with three read-only workers covering imports, config and plugins. Rank the evidence without editing files.
```

Start one swarm at a time while idle. `/swarm` shows help; Tab completes commands. The coordinator posts public briefs and delegates implementation and verification (one verifier per 2–4 workers). Check the evidence yourself: the extension checks staffing, not test results. Steer the coordinator in ordinary chat.

- **Board:** `Alt+S` or `/swarm board`. The tray shows the latest post, count and running workers. From an empty default editor, press ↓ then Enter to open a row. After the coordinator's turn, `Alt+X` hides it until the next post. On macOS, Alt requires Option as Meta.
- **Roster:** `/swarm agents` or `/agents` if unclaimed. Start a prompt with `@verifier also check edge cases` for a private text message to that live worker. Unknown names and names matching local paths go to Pi normally; use the board when unsure.
- **Approvals/questions:** `Alt+J` or `/swarm answer` opens the next request. No `agy` Ctrl+K quick approval.
- **Stop:** `/swarm stop` or `/swarm cancel`. Closing the board doesn't stop work.

| Board key | Action |
| --- | --- |
| Tab / Shift+Tab, `z` | Cycle Roster, Posts and Message; zoom or restore a pane |
| `j` / `k` or ↓ / ↑, `g` / `G` | Move or scroll; jump to start / end |
| Enter, Space | Toggle roster details or the Message pane; expand a post inline |
| `[` / `]`, `f` | Step between posts in Message; toggle follow-latest |
| `p` | Filter to/from the selected member or author; press again to clear |
| `o`, then `m` | Open a member's recent activity; compose a private worker message (Enter sends) |
| Esc, `q` | Back one step; close the board |

## Lifecycle and limits

- Workers start fresh or fork a recorded worker conversation. **Working** includes tool calls. **Waiting** resumes with the same history on direct input or a board mention: `@api`, `@fix` (the group `@fix-1`, `@fix-2`, …) or `@all`. The local `@monitor` nudges the coordinator once after a 30-second stall; that wake can cost tokens.
- **Paused** after an error or quota failure needs a mention, direct message or model change, not just a quota refresh. **Killed** is permanent; add a new name instead.
- Workers default to the coordinator's model. Request an available, in-scope `provider/model` at creation or switch a waiting or paused worker. Use `/login`, provider settings or the environment for authentication; a parent-only `--api-key` isn't forwarded.
- Maximum 8 per batch, 16 live workers and verifiers combined; 8 KiB per JSON-quoted post or direct message.
- Finishing posts a summary and stops workers. Coordinator abort, session switch, tree navigation, reload or exit also stop work without undoing edits. Saved sessions restore the branch's last board read-only. Start another `/swarm <task>` for a new team.

## Files, permissions and privacy

**Shared workspace by default.** Request isolation for overlapping edits. Git worktrees include staged and unstaged changes and non-ignored untracked files, not ignored dependencies. Stick to the shared workspace if isolation would omit trusted `.pi/settings.json` or `.pi/extensions`. Non-Git copies are limited to 100,000 entries / 4 GiB. No automatic merge: land changes before removal. Removing a worker discards only clean, landed worktrees or unchanged copies; otherwise it warns and preserves them. Finishing alone leaves copies for review (`git worktree list`).

**Not a sandbox.** Workers inherit your environment and Pi agent directory. Pi respects project trust and reloads extensions, including permission hooks. Workers use the parent's enabled core tools plus board tools; built-in MCP is disabled. Read-only workers lack shell and write tools. Pi doesn't ask before every action. Review extensions and limit credentials.

Posts are public to the team. Direct messages and replies aren't automatically posted, but reach the worker's provider and recorded history, including later forks or model switches. Keep secrets out. Worker sessions and optional `workspace/` copies live under `~/.pi/agent/swarm/<swarm-id>/<name>/` by default, even with a `--no-session` coordinator.

## Tests

`npm ci && npm run check` type-checks and runs the tests. The POSIX integration test (`node --test test/live.test.ts`) drives real Pi RPC workers against a loopback provider without credentials or external model calls.

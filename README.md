# pi-swarm

`/swarm <task>` makes your Pi chat the coordinator of parallel, named Pi sessions on one shared board. This native extension targets the [Antigravity (`agy`) CLI workflow](https://antigravity.google/docs/swarm.md), not the app's Graph/replay UI. No `agy` required.

**Preview · quota heavy.** Each working agent spends your provider quota. Waiting workers make no model calls.

## Run locally

Use Pi 1.10.0 (Node.js 22.19+) with a tool-capable model selected via `/model`. From your project, choose one:

```sh
pi -e /absolute/path/to/pi-swarm                     # once, no build
pi install /absolute/path/to/pi-swarm && pi          # personal install
pi install --local /absolute/path/to/pi-swarm && pi  # trusted project, shared workspace only
```

Workers use `pi` on `PATH` or the executable specified by `PI_SWARM_PI`. For [isolated workers](#worker-policy), prefer `-e` or a personal install.

### Headless and RPC

```sh
pi -p -e /absolute/path/to/pi-swarm '/swarm Review the parser and its tests read-only.'
pi --mode json -e /absolute/path/to/pi-swarm '/swarm Compare the API docs with the routes.'
```

Both wait for workers and queued coordinator turns. `-p` prints the final reply; `--mode json` streams Pi events as JSONL. Worker dialogs are cancelled, not approved. Once no workers are running, the coordinator can end the run with a plain reply; waiting instead of replying is an error. Ctrl+C interrupts the run.

For ongoing steering, use interactive Pi or `--mode rpc`. RPC clients receive public board snapshots and handle worker dialogs via Pi's extension UI protocol.

## Start and steer

```text
/swarm Add tests for dates.ts and prices.ts. Assign one worker per file and a verifier to review both diffs and run npm test.
/swarm Investigate slow startup with three read-only workers covering imports, config and plugins. Rank the evidence without editing files.
```

Start one swarm at a time while idle. `/swarm` shows help; Tab completes commands. The coordinator posts public briefs and delegates implementation and verification (one verifier per 2–4 workers). Check the evidence yourself: the extension checks staffing, not test results. Steer the coordinator in ordinary chat.

- **Board:** `Alt+S` or `/swarm board`. The tray shows the latest post, count and running workers. From an empty default editor, press ↓ then Enter to open a row. After the coordinator's turn, `Alt+X` hides it until the next post. On macOS, Alt requires Option as Meta.
- **Roster:** `/swarm agents` or `/agents` if unclaimed.
- **Direct messages:** During a swarm, start with an exact worker or verifier address followed by whitespace and text, e.g. `@api check edge cases`. If `api` also names a local file or directory, Pi warns and sends nothing. Use the board (`o`, then `m`) for the worker or `@./api` for the file. A killed member's address also warns without forwarding. Bare `@api`, paths like `@api/routes.ts`, and unknown names remain normal Pi input.
- **Approvals/questions:** `Alt+J` or `/swarm answer` opens the next request for review. Unlike `agy`, `Ctrl+K` does not approve anything; Pi's default editor uses it to delete to the end of the line.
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

- Workers start fresh or fork a recorded worker conversation, even from a killed member. **Working** includes tool calls. **Waiting** resumes with the same history on direct input or a board mention: `@api`, `@fix` (the group `@fix-1`, `@fix-2`, …) or `@all`. In interactive and RPC sessions, the local `@monitor` nudges the coordinator once after 30 seconds of inactivity; that wake can cost tokens.
- **Paused** after an error or quota failure needs a mention, direct message or model change, not just a quota refresh. **Killed** is permanent; add a new name instead.
- Workers default to the coordinator's model. Request an available, in-scope `provider/model` at creation or switch a waiting or paused worker. Use `/login`, provider settings or the environment for authentication; a parent-only `--api-key` isn't forwarded.
- Maximum 8 per batch, 16 live workers and verifiers combined; 8 KiB per JSON-quoted post or direct message.
- Finishing posts a summary and stops workers. The coordinator can't run commands or edit files during its final report. Normal tools return once that turn settles.
- Coordinator abort, session switch, tree navigation, reload or exit stop work without undoing edits. Saved sessions restore the branch's last board read-only. Start another `/swarm <task>` for a new team.

## Worker policy

Each worker wake launches Pi in RPC mode. Permission hooks reload; in-memory grants don't transfer. Use RPC-compatible hooks: startup dialogs and TUI-only prompts aren't supported. Workers get the parent's enabled core tools plus board tools, not built-in MCP. Read-only workers lack shell and write tools.

- At **session start**, pi-swarm captures project trust and launch flags. For trusted projects it fingerprints conventional locations: `.pi/settings.json`, `.pi/mcp.json`, `.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`, the `.pi/{extensions,skills,themes,prompts}` trees and `.agents/skills` in the project and its ancestors (excluding the home directory). Changes to trust or fingerprints, links, special files, or a scan over 4,096 entries or 32 MiB can block launches.
- **The fingerprint doesn't follow references.** If `.pi/settings.json` lists `../gate.ts`, the settings are checked, not that file. Package contents, imports and CLI extensions outside the scanned locations can change between wakes. Review and protect these separately.
- Explicit `-e` extensions and boolean extension flags carry over. Extension flags with values block launch rather than copying potentially sensitive arguments. Wrappers must preserve trust and extension flags.
- **Trusted project installs work in the shared workspace.** Isolation requires matching fingerprints in both copies. Pi-swarm refuses to relocate nonempty `packages`, `extensions`, `skills`, `themes` or `prompts` lists in trusted `.pi/settings.json`, including the package added by `pi install --local`. Adding `-e` doesn't override those lists.

**Not a sandbox.** Workers inherit your environment and Pi agent directory. Pi doesn't ask before every action. Review extensions and limit credentials.

## Files and privacy

Workers share your workspace by default. Request isolation for overlapping edits. Git worktrees include staged and unstaged changes and non-ignored untracked files, not ignored dependencies. Non-Git copies are limited to 100,000 entries / 4 GiB. No automatic merge: land changes before removal. Removing a worker discards only a verifiably clean, landed worktree or unchanged copy. Finishing alone leaves copies for review (`git worktree list`).

Posts are public to the team. Direct messages and replies aren't automatically posted, but reach the worker's provider and recorded history, including later forks or model switches. Keep secrets out. Worker sessions and optional `workspace/` copies live under `~/.pi/agent/swarm/<swarm-id>/<name>/` by default, even with a `--no-session` coordinator.

## Tests

`npm ci && npm run check` type-checks and runs the suite. The headless and live RPC tests drive real Pi processes against loopback providers without credentials or external model calls. Run `node --test test/live.test.ts` for just the POSIX RPC scenario.

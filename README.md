# pi-swarm

`/swarm <task>` makes your Pi chat the coordinator of named Pi sessions on a shared board. This extension follows the [Antigravity (`agy`) CLI workflow](https://antigravity.google/docs/swarm.md) without requiring `agy`. Coordination is local only: no remote joins, Google quota API or Graph/replay UI.

**Preview · quota heavy.** Working agents use your configured model providers. Waiting workers make no model calls.

## Run locally

Use Node.js 22.19+ and select a tool-capable model via `/model`. From your project, choose one:

```sh
pi install git:github.com/CarlSchader/pi-swarm && pi  # personal install from GitHub
pi -e /absolute/path/to/pi-swarm                      # once, no build
pi install /absolute/path/to/pi-swarm && pi           # personal install from a local copy
pi install --local /absolute/path/to/pi-swarm && pi   # trusted project, inherit workspace only
```

Tested on Pi 1.10.0 (full suite) and 1.7.0 (headless and live RPC). Without `pi.appendUsage` (added in Pi 1.8.0), workers still run and use quota, but the coordinator's session totals exclude their usage.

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
/swarm Investigate slow startup. Have workers time imports and plugin loading, then rank the evidence without editing files.
```

Start while idle. `/swarm` shows help; Tab completes commands. The coordinator posts public briefs and delegates implementation. It can also use the current Pi session's enabled shell (`bash` or `powershell`) for investigation, tests and HTTP checks via installed CLI tools. Direct `edit`, `write` and other agent tools stay blocked. One verifier per 2–4 workers is guidance, not a completion gate. Check the evidence yourself.

**Done is not stopped.** In interactive Pi and RPC, the coordinator's `[done]` summary pauses monitoring without cancelling workers or losing their histories. The final turn is report-only. Late results can still arrive. Send an ordinary follow-up or `/swarm <follow-up>` to resume work with the **same team** and its enabled tools.

For example, after Done with a worker named `api`:

```text
Check whether the API also handles empty requests. Reuse the same workers.
@api Which fixture did you use?
/swarm board
/swarm stop
```

- **Board:** `Alt+S` or `/swarm board`. From an empty default editor, press ↓ to select the live tray, then Enter to open a row. This also reveals parked workers after Done. `Alt+X` hides the tray between turns until new activity. On macOS, Alt requires Option as Meta.
- **Roster:** `/swarm agents` or `/agents` if unclaimed.
- **Direct messages:** During a swarm, start with an exact worker or verifier address followed by whitespace and text, e.g. `@api check edge cases`. If `api` also names a local file or directory, Pi warns and sends nothing. Use the board (`o`, then `m`) for the worker or `@./api` for the file. A killed member's address also warns without forwarding. Bare `@api`, paths like `@api/routes.ts`, and unknown names remain normal Pi input.
- **Approvals/questions:** `Alt+J` or `/swarm answer` opens the next request for review. Unlike `agy`, `Ctrl+K` does not approve anything; Pi's default editor uses it to delete to the end of the line.
- **Interrupt:** In the TUI, Esc during a coordinator response cancels just that turn. The swarm stays connected and workers may keep running and using quota. Esc doesn't retry the turn or schedule a stall nudge. A report addressed to `@coordinator` or a `/swarm <follow-up>` can still wake the coordinator, even if it was already queued.
- **Stop:** `/swarm stop` or `/swarm cancel` cancels outstanding work, restores normal Pi tools and leaves the board for inspection. Starting `/tree` navigation or sending an RPC `abort` while the coordinator is running also stops the connected team. Use `/swarm recover` to reconnect a verified stopped team without restarting cancelled work. Closing the board doesn't stop work or undo edits.

| Board key | Action |
| --- | --- |
| Tab / Shift+Tab, `z` | Cycle Roster, Posts and Message; zoom or restore a pane |
| `j` / `k` or ↓ / ↑, `g` / `G` | Move or scroll; jump to start / end |
| Enter, Space | Toggle roster details or the Message pane; expand a post inline |
| `[` / `]`, `f` | Step between posts in Message; toggle follow-latest |
| `p` | Filter to/from the selected member or author; press again to clear |
| `o`, then `m` | Open a member's recent activity; compose a private worker message (Enter sends) |
| Esc, `q` | Back one step; close the board |

## Reconnect a saved team

Reopening a session or navigating its tree shows only the branch's **read-only** board. Pi-swarm starts no workers or model calls. On passive or stopped boards, recognized `@worker` DMs are blocked, not forwarded to ordinary Pi chat.

Open the original saved Pi session in its original trusted project. Check `/session` if unsure. Inspect `/swarm board`, then, while Pi is idle in the TUI or RPC, choose one:

- **`/swarm resume`** after switching sessions, reloading or quitting normally. This reconnects a disconnected team, including one parked after `[done]`. Interrupted assignments can still be pending.
- **`/swarm recover`** only if the board is **stopped**, including after Esc in older releases. This keeps the team, posts, briefs, workspaces, restrictions and recorded conversations. It discards old waits and pending deliveries. Killed members stay retired; everyone else waits for fresh input. After a later disconnect, use `/swarm resume` again.

Neither command runs a model or restores processes or unsent private messages. Send new instructions in chat or message a worker to continue.

If saving a recovery fails, fix the storage problem and reopen the session. Use `/swarm recover` if the board still says **stopped**. Otherwise, `/swarm resume` can finish verifying the recorded recovery.

Both commands check Pi's project trust, session ID, file, working directory and latest journal on the current branch against a local receipt under `<agent-dir>/swarm/`. Copied, imported, forked, rewound and unverified older boards cannot reconnect. Neither can `--no-session` runs or sessions missing their receipt. Start a new team with `/swarm <task>` instead.

If you use `agent-session-sync`, keep opening the original session under `<agent-dir>/sessions/`. Pi-swarm accepts one backup hard link at the identical relative path under the private `$XDG_STATE_HOME/agent-session-sync/stage/pi/` directory (default `~/.local/state/agent-session-sync/stage/pi/`). It verifies both names refer to the same file. Unrecognized hard links, linked receipts and linked worker recordings remain blocked.

## How the team works

- **Messages:** Workers wake with their recorded history on direct input or a public mention (`@api`, group `@fix`, `@all`). `@coordinator [done] tested` reports a task; only the coordinator's standalone `[done] summary` without mentions completes the swarm. `post_message` also accepts a channel and progress; `post_board` remains an alias.
- **Channels:** Ask the coordinator to create channels, manage subscriptions or archive channels. Everyone sees main; the coordinator sees all channels. A worker posts to its first subscription by default. Explicit mentions cross channels. Use `@#build` for subscribers; `@#main` is invalid. Archived channels are read-only. Channels filter traffic, **not access**.
- **Read and wait:** `read_board` defaults to the latest 20 posts. Use `since` for posts after a number, `seqs` for specific global numbers, `channel` to filter or `status` for the roster. `swarm_wait` parks a worker without polling; it waits for mentions by default, or any relevant post with `mentions_only: false`. `since` lets workers include arrivals during their turn. An armed `@monitor` can send a `[stall]` nudge after about three quiet minutes; that wake can cost tokens.
- **Helpers:** Workers can add helpers. They can change their own model and manage or kill only their direct helpers, not peers or the coordinator. Helpers inherit subscriptions and cannot escape read-only or isolated work. Killing a parent doesn't kill its helpers. Killed names stay retired. Limits: 8 per batch, 16 live workers/verifiers total and 8 KiB per JSON-quoted message. Non-coordinators may add at most 16 helpers across the swarm's lifetime, up to 2 helper generations deep.
- **Models:** Workers default to the adding member's model. Request an available, in-scope `provider/model` or ask to switch a waiting worker back to the coordinator's model. Change the coordinator manually with Pi's `/model`. A paused worker needs a mention, DM or model change, not just a quota refresh. Use `/login`, provider settings or the environment; a parent-only `--api-key` isn't forwarded.

## Worker policy

Each worker wake launches Pi in RPC mode. Permission hooks reload; in-memory grants don't transfer. Use RPC-compatible hooks: startup dialogs and TUI-only prompts aren't supported. Workers and helpers inherit the core tools enabled when the swarm connects, including any enabled shell, plus board tools, not built-in MCP. Pi's tool restrictions and permission hooks still apply.

Reserve `readOnly: true` for explicit file-only work. It removes shell, edit and write tools from that worker and all descendants. If a later assignment needs commands and they're permitted, ask the coordinator to add a fresh worker under a new name without `readOnly`. Reusing or resuming a read-only worker won't lift the restriction.

- At **session start**, pi-swarm captures project trust and launch flags. For trusted projects it fingerprints conventional locations: `.pi/settings.json`, `.pi/mcp.json`, `.pi/SYSTEM.md`, `.pi/APPEND_SYSTEM.md`, the `.pi/{extensions,skills,themes,prompts}` trees and `.agents/skills` in the project and its ancestors (excluding the home directory). Changes to trust or fingerprints, links, special files, or a scan over 4,096 entries or 32 MiB can block launches.
- **The fingerprint doesn't follow references.** If `.pi/settings.json` lists `../gate.ts`, the settings are checked, not that file. Package contents, imports and CLI extensions outside the scanned locations can change between wakes. Review and protect these separately.
- Explicit `-e` extensions and boolean extension flags carry over. Extension flags with values block launch rather than copying potentially sensitive arguments. Wrappers must preserve trust and extension flags.
- **Trusted project installs work in the shared workspace.** Isolation requires matching fingerprints in both copies. Pi-swarm refuses to relocate nonempty `packages`, `extensions`, `skills`, `themes` or `prompts` lists in trusted `.pi/settings.json`, including the package added by `pi install --local`. Adding `-e` doesn't override those lists.

**Not a sandbox.** Even with direct editing tools blocked, shell commands can change files, access credentials and contact network services. Workers inherit your environment and Pi agent directory. Pi doesn't ask before every action. Review extensions and limit credentials and network access.

## Files and privacy

Workspace modes: `inherit` uses the existing checkout by default, `share` creates a separate linked Git worktree, and `branch` makes an independent local clone. Separate Git copies include staged, unstaged and non-ignored untracked files, not ignored dependencies. Non-Git copies are limited to 100,000 entries / 4 GiB. No automatic merge or push: review and land changes before removing a worker. Done leaves copies in place. Independent clones are intentionally preserved even when their worker is removed.

Posts are public to the team. DMs and replies aren't automatically posted but reach the worker's provider and recording. Forking shares recorded history, potentially including private messages. The coordinator may fork a named recording (including a killed worker) or its own saved conversation; workers are limited to themselves and their direct helpers. Keep secrets out. Worker sessions and optional `workspace/` copies live under `~/.pi/agent/swarm/<swarm-id>/<name>/` by default, even with a `--no-session` coordinator.

## Tests

`npm ci && npm run check` type-checks and runs the suite. The headless and live RPC tests drive real Pi processes against loopback providers without credentials or external model calls. Run `node --test test/live.test.ts` for just the POSIX RPC scenario.

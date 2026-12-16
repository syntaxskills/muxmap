# Agent hooks

MuxMap can receive lifecycle events from local coding agents and display their state on the node or orphan session that owns the terminal.

Supported status categories:

- `working`: an agent received input or started work;
- `needs_input`: the agent is asking for user action;
- `completed`: the agent finished and has not been read yet;
- `read`: the completed state was opened in MuxMap;
- `unavailable`: MuxMap can see an agent process but has not received hook status.

## Install and update

```bash
npm run hooks:install
npm run hooks:status
npm run hooks:update
```

`hooks:update` is idempotent. It refreshes stale MuxMap hook paths without replacing unrelated user hooks.

## How routing works

The hook sends the current terminal locator to MuxMap:

- tmux: `TMUX_PANE`;
- Zellij: `ZELLIJ_SESSION_NAME` and optional `ZELLIJ_PANE_ID`;
- Codex: direct `session_id` when supplied by the event;
- Claude Code: lifecycle, permission, tool-start/result, elicitation-result, notification, task-created/completed, and subagent-start/stop fields when supplied.
- Kimi Code: session ID, working directory, tool and approval events, turn completion, and transcript path when available.
- Pi: lifecycle events plus optional session id/path fields when the extension API supplies them.

MuxMap resolves the locator to a live runtime name. Only runtime names starting with `muxmap` are accepted for management.

If a tracked tmux runtime disappears, MuxMap can recreate it from saved agent metadata:

- Codex: `codex resume <session-id>`;
- Claude Code: `claude --resume <session-id>`;
- Kimi Code: `kimi --session <session-id>`;
- Pi: `pi --session <session-path-or-id>`.

When a user submits Enter through a MuxMap terminal while its agent is `needs_input`, MuxMap marks it `working` immediately and sends the update back over the terminal connection. Opening the terminal, typing a draft, navigating choices, or pasting text does not clear the question. This fallback covers missing resume hooks; later agent events still control the status. The status event records no answer text and survives a server restart.

## Kimi Code

After installing and signing in to `kimi`, run `npm run hooks:install` and check `npm run hooks:status`. Start `kimi` in a MuxMap terminal. The installer manages a marked section of `~/.kimi-code/config.toml` and respects `KIMI_CODE_HOME`. The legacy Python CLI uses `~/.kimi/config.toml` or `KIMI_SHARE_DIR` and its smaller set of supported events.

Approval requests and the AskUserQuestion tool mark the session as needing input. A permission result or tool result clears the wait. A final answer ending in a question also requests input. Without hooks, process detection shows the agent name but cannot recover its conversation.

## Claude Code

- `PermissionRequest` marks a node as `needs_input`.
- `PreToolUse` runs before permission checks, so approving a tool does not necessarily emit another one. `PostToolUse`, `PostToolUseFailure`, and `ElicitationResult` clear a pending `needs_input` state when the tool or question returns, including answers submitted outside the browser.
- `Stop` fires whenever Claude finishes a response, not only when the whole task is done. `Stop.background_tasks` is the authoritative signal that the main session is paused while background work continues.
- MuxMap treats non-empty `background_tasks` / `session_crons`, `TaskCreated`, `TaskCompleted`, `SubagentStart`, and `SubagentStop` as still `working` so a parent node does not flash as completed while a subagent or teammate is running or being integrated.
- Tool-result hooks only clear `needs_input`; they do not revive completed work or reset the timer of an already working agent.

## Outside MuxMap

The hook is intentionally harmless outside MuxMap:

- plain terminal: no locator, no request;
- ordinary tmux/Zellij session: request is ignored by the server;
- live `muxmap*` orphan: activity is tracked and can be adopted later;
- linked `muxmap*` session: activity appears on its node.

This avoids importing or stopping unrelated terminals by accident.

## Reliability rules

Hooks must not slow down the agent process.

- High-frequency events do not scan session files.
- If an event already includes a session id, that id is used directly.
- Codex session-file fallback is only allowed on `SessionStart` when the event lacks a direct id.
- Filesystem, JSON, network, timeout, and server errors are caught.
- The observer hook exits `0` even when MuxMap is not running.

Do not increase the hook timeout to hide slow behavior. Fix the hook path instead.

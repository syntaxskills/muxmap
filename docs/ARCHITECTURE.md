# Architecture

MuxMap is a local-first web app with a privileged backend. The browser is a client; the backend owns workspace data and terminal lifecycle.

```text
Browser
├── React mindmap
├── right-side workbench panels
├── docked/floating/full-screen xterm.js terminal
└── optional browser notifications

Node server
├── workspace and node API
├── SQLite persistence
├── session registry
├── orphan session inventory
├── Agent hook endpoint
└── WebSocket terminal gateway

Execution layer
├── tmux on macOS/Linux
├── Zellij 0.44.3+ on Windows
└── node-pty bridge
```

## Storage

Workspace state is persisted in SQLite under the configured data directory. The database stores workspaces, nodes, node notes and artifacts, sessions, archive state, last activity timestamps, Agent activity, human-created agent channels, channel messages, and terminal command-box history.

The terminal process itself is not stored in SQLite. tmux or Zellij owns the live shell. On startup MuxMap reconciles the database with live sessions and marks missing sessions stopped. A suspended session is different from stopped: MuxMap intentionally releases the runtime to save memory while keeping the node/session metadata so the same runtime name, or saved Agent resume metadata when available, can be used later.

The Sessions panel can restart one active linked session or all active linked sessions sequentially. Restart stops the runtime and resumes the saved agent conversation (or starts a new shell), retaining the session identity and idle timestamp. Missing agent resume metadata is rejected before stopping. Bulk restart skips stopped, suspended, archived, missing, unlinked, and self-hosting sessions and reports individual failures. Open browser terminals reconnect with a fresh renderer so stale terminal mouse modes cannot survive the restart. Restart and agent recovery preserve idle activity across startup output, terminal replies, hooks, and server restarts until an Enter submission, command submission, or agent prompt-start hook resumes activity tracking.

## Session naming

MuxMap-managed runtime names start with `muxmap`.

- macOS/Linux tmux: `muxmap-default-run-tests`
- Windows Zellij: `muxmap-zellij-default-run-tests`

Names are deterministic where possible. If two nodes would produce the same runtime name, MuxMap keeps the first name and adds a stable suffix for the later node instead of accidentally sharing one terminal.

## Orphans

Live `muxmap*` sessions that are not linked to a node are shown as orphans. They can be:

- attached to the selected node;
- converted into a root terminal node;
- stopped explicitly.

Deleting or archiving nodes does not silently kill terminal sessions. Stop choices are explicit.

## Agent channels

Agent channels are manual relationships between two terminal-backed nodes. They are intentionally inactive until a human connects two nodes from the map context menu. A channel stores a stable `muxmap://agent-channels/<id>` URI, per-node route metadata, and optional message history so the bundled MCP adapter or another local tool can route collaboration through that specific relationship.

MuxMap's default transport remains `muxmap-local`, so channels work even when vendor-specific messaging is unavailable. Claude Code cross-session sockets are treated as readiness metadata when hooks expose `CLAUDE_CODE_MESSAGING_SOCKET`; MuxMap does not persist `CLAUDE_CODE_MESSAGING_TOKEN`. A2A is treated as an interoperable design reference for future peer endpoints, not a hard dependency.

Channel messaging is intentionally bounded. The MCP adapter sends concise text, expects long artifacts to be written to files, and passes file paths or summaries through the channel. The default sliding-window quota is 50 messages per hour, warning at 250k estimated tokens per hour, and hard-closing the channel before it exceeds 500k estimated tokens per hour. The quota is per hour, not lifetime, so multi-day collaboration can continue after the window rolls over.

The stdio MCP server is started by MCP clients with `node --experimental-strip-types server/mcp-adapter.ts`. Use `npm run --silent mcp` only for manual smoke tests; bare `npm run mcp` writes an npm banner to stdout and is not valid MCP transport output. The server uses newline-delimited JSON-RPC over stdin/stdout, calls the same authenticated HTTP APIs as the browser, and exposes channel and node-context tools:

- `muxmap_list_channels`
- `muxmap_read_channel`
- `muxmap_send_channel_message`
- `muxmap_channel_usage`
- `muxmap_add_node_note`
- `muxmap_get_node_notes`
- `muxmap_update_node_step`
- `muxmap_get_node_steps`
- `muxmap_get_node_step_definitions`

### Node context tools

| Tool | Example arguments | Behavior |
| --- | --- | --- |
| `muxmap_get_context` | `{}` | Reads the current node, parent, ancestor path, effective shared values and source IDs. |
| `muxmap_set_cwd` | `{"cwd":"/work/app"}` | Saves a directory on the current node. Use `{"fromCurrent":true}` to capture a live tmux directory or `{"cwd":null}` to inherit. |
| `muxmap_set_context` | `{"status":"in_progress","goal":"Add tests","context":{"api":"/login","tags":["auth"]}}` | Patches local fields. Set a shared key to `null` to remove its override. |
| `muxmap_get_tree` | `{"scope":"parent","depth":1,"limit":50,"offset":0}` | Reads a page of compact nodes with IDs, parent IDs, titles, types and separate task, terminal and agent states. |
| `muxmap_get_node` | `{"nodeId":"…"}` | Reads one active node's context, result, lifecycle steps and latest 20 notes. |

Use `muxmap_set_context({"status":"done","result":{"summary":"Login works","testsPassed":24}})` to publish a result. Valid task states are `pending`, `in_progress`, `blocked`, `done` and `cancelled`. The todo checkbox and task completion stay in sync. Agent hooks only update runtime activity. Goals and results stay local. Clear either with `null`. The combined goal, local context and result are limited to 16 KiB per node. Keep large artifacts in files and share links through notes.

Project and working directory overrides use the existing node columns. A missing override follows the nearest ancestor, including after a move. Shared JSON values merge by top-level key from root to leaf. A nearer object or array replaces the entire inherited value for that key. To change the project, pass `project` to `muxmap_set_context`. Set it to `null` to inherit. Directory writes resolve symlinks, require an existing directory and respect `MUXMAP_ALLOWED_ROOTS`. Restart and conversation recovery keep their existing directory logic.

Tree scopes include `self`, `parent` (parent and direct children by default), `ancestors`, `siblings` (excluding self), `subtree` (default) and `workspace`. Tree depth counts edges from the requested root. For ancestors it limits the number of nearest parents. Pages default to 50 nodes with a maximum of 100. Pass `nextOffset` as `offset` until it is null. Archived branches are excluded. Use `muxmap_get_node` for details on demand. Context responses omit terminal output, transcripts and private session metadata. Treat published values and notes as shared data and keep secrets out of them.

The adapter uses `MUXMAP_NODE_ID` for the current node. The two new write tools also require `MUXMAP_SESSION_ID`. MuxMap validates the active binding on the server and checks that its runtime exists. The adapter rejects other targets for bound note and lifecycle writes. This is a guard against accidental cross-node edits. The existing authenticated browser API still has workspace-wide access. Agents with shell access or shared credentials are trusted.

- `GET /api/nodes/:nodeId/context` accepts `?details=1` for steps and notes.
- `GET /api/nodes/:nodeId/tree` accepts `scope`, `depth`, `limit` and `offset`.
- `PATCH /api/nodes/:nodeId/agent-context` requires the session ID in `X-MuxMap-Session-Id`.
- `PATCH /api/nodes/:nodeId/context` saves human edits in Details.

### Node notes

Node notes are the primary durable context stream. Humans can add, edit, and delete entries in Details; agents can append concise messages or artifact links through MCP; terminal link activation records files and web artifacts without delaying navigation. Jira, GitHub, GitLab, Lark, file, web, and AI entries receive distinct provider metadata. The older configurable lifecycle steps remain available for compatibility and are hidden by default.

Node note API:

- `GET /api/nodes/:nodeId/notes`
- `POST /api/nodes/:nodeId/notes`
- `PATCH /api/nodes/:nodeId/notes/:noteId`
- `DELETE /api/nodes/:nodeId/notes/:noteId`

Runtime configuration:

- `MUXMAP_URL`, default `http://127.0.0.1:4782`
- `MUXMAP_TOKEN` for Basic Auth modes
- `MUXMAP_NODE_ID` to default message authorship to the current node
- `MUXMAP_WORKSPACE_ID`, default `default`

The map renders channels as lightweight dashed edges. Channels are separate from the tree hierarchy; deleting a node deletes its channels through SQLite foreign keys.

Channel API:

- `POST /api/workspaces/:workspaceId/agent-channels`
- `GET /api/agent-channels/:channelId/messages`
- `POST /api/agent-channels/:channelId/messages`
- `GET /api/agent-channels/:channelId/usage`
- `DELETE /api/agent-channels/:channelId` closes the channel and removes it from the visible map without deleting its message history

## Terminal command box

The browser terminal still owns normal keyboard input. The command box below it is a separate input path optimized for edited or pasted text. Submissions are sent to the active WebSocket as terminal input and also stored in MuxMap's `terminal_input_history` table per session.

MuxMap does not write these entries into zsh or shell history. That avoids polluting shell state with prose or multi-line edited text while keeping the history available across refreshes.

History API:

- `GET /api/sessions/:sessionId/input-history`
- `POST /api/sessions/:sessionId/input-history`

## Network model

Default mode is local-only. Non-local access requires an explicit mode and either Basic Auth with `MUXMAP_TOKEN` or the deliberate `MUXMAP_AUTH=none` override.

Use `npm run doctor` to check the selected mode, bind address, usable URLs, authentication, Zellij, Tailscale, and Windows Firewall rules.

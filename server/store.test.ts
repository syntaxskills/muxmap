import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createStore } from './store.ts'

test('workspace graph persists in SQLite across process restarts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-store-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    const initial = first.getWorkspace('default')
    assert.equal(initial.workspace.rootNodeId, 'workspace')
    assert.ok(initial.nodes.length >= 1)

    const created = first.createNode('default', {
      parentId: 'workspace',
      title: 'Persistent child',
      type: 'note',
      note: 'Saved in SQLite',
    })
    first.close()

    const second = createStore(database)
    assert.equal(second.getNode(created.id)?.title, 'Persistent child')
    assert.equal(second.getWorkspace('default').nodes.some((node) => node.id === created.id), true)
    second.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('legacy idle agent records migrate to read instead of alerting again', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-agent-migration-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    first.upsertAgentActivity('muxmap-old', { kind: 'codex', state: 'completed', since: '2026-08-07T10:00:00.000Z' })
    first.close()
    const legacy = new DatabaseSync(database)
    legacy.exec("UPDATE agent_activity SET state = 'idle'")
    legacy.close()

    const migrated = createStore(database)
    assert.equal(migrated.getAgentActivity('muxmap-old')?.state, 'read')
    migrated.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('agent activity stores external Codex resume metadata', () => {
  const store = createStore(':memory:')
  const activity = store.upsertAgentActivity('muxmap-codex', {
    kind: 'codex',
    state: 'completed',
    since: '2026-08-07T10:00:00.000Z',
    externalSessionId: '019fd54a-12a9-72c2-8a66-ee62fc1c546e',
    externalSessionPath: '/home/user/.codex/sessions/session.jsonl',
    externalCwd: '/home/user/project',
  })

  assert.equal(activity.externalSessionId, '019fd54a-12a9-72c2-8a66-ee62fc1c546e')
  assert.equal(store.getAgentActivity('muxmap-codex')?.externalSessionPath, '/home/user/.codex/sessions/session.jsonl')
  store.close()
})

test('agent event log stores recent hook payloads for debugging', () => {
  const store = createStore(':memory:')
  store.recordAgentEvent('muxmap-claude', 'claude', {
    hook_event_name: 'Notification',
    notification_type: 'idle_prompt',
    message: 'Claude finished responding.',
  }, 'read', '2026-08-07T10:00:00.000Z')
  store.recordAgentEvent('muxmap-claude', 'claude', {
    hook_event_name: 'Stop',
    background_tasks: [{ id: 'task-1', description: 'Run mvn test in the background' }],
  }, 'delegated', '2026-08-07T10:02:00.000Z')
  store.recordAgentEvent('muxmap-claude', 'claude', {
    payload: {
      hookEventName: 'SubagentStart',
      agentId: 'agent-1',
      agent_type: 'Explore',
    },
  }, 'working', '2026-08-07T10:01:00.000Z')

  const events = store.listAgentEvents('muxmap-claude')
  assert.equal(events.length, 3)
  assert.equal(events[0].eventName, 'Stop')
  assert.equal(events[0].state, 'delegated')
  assert.equal(events[0].summary, 'Run mvn test in the background')
  assert.equal(events[1].eventName, 'SubagentStart')
  assert.equal(events[1].agentId, 'agent-1')
  assert.equal(events[1].agentType, 'Explore')
  assert.equal(events[2].notificationType, 'idle_prompt')
  assert.equal(events[2].summary, 'Claude finished responding.')
  assert.equal(events[2].payload.notification_type, 'idle_prompt')
  store.close()
})

test('agent events with equal timestamps list the last received event first', () => {
  const store = createStore(':memory:')
  try {
    const names = ['UserPromptSubmit', 'Stop', 'Notification', 'SubagentStop']
    for (const hook_event_name of names) {
      store.recordAgentEvent('muxmap-claude', 'claude', { hook_event_name }, 'completed', '2026-10-12T10:00:00.000Z')
    }
    assert.deepEqual(store.listAgentEvents('muxmap-claude').map((event) => event.eventName), names.toReversed())
    assert.deepEqual(store.listAgentEvents('muxmap-claude', 2).map((event) => event.eventName), ['SubagentStop', 'Notification'])
  } finally {
    store.close()
  }
})

test('agent events with equal timestamps retain the newest 80 and replay the latest state on restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-event-order-'))
  const database = join(directory, 'muxmap.db')
  let store = createStore(database)
  try {
    const timestamp = '2026-10-12T10:00:00.000Z'
    store.recordAgentEvent('muxmap-other', 'claude', { type: 'manual_status', state: 'read' }, 'read', timestamp)
    for (let sequence = 0; sequence < 85; sequence += 1) {
      const state = sequence === 84 ? 'completed' : 'working'
      store.recordAgentEvent('muxmap-burst', 'claude', { type: 'manual_status', state, sequence }, state, timestamp)
    }
    const expected = Array.from({ length: 80 }, (_, index) => 84 - index)
    assert.deepEqual(store.listAgentEvents('muxmap-burst', 100).map((event) => event.payload.sequence), expected)
    assert.equal(store.listAgentEvents('muxmap-other').length, 1)
    store.close()
    store = createStore(database)
    assert.deepEqual(store.listAgentEvents('muxmap-burst', 100).map((event) => event.payload.sequence), expected)
    assert.equal(store.getAgentActivity('muxmap-burst')?.state, 'completed')
    assert.equal(store.getAgentActivity('muxmap-other')?.state, 'read')
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('agent activity rebuilds from event log on startup instead of trusting stale snapshots', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-agent-replay-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    first.recordAgentEvent('muxmap-claude-completed', 'claude', { hook_event_name: 'Stop' }, 'completed', '2026-08-07T10:00:00.000Z')
    first.recordAgentEvent('muxmap-claude-completed', 'claude', { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, 'read', '2026-08-07T10:01:00.000Z')
    first.upsertAgentActivity('muxmap-claude-completed', { kind: 'claude', state: 'read', since: '2026-08-07T10:01:00.000Z' })

    first.recordAgentEvent('muxmap-claude-permission', 'claude', { hook_event_name: 'PermissionRequest' }, 'needs_input', '2026-08-07T10:02:00.000Z')
    first.recordAgentEvent('muxmap-claude-permission', 'claude', { payload: { hookEventName: 'PreToolUse' } }, 'working', '2026-08-07T10:03:00.000Z')
    first.upsertAgentActivity('muxmap-claude-permission', { kind: 'claude', state: 'needs_input', since: '2026-08-07T10:02:00.000Z' })

    first.recordAgentEvent('muxmap-input-answered', 'codex', { hook_event_name: 'PermissionRequest' }, 'needs_input', '2026-08-07T10:02:00.000Z')
    first.recordAgentEvent('muxmap-input-answered', 'codex', { type: 'terminal_input_submitted' }, 'working', '2026-08-07T10:03:00.000Z')

    first.recordAgentEvent('muxmap-codex-repeated-permission', 'codex', { hook_event_name: 'PermissionRequest' }, 'needs_input', '2026-08-07T10:02:00.000Z')
    first.recordAgentEvent('muxmap-codex-repeated-permission', 'codex', { hook_event_name: 'PermissionRequest' }, 'needs_input', '2026-08-07T10:03:00.000Z')
    first.recordAgentEvent('muxmap-codex-auto-approved', 'codex', { hook_event_name: 'PermissionRequest' }, 'needs_input', '2026-08-07T10:02:00.000Z')
    first.recordAgentEvent('muxmap-codex-auto-approved', 'codex', { hook_event_name: 'PostToolUse' }, 'working', '2026-08-07T10:03:00.000Z')

    first.recordAgentEvent('muxmap-manual-working', 'codex', { type: 'manual_status', state: 'working' }, 'working', '2026-08-07T10:04:00.000Z')
    first.recordAgentEvent('muxmap-manual-working', 'codex', { hook_event_name: 'Stop' }, 'completed', '2026-08-07T10:05:00.000Z')
    first.upsertAgentActivity('muxmap-manual-working', { kind: 'codex', state: 'working', since: '2026-08-07T10:04:00.000Z' })

    first.recordAgentEvent('muxmap-claude-delegated', 'claude', { hook_event_name: 'Stop', background_tasks: [{ id: 'task-1', description: 'Run mvn test' }] }, 'delegated', '2026-08-07T10:06:00.000Z')
    first.upsertAgentActivity('muxmap-claude-delegated', { kind: 'claude', state: 'working', since: '2026-08-07T10:06:00.000Z' })

    first.recordAgentEvent('muxmap-claude-delegated-cleared', 'claude', { hook_event_name: 'Stop', background_tasks: [{ id: 'task-1' }] }, 'delegated', '2026-08-07T10:07:00.000Z')
    first.recordAgentEvent('muxmap-claude-delegated-cleared', 'claude', { hook_event_name: 'Stop', background_tasks: [], session_crons: [] }, 'completed', '2026-08-07T10:08:00.000Z')
    first.upsertAgentActivity('muxmap-claude-delegated-cleared', { kind: 'claude', state: 'delegated', since: '2026-08-07T10:07:00.000Z' })
    first.close()

    const rebuilt = createStore(database)
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-completed')?.state, 'completed')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-completed')?.since, '2026-08-07T10:00:00.000Z')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-permission')?.state, 'working')
    assert.equal(rebuilt.getAgentActivity('muxmap-input-answered')?.state, 'working')
    assert.equal(rebuilt.getAgentActivity('muxmap-codex-repeated-permission')?.since, '2026-08-07T10:02:00.000Z')
    assert.equal(rebuilt.getAgentActivity('muxmap-codex-auto-approved')?.state, 'working')
    assert.equal(rebuilt.getAgentActivity('muxmap-manual-working')?.state, 'completed')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-delegated')?.state, 'delegated')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-delegated')?.since, '2026-08-07T10:06:00.000Z')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-delegated-cleared')?.state, 'completed')
    assert.equal(rebuilt.getAgentActivity('muxmap-claude-delegated-cleared')?.since, '2026-08-07T10:08:00.000Z')
    rebuilt.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('terminal activity persists and legacy sessions fall back to their last attachment', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-activity-migration-'))
  const database = join(directory, 'muxmap.db')
  const attachedAt = '2026-08-07T09:00:00.000Z'

  try {
    const first = createStore(database)
    const node = first.createNode('default', { parentId: 'workspace', title: 'Active shell', type: 'terminal' })
    const session = first.upsertSession({
      id: 'activity-session', workspaceId: 'default', nodeId: node.id, name: 'tmux:activity', runtimeName: 'muxmap-activity',
      backend: 'tmux', cwd: process.cwd(), status: 'running', lastAttachedAt: attachedAt,
    })
    first.close()

    const legacy = new DatabaseSync(database)
    legacy.exec('ALTER TABLE sessions DROP COLUMN last_activity_at')
    legacy.close()

    const migrated = createStore(database)
    assert.equal(migrated.getSession(session.id)?.lastActivityAt, attachedAt)
    migrated.updateSessionActivity(session.id, '2026-08-11T12:00:00.000Z')
    migrated.close()

    const reopened = createStore(database)
    assert.equal(reopened.getSession(session.id)?.lastActivityAt, '2026-08-11T12:00:00.000Z')
    reopened.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('agent channels connect two terminal-backed nodes and persist MCP metadata', () => {
  const store = createStore(':memory:')
  const first = store.createNode('default', { parentId: 'workspace', title: 'Agent A', type: 'terminal' })
  const second = store.createNode('default', { parentId: 'workspace', title: 'Agent B', type: 'terminal' })
  const plain = store.createNode('default', { parentId: 'workspace', title: 'Plain note', type: 'note' })
  store.upsertSession({ id: 'sess-a', workspaceId: 'default', nodeId: first.id, name: 'tmux:a', runtimeName: 'muxmap-a', backend: 'tmux', cwd: process.cwd(), status: 'running' })
  store.upsertSession({ id: 'sess-b', workspaceId: 'default', nodeId: second.id, name: 'tmux:b', runtimeName: 'muxmap-b', backend: 'tmux', cwd: process.cwd(), status: 'running' })

  assert.throws(() => store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: plain.id }), /terminal sessions/)

  const channel = store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: second.id })
  assert.equal(channel.title, `${first.title} ↔ ${second.title}`)
  assert.match(channel.mcpUri, /^muxmap:\/\/agent-channels\//)
  assert.equal(store.createAgentChannel('default', { sourceNodeId: second.id, targetNodeId: first.id }).id, channel.id)
  assert.equal(store.getWorkspace('default').channels?.length, 1)

  const message = store.createAgentChannelMessage(channel.id, { authorNodeId: first.id, body: 'Please inspect the failing test.' })
  assert.equal(message.body, 'Please inspect the failing test.')
  assert.equal(store.listAgentChannelMessages(channel.id)[0]?.authorNodeId, first.id)
  assert.throws(() => store.createAgentChannelMessage(channel.id, { authorNodeId: plain.id, body: 'intrude' }), /author/)

  const closed = store.deleteAgentChannel(channel.id)
  assert.equal(closed.status, 'closed')
  assert.equal(closed.closedReason, 'Closed by user')
  assert.equal(store.getWorkspace('default').channels?.length, 0)
  assert.throws(() => store.createAgentChannelMessage(channel.id, { authorNodeId: first.id, body: 'after close' }), /not found/)
  const replacement = store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: second.id })
  assert.notEqual(replacement.id, channel.id)
  store.close()
})

test('agent channels expose Claude cross-session routing without storing messaging tokens', () => {
  const store = createStore(':memory:')
  const first = store.createNode('default', { parentId: 'workspace', title: 'Claude A', type: 'terminal' })
  const second = store.createNode('default', { parentId: 'workspace', title: 'Claude B', type: 'terminal' })
  store.upsertSession({ id: 'sess-a', workspaceId: 'default', nodeId: first.id, name: 'tmux:a', runtimeName: 'muxmap-a', backend: 'tmux', cwd: '/repo/a', status: 'running' })
  store.upsertSession({ id: 'sess-b', workspaceId: 'default', nodeId: second.id, name: 'tmux:b', runtimeName: 'muxmap-b', backend: 'tmux', cwd: '/repo/b', status: 'running' })
  store.upsertAgentActivity('muxmap-a', { kind: 'claude', state: 'working', since: '2026-08-07T10:00:00.000Z', externalSessionId: 'claude-a', messagingProtocol: 'claude-cross-session', messagingSocket: 'uds:/tmp/claude-a.sock' })
  store.upsertAgentActivity('muxmap-b', { kind: 'claude', state: 'read', since: '2026-08-07T10:00:00.000Z', externalSessionId: 'claude-b', messagingProtocol: 'claude-cross-session', messagingSocket: 'uds:/tmp/claude-b.sock' })

  const channel = store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: second.id })

  assert.equal(channel.transport, 'claude-cross-session-ready')
  assert.equal(channel.deliveryPolicy, 'human-gated')
  assert.equal(channel.messageLimit, 50)
  assert.equal(channel.tokenWarningPerHour, 250000)
  assert.equal(channel.tokenHardStopPerHour, 500000)
  assert.equal(channel.sourceRoute.protocol, 'claude-cross-session')
  assert.equal(channel.sourceRoute.address, 'uds:/tmp/claude-a.sock')
  assert.equal(channel.sourceRoute.externalSessionId, 'claude-a')
  assert.equal(JSON.stringify(channel).includes('token'), true)
  assert.equal(JSON.stringify(channel).includes('secret'), false)
  store.close()
})

test('agent channel messages enforce a one-hour sliding quota before closing noisy channels', () => {
  const store = createStore(':memory:')
  const first = store.createNode('default', { parentId: 'workspace', title: 'Agent A', type: 'terminal' })
  const second = store.createNode('default', { parentId: 'workspace', title: 'Agent B', type: 'terminal' })
  store.upsertSession({ id: 'sess-a', workspaceId: 'default', nodeId: first.id, name: 'tmux:a', runtimeName: 'muxmap-a', backend: 'tmux', cwd: process.cwd(), status: 'running' })
  store.upsertSession({ id: 'sess-b', workspaceId: 'default', nodeId: second.id, name: 'tmux:b', runtimeName: 'muxmap-b', backend: 'tmux', cwd: process.cwd(), status: 'running' })
  const channel = store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: second.id })
  const big = 'x'.repeat(4000)

  for (let index = 0; index < 49; index += 1) {
    store.createAgentChannelMessage(channel.id, { authorNodeId: first.id, body: `message-${index}`, createdAt: '2026-08-07T10:00:00.000Z' })
  }
  assert.equal(store.getAgentChannelUsage(channel.id, '2026-08-07T10:30:00.000Z').messageCount, 49)
  store.createAgentChannelMessage(channel.id, { authorNodeId: second.id, body: 'last allowed', createdAt: '2026-08-07T10:31:00.000Z' })
  assert.throws(() => store.createAgentChannelMessage(channel.id, { authorNodeId: first.id, body: 'one too many', createdAt: '2026-08-07T10:32:00.000Z' }), /hourly message limit/)

  const reopened = store.createAgentChannel('default', { sourceNodeId: first.id, targetNodeId: second.id, title: 'Quota after window' })
  assert.notEqual(reopened.id, channel.id)
  store.createAgentChannelMessage(reopened.id, { authorNodeId: first.id, body: big, tokenCount: 250001, createdAt: '2026-08-07T12:00:00.000Z' })
  assert.equal(store.getAgentChannelUsage(reopened.id, '2026-08-07T12:30:00.000Z').warning, true)
  assert.throws(() => store.createAgentChannelMessage(reopened.id, { authorNodeId: second.id, body: big, tokenCount: 250000, createdAt: '2026-08-07T12:31:00.000Z' }), /hourly token limit/)
  assert.equal(store.getAgentChannel(reopened.id)?.status, 'closed')
  store.close()
})

test('terminal input history is stored per session without duplicate consecutive entries', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', { parentId: 'workspace', title: 'Command terminal', type: 'terminal' })
  store.upsertSession({ id: 'sess-command', workspaceId: 'default', nodeId: node.id, name: 'tmux:command', runtimeName: 'muxmap-command', backend: 'tmux', cwd: process.cwd(), status: 'running' })

  const first = store.recordTerminalInput('sess-command', 'bun run test')
  const duplicate = store.recordTerminalInput('sess-command', 'bun run test')
  const second = store.recordTerminalInput('sess-command', 'git status')

  assert.equal(duplicate.id, first.id)
  assert.deepEqual(store.listTerminalInputHistory('sess-command').map((item) => item.value), ['git status', 'bun run test'])
  assert.equal(store.listTerminalInputHistory('sess-command')[0]?.runtimeName, 'muxmap-command')
  assert.ok(Date.parse(second.createdAt))
  store.close()
})

test('node creation validates hierarchy and input', () => {
  const store = createStore(':memory:')
  assert.throws(() => store.createNode('default', {
    parentId: 'missing',
    title: 'No parent',
    type: 'note',
  }), /parent/i)
  assert.throws(() => store.createNode('default', {
    parentId: 'workspace',
    title: '  ',
    type: 'note',
  }), /title/i)
  store.close()
})

test('node lifecycle steps seed initialized and validate updates atomically', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', { parentId: 'workspace', title: 'Lifecycle work', type: 'ticket' })

  assert.deepEqual(node.steps?.map((step) => [step.key, step.status]), [
    ['initialized', 'done'],
    ['ticket_created', 'pending'],
    ['in_progress', 'pending'],
    ['mr_raised', 'pending'],
    ['finalized', 'pending'],
  ])

  const steps = store.updateNodeStep(node.id, 'ticket_created', {
    status: 'done',
    ref: 'DEV-2830',
    url: 'https://jira.example/browse/DEV-2830',
    note: 'Created by agent',
  }, 'sess-123')
  const ticketStep = steps.find((step) => step.key === 'ticket_created')
  assert.equal(ticketStep?.status, 'done')
  assert.equal(ticketStep?.ref, 'DEV-2830')
  assert.equal(ticketStep?.url, 'https://jira.example/browse/DEV-2830')
  assert.equal(ticketStep?.updatedBy, 'sess-123')

  assert.throws(() => store.updateNodeStep(node.id, 'bad_step', { status: 'done' }), /Invalid node step key/)
  assert.throws(() => store.updateNodeStep(node.id, 'ticket_created', { status: 'done', ref: 'x'.repeat(65) }), /64/)
  assert.throws(() => store.updateNodeStep(node.id, 'ticket_created', { status: 'done', note: 'x'.repeat(201) }), /200/)
  assert.throws(() => store.updateNodeStep(node.id, 'ticket_created', { status: 'done', url: 'file:///tmp/report' }), /http/)
  assert.throws(() => store.updateNodeStep(node.id, 'ticket_created', { status: 'done', extra: true } as Record<string, unknown>), /Unknown/)
  assert.equal(store.getNodeSteps(node.id).find((step) => step.key === 'ticket_created')?.ref, 'DEV-2830')
  store.close()
})

test('node notes store text, AI messages, and classified artifact links', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', { parentId: 'workspace', title: 'Artifact stream', type: 'note' })

  const jira = store.createNodeNote(node.id, {
    kind: 'link',
    label: 'DEV-2830',
    url: 'https://jira.example/browse/DEV-2830',
  }, 'terminal:sess-1')
  const github = store.createNodeNote(node.id, {
    kind: 'link',
    label: 'PR #42',
    url: 'https://github.com/example/muxmap/pull/42',
  }, 'terminal:sess-1')
  const lark = store.createNodeNote(node.id, {
    kind: 'link', label: 'Release checklist', url: 'https://example.larksuite.com/wiki/release-checklist',
  }, 'terminal:sess-1')
  const message = store.createNodeNote(node.id, {
    kind: 'message',
    body: 'Tests are green and the review is ready.',
  }, 'mcp')

  assert.equal(jira.provider, 'jira')
  assert.equal(github.provider, 'github')
  assert.equal(lark.provider, 'lark')
  assert.equal(message.provider, 'agent')
  assert.deepEqual(store.listNodeNotes(node.id).map((note) => note.id), [message.id, lark.id, github.id, jira.id])
  assert.equal(store.getWorkspace('default').nodes.find((item) => item.id === node.id)?.notes?.length, 4)
  store.close()
})

test('terminal node-note links dedupe while human notes remain independently editable', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', { parentId: 'workspace', title: 'Click history', type: 'note' })
  const first = store.createNodeNote(node.id, {
    kind: 'file',
    label: 'src/App.tsx:42',
    url: '/api/files/open?path=src%2FApp.tsx&line=42',
  }, 'terminal:sess-1')
  const duplicate = store.createNodeNote(node.id, {
    kind: 'file',
    label: 'App.tsx',
    url: '/api/files/open?path=src%2FApp.tsx&line=42',
  }, 'terminal:sess-1')
  const human = store.createNodeNote(node.id, { kind: 'text', body: 'Check the rendering path.' }, 'human')
  const updated = store.updateNodeNote(node.id, human.id, { body: 'Check rendering and keyboard focus.' }, 'human')

  assert.equal(duplicate.id, first.id)
  assert.equal(duplicate.label, 'App.tsx')
  assert.equal(updated.body, 'Check rendering and keyboard focus.')
  assert.equal(store.listNodeNotes(node.id).length, 2)
  assert.equal(store.deleteNodeNote(node.id, human.id), true)
  assert.equal(store.listNodeNotes(node.id).length, 1)
  store.close()
})

test('node notes reject unsafe or oversized content without changing stored rows', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', { parentId: 'workspace', title: 'Validated notes', type: 'note' })
  store.createNodeNote(node.id, { kind: 'text', body: 'Keep me' }, 'human')

  assert.throws(() => store.createNodeNote(node.id, { kind: 'link', url: 'javascript:alert(1)' }, 'human'), /http/i)
  assert.throws(() => store.createNodeNote(node.id, { kind: 'text', body: 'x'.repeat(4001) }, 'human'), /4000/)
  assert.throws(() => store.createNodeNote(node.id, { kind: 'unknown' }, 'human'), /kind/i)
  assert.throws(() => store.createNodeNote('missing', { kind: 'text', body: 'No node' }, 'human'), /not found/i)
  assert.equal(store.listNodeNotes(node.id).length, 1)
  store.close()
})

test('existing nodes with no lifecycle rows render lazy initialized fallback', () => {
  const store = createStore(':memory:')
  const rootSteps = store.getNodeSteps('workspace')
  assert.equal(rootSteps[0]?.key, 'initialized')
  assert.equal(rootSteps[0]?.status, 'done')
  assert.equal(rootSteps.slice(1).every((step) => step.status === 'pending'), true)
  const graphNode = store.getWorkspace('default').nodes.find((node) => node.id === 'workspace')
  assert.equal(graphNode?.steps?.[0]?.status, 'done')
  store.close()
})

test('custom node lifecycle steps seed first configured step and validate keys', () => {
  const store = createStore(':memory:', {
    nodeStepDefinitions: [
      { key: 'briefed', label: 'Briefed' },
      { key: 'implemented', label: 'Implemented' },
      { key: 'verified', label: 'Verified' },
    ],
  })
  const node = store.createNode('default', { parentId: 'workspace', title: 'Custom lifecycle', type: 'ticket' })

  assert.deepEqual(node.steps?.map((step) => [step.key, step.label, step.status]), [
    ['briefed', 'Briefed', 'done'],
    ['implemented', 'Implemented', 'pending'],
    ['verified', 'Verified', 'pending'],
  ])
  assert.equal(store.updateNodeStep(node.id, 'implemented', { status: 'done', ref: 'MR-1' }).find((step) => step.key === 'implemented')?.status, 'done')
  assert.throws(() => store.updateNodeStep(node.id, 'ticket_created', { status: 'done' }), /Invalid node step key/)
  assert.deepEqual(store.getWorkspace('default').nodeStepDefinitions?.map((step) => step.key), ['briefed', 'implemented', 'verified'])
  store.close()
})

test('node lifecycle step definitions are editable and persist in SQLite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-lifecycle-settings-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    assert.equal(first.getNodeStepDefinitions()[0]?.key, 'initialized')
    const saved = first.updateNodeStepDefinitions([
      { key: 'planned', label: 'Planned' },
      { key: 'built', label: 'Built', description: 'Implementation finished' },
    ])
    assert.deepEqual(saved.map((step) => step.key), ['planned', 'built'])
    const node = first.createNode('default', { parentId: 'workspace', title: 'Editable lifecycle', type: 'ticket' })
    assert.equal(node.steps?.[0]?.key, 'planned')
    assert.throws(() => first.updateNodeStepDefinitions([{ key: 'bad key', label: 'Bad' }]), /nodeSteps/)
    first.close()

    const second = createStore(database)
    assert.deepEqual(second.getNodeStepDefinitions().map((step) => step.key), ['planned', 'built'])
    assert.deepEqual(second.getWorkspace('default').nodeStepDefinitions?.map((step) => step.key), ['planned', 'built'])
    second.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('node title, type, and metadata can be edited without changing its hierarchy', () => {
  const store = createStore(':memory:')
  const node = store.createNode('default', {
    parentId: 'workspace',
    title: 'New node',
    type: 'note',
  })

  const updated = store.updateNode(node.id, {
    title: 'Release checklist',
    type: 'todo',
    project: 'Platform',
    note: 'Run before deploy',
  })

  assert.equal(updated.title, 'Release checklist')
  assert.equal(updated.type, 'todo')
  assert.equal(updated.project, 'Platform')
  assert.equal(updated.note, 'Run before deploy')
  assert.equal(updated.parentId, 'workspace')
  const done = store.updateNode(node.id, { doneAt: '2026-08-19T12:00:00.000Z' })
  assert.equal(done.doneAt, '2026-08-19T12:00:00.000Z')
  assert.equal(store.updateNode(node.id, { doneAt: '' }).doneAt, undefined)
  assert.throws(() => store.updateNode(node.id, { title: '   ' }), /title/i)
  store.close()
})

test('children inherit node color and can override it independently', () => {
  const store = createStore(':memory:')
  const parent = store.createNode('default', { parentId: 'workspace', title: 'Parent', type: 'note', color: '#123456' })
  const child = store.createNode('default', { parentId: parent.id, title: 'Child', type: 'note' })
  assert.equal(child.color, '#123456')
  assert.equal(store.updateNode(child.id, { color: '#abcdef' }).color, '#abcdef')
  assert.equal(store.getNode(parent.id)?.color, '#123456')
  store.close()
})

test('sibling order can change without changing hierarchy', () => {
  const store = createStore(':memory:')
  const group = store.createNode('default', { parentId: 'workspace', title: 'Group', type: 'note' })
  const first = store.createNode('default', { parentId: group.id, title: 'First', type: 'note' })
  const second = store.createNode('default', { parentId: group.id, title: 'Second', type: 'note' })
  const third = store.createNode('default', { parentId: group.id, title: 'Third', type: 'note' })
  const nested = store.createNode('default', { parentId: first.id, title: 'Nested', type: 'note' })

  assert.deepEqual(store.reorderNode(third.id, second.id, 'before').map((node) => node.id), [first.id, third.id, second.id])
  assert.equal(store.getNode(third.id)?.parentId, group.id)
  assert.throws(() => store.reorderNode(nested.id, second.id, 'before'), /siblings/i)
  store.close()
})

test('reparenting persists the whole branch and rejects cycles, roots, and archived destinations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-reparent-'))
  const path = join(directory, 'muxmap.db')
  const store = createStore(path)
  try {
    const branch = store.createNode('default', { parentId: 'workspace', title: 'Branch', type: 'note', repoPath: '/original' })
    const child = store.createNode('default', { parentId: branch.id, title: 'Child', type: 'note' })
    const target = store.createNode('default', { parentId: 'workspace', title: 'Target', type: 'note' })
    const sibling = store.createNode('default', { parentId: target.id, title: 'Existing child', type: 'note' })
    store.createNodeNote(branch.id, { kind: 'text', body: 'Keep this note' })
    for (const [id, parentId] of [[branch.id, branch.id], [branch.id, child.id], ['workspace', target.id], [branch.id, 'missing']]) {
      assert.throws(() => store.reparentNode(id, parentId), /Invalid parent/)
    }
    const moved = store.reparentNode(branch.id, target.id)
    assert.equal(moved.parentId, target.id)
    assert.ok(moved.sortOrder > sibling.sortOrder)
    assert.equal(moved.repoPath, '/original')
    assert.equal(store.getNode(child.id)?.parentId, branch.id)
    assert.equal(store.listNodeNotes(branch.id)[0].body, 'Keep this note')
    store.archiveNode(target.id)
    assert.throws(() => store.reparentNode(sibling.id, 'workspace'), /Invalid parent/)
    const other = store.createNode('default', { parentId: 'workspace', title: 'Other', type: 'note' })
    assert.throws(() => store.reparentNode(other.id, branch.id), /Invalid parent/)
    const reopened = createStore(path)
    try { assert.equal(reopened.getNode(branch.id)?.parentId, target.id) } finally { reopened.close() }
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('deleting a node removes its branch records but never the workspace root', () => {
  const store = createStore(':memory:')
  const parent = store.createNode('default', { parentId: 'workspace', title: 'Branch', type: 'note' })
  const child = store.createNode('default', { parentId: parent.id, title: 'Leaf', type: 'note' })
  assert.deepEqual(store.deleteNode(parent.id).sort(), [child.id, parent.id].sort())
  assert.equal(store.getNode(parent.id), undefined)
  assert.equal(store.getNode(child.id), undefined)
  assert.throws(() => store.deleteNode('workspace'), /root/i)
  store.close()
})

test('archive state persists without changing parent relationships', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-archive-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    const parent = first.createNode('default', { parentId: 'workspace', title: 'Finished project', type: 'feature' })
    const child = first.createNode('default', { parentId: parent.id, title: 'Still nested', type: 'note' })
    const archivedParent = first.archiveNode(parent.id)
    assert.ok(archivedParent.archivedAt)
    assert.equal(first.getNode(child.id)?.archivedAt, undefined)
    assert.equal(first.getNode(child.id)?.parentId, parent.id)

    first.archiveNode(child.id)
    first.restoreNode(parent.id)
    assert.equal(first.getNode(parent.id)?.archivedAt, undefined)
    assert.ok(first.getNode(child.id)?.archivedAt, 'an independently archived child stays archived')
    assert.throws(() => first.archiveNode('workspace'), /root/i)
    first.close()

    const second = createStore(database)
    assert.equal(second.getNode(child.id)?.parentId, parent.id)
    assert.ok(second.getNode(child.id)?.archivedAt)
    second.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('existing databases gain archive support without losing nodes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-archive-migration-'))
  const database = join(directory, 'muxmap.db')

  try {
    const first = createStore(database)
    const existing = first.createNode('default', { parentId: 'workspace', title: 'Existing work', type: 'note' })
    first.close()
    const legacy = new DatabaseSync(database)
    legacy.exec('ALTER TABLE nodes DROP COLUMN archived_at')
    legacy.close()

    const migrated = createStore(database)
    assert.equal(migrated.getNode(existing.id)?.title, 'Existing work')
    assert.ok(migrated.archiveNode(existing.id).archivedAt)
    migrated.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('restart activity preservation survives reopening and ends on submitted input', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-preserve-activity-'))
  const path = join(directory, 'muxmap.db')
  const old = '2026-08-01T00:00:00.000Z'
  let store = createStore(path)
  try {
    const node = store.createNode('default', { parentId: 'workspace', title: 'Idle shell', type: 'terminal' })
    const session = store.upsertSession({ id: 'idle-shell', workspaceId: 'default', nodeId: node.id, name: 'idle', runtimeName: 'muxmap-idle', backend: 'tmux', cwd: directory, status: 'running', lastAttachedAt: old })
    store.preserveSessionActivity(session.id)
    store.close()
    store = createStore(path)
    store.updateSessionActivity(session.id)
    store.updateSessionActivityByRuntimeName(session.runtimeName)
    assert.equal(store.getSession(session.id)?.lastActivityAt, old)
    store.recordTerminalInput(session.id, 'echo user input')
    assert.notEqual(store.getSession(session.id)?.lastActivityAt, old)
    const future = '2099-01-01T00:00:00.000Z'
    store.updateSessionActivity(session.id, future)
    assert.equal(store.getSession(session.id)?.lastActivityAt, future)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

test('node defaults follow the nearest ancestor through edits, resets and moves while legacy paths stay pinned', () => {
  const directory = mkdtempSync(join(tmpdir(), 'muxmap-inherit-'))
  const path = join(directory, 'workspace.db')
  try {
    const old = createStore(path)
    const parent = old.createNode('default', { parentId: 'workspace', title: 'App', type: 'repo', repoPath: '/app' })
    const legacy = old.createNode('default', { parentId: parent.id, title: 'Pinned', type: 'feature', repoPath: '/app' })
    old.close()
    const legacyDb = new DatabaseSync(path)
    legacyDb.exec('ALTER TABLE nodes DROP COLUMN task_status; ALTER TABLE nodes DROP COLUMN task_json')
    legacyDb.close()

    const store = createStore(path)
    const child = store.createNode('default', { parentId: parent.id, title: 'Child', type: 'feature' })
    const leaf = store.createNode('default', { parentId: child.id, title: 'Leaf', type: 'todo' })
    assert.equal(leaf.repoPath, '/app')
    store.updateNode(leaf.id, { title: 'Renamed' })
    store.updateNodeContext(parent.id, { cwd: '/new', project: 'App', context: { framework: 'React', tags: [1, 2] }, status: 'done' })
    assert.equal(store.getNode(legacy.id)?.repoPath, '/app')
    assert.equal(store.getNode(leaf.id)?.repoPathSourceId, parent.id)
    assert.equal(store.getWorkspace('default').nodes.find((item) => item.id === leaf.id)?.repoPath, '/new')
    store.updateNodeContext(child.id, { cwd: '/override', context: { tags: ['child'] }, goal: 'Build login' })
    const view = store.getNodeContext(leaf.id)
    assert.equal(view.node.cwd, '/override')
    assert.equal(view.node.project, 'App')
    assert.equal(view.node.status, 'pending')
    assert.equal(view.node.goal, undefined)
    assert.equal(view.parent?.goal, 'Build login')
    assert.deepEqual(view.effectiveContext, { framework: 'React', tags: ['child'] })
    assert.deepEqual(view.contextSources, { framework: parent.id, tags: child.id })
    store.updateNodeContext(child.id, { cwd: null, context: { tags: null } })
    assert.deepEqual(store.getNodeContext(leaf.id).effectiveContext.tags, [1, 2])
    assert.equal(store.getNode(leaf.id)?.repoPath, '/new')
    store.reparentNode(child.id, 'workspace')
    assert.equal(store.getNode(leaf.id)?.repoPath, undefined)
    assert.deepEqual(store.getNodeContext(leaf.id).effectiveContext, {})
    store.updateNodeContext(leaf.id, { status: 'done', result: { tests: 6 } })
    assert.ok(store.getNode(leaf.id)?.doneAt)
    assert.equal(store.updateNode(leaf.id, { doneAt: null }).taskStatus, 'pending')
    store.close()
    const reopened = createStore(path)
    assert.deepEqual(reopened.getNodeContext(leaf.id).node.result, { tests: 6 })
    reopened.close()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

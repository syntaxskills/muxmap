import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import test from 'node:test'
import xterm from '@xterm/xterm'
import WebSocket from 'ws'
import { createMuxMapServer, defaultPtyFactory, tmuxPtyFallbackCommand, zedCopyCommand, zedFileUrl, type PtyFactory, type PtyHandle } from './app.ts'
import { realTmux, realZellij, zellijConfigPath, zellijExecutable, type TmuxAdapter } from './sessions.ts'
import type { TerminalSession } from '../src/model.ts'

const { Terminal } = xterm

function fakeTmux(options: { currentWorkingDirectories?: Record<string, string> } = {}): TmuxAdapter & { stopped: string[]; live: Set<string>; createCommands: Array<string[] | undefined> } {
  const live = new Set<string>()
  return {
    live,
    stopped: [],
    createCommands: [],
    exists: (name) => live.has(name),
    list: () => [...live],
    create(name, _cwd, command) {
      this.createCommands.push(command)
      live.add(name)
    },
    stop(name) {
      this.stopped.push(name)
      live.delete(name)
    },
    currentWorkingDirectory(name) {
      return options.currentWorkingDirectories?.[name]
    },
  }
}

function fakePtyFactory(record: { writes: string[]; resizes: number[][]; kills: number[]; starts?: number[][]; scrolls?: number[]; scrollPositions?: unknown[]; emitData?: (data: string) => void; autoReady?: boolean }): PtyFactory {
  return (_session, size) => {
    if (size) record.starts?.push([size.cols, size.rows])
    const dataListeners: Array<(data: string) => void> = []
    const handle: PtyHandle = {
      onData(listener) {
        dataListeners.push(listener)
        record.emitData = listener
        if (record.autoReady !== false) listener('ready')
      },
      onExit() {},
      write: (data) => { record.writes.push(data) },
      scroll: (lines, position) => { record.scrolls?.push(lines); record.scrollPositions?.push(position) },
      resize: (cols, rows) => { record.resizes.push([cols, rows]) },
      kill: () => { record.kills.push(1) },
    }
    return handle
  }
}

async function eventually(predicate: () => boolean, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(predicate(), true)
}

test('secured workspace and node APIs return persisted graph data', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-api-')))
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const unauthenticated = await fetch(`${base}/api/workspaces/default`)
    assert.equal(unauthenticated.status, 401)

    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)

    const forbidden = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Blocked', type: 'note' }),
    })
    assert.equal(forbidden.status, 403)

    const created = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'API child', type: 'note' }),
    })
    assert.equal(created.status, 201)
    const createdNode = await created.json() as { id: string; steps?: Array<{ key: string; status: string }> }
    assert.equal(createdNode.steps?.find((step) => step.key === 'initialized')?.status, 'done')

    const initialSteps = await fetch(`${base}/api/nodes/${createdNode.id}/steps`, { headers: { cookie } })
    assert.equal(initialSteps.status, 200)
    assert.equal(((await initialSteps.json()) as { steps: Array<{ key: string; status: string }> }).steps.find((step) => step.key === 'initialized')?.status, 'done')

    const updatedStep = await fetch(`${base}/api/nodes/${createdNode.id}/steps/ticket_created`, {
      method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json', 'x-muxmap-updated-by': 'api-test' },
      body: JSON.stringify({ status: 'done', ref: 'DEV-2830', url: 'https://jira.example/browse/DEV-2830' }),
    })
    assert.equal(updatedStep.status, 200)
    const updatedStepPayload = await updatedStep.json() as { steps: Array<{ key: string; status: string; ref?: string; url?: string; updatedBy?: string }> }
    assert.equal(updatedStepPayload.steps.find((step) => step.key === 'ticket_created')?.ref, 'DEV-2830')
    assert.equal(updatedStepPayload.steps.find((step) => step.key === 'ticket_created')?.updatedBy, 'api-test')

    const invalidStep = await fetch(`${base}/api/nodes/${createdNode.id}/steps/not_a_step`, {
      method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    })
    assert.equal(invalidStep.status, 400)

    const invalidUrl = await fetch(`${base}/api/nodes/${createdNode.id}/steps/ticket_created`, {
      method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done', url: 'ftp://example.test/ticket' }),
    })
    assert.equal(invalidUrl.status, 400)
    const unchanged = await fetch(`${base}/api/nodes/${createdNode.id}/steps`, { headers: { cookie } }).then((response) => response.json()) as { steps: Array<{ key: string; ref?: string }> }
    assert.equal(unchanged.steps.find((step) => step.key === 'ticket_created')?.ref, 'DEV-2830')

    const missingNodeSteps = await fetch(`${base}/api/nodes/missing-node/steps`, { headers: { cookie } })
    assert.equal(missingNodeSteps.status, 404)

    const createdNoteResponse = await fetch(`${base}/api/nodes/${createdNode.id}/notes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json', 'x-muxmap-updated-by': 'terminal:test-session' },
      body: JSON.stringify({ kind: 'link', label: 'MR !42', url: 'https://gitlab.example/group/repo/-/merge_requests/42' }),
    })
    assert.equal(createdNoteResponse.status, 201)
    const createdNote = (await createdNoteResponse.json()) as { note: { id: string; provider: string; createdBy: string } }
    assert.equal(createdNote.note.provider, 'gitlab')
    assert.equal(createdNote.note.createdBy, 'terminal:test-session')

    const editedNoteResponse = await fetch(`${base}/api/nodes/${createdNode.id}/notes/${createdNote.note.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'MR !42 ready', body: 'Review requested.' }),
    })
    assert.equal(editedNoteResponse.status, 200)
    assert.equal(((await editedNoteResponse.json()) as { note: { label: string; body: string } }).note.label, 'MR !42 ready')

    const notesResponse = await fetch(`${base}/api/nodes/${createdNode.id}/notes`, { headers: { cookie } })
    assert.equal(notesResponse.status, 200)
    assert.equal(((await notesResponse.json()) as { notes: Array<{ body?: string }> }).notes[0]?.body, 'Review requested.')

    const unsafeNote = await fetch(`${base}/api/nodes/${createdNode.id}/notes`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'link', url: 'javascript:alert(1)' }),
    })
    assert.equal(unsafeNote.status, 400)

    const renamed = await fetch(`${base}/api/nodes/${createdNode.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed in place', type: 'todo', doneAt: '2026-08-19T12:00:00.000Z' }),
    })
    assert.equal(renamed.status, 200)
    const renamedNode = await renamed.json() as { title: string; type: string; doneAt?: string }
    assert.equal(renamedNode.title, 'Renamed in place')
    assert.equal(renamedNode.type, 'todo')
    assert.equal(renamedNode.doneAt, '2026-08-19T12:00:00.000Z')

    const undone = await fetch(`${base}/api/nodes/${createdNode.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ doneAt: null }),
    })
    assert.equal(undone.status, 200)
    assert.equal(((await undone.json()) as { doneAt?: string }).doneAt, undefined)

    const second = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Second child', type: 'note' }),
    })
    const secondNode = await second.json() as { id: string }
    const reordered = await fetch(`${base}/api/nodes/${secondNode.id}/reorder`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ targetId: createdNode.id, position: 'before' }),
    })
    assert.equal(reordered.status, 200)
    const reorderedNodes = await reordered.json() as { nodes: Array<{ id: string }> }
    assert.deepEqual(reorderedNodes.nodes.filter((node) => node.id === createdNode.id || node.id === secondNode.id).map((node) => node.id), [secondNode.id, createdNode.id])

    const reparented = await fetch(`${base}/api/nodes/${secondNode.id}/reparent`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: createdNode.id }),
    })
    assert.equal(reparented.status, 200)
    assert.equal((await reparented.json() as { parentId: string }).parentId, createdNode.id)
    for (const parentId of [secondNode.id, null, 'missing']) {
      const rejected: Response = await fetch(`${base}/api/nodes/${createdNode.id}/reparent`, {
        method: 'POST',
        headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ parentId }),
      })
      assert.equal(rejected.status, 400)
    }

    const workspace = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } })
    const graph = await workspace.json() as { nodes: Array<{ id: string; title: string; type: string; doneAt?: string; steps?: Array<{ key: string; ref?: string }>; notes?: Array<{ id: string }> }>; runtime: { platform: string; terminalBackends: string[] } }
    assert.equal(graph.nodes.some((node) => node.id === createdNode.id), true)
    assert.equal(graph.nodes.find((node) => node.id === createdNode.id)?.title, 'Renamed in place')
    assert.equal(graph.nodes.find((node) => node.id === createdNode.id)?.type, 'todo')
    assert.equal(graph.nodes.find((node) => node.id === createdNode.id)?.doneAt, undefined)
    assert.equal(graph.nodes.find((node) => node.id === createdNode.id)?.steps?.find((step) => step.key === 'ticket_created')?.ref, 'DEV-2830')
    assert.deepEqual(graph.nodes.find((node) => node.id === createdNode.id)?.notes?.map((note) => note.id), [createdNote.note.id])
    assert.equal(graph.runtime.platform, 'linux')
    assert.equal(graph.runtime.terminalBackends.includes('tmux'), true)

    const deletedNote = await fetch(`${base}/api/nodes/${createdNode.id}/notes/${createdNote.note.id}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })
    assert.equal(deletedNote.status, 200)
    assert.equal(((await deletedNote.json()) as { deleted: boolean }).deleted, true)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('LAN mode requires persistent basic auth before issuing its session cookie', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-lan-auth-')))
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'persistent-token',
    requireBasicAuth: true,
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const denied = await fetch(`${base}/api/auth`)
    assert.equal(denied.status, 401)
    assert.match(denied.headers.get('www-authenticate') ?? '', /^Basic /)

    const auth = await fetch(`${base}/api/auth`, {
      headers: { authorization: `Basic ${Buffer.from('muxmap:persistent-token').toString('base64')}` },
    })
    assert.equal(auth.status, 200)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    assert.equal((await fetch(`${base}/api/workspaces/default`, { headers: { cookie } })).status, 200)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace API exposes configured node lifecycle steps and validates custom keys', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-api-custom-steps-')))
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    nodeStepDefinitions: [
      { key: 'briefed', label: 'Briefed' },
      { key: 'implemented', label: 'Implemented' },
      { key: 'verified', label: 'Verified' },
    ],
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const created = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Configured flow', type: 'ticket' }),
    }).then((response) => response.json()) as { id: string; steps: Array<{ key: string; status: string }> }
    assert.equal(created.steps[0]?.key, 'briefed')
    assert.equal(created.steps[0]?.status, 'done')

    const stepDefinitions = await fetch(`${base}/api/node-step-definitions`, { headers: { cookie } }).then((response) => response.json()) as { steps: Array<{ key: string; label: string }> }
    assert.deepEqual(stepDefinitions.steps.map((step) => step.key), ['briefed', 'implemented', 'verified'])

    const editedDefinitions = await fetch(`${base}/api/node-step-definitions`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ steps: [{ key: 'planned', label: 'Planned' }, { key: 'shipped', label: 'Shipped' }] }),
    })
    assert.equal(editedDefinitions.status, 200)
    assert.deepEqual(((await editedDefinitions.json()) as { steps: Array<{ key: string }> }).steps.map((step) => step.key), ['planned', 'shipped'])

    const invalidDefinitions = await fetch(`${base}/api/node-step-definitions`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ steps: [{ key: 'bad key', label: 'Bad' }] }),
    })
    assert.equal(invalidDefinitions.status, 400)

    const workspace = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { nodeStepDefinitions: Array<{ key: string }>; nodes: Array<{ id: string; steps?: Array<{ key: string }> }> }
    assert.deepEqual(workspace.nodeStepDefinitions.map((step) => step.key), ['planned', 'shipped'])
    assert.equal(workspace.nodes.find((node) => node.id === created.id)?.steps?.[0]?.key, 'planned')

    const invalidLegacyKey = await fetch(`${base}/api/nodes/${created.id}/steps/ticket_created`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ status: 'done' }),
    })
    assert.equal(invalidLegacyKey.status, 400)
    const validCustomKey = await fetch(`${base}/api/nodes/${created.id}/steps/shipped`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ status: 'done', ref: 'MR-1', url: 'https://gitlab.example/mr/1' }),
    })
    assert.equal(validCustomKey.status, 200)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('agent channel and terminal input history APIs persist collaboration state', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-channel-api-')))
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const createNode = async (title: string) => (await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title, type: 'terminal', repoPath: root }),
    })).json() as Promise<{ id: string }>
    const first = await createNode('Claude implementation agent')
    const second = await createNode('Codex review agent')
    const firstSession = await fetch(`${base}/api/nodes/${first.id}/session`, { method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }) }).then((response) => response.json()) as { session: TerminalSession }
    await fetch(`${base}/api/nodes/${second.id}/session`, { method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }) })

    const channelResponse = await fetch(`${base}/api/workspaces/default/agent-channels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourceNodeId: first.id, targetNodeId: second.id }),
    })
    assert.equal(channelResponse.status, 201)
    const { channel } = await channelResponse.json() as { channel: { id: string; mcpUri: string; deliveryPolicy: string; tokenHardStopPerHour: number } }
    assert.match(channel.mcpUri, /^muxmap:\/\/agent-channels\//)
    assert.equal(channel.deliveryPolicy, 'human-gated')
    assert.equal(channel.tokenHardStopPerHour, 500000)

    const message = await fetch(`${base}/api/agent-channels/${channel.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ authorNodeId: first.id, body: 'Please compare the failing test output.', tokenCount: 12 }),
    })
    assert.equal(message.status, 201)
    const posted = await message.json() as { usage: { tokenCount: number; warning: boolean } }
    assert.equal(posted.usage.tokenCount, 12)
    assert.equal(posted.usage.warning, false)
    const messages = await fetch(`${base}/api/agent-channels/${channel.id}/messages`, { headers: { cookie } }).then((response) => response.json()) as { messages: Array<{ body: string }> }
    assert.deepEqual(messages.messages.map((item) => item.body), ['Please compare the failing test output.'])
    const usage = await fetch(`${base}/api/agent-channels/${channel.id}/usage`, { headers: { cookie } }).then((response) => response.json()) as { usage: { tokenCount: number } }
    assert.equal(usage.usage.tokenCount, 12)

    await fetch(`${base}/api/sessions/${firstSession.session.id}/input-history`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ value: 'bun run test' }),
    })
    const history = await fetch(`${base}/api/sessions/${firstSession.session.id}/input-history`, { headers: { cookie } }).then((response) => response.json()) as { history: Array<{ value: string }> }
    assert.deepEqual(history.history.map((item) => item.value), ['bun run test'])

    const graph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { channels: unknown[] }
    assert.equal(graph.channels.length, 1)
    const closeResponse = await fetch(`${base}/api/agent-channels/${channel.id}`, {
      method: 'DELETE',
      headers,
    })
    assert.equal(closeResponse.status, 200)
    const closed = await closeResponse.json() as { channel: { status: string; closedReason: string } }
    assert.equal(closed.channel.status, 'closed')
    assert.equal(closed.channel.closedReason, 'Closed by user')
    const graphAfterClose = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { channels: unknown[] }
    assert.equal(graphAfterClose.channels.length, 0)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('file preview API opens files inside allowed roots and rejects outside paths', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-files-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-files-outside-')))
  mkdirSync(join(root, 'src'), { recursive: true })
  const file = join(root, 'src', 'App.tsx')
  writeFileSync(file, 'one\nconst value = 1\nthree\n')
  writeFileSync(join(outside, 'secret.ts'), 'secret\n')
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const preview = await fetch(`${base}/api/files/open?path=${encodeURIComponent('src/App.tsx')}&cwd=${encodeURIComponent(root)}&line=2&column=7`, { headers: { cookie } })
    assert.equal(preview.status, 200)
    assert.match(preview.headers.get('content-type') ?? '', /^text\/html/)
    const html = await preview.text()
    assert.match(html, /<tr id="L2" class="is-selected">/)
    assert.match(html, /const value = 1/)

    for (const [path, expected] of [['src/missing.tsx', 404], ['src/App.tsx', 200], [file, 200], [join(outside, 'secret.ts'), 400]] as const) {
      const checked = await fetch(`${base}/api/files/open?${new URLSearchParams({ path, cwd: root })}`, { method: 'HEAD', headers: { cookie } })
      assert.equal(checked.status, expected)
      assert.equal(await checked.text(), '')
      assert.equal(checked.headers.get('cache-control'), 'no-store')
    }
    const unauthorizedCheck = await fetch(`${base}/api/files/open?path=${encodeURIComponent(file)}`, { method: 'HEAD' })
    assert.equal(unauthorizedCheck.status, 401)

    const missing = await fetch(`${base}/api/files/open?${new URLSearchParams({ path: 'src/missing.tsx', cwd: root, sessionId: 'sess_missing' })}`, { headers: { cookie, accept: 'text/html' } })
    assert.equal(missing.status, 404)
    assert.match(missing.headers.get('content-type') ?? '', /^text\/html/)
    const errorHtml = await missing.text()
    assert.match(errorHtml, /<h1>File not found<\/h1>/)
    assert.match(errorHtml, /<form action="\/api\/files\/open" method="get">/)
    assert.match(errorHtml, /name="path" value="src\/missing.tsx"/)
    assert.match(errorHtml, /name="sessionId" value="sess_missing"/)
    const formContext = new URLSearchParams([...errorHtml.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]]))
    assert.equal(formContext.get('cwd'), root)
    for (const path of ['src/App.tsx', file]) {
      formContext.set('path', path)
      const corrected = await fetch(`${base}/api/files/open?${formContext}`, { headers: { cookie, accept: 'text/html' } })
      assert.equal(corrected.status, 200)
      assert.match(await corrected.text(), /const value = 1/)
    }

    const unsafePath = 'src/"><script>alert(1)</script>.tsx'
    const escaped = await fetch(`${base}/api/files/open?${new URLSearchParams({ path: unsafePath, cwd: root })}`, { headers: { cookie, accept: 'text/html' } })
    assert.equal(escaped.status, 404)
    const escapedHtml = await escaped.text()
    assert.ok(!escapedHtml.includes('<script>alert(1)</script>'))
    assert.ok(escapedHtml.includes('&quot;&gt;&lt;script&gt;'))

    const denied = await fetch(`${base}/api/files/open?path=${encodeURIComponent(join(outside, 'secret.ts'))}`, { headers: { cookie } })
    assert.equal(denied.status, 400)
    assert.deepEqual(await denied.json(), { error: 'File path is outside allowed roots' })
    const deniedPage = await fetch(`${base}/api/files/open?path=${encodeURIComponent(join(outside, 'secret.ts'))}`, { headers: { cookie, accept: 'text/html' } })
    assert.equal(deniedPage.status, 400)
    assert.match(await deniedPage.text(), /File path is outside allowed roots/)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('empty allowed roots permit file previews, checks and editor actions outside the server directory', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-unrestricted-files-')))
  const file = join(directory, 'example.txt')
  writeFileSync(file, 'Unrestricted file preview\n')
  const opened: string[] = []
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    fileEditorLauncher: async (_editor, target) => { opened.push(target) },
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const queries: Array<Record<string, string>> = [
      { path: file },
      { path: 'example.txt', cwd: directory },
      { path: relative(process.cwd(), file) },
    ]
    for (const query of queries) {
      const url = `${base}/api/files/open?${new URLSearchParams(query)}`
      const preview = await fetch(url, { headers })
      assert.equal(preview.status, 200)
      assert.match(await preview.text(), /Unrestricted file preview/)
      assert.equal((await fetch(url, { method: 'HEAD', headers })).status, 200)
      const action = await fetch(`${base}/api/files/action`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'vscode', ...query }),
      })
      assert.equal(action.status, 200)
      assert.equal(opened.at(-1), file)
    }
    const missing = await fetch(`${base}/api/files/open?path=${encodeURIComponent(join(directory, 'missing.txt'))}`, { headers: { cookie, accept: 'text/html' } })
    assert.equal(missing.status, 404)
    const errorHtml = await missing.text()
    assert.ok(errorHtml.includes(`name="cwd" value="${process.cwd()}"`))
    const invalid = await fetch(`${base}/api/files/open?path=${encodeURIComponent(directory)}`, { headers })
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'Path is not a file' })
    assert.equal((await fetch(`${base}/api/files/open?path=${encodeURIComponent(file)}`)).status, 401)
  } finally {
    await server.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('file preview API renders markdown and html with MuxMap actions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-rendered-files-')))
  writeFileSync(join(root, 'README.md'), '# Title\n\n"hello" don\'t “original” `"code"`\n\n[Local](http://localhost:4782)\n\n| File | Status |\n| --- | ---: |\n| README.md | Ready |\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n<script>alert(1)</script>\n')
  writeFileSync(join(root, 'page.html'), '<!doctype html><h1>Preview me</h1>')
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const markdown = await fetch(`${base}/api/files/open?path=${encodeURIComponent('README.md')}&cwd=${encodeURIComponent(root)}`, { headers: { cookie } })
    assert.equal(markdown.status, 200)
    const markdownHtml = await markdown.text()
    assert.match(markdownHtml, /<main class="markdown-body"><h1>Title<\/h1>/)
    assert.ok(markdownHtml.includes(`<p>&quot;hello&quot; don't “original” <code>&quot;code&quot;</code></p>`))
    assert.match(markdownHtml, /<div class="markdown-table-scroll" role="region" aria-label="Scrollable table" tabindex="0"><table>/)
    assert.match(markdownHtml, /<td style="text-align:right">Ready<\/td>/)
    assert.match(markdownHtml, /<\/table>\s*<\/div>/)
    assert.match(markdownHtml, /<details class="file-editors"><summary>Open in…<\/summary>/)
    assert.ok(markdownHtml.includes(`href="${zedFileUrl(join(root, 'README.md'))}" data-editor-link="zed"`))
    assert.match(markdownHtml, /aria-label="Copy command to open in Zed"[^>]*><svg/)
    assert.match(markdownHtml, /data-editor="vscode">VS Code/)
    assert.match(markdownHtml, /Copy content/)
    assert.match(markdownHtml, /<pre class="mermaid">graph TD/)
    assert.match(markdownHtml, /\/api\/vendor\/mermaid\.esm\.min\.mjs/)
    assert.match(markdownHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)

    const mermaid = await fetch(`${base}/api/vendor/mermaid.esm.min.mjs`, { headers: { cookie } })
    assert.equal(mermaid.status, 200)
    assert.match(mermaid.headers.get('content-type') ?? '', /^text\/javascript/)
    const module = await mermaid.text()
    const imports = [...module.matchAll(/["'](\.\/chunks\/[^"']+\.mjs)["']/g)]
    assert.ok(imports.length > 0)
    for (const [, path] of imports) {
      const chunk = await fetch(new URL(path, mermaid.url), { headers: { cookie } })
      assert.equal(chunk.status, 200, path)
      assert.match(chunk.headers.get('content-type') ?? '', /^text\/javascript/)
      await chunk.arrayBuffer()
    }
    assert.equal((await fetch(new URL(imports[0][1], mermaid.url))).status, 401)
    assert.equal((await fetch(new URL(imports[0][1] + '.map', mermaid.url), { headers: { cookie } })).status, 404)

    const source = await fetch(`${base}/api/files/open?path=${encodeURIComponent('README.md')}&cwd=${encodeURIComponent(root)}&renderer=source`, { headers: { cookie } })
    assert.match(await source.text(), /<table>/)

    const html = await fetch(`${base}/api/files/open?path=${encodeURIComponent('page.html')}&cwd=${encodeURIComponent(root)}`, { headers: { cookie } })
    const htmlPreview = await html.text()
    assert.match(htmlPreview, /<iframe sandbox="allow-scripts"/)
    assert.match(htmlPreview, /Preview me/)
    const sourceHref = htmlPreview.match(/href="([^"]+)">Source<\/a>/)?.[1].replace(/&amp;/g, '&')
    assert.ok(sourceHref)
    const htmlSource = await fetch(new URL(sourceHref, `${base}/api/files/open`), { headers: { cookie } })
    assert.equal(htmlSource.status, 200)
    assert.match(await htmlSource.text(), /&lt;h1&gt;Preview me&lt;\/h1&gt;/)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Zed links and copied commands preserve full paths and positions without shell expansion', () => {
  const paths = [
    '/home/user/project/guide.md',
    '/home/user/a b/it\'s $HOME `whoami` $(pwd) #100%? & [draft].md',
    String.raw`C:\Users\Alice\Project files\it's $env:HOME [draft].md`,
    String.raw`\\server\shared files\guide.md`,
  ]
  for (const path of paths) {
    for (const [line, column] of [[undefined, undefined], [42, undefined], [42, 3]]) {
      const target = `${path}${line ? `:${line}${column ? `:${column}` : ''}` : ''}`
      // Zed strips the literal prefix, then URL-decodes the remaining path.
      const link = new URL(zedFileUrl(path, line, column))
      assert.equal(decodeURIComponent(link.href.slice('zed://file'.length)), target)
      assert.equal(link.search, '')
      assert.equal(link.hash, '')
      if (process.platform !== 'win32') {
        const command = zedCopyCommand(path, line, column)
        const parsed = spawnSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\n' "$#" "$1" "$2"`], { encoding: 'utf8' })
        assert.equal(parsed.status, 0, parsed.stderr)
        assert.equal(parsed.stdout, `2\nzed\n${target}\n`)
      } else {
        const command = zedCopyCommand(path, line, column, 'win32')
        const parsed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `function zed { $args | ConvertTo-Json -Compress }; ${command}`], { encoding: 'utf8' })
        assert.equal(parsed.status, 0, parsed.stderr)
        assert.equal(JSON.parse(parsed.stdout), target)
      }
    }
  }
})

test('file action API opens files in local editors after allowed-root validation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-editor-files-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-editor-outside-')))
  const file = join(root, 'src.ts')
  writeFileSync(file, 'const value = 1\n')
  writeFileSync(join(outside, 'secret.ts'), 'secret\n')
  const opened: Array<{ editor: string; target: string; line?: number; column?: number }> = []
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
    fileEditorLauncher: async (editor, target, line, column) => {
      opened.push({ editor, target, line, column })
    },
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const vscode = await fetch(`${base}/api/files/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'vscode', path: 'src.ts', cwd: root, line: 3, column: 2 }),
    })
    assert.equal(vscode.status, 200)
    assert.deepEqual(opened, [{ editor: 'vscode', target: file, line: 3, column: 2 }])

    const zed = await fetch(`${base}/api/files/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'zed', path: 'src.ts', cwd: root }),
    })
    assert.equal(zed.status, 200)
    assert.equal(opened.at(-1)?.editor, 'zed')

    const denied = await fetch(`${base}/api/files/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'zed', path: join(outside, 'secret.ts') }),
    })
    assert.equal(denied.status, 400)
    assert.deepEqual(await denied.json(), { error: 'File path is outside allowed roots' })
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('file preview API resolves terminal relative links against the live tmux pane cwd', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-live-cwd-files-')))
  const initialCwd = join(root, 'initial')
  const liveCwd = join(root, 'live')
  mkdirSync(join(initialCwd, 'my_ignore'), { recursive: true })
  mkdirSync(join(liveCwd, 'my_ignore'), { recursive: true })
  writeFileSync(join(liveCwd, 'my_ignore', 'swimlane_apm_direct_requests.md'), '# opened from live cwd\n')
  const currentWorkingDirectories: Record<string, string> = {}
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux({ currentWorkingDirectories }),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = await (await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Live cwd links', type: 'terminal' }),
    })).json() as { id: string }
    const attached = await (await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: initialCwd }),
    })).json() as { session: TerminalSession }
    currentWorkingDirectories[attached.session.runtimeName] = liveCwd

    const preview = await fetch(`${base}/api/files/open?path=${encodeURIComponent('my_ignore/swimlane_apm_direct_requests.md')}&cwd=${encodeURIComponent(initialCwd)}&sessionId=${encodeURIComponent(attached.session.id)}`, { headers: { cookie } })
    assert.equal(preview.status, 200)
    const html = await preview.text()
    assert.match(html, /opened from live cwd/)
    assert.match(html, new RegExp(liveCwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.ok(html.includes(`<span>From node</span><a href="/?node=${node.id}"`))
    assert.match(html, />Live cwd links<\/a>/)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('file previews link every referring node by resolved path and preserve navigation context', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-file-nodes-')))
  const shared = join(root, 'shared.md')
  writeFileSync(shared, '# Shared document\n')
  mkdirSync(join(root, 'other'))
  writeFileSync(join(root, 'other', 'shared.md'), '# Different document\n')
  const server = createMuxMapServer({ databasePath: ':memory:', allowedRoots: [root], platform: 'linux', token: 'test-token', tmux: fakeTmux() })
  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const makeNode = (title: string) => server.store.createNode('default', { parentId: 'workspace', title, type: 'note' })
    const origin = makeNode('Origin <script> & "node"')
    const older = makeNode('Older reference')
    const absolute = makeNode('Absolute reference')
    const unrelated = makeNode('Same filename elsewhere')
    const stale = makeNode('Stale reference')
    const external = makeNode('External reference')
    const archived = makeNode('Archived reference')
    const archivedChild = server.store.createNode('default', { parentId: archived.id, title: 'Inside archived branch', type: 'note' })
    const fileUrl = (path: string, cwd = root) => `/api/files/open?${new URLSearchParams({ path, cwd })}`
    const addLink = (id: string, url: string) => server.store.createNodeNote(id, { url })
    addLink(older.id, fileUrl('./shared.md'))
    for (let index = 0; index < 201; index++) server.store.createNodeNote(older.id, { body: `Newer note ${index}` })
    addLink(absolute.id, `${base}${fileUrl(shared)}&line=1`)
    addLink(absolute.id, `${fileUrl(shared)}&line=2&renderer=source`)
    addLink(unrelated.id, fileUrl('shared.md', join(root, 'other')))
    addLink(stale.id, fileUrl('gone.md'))
    addLink(stale.id, fileUrl('shared.md', join(root, 'gone')))
    addLink(external.id, `https://example.com${fileUrl(shared)}`)
    addLink(archived.id, fileUrl(shared))
    addLink(archivedChild.id, fileUrl(shared))
    server.store.archiveNode(archived.id)

    const previewUrl = `${base}${fileUrl('shared.md')}&nodeId=${origin.id}&sessionId=gone-session&line=1&column=2`
    const preview = await fetch(previewUrl, { headers: { cookie } })
    assert.equal(preview.status, 200)
    const html = await preview.text()
    const nodeIds = [...html.matchAll(/href="\/\?node=([^"]+)"/g)].map((match) => match[1])
    assert.deepEqual(nodeIds, [origin.id, absolute.id, older.id])
    assert.match(html, /From node/)
    assert.match(html, /Also used by/)
    assert.match(html, /Origin &lt;script&gt; &amp; &quot;node&quot;/)
    const sourceHref = html.match(/href="([^"]+)">Source<\/a>/)?.[1].replace(/&amp;/g, '&')
    assert.ok(sourceHref)
    const sourceUrl = new URL(sourceHref, previewUrl)
    assert.equal(sourceUrl.searchParams.get('path'), shared)
    assert.equal(sourceUrl.searchParams.get('nodeId'), origin.id)
    assert.equal(sourceUrl.searchParams.get('sessionId'), 'gone-session')
    assert.equal(sourceUrl.searchParams.get('line'), '1')
    assert.equal(sourceUrl.searchParams.get('column'), '2')
    const source = await fetch(sourceUrl, { headers: { cookie } })
    assert.equal(source.status, 200)
    const sourceHtml = await source.text()
    assert.match(sourceHtml, /<tr id="L1" class="is-selected">/)
    assert.deepEqual([...sourceHtml.matchAll(/href="\/\?node=([^"]+)"/g)].map((match) => match[1]), nodeIds)

    const missing = await fetch(`${base}${fileUrl('gone.md')}&nodeId=${origin.id}`, { headers: { cookie, accept: 'text/html' } })
    assert.equal(missing.status, 404)
    const missingHtml = await missing.text()
    assert.ok(missingHtml.includes(`name="nodeId" value="${origin.id}"`))
    assert.ok(missingHtml.includes(`href="/?node=${origin.id}"`))
    const hiddenOrigin = await fetch(`${base}${fileUrl(shared)}&nodeId=${archivedChild.id}`, { headers: { cookie } })
    const hiddenOriginHtml = await hiddenOrigin.text()
    assert.doesNotMatch(hiddenOriginHtml, /From node/)
    assert.ok(!hiddenOriginHtml.includes(`href="/?node=${archivedChild.id}"`))
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('attachment API stores pasted images and rejects unsupported clipboard payloads', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-attachments-root-')))
  const attachments = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-attachments-store-')))
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    attachmentsDirectory: attachments,
    platform: 'linux',
    token: 'test-token',
    tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const uploaded = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'image/png', dataUrl: 'data:image/png;base64,aGVsbG8=' }),
    })
    assert.equal(uploaded.status, 201)
    const body = await uploaded.json() as { url: string; markdown: string }
    assert.match(body.url, /^\/api\/attachments\/[a-f0-9-]+\.png$/)
    assert.equal(body.markdown, `![pasted image](${body.url})`)

    const image = await fetch(`${base}${body.url}`, { headers: { cookie } })
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    assert.equal(await image.text(), 'hello')

    const rejected = await fetch(`${base}/api/attachments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'text/plain', dataUrl: 'data:text/plain;base64,aGVsbG8=' }),
    })
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), { error: 'Unsupported image type' })
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(attachments, { recursive: true, force: true })
  }
})

test('file uploads return readable host paths, preserve bytes and safely serve images and other files', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-file-uploads-')))
  const server = createMuxMapServer({
    databasePath: ':memory:', allowedRoots: [], attachmentsDirectory: join(root, 'uploads'),
    platform: 'linux', token: 'test-token', tmux: fakeTmux(),
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })
  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/octet-stream' }
    const upload = (name: string, data: Uint8Array<ArrayBuffer>, requestHeaders = headers) => fetch(`${base}/api/attachments?name=${encodeURIComponent(name)}`, { method: 'POST', headers: requestHeaders, body: data })
    const savedPaths = new Set<string>()
    for (const name of ['screen shot.png', 'photo.JPEG', 'design notes.txt', 'page.html', 'vector.svg', 'archive.zip', 'README', 'empty.txt', '图片.png']) {
      const data = name === 'empty.txt' ? Buffer.alloc(0) : Buffer.from('<script>alert(1)</script>\n\x00\xff', 'latin1')
      const response = await upload(name, data)
      assert.equal(response.status, 201, name)
      const file = await response.json() as { name: string; path: string; url: string; size: number; type: string }
      assert.equal(file.name, name)
      assert.equal(file.size, data.length)
      assert.ok(isAbsolute(file.path))
      assert.match(relative(join(root, 'uploads'), file.path), /^[a-f0-9-]+(?:\.[a-z0-9]+)?$/)
      assert.deepEqual(readFileSync(file.path), data)
      assert.ok(!savedPaths.has(file.path))
      savedPaths.add(file.path)

      const download = await fetch(`${base}${file.url}`, { headers: { cookie } })
      assert.equal(download.status, 200)
      assert.equal(download.headers.get('content-type'), file.type)
      assert.equal(download.headers.get('content-disposition'), /\.(png|JPEG)$/.test(name) ? 'inline' : 'attachment')
      assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), data)
      assert.equal((await fetch(`${base}${file.url}`)).status, 401)
    }
    const duplicate = await (await upload('screen shot.png', Buffer.from('second image'))).json() as { path: string }
    assert.ok(!savedPaths.has(duplicate.path), 'same original filename cannot overwrite a previous upload')

    for (const name of ['', '../escape.txt', '..\\escape.txt', '/absolute.png', 'bad\nname.txt', 'bad\0name.txt', 'x'.repeat(256)]) {
      const response = await upload(name, Buffer.from('rejected'))
      assert.equal(response.status, 400, JSON.stringify(name))
      assert.deepEqual(await response.json(), { error: 'Invalid filename' })
    }
    assert.equal((await upload('unauthorized.txt', Buffer.from('test'), { ...headers, cookie: '' })).status, 401)
    assert.equal((await upload('cross-origin.txt', Buffer.from('test'), { ...headers, origin: 'https://example.com' })).status, 403)
    const tooLarge = await upload('large.bin', Buffer.alloc(20 * 1024 * 1024 + 1))
    assert.equal(tooLarge.status, 400)
    assert.deepEqual(await tooLarge.json(), { error: 'Request body is too large' })
    assert.equal((await fetch(`${base}/api/attachments/missing.txt`, { headers: { cookie } })).status, 404)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('archive stops branch terminal sessions while restore keeps them stopped', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-archive-api-')))
  const tmux = fakeTmux()
  let discoveries = 0
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    processReaderAsync: async () => { discoveries++; return [] },
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const created = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers, body: JSON.stringify({ parentId: 'workspace', title: 'Done', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const attached = await fetch(`${base}/api/nodes/${created.id}/session`, {
      method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: { id: string; runtimeName: string } }
    const child = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers, body: JSON.stringify({ parentId: created.id, title: 'Nested terminal', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const childAttached = await fetch(`${base}/api/nodes/${child.id}/session`, {
      method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: { id: string; runtimeName: string } }

    discoveries = 0
    const archivedResponse = await fetch(`${base}/api/nodes/${created.id}/archive`, { method: 'POST', headers, body: '{}' })
    assert.equal(archivedResponse.status, 200)
    assert.equal(discoveries, 1, 'the whole branch shares a single process scan')
    const archived = await archivedResponse.json() as { node: { archivedAt?: string }; stoppedSessionNames: string[] }
    assert.ok(archived.node.archivedAt)
    assert.deepEqual(archived.stoppedSessionNames.sort(), [attached.session.runtimeName, childAttached.session.runtimeName].sort())
    assert.equal(tmux.live.has(attached.session.runtimeName), false)
    assert.equal(tmux.live.has(childAttached.session.runtimeName), false)
    assert.equal(server.store.getSession(attached.session.id)?.status, 'stopped')
    assert.equal(server.store.getSession(childAttached.session.id)?.status, 'stopped')

    const restoredResponse = await fetch(`${base}/api/nodes/${created.id}/restore`, { method: 'POST', headers, body: '{}' })
    assert.equal(restoredResponse.status, 200)
    const restored = await restoredResponse.json() as { node: { archivedAt?: string } }
    assert.equal(restored.node.archivedAt, undefined)
    assert.equal(tmux.live.has(attached.session.runtimeName), false)
    assert.equal(tmux.live.has(childAttached.session.runtimeName), false)
    assert.equal(server.store.getSession(attached.session.id)?.status, 'stopped')
    assert.equal(server.store.getSession(childAttached.session.id)?.status, 'stopped')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace polling cannot stop a new terminal using discovery from before its creation', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-startup-race-')))
  const tmux = fakeTmux()
  let holdDiscovery = false
  let releaseDiscovery = () => {}
  let discoveries = 0
  const server = createMuxMapServer({
    databasePath: ':memory:', allowedRoots: [root], platform: 'linux', token: 'test-token', tmux,
    processReaderAsync: async () => {
      discoveries++
      if (holdDiscovery) await new Promise<void>((resolve) => { releaseDiscovery = resolve })
      return []
    },
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })
  let ws: WebSocket | undefined
  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const headers = { cookie: auth.headers.get('set-cookie')!.split(';')[0], origin: base, 'content-type': 'application/json' }
    const node = server.store.createNode('default', { parentId: 'workspace', title: 'Startup race', type: 'terminal', repoPath: root })
    const start = async () => {
      const response = await fetch(`${base}/api/nodes/${node.id}/session/new`, { method: 'POST', headers, body: '{}' })
      assert.equal(response.status, 201)
      return (await response.json() as { session: TerminalSession }).session
    }
    const first = await start()
    holdDiscovery = true
    const polling = fetch(`${base}/api/workspaces/default`, { headers }).then((response) => response.json())
    await eventually(() => discoveries === 2)
    assert.equal(server.store.getSession(first.id)?.status, 'running', 'pending discovery must not mark the new runtime stopped')
    const latest = await start() // Also proves slow discovery does not block other HTTP requests.
    assert.notEqual(latest.runtimeName, first.runtimeName)
    holdDiscovery = false
    releaseDiscovery()
    const graph = await polling as { sessions: TerminalSession[] }
    const visible = graph.sessions.find((item) => item.id === latest.id)
    assert.equal(visible?.runtimeName, latest.runtimeName)
    assert.equal(visible?.runtimeExists, true, 'a live replacement must not disappear from the workspace')
    assert.equal(visible?.status, 'detached')
    assert.equal(server.store.getSession(latest.id)?.status, 'detached')
    assert.equal(discoveries, 3, 'discard discovery that started before the replacement')

    ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${latest.id}/attach`, { headers })
    await new Promise<void>((resolve, reject) => {
      ws!.on('message', (data) => {
        const message = JSON.parse(String(data))
        if (message.type === 'status' && message.status === 'running') resolve()
      })
      ws!.once('error', reject)
    })
    const ready = await fetch(`${base}/api/workspaces/default`, { headers }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.equal(ready.sessions.find((item) => item.id === latest.id)?.status, 'running')
    assert.equal(ready.sessions.find((item) => item.id === latest.id)?.runtimeExists, true)
    const reads = discoveries
    const writes = t.mock.method(server.store, 'updateSessionStatus')
    await fetch(`${base}/api/workspaces/default`, { headers })
    assert.equal(writes.mock.callCount(), 0, 'unchanged polls must not rewrite every session or renew updatedAt')
    assert.equal(discoveries, reads, 'unchanged workspace polls still reuse the discovery cache')

    await fetch(`${base}/api/sessions/${latest.id}/stop`, { method: 'POST', headers, body: '{}' })
    const stopped = await fetch(`${base}/api/workspaces/default`, { headers }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.equal(stopped.sessions.find((item) => item.id === latest.id)?.status, 'stopped')
    assert.equal(stopped.sessions.find((item) => item.id === latest.id)?.runtimeExists, false)
  } finally {
    holdDiscovery = false
    releaseDiscovery()
    ws?.terminate()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('websocket detaches safely and workspace refresh surfaces a missing tmux session', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-ws-')))
  const tmux = fakeTmux()
  const ptyRecord = { writes: [] as string[], resizes: [] as number[][], kills: [] as number[], starts: [] as number[][], scrolls: [] as number[], scrollPositions: [] as unknown[], autoReady: false }
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory(ptyRecord),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const nodeResponse = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Shell task', type: 'terminal', repoPath: root }),
    })
    const node = await nodeResponse.json() as { id: string }
    const sessionResponse = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    })
    const { session } = await sessionResponse.json() as { session: { id: string } }

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach`, {
      headers: { cookie, origin: base },
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.send(JSON.stringify({ type: 'input', data: 'pwd\r' }))
    ws.send(JSON.stringify({ type: 'scroll', lines: -4 }))
    ws.send(JSON.stringify({ type: 'scroll', lines: 6, col: 51, row: 16 }))
    for (const position of [{ col: 0, row: 1 }, { col: 1, row: 201 }, { col: 501, row: 1 }, { col: 2.5, row: 1 }, { col: 1 }, { row: 1 }]) {
      ws.send(JSON.stringify({ type: 'scroll', lines: -4, ...position }))
    }
    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 36 }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const connectedGraph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: Array<{ id: string; status: string }> }
    assert.equal(connectedGraph.sessions.find((item) => item.id === session.id)?.status, 'running')
    ws.close()
    await new Promise((resolve) => ws.once('close', resolve))
    await eventually(() => ptyRecord.kills.length === 1)

    assert.deepEqual(ptyRecord.writes, ['pwd\r'])
    assert.deepEqual(ptyRecord.scrolls, [-4, 6])
    assert.deepEqual(ptyRecord.scrollPositions, [undefined, { col: 51, row: 16 }])
    assert.deepEqual(ptyRecord.starts, [])
    assert.deepEqual(ptyRecord.resizes, [])
    assert.equal(ptyRecord.kills.length, 1)
    assert.equal(tmux.stopped.length, 0)
    assert.equal(server.store.getSession(session.id)?.status, 'detached')

    const reopened = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach`, {
      headers: { cookie, origin: base },
    })
    await new Promise<void>((resolve, reject) => {
      reopened.once('open', resolve)
      reopened.once('error', reject)
    })
    reopened.close()
    await new Promise((resolve) => reopened.once('close', resolve))
    await eventually(() => ptyRecord.kills.length === 2)
    assert.equal(ptyRecord.kills.length, 2)
    assert.equal(tmux.stopped.length, 0)

    tmux.live.clear()
    const workspace = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } })
    const graph = await workspace.json() as { sessions: Array<{ id: string; status: string }> }
    assert.equal(graph.sessions.find((item) => item.id === session.id)?.status, 'stopped')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('submitting terminal input clears needs-input immediately without treating drafts as answers', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-input-status-')))
  const tmux = fakeTmux()
  const record = { writes: [] as string[], resizes: [] as number[][], kills: [] as number[] }
  const server = createMuxMapServer({ databasePath: ':memory:', allowedRoots: [root], platform: 'linux', token: 'test-token', tmux, ptyFactory: fakePtyFactory(record) })
  let ws: WebSocket | undefined
  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = server.store.createNode('default', { parentId: 'workspace', title: 'Answer a question', type: 'terminal', repoPath: root })
    const { session } = await fetch(`${base}/api/nodes/${node.id}/session`, { method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }) }).then(response => response.json()) as { session: TerminalSession }
    const waiting = { kind: 'codex' as const, state: 'needs_input' as const, since: '2026-08-07T10:00:00.000Z', externalSessionId: 'keep-session-binding' }
    server.store.upsertAgentActivity(session.runtimeName, waiting)
    const messages: Array<{ type: string; agent?: TerminalSession['agent'] }> = []
    ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach`, { headers })
    ws.on('message', data => messages.push(JSON.parse(data.toString())))
    await new Promise<void>((resolve, reject) => { ws!.once('open', resolve); ws!.once('error', reject) })
    const input = async (data: string) => {
      const count = record.writes.length
      ws!.send(JSON.stringify({ type: 'input', data }))
      await eventually(() => record.writes.length > count)
    }
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.state, 'needs_input', 'opening is not an answer')
    for (const draft of ['yes', '\u001b[B', '\u001b[200~first\nsecond\u001b[201~', '\u001b\r']) {
      await input(draft)
      assert.equal(server.store.getAgentActivity(session.runtimeName)?.state, 'needs_input')
    }
    await input('\r')
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.state, 'working')
    await eventually(() => messages.some(message => message.type === 'agent'))
    assert.equal(messages.find(message => message.type === 'agent')?.agent?.state, 'working')
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.externalSessionId, waiting.externalSessionId)
    const events = server.store.listAgentEvents(session.runtimeName)
    assert.equal(events[0].eventName, 'terminal_input_submitted')
    assert.deepEqual(events[0].payload, { type: 'terminal_input_submitted' }, 'answers are not copied into status events')
    await input('\r')
    assert.equal(server.store.listAgentEvents(session.runtimeName).length, events.length, 'extra Enter does not duplicate the transition')
    const graph = await fetch(`${base}/api/workspaces/default`, { headers }).then(response => response.json()) as { sessions: TerminalSession[] }
    assert.equal(graph.sessions.find(item => item.id === session.id)?.agent?.state, 'working')
    server.store.upsertAgentActivity(session.runtimeName, waiting)
    await input('\n')
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.state, 'working', 'a later question can be answered independently')
    server.store.upsertAgentActivity(session.runtimeName, { ...waiting, state: 'completed' })
    await input('\r')
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.state, 'completed', 'only needs-input uses the fallback')
  } finally {
    ws?.terminate()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('websocket attaches at the current pane size and resizes after first output', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-ws-resize-')))
  const tmux = fakeTmux()
  const ptyRecord = { writes: [] as string[], resizes: [] as number[][], kills: [] as number[], starts: [] as number[][], autoReady: false, emitData: undefined as ((data: string) => void) | undefined }
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory(ptyRecord),
    outputFlushIntervalMs: 1,
    initialResizeDelayMs: 5,
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Heavy Claude', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const { session } = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: { id: string } }

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach?cols=84&rows=27`, {
      headers: { cookie, origin: base },
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })

    assert.deepEqual(ptyRecord.starts, [])
    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 36 }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(ptyRecord.resizes, [])

    ptyRecord.emitData?.('buffered screen')
    await eventually(() => ptyRecord.resizes.length === 1)
    assert.deepEqual(ptyRecord.resizes, [[120, 36]])

    ws.close()
    await new Promise((resolve) => ws.once('close', resolve))
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('dead pty resize errors from the deferred initial resize do not crash the server', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-ws-dead-resize-')))
  const tmux = fakeTmux()
  let emitData: ((data: string) => void) | undefined
  const warnings: string[] = []
  const originalWarn = console.warn
  console.warn = (message?: unknown, ...optional: unknown[]) => {
    warnings.push(String(message))
    if (optional.length) warnings.push(optional.map(String).join(' '))
  }
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    outputFlushIntervalMs: 1,
    initialResizeDelayMs: 1,
    ptyFactory: () => ({
      onData(listener) { emitData = listener },
      onExit() {},
      write() {},
      scroll() {},
      resize() {
        const error = new Error('ioctl(2) failed, EBADF')
        ;(error as NodeJS.ErrnoException).code = 'EBADF'
        throw error
      },
      kill() {},
    }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Fragile shell', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const { session } = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach?cols=84&rows=27`, { headers: { cookie, origin: base } })
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    emitData?.('buffered screen')
    await eventually(() => warnings.some((message) => message.includes('EBADF')))

    const workspace = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } })
    assert.equal(workspace.status, 200)
    ws.close()
    await new Promise((resolve) => ws.once('close', resolve))
  } finally {
    console.warn = originalWarn
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stopped node session API can start a new runtime instead of resuming the old one', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-api-start-new-')))
  const tmux = fakeTmux()
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Switch agent', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const attached = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }
    await fetch(`${base}/api/sessions/${attached.session.id}/stop`, { method: 'POST', headers, body: '{}' })

    const fresh = await fetch(`${base}/api/nodes/${node.id}/session/new`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }

    assert.equal(fresh.session.id, attached.session.id)
    assert.equal(fresh.session.status, 'running')
    assert.notEqual(fresh.session.runtimeName, attached.session.runtimeName)
    assert.equal(tmux.live.has(attached.session.runtimeName), false)
    assert.equal(tmux.live.has(fresh.session.runtimeName), true)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('session API can suspend runtimes and auto suspend oldest quiet sessions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-api-suspend-')))
  const tmux = fakeTmux()
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const createNode = async (title: string) => fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title, type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as Promise<{ id: string }>
    const attach = async (nodeId: string) => fetch(`${base}/api/nodes/${nodeId}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as Promise<{ session: TerminalSession }>

    const firstNode = await createNode('Manual suspend')
    const first = await attach(firstNode.id)
    const suspended = await fetch(`${base}/api/sessions/${first.session.id}/suspend`, { method: 'POST', headers, body: '{}' }).then((response) => response.json()) as { session: TerminalSession }
    assert.equal(suspended.session.status, 'suspended')
    assert.equal(tmux.live.has(first.session.runtimeName), false)

    const resumed = await attach(firstNode.id)
    assert.equal(resumed.session.runtimeName, first.session.runtimeName)
    assert.equal(resumed.session.status, 'running')

    const secondNode = await createNode('Auto suspend oldest')
    const thirdNode = await createNode('Auto keep current')
    const second = await attach(secondNode.id)
    const third = await attach(thirdNode.id)
    server.store.updateSessionActivity(first.session.id, '2026-08-07T10:00:00.000Z')
    server.store.updateSessionActivity(second.session.id, '2026-08-07T10:01:00.000Z')
    server.store.updateSessionActivity(third.session.id, '2026-08-07T10:02:00.000Z')

    const auto = await fetch(`${base}/api/sessions/auto-suspend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ maxActive: 1, keepSessionId: third.session.id }),
    }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.deepEqual(auto.sessions.map((session) => session.runtimeName), [first.session.runtimeName, second.session.runtimeName])
    const graph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.equal(graph.sessions.find((session) => session.id === first.session.id)?.status, 'suspended')
    assert.equal(graph.sessions.find((session) => session.id === second.session.id)?.status, 'suspended')
    assert.equal(graph.sessions.find((session) => session.id === third.session.id)?.status, 'detached')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('terminal input and output both advance persisted last activity', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-terminal-activity-')))
  const tmux = fakeTmux()
  const ptyRecord = { writes: [] as string[], resizes: [] as number[][], kills: [] as number[], emitData: undefined as ((data: string) => void) | undefined }
  let serverClosed = false
  const server = createMuxMapServer({
    databasePath: ':memory:', allowedRoots: [root], platform: 'linux', token: 'test-token', tmux,
    ptyFactory: fakePtyFactory(ptyRecord), activityWriteIntervalMs: 0,
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Activity shell', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const session = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }
    const initial = Date.parse(session.session.lastActivityAt ?? session.session.lastAttachedAt ?? session.session.createdAt)
    await new Promise((resolve) => setTimeout(resolve, 5))

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.session.id}/attach`, { headers: { cookie, origin: base } })
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    await eventually(() => Date.parse(server.store.getSession(session.session.id)?.lastActivityAt ?? '') > initial)
    const outputAt = Date.parse(server.store.getSession(session.session.id)?.lastActivityAt ?? '')

    await new Promise((resolve) => setTimeout(resolve, 5))
    ws.send(JSON.stringify({ type: 'input', data: 'echo hello\r' }))
    await eventually(() => Date.parse(server.store.getSession(session.session.id)?.lastActivityAt ?? '') > outputAt)
    ws.close()
    await new Promise((resolve) => ws.once('close', resolve))
    await server.close()
    serverClosed = true
    assert.doesNotThrow(() => ptyRecord.emitData?.('late terminal output'))
  } finally {
    if (!serverClosed) await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('websocket terminal output is batched before reaching the browser', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-output-batch-')))
  const tmux = fakeTmux()
  let emitData: ((data: string) => void) | undefined
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    outputFlushIntervalMs: 20,
    ptyFactory: () => ({
      onData(listener) { emitData = listener },
      onExit() {},
      write() {},
      scroll() {},
      resize() {},
      kill() {},
    }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')?.split(';')[0] ?? ''
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Batched shell', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const { session } = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach`, { headers: { cookie, origin: base } })
    const outputs: string[] = []
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string; data?: string }
      if (message.type === 'output') outputs.push(message.data ?? '')
    })
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    emitData?.('a')
    emitData?.('b')
    emitData?.('c')
    await eventually(() => outputs.length === 1)
    assert.deepEqual(outputs, ['abc'])
    ws.close()
    await new Promise((resolve) => ws.once('close', resolve))
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a PTY launch failure closes only the terminal connection and keeps the API alive', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-pty-failure-')))
  const tmux = fakeTmux()
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: () => { throw new Error('posix_spawnp failed') },
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const nodeResponse = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Broken shell', type: 'terminal', repoPath: root }),
    })
    const node = await nodeResponse.json() as { id: string }
    const sessionResponse = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    })
    const { session } = await sessionResponse.json() as { session: { id: string } }

    const webSocket = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${session.id}/attach`, {
      headers: { cookie, origin: base },
    })
    const closed = new Promise<number>((resolve) => webSocket.once('close', resolve))
    await closed

    const workspace = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } })
    assert.equal(workspace.status, 200)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the real node-pty adapter attaches to tmux and streams shell output', {
  skip: process.platform === 'darwin' && process.env.CI
    ? 'GitHub macOS runners cannot allocate a node-pty Unix PTY reliably; run this on a local Mac for real tmux coverage.'
    : spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-real-pty-')))
  const runtimeName = `muxmap-test-${process.pid}-${Date.now()}`
  const inheritedTmux = process.env.TMUX
  process.env.TMUX = '/tmp/map-services.sock,1,0'

  const session: TerminalSession = {
    id: `sess_${runtimeName}`,
    workspaceId: 'default',
    nodeId: 'test-node',
    name: `tmux:default:${runtimeName}`,
    runtimeName,
    backend: 'tmux',
    cwd: root,
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  let pty: ReturnType<typeof defaultPtyFactory> | undefined

  try {
    realTmux.create(runtimeName, root)
    assert.equal(spawnSync('tmux', ['-L', 'default', 'has-session', '-t', runtimeName]).status, 0)
    const activePty = defaultPtyFactory(session)
    pty = activePty
    const mouse = spawnSync('tmux', ['-L', 'default', 'show-options', '-v', '-t', runtimeName, 'mouse'], { encoding: 'utf8' })
    assert.equal(mouse.stdout.trim(), 'on', 'browser terminals need tmux copy-mode scrolling')
    const marker = '__MUXMAP_REAL_PTY_OK__'
    const output = await new Promise<string>((resolve, reject) => {
      let received = ''
      const timeout = setTimeout(() => reject(new Error(`Timed out waiting for real PTY output: ${received}`)), 3000)
      activePty.onData((data) => {
        received += data
        if (received.split(marker).length > 2) {
          clearTimeout(timeout)
          resolve(received)
        }
      })
      activePty.write(`for i in {1..40}; do echo "history-$i"; done; printf '${marker}\\n'\r`)
    })
    assert.match(output, /__MUXMAP_REAL_PTY_OK__/)
    activePty.scroll(-3)
    activePty.scroll(-3)
    let scrollPosition = ''
    await eventually(() => {
      scrollPosition = spawnSync('tmux', ['-L', 'default', 'display-message', '-p', '-t', runtimeName, '#{pane_in_mode} #{scroll_position}'], { encoding: 'utf8' }).stdout.trim()
      return scrollPosition.startsWith('1 ')
    })
    assert.match(scrollPosition, /^1 /, 'scrolling must enter tmux history mode')
  } finally {
    if (inheritedTmux === undefined) delete process.env.TMUX
    else process.env.TMUX = inheritedTmux
    pty?.kill()
    if (realTmux.exists(runtimeName)) realTmux.stop(runtimeName)
    rmSync(root, { recursive: true, force: true })
  }
})

test('tmux PTY fallback shell command safely quotes executable and args', () => {
  assert.equal(
    tmuxPtyFallbackCommand('/opt/homebrew/bin/tmux', ['-L', 'default', 'attach-session', '-t', "muxmap-default-jane's-task"]),
    `exec '/opt/homebrew/bin/tmux' '-L' 'default' 'attach-session' '-t' 'muxmap-default-jane'"'"'s-task'`,
  )
})

test('the real node-pty adapter reattaches to Zellij and scrolls pane history', {
  skip: process.platform === 'win32' && process.env.CI
    ? 'Zellij 0.44.3 IPC is not usable in a non-interactive Windows Actions host'
    : spawnSync(zellijExecutable(), ['--version'], { stdio: 'ignore' }).status !== 0,
  timeout: 20_000,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-real-zellij-')))
  const runtimeName = `muxmap-zellij-test-${process.pid}-${Date.now()}`
  const session: TerminalSession = {
    id: `sess_${runtimeName}`,
    workspaceId: 'default',
    nodeId: 'test-zellij-node',
    name: `zellij:default:${runtimeName}`,
    runtimeName,
    backend: 'zellij',
    cwd: root,
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  let pty: ReturnType<typeof defaultPtyFactory> | undefined

  const detach = (activePty: ReturnType<typeof defaultPtyFactory>) => new Promise<void>((resolve) => {
    activePty.onExit(resolve)
    activePty.kill()
  })

  const proveShell = (activePty: ReturnType<typeof defaultPtyFactory>, marker: string) => new Promise<InstanceType<typeof Terminal>>((resolve, reject) => {
    const terminal = new Terminal({ cols: 100, rows: 30, allowProposedApi: true })
    let received = ''
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for Zellij PTY output: ${received}`)), 8000)
    terminal.onData((data) => activePty.write(data))
    activePty.onData((data) => {
      received += data
      terminal.write(data)
      if (received.split(marker).length > 2) {
        clearTimeout(timeout)
        resolve(terminal)
      }
    })
    activePty.write(`echo ${marker}\r`)
  })

  try {
    pty = defaultPtyFactory(session)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await proveShell(pty, '__MUXMAP_ZELLIJ_FIRST__')
    await eventually(() => realZellij.exists(runtimeName), 5000)
    await detach(pty)
    pty = undefined
    await eventually(() => realZellij.exists(runtimeName), 5000)

    pty = defaultPtyFactory(session, { cols: 100, rows: 30 })
    const terminal = await proveShell(pty, '__MUXMAP_ZELLIJ_REATTACHED__')
    const screen = () => Array.from({ length: terminal.rows }, (_, i) => terminal.buffer.active.getLine(terminal.buffer.active.viewportY + i)?.translateToString(true) ?? '').join('\n')
    pty.write(process.platform === 'win32' ? '1..160 | ForEach-Object { "MUXROW_$_" }\r' : "printf 'MUXROW_%03d\\r\\n' {1..160}\r")
    await eventually(() => screen().includes('MUXROW_160'), 5000)
    pty.scroll(-18, { col: 50, row: 15 })
    await eventually(() => screen().includes('MUXROW_140') && !screen().includes('MUXROW_160'))
    pty.scroll(200, { col: 50, row: 15 })
    await eventually(() => screen().includes('MUXROW_160'))
    pty.scroll(-18)
    await eventually(() => screen().includes('MUXROW_140') && !screen().includes('MUXROW_160'))
  } finally {
    if (pty) await detach(pty)
    if (realZellij.exists(runtimeName)) realZellij.stop(runtimeName)
    await eventually(() => !realZellij.exists(runtimeName), 5000)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  assert.equal(realZellij.exists(runtimeName), false)
})

test('Windows accepts the MuxMap Zellij config', {
  skip: process.platform !== 'win32',
}, () => {
  const config = spawnSync(zellijExecutable(), ['--config', zellijConfigPath(), 'setup', '--check'], { encoding: 'utf8' })
  assert.equal(config.status, 0, config.stderr)
})

test('orphan tmux sessions can be adopted and node deletion explicitly keeps or stops tmux', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-orphan-api-')))
  const tmux = fakeTmux()
  tmux.live.add('muxmap-external-shell')
  tmux.live.add('muxmap-web')
  tmux.live.add('unrelated-shell')
  tmux.panes = () => [
    { runtimeName: 'muxmap-external-shell', paneId: '%1', pid: 900 },
    { runtimeName: 'muxmap-web', paneId: '%2', pid: 1000 },
  ]
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    processReader: () => [
      { pid: 900, ppid: 1, command: 'zsh' },
      { pid: 1000, ppid: 1, command: 'zsh' },
      { pid: 1001, ppid: 1000, command: 'node scripts/dev.mjs' },
      { pid: 1002, ppid: 1001, command: 'node --experimental-strip-types server/index.ts' },
    ],
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }

    const initial = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { orphans: Array<{ backend: string; runtimeName: string }>; selfHosting: Array<{ backend: string; runtimeName: string; role: string }> }
    assert.deepEqual(initial.orphans, [{ backend: 'tmux', runtimeName: 'muxmap-external-shell' }])
    assert.deepEqual(initial.selfHosting, [{ backend: 'tmux', runtimeName: 'muxmap-web', role: 'self_hosting' }])
    const protectedStop = await fetch(`${base}/api/sessions/stop-orphan`, {
      method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', runtimeName: 'muxmap-web' }),
    })
    assert.equal(protectedStop.status, 400)
    assert.equal(tmux.live.has('muxmap-web'), true)

    const adoptNode = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers, body: JSON.stringify({ parentId: 'workspace', title: 'Adopt target', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const adopted = await fetch(`${base}/api/sessions/adopt-orphan`, {
      method: 'POST', headers, body: JSON.stringify({ nodeId: adoptNode.id, backend: 'tmux', runtimeName: 'muxmap-external-shell' }),
    })
    assert.equal(adopted.status, 200)

    const orphanNode = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers, body: JSON.stringify({ parentId: 'workspace', title: 'Keep shell', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const orphanSession = await fetch(`${base}/api/nodes/${orphanNode.id}/session`, {
      method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: { runtimeName: string } }
    const kept = await fetch(`${base}/api/nodes/${orphanNode.id}`, {
      method: 'DELETE', headers, body: JSON.stringify({ stopSession: false }),
    })
    assert.equal(kept.status, 200)
    assert.equal(tmux.live.has(orphanSession.session.runtimeName), true)

    const stopNode = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST', headers, body: JSON.stringify({ parentId: 'workspace', title: 'Stop shell', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const stoppedSession = await fetch(`${base}/api/nodes/${stopNode.id}/session`, {
      method: 'POST', headers, body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: { runtimeName: string } }
    const stopped = await fetch(`${base}/api/nodes/${stopNode.id}`, {
      method: 'DELETE', headers, body: JSON.stringify({ stopSession: true }),
    })
    assert.equal(stopped.status, 200)
    assert.equal(tmux.live.has(stoppedSession.session.runtimeName), false)

    const final = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { orphans: Array<{ runtimeName: string }> }
    assert.equal(final.orphans.some((orphan) => orphan.runtimeName === orphanSession.session.runtimeName), true)
    assert.equal(final.orphans.some((orphan) => orphan.runtimeName === 'unrelated-shell'), false)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('local agent hooks update automatically detected tmux activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-12T10:00:00.000Z') })
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-agent-api-')))
  const tmux = fakeTmux()
  tmux.live.add('muxmap-codex-work')
  tmux.panes = () => [{ runtimeName: 'muxmap-codex-work', paneId: '%7', pid: 700 }]
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    requireBasicAuth: true,
    tmux,
    processReader: () => [
      { pid: 700, ppid: 1, command: 'bash' },
      { pid: 701, ppid: 700, command: 'node /usr/local/bin/codex' },
    ],
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const rejected = await fetch(`${base}/api/agent-events`, {
      method: 'POST', headers: { origin: 'https://attacker.example', 'x-muxmap-hook': '1', 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(rejected.status, 403)

    const event = await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%7', event: { hook_event_name: 'UserPromptSubmit', session_id: '019fd54a-12a9-72c2-8a66-ee62fc1c546e' } }),
    })
    assert.equal(event.status, 202)

    const auth = await fetch(`${base}/api/auth`, {
      headers: { authorization: `Basic ${Buffer.from('muxmap:test-token').toString('base64')}` },
    })
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const graph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as {
      orphans: Array<{ agent?: { kind: string; state: string; since?: string; externalSessionId?: string } }>
    }
    assert.equal(graph.orphans[0].agent?.kind, 'codex')
    assert.equal(graph.orphans[0].agent?.state, 'working')
    assert.equal(graph.orphans[0].agent?.externalSessionId, '019fd54a-12a9-72c2-8a66-ee62fc1c546e')
    assert.ok(graph.orphans[0].agent?.since)

    const completed = await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%7', event: { hook_event_name: 'Stop' } }),
    })
    assert.equal(completed.status, 202)
    const idlePrompt = await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%7', event: { hook_event_name: 'Notification', notification_type: 'idle_prompt' } }),
    })
    assert.equal(idlePrompt.status, 202)
    const lateSubagentStop = await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%7', event: { hook_event_name: 'SubagentStop', agent_id: 'agent-late' } }),
    })
    assert.equal(lateSubagentStop.status, 202)
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: 'workspace', title: 'Agent task', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const adopted = await fetch(`${base}/api/sessions/adopt-orphan`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: node.id, backend: 'tmux', runtimeName: 'muxmap-codex-work' }),
    }).then((response) => response.json()) as { session: TerminalSession }
    const unread = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    const unreadSession = unread.sessions.find((session) => session.id === adopted.session.id)
    assert.equal(unreadSession?.agent?.state, 'completed')
    assert.equal(new Set(unreadSession?.agentEvents?.map((item) => item.createdAt)).size, 1)
    assert.deepEqual(unreadSession?.agentEvents?.map((item) => item.eventName), ['SubagentStop', 'Notification', 'Stop', 'UserPromptSubmit'])
    assert.equal(Object.hasOwn(unreadSession!.agentEvents![0]!, 'payload'), false)
    assert.deepEqual(Object.keys(unreadSession!.agentEvents![0]!).sort(), ['createdAt', 'eventName', 'id', 'state'].sort())

    const acknowledged = await fetch(`${base}/api/sessions/${adopted.session.id}/agent/read`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(acknowledged.status, 200)
    const read = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.equal(read.sessions.find((session) => session.id === adopted.session.id)?.agent?.state, 'read')

    for (const state of ['working', 'delegated', 'standby', 'completed', 'read'] as const) {
      const updated = await fetch(`${base}/api/sessions/${adopted.session.id}/agent/status`, {
        method: 'POST',
        headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ state }),
      }).then((response) => response.json()) as { activity: { state: string } }
      assert.equal(updated.activity.state, state)
    }
    const manuallyRead = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    const manualEvents = manuallyRead.sessions.find((item) => item.id === adopted.session.id)?.agentEvents ?? []
    assert.equal(manualEvents.length, 5)
    assert.equal(manualEvents.every((event) => !Object.hasOwn(event, 'payload')), true)
    assert.deepEqual(manualEvents.slice(0, 3).map((item) => [item.eventName, item.state]), [
      ['manual_status', 'read'],
      ['manual_status', 'completed'],
      ['manual_status', 'standby'],
    ])
    const fullEvents = await fetch(`${base}/api/sessions/${adopted.session.id}/agent-events`, { headers: { cookie } }).then((response) => response.json()) as { events: Array<{ eventName: string; kind?: string; payload?: Record<string, unknown> }> }
    assert.ok(fullEvents.events.length > manualEvents.length)
    assert.equal(fullEvents.events[0]?.eventName, 'manual_status')
    assert.equal(fullEvents.events[0]?.kind, 'codex')
    assert.deepEqual(fullEvents.events[0]?.payload, { type: 'manual_status', state: 'read' })

    await fetch(`${base}/api/sessions/${adopted.session.id}/agent/status`, {
      method: 'POST',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'working' }),
    })
    await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%7', event: { hook_event_name: 'Stop' } }),
    })
    const autoCompleted = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    assert.equal(autoCompleted.sessions.find((item) => item.id === adopted.session.id)?.agent?.state, 'completed')
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex recovery recreates a missing tracked tmux session with codex resume', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-codex-recover-api-')))
  const tmux = fakeTmux()
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const node = await fetch(`${base}/api/workspaces/default/nodes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ parentId: 'workspace', title: 'Recoverable Codex', type: 'terminal', repoPath: root }),
    }).then((response) => response.json()) as { id: string }
    const attached = await fetch(`${base}/api/nodes/${node.id}/session`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ backend: 'tmux', cwd: root }),
    }).then((response) => response.json()) as { session: TerminalSession }
    tmux.panes = () => [{ runtimeName: attached.session.runtimeName, paneId: '%12', pid: 1200 }]
    await fetch(`${base}/api/agent-events`, {
      method: 'POST',
      headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex', tmuxPane: '%12', event: { hook_event_name: 'UserPromptSubmit', session_id: '019fd54a-12a9-72c2-8a66-ee62fc1c546e' } }),
    })
    tmux.live.clear()
    const missingGraph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    const missingSession = missingGraph.sessions.find((item) => item.id === attached.session.id)
    assert.equal(missingSession?.status, 'running')
    assert.equal(missingSession?.agent?.state, 'working')
    assert.equal(missingSession?.runtimeExists, false)
    assert.equal(missingSession?.canRecoverCodex, true)
    assert.equal(missingSession?.canRecoverAgent, true)

    const recovered = await fetch(`${base}/api/sessions/${attached.session.id}/recover-agent`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then((response) => response.json()) as { session: TerminalSession }
    assert.equal(recovered.session.status, 'running')
    assert.deepEqual(tmux.createCommands.at(-1), ['codex', 'resume', '019fd54a-12a9-72c2-8a66-ee62fc1c546e'])
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Kimi hooks bind session details and recover the same conversation after tmux exits', async () => {
  const tmux = fakeTmux()
  const server = createMuxMapServer({ databasePath: ':memory:', allowedRoots: [], platform: 'linux', tmux })
  try {
    const base = `http://127.0.0.1:${(await server.listen(0)).port}`
    const node = server.store.createNode('default', { parentId: 'workspace', title: 'Kimi', type: 'terminal', repoPath: process.cwd() })
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')!.split(';')[0]
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const { session } = await fetch(`${base}/api/nodes/${node.id}/session`, { method: 'POST', headers, body: '{}' }).then(r => r.json()) as { session: TerminalSession }
    tmux.panes = () => [{ runtimeName: session.runtimeName, paneId: '%7', pid: 700 }]
    const event = { hook_event_name: 'Stop', session_id: 'kimi-test', response_text: 'Done.', transcript_path: '/tmp/wire.jsonl' }
    const response = await fetch(`${base}/api/agent-events`, {
      method: 'POST', headers: { 'x-muxmap-hook': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'kimi', tmuxPane: '%7', event }),
    })
    assert.equal(response.status, 202)
    assert.equal(server.store.getAgentActivity(session.runtimeName)?.externalSessionPath, event.transcript_path)
    assert.equal(server.store.listAgentEvents(session.runtimeName)[0].summary, 'Done.')
    tmux.live.clear()
    const recovered = await fetch(`${base}/api/sessions/${session.id}/recover-agent`, { method: 'POST', headers, body: '{}' })
    assert.equal(recovered.status, 200)
    assert.deepEqual(tmux.createCommands.at(-1), ['kimi', '--session', 'kimi-test'])
  } finally {
    await server.close()
  }
})

test('bulk agent recovery resumes only missing active sessions sequentially', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muxmap-bulk-recover-api-')))
  const tmux = fakeTmux()
  const sequence: string[] = []
  const server = createMuxMapServer({
    databasePath: ':memory:',
    allowedRoots: [root],
    platform: 'linux',
    token: 'test-token',
    tmux,
    ptyFactory: fakePtyFactory({ writes: [], resizes: [], kills: [] }),
    recoverAgentsDelayMs: 17,
    recoverAgentsDelay: async (milliseconds) => {
      sequence.push(`delay:${milliseconds}`)
    },
  })

  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const auth = await fetch(`${base}/api/auth`)
    const cookie = auth.headers.get('set-cookie')?.split(';')[0] ?? ''
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const createTrackedSession = async (title: string) => {
      const node = await fetch(`${base}/api/workspaces/default/nodes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ parentId: 'workspace', title, type: 'terminal', repoPath: root }),
      }).then((response) => response.json()) as { id: string }
      const attached = await fetch(`${base}/api/nodes/${node.id}/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ backend: 'tmux', cwd: root }),
      }).then((response) => response.json()) as { session: TerminalSession }
      return attached.session
    }

    const first = await createTrackedSession('Recover first')
    const failing = await createTrackedSession('Recover failing')
    const second = await createTrackedSession('Recover second')
    const stopped = await createTrackedSession('Intentionally stopped')
    const suspended = await createTrackedSession('Intentionally suspended')

    server.store.upsertAgentActivity(first.runtimeName, { kind: 'claude', state: 'working', externalSessionId: 'claude-first' })
    server.store.upsertAgentActivity(failing.runtimeName, { kind: 'codex', state: 'working', externalSessionId: 'codex-failing' })
    server.store.upsertAgentActivity(second.runtimeName, { kind: 'pi', state: 'completed', externalSessionPath: '/tmp/pi-second.jsonl' })
    server.store.upsertAgentActivity(stopped.runtimeName, { kind: 'claude', state: 'completed', externalSessionId: 'claude-stopped' })
    server.store.upsertAgentActivity(suspended.runtimeName, { kind: 'codex', state: 'completed', externalSessionId: 'codex-suspended' })
    server.store.updateSessionStatus(second.id, 'detached')
    await fetch(`${base}/api/sessions/${stopped.id}/stop`, { method: 'POST', headers, body: '{}' })
    await fetch(`${base}/api/sessions/${suspended.id}/suspend`, { method: 'POST', headers, body: '{}' })

    tmux.live.clear()
    const originalCreate = tmux.create.bind(tmux)
    tmux.create = function create(name, cwd, command) {
      sequence.push(`create:${name}:${command?.join(' ') ?? ''}`)
      if (name === failing.runtimeName) throw new Error('resume failed')
      originalCreate(name, cwd, command)
    }

    const missingGraph = await fetch(`${base}/api/workspaces/default`, { headers: { cookie } }).then((response) => response.json()) as { sessions: TerminalSession[] }
    const byId = new Map(missingGraph.sessions.map((session) => [session.id, session]))
    assert.equal(byId.get(first.id)?.status, 'running')
    assert.equal(byId.get(second.id)?.status, 'detached')
    assert.equal(byId.get(stopped.id)?.canRecoverAgent, true)
    assert.equal(byId.get(stopped.id)?.canBulkRecoverAgent, false)
    assert.equal(byId.get(suspended.id)?.canRecoverAgent, true)
    assert.equal(byId.get(suspended.id)?.canBulkRecoverAgent, false)

    const recovered = await fetch(`${base}/api/workspaces/default/recover-agents`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    assert.equal(recovered.status, 200)
    const result = await recovered.json() as { recovered: string[]; failed: Array<{ sessionId: string; error: string }> }
    assert.deepEqual(result.recovered, [first.id, second.id])
    assert.deepEqual(result.failed, [{ sessionId: failing.id, error: 'resume failed' }])
    assert.deepEqual(sequence, [
      `create:${first.runtimeName}:claude --resume claude-first`,
      'delay:17',
      `create:${failing.runtimeName}:codex resume codex-failing`,
      'delay:17',
      `create:${second.runtimeName}:pi --session /tmp/pi-second.jsonl`,
    ])
    assert.equal(tmux.live.has(stopped.runtimeName), false)
    assert.equal(tmux.live.has(suspended.runtimeName), false)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('workspace stays usable between stopping and recreating a terminal during a batch restart', async () => {
  const tmux = fakeTmux()
  let resume = () => {}
  let creating = false
  tmux.createAsync = async (name) => {
    creating = true
    await new Promise<void>((resolve) => { resume = resolve })
    tmux.live.add(name)
  }
  tmux.stopAsync = async (name) => { tmux.live.delete(name) }
  const server = createMuxMapServer({
    databasePath: ':memory:', allowedRoots: [process.cwd()], tmux, platform: 'linux',
    processReaderAsync: async () => [], recoverAgentsDelayMs: 0,
  })
  try {
    const { port } = await server.listen(0)
    const base = `http://127.0.0.1:${port}`
    const cookie = (await fetch(base + '/api/auth')).headers.get('set-cookie')!.split(';')[0]
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const post = (path: string) => fetch(base + path, { method: 'POST', headers, body: '{}' })
    for (const title of ['First', 'Second']) {
      const node = server.store.createNode('default', { title, type: 'terminal', parentId: 'workspace', repoPath: process.cwd() })
      assert.equal((await post(`/api/nodes/${node.id}/session`)).status, 201)
    }
    const [first, second] = server.store.listSessions()
    const batch = post('/api/workspaces/default/restart-sessions')
    await eventually(() => creating)
    assert.equal(tmux.live.has(first.runtimeName), false)
    assert.equal((await post(`/api/sessions/${first.id}/stop`)).status, 400)
    assert.equal((await post(`/api/sessions/${second.id}/stop`)).status, 200)
    const graph = await fetch(base + '/api/workspaces/default', { headers }).then((response) => response.json())
    assert.equal(graph.restartProgress.total, 2)
    assert.equal(graph.sessions[0].runtimeExists, true)
    assert.notEqual(graph.sessions[0].status, 'stopped')
    assert.equal(graph.sessions[1].status, 'stopped')
    resume()
    assert.deepEqual((await (await batch).json()).restarted, [first.id])
    assert.deepEqual([...tmux.live], [first.runtimeName])
  } finally {
    resume()
    await server.close()
  }
})

test('restart APIs replace runtimes and browser attachments while preserving idle times', async () => {
  const tmux = fakeTmux()
  const ptyRecord = { writes: [] as string[], resizes: [] as number[][], kills: [] as number[], emitData: undefined as ((data: string) => void) | undefined }
  const sequence: string[] = []
  const root = process.cwd()
  const server = createMuxMapServer({ databasePath: ':memory:', allowedRoots: [root], platform: 'linux', token: 'test-token', tmux,
    processReader: () => [{ pid: 1000, ppid: 1, command: 'zsh' }, { pid: 1001, ppid: 1000, command: 'node --experimental-strip-types server/index.ts' }],
    ptyFactory: fakePtyFactory(ptyRecord), activityWriteIntervalMs: 0, recoverAgentsDelayMs: 1,
    recoverAgentsDelay: async () => { sequence.push('delay') },
  })
  const sockets: WebSocket[] = []
  try {
    const address = await server.listen(0)
    const base = `http://127.0.0.1:${address.port}`
    const cookie = (await fetch(`${base}/api/auth`)).headers.get('set-cookie')!.split(';')[0]
    const headers = { cookie, origin: base, 'content-type': 'application/json' }
    const post = (path: string) => fetch(base + path, { method: 'POST', headers, body: '{}' })
    const create = async (title: string) => {
      const node = server.store.createNode('default', { parentId: 'workspace', title, type: 'terminal', repoPath: root })
      const response = await post(`/api/nodes/${node.id}/session`)
      assert.equal(response.status, 201)
      return (await response.json() as { session: TerminalSession }).session
    }
    const first = await create('Restart agent')
    const shell = await create('Restart shell')
    const missingId = await create('Missing resume metadata')
    const failing = await create('Failing restart')
    const stopped = await create('Stopped')
    const suspended = await create('Suspended')
    const archived = await create('Archived')
    const host = await create('Host')
    const missing = await create('Missing runtime')
    await post(`/api/sessions/${stopped.id}/stop`)
    await post(`/api/sessions/${suspended.id}/suspend`)
    server.store.archiveNode(archived.nodeId)
    tmux.live.delete(missing.runtimeName)
    tmux.live.add('muxmap-orphan')
    tmux.panes = () => [{ runtimeName: host.runtimeName, paneId: '%host', pid: 1000 }, { runtimeName: first.runtimeName, paneId: '%agent', pid: 2000 }]
    server.store.upsertAgentActivity(first.runtimeName, { kind: 'codex', state: 'read', externalSessionId: 'resume-thread' })
    server.store.upsertAgentActivity(missingId.runtimeName, { kind: 'codex', state: 'read' })
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/sessions/${first.id}/attach`, { headers: { cookie, origin: base } })
      sockets.push(ws)
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
      return ws
    }
    const socket = await connect()
    const oldOutput = ptyRecord.emitData!
    const old = '2026-08-01T00:00:00.000Z'
    for (const item of [first, shell, failing]) server.store.upsertSession({ ...item, lastActivityAt: old, lastAttachedAt: old })
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
    const restarted = await post(`/api/sessions/${first.id}/restart`)
    assert.equal(restarted.status, 200)
    assert.deepEqual(await closed, { code: 1012, reason: 'Session restarted' })
    assert.ok(ptyRecord.kills.length > 0)
    assert.deepEqual(tmux.createCommands.at(-1), ['codex', 'resume', 'resume-thread'])
    assert.equal(server.store.getSession(first.id)?.lastActivityAt, old)
    assert.equal(server.store.getSession(first.id)?.lastAttachedAt, old)
    const fresh = await connect()
    oldOutput('stale output from a retired PTY')
    ptyRecord.emitData!('startup repaint\x1b[6n')
    fresh.send(JSON.stringify({ type: 'input', data: '\x1b[1;1R' }))
    await eventually(() => ptyRecord.writes.includes('\x1b[1;1R'))
    assert.equal(server.store.getSession(first.id)?.lastActivityAt, old, 'repaint and terminal replies do not refresh idle time')
    fresh.send(JSON.stringify({ type: 'input', data: '\r' }))
    await eventually(() => server.store.getSession(first.id)?.lastActivityAt !== old)
    assert.equal((await post(`/api/sessions/${host.id}/restart`)).status, 400)
    assert.equal(tmux.live.has(host.runtimeName), true)
    assert.equal((await post('/api/sessions/not-found/restart')).status, 404)
    assert.equal((await post(`/api/sessions/${stopped.id}/restart`)).status, 400)
    const createOriginal = tmux.create.bind(tmux)
    tmux.create = (name, cwd, command) => {
      sequence.push(`create:${name}`)
      if (name === failing.runtimeName) throw new Error('fixture resume failed')
      createOriginal(name, cwd, command)
    }
    const stopOriginal = tmux.stop.bind(tmux)
    tmux.stop = (name) => { sequence.push(`stop:${name}`); stopOriginal(name) }
    const response = await post('/api/workspaces/default/restart-sessions')
    assert.equal(response.status, 200)
    const result = await response.json() as { restarted: string[]; failed: Array<{ sessionId: string; error: string }> }
    assert.deepEqual(new Set(result.restarted), new Set([first.id, shell.id]))
    assert.deepEqual(new Set(result.failed.map((item) => item.sessionId)), new Set([missingId.id, failing.id]))
    assert.match(result.failed.find((item) => item.sessionId === failing.id)!.error, /fixture resume failed/)
    assert.equal(sequence.filter((step) => step === 'delay').length, 3)
    for (const item of [first, shell, failing]) assert.equal(sequence.indexOf(`create:${item.runtimeName}`), sequence.indexOf(`stop:${item.runtimeName}`) + 1)
    assert.equal(server.store.getSession(shell.id)?.lastActivityAt, old)
    assert.equal(server.store.getSession(failing.id)?.status, 'stopped')
    assert.equal(server.store.getAgentActivity(first.runtimeName)?.externalSessionId, 'resume-thread')
    for (const item of [stopped, suspended, archived, host, missing, missingId]) assert.ok(!sequence.includes(`stop:${item.runtimeName}`))
    assert.equal(tmux.live.has('muxmap-orphan'), true)
    assert.equal(tmux.live.has(missingId.runtimeName), true)
  } finally {
    for (const socket of sockets) socket.close()
    await server.close()
  }
})

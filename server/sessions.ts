import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import type { AgentActivity, AgentKind, TerminalBackend, TerminalSession } from '../src/model.ts'
import type { WorkspaceStore } from './store.ts'
import { agentActivityFromEvent, agentEventSubmitsInput, detectAgentKind, detectMuxMapHost, indexProcesses, readProcesses, readProcessesAsync, shouldPreserveAgentState, type ProcessInfo } from './agents.ts'
import { platformLabel, terminalBackendsForPlatform, type RuntimePlatform } from '../src/settings.ts'
import { canAcknowledgeAgentOnOpen } from '../src/agentStaleness.ts'

export type MultiplexerPane = { runtimeName: string; paneId: string; pid: number }

export type MultiplexerAdapter = {
  backend: TerminalBackend
  exists(name: string): boolean
  list(): string[]
  listAsync?(): Promise<string[]>
  create(name: string, cwd: string, command?: string[], sessionEnv?: Record<string, string>): void
  createAsync?(name: string, cwd: string, command?: string[], sessionEnv?: Record<string, string>): Promise<void>
  stop(name: string): void
  stopAsync?(name: string): Promise<void>
  currentWorkingDirectoryAsync?(name: string): Promise<string | undefined>
  currentWorkingDirectory?(name: string): string | undefined
  panes?(): MultiplexerPane[]
  panesAsync?(): Promise<MultiplexerPane[]>
}

export type TmuxAdapter = Omit<MultiplexerAdapter, 'backend'> & { backend?: 'tmux' }
export type MultiplexerAdapters = Partial<Record<TerminalBackend, MultiplexerAdapter>>
export type AgentLocator = { backend: 'tmux'; paneId: string } | { backend: 'zellij'; runtimeName: string; paneId?: string }
export type RuntimeDiscoverySnapshot = {
  inventory: Map<string, AgentKind>
  selfHosting: Set<string>
  live: Map<TerminalBackend, Set<string>>
}

export function createShortTtlCache<T>(load: () => T, ttlMs: number, clock: () => number = () => Date.now()) {
  let cached: { value: T; expiresAt: number } | undefined
  return {
    get() {
      const now = clock()
      if (cached && now < cached.expiresAt) return cached.value
      const value = load()
      cached = { value, expiresAt: now + ttlMs }
      return value
    },
    peek() {
      return cached?.value
    },
    invalidate() {
      cached = undefined
    },
  }
}

export function createStaleWhileRevalidateCache<T>(load: () => Promise<T>, initialValue: T, ttlMs: number, clock: () => number = () => Date.now()) {
  let cached = { value: initialValue, expiresAt: 0 }
  let inFlight: Promise<T> | undefined
  let revision = 0

  const refresh = () => {
    if (inFlight) return inFlight
    inFlight = Promise.resolve()
      .then(async () => {
        for (;;) {
          const startedAtRevision = revision
          const value = await load()
          // A terminal may be created or stopped while discovery is awaiting subprocesses.
          if (startedAtRevision !== revision) continue
          cached = { value, expiresAt: clock() + ttlMs }
          return value
        }
      })
      .finally(() => {
        inFlight = undefined
      })
    return inFlight
  }

  const triggerRefresh = () => {
    void refresh().catch(() => {
      // Keep serving the last completed snapshot if discovery fails.
    })
  }

  return {
    get() {
      if (clock() >= cached.expiresAt) triggerRefresh()
      return cached.value
    },
    peekFresh() {
      return clock() < cached.expiresAt ? cached.value : undefined
    },
    peek() {
      return cached.value
    },
    refresh,
    invalidate() {
      revision++
      cached = { ...cached, expiresAt: 0 }
    },
    inFlight() {
      return inFlight
    },
  }
}

export function defaultTerminalBackend(platform: RuntimePlatform = process.platform): TerminalBackend {
  return platform === 'win32' ? 'zellij' : 'tmux'
}

export function defaultTmuxEnv() {
  const env = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.TMUX_TMPDIR
  return env
}

function executableFromPath(binary: string, pathValue = process.env.PATH ?? '') {
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, binary)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Keep searching PATH.
    }
  }
}

export function tmuxExecutable(platform = process.platform, env = process.env) {
  const configured = env.MUXMAP_TMUX_BIN?.trim()
  if (configured) return configured
  if (platform === 'win32') return 'tmux'
  return executableFromPath('tmux', env.PATH) ?? 'tmux'
}

export function defaultZellijEnv() {
  const env = { ...process.env }
  delete env.ZELLIJ
  delete env.ZELLIJ_SESSION_NAME
  delete env.ZELLIJ_PANE_ID
  return env
}

export const defaultTmuxArgs = (...args: string[]) => ['-L', 'default', ...args]

export function tmuxNewSessionArgs(name: string, cwd: string, command?: string[], sessionEnv: Record<string, string> = {}) {
  const envArgs = Object.entries(sessionEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`])
  return defaultTmuxArgs('new-session', '-d', '-s', name, '-c', cwd, ...envArgs, ...(command ?? []))
}

function spawnText(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; timeout?: number } = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => resolve({ status: 1, stdout, stderr: error.message }))
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

function parseTmuxPanes(output: string) {
  return output.trim().split('\n').filter(Boolean).flatMap((line) => {
    const [runtimeName, paneId, pid] = line.split('\t')
    return runtimeName && paneId && Number(pid) ? [{ runtimeName, paneId, pid: Number(pid) }] : []
  })
}

export const realTmux: MultiplexerAdapter = {
  backend: 'tmux',
  exists(name) {
    return spawnSync(tmuxExecutable(), defaultTmuxArgs('has-session', '-t', name), { env: defaultTmuxEnv(), stdio: 'ignore' }).status === 0
  },
  list() {
    const result = spawnSync(tmuxExecutable(), defaultTmuxArgs('list-sessions', '-F', '#S'), { encoding: 'utf8', env: defaultTmuxEnv() })
    return result.status === 0 ? result.stdout.trim().split('\n').filter(Boolean) : []
  },
  async listAsync() {
    const result = await spawnText(tmuxExecutable(), defaultTmuxArgs('list-sessions', '-F', '#S'), { env: defaultTmuxEnv() })
    return result.status === 0 ? result.stdout.trim().split('\n').filter(Boolean) : []
  },
  create(name, cwd, command, sessionEnv) {
    const result = spawnSync(tmuxExecutable(), tmuxNewSessionArgs(name, cwd, command, sessionEnv), { encoding: 'utf8', env: defaultTmuxEnv() })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to create tmux session')
  },
  async createAsync(name, cwd, command, sessionEnv) {
    const result = await spawnText(tmuxExecutable(), tmuxNewSessionArgs(name, cwd, command, sessionEnv), { env: defaultTmuxEnv(), timeout: 15000 })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to create tmux session')
  },
  async stopAsync(name) {
    const result = await spawnText(tmuxExecutable(), defaultTmuxArgs('kill-session', '-t', `=${name}`), { env: defaultTmuxEnv(), timeout: 15000 })
    if (result.status !== 0 && !/can't find session:|no server running|error connecting to .*No such file/.test(result.stderr)) {
      throw new Error(result.stderr.trim() || 'Unable to stop tmux session')
    }
  },
  async currentWorkingDirectoryAsync(name) {
    const result = await spawnText(tmuxExecutable(), defaultTmuxArgs('display-message', '-p', '-t', `=${name}:`, '#{pane_current_path}'), { env: defaultTmuxEnv(), timeout: 5000 })
    return result.status === 0 ? result.stdout.trim() || undefined : undefined
  },
  stop(name) {
    const result = spawnSync(tmuxExecutable(), defaultTmuxArgs('kill-session', '-t', `=${name}`), { encoding: 'utf8', env: defaultTmuxEnv() })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to stop tmux session')
  },
  currentWorkingDirectory(name) {
    const result = spawnSync(tmuxExecutable(), defaultTmuxArgs('display-message', '-p', '-t', name, '#{pane_current_path}'), { encoding: 'utf8', env: defaultTmuxEnv() })
    return result.status === 0 ? result.stdout.trim() || undefined : undefined
  },
  panes() {
    const result = spawnSync(tmuxExecutable(), defaultTmuxArgs('list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}'), { encoding: 'utf8', env: defaultTmuxEnv() })
    if (result.status !== 0) return []
    return parseTmuxPanes(result.stdout)
  },
  async panesAsync() {
    const result = await spawnText(tmuxExecutable(), defaultTmuxArgs('list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}'), { env: defaultTmuxEnv() })
    return result.status === 0 ? parseTmuxPanes(result.stdout) : []
  },
}

export function zellijExecutable(platform = process.platform) {
  return process.env.MUXMAP_ZELLIJ_BIN || (platform === 'win32' ? 'zellij.exe' : 'zellij')
}

const zellijConfig = fileURLToPath(new URL('./zellij.kdl', import.meta.url))
const zellijWindowsConfig = fileURLToPath(new URL('./zellij-windows.kdl', import.meta.url))

export function zellijConfigPath(platform = process.platform) {
  return platform === 'win32' ? zellijWindowsConfig : zellijConfig
}

export function parseZellijSessions(output: string) {
  return output.split(/\r?\n/).map((name) => name.trim()).filter(Boolean)
}

function windowsZellijSessions() {
  try {
    const root = process.env.ZELLIJ_SOCKET_DIR ?? join(tmpdir(), 'zellij')
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('contract_version_'))
      .flatMap((contract) => readdirSync(join(root, contract.name), { withFileTypes: true })
        .filter((entry) => {
          if (!entry.isFile()) return false
          try { process.kill(Number(readFileSync(join(root, contract.name, entry.name), 'utf8').trim()), 0); return true } catch { return false }
        })
        .map((entry) => entry.name))
  } catch {
    return []
  }
}

export const realZellij: MultiplexerAdapter = {
  backend: 'zellij',
  exists(name) {
    return this.list().includes(name)
  },
  list() {
    if (process.platform === 'win32') return windowsZellijSessions()
    const result = spawnSync(zellijExecutable(), ['list-sessions', '--short', '--no-formatting'], { encoding: 'utf8', env: defaultZellijEnv() })
    return result.status === 0 ? parseZellijSessions(result.stdout) : []
  },
  async listAsync() {
    if (process.platform === 'win32') return windowsZellijSessions()
    const result = await spawnText(zellijExecutable(), ['list-sessions', '--short', '--no-formatting'], { env: defaultZellijEnv() })
    return result.status === 0 ? parseZellijSessions(result.stdout) : []
  },
  create(name, cwd) {
    // Zellij has no portable per-session environment flag equivalent to tmux new-session -e.
    const args = process.platform === 'win32'
      ? ['--version']
      : ['--config', zellijConfigPath(), 'attach', '--create-background', name]
    const result = spawnSync(zellijExecutable(), args, { cwd, encoding: 'utf8', env: defaultZellijEnv() })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to create Zellij session. Install Zellij 0.44.3 or newer.')
    if (process.platform !== 'win32' && !this.exists(name)) throw new Error('Zellij reported success but the session did not start')
  },
  async stopAsync(name) {
    const result = await spawnText(zellijExecutable(), ['kill-session', name], { env: defaultZellijEnv(), timeout: 15000 })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to stop Zellij session')
  },
  stop(name) {
    const result = spawnSync(zellijExecutable(), ['kill-session', name], { encoding: 'utf8', env: defaultZellijEnv() })
    if (result.status !== 0) throw new Error(result.stderr.trim() || 'Unable to stop Zellij session')
  },
}

function expandHome(path: string) {
  return path === '~' ? homedir() : path.startsWith(`~${sep}`) ? join(homedir(), path.slice(2)) : path
}

function safePath(path: string | undefined, roots: string[]) {
  const candidate = realpathSync(resolve(expandHome(path ?? roots[0] ?? process.cwd())))
  const allowed = roots.length === 0 || roots.some((root) => {
    const resolvedRoot = realpathSync(isAbsolute(root) ? root : resolve(root))
    const child = relative(resolvedRoot, candidate)
    return child === '' || (!child.startsWith('..') && !isAbsolute(child))
  })
  if (!allowed) throw new Error('Terminal path is outside allowed repository roots')
  if (!statSync(candidate).isDirectory()) throw new Error('Terminal path must be a directory')
  return candidate
}

function safeSessionLabel(label: string) {
  return label.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'shell'
}

function sessionNames(backend: TerminalBackend, workspaceId: string, label: string) {
  const safeLabel = safeSessionLabel(label)
  return {
    name: `${backend}:${workspaceId}:${safeLabel}`,
    runtimeName: backend === 'tmux' ? `muxmap-${workspaceId}-${safeLabel}` : `muxmap-zellij-${workspaceId}-${safeLabel}`,
  }
}

export function agentResumeCommand(activity: AgentActivity) {
  if (activity.kind === 'codex' && activity.externalSessionId) return ['codex', 'resume', activity.externalSessionId]
  if (activity.kind === 'claude' && activity.externalSessionId) return ['claude', '--resume', activity.externalSessionId]
  if (activity.kind === 'kimi' && activity.externalSessionId) return ['kimi', '--session', activity.externalSessionId]
  if (activity.kind === 'pi') {
    const session = activity.externalSessionPath ?? activity.externalSessionId
    if (session) return ['pi', '--session', session]
  }
}

function nodeSuffix(nodeId: string) {
  return safeSessionLabel(nodeId).replace(/-/g, '').slice(0, 8) || 'node'
}

function normalizeAdapters(input: TmuxAdapter | MultiplexerAdapters): MultiplexerAdapters {
  if ('exists' in input) return { tmux: Object.assign(input, { backend: 'tmux' as const }) }
  return input
}

export function createSessionManager(
  store: WorkspaceStore,
  input: TmuxAdapter | MultiplexerAdapters,
  allowedRoots: string[],
  processReader: () => ProcessInfo[] = readProcesses,
  defaultBackend?: TerminalBackend,
  platform?: RuntimePlatform,
  options: { muxMapUrl?: string | (() => string); processReaderAsync?: () => Promise<ProcessInfo[]>; clock?: () => number } = {},
) {
  const runtimePlatform = platform ?? ('exists' in input ? 'linux' : process.platform)
  const adapters = normalizeAdapters(input)
  const selectedDefaultBackend = defaultBackend ?? ('exists' in input ? 'tmux' : defaultTerminalBackend(runtimePlatform))
  const adapterFor = (backend: TerminalBackend) => {
    if (!terminalBackendsForPlatform(runtimePlatform).includes(backend)) throw new Error(`${backend} is not available on ${platformLabel(runtimePlatform)}`)
    const adapter = adapters[backend]
    if (!adapter) throw new Error(`${backend === 'zellij' ? 'Zellij' : 'tmux'} terminal backend is unavailable`)
    return adapter
  }

  const emptyDiscoverySnapshot = (): RuntimeDiscoverySnapshot => ({ inventory: new Map(), selfHosting: new Set(), live: new Map() })
  const asyncDiscoveryAvailable = Boolean(options.processReaderAsync) || Object.values(adapters).some((adapter) => adapter?.listAsync || adapter?.panesAsync)
  const processReaderForDiscovery = options.processReaderAsync ?? (processReader === readProcesses ? readProcessesAsync : async () => processReader())

  function uncachedRuntimeSnapshot() {
    return new Map(Object.values(adapters)
      .filter((adapter): adapter is MultiplexerAdapter => Boolean(adapter))
      .map((adapter) => [adapter.backend, new Set(adapter.list())]))
  }

  async function uncachedRuntimeSnapshotAsync() {
    const entries = await Promise.all(Object.values(adapters)
      .filter((adapter): adapter is MultiplexerAdapter => Boolean(adapter))
      .map(async (adapter) => [adapter.backend, new Set(adapter.listAsync ? await adapter.listAsync() : adapter.list())] as const))
    return new Map(entries)
  }

  function runtimeInventory(processes: ProcessInfo[], panes: (MultiplexerPane & { backend: TerminalBackend })[]) {
    const treeFor = indexProcesses(processes)
    const inventory = new Map<string, AgentKind>()
    const selfHosting = new Set<string>()
    for (const pane of panes) {
      const tree = treeFor(pane.pid)
      const kind = detectAgentKind(tree)
      if (kind) inventory.set(pane.runtimeName, kind)
      if (pane.runtimeName.startsWith('muxmap') && detectMuxMapHost(tree)) selfHosting.add(`${pane.backend}:${pane.runtimeName}`)
    }
    return { inventory, selfHosting }
  }

  function buildRuntimeDiscoverySnapshot(): RuntimeDiscoverySnapshot {
    const processes = processReader()
    const panes = Object.values(adapters).flatMap((adapter) => adapter
      ? (adapter.panes?.() ?? []).map((pane) => ({ ...pane, backend: adapter.backend }))
      : [])
    return { ...runtimeInventory(processes, panes), live: uncachedRuntimeSnapshot() }
  }

  async function buildRuntimeDiscoverySnapshotAsync(): Promise<RuntimeDiscoverySnapshot> {
    const processesPromise = processReaderForDiscovery()
    const panesPromise = Promise.all(Object.values(adapters).map(async (adapter) => adapter
      ? (adapter.panesAsync ? await adapter.panesAsync() : adapter.panes?.() ?? []).map((pane) => ({ ...pane, backend: adapter.backend }))
      : []))
    const livePromise = uncachedRuntimeSnapshotAsync()
    const [processes, panesByAdapter, live] = await Promise.all([processesPromise, panesPromise, livePromise])
    return { ...runtimeInventory(processes, panesByAdapter.flat()), live }
  }

  const discoveryTtlMs = 2500
  const asyncRuntimeDiscovery = asyncDiscoveryAvailable
    ? createStaleWhileRevalidateCache(buildRuntimeDiscoverySnapshotAsync, emptyDiscoverySnapshot(), discoveryTtlMs, options.clock)
    : undefined
  const syncRuntimeDiscovery = asyncDiscoveryAvailable
    ? undefined
    : createShortTtlCache(buildRuntimeDiscoverySnapshot, discoveryTtlMs, options.clock)
  const invalidateRuntimeDiscovery = () => {
    asyncRuntimeDiscovery?.invalidate()
    syncRuntimeDiscovery?.invalidate()
  }

  function discoverySnapshot(): RuntimeDiscoverySnapshot {
    return asyncRuntimeDiscovery?.get() ?? syncRuntimeDiscovery!.get()
  }

  async function freshDiscoverySnapshot(): Promise<RuntimeDiscoverySnapshot> {
    return asyncRuntimeDiscovery
      ? asyncRuntimeDiscovery.peekFresh() ?? asyncRuntimeDiscovery.refresh()
      : syncRuntimeDiscovery!.get()
  }

  async function refreshRuntimeDiscovery(): Promise<RuntimeDiscoverySnapshot> {
    if (asyncRuntimeDiscovery) return asyncRuntimeDiscovery.refresh()
    syncRuntimeDiscovery!.invalidate()
    return syncRuntimeDiscovery!.get()
  }

  // Mutations invalidate the workspace cache immediately. Other targets in the same
  // batch can share the initial scan, but long queues still need fresh host checks.
  function batchDiscovery() {
    const now = options.clock ?? Date.now
    let snapshot: RuntimeDiscoverySnapshot | undefined
    let expires = 0
    return async () => {
      if (!snapshot || now() >= expires) {
        snapshot = await refreshRuntimeDiscovery()
        expires = now() + discoveryTtlMs
      }
      return snapshot
    }
  }

  function agentInventory() {
    return discoverySnapshot().inventory
  }

  function selfHostingInventory() {
    return discoverySnapshot().selfHosting
  }

  function agentFor(runtimeName: string, inventory: Map<string, AgentKind>): AgentActivity | undefined {
    const saved = store.getAgentActivity(runtimeName)
    const kind = inventory.get(runtimeName) ?? saved?.kind
    if (!kind) return
    return saved?.kind === kind ? saved : { kind, state: 'unavailable' }
  }

  function assertNotSelfHosting(backend: TerminalBackend, runtimeName: string, hosts = selfHostingInventory()) {
    if (hosts.has(`${backend}:${runtimeName}`)) throw new Error('This session is hosting MuxMap and cannot be managed here')
  }

  function runtimeExists(session: TerminalSession) {
    return adapterFor(session.backend).exists(session.runtimeName)
  }

  function runtimeSnapshot() {
    return discoverySnapshot().live
  }

  function runtimeExistsInSnapshot(session: TerminalSession, live: Map<TerminalBackend, Set<string>>) {
    return live.get(session.backend)?.has(session.runtimeName) === true
      || runtimePlatform === 'win32' && session.backend === 'zellij' && session.status !== 'stopped' && session.status !== 'suspended'
  }

  function runtimeExistsInCachedSnapshot(session: TerminalSession) {
    const snapshot = asyncRuntimeDiscovery?.peekFresh() ?? syncRuntimeDiscovery?.peek()
    return snapshot ? runtimeExistsInSnapshot(session, snapshot.live) : undefined
  }

  function canRecoverAgent(session: TerminalSession, agent: AgentActivity | undefined, exists: boolean) {
    return session.backend === 'tmux' && !exists && Boolean(agent && agent.kind !== 'ssh' && agentResumeCommand(agent))
  }

  function availableSessionNames(backend: TerminalBackend, workspaceId: string, label: string, nodeId: string, adapter: MultiplexerAdapter, forbiddenRuntimeNames = new Set<string>()) {
    const base = sessionNames(backend, workspaceId, label)
    const conflicts = (names: ReturnType<typeof sessionNames>) => {
      const tracked = store.getSessionByRuntimeName(names.runtimeName)
      return forbiddenRuntimeNames.has(names.runtimeName) || Boolean(tracked && tracked.nodeId !== nodeId) || adapter.exists(names.runtimeName)
    }
    if (!conflicts(base)) return base

    const suffix = nodeSuffix(nodeId)
    for (let index = 0; index < 100; index++) {
      const candidate = sessionNames(backend, workspaceId, index === 0 ? `${label}-${suffix}` : `${label}-${suffix}-${index + 1}`)
      if (!conflicts(candidate)) return candidate
    }
    throw new Error('Unable to allocate a unique terminal session name')
  }

  function contextEnv(nodeId: string, sessionId: string) {
    const muxMapUrl = typeof options.muxMapUrl === 'function' ? options.muxMapUrl() : options.muxMapUrl
    if (!muxMapUrl) return undefined
    return {
      MUXMAP_NODE_ID: nodeId,
      MUXMAP_SESSION_ID: sessionId,
      MUXMAP_URL: muxMapUrl,
    }
  }

  const changing = new Set<string>()

  function assertIdle(runtimeName: string) {
    if (changing.has(runtimeName)) throw new Error('Session change is already in progress')
  }

  async function changeRuntime<T>(runtimeName: string, change: () => Promise<T>) {
    assertIdle(runtimeName)
    changing.add(runtimeName)
    try {
      return await change()
    } finally {
      changing.delete(runtimeName)
      invalidateRuntimeDiscovery()
    }
  }

  async function killRuntime(backend: TerminalBackend, runtimeName: string, snapshot: RuntimeDiscoverySnapshot) {
    assertNotSelfHosting(backend, runtimeName, snapshot.selfHosting)
    const adapter = adapterFor(backend)
    if (snapshot.live.get(backend)?.has(runtimeName) || runtimePlatform === 'win32' && backend === 'zellij') {
      if (adapter.stopAsync) await adapter.stopAsync(runtimeName)
      else adapter.stop(runtimeName)
    }
  }

  async function stopSession(id: string, status: 'stopped' | 'suspended', snapshot?: RuntimeDiscoverySnapshot) {
    const session = store.getSession(id)
    if (!session) throw new Error('Session not found')
    return changeRuntime(session.runtimeName, async () => {
      await killRuntime(session.backend, session.runtimeName, snapshot ?? await refreshRuntimeDiscovery())
      return store.updateSessionStatus(id, status)
    })
  }

  return {
    attach(nodeId: string, requestedCwd?: string, requestedBackend = selectedDefaultBackend): TerminalSession {
      const node = store.getNode(nodeId)
      if (!node) throw new Error('Node not found')
      const cwd = safePath(requestedCwd ?? node.repoPath, allowedRoots)
      const existing = store.getSessionByNode(nodeId)
      if (existing) assertIdle(existing.runtimeName)
      const backend = existing?.backend ?? requestedBackend
      const adapter = adapterFor(backend)
      const label = node.jiraKey ?? node.title.toLowerCase().replace(/\s+/g, '-')
      const names = existing ?? availableSessionNames(backend, node.workspaceId, label, node.id, adapter)
      const sessionId = existing?.id ?? `sess_${node.id}`
      const cachedRuntimeExists = existing ? runtimeExistsInCachedSnapshot(existing) : undefined
      const shouldCreate = existing
        ? cachedRuntimeExists === false || (cachedRuntimeExists === undefined && ['stopped', 'suspended'].includes(existing.status))
        : !adapter.exists(names.runtimeName)

      if (shouldCreate) {
        adapter.create(names.runtimeName, cwd, undefined, backend === 'tmux' ? contextEnv(nodeId, sessionId) : undefined)
        invalidateRuntimeDiscovery()
      }

      return store.upsertSession({
        id: sessionId,
        workspaceId: node.workspaceId,
        nodeId,
        ...names,
        backend,
        cwd,
        status: 'running',
        lastAttachedAt: new Date().toISOString(),
      })
    },

    startNew(nodeId: string, requestedCwd?: string, requestedBackend = selectedDefaultBackend): TerminalSession {
      invalidateRuntimeDiscovery()
      const node = store.getNode(nodeId)
      if (!node) throw new Error('Node not found')
      const cwd = safePath(requestedCwd ?? node.repoPath, allowedRoots)
      const existing = store.getSessionByNode(nodeId)
      if (existing) assertIdle(existing.runtimeName)
      const backend = requestedBackend
      const adapter = adapterFor(backend)
      const label = node.jiraKey ?? node.title.toLowerCase().replace(/\s+/g, '-')
      const forbidden = existing ? new Set([existing.runtimeName]) : new Set<string>()
      const names = availableSessionNames(backend, node.workspaceId, label, node.id, adapter, forbidden)
      const sessionId = existing?.id ?? `sess_${node.id}`

      const existingAdapter = existing && existing.status !== 'stopped' && existing.status !== 'suspended' ? adapterFor(existing.backend) : undefined
      if (existing && existing.status !== 'stopped' && existingAdapter?.exists(existing.runtimeName)) {
        existingAdapter.stop(existing.runtimeName)
        invalidateRuntimeDiscovery()
      }
      if (!adapter.exists(names.runtimeName)) {
        adapter.create(names.runtimeName, cwd, undefined, backend === 'tmux' ? contextEnv(nodeId, sessionId) : undefined)
        invalidateRuntimeDiscovery()
      }

      return store.upsertSession({
        id: sessionId,
        workspaceId: node.workspaceId,
        nodeId,
        ...names,
        backend,
        cwd,
        status: 'running',
        lastAttachedAt: new Date().toISOString(),
      })
    },

    exists(session: TerminalSession) {
      return runtimeExists(session)
        || runtimePlatform === 'win32' && session.backend === 'zellij' && session.status !== 'stopped' && session.status !== 'suspended'
    },

    canAttach(session: TerminalSession) {
      if (changing.has(session.runtimeName) || ['stopped', 'suspended'].includes(session.status)) return false
      const cachedRuntimeExists = runtimeExistsInCachedSnapshot(session)
      return cachedRuntimeExists ?? true
    },

    async contextDirectory(session: TerminalSession | undefined, path: unknown, fromCurrent: unknown) {
      if (fromCurrent === true) {
        if (!session || path !== undefined) throw new Error('fromCurrent requires a session and no cwd')
        const adapter = adapterFor(session.backend)
        const cwd = adapter.currentWorkingDirectoryAsync
          ? await adapter.currentWorkingDirectoryAsync(session.runtimeName)
          : adapter.currentWorkingDirectory?.(session.runtimeName)
        if (!cwd) throw new Error('Live terminal directory unavailable. Supply cwd explicitly.')
        return safePath(cwd, allowedRoots)
      }
      if (fromCurrent !== undefined) throw new Error('fromCurrent must be true when supplied')
      if (path === null) return null
      if (typeof path !== 'string' || !isAbsolute(expandHome(path.trim()))) throw new Error('cwd must be an absolute directory, ~ path, or null')
      return safePath(path.trim(), allowedRoots)
    },

    currentWorkingDirectory(id: string) {
      const session = store.getSession(id)
      if (!session) return
      try {
        const adapter = adapterFor(session.backend)
        const cwd = adapter.currentWorkingDirectory?.(session.runtimeName)
        if (!cwd) return session.cwd
        return safePath(cwd, allowedRoots)
      } catch {
        return session.cwd
      }
    },

    markRunning(id: string) {
      return store.updateSessionStatus(id, 'running')
    },

    detach(id: string) {
      invalidateRuntimeDiscovery()
      return store.updateSessionStatus(id, 'detached')
    },

    assertIdle,

    stop(id: string, snapshot?: RuntimeDiscoverySnapshot) {
      return stopSession(id, 'stopped', snapshot)
    },

    suspend(id: string, snapshot?: RuntimeDiscoverySnapshot) {
      return stopSession(id, 'suspended', snapshot)
    },

    recoverCodex(id: string) {
      return this.recoverAgent(id, 'codex')
    },

    async restart(id: string, snapshot?: RuntimeDiscoverySnapshot) {
      const session = store.getSession(id)
      if (!session) throw new Error('Session not found')
      if (['stopped', 'suspended'].includes(session.status)) throw new Error('Only active sessions can be restarted. Use Resume instead.')
      const { runtimeName, backend } = session
      return changeRuntime(runtimeName, async () => {
        const discovery = snapshot ?? await refreshRuntimeDiscovery()
        const activity = agentFor(runtimeName, discovery.inventory)
        const command = activity ? agentResumeCommand(activity) : undefined
        if (activity && (!command || backend !== 'tmux')) throw new Error(`Cannot resume ${activity.kind}: saved resume metadata and a tmux session are required`)
        const adapter = adapterFor(backend)
        let cwd = session.cwd
        try {
          const current = adapter.currentWorkingDirectoryAsync
            ? await adapter.currentWorkingDirectoryAsync(runtimeName)
            : adapter.currentWorkingDirectory?.(runtimeName)
          if (current) cwd = safePath(current, allowedRoots)
        } catch { /* Fall back to the saved directory. */ }
        cwd = safePath(cwd, allowedRoots)
        await killRuntime(backend, runtimeName, discovery)
        store.preserveSessionActivity(id)
        const env = backend === 'tmux' ? contextEnv(session.nodeId, id) : undefined
        try {
          if (adapter.createAsync) await adapter.createAsync(runtimeName, cwd, command, env)
          else adapter.create(runtimeName, cwd, command, env)
        } catch (error) {
          store.updateSessionStatus(id, 'stopped')
          throw error
        }
        return store.upsertSession({ ...store.getSession(id)!, cwd, status: 'running' })
      })
    },

    recoverAgent(id: string, requestedKind?: Exclude<AgentKind, 'ssh'>) {
      invalidateRuntimeDiscovery()
      const session = store.getSession(id)
      if (!session) throw new Error('Session not found')
      assertIdle(session.runtimeName)
      const activity = store.getAgentActivity(session.runtimeName)
      if (!activity || activity.kind === 'ssh') throw new Error('Agent session metadata is not available')
      if (requestedKind && activity.kind !== requestedKind) throw new Error(`${requestedKind} session metadata is not available`)
      const command = agentResumeCommand(activity)
      if (!command) throw new Error(`${activity.kind} session id is not available`)
      if (session.backend !== 'tmux') throw new Error('Agent recovery currently requires a tmux-backed session')
      const adapter = adapterFor(session.backend)
      if (!adapter.exists(session.runtimeName)) {
        store.preserveSessionActivity(id)
        adapter.create(session.runtimeName, session.cwd, command, contextEnv(session.nodeId, session.id))
        invalidateRuntimeDiscovery()
      }
      return store.upsertSession({
        ...session,
        status: 'running',
        lastAttachedAt: new Date().toISOString(),
      })
    },

    async stopRuntime(backend: TerminalBackend, runtimeName: string) {
      if (!runtimeName.startsWith('muxmap')) throw new Error('Only muxmap sessions can be managed')
      await changeRuntime(runtimeName, async () => {
        await killRuntime(backend, runtimeName, await refreshRuntimeDiscovery())
        const tracked = store.getSessionByRuntimeName(runtimeName)
        if (tracked?.backend === backend) store.updateSessionStatus(tracked.id, 'stopped')
      })
    },

    runtimeSnapshot,
    runtimeExistsInSnapshot,

    decorate(items: TerminalSession[], inventory = agentInventory(), live = runtimeSnapshot()) {
      const now = options.clock?.() ?? Date.now()
      return items.map((session) => {
        let agent = agentFor(session.runtimeName, inventory)
        // Codex requests permission before automatic review; allow brief waits to resolve before notifying.
        if (agent?.kind === 'codex' && agent.state === 'needs_input' && now - Date.parse(agent.since ?? '') < 5000) {
          agent = { ...agent, notificationPending: true }
        }
        const exists = changing.has(session.runtimeName) || runtimeExistsInSnapshot(session, live)
        const agentEvents = store.listAgentEventSummaries(session.runtimeName)
        const recoverableAgent = canRecoverAgent(session, agent, exists)
        return { ...session, ...(agent ? { agent } : {}), ...(agentEvents.length > 0 ? { agentEvents } : {}), runtimeExists: exists, canRecoverCodex: agent?.kind === 'codex' && recoverableAgent, canRecoverAgent: recoverableAgent, canBulkRecoverAgent: recoverableAgent && session.status !== 'stopped' && session.status !== 'suspended' }
      })
    },

    listOrphans(inventory = agentInventory(), live = runtimeSnapshot(), selfHosting = selfHostingInventory()) {
      const tracked = new Set(store.listSessions().map((session) => `${session.backend}:${session.runtimeName}`))
      return Object.values(adapters).filter((adapter): adapter is MultiplexerAdapter => Boolean(adapter)).flatMap((adapter) => [...(live.get(adapter.backend) ?? [])]
        .filter((runtimeName) => runtimeName.startsWith('muxmap') && !tracked.has(`${adapter.backend}:${runtimeName}`) && !selfHosting.has(`${adapter.backend}:${runtimeName}`))
        .map((runtimeName) => {
          const agent = agentFor(runtimeName, inventory)
          return agent ? { backend: adapter.backend, runtimeName, agent } : { backend: adapter.backend, runtimeName }
        }) ?? [])
        .sort((a, b) => a.runtimeName.localeCompare(b.runtimeName))
    },

    listSelfHosting(inventory = agentInventory(), live = runtimeSnapshot(), selfHosting = selfHostingInventory()) {
      return Object.values(adapters).filter((adapter): adapter is MultiplexerAdapter => Boolean(adapter)).flatMap((adapter) => [...(live.get(adapter.backend) ?? [])]
        .filter((runtimeName) => selfHosting.has(`${adapter.backend}:${runtimeName}`))
        .map((runtimeName) => {
          const agent = agentFor(runtimeName, inventory)
          return agent ? { backend: adapter.backend, runtimeName, role: 'self_hosting' as const, agent } : { backend: adapter.backend, runtimeName, role: 'self_hosting' as const }
        }) ?? [])
        .sort((a, b) => a.runtimeName.localeCompare(b.runtimeName))
    },

    inventory() {
      return agentInventory()
    },

    discoverySnapshot,

    freshDiscoverySnapshot,
    batchDiscovery,

    refreshRuntimeDiscovery,

    invalidateRuntimeDiscovery,

    async autoSuspend(maxActive: number, keepSessionId?: string) {
      const limit = Math.max(1, Math.floor(maxActive))
      const discover = batchDiscovery()
      const snapshot = await discover()
      const { inventory, live } = snapshot
      const sessions = store.listSessions()
      const liveSessions = sessions.filter((session) => (
        session.status !== 'stopped'
        && session.status !== 'suspended'
        && runtimeExistsInSnapshot(session, live)
      ))
      const excess = liveSessions.length - limit
      if (excess <= 0) return []
      const protectedAgentStates = new Set<AgentActivity['state']>(['working', 'delegated', 'needs_input'])
      const candidates = liveSessions
        .filter((session) => session.id !== keepSessionId && !changing.has(session.runtimeName) && !snapshot.selfHosting.has(`${session.backend}:${session.runtimeName}`))
        .filter((session) => !protectedAgentStates.has(agentFor(session.runtimeName, inventory)?.state ?? 'read'))
        .sort((a, b) => (a.lastActivityAt ?? a.lastAttachedAt ?? a.updatedAt ?? a.createdAt).localeCompare(b.lastActivityAt ?? b.lastAttachedAt ?? b.updatedAt ?? b.createdAt))
        .slice(0, excess)
      const suspended: TerminalSession[] = []
      for (const session of candidates) {
        const latest = await discover()
        const current = store.getSession(session.id)
        if (current?.runtimeName !== session.runtimeName || current.status === 'stopped' || current.status === 'suspended') continue
        if (current.lastActivityAt !== session.lastActivityAt || changing.has(session.runtimeName)) continue
        if (protectedAgentStates.has(agentFor(session.runtimeName, latest.inventory)?.state ?? 'read')) continue
        const result = await this.suspend(session.id, latest)
        if (result) suspended.push(result)
      }
      return suspended
    },

    recordAgentEvent(locator: AgentLocator, kind: Exclude<AgentKind, 'ssh'>, event: Record<string, unknown>, now = new Date().toISOString()) {
      const runtimeName = locator.backend === 'zellij'
        ? locator.runtimeName
        : adapters.tmux?.panes?.().find((item) => item.paneId === locator.paneId)?.runtimeName
      if (!runtimeName?.startsWith('muxmap') || !adapterFor(locator.backend).exists(runtimeName)) throw new Error('MuxMap terminal session not found')
      const activity = agentActivityFromEvent(kind, event, now)
      const current = store.getAgentActivity(runtimeName)
      if (!activity || shouldPreserveAgentState(current, event, activity)) {
        const preserved = current ?? { kind, state: 'unavailable' as const, since: now }
        store.recordAgentEvent(runtimeName, kind, event, preserved.state, now)
        return preserved
      }
      store.updateSessionActivityByRuntimeName(runtimeName, activity.since, agentEventSubmitsInput(event))
      store.recordAgentEvent(runtimeName, kind, event, activity.state, activity.since)
      return store.upsertAgentActivity(runtimeName, activity)
    },

    resumeAgentOnInput(id: string, data: string, now = new Date().toISOString()) {
      // Only a submitted Enter counts; drafts, navigation and bracketed paste do not.
      if (data !== '\r' && data !== '\n') return
      const session = store.getSession(id)
      if (!session) return
      const activity = store.getAgentActivity(session.runtimeName)
      if (activity?.state !== 'needs_input' || activity.kind === 'ssh') return
      const next = store.upsertAgentActivity(session.runtimeName, { ...activity, state: 'working', since: now, standbyReason: undefined, staleTeammate: undefined })
      store.recordAgentEvent(session.runtimeName, activity.kind, { type: 'terminal_input_submitted' }, next.state, now)
      return next
    },

    acknowledge(id: string, now = new Date().toISOString()) {
      const session = store.getSession(id)
      if (!session) throw new Error('Session not found')
      const activity = store.getAgentActivity(session.runtimeName)
      if (!activity || !canAcknowledgeAgentOnOpen(activity, Date.parse(now))) return activity
      const next = store.upsertAgentActivity(session.runtimeName, { ...activity, state: 'read' })
      if (next.kind !== 'ssh') store.recordAgentEvent(session.runtimeName, next.kind, { type: 'manual_status', state: 'read' }, next.state, now)
      return next
    },

    setAgentStatus(id: string, state: 'working' | 'delegated' | 'standby' | 'completed' | 'read', now = new Date().toISOString()) {
      const session = store.getSession(id)
      if (!session) throw new Error('Session not found')
      const current = agentFor(session.runtimeName, agentInventory())
      if (!current || current.kind === 'ssh') throw new Error('Agent status is unavailable')
      const kind = current.kind
      const next = store.upsertAgentActivity(session.runtimeName, {
        ...current,
        kind,
        state,
        since: state === 'read' ? current.since : now,
      })
      store.recordAgentEvent(session.runtimeName, kind, { type: 'manual_status', state }, next.state, now)
      return next
    },

    adopt(nodeId: string, backend: TerminalBackend, runtimeName: string) {
      assertIdle(runtimeName)
      invalidateRuntimeDiscovery()
      const adapter = adapterFor(backend)
      if (!runtimeName.startsWith('muxmap') || !adapter.exists(runtimeName)) throw new Error('MuxMap terminal session not found')
      assertNotSelfHosting(backend, runtimeName)
      const node = store.getNode(nodeId)
      if (!node) throw new Error('Node not found')
      const existing = store.getSessionByNode(nodeId)
      if (existing) assertIdle(existing.runtimeName)
      if (existing && existing.status !== 'stopped') throw new Error('Node already has a terminal session')
      const cwd = safePath(node.repoPath, allowedRoots)
      return store.upsertSession({
        id: existing?.id ?? `sess_${randomUUID()}`,
        workspaceId: node.workspaceId,
        nodeId,
        name: `${backend}:${node.workspaceId}:${runtimeName.replace(/^muxmap-(?:zellij-)?/, '') || 'shell'}`,
        runtimeName,
        backend,
        cwd,
        status: 'detached',
        lastAttachedAt: new Date().toISOString(),
      })
    },

    reconcile(activeSessionIds = new Set<string>(), live = runtimeSnapshot()) {
      const inventory = agentInventory()
      for (const session of store.listSessions()) {
        if (changing.has(session.runtimeName)) continue
        const running = live.get(session.backend)?.has(session.runtimeName)
        const recoverableMissing = !running
          && session.status !== 'stopped'
          && session.status !== 'suspended'
          && canRecoverAgent(session, agentFor(session.runtimeName, inventory), false)
        const status = running
          ? activeSessionIds.has(session.id) ? 'running' : 'detached'
          : recoverableMissing ? session.status
          : session.status === 'suspended' ? 'suspended'
            : runtimePlatform === 'win32' && session.backend === 'zellij' && session.status !== 'stopped' ? 'detached' : 'stopped'
        if (session.status !== status) store.updateSessionStatus(session.id, status)
      }
      return live
    },
  }
}

export type SessionManager = ReturnType<typeof createSessionManager>

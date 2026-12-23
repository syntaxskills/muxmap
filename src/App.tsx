import {
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import './App.css'
import { api, apiText } from './api.ts'
import { archivedDirectChildren, branchHasLiveSession, canBulkRecoverAgentSession, canRecoverAgentSession, effectiveArchivedNodeIds, expandedNodeHeight, expandedNodeWidth, nodeCanOpenTerminal, nodeHasLiveSession, openableSessionIdForNode, recoverableAgentLabel, reorderSiblings, type ReorderPosition, visibleAgentForSession, visibleNodes } from './graph.ts'
import { centerPan, dragPan, gridBackground, layoutTree, pinchView, wheelPan, zoomAtPoint, type Point } from './layout.ts'
import type { AgentActivity, NodeNoteEntry, NodeStepDefinition, NodeType, TerminalBackend, TerminalSession, WorkNode, WorkspaceGraph } from './model.ts'
import { NodeColorPicker } from './NodeColorPicker.tsx'
import { normalizeTerminalOpacity, normalizeTerminalSplit } from './terminalInteraction.ts'
import { readViewState, writeViewState } from './viewState.ts'
import { agentStatusText, agentStatusTooltip } from './agentStatus.ts'
import { canAcknowledgeAgentOnOpen } from './agentStaleness.ts'
import { IN_PAGE_NOTIFICATION_LIFETIME_MS, mergeAgentNotifications, routeAgentNotifications, scanAgentNotifications, type AgentNotification } from './agentNotifications.ts'
import { dragIntent, nodeDropTarget, pointerReleaseIntent, type NodeDropTarget } from './nodeReorderInteraction.ts'
import { clampMenuPosition, contextMenuConfirmationText, duplicateNodeInput, type ContextMenuConfirmation } from './nodeContextMenu.ts'
import { AgentIcon } from './AgentIcon.tsx'
import { SettingsPanel } from './SettingsPanel.tsx'
import { ArchivePanel } from './ArchivePanel.tsx'
import { loadSettings, notificationDeliveryTargets, SETTINGS_VERSION, type AppSettings } from './settings.ts'
import { sendTestSystemNotification } from './systemNotifications.ts'
import { activityStaleness, formatActivityAge, sessionActivityTimestamp } from './activityTime.ts'
import { agentWorkingSweepDelay, synchronizeAgentWorkingSweeps } from './agentAnimations.ts'
import { agentSessionSummary } from './agentSessionDetails.ts'
import { imageFileFromClipboard, insertMarkdownAtSelection, uploadImageAttachment } from './imageAttachments.ts'
import { keyboardOwnerFromPointerTarget, mindmapDirectionFromKey, navigateMindmapNode, shouldMindmapHandleArrow, type KeyboardOwner } from './mindmapNavigation.ts'
import { NoteImagePreview } from './NoteImagePreview.tsx'
import { NodeNotesEditor, NodeNotesPreview, type NodeNoteDraft } from './NodeNotes.tsx'
import { mergeNodeNotes } from './nodeNotes.ts'
import { SessionBindingCard } from './SessionBindingCard.tsx'
import { AgentEventList } from './AgentEventList.tsx'
import { demoWorkspaceGraph } from './demoGraph.ts'
import { clearHoveredNodeAfterGrace, containsPoint, inflateRect, NODE_HOVER_LEAVE_GRACE_MS, nodeUsesExpandedLayout } from './nodeHover.ts'
import { defaultNodeStepDefinitions, nodeStepperModel, nodeStepSummary, type NodeStepperItem } from './nodeSteps.ts'
import { parseWorkspacePayloadIfChanged, withAttachedSession } from './workspacePolling.ts'
import { ArchiveIcon, BoxIcon, CheckboxIcon, CheckCircledIcon, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, CopyIcon, Cross2Icon, DesktopIcon, DrawingPinIcon, EyeOpenIcon, GearIcon, Link2Icon, OpenInNewWindowIcon, PauseIcon, Pencil2Icon, PlayIcon, PlusIcon, ReloadIcon, TrashIcon } from '@radix-ui/react-icons'
import { autoUpdate, flip, offset, safePolygon, useDismiss, useFloating, useFocus, useHover, useInteractions } from '@floating-ui/react'
import {
  closeTerminal,
  floatTerminal,
  openRightPanel,
  openTerminal as openTerminalSurface,
  selectNodeSurface,
  type WorkspaceSurface,
} from './workspaceSurface.ts'
import { NODE_WIDTH } from './nodeDimensions.ts'

const NODE_HEIGHT = 42
const WORKSPACE_POLL_MS = 5000
type NodePatch = Partial<Omit<WorkNode, 'doneAt'>> & { doneAt?: string | null }
type AgentStatusOverride = 'working' | 'delegated' | 'standby' | 'completed' | 'read'
const TerminalPanel = lazy(() => import('./TerminalPanel.tsx'))

const typeLabels: Record<NodeType, string> = {
  workspace: 'Workspace',
  repo: 'Repository',
  feature: 'Feature',
  ticket: 'Jira ticket',
  note: 'Note',
  todo: 'Todo',
  terminal: 'Terminal task',
}

function middleEllipsis(value: string, maxLength = 42) {
  if (value.length <= maxLength) return value
  const head = Math.max(8, Math.floor((maxLength - 1) * 0.42))
  const tail = Math.max(8, maxLength - head - 1)
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

function compactPath(value: string) {
  const normalized = value.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) return middleEllipsis(value, 18)
  const tail = parts.slice(-2).join('/')
  return tail.length > 28 ? `…${tail.slice(-27)}` : `…/${tail}`
}

type AgentStatusSubmenuProps = {
  nodeTitle: string
  sessionId: string
  onSetStatus: (sessionId: string, state: AgentStatusOverride) => void
}

function AgentStatusSubmenu({ nodeTitle, sessionId, onSetStatus }: AgentStatusSubmenuProps) {
  const [open, setOpen] = useState(false)
  const { context, floatingStyles, refs } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'right-start',
    middleware: [offset(-2), flip()],
    transform: false,
    whileElementsMounted: autoUpdate,
  })
  const hover = useHover(context, { handleClose: safePolygon() })
  const focus = useFocus(context)
  const dismiss = useDismiss(context)
  const { getFloatingProps, getReferenceProps } = useInteractions([hover, focus, dismiss])

  return (
    <div className={`node-context-submenu ${open ? 'is-submenu-open' : ''}`}>
      <button
        {...getReferenceProps({
          className: 'node-context-submenu-trigger',
          type: 'button',
          role: 'menuitem',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
        })}
        ref={refs.setReference}
      >
        <DesktopIcon />Set agent status<ChevronRightIcon />
      </button>
      <div
        {...getFloatingProps({
          className: `node-context-submenu-panel ${open ? 'is-open' : ''}`,
          role: 'menu',
          'aria-label': `Set agent status for ${nodeTitle}`,
          style: floatingStyles,
        })}
        ref={refs.setFloating}
      >
        <button type="button" role="menuitem" onClick={() => void onSetStatus(sessionId, 'working')}><PlayIcon />Working</button>
        <button type="button" role="menuitem" onClick={() => void onSetStatus(sessionId, 'delegated')}><GearIcon />Background</button>
        <button type="button" role="menuitem" onClick={() => void onSetStatus(sessionId, 'standby')}><PauseIcon />Waiting on you</button>
        <button type="button" role="menuitem" onClick={() => void onSetStatus(sessionId, 'completed')}><CheckCircledIcon />Completed</button>
        <button type="button" role="menuitem" onClick={() => void onSetStatus(sessionId, 'read')}><EyeOpenIcon />Read</button>
      </div>
    </div>
  )
}

function NodeStepPopover({ steps }: { steps: NodeStepperItem[] }) {
  return (
    <aside className="node-step-popover" aria-label="Node lifecycle steps">
      <ol>
        {steps.map((step, index) => (
          <li className={`is-${step.tone}`} key={step.key}>
            <span className="node-step-node" tabIndex={0} aria-label={`${step.label}: ${step.status}`}>
              <span className="node-step-check" aria-hidden="true">{step.status === 'done' ? '✓' : index + 1}</span>
              <span className="node-step-detail">
                <strong>{step.label}</strong>
                {step.ref && step.url ? (
                  <a href={step.url} target="_blank" rel="noopener noreferrer" title={step.url}>{step.ref}</a>
                ) : step.ref ? (
                  <span className="node-step-ref" title={step.ref}>{step.ref}</span>
                ) : <em>{step.status === 'done' ? 'Done' : 'Pending'}</em>}
                {step.note && <small title={step.note}>{step.note}</small>}
              </span>
            </span>
            <span className="node-step-body">
              <span className="node-step-label">{step.label}</span>
            </span>
          </li>
        ))}
      </ol>
    </aside>
  )
}

function App() {
  const demoMode = new URLSearchParams(window.location.search).get('demo') === 'agents'
  const [clientPlatform] = useState(() => /Win/i.test(navigator.platform) ? 'win32' : /Mac/i.test(navigator.platform) ? 'darwin' : 'linux')
  const [initialView] = useState(() => {
    const view = readViewState(window.location.search)
    return demoMode && !view.selectedId && !view.terminalSessionId ? { ...view, selectedId: 'demo-api-contract' } : view
  })
  const [graph, setGraph] = useState<WorkspaceGraph | null>(() => demoMode ? demoWorkspaceGraph : null)
  const [fullNodeNotes, setFullNodeNotes] = useState<Record<string, NodeNoteEntry[]>>({})
  const [selectedId, setSelectedId] = useState<string | null>(initialView.selectedId ?? (initialView.terminalSessionId ? null : 'dev-1420'))
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [query, setQuery] = useState('')
  const [scale, setScale] = useState(0.9)
  const [pan, setPan] = useState({ x: 24, y: 48 })
  const [isPanning, setPanning] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameTitle, setRenameTitle] = useState('')
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ nodeId: string; x: number; y: number; confirm?: ContextMenuConfirmation } | null>(null)
  const [pendingChannelNodeId, setPendingChannelNodeId] = useState<string | null>(null)
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<NodeDropTarget | null>(null)
  const [surface, setSurface] = useState<WorkspaceSurface>(() => ({
    rightPanel: initialView.terminalSessionId && !initialView.terminalFloating ? null : 'details',
    terminalSessionId: initialView.terminalSessionId,
    terminalFloating: initialView.terminalFloating,
  }))
  const [settings, setSettings] = useState<AppSettings>(() => {
    const stored = window.localStorage.getItem('muxmap:settings')
    const storedVersion = Number(window.localStorage.getItem('muxmap:settings-version') ?? 0)
    const loaded = loadSettings(stored, clientPlatform, storedVersion)
    if (!stored) {
      loaded['terminal.opacity'] = normalizeTerminalOpacity(window.localStorage.getItem('muxmap:terminal-opacity'))
      loaded['terminal.splitPercent'] = normalizeTerminalSplit(window.localStorage.getItem('muxmap:terminal-split'))
    }
    return loaded
  })
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>(() => 'Notification' in window ? Notification.permission : 'unsupported')
  const [agentAlerts, setAgentAlerts] = useState<AgentNotification[]>([])
  const [deleteNodeId, setDeleteNodeId] = useState<string | null>(null)
  const [confirmStopSession, setConfirmStopSession] = useState<string | null>(null)
  const [confirmRecoverAllAgents, setConfirmRecoverAllAgents] = useState(false)
  const [restartingSession, setRestartingSession] = useState<string | null>(null)
  const [bulkRecoveryToast, setBulkRecoveryToast] = useState<{ title: string; body: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [terminalRequest, setTerminalRequest] = useState<{ nodeId: string; title: string; label: string } | null>(null)
  const workspaceRef = useRef<HTMLElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const nodeElementRefs = useRef(new Map<string, HTMLElement>())
  const searchRef = useRef<HTMLInputElement>(null)
  const centeredOnce = useRef(false)
  const dragRef = useRef<{ pointerId: number; x: number; y: number; panX: number; panY: number } | null>(null)
  const touchPointersRef = useRef(new Map<number, Point>())
  const touchPinchRef = useRef<{ points: [Point, Point]; pan: Point; scale: number } | null>(null)
  const suppressPinchClickRef = useRef(false)
  const nodeDragRef = useRef<string | null>(null)
  const nodePointerRef = useRef<{ pointerId: number; nodeId: string; x: number; y: number; dragging: boolean } | null>(null)
  const nodeDropRef = useRef<NodeDropTarget | null>(null)
  const suppressNodeClick = useRef(false)
  const notifiedAgentEvents = useRef(new Map<string, string>())
  const notificationBaselineReady = useRef(false)
  const agentAlertTimers = useRef(new Map<string, number>())
  const splitDragRef = useRef<number | null>(null)
  const hoverLeaveTimerRef = useRef<number | null>(null)
  const autoSuspendRef = useRef(false)
  const settingsPlatformRef = useRef(clientPlatform)
  const keyboardOwnerRef = useRef<KeyboardOwner>('mindmap')
  const workspacePayloadRef = useRef<string | null>(demoMode ? JSON.stringify(demoWorkspaceGraph) : null)
  const workspaceRevisionRef = useRef(0)
  const [contextMenuPosition, setContextMenuPosition] = useState<{ nodeId: string; rawX: number; rawY: number; x: number; y: number } | null>(null)
  const { rightPanel, terminalSessionId, terminalFloating } = surface
  const inPageNotificationsEnabled = notificationDeliveryTargets(settings['notifications.delivery']).inPage

  const loadWorkspace = useCallback(async () => {
    const revision = ++workspaceRevisionRef.current
    setError('')
    if (demoMode) {
      setGraph(demoWorkspaceGraph)
      return
    }
    try {
      await api('/api/auth')
      const text = await apiText('/api/workspaces/default')
      if (revision !== workspaceRevisionRef.current) return
      workspacePayloadRef.current = text
      setGraph(JSON.parse(text) as WorkspaceGraph)
    } catch (loadError) {
      if (revision !== workspaceRevisionRef.current) return
      setError(loadError instanceof Error ? loadError.message : 'Unable to load workspace')
    }
  }, [demoMode])

  const saveNodeStepDefinitions = useCallback(async (steps: NodeStepDefinition[]) => {
    if (demoMode) {
      setGraph((current) => current ? { ...current, nodeStepDefinitions: steps } : current)
      return
    }
    const response = await api<{ steps: NodeStepDefinition[] }>('/api/node-step-definitions', {
      method: 'PUT',
      body: JSON.stringify({ steps }),
    })
    setGraph((current) => current ? { ...current, nodeStepDefinitions: response.steps } : current)
    workspacePayloadRef.current = null
  }, [demoMode])

  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPosition(null)
      return
    }
    const menu = contextMenuRef.current
    if (!menu) return
    const next = clampMenuPosition(contextMenu.x, contextMenu.y, menu.offsetWidth, menu.offsetHeight, window.innerWidth, window.innerHeight)
    setContextMenuPosition((current) => {
      if (
        current?.nodeId === contextMenu.nodeId
        && current.rawX === contextMenu.x
        && current.rawY === contextMenu.y
        && current.x === next.x
        && current.y === next.y
      ) return current
      return { nodeId: contextMenu.nodeId, rawX: contextMenu.x, rawY: contextMenu.y, x: next.x, y: next.y }
    })
  }, [contextMenu])

  useEffect(() => { void loadWorkspace() }, [loadWorkspace])
  useEffect(() => () => {
    if (hoverLeaveTimerRef.current !== null) window.clearTimeout(hoverLeaveTimerRef.current)
  }, [])
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !hoveredId || !settings['mindmap.expandOnHover']) return
    const keepHoverInsideExpandedRect = (event: MouseEvent) => {
      if (nodeDragRef.current) return
      if (hoveredNodeContainsPoint(hoveredId, event.clientX, event.clientY)) {
        clearHoverLeaveTimer()
        return
      }
      scheduleHoverClear(hoveredId)
    }
    canvas.addEventListener('mousemove', keepHoverInsideExpandedRect)
    return () => canvas.removeEventListener('mousemove', keepHoverInsideExpandedRect)
  }, [hoveredId, settings])
  useEffect(() => {
    if (demoMode) return
    let polling = false
    const timer = window.setInterval(() => {
      if (polling || document.visibilityState === 'hidden') return
      polling = true
      const revision = workspaceRevisionRef.current
      void apiText('/api/workspaces/default').then((text) => {
        if (revision !== workspaceRevisionRef.current) return
        const result = parseWorkspacePayloadIfChanged<WorkspaceGraph>(workspacePayloadRef.current, text)
        if (!result.changed) return
        workspacePayloadRef.current = text
        setGraph(result.graph)
      }).catch(() => {}).finally(() => { polling = false })
    }, WORKSPACE_POLL_MS)
    return () => window.clearInterval(timer)
  }, [demoMode])
  useEffect(() => setDeleteNodeId((current) => current === selectedId ? current : null), [selectedId])
  useEffect(() => {
    if (!contextMenu) return
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.node-context-menu')) setContextMenu(null)
    }
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setContextMenu(null) }
    const dismissOnResize = () => setContextMenu(null)
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', dismissOnEscape)
    window.addEventListener('resize', dismissOnResize)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', dismissOnEscape)
      window.removeEventListener('resize', dismissOnResize)
    }
  }, [contextMenu])
  useEffect(() => {
    window.localStorage.setItem('muxmap:settings', JSON.stringify(settings))
    window.localStorage.setItem('muxmap:settings-version', String(SETTINGS_VERSION))
    window.dispatchEvent(new Event('muxmap:settings-changed'))
  }, [settings])
  useEffect(() => {
    const platform = graph?.runtime?.platform
    if (!platform || platform === settingsPlatformRef.current) return
    settingsPlatformRef.current = platform
    setSettings(loadSettings(window.localStorage.getItem('muxmap:settings'), platform))
  }, [graph?.runtime?.platform])
  useEffect(() => {
    if (!graph) return
    const scanned = scanAgentNotifications(graph, notifiedAgentEvents.current, notificationBaselineReady.current)
    notifiedAgentEvents.current = scanned.notified
    if (!notificationBaselineReady.current) {
      notificationBaselineReady.current = true
      return
    }
    const routed = routeAgentNotifications(scanned.notifications, settings['notifications.delivery'], settings['notifications.completed'], settings['notifications.needsInput'])
    if (routed.inPage.length > 0) setAgentAlerts((current) => mergeAgentNotifications(current, routed.inPage))
    if (routed.system.length === 0 || !('Notification' in window) || Notification.permission !== 'granted') return
    for (const event of routed.system) {
      try {
        const notification = new Notification(event.title, {
          body: event.body,
          icon: '/favicon.svg',
          tag: `muxmap-${event.sessionId}-${event.key}`,
          requireInteraction: event.key.startsWith('needs_input:'),
        })
        notification.onclick = () => {
          window.focus()
          setSelectedId(event.nodeId)
          setSurface((current) => openTerminalSurface(current, event.sessionId))
          notification.close()
        }
      } catch {
        // Browser notification failures must not interrupt workspace polling.
      }
    }
  }, [graph, settings])
  useEffect(() => {
    if (!inPageNotificationsEnabled) setAgentAlerts([])
  }, [inPageNotificationsEnabled])
  useEffect(() => {
    if (demoMode || !graph || restartingSession || graph.restartProgress || !settings['terminal.autoSuspend'] || autoSuspendRef.current) return
    const maxActive = settings['terminal.maxActiveSessions']
    const liveCount = graph.sessions.filter(nodeHasLiveSession).length
    if (liveCount <= maxActive) return
    autoSuspendRef.current = true
    void api<{ sessions: TerminalSession[] }>('/api/sessions/auto-suspend', {
      method: 'POST',
      body: JSON.stringify({ maxActive, keepSessionId: terminalSessionId }),
    }).then((result) => {
      if (result.sessions.length > 0) return loadWorkspace()
    }).catch((suspendError) => {
      setError(suspendError instanceof Error ? suspendError.message : 'Unable to auto suspend terminal sessions')
    }).finally(() => {
      autoSuspendRef.current = false
    })
  }, [demoMode, graph, loadWorkspace, restartingSession, settings, terminalSessionId])
  useEffect(() => {
    const active = new Set(agentAlerts.map((alert) => `${alert.sessionId}:${alert.key}`))
    for (const alert of agentAlerts) {
      const key = `${alert.sessionId}:${alert.key}`
      if (agentAlertTimers.current.has(key)) continue
      const timer = window.setTimeout(() => {
        agentAlertTimers.current.delete(key)
        setAgentAlerts((current) => current.filter((item) => `${item.sessionId}:${item.key}` !== key))
      }, IN_PAGE_NOTIFICATION_LIFETIME_MS)
      agentAlertTimers.current.set(key, timer)
    }
    for (const [key, timer] of agentAlertTimers.current) {
      if (active.has(key)) continue
      window.clearTimeout(timer)
      agentAlertTimers.current.delete(key)
    }
  }, [agentAlerts])
  useEffect(() => () => {
    for (const timer of agentAlertTimers.current.values()) window.clearTimeout(timer)
    agentAlertTimers.current.clear()
  }, [])
  useEffect(() => {
    const search = writeViewState(window.location.search, { selectedId, terminalSessionId, terminalFloating })
    const nextUrl = `${window.location.pathname}${search}${window.location.hash}`
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== nextUrl) window.history.replaceState(window.history.state, '', nextUrl)
  }, [selectedId, terminalFloating, terminalSessionId])
  useEffect(() => {
    if (!graph) return
    const archivedIds = effectiveArchivedNodeIds(graph.nodes)
    if (selectedId && (!graph.nodes.some((node) => node.id === selectedId) || archivedIds.has(selectedId))) setSelectedId(null)
    if (!terminalSessionId) return
    const restored = graph.sessions.find((item) => item.id === terminalSessionId && nodeCanOpenTerminal(item))
    if (!restored || archivedIds.has(restored.nodeId)) {
      setSurface(closeTerminal)
      return
    }
    if (canAcknowledgeAgentOnOpen(restored.agent)) {
      setGraph((current) => current ? {
        ...current,
        sessions: current.sessions.map((item) => item.id === restored.id && item.agent ? { ...item, agent: { ...item.agent, state: 'read' } } : item),
      } : current)
      void api(`/api/sessions/${restored.id}/agent/read`, { method: 'POST', body: '{}' }).catch(() => loadWorkspace())
    }
  }, [graph, loadWorkspace, selectedId, terminalSessionId])
  useEffect(() => {
    if (!selectedId || demoMode) return
    let disposed = false
    void api<{ notes: NodeNoteEntry[] }>(`/api/nodes/${selectedId}/notes`)
      .then((response) => { if (!disposed) setFullNodeNotes((current) => ({ ...current, [selectedId]: response.notes })) })
      .catch(() => undefined)
    return () => { disposed = true }
  }, [demoMode, selectedId])
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const pinchZoom = (event: WheelEvent) => {
      event.preventDefault()
      if (!event.ctrlKey) {
        setPan(wheelPan(pan, { x: event.deltaX * settings['canvas.panSensitivity'], y: event.deltaY * settings['canvas.panSensitivity'] }))
        return
      }
      const bounds = canvas.getBoundingClientRect()
      const nextScale = Math.max(0.45, Math.min(1.4, scale * Math.exp(-event.deltaY * settings['canvas.zoomSensitivity'])))
      setPan(zoomAtPoint(pan, scale, nextScale, { x: event.clientX - bounds.left, y: event.clientY - bounds.top }))
      setScale(nextScale)
    }
    canvas.addEventListener('wheel', pinchZoom, { passive: false })
    return () => canvas.removeEventListener('wheel', pinchZoom)
  }, [graph, pan, scale, settings])

  const archivedIds = useMemo(() => effectiveArchivedNodeIds(graph?.nodes ?? []), [graph?.nodes])
  const activeGraphNodes = useMemo(() => (graph?.nodes ?? []).filter((node) => !archivedIds.has(node.id)), [archivedIds, graph?.nodes])
  const nodesById = useMemo(() => new Map(graph?.nodes.map((node) => [node.id, node])), [graph?.nodes])
  const archivedCount = archivedIds.size
  const { childCounts, archivedChildCounts } = useMemo(() => {
    const childCounts = new Map<string, number>()
    const archivedChildCounts = new Map<string, number>()
    for (const node of graph?.nodes ?? []) {
      if (!node.parentId) continue
      const counts = archivedIds.has(node.id) ? archivedChildCounts : childCounts
      counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1)
    }
    return { childCounts, archivedChildCounts }
  }, [archivedIds, graph?.nodes])
  const nodes = useMemo(
    () => visibleNodes(activeGraphNodes, collapsed, query),
    [activeGraphNodes, collapsed, query],
  )
  const sessionsByNode = useMemo(() => new Map(graph?.sessions.map((item) => [item.nodeId, item]) ?? []), [graph?.sessions])
  const nodeStepDefinitions: readonly NodeStepDefinition[] = graph?.nodeStepDefinitions?.length ? graph.nodeStepDefinitions : defaultNodeStepDefinitions
  const visibleSessionActivityTimestamps = useMemo(() => nodes.map((node) => {
    const nodeSession = sessionsByNode.get(node.id)
    const visibleAgent = visibleAgentForSession(nodeSession)
    return nodeSession && !visibleAgent ? sessionActivityTimestamp(nodeSession) : undefined
  }), [nodes, sessionsByNode])
  const nodeHeights = useMemo(() => new Map(nodes
    .filter((node) => nodeUsesExpandedLayout(node.id, selectedId, hoveredId))
    .map((node) => {
      const nodeSession = sessionsByNode.get(node.id)
      return [node.id, expandedNodeHeight(node, Boolean(visibleAgentForSession(nodeSession)), archivedChildCounts.get(node.id) ?? 0, Boolean(nodeSession))]
    })), [archivedChildCounts, hoveredId, nodes, selectedId, sessionsByNode])
  const nodeWidths = useMemo(() => new Map(nodes
    .filter((node) => nodeUsesExpandedLayout(node.id, selectedId, hoveredId))
    .map((node) => {
      const nodeSession = sessionsByNode.get(node.id)
      return [node.id, expandedNodeWidth(node, Boolean(visibleAgentForSession(nodeSession)))]
    })), [hoveredId, nodes, selectedId, sessionsByNode])
  const positions = useMemo(
    () => layoutTree(nodes, graph?.workspace.rootNodeId ?? 'workspace', settings['mindmap.columnGap'], settings['mindmap.rowGap'], nodeHeights, nodeWidths),
    [graph?.workspace.rootNodeId, nodeHeights, nodeWidths, nodes, settings],
  )
  const selected = selectedId ? activeGraphNodes.find((node) => node.id === selectedId) : undefined
  const selectedArchivedChildren = useMemo(() => archivedDirectChildren(graph?.nodes ?? [], selected?.id ?? ''), [graph?.nodes, selected?.id])
  const session = graph?.sessions.find((item) => item.nodeId === selected?.id)
  const activeTerminal = graph?.sessions.find((item) => item.id === terminalSessionId)
  const activeTerminalNode = activeGraphNodes.find((node) => node.id === activeTerminal?.nodeId)
  const orphans = graph?.orphans ?? []
  const selfHosting = graph?.selfHosting ?? []
  const bulkRecoverableAgentCount = useMemo(() => graph?.sessions.filter(canBulkRecoverAgentSession).length ?? 0, [graph?.sessions])
  const restartableSessions = new Set(graph?.sessions.filter((item) => nodeHasLiveSession(item) && !archivedIds.has(item.nodeId)
    && !selfHosting.some((host) => host.backend === item.backend && host.runtimeName === item.runtimeName)).map((item) => item.id))
  const channels = useMemo(() => graph?.channels ?? [], [graph?.channels])
  const channelNodeIds = useMemo(() => new Set(channels.flatMap((channel) => [channel.sourceNodeId, channel.targetNodeId])), [channels])
  const selectedChannels = useMemo(() => channels.filter((channel) => selectedId && (channel.sourceNodeId === selectedId || channel.targetNodeId === selectedId)), [channels, selectedId])
  const agentCount = [...(graph?.sessions ?? []).filter((item) => visibleAgentForSession(item)), ...orphans.filter((item) => item.agent), ...selfHosting.filter((item) => item.agent)].length
  const activityFadeFor = activityStaleness(visibleSessionActivityTimestamps, Date.now(), {
    enabled: settings['mindmap.dimInactiveNodes'],
    inactiveAfterHours: settings['mindmap.inactiveAfterHours'],
    oldestPercent: settings['mindmap.inactiveOldestPercent'],
  })
  const nodeWidth = useCallback((id: string) => nodeWidths.get(id) ?? NODE_WIDTH, [nodeWidths])
  const [canvasSize, setCanvasSize] = useState({ width: window.innerWidth, height: window.innerHeight })
  const largeMap = nodes.length > 100
  useLayoutEffect(() => {
    if (!largeMap || !canvasRef.current) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setCanvasSize({ width, height })
    })
    observer.observe(canvasRef.current)
    return () => observer.disconnect()
  }, [largeMap])
  // Retain the full layout for edges, search and keyboard navigation.
  const renderedNodes = largeMap ? nodes.filter(({ id }) => {
    if (id === selectedId || id === draggedId || id === hoveredId) return true
    const point = positions.get(id)
    if (!point) return false
    const x = pan.x + (point.x + 48) * scale
    const y = pan.y + (point.y + 48) * scale
    const margin = 180
    return x <= canvasSize.width + margin && x + nodeWidth(id) * scale >= -margin
      && y <= canvasSize.height + margin && y + (nodeHeights.get(id) ?? NODE_HEIGHT) * scale >= -margin
  }) : nodes
  const workingAgentNodeKey = renderedNodes
    .map((node) => visibleAgentForSession(sessionsByNode.get(node.id))?.state === 'working' ? node.id : '')
    .filter(Boolean)
    .join('|')
  const dropPreview = useMemo(() => {
    if (dropTarget?.position !== 'inside') return null
    const parent = nodes.find((node) => node.id === dropTarget.id)
    const moved = nodes.find((node) => node.id === draggedId)
    const from = positions.get(dropTarget.id)
    if (!parent || !moved || !from) return null
    const x1 = from.x + nodeWidth(parent.id) + 48
    const y1 = from.y + (nodeHeights.get(parent.id) ?? NODE_HEIGHT) / 2 + 48
    const x = from.x + Math.max(settings['mindmap.columnGap'], nodeWidth(parent.id)) + 48
    let y = y1 - NODE_HEIGHT / 2
    const occupied = nodes.map((node) => ({ node, point: positions.get(node.id) }))
      .filter(({ node, point }) => point && point.x + 48 < x + NODE_WIDTH && point.x + nodeWidth(node.id) + 48 > x)
      .sort((a, b) => a.point!.y - b.point!.y)
    for (const { node, point } of occupied) {
      const bottom = point!.y + 48 + (nodeHeights.get(node.id) ?? NODE_HEIGHT)
      if (y < bottom + settings['mindmap.rowGap'] && y + NODE_HEIGHT > point!.y + 48 - settings['mindmap.rowGap']) y = bottom + settings['mindmap.rowGap']
    }
    const bend = (x1 + x) / 2
    return { moved, parent, x, y, path: `M ${x1} ${y1} C ${bend} ${y1}, ${bend} ${y + NODE_HEIGHT / 2}, ${x} ${y + NODE_HEIGHT / 2}` }
  }, [draggedId, dropTarget, nodeHeights, nodeWidth, nodes, positions, settings])
  const width = Math.max(0, ...nodes.map((node) => (positions.get(node.id)?.x ?? 0) + nodeWidth(node.id))) + 96
  const height = Math.max(0, ...nodes.map((node) => (positions.get(node.id)?.y ?? 0) + (nodeHeights.get(node.id) ?? NODE_HEIGHT))) + 96

  const fitView = useCallback(() => {
    const viewport = canvasRef.current
    if (!viewport) return
    const nextScale = Math.max(0.45, Math.min(1, (viewport.clientWidth - 64) / width, (viewport.clientHeight - 64) / height))
    setScale(nextScale)
    setPan(centerPan(viewport.clientWidth, viewport.clientHeight, width, height, nextScale))
  }, [height, width])

  const centerView = useCallback(() => {
    const viewport = canvasRef.current
    if (!viewport) return
    setPan(centerPan(viewport.clientWidth, viewport.clientHeight, width, height, scale))
  }, [height, scale, width])

  const focusSelectedOnLoad = useCallback(() => {
    const viewport = canvasRef.current
    const point = positions.get(selected?.id ?? graph?.workspace.rootNodeId ?? '')
    if (!viewport || !point || (viewport.clientWidth > 640 && !initialView.selectedId)) return false
    const nextScale = viewport.clientWidth > 640 ? 0.9 : 0.82
    const nodeHeight = nodeHeights.get(selected?.id ?? '') ?? NODE_HEIGHT
    setScale(nextScale)
    setPan({
      x: viewport.clientWidth / 2 - (point.x + 48 + nodeWidth(selected?.id ?? '') / 2) * nextScale,
      y: viewport.clientHeight / 2 - (point.y + 48 + nodeHeight / 2) * nextScale,
    })
    return true
  }, [graph?.workspace.rootNodeId, initialView.selectedId, nodeHeights, nodeWidth, positions, selected?.id])

  useEffect(() => {
    if (!graph || centeredOnce.current || (!settings['canvas.autoFitOnLoad'] && !initialView.selectedId)) return
    centeredOnce.current = true
    requestAnimationFrame(() => { if (!focusSelectedOnLoad()) fitView() })
  }, [fitView, focusSelectedOnLoad, graph, initialView.selectedId, settings])

  useEffect(() => {
    if (!workingAgentNodeKey || settings['workbench.reduceMotion']) return
    const frame = requestAnimationFrame(() => synchronizeAgentWorkingSweeps(document, performance.now()))
    return () => cancelAnimationFrame(frame)
  }, [settings, workingAgentNodeKey])

  function fitProject() {
    if (!selected) return
    const projectNodes = nodes.filter((node) => node.project === selected.project || node.id === selected.id)
    const points = projectNodes.map((node) => positions.get(node.id)).filter(Boolean) as Array<{ x: number; y: number }>
    const viewport = canvasRef.current
    if (!viewport || points.length === 0) return
    const minX = Math.min(...points.map((point) => point.x))
    const maxX = Math.max(...projectNodes.map((node) => (positions.get(node.id)?.x ?? 0) + nodeWidth(node.id)))
    const minY = Math.min(...points.map((point) => point.y))
    const maxY = Math.max(...projectNodes.map((node) => (positions.get(node.id)?.y ?? 0) + (nodeHeights.get(node.id) ?? NODE_HEIGHT)))
    const nextScale = Math.max(0.55, Math.min(1.2, (viewport.clientWidth - 80) / (maxX - minX + 96), (viewport.clientHeight - 80) / (maxY - minY + 96)))
    setScale(nextScale)
    setPan({
      x: (viewport.clientWidth - (maxX - minX) * nextScale) / 2 - minX * nextScale,
      y: (viewport.clientHeight - (maxY - minY) * nextScale) / 2 - minY * nextScale,
    })
  }

  useEffect(() => {
    const updateKeyboardOwner = (event: PointerEvent) => {
      const owner = keyboardOwnerFromPointerTarget(event.target as HTMLElement | null)
      if (owner) keyboardOwnerRef.current = owner
    }
    window.addEventListener('pointerdown', updateKeyboardOwner, true)
    return () => window.removeEventListener('pointerdown', updateKeyboardOwner, true)
  }, [])
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (event.key === 'Escape' && nodePointerRef.current) {
        event.preventDefault()
        resetNodeDrag()
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
      const direction = mindmapDirectionFromKey(event.key)
      if (direction && !event.altKey && !event.ctrlKey && !event.metaKey && shouldMindmapHandleArrow(target, keyboardOwnerRef.current)) {
        const nextId = navigateMindmapNode(nodes, positions, selectedId, direction)
        const next = nextId ? nodes.find((node) => node.id === nextId) : undefined
        if (next && next.id !== selectedId) {
          event.preventDefault()
          setContextMenu(null)
          setSelectedId(next.id)
          setSurface(selectNodeSurface(openableSessionIdForNode(graph?.sessions ?? [], next.id)))
        }
        return
      }
      if (event.key === '/' && !typing) {
        event.preventDefault()
        searchRef.current?.focus()
      } else if (event.key.toLowerCase() === 'n' && !typing) {
        event.preventDefault()
        const parent = graph?.nodes.find((node) => node.id === selectedId)
        if (parent) void addChild(parent)
      } else if (event.key.toLowerCase() === 'f' && !typing) {
        event.preventDefault()
        fitView()
      } else if (event.key.toLowerCase() === 'c' && !typing) {
        event.preventDefault()
        centerView()
      } else if ((event.key === '+' || event.key === '=') && !typing) {
        setScale((value) => Math.min(1.4, value + 0.1))
      } else if (event.key === '-' && !typing) {
        setScale((value) => Math.max(0.45, value - 0.1))
      } else if (event.key === 'Escape' && !typing) {
        if (!contextMenu && terminalSessionId) setSurface(closeTerminal)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [centerView, contextMenu, fitView, graph?.nodes, graph?.sessions, nodes, positions, selectedId, terminalSessionId])

  async function addChild(parent: WorkNode) {
    setBusy(true)
    setError('')
    try {
      const node = await api<WorkNode>(`/api/workspaces/${parent.workspaceId}/nodes`, {
        method: 'POST',
        body: JSON.stringify({
          parentId: parent.id,
          title: 'New node',
          type: 'note',
        }),
      })
      setGraph((current) => current ? { ...current, nodes: [...current.nodes, node] } : current)
      setSelectedId(node.id)
      setSurface(selectNodeSurface(null))
      setRenamingId(node.id)
      setRenameTitle(node.title)
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Unable to add node')
    } finally {
      setBusy(false)
    }
  }

  async function duplicateNode(node: WorkNode) {
    const input = duplicateNodeInput(node)
    if (!input) return
    setBusy(true)
    setError('')
    try {
      const copy = await api<WorkNode>(`/api/workspaces/${node.workspaceId}/nodes`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
      setGraph((current) => current ? { ...current, nodes: [...current.nodes, copy] } : current)
      setSelectedId(copy.id)
      setSurface(selectNodeSurface(null))
    } catch (copyError) {
      setError(copyError instanceof Error ? copyError.message : 'Unable to duplicate node')
    } finally {
      setBusy(false)
    }
  }

  async function saveNode(nodeId: string, changes: NodePatch) {
    setError('')
    if (demoMode) {
      setGraph((current) => current ? {
        ...current,
        nodes: current.nodes.map((node) => node.id === nodeId ? { ...node, ...changes, doneAt: changes.doneAt === null ? undefined : changes.doneAt ?? node.doneAt, updatedAt: new Date().toISOString() } : node),
      } : current)
      return
    }
    try {
      const updated = await api<WorkNode>(`/api/nodes/${nodeId}`, {
        method: 'PATCH',
        body: JSON.stringify(changes),
      })
      setGraph((current) => current ? {
        ...current,
        nodes: current.nodes.map((node) => node.id === updated.id ? { ...node, ...updated, notes: node.notes, steps: node.steps } : node),
      } : current)
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : 'Unable to update node')
      await loadWorkspace()
    }
  }

  function replaceNodeNote(nodeId: string, note: NodeNoteEntry) {
    const merge = (notes: readonly NodeNoteEntry[] | undefined) => [note, ...(notes ?? []).filter((item) => item.id !== note.id)].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    setGraph((current) => current ? { ...current, nodes: current.nodes.map((node) => node.id === nodeId ? { ...node, notes: merge(node.notes).slice(0, 6) } : node) } : current)
    setFullNodeNotes((current) => ({ ...current, [nodeId]: merge(current[nodeId] ?? graph?.nodes.find((item) => item.id === nodeId)?.notes) }))
  }

  async function addNodeNote(nodeId: string, draft: NodeNoteDraft) {
    setError('')
    if (demoMode) {
      replaceNodeNote(nodeId, { id: `demo-note-${Date.now()}`, nodeId, kind: draft.url ? 'link' : 'text', provider: draft.url ? 'web' : 'note', ...draft, createdBy: 'human', updatedBy: 'human', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      return
    }
    try {
      const response = await api<{ note: NodeNoteEntry }>(`/api/nodes/${nodeId}/notes`, {
        method: 'POST',
        body: JSON.stringify({ ...draft, kind: draft.url ? 'link' : 'text' }),
      })
      replaceNodeNote(nodeId, response.note)
    } catch (noteError) {
      setError(noteError instanceof Error ? noteError.message : 'Unable to add node note')
      throw noteError
    }
  }

  async function updateNodeNote(nodeId: string, noteId: string, draft: NodeNoteDraft) {
    setError('')
    if (demoMode) {
      const existing = (fullNodeNotes[nodeId] ?? graph?.nodes.find((node) => node.id === nodeId)?.notes)?.find((note) => note.id === noteId)
      if (existing) replaceNodeNote(nodeId, { ...existing, ...draft, updatedBy: 'human', updatedAt: new Date().toISOString() })
      return
    }
    try {
      const response = await api<{ note: NodeNoteEntry }>(`/api/nodes/${nodeId}/notes/${noteId}`, {
        method: 'PATCH', body: JSON.stringify(draft),
      })
      replaceNodeNote(nodeId, response.note)
    } catch (noteError) {
      setError(noteError instanceof Error ? noteError.message : 'Unable to edit node note')
      throw noteError
    }
  }

  async function deleteNodeNote(nodeId: string, noteId: string) {
    setError('')
    if (demoMode) {
      setGraph((current) => current ? { ...current, nodes: current.nodes.map((node) => node.id === nodeId ? { ...node, notes: node.notes?.filter((note) => note.id !== noteId) } : node) } : current)
      setFullNodeNotes((current) => ({ ...current, [nodeId]: (current[nodeId] ?? []).filter((note) => note.id !== noteId) }))
      return
    }
    try {
      await api(`/api/nodes/${nodeId}/notes/${noteId}`, { method: 'DELETE' })
      setGraph((current) => current ? { ...current, nodes: current.nodes.map((node) => node.id === nodeId ? { ...node, notes: node.notes?.filter((note) => note.id !== noteId) } : node) } : current)
      setFullNodeNotes((current) => ({ ...current, [nodeId]: (current[nodeId] ?? []).filter((note) => note.id !== noteId) }))
    } catch (noteError) {
      setError(noteError instanceof Error ? noteError.message : 'Unable to delete node note')
      throw noteError
    }
  }

  async function markNodeTodo(node: WorkNode) {
    await saveNode(node.id, { type: 'todo', doneAt: null })
    setContextMenu(null)
  }

  async function markNodeDone(node: WorkNode) {
    await saveNode(node.id, { type: 'todo', doneAt: new Date().toISOString() })
    setContextMenu(null)
  }

  async function setAgentStatus(sessionId: string, state: AgentStatusOverride) {
    setError('')
    try {
      const response = await api<{ activity: NonNullable<TerminalSession['agent']> }>(`/api/sessions/${sessionId}/agent/status`, {
        method: 'POST',
        body: JSON.stringify({ state }),
      })
      setGraph((current) => current ? {
        ...current,
        sessions: current.sessions.map((item) => item.id === sessionId ? { ...item, agent: response.activity } : item),
      } : current)
      setContextMenu(null)
    } catch (statusError) {
      setError(statusError instanceof Error ? statusError.message : 'Unable to update agent status')
      await loadWorkspace()
    }
  }

  async function createAgentChannel(sourceNodeId: string, targetNodeId: string) {
    if (!graph || sourceNodeId === targetNodeId) return
    setBusy(true)
    setError('')
    try {
      const response = await api<{ channel: NonNullable<WorkspaceGraph['channels']>[number] }>(`/api/workspaces/${graph.workspace.id}/agent-channels`, {
        method: 'POST',
        body: JSON.stringify({ sourceNodeId, targetNodeId }),
      })
      setGraph((current) => current ? {
        ...current,
        channels: [...(current.channels ?? []).filter((channel) => channel.id !== response.channel.id), response.channel],
      } : current)
      setPendingChannelNodeId(null)
      setContextMenu(null)
    } catch (channelError) {
      setError(channelError instanceof Error ? channelError.message : 'Unable to create agent channel')
      await loadWorkspace()
    } finally {
      setBusy(false)
    }
  }

  async function closeAgentChannel(channelId: string) {
    setBusy(true)
    setError('')
    try {
      await api(`/api/agent-channels/${channelId}`, { method: 'DELETE', body: '{}' })
      setGraph((current) => current ? { ...current, channels: (current.channels ?? []).filter((channel) => channel.id !== channelId) } : current)
    } catch (channelError) {
      setError(channelError instanceof Error ? channelError.message : 'Unable to close agent channel')
      await loadWorkspace()
    } finally {
      setBusy(false)
    }
  }

  async function pasteNoteImage(event: ReactClipboardEvent<HTMLTextAreaElement>, node: WorkNode) {
    const file = imageFileFromClipboard(event.clipboardData)
    if (!file) return
    event.preventDefault()
    setError('')
    try {
      const uploaded = await uploadImageAttachment(file)
      const textarea = event.currentTarget
      const inserted = insertMarkdownAtSelection(textarea.value, uploaded.markdown, textarea.selectionStart, textarea.selectionEnd)
      textarea.value = inserted.value
      textarea.setSelectionRange(inserted.cursor, inserted.cursor)
      await saveNode(node.id, { note: inserted.value })
    } catch (pasteError) {
      setError(pasteError instanceof Error ? pasteError.message : 'Unable to paste image')
    }
  }

  function startRename(node: WorkNode) {
    setSelectedId(node.id)
    setRenamingId(node.id)
    setRenameTitle(node.title)
  }

  function finishRename(node: WorkNode) {
    const nextTitle = renameTitle.trim()
    setRenamingId(null)
    if (nextTitle && nextTitle !== node.title) void saveNode(node.id, { title: nextTitle })
  }

  async function reorderNode(movedId: string, targetId: string, position: ReorderPosition) {
    setGraph((current) => current ? { ...current, nodes: reorderSiblings(current.nodes, movedId, targetId, position) } : current)
    if (demoMode) return
    try {
      const response = await api<{ nodes: WorkNode[] }>(`/api/nodes/${movedId}/reorder`, {
        method: 'POST',
        body: JSON.stringify({ targetId, position }),
      })
      const updated = new Map(response.nodes.map((node) => [node.id, node]))
      setGraph((current) => current ? { ...current, nodes: current.nodes.map((node) => updated.get(node.id) ?? node) } : current)
    } catch (reorderError) {
      setError(reorderError instanceof Error ? reorderError.message : 'Unable to reorder node')
      await loadWorkspace()
    }
  }

  async function reparentNode(movedId: string, parentId: string) {
    setError('')
    setGraph((current) => current ? {
      ...current,
      nodes: current.nodes.map((node) => node.id === movedId ? {
        ...node, parentId,
        sortOrder: Math.max(-1, ...current.nodes.filter((child) => child.parentId === parentId).map((child) => child.sortOrder)) + 1,
      } : node),
    } : current)
    setCollapsed((current) => { const next = new Set(current); next.delete(parentId); return next })
    if (demoMode) return
    try {
      const updated = await api<WorkNode>(`/api/nodes/${movedId}/reparent`, {
        method: 'POST', body: JSON.stringify({ parentId }),
      })
      setGraph((current) => current ? { ...current, nodes: current.nodes.map((node) => node.id === movedId ? { ...node, ...updated, notes: node.notes, steps: node.steps } : node) } : current)
    } catch (moveError) {
      await loadWorkspace()
      setError(moveError instanceof Error ? moveError.message : 'Unable to move node')
    }
  }

  function beginNodeReorder(event: ReactPointerEvent<HTMLElement>, node: WorkNode) {
    const target = event.target as HTMLElement
    if (event.button !== 0 || !node.parentId || renamingId === node.id || target.closest('input, .node-add-action')) return
    nodePointerRef.current = { pointerId: event.pointerId, nodeId: node.id, x: event.clientX, y: event.clientY, dragging: false }
    target.setPointerCapture(event.pointerId)
  }

  function moveNodeReorder(event: ReactPointerEvent<HTMLElement>) {
    const drag = nodePointerRef.current
    if (!drag || drag.pointerId !== event.pointerId || !graph) return
    if (!drag.dragging) {
      if (!dragIntent({ x: drag.x, y: drag.y }, { x: event.clientX, y: event.clientY })) return
      drag.dragging = true
      nodeDragRef.current = drag.nodeId
      clearHoverLeaveTimer()
      suppressNodeClick.current = true
      setDraggedId(drag.nodeId)
    }
    event.preventDefault()
    const element = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-node-id]')
    const next = element?.dataset.nodeId && canvasRef.current?.contains(element)
      ? nodeDropTarget(activeGraphNodes, drag.nodeId, element.dataset.nodeId, event.clientY, element.getBoundingClientRect())
      : null
    nodeDropRef.current = next
    setDropTarget(next)
  }

  function endNodeReorder(event: ReactPointerEvent<HTMLElement>) {
    const drag = nodePointerRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.dragging) moveNodeReorder(event)
    const target = nodeDropRef.current
    const intent = pointerReleaseIntent(drag.dragging, Boolean(target))
    if (intent === 'reorder' && target) {
      if (target.position === 'inside') void reparentNode(drag.nodeId, target.id)
      else void reorderNode(drag.nodeId, target.id, target.position)
    }
    if (intent === 'activate') {
      const node = activeGraphNodes.find((item) => item.id === drag.nodeId)
      if (node) selectNode(node)
      suppressNodeClick.current = true
    }
    resetNodeDrag()
  }

  function cancelNodeReorder(event: ReactPointerEvent<HTMLElement>) {
    if (nodePointerRef.current?.pointerId !== event.pointerId) return
    resetNodeDrag()
  }

  function resetNodeDrag() {
    nodePointerRef.current = null
    nodeDragRef.current = null
    nodeDropRef.current = null
    setDraggedId(null)
    setDropTarget(null)
    setHoveredId(null)
    window.setTimeout(() => { suppressNodeClick.current = false }, 0)
  }

  function selectNode(node: WorkNode) {
    setContextMenu(null)
    setSelectedId(node.id)
    setSurface(selectNodeSurface(openableSessionIdForNode(graph?.sessions ?? [], node.id)))
  }

  function openAgentAlert(alert: AgentNotification) {
    setAgentAlerts((current) => current.filter((item) => item.sessionId !== alert.sessionId || item.key !== alert.key))
    setSelectedId(alert.nodeId)
    setSurface((current) => openTerminalSurface(current, alert.sessionId))
  }

  function openNodeContextMenu(event: React.MouseEvent<HTMLElement>, node: WorkNode) {
    event.preventDefault()
    event.stopPropagation()
    setSelectedId(node.id)
    setContextMenu({ nodeId: node.id, x: event.clientX, y: event.clientY })
  }

  function clearHoverLeaveTimer() {
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current)
      hoverLeaveTimerRef.current = null
    }
  }

  function hoveredNodeContainsPoint(nodeId: string, clientX: number, clientY: number) {
    const element = nodeElementRefs.current.get(nodeId)
    if (!element) return false
    return containsPoint(inflateRect(element.getBoundingClientRect()), { x: clientX, y: clientY })
  }

  function scheduleHoverClear(nodeId: string) {
    clearHoverLeaveTimer()
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      hoverLeaveTimerRef.current = null
      setHoveredId((current) => clearHoveredNodeAfterGrace(current, nodeId))
    }, NODE_HOVER_LEAVE_GRACE_MS)
  }

  function enterNodeHover(nodeId: string) {
    clearHoverLeaveTimer()
    if (!nodeDragRef.current && settings['mindmap.expandOnHover']) setHoveredId(nodeId)
  }

  function leaveNodeHover(nodeId: string, event: React.MouseEvent<HTMLElement>) {
    if (nodeDragRef.current) return
    if (hoveredNodeContainsPoint(nodeId, event.clientX, event.clientY)) return
    scheduleHoverClear(nodeId)
  }

  function toggleNodeCollapsed(nodeId: string) {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(nodeId)) next.delete(nodeId)
      else next.add(nodeId)
      return next
    })
  }

  function beginPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, input, select, textarea, a, .canvas-toolbar, .canvas-legend, .node-notes-preview')) return
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y }
    event.currentTarget.setPointerCapture(event.pointerId)
    setPanning(true)
  }

  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    setPan(dragPan({ x: drag.panX, y: drag.panY }, { x: drag.x, y: drag.y }, { x: event.clientX, y: event.clientY }))
  }

  function endPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragRef.current?.pointerId !== event.pointerId) return
    dragRef.current = null
    setPanning(false)
  }

  function beginCanvasTouch(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = touchPointersRef.current
    if (!pointers.size) suppressPinchClickRef.current = false
    if (event.pointerType !== 'touch' || (event.target as HTMLElement).closest('.canvas-toolbar, input, select, textarea, a')) return
    const bounds = event.currentTarget.getBoundingClientRect()
    pointers.set(event.pointerId, { x: event.clientX - bounds.left, y: event.clientY - bounds.top })
    if (pointers.size < 2 && !touchPinchRef.current) return
    event.preventDefault()
    event.stopPropagation()
    if (pointers.size === 2) {
      const [first, second] = pointers.values()
      touchPinchRef.current = { points: [first, second], pan, scale }
    }
    // A second finger takes over from either canvas panning or node dragging.
    dragRef.current = null
    setPanning(false)
    clearHoverLeaveTimer()
    resetNodeDrag()
    setContextMenu(null)
    suppressPinchClickRef.current = true
    for (const id of pointers.keys()) event.currentTarget.setPointerCapture(id)
  }

  function moveCanvasTouch(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = touchPointersRef.current
    if (!pointers.has(event.pointerId)) return
    const bounds = event.currentTarget.getBoundingClientRect()
    pointers.set(event.pointerId, { x: event.clientX - bounds.left, y: event.clientY - bounds.top })
    const pinch = touchPinchRef.current
    if (!pinch) return
    event.preventDefault()
    event.stopPropagation()
    if (pointers.size < 2) return
    const [first, second] = pointers.values()
    const next = pinchView(pinch.pan, pinch.scale, pinch.points, [first, second])
    setPan(next.pan)
    setScale(next.scale)
  }

  function endCanvasTouch(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = touchPointersRef.current
    if (!pointers.delete(event.pointerId) || !touchPinchRef.current) return
    event.stopPropagation()
    // Keep the remaining finger inert until released, so a pinch cannot drop or open a node.
    if (!pointers.size) touchPinchRef.current = null
    else if (pointers.size >= 2) {
      const [first, second] = pointers.values()
      touchPinchRef.current = { points: [first, second], pan, scale }
    }
  }

  function openTerminal(id: string) {
    setSurface((current) => settings['terminal.defaultPlacement'] === 'floating'
      ? { rightPanel: current.rightPanel ?? 'details', terminalSessionId: id, terminalFloating: true }
      : openTerminalSurface(current, id))
  }

  function openAttachedTerminal(attached: TerminalSession, node?: WorkNode) {
    workspaceRevisionRef.current += 1
    setGraph((current) => current ? withAttachedSession(current, attached, node) : current)
    setSelectedId(attached.nodeId)
    openTerminal(attached.id)
  }

  async function enableAgentNotifications() {
    if (!('Notification' in window)) return
    setNotificationPermission(await Notification.requestPermission())
  }

  async function testSystemNotification() {
    const result = await sendTestSystemNotification('Notification' in window ? Notification : undefined, () => window.focus())
    if ('Notification' in window) setNotificationPermission(Notification.permission)
    return result
  }

  function toggleSessionManager() {
    const opening = rightPanel !== 'sessions'
    setSurface((current) => openRightPanel(current, 'sessions'))
    if (opening) void loadWorkspace()
  }

  function beginTerminalResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    splitDragRef.current = event.pointerId
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function resizeTerminal(event: ReactPointerEvent<HTMLDivElement>) {
    if (splitDragRef.current !== event.pointerId || !workspaceRef.current) return
    const bounds = workspaceRef.current.getBoundingClientRect()
    setSettings((current) => ({ ...current, 'terminal.splitPercent': normalizeTerminalSplit(((event.clientX - bounds.left) / bounds.width) * 100) }))
  }

  function endTerminalResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (splitDragRef.current === event.pointerId) splitDragRef.current = null
  }

  async function attachTerminal(startFresh = false, nodeId = selected?.id) {
    const target = graph?.nodes.find((node) => node.id === nodeId)
    if (!target || terminalRequest) return
    setBusy(true)
    setError('')
    const suspended = graph?.sessions.some((item) => item.nodeId === target.id && item.status === 'suspended')
    setTerminalRequest({ nodeId: target.id, title: target.title, label: startFresh ? 'Starting terminal…' : suspended ? 'Resuming terminal…' : 'Attaching terminal…' })
    try {
      const response = await api<{ session: TerminalSession }>(`/api/nodes/${target.id}/session${startFresh ? '/new' : ''}`, {
        method: 'POST',
        body: JSON.stringify({ cwd: target.repoPath, backend: settings['terminal.backend'] }),
      })
      openAttachedTerminal(response.session)
    } catch (attachError) {
      setError(attachError instanceof Error ? attachError.message : 'Unable to attach terminal')
    } finally {
      setTerminalRequest(null)
      setBusy(false)
    }
  }

  async function stopSession(sessionId = session?.id, action: 'stop' | 'suspend' = 'stop') {
    if (!sessionId) return
    setBusy(true)
    setError('')
    try {
      const { session: updated } = await api<{ session: TerminalSession }>(`/api/sessions/${sessionId}/${action}`, { method: 'POST', body: '{}' })
      workspaceRevisionRef.current++
      workspacePayloadRef.current = null
      setSurface((current) => current.terminalSessionId === sessionId ? closeTerminal(current) : current)
      setContextMenu(null)
      setConfirmStopSession(null)
      setGraph((current) => current ? {
        ...current,
        sessions: current.sessions.map((item) => item.id === sessionId ? { ...item, ...updated, runtimeExists: false } : item),
      } : current)
    } catch (error) {
      setError(error instanceof Error ? error.message : `Unable to ${action} session`)
    } finally {
      setBusy(false)
    }
  }

  async function recoverAgentSession(sessionId: string) {
    const target = graph?.nodes.find((node) => node.id === graph.sessions.find((item) => item.id === sessionId)?.nodeId)
    if (target) setTerminalRequest({ nodeId: target.id, title: target.title, label: 'Resuming agent…' })
    setBusy(true)
    setError('')
    try {
      const response = await api<{ session: TerminalSession }>(`/api/sessions/${sessionId}/recover-agent`, { method: 'POST', body: '{}' })
      openAttachedTerminal(response.session)
    } catch (recoverError) {
      setError(recoverError instanceof Error ? recoverError.message : 'Unable to recover agent session')
    } finally {
      setTerminalRequest(null)
      setBusy(false)
    }
  }

  async function recoverAllAgents() {
    if (!graph || bulkRecoverableAgentCount < 2) return
    setBusy(true)
    setError('')
    try {
      const result = await api<{ recovered: string[]; failed: Array<{ sessionId: string; error: string }> }>(`/api/workspaces/${graph.workspace.id}/recover-agents`, {
        method: 'POST',
        body: '{}',
      })
      setConfirmRecoverAllAgents(false)
      setBulkRecoveryToast({
        title: 'Agent recovery finished',
        body: `Recovered ${result.recovered.length}, failed ${result.failed.length}`,
      })
      await loadWorkspace()
    } catch (recoverError) {
      setError(recoverError instanceof Error ? recoverError.message : 'Unable to recover agent sessions')
    } finally {
      setBusy(false)
    }
  }

  async function restartSessions(sessionId?: string) {
    if (!graph || busy || restartingSession || graph.restartProgress) return
    setRestartingSession(sessionId ?? 'all')
    workspaceRevisionRef.current += 1
    setError('')
    try {
      let body: string
      if (sessionId) {
        await api(`/api/sessions/${sessionId}/restart`, { method: 'POST', body: '{}' })
        body = 'Session restarted. Idle time preserved.'
      } else {
        const result = await api<{ restarted: string[]; failed: Array<{ sessionId: string; error: string }> }>(`/api/workspaces/${graph.workspace.id}/restart-sessions`, { method: 'POST', body: '{}' })
        body = `Restarted ${result.restarted.length}, failed ${result.failed.length}. Idle times preserved.`
        if (result.failed.length) body += ' ' + result.failed.map((failure) => {
          const item = graph.sessions.find((candidate) => candidate.id === failure.sessionId)
          return `${graph.nodes.find((node) => node.id === item?.nodeId)?.title ?? failure.sessionId}: ${failure.error}`
        }).join('; ')
      }
      workspaceRevisionRef.current += 1
      await loadWorkspace()
      setBulkRecoveryToast({ title: 'Session restart finished', body })
    } catch (restartError) {
      await loadWorkspace()
      setError(restartError instanceof Error ? restartError.message : 'Unable to restart sessions')
    } finally {
      setRestartingSession(null)
    }
  }

  async function stopOrphan(backend: TerminalBackend, runtimeName: string) {
    setBusy(true)
    setError('')
    try {
      await api('/api/sessions/stop-orphan', { method: 'POST', body: JSON.stringify({ backend, runtimeName }) })
      if (activeTerminal?.backend === backend && activeTerminal.runtimeName === runtimeName) setSurface(closeTerminal)
      setConfirmStopSession(null)
      await loadWorkspace()
    } catch (stopError) {
      setError(stopError instanceof Error ? stopError.message : 'Unable to stop terminal session')
    } finally {
      setBusy(false)
    }
  }

  async function adoptOrphan(backend: TerminalBackend, runtimeName: string, createNode: boolean) {
    if (!graph || !selected) return
    setBusy(true)
    setError('')
    try {
      let target = selected
      if (createNode) {
        const root = graph.nodes.find((node) => node.id === graph.workspace.rootNodeId)
        if (!root) throw new Error('Workspace root not found')
        target = await api<WorkNode>(`/api/workspaces/${graph.workspace.id}/nodes`, {
          method: 'POST',
          body: JSON.stringify({
            parentId: root.id,
            title: runtimeName.replace(/^muxmap-?/, '') || 'Orphan terminal',
            type: 'terminal',
          }),
        })
      }
      const response = await api<{ session: TerminalSession }>('/api/sessions/adopt-orphan', {
        method: 'POST',
        body: JSON.stringify({ nodeId: target.id, backend, runtimeName }),
      })
      openAttachedTerminal(response.session, target)
    } catch (adoptError) {
      setError(adoptError instanceof Error ? adoptError.message : 'Unable to adopt terminal session')
    } finally {
      setBusy(false)
    }
  }

  async function deleteNode(nodeId: string, stopSessionWithNode: boolean) {
    if (!graph || nodeId === graph.workspace.rootNodeId) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/nodes/${nodeId}`, {
        method: 'DELETE',
        body: JSON.stringify({ stopSession: stopSessionWithNode }),
      })
      setSelectedId(graph.workspace.rootNodeId)
      setSurface(closeTerminal)
      setDeleteNodeId(null)
      setContextMenu(null)
      await loadWorkspace()
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : 'Unable to delete node')
    } finally {
      setBusy(false)
    }
  }

  async function deleteSelected(stopSessionWithNode: boolean) {
    if (!selected) return
    await deleteNode(selected.id, stopSessionWithNode)
  }

  async function deleteArchivedNode(nodeId: string, stopSessionWithNode: boolean) {
    setBusy(true)
    setError('')
    try {
      await api(`/api/nodes/${nodeId}`, {
        method: 'DELETE',
        body: JSON.stringify({ stopSession: stopSessionWithNode }),
      })
      await loadWorkspace()
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : 'Unable to delete archived node')
    } finally {
      setBusy(false)
    }
  }

  async function archiveNode(nodeId: string) {
    if (!graph || nodeId === graph.workspace.rootNodeId) return
    const parentId = graph.nodes.find((node) => node.id === nodeId)?.parentId ?? graph.workspace.rootNodeId
    setBusy(true)
    setError('')
    try {
      await api(`/api/nodes/${nodeId}/archive`, { method: 'POST', body: '{}' })
      setSelectedId(parentId)
      setSurface({ rightPanel: 'details', terminalSessionId: null, terminalFloating: false })
      setContextMenu(null)
      await loadWorkspace()
    } catch (archiveError) {
      setError(archiveError instanceof Error ? archiveError.message : 'Unable to archive node')
    } finally {
      setBusy(false)
    }
  }

  async function restoreNode(nodeId: string) {
    setBusy(true)
    setError('')
    try {
      await api(`/api/nodes/${nodeId}/restore`, { method: 'POST', body: '{}' })
      await loadWorkspace()
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : 'Unable to restore node')
    } finally {
      setBusy(false)
    }
  }

  const updateSessionStatus = useCallback((id: string, status: TerminalSession['status']) => {
    setGraph((current) => current ? {
      ...current,
      sessions: current.sessions.map((item) => item.id === id ? { ...item, status } : item),
    } : current)
  }, [])

  const updateAgentActivity = useCallback((id: string, agent: AgentActivity) => {
    workspaceRevisionRef.current += 1
    setGraph((current) => current ? {
      ...current,
      sessions: current.sessions.map((item) => item.id === id ? { ...item, agent } : item),
    } : current)
  }, [])

  function toggleCollapsed() {
    if (!selected) return
    toggleNodeCollapsed(selected.id)
  }

  if (!graph) {
    return (
      <main className="load-state">
        {error ? <><h1>Workspace unavailable</h1><p>{error}</p><button type="button" onClick={() => void loadWorkspace()}>Retry</button></> : <><span className="skeleton wide" /><span className="skeleton" /></>}
      </main>
    )
  }

  if (activeGraphNodes.length === 0) {
    return <main className="load-state"><h1>Workspace is empty</h1><p>Create a root node in the database to continue.</p></main>
  }

  const hasActiveChildren = selected ? activeGraphNodes.some((node) => node.parentId === selected.id) : false
  const hasChildren = selected ? graph.nodes.some((node) => node.parentId === selected.id) : false
  const branchHasSession = selected ? branchHasLiveSession(graph.nodes, graph.sessions, selected.id) : false
  const contextCount = selected ? [selected.project, selected.jiraKey, selected.repoPath, selected.note].filter(Boolean).length : 0
  const terminalPanel = activeTerminal && activeTerminalNode ? (
    demoMode ? (
      <section
        className={`terminal terminal-window terminal-demo ${terminalFloating ? 'is-floating' : 'is-docked'}`}
        role="dialog"
        aria-label={`Demo terminal for ${activeTerminalNode.title}`}
        style={{ '--accent': activeTerminalNode.color, '--accent-soft': `color-mix(in srgb, ${activeTerminalNode.color} 20%, transparent)`, opacity: settings['terminal.opacity'] / 100 } as CSSProperties}
      >
        <div className="terminal-header">
          <div className="terminal-title is-static" title={activeTerminal.runtimeName}><span className="terminal-node-link"><Link2Icon /> linked</span><strong>{activeTerminalNode.title}</strong><span className="terminal-session-name">{activeTerminal.runtimeName}</span></div>
          <div className="terminal-actions">
            <span className={`runtime-state ${activeTerminal.agent ? `is-${activeTerminal.agent.state}` : 'is-running'}`} title="Demo terminal">{activeTerminal.agent && <AgentIcon kind={activeTerminal.agent.kind} />}{activeTerminal.agent ? agentStatusText(activeTerminal.agent) : 'Demo terminal'}</span>
            <span className="terminal-action-divider" aria-hidden="true" />
            <button className="terminal-icon-button terminal-float-action" type="button" onClick={() => setSurface(floatTerminal)} aria-label={terminalFloating ? 'Dock terminal' : 'Float terminal'} title={terminalFloating ? 'Dock terminal' : 'Float terminal'}>{terminalFloating ? <DrawingPinIcon /> : <OpenInNewWindowIcon />}</button>
            <button className="terminal-icon-button" type="button" onClick={() => setSurface(closeTerminal)} aria-label="Close demo terminal" title="Close"><Cross2Icon /></button>
          </div>
        </div>
        <div className="terminal-demo-screen" aria-label="Demo terminal output">
          <code><span>$</span> muxmap agent status --node {activeTerminalNode.jiraKey ?? activeTerminalNode.title}</code>
          <code><span>●</span> {activeTerminal.agent ? agentStatusText(activeTerminal.agent) : 'Terminal ready'} · {activeTerminal.backend} · {compactPath(activeTerminal.cwd)}</code>
          <code><span>$</span> npm test -- --changed</code>
          <code><span>✓</span> graph layout keeps 13 visible nodes readable</code>
          <code><span>✓</span> terminal binding survives refresh and window close</code>
          <code><span>→</span> waiting on the selected node context</code>
        </div>
        <div className="terminal-command-box is-demo"><label><textarea value="Demo mode uses synthetic data for screenshots." readOnly rows={3} /></label><div className="terminal-command-actions"><button className="is-send" type="button" disabled>Send</button></div></div>
      </section>
    ) : nodeHasLiveSession(activeTerminal) ? (
      <Suspense fallback={<section className={`terminal terminal-window terminal-loading ${terminalFloating ? 'is-floating' : 'is-docked'}`} role="status" aria-busy="true" aria-label="Loading terminal"><strong>Loading terminal…</strong><span /><span /></section>}>
        <TerminalPanel
          key={activeTerminal.id}
          session={activeTerminal}
          node={activeTerminalNode}
          opacity={settings['terminal.opacity']}
          fontSize={settings['terminal.fontSize']}
          cursorBlink={settings['terminal.cursorBlink']}
          scrollback={settings['terminal.scrollback']}
          wheelMode={settings['terminal.wheelMode']}
          precisionScrollMultiplier={settings['terminal.precisionScrollMultiplier']}
          discreteScrollMultiplier={settings['terminal.discreteScrollMultiplier']}
          dedupeRepeatedInput={settings['terminal.dedupeRepeatedInput']}
          floating={terminalFloating}
          onToggleFloating={() => setSurface(floatTerminal)}
          onStatus={updateSessionStatus}
          onAgentActivity={updateAgentActivity}
          onError={setError}
          onStop={() => void stopSession(activeTerminal.id)}
          onClose={() => setSurface(closeTerminal)}
          onUpdate={(changes) => void saveNode(activeTerminalNode.id, changes)}
          disabled={busy}
        />
      </Suspense>
    ) : activeTerminal.status === 'suspended' ? (
      <section
        className={`terminal terminal-window terminal-suspended ${terminalFloating ? 'is-floating' : 'is-docked'}`}
        role="dialog"
        aria-label={`Suspended terminal for ${activeTerminalNode.title}`}
        style={{ '--accent': activeTerminalNode.color, '--accent-soft': `color-mix(in srgb, ${activeTerminalNode.color} 20%, transparent)`, opacity: settings['terminal.opacity'] / 100 } as CSSProperties}
      >
        <div className="terminal-header">
          <div className="terminal-title is-static" title={activeTerminal.runtimeName}><span className="terminal-node-link"><Link2Icon /> linked</span><strong>{activeTerminalNode.title}</strong><span className="terminal-session-name">{activeTerminal.runtimeName}</span></div>
          <div className="terminal-actions">
            <span className={`runtime-state is-suspended ${activeTerminal.agent ? `has-agent is-${activeTerminal.agent.state}` : ''}`} title={activeTerminal.agent ? agentStatusText(activeTerminal.agent) : 'Terminal suspended'}>{activeTerminal.agent && <AgentIcon kind={activeTerminal.agent.kind} />}{activeTerminal.agent ? agentStatusText(activeTerminal.agent) : 'suspended'}</span>
            <span className="terminal-action-divider" aria-hidden="true" />
            <button className="terminal-icon-button terminal-float-action" type="button" onClick={() => setSurface(floatTerminal)} aria-label={terminalFloating ? 'Dock terminal' : 'Float terminal'} title={terminalFloating ? 'Dock terminal' : 'Float terminal'}>{terminalFloating ? <DrawingPinIcon /> : <OpenInNewWindowIcon />}</button>
            <button className="terminal-icon-button" type="button" onClick={() => setSurface(closeTerminal)} aria-label="Close suspended terminal" title="Close"><Cross2Icon /></button>
          </div>
        </div>
        <div className="terminal-suspended-body">
          <div className="terminal-suspended-card">
            <span className="terminal-suspended-icon">{activeTerminal.agent ? <AgentIcon kind={activeTerminal.agent.kind} /> : <PauseIcon />}</span>
            <h3>Terminal suspended</h3>
            <p>MuxMap released this {activeTerminal.backend} runtime to save memory. Resume will recreate the terminal with the same session binding.</p>
            <button className="attach-button" type="button" onClick={() => void attachTerminal(false, activeTerminalNode.id)} disabled={busy}>Resume terminal</button>
          </div>
        </div>
      </section>
    ) : null
  ) : null
  const terminalDocked = Boolean(terminalPanel && !terminalFloating)
  const sidePanelOpen = Boolean(rightPanel && !terminalDocked)
  const background = gridBackground(pan, scale)
  const platform = graph.runtime?.platform ?? clientPlatform

  return (
    <main className={`app-shell density-${settings['workbench.density']} ${settings['workbench.reduceMotion'] ? 'reduce-motion' : ''}`}>
      <header className="topbar">
        <a className="brand" href="#workspace" aria-label="MuxMap workspace"><img className="brand-mark" src="/favicon.svg" alt="" /><span>MuxMap</span></a>
        <label className="search-box">
          <span>Search</span>
          <input ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Title or Jira key" />
          <kbd>/</kbd>
        </label>
        <div className="topbar-status" aria-label="Workspace status">
          {demoMode && <span className="demo-badge">Demo data</span>}
          <span>{activeGraphNodes.length} nodes</span>
          {agentCount > 0 && <span>{agentCount} agents</span>}
          {channels.length > 0 && <span>{channels.length} channels</span>}
          <button type="button" onClick={() => setSurface((current) => openRightPanel(current, 'archive'))} aria-expanded={rightPanel === 'archive'} aria-label={`${archivedCount} archived nodes`} title="Archive"><ArchiveIcon /><span>{archivedCount} archived</span></button>
          <button type="button" onClick={toggleSessionManager} aria-expanded={rightPanel === 'sessions'} aria-label="Terminal sessions" title="Terminal sessions">
            <DesktopIcon /><span>{graph.sessions.filter(nodeHasLiveSession).length + orphans.length + selfHosting.length} sessions{orphans.length > 0 ? ` · ${orphans.length} orphan` : ''}{selfHosting.length > 0 ? ` · ${selfHosting.length} self-hosting` : ''}</span>
          </button>
          <button className="settings-trigger" type="button" onClick={() => setSurface((current) => openRightPanel(current, 'settings'))} aria-expanded={rightPanel === 'settings'} aria-label="Settings" title="Settings"><GearIcon /><span>Settings</span></button>
        </div>
      </header>

      {error && <div className="error-banner" role="alert"><span>{error}</span><button type="button" onClick={() => setError('')}>Dismiss</button></div>}

      {agentAlerts.length > 0 && (
        <div className="agent-alerts" aria-label="Agent notifications" aria-live="polite">
          {agentAlerts.map((alert) => (
            <article className={`agent-alert is-${alert.key.split(':')[0]}`} key={`${alert.sessionId}:${alert.key}`}>
              <button className="agent-alert-open" type="button" onClick={() => openAgentAlert(alert)}>
                <strong>{alert.title}</strong>
                <span>{alert.body}</span>
              </button>
              <button className="agent-alert-dismiss" type="button" onClick={() => setAgentAlerts((current) => current.filter((item) => item.sessionId !== alert.sessionId || item.key !== alert.key))} aria-label={`Dismiss ${alert.title}`} title="Dismiss"><Cross2Icon /></button>
            </article>
          ))}
        </div>
      )}

      {restartingSession && !terminalRequest && <div className="bulk-recovery-toast terminal-request-status" role="status">
        <div><strong>{restartingSession === 'all' ? 'Restarting terminals' : 'Restarting terminal'}</strong>
          {graph.restartProgress && <span>{graph.restartProgress.completed} of {graph.restartProgress.total} processed</span>}
          <progress aria-label="Restart progress" value={graph.restartProgress?.completed} max={graph.restartProgress?.total || 1} />
        </div>
      </div>}
      {terminalRequest && <div className="bulk-recovery-toast terminal-request-status" role="status"><div><strong>{terminalRequest.label}</strong><span>{terminalRequest.title}</span><progress aria-label={terminalRequest.label} /></div></div>}

      {bulkRecoveryToast && (
        <div className="bulk-recovery-toast" role="status">
          <div><strong>{bulkRecoveryToast.title}</strong><span>{bulkRecoveryToast.body}</span></div>
          <button type="button" onClick={() => setBulkRecoveryToast(null)} aria-label="Dismiss recovery summary" title="Dismiss"><Cross2Icon /></button>
        </div>
      )}

      <section className={`workspace ${terminalDocked ? 'has-docked-terminal' : ''} ${sidePanelOpen ? 'has-side-panel' : ''}`} id="workspace" ref={workspaceRef} style={{ '--terminal-split': `${settings['terminal.splitPercent']}%` } as CSSProperties}>
        <div
          className={`canvas ${isPanning ? 'is-panning' : ''}`}
          ref={canvasRef}
          aria-label="Workspace mindmap"
          style={{ backgroundPosition: background.position, backgroundSize: background.size, backgroundImage: settings['canvas.showGrid'] ? undefined : 'none' }}
          onPointerDown={beginPan}
          onPointerMove={movePan}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onPointerDownCapture={beginCanvasTouch}
          onPointerMoveCapture={moveCanvasTouch}
          onPointerUpCapture={endCanvasTouch}
          onPointerCancelCapture={endCanvasTouch}
          onLostPointerCaptureCapture={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) endCanvasTouch(event) }}
          onClickCapture={(event) => { if (suppressPinchClickRef.current && event.detail) { event.preventDefault(); event.stopPropagation() } }}
        >
          <div className="canvas-toolbar" aria-label="Canvas controls">
            <button type="button" onClick={() => setScale((value) => Math.max(0.45, value - 0.1))} aria-label="Zoom out">−</button>
            <output>{Math.round(scale * 100)}%</output>
            <button type="button" onClick={() => setScale((value) => Math.min(1.4, value + 0.1))} aria-label="Zoom in">+</button>
            <button className="fit-button" type="button" onClick={fitView}>Fit all</button>
            <button className="fit-button" type="button" onClick={centerView}>Center</button>
            <button className="fit-button" type="button" onClick={fitProject}>Fit project</button>
          </div>

          {nodes.length === 0 ? (
            <div className="empty-state"><strong>No matching nodes</strong><span>Clear the search to restore the full workspace.</span><button type="button" onClick={() => setQuery('')}>Clear search</button></div>
          ) : (
            <div className="stage-shell">
              <div className="graph-stage" style={{ width, height, transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})` }}>
                <svg className="edges" width={width} height={height} aria-hidden="true">
                  {dropPreview && <path className="node-drop-edge" d={dropPreview.path} />}
                  {nodes.map((node) => {
                    if (!node.parentId) return null
                    const from = positions.get(node.parentId)
                    const to = positions.get(node.id)
                    if (!from || !to) return null
                    const x1 = from.x + nodeWidth(node.parentId) + 48
                    const y1 = from.y + (nodeHeights.get(node.parentId) ?? NODE_HEIGHT) / 2 + 48
                    const x2 = to.x + 48
                    const y2 = to.y + (nodeHeights.get(node.id) ?? NODE_HEIGHT) / 2 + 48
                    const bend = (x1 + x2) / 2
                    return <path key={node.id} d={`M ${x1} ${y1} C ${bend} ${y1}, ${bend} ${y2}, ${x2} ${y2}`} />
                  })}
                  {channels.map((channel) => {
                    const source = positions.get(channel.sourceNodeId)
                    const target = positions.get(channel.targetNodeId)
                    if (!source || !target) return null
                    const sourceHeight = nodeHeights.get(channel.sourceNodeId) ?? NODE_HEIGHT
                    const targetHeight = nodeHeights.get(channel.targetNodeId) ?? NODE_HEIGHT
                    const x1 = source.x + nodeWidth(channel.sourceNodeId) / 2 + 48
                    const y1 = source.y + sourceHeight / 2 + 48
                    const x2 = target.x + nodeWidth(channel.targetNodeId) / 2 + 48
                    const y2 = target.y + targetHeight / 2 + 48
                    const bend = (x1 + x2) / 2
                    return <path className="agent-channel-edge" key={channel.id} d={`M ${x1} ${y1} C ${bend} ${y1 - 40}, ${bend} ${y2 + 40}, ${x2} ${y2}`} />
                  })}
                </svg>

                {dropPreview && (
                  <div className="map-node node-drop-preview" role="status" aria-label={`Move ${dropPreview.moved.title} under ${dropPreview.parent.title}`} style={{ left: dropPreview.x, top: dropPreview.y, width: NODE_WIDTH, height: NODE_HEIGHT, '--node-color': dropPreview.moved.color } as CSSProperties}>
                    <div className="node-select"><span className="node-color" /><span className="node-copy"><span className="node-title">{dropPreview.moved.title}</span><span className="node-type">Move under {dropPreview.parent.title}</span></span></div>
                  </div>
                )}

                {renderedNodes.map((node) => {
                  const point = positions.get(node.id)
                  if (!point) return null
                  const nodeSession = sessionsByNode.get(node.id)
                  const visibleAgent = visibleAgentForSession(nodeSession)
                  const badgeAgent = nodeSession?.status === 'suspended' ? nodeSession.agent : visibleAgent
                  const agentState = visibleAgent?.state
                  const activityTimestamp = nodeSession ? sessionActivityTimestamp(nodeSession) : undefined
                  const activityAge = formatActivityAge(activityTimestamp)
                  const activityFade = nodeSession && !visibleAgent ? activityFadeFor(activityTimestamp) : 'fresh'
                  const childCount = childCounts.get(node.id) ?? 0
                  const archivedChildCount = archivedChildCounts.get(node.id) ?? 0
                  const expanded = nodeUsesExpandedLayout(node.id, selectedId, hoveredId)
                  const hasNodeNotes = (node.notes?.length ?? 0) > 0
                  const isTodoNode = node.type === 'todo'
                  const hasOpenTodo = node.type === 'todo' && !node.doneAt
                  const lifecycleEnabled = settings['lifecycle.enabled']
                  const stepSummary = lifecycleEnabled ? nodeStepSummary(node.steps, nodeStepDefinitions) : undefined
                  const stepper = lifecycleEnabled ? nodeStepperModel(node.steps, nodeStepDefinitions) : []
                  const style = {
                    left: point.x + 48,
                    top: point.y + 48,
                    width: nodeWidth(node.id),
                    height: nodeHeights.get(node.id) ?? NODE_HEIGHT,
                    '--node-color': node.color,
                    '--node-notes-height': `${hasNodeNotes ? 36 + Math.min(node.notes?.length ?? 0, 3) * 23 : 0}px`,
                    ...(agentState === 'working' ? { '--agent-working-sweep-delay': agentWorkingSweepDelay(performance.now()) } : {}),
                  } as CSSProperties
                  return (
                    <article
                      className={`map-node ${node.parentId ? 'is-reorderable' : ''} ${isTodoNode ? 'is-todo' : ''} ${hasOpenTodo ? 'is-todo-open' : ''} ${expanded ? 'is-expanded' : ''} ${expanded && hasNodeNotes ? 'has-node-notes' : ''} ${selectedId === node.id ? 'is-selected' : ''} ${activeTerminalNode?.id === node.id ? 'is-terminal-active' : ''} ${agentState ? `is-agent-${agentState}` : ''} ${channelNodeIds.has(node.id) ? 'is-channel-linked' : ''} ${pendingChannelNodeId === node.id ? 'is-channel-pending' : ''} ${activityFade !== 'fresh' ? `is-activity-${activityFade}` : ''} ${draggedId === node.id ? 'is-dragging' : ''} ${dropTarget?.id === node.id ? `drop-${dropTarget.position}` : ''}`}
                      key={node.id}
                      ref={(element) => {
                        if (element) nodeElementRefs.current.set(node.id, element)
                        else nodeElementRefs.current.delete(node.id)
                      }}
                      style={style}
                      data-node-id={node.id}
                      onMouseEnter={() => enterNodeHover(node.id)}
                      onMouseLeave={(event) => leaveNodeHover(node.id, event)}
                      onPointerDown={(event) => beginNodeReorder(event, node)}
                      onPointerMove={moveNodeReorder}
                      onPointerUp={endNodeReorder}
                      onPointerCancel={cancelNodeReorder}
                      onLostPointerCapture={cancelNodeReorder}
                      onContextMenu={(event) => openNodeContextMenu(event, node)}
                    >
                      <button
                        className="node-select"
                        type="button"
                        onClick={() => { if (!suppressNodeClick.current) selectNode(node) }}
                        onDoubleClick={(event) => { event.preventDefault(); startRename(node) }}
                      >
                        <span className="node-color" />
                        <span className="node-copy">
                          {renamingId === node.id ? (
                            <input
                              className="node-rename"
                              value={renameTitle}
                              onChange={(event) => setRenameTitle(event.target.value)}
                              onClick={(event) => event.stopPropagation()}
                              onDoubleClick={(event) => event.stopPropagation()}
                              onBlur={() => finishRename(node)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') event.currentTarget.blur()
                                if (event.key === 'Escape') { setRenameTitle(node.title); setRenamingId(null) }
                              }}
                              autoFocus
                            />
                          ) : <span className="node-title">{node.title}</span>}
                          {settings['mindmap.showNodeType'] && <span className="node-type">{typeLabels[node.type]}</span>}
                          {expanded && (
                            <span className="node-expanded-content">
                              {node.project && <span className="is-wide"><b>Project</b><span title={node.project}>{node.project}</span></span>}
                              {node.jiraKey && <span><b>Ticket</b><span title={node.jiraKey}>{node.jiraKey}</span></span>}
                              {node.repoPath && <span className="is-wide is-path"><b>Path</b><code title={node.repoPath}>{compactPath(node.repoPath)}</code></span>}
                              {node.note && <span className="is-wide is-note"><b>Note</b><em title={node.note}>{node.note}</em></span>}
                              {visibleAgent && <span className="is-wide"><b>Agent</b><span title={agentStatusTooltip(visibleAgent)}>{agentStatusText(visibleAgent)}{nodeSession && activityTimestamp ? ` · ${activityAge === 'NOW' ? activityAge : `${activityAge} ago`}` : ''}</span></span>}
                              {nodeSession && !visibleAgent && <span><b>Activity</b><time dateTime={activityTimestamp}>{activityAge === 'NOW' ? activityAge : `${activityAge} ago`}</time></span>}
                              {stepSummary && <span className="is-wide node-step-summary"><b>Steps</b><span title={`${stepSummary.completed}/${stepSummary.total} · ${stepSummary.label}`}><i aria-hidden="true">{stepSummary.dots}</i>{stepSummary.label}</span></span>}
                              {archivedChildCount > 0 && <span><b>Archived</b><span>{archivedChildCount} {archivedChildCount === 1 ? 'child' : 'children'}</span></span>}
                              {!nodeSession && <span><b>Terminal</b><span title="None">None</span></span>}
                            </span>
                          )}
                        </span>
                        {childCount > 0 && <span className="child-count">{collapsed.has(node.id) ? '+' : childCount}</span>}
                        {nodeSession && <span className="node-runtime" title={`Last activity ${new Date(activityTimestamp!).toLocaleString()}`}><time className="node-last-activity" dateTime={activityTimestamp}>{activityAge}</time><span className={`terminal-badge is-${nodeSession.status} ${badgeAgent ? `is-${badgeAgent.state}` : ''}`} title={badgeAgent ? agentStatusTooltip(badgeAgent) : nodeSession.runtimeExists === false ? 'Terminal runtime missing' : `Terminal ${nodeSession.status}`}>{badgeAgent ? <AgentIcon kind={badgeAgent.kind} /> : '>_'}</span></span>}
                      </button>
                      {hasOpenTodo && <span className="node-todo-marker" aria-label="Todo open" title="Todo" />}
                      {channelNodeIds.has(node.id) && <span className="node-channel-marker" aria-label="Agent channel linked" title="Agent channel linked"><Link2Icon /></span>}
                      {agentState === 'completed' && <span className="agent-completed-marker" role="img" aria-label={`Completed, unread: ${node.title}`} title="Completed · open terminal to mark as read">✓ Done</span>}
                      {agentState === 'needs_input' && <span className="agent-needs-input-marker" role="img" aria-label={`Agent needs input for ${node.title}`} title="Agent needs input">? Needs input</span>}
                      {expanded && <NodeNotesPreview notes={node.notes} />}
                      <button className="node-add-action" type="button" onClick={() => void addChild(node)} aria-label={`Add child to ${node.title}`}>+</button>
                      {lifecycleEnabled && <NodeStepPopover steps={stepper} />}
                    </article>
                  )
                })}
              </div>
            </div>
          )}

          {contextMenu && (() => {
            const node = graph.nodes.find((candidate) => candidate.id === contextMenu.nodeId)
            if (!node) return null
            const childCount = childCounts.get(node.id) ?? 0
            const branchHasSession = branchHasLiveSession(activeGraphNodes, graph.sessions, node.id)
            const nodeSession = graph.sessions.find((item) => item.nodeId === node.id)
            const agentSession = graph.sessions.find((item) => item.nodeId === node.id && item.agent && item.agent.kind !== 'ssh')
            const confirmingArchive = contextMenu.confirm === 'archive'
            const confirmingDelete = contextMenu.confirm === 'delete'
            const menuPosition = contextMenuPosition?.nodeId === node.id && contextMenuPosition.rawX === contextMenu.x && contextMenuPosition.rawY === contextMenu.y
              ? contextMenuPosition
              : contextMenu
            return (
              <div className="node-context-menu" role="menu" aria-label={`Actions for ${node.title}`} ref={contextMenuRef} style={{ left: menuPosition.x, top: menuPosition.y }}>
                <div className="node-context-menu-title"><span>{node.title}</span><small>{typeLabels[node.type]}</small></div>
                <button type="button" role="menuitem" onClick={() => { setContextMenu(null); void addChild(node) }}><PlusIcon />Add child</button>
                <button type="button" role="menuitem" onClick={() => { setContextMenu(null); startRename(node) }}><Pencil2Icon />Rename</button>
                {node.parentId && <button type="button" role="menuitem" onClick={() => { setContextMenu(null); void duplicateNode(node) }}><CopyIcon />Duplicate</button>}
                {childCount > 0 && <button type="button" role="menuitem" onClick={() => { toggleNodeCollapsed(node.id); setContextMenu(null) }}>{collapsed.has(node.id) ? <ChevronDownIcon /> : <ChevronUpIcon />}{collapsed.has(node.id) ? 'Expand branch' : 'Collapse branch'}</button>}
                {nodeSession && !pendingChannelNodeId && <button type="button" role="menuitem" onClick={() => { setPendingChannelNodeId(node.id); setContextMenu(null) }}><Link2Icon />Start chat channel</button>}
                {nodeSession && pendingChannelNodeId === node.id && <button type="button" role="menuitem" onClick={() => { setPendingChannelNodeId(null); setContextMenu(null) }}><Cross2Icon />Cancel chat channel</button>}
                {nodeSession && pendingChannelNodeId && pendingChannelNodeId !== node.id && <button type="button" role="menuitem" onClick={() => void createAgentChannel(pendingChannelNodeId, node.id)}><Link2Icon />Connect chat channel</button>}
                {nodeSession && nodeHasLiveSession(nodeSession) && <button type="button" role="menuitem" onClick={() => void stopSession(nodeSession.id, 'suspend')}><PauseIcon />Suspend terminal</button>}
                {node.parentId && (node.type !== 'todo' || node.doneAt) && <button type="button" role="menuitem" onClick={() => void markNodeTodo(node)}><BoxIcon />Mark todo</button>}
                {node.parentId && node.type === 'todo' && !node.doneAt && <button type="button" role="menuitem" onClick={() => void markNodeDone(node)}><CheckboxIcon />Mark done</button>}
                {agentSession && <AgentStatusSubmenu nodeTitle={node.title} sessionId={agentSession.id} onSetStatus={setAgentStatus} />}
                {node.parentId && <button className={confirmingArchive ? 'is-danger is-confirming' : ''} type="button" role="menuitem" aria-label={confirmingArchive ? `Confirm archive ${node.title}` : `Archive ${node.title}`} onClick={() => confirmingArchive ? void archiveNode(node.id) : setContextMenu((current) => current?.nodeId === node.id ? { ...current, confirm: 'archive' } : current)}><ArchiveIcon />{confirmingArchive ? contextMenuConfirmationText('archive', branchHasSession) : 'Archive'}</button>}
                {node.parentId && <button className={`is-danger ${confirmingDelete ? 'is-confirming' : ''}`} type="button" role="menuitem" aria-label={confirmingDelete ? `Confirm delete ${node.title}${branchHasSession ? ' and stop session' : ''}` : `Delete ${node.title}`} onClick={() => confirmingDelete ? void deleteNode(node.id, branchHasSession) : setContextMenu((current) => current?.nodeId === node.id ? { ...current, confirm: 'delete' } : current)}><TrashIcon />{confirmingDelete ? contextMenuConfirmationText('delete', branchHasSession) : 'Delete'}</button>}
              </div>
            )
          })()}

          {settings['canvas.showLegend'] && <div className="canvas-legend"><span><i className="legend-line" /> relationship</span><span><b>&gt;_</b> terminal</span><span>drag to pan</span><span><kbd>↑↓←→</kbd> navigate</span><span><kbd>C</kbd> center</span><span><kbd>N</kbd> new node</span></div>}
        </div>

        {sidePanelOpen && rightPanel === 'details' && selected && <aside className="side-panel detail-panel" aria-label="Node details" aria-live="polite">
          <header className="side-panel-header">
            <div><span>{typeLabels[selected.type]}</span><h2>{selected.title}</h2></div>
            <div className="side-panel-actions">{hasActiveChildren && <button type="button" onClick={toggleCollapsed}>{collapsed.has(selected.id) ? 'Expand' : 'Collapse'}</button>}<button className="side-panel-close" type="button" onClick={() => setSurface((current) => ({ ...current, rightPanel: null }))} aria-label="Close node details" title="Close panel"><Cross2Icon /></button></div>
          </header>

          {deleteNodeId === selected.id && <div className="delete-choice is-prominent" role="alertdialog" aria-label={`Delete ${selected.title}`}>
            <strong>Delete this {hasChildren ? 'branch' : 'node'}?</strong>
            {branchHasSession ? <>
              <span>Choose what happens to its terminal sessions.</span>
              <button type="button" onClick={() => void deleteSelected(false)} disabled={busy}>Keep as orphan</button>
              <button className="danger-button" type="button" onClick={() => void deleteSelected(true)} disabled={busy}>Delete and stop session</button>
            </> : <>
              <span>This cannot be undone.</span>
              <button className="danger-button" type="button" onClick={() => void deleteSelected(false)} disabled={busy}>Delete {hasChildren ? 'branch' : 'node'}</button>
            </>}
            <button type="button" onClick={() => setDeleteNodeId(null)}>Cancel</button>
          </div>}

          <div className="node-editor" key={`${selected.id}-${selected.updatedAt}`}>
            <label>Title<input defaultValue={selected.title} onBlur={(event) => { if (event.target.value !== selected.title) void saveNode(selected.id, { title: event.target.value }) }} /></label>
            <label>Type<select value={selected.type} onChange={(event) => void saveNode(selected.id, { type: event.target.value as NodeType })}>{Object.entries(typeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <div className="node-color-field"><span>Color</span><NodeColorPicker value={selected.color} onChange={(color) => void saveNode(selected.id, { color })} /></div>
            <details className="node-context">
              <summary><span>Context</span><small>{contextCount ? `${contextCount} saved` : 'Optional'}</small></summary>
              <div className="node-context-fields">
                <label>Project<input defaultValue={selected.project ?? ''} placeholder="Optional" onBlur={(event) => { if (event.target.value !== (selected.project ?? '')) void saveNode(selected.id, { project: event.target.value }) }} /></label>
                <label>Ticket key<input defaultValue={selected.jiraKey ?? ''} placeholder="Optional" onBlur={(event) => { if (event.target.value !== (selected.jiraKey ?? '')) void saveNode(selected.id, { jiraKey: event.target.value }) }} /></label>
                <label>Repository path<input defaultValue={selected.repoPath ?? ''} placeholder="Uses allowed root" onBlur={(event) => { if (event.target.value !== (selected.repoPath ?? '')) void saveNode(selected.id, { repoPath: event.target.value }) }} /></label>
                <label>Note<textarea defaultValue={selected.note ?? ''} placeholder="Paste images or write optional context" rows={3} onPaste={(event) => void pasteNoteImage(event, selected)} onBlur={(event) => { if (event.target.value !== (selected.note ?? '')) void saveNode(selected.id, { note: event.target.value }) }} /></label>
                <NoteImagePreview note={selected.note} />
              </div>
            </details>
          </div>

          <NodeNotesEditor
            notes={mergeNodeNotes(fullNodeNotes[selected.id], selected.notes)}
            disabled={busy}
            onAdd={(draft) => addNodeNote(selected.id, draft)}
            onUpdate={(noteId, draft) => updateNodeNote(selected.id, noteId, draft)}
            onDelete={(noteId) => deleteNodeNote(selected.id, noteId)}
          />

          {session && (
            <>
              <SessionBindingCard session={session} />
              <AgentEventList events={session.agentEvents} sessionId={session.id} />
            </>
          )}

          {selectedChannels.length > 0 && (
            <section className="agent-channel-list" aria-label={`Agent channels for ${selected.title}`}>
              <header><span>Agent channels</span><small>{selectedChannels.length}</small></header>
              {selectedChannels.map((channel) => {
                const peerId = channel.sourceNodeId === selected.id ? channel.targetNodeId : channel.sourceNodeId
                const peer = graph.nodes.find((node) => node.id === peerId)
                return (
                  <article key={channel.id}>
                    <div>
                      <strong>{peer?.title ?? channel.title}</strong>
                      <code>{channel.mcpUri}</code>
                      <small>{channel.transport} · {channel.deliveryPolicy} · {channel.messageLimit} msgs/h · warn {Math.round(channel.tokenWarningPerHour / 1000)}k/h · stop {Math.round(channel.tokenHardStopPerHour / 1000)}k/h</small>
                    </div>
                    <button type="button" onClick={() => void closeAgentChannel(channel.id)} disabled={busy}>Close channel</button>
                  </article>
                )
              })}
            </section>
          )}

          {selectedArchivedChildren.length > 0 && (
            <section className="node-archived-children" aria-label={`Archived children of ${selected.title}`}>
              <header><span>Archived children</span><small>{selectedArchivedChildren.length}</small></header>
              <div>
                {selectedArchivedChildren.map((child) => (
                  <article key={child.id} style={{ '--archive-color': child.color } as CSSProperties}>
                    <span aria-hidden="true" />
                    <div><strong>{child.title}</strong><small>{typeLabels[child.type]}</small></div>
                    <button type="button" onClick={() => void restoreNode(child.id)} disabled={busy}><ReloadIcon />Restore</button>
                  </article>
                ))}
              </div>
            </section>
          )}

          <div className="node-commands">
            {session && nodeHasLiveSession(session) ? (
              <button className={`terminal-preview ${terminalSessionId === session.id ? 'is-active' : ''}`} type="button" onClick={() => openTerminal(session.id)} aria-label={`Expand terminal for ${selected.title}`} style={{ '--accent': selected.color, '--accent-soft': `color-mix(in srgb, ${selected.color} 20%, transparent)` } as CSSProperties}>
                <span className="terminal-preview-bar"><i /><i /><i /><strong>{session.agent ? agentStatusText(session.agent) : session.status} · {formatActivityAge(sessionActivityTimestamp(session))}</strong></span>
                <span className="terminal-preview-screen"><code>$ {session.backend} attach</code><code>{session.runtimeName}</code><i /></span>
                <span className="terminal-preview-footer"><strong>{selected.title}</strong><small>Click to expand ↗</small></span>
              </button>
            ) : session && canRecoverAgentSession(session) ? (
              <div className="recover-codex-card">
                <div className="recover-codex-actions">
                  <button className="attach-button recover-codex-button" type="button" onClick={() => void recoverAgentSession(session.id)} disabled={busy}>Resume {recoverableAgentLabel(session)}</button>
                  <button className="attach-button" type="button" onClick={() => void attachTerminal(session.status !== 'suspended')} disabled={busy}>{terminalRequest?.nodeId === selected.id ? terminalRequest.label : session.status === 'suspended' ? 'Resume terminal' : 'Start new terminal'}</button>
                </div>
                <small>{agentSessionSummary(session)} · {session.agent?.externalCwd ?? session.cwd}</small>
              </div>
            ) : (
              <button className="attach-button" type="button" onClick={() => void attachTerminal(Boolean(session && session.status !== 'suspended'))} disabled={busy}>{terminalRequest?.nodeId === selected.id ? terminalRequest.label : session?.status === 'suspended' ? 'Resume terminal' : session ? 'Start new terminal' : 'Attach terminal'}</button>
            )}
            <button className="add-child-button" type="button" onClick={() => void addChild(selected)}>+ Add child node</button>
          </div>

          {selected.id !== graph.workspace.rootNodeId && (
            <details className="node-more-actions">
              <summary>More actions</summary>
              <div className="node-lifecycle-actions">
                <button type="button" onClick={() => void archiveNode(selected.id)} disabled={busy}><ArchiveIcon />Archive {hasChildren ? 'branch' : 'node'}</button>
                <button type="button" onClick={() => setDeleteNodeId(selected.id)}>Delete {hasChildren ? 'branch' : 'node'}</button>
              </div>
            </details>
          )}
        </aside>}

        {sidePanelOpen && rightPanel === 'settings' && <SettingsPanel settings={settings} platform={platform} nodeStepDefinitions={nodeStepDefinitions} notificationPermission={notificationPermission} onChange={setSettings} onNodeStepDefinitionsChange={saveNodeStepDefinitions} onEnableNotifications={() => void enableAgentNotifications()} onTestSystemNotification={testSystemNotification} onClose={() => setSurface((current) => ({ ...current, rightPanel: null }))} />}

        {sidePanelOpen && rightPanel === 'archive' && <ArchivePanel nodes={graph.nodes} sessions={graph.sessions} busy={busy} onRestore={(nodeId) => void restoreNode(nodeId)} onDelete={(nodeId, stopSession) => void deleteArchivedNode(nodeId, stopSession)} onClose={() => setSurface((current) => ({ ...current, rightPanel: null }))} />}

        {sidePanelOpen && rightPanel === 'sessions' && (
          <aside className="side-panel session-manager" aria-label="Terminal session manager">
            <header className="side-panel-header">
              <div><span>Runtime inventory</span><h2>MuxMap sessions</h2></div>
              <button className="side-panel-close" type="button" onClick={() => setSurface((current) => ({ ...current, rightPanel: null }))} aria-label="Close session manager" title="Close panel"><Cross2Icon /></button>
            </header>

            {restartableSessions.size > 0 && (
              <section className="bulk-recovery-card" aria-label="Restart active sessions" aria-busy={restartingSession !== null}>
                <div>
                  <strong>Restart active sessions</strong>
                  <span>Stop and resume active linked sessions. Running commands are interrupted; idle times are preserved.</span>
                </div>
                <div className="session-row-actions">
                  <button type="button" onClick={() => void restartSessions()} disabled={busy || demoMode || !!restartingSession || !!graph.restartProgress}>{graph.restartProgress ? `Restarting… ${graph.restartProgress.completed}/${graph.restartProgress.total}` : restartingSession === 'all' ? 'Restarting active sessions…' : `Restart all active (${restartableSessions.size})`}</button>
                </div>
              </section>
            )}

            {bulkRecoverableAgentCount >= 2 && (
              <section className="bulk-recovery-card" aria-label="Recover all agents">
                <div>
                  <strong>Recover all agents</strong>
                  <span>Resume {bulkRecoverableAgentCount} missing agent sessions sequentially. Stopped and suspended sessions are skipped.</span>
                </div>
                <div className="session-row-actions">
                  {confirmRecoverAllAgents ? (
                    <>
                      <button className="danger-button" type="button" onClick={() => void recoverAllAgents()} disabled={busy}>Confirm recover all ({bulkRecoverableAgentCount})</button>
                      <button type="button" onClick={() => setConfirmRecoverAllAgents(false)} disabled={busy}>Cancel</button>
                    </>
                  ) : (
                    <button type="button" onClick={() => setConfirmRecoverAllAgents(true)} disabled={busy}>Recover all ({bulkRecoverableAgentCount})</button>
                  )}
                </div>
              </section>
            )}

            <section>
              <h3>Linked <span>{graph.sessions.length}</span></h3>
              {graph.sessions.length === 0 ? <p>No linked sessions.</p> : graph.sessions.map((item) => {
                const node = nodesById.get(item.nodeId)
                const isArchived = archivedIds.has(item.nodeId)
                const visibleAgent = visibleAgentForSession(item)
                const statusAgent = item.status === 'suspended' ? item.agent : visibleAgent
                const statusText = item.status === 'suspended'
                  ? 'suspended'
                  : item.runtimeExists === false
                  ? canRecoverAgentSession(item) ? `tmux missing · ${recoverableAgentLabel(item)} resume available` : 'tmux missing'
                  : visibleAgent ? agentStatusText(visibleAgent) : item.status
                return (
                  <article className={`session-row ${terminalSessionId === item.id || selected?.id === item.nodeId ? 'is-current' : ''}`} key={item.id}>
                    <div><strong>{node?.title ?? item.name}</strong><code>{item.runtimeName}</code><small className={statusAgent ? `is-${item.status === 'suspended' ? 'suspended-agent' : statusAgent.state}` : undefined}>{statusAgent && <AgentIcon kind={statusAgent.kind} />}{statusText}</small></div>
                    <div className="session-row-actions">
                      {isArchived ? <button type="button" onClick={() => setSurface((current) => openRightPanel(current, 'archive'))}>Archived</button> : nodeHasLiveSession(item) ? <button type="button" onClick={() => { setSelectedId(item.nodeId); openTerminal(item.id) }}>Open</button> : canRecoverAgentSession(item) ? <button type="button" onClick={() => { setSelectedId(item.nodeId); void recoverAgentSession(item.id) }} disabled={busy}>Resume {recoverableAgentLabel(item)}</button> : ['stopped', 'suspended'].includes(item.status) ? <button type="button" onClick={() => void attachTerminal(false, item.nodeId)} disabled={busy}>Resume terminal</button> : null}
                      {nodeHasLiveSession(item) && <button type="button" onClick={() => void stopSession(item.id, 'suspend')} disabled={busy}>Suspend</button>}
                      {restartableSessions.has(item.id) && <button type="button" onClick={() => void restartSessions(item.id)} disabled={busy || demoMode || !!restartingSession || !!graph.restartProgress} title="Stop and resume this session without resetting its idle time">{restartingSession === item.id ? 'Restarting…' : 'Restart'}</button>}
                      {nodeHasLiveSession(item) && (confirmStopSession === `${item.backend}:${item.runtimeName}` ? (
                        <><button className="danger-button" type="button" onClick={() => void stopSession(item.id)} disabled={busy}>Confirm stop</button><button type="button" onClick={() => setConfirmStopSession(null)}>Cancel</button></>
                      ) : <button type="button" onClick={() => setConfirmStopSession(`${item.backend}:${item.runtimeName}`)}>Stop</button>)}
                    </div>
                  </article>
                )
              })}
            </section>

            <section>
              <h3>Orphan <span>{orphans.length}</span></h3>
              {orphans.length === 0 ? <p>No orphan sessions.</p> : orphans.map((orphan) => {
                const selectedHasSession = !selected || graph.sessions.some((item) => item.nodeId === selected.id && nodeHasLiveSession(item))
                return (
                  <article className="session-row is-orphan" key={`${orphan.backend}:${orphan.runtimeName}`}>
                    <div><strong>{orphan.runtimeName}</strong><small className={orphan.agent ? `is-${orphan.agent.state}` : undefined}>{orphan.agent && <AgentIcon kind={orphan.agent.kind} />}{orphan.agent ? agentStatusText(orphan.agent) : `Live ${orphan.backend}`} · not linked to a node</small></div>
                    <div className="session-row-actions">
                      <button type="button" onClick={() => void adoptOrphan(orphan.backend, orphan.runtimeName, false)} disabled={busy || selectedHasSession}>Attach to selected</button>
                      <button type="button" onClick={() => void adoptOrphan(orphan.backend, orphan.runtimeName, true)} disabled={busy}>Create root node</button>
                      {confirmStopSession === `${orphan.backend}:${orphan.runtimeName}` ? (
                        <><button className="danger-button" type="button" onClick={() => void stopOrphan(orphan.backend, orphan.runtimeName)} disabled={busy}>Confirm stop</button><button type="button" onClick={() => setConfirmStopSession(null)}>Cancel</button></>
                      ) : <button type="button" onClick={() => setConfirmStopSession(`${orphan.backend}:${orphan.runtimeName}`)}>Close session</button>}
                    </div>
                  </article>
                )
              })}
            </section>

            <section>
              <h3>Self-hosting <span>{selfHosting.length}</span></h3>
              {selfHosting.length === 0 ? <p>No self-hosting sessions detected.</p> : selfHosting.map((item) => (
                <article className="session-row is-self-hosting" key={`${item.backend}:${item.runtimeName}`}>
                  <div><strong>{item.runtimeName}</strong><code>{item.backend}</code><small className={item.agent ? `is-${item.agent.state}` : undefined}>{item.agent && <AgentIcon kind={item.agent.kind} />}Protected · hosting MuxMap server</small></div>
                  <div className="session-row-actions"><span className="protected-session-label">Cannot stop from MuxMap</span></div>
                </article>
              ))}
            </section>
          </aside>
        )}

        {terminalDocked && <div className="terminal-splitter" role="separator" aria-label="Resize terminal" aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={settings['terminal.splitPercent']} tabIndex={0} onPointerDown={beginTerminalResize} onPointerMove={resizeTerminal} onPointerUp={endTerminalResize} onPointerCancel={endTerminalResize} onDoubleClick={() => setSettings((current) => ({ ...current, 'terminal.splitPercent': 50 }))} onKeyDown={(event) => { if (event.key === 'ArrowLeft') setSettings((current) => ({ ...current, 'terminal.splitPercent': normalizeTerminalSplit(current['terminal.splitPercent'] - 2) })); if (event.key === 'ArrowRight') setSettings((current) => ({ ...current, 'terminal.splitPercent': normalizeTerminalSplit(current['terminal.splitPercent'] + 2) })) }}><span /></div>}
        {terminalDocked && terminalPanel}
      </section>

      {terminalFloating && terminalPanel}
    </main>
  )
}

export default App

import { type ClipboardEvent as ReactClipboardEvent, type CSSProperties, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { api } from './api.ts'
import { copyText } from './clipboard.ts'
import type { AgentActivity, NodeType, TerminalInputHistoryItem, TerminalSession, TerminalStatus, WorkNode } from './model.ts'
import { NodeColorPicker } from './NodeColorPicker.tsx'
import { COMMAND_DOUBLE_ENTER_MS, COMMAND_SUBMIT_ENTER_DELAY_MS, attachTerminalTouchScroll, coalesceTerminalSgrWheelLines, commandInputEnterAction, commandInputSubmissionWrites, consumeTerminalFileDrag, consumeTerminalWheel, dragOffset, drainTerminalOutputBuffer, forceTerminalTextSelection, shouldCopyTerminalSelection, shouldDropDuplicateTerminalInput, stopSessionIntent, terminalMousePosition, terminalScrollbackLimit, terminalShortcutData, terminalVirtualKeyData, terminalSgrWheelReports, terminalWheelHandledByApplication, type RecentTerminalInput, type TerminalWheelMode } from './terminalInteraction.ts'
import { createTerminalLifecycle } from './terminalLifecycle.ts'
import { attachTerminalRecovery } from './terminalRecovery.ts'
import { loadAddonWithFallback } from './terminalRenderer.ts'
import { agentStatusText, agentStatusTooltip } from './agentStatus.ts'
import { visibleAgentForSession } from './graph.ts'
import { AgentIcon } from './AgentIcon.tsx'
import { createTerminalLinkProvider } from './terminalLinks.ts'
import { checkFileNote } from './fileNoteStatus.ts'
import { imageFileFromClipboard, insertMarkdownAtSelection, uploadFileAttachment, uploadImageAttachment, type UploadedFileAttachment } from './imageAttachments.ts'
import { NoteImagePreview } from './NoteImagePreview.tsx'
import { SessionBindingCard } from './SessionBindingCard.tsx'
import { AgentEventList } from './AgentEventList.tsx'
import { TerminalShortcuts } from './TerminalShortcuts.tsx'
import {
  ChevronDownIcon,
  CheckIcon,
  CopyIcon,
  DrawingPinIcon,
  EnterFullScreenIcon,
  ExitFullScreenIcon,
  FileIcon,
  Link2Icon,
  MinusIcon,
  OpenInNewWindowIcon,
  StopIcon,
  UploadIcon,
} from '@radix-ui/react-icons'

const OUTPUT_CHARS_PER_FRAME = 128 * 1024

type Props = {
  session: TerminalSession
  node: WorkNode
  opacity: number
  fontSize: number
  cursorBlink: boolean
  scrollback: number
  wheelMode: TerminalWheelMode
  precisionScrollMultiplier: number
  discreteScrollMultiplier: number
  dedupeRepeatedInput: boolean
  floating: boolean
  disabled: boolean
  onClose(): void
  onStop(): void
  onToggleFloating(): void
  onStatus(id: string, status: TerminalStatus): void
  onAgentActivity(id: string, agent: AgentActivity): void
  onError(message: string): void
  onUpdate(changes: Partial<WorkNode>): void
}

const nodeTypes: Array<[NodeType, string]> = [
  ['workspace', 'Workspace'], ['repo', 'Repository'], ['feature', 'Feature'], ['ticket', 'Jira ticket'],
  ['note', 'Note'], ['todo', 'Todo'], ['terminal', 'Terminal task'],
]

export function TerminalPanel({ session, node, opacity, fontSize, cursorBlink, scrollback, wheelMode, precisionScrollMultiplier, discreteScrollMultiplier, dedupeRepeatedInput, floating, disabled, onClose, onStop, onToggleFloating, onStatus, onAgentActivity, onError, onUpdate }: Props) {
  const container = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; origin: { x: number; y: number }; start: { x: number; y: number } } | null>(null)
  const [status, setStatus] = useState<TerminalStatus>(session.status)
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'closed'>('connecting')
  const [connectionError, setConnectionError] = useState('')
  const [reconnectCount, setReconnectCount] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [isFullscreen, setFullscreen] = useState(false)
  const [showNodeEditor, setShowNodeEditor] = useState(false)
  const [stopConfirming, setStopConfirming] = useState(false)
  const [commandInput, setCommandInput] = useState('')
  const [uploading, setUploading] = useState('')
  const [fileDragging, setFileDragging] = useState(false)
  const [attachments, setAttachments] = useState<UploadedFileAttachment[]>([])
  const [copiedPath, setCopiedPath] = useState('')
  const [commandEnterArmed, setCommandEnterArmed] = useState(false)
  const [inputHistory, setInputHistory] = useState<TerminalInputHistoryItem[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)
  const socketRef = useRef<WebSocket | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const commandInputRef = useRef<HTMLTextAreaElement>(null)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const lastCommandEnterAt = useRef<number | null>(null)
  const commandEnterExpiry = useRef<number | null>(null)
  const pendingCommandSubmitEnters = useRef<Set<number>>(new Set())

  useEffect(() => () => {
    if (commandEnterExpiry.current !== null) window.clearTimeout(commandEnterExpiry.current)
    for (const timer of pendingCommandSubmitEnters.current) window.clearTimeout(timer)
    pendingCommandSubmitEnters.current.clear()
  }, [])

  useEffect(() => {
    let disposed = false
    void api<{ history: TerminalInputHistoryItem[] }>(`/api/sessions/${session.id}/input-history`)
      .then((response) => { if (!disposed) setInputHistory(response.history) })
      .catch(() => { if (!disposed) setInputHistory([]) })
    return () => { disposed = true }
  }, [session.id])

  useEffect(() => {
    if (!container.current) return
    setConnection('connecting')
    setConnectionError('')
    const terminal = new Terminal({
      cursorBlink,
      disableStdin: true,
      fontFamily: 'SFMono-Regular, Consolas, Liberation Mono, monospace',
      fontSize,
      scrollback: terminalScrollbackLimit(scrollback),
      lineHeight: 1.25,
      macOptionClickForcesSelection: true,
      theme: { background: '#101311', foreground: '#d8ddd7', cursor: '#d49a4d', selectionBackground: '#4b3d29' },
    })
    const fit = new FitAddon()
    terminalRef.current = terminal
    terminal.loadAddon(fit)
    terminal.open(container.current)
    const webglRenderer = loadAddonWithFallback(terminal, () => new WebglAddon())
    const links = terminal.registerLinkProvider(createTerminalLinkProvider(
      terminal,
      { cwd: session.cwd, sessionId: session.id },
      undefined,
      (link) => {
        void checkFileNote(link.url)
        void api(`/api/nodes/${node.id}/notes`, {
          method: 'POST',
          headers: { 'x-muxmap-updated-by': `terminal:${session.id}` },
          body: JSON.stringify({ kind: link.url.startsWith('/api/files/open?') ? 'file' : 'link', label: link.text, url: link.url }),
        }).catch(() => undefined)
      },
    ))
    const applicationInteractive = () => terminal.modes.mouseTrackingMode !== 'none' || terminal.buffer.active.type === 'alternate'
    const forceSelection = (event: MouseEvent) => forceTerminalTextSelection(event, terminal.modes.mouseTrackingMode !== 'none')
    terminal.element?.addEventListener('mousedown', forceSelection, true)
    fit.fit()
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${protocol}//${window.location.host}/api/sessions/${session.id}/attach?cols=${terminal.cols}&rows=${terminal.rows}`)
    socketRef.current = socket
    let recentInput: RecentTerminalInput | undefined
    const outputQueue: string[] = []
    let outputFrame: number | undefined
    const scheduleOutput = () => {
      outputFrame ??= window.requestAnimationFrame(() => {
        outputFrame = undefined
        const output = drainTerminalOutputBuffer(outputQueue, OUTPUT_CHARS_PER_FRAME)
        if (!output) return
        terminal.write(output, () => {
          if (outputQueue.length > 0) scheduleOutput()
        })
      })
    }
    let wheelRemainder = 0
    let pendingScroll = 0
    let pendingSgrWheelLines = 0
    let scrollPosition = { col: 1, row: 1 }
    const screen = terminal.element!.querySelector<HTMLElement>('.xterm-screen')!
    let sgrWheelFrame: number | undefined
    let scrollTimer: number | undefined
    const flushScroll = () => {
      scrollTimer = undefined
      if (pendingScroll && lifecycle.canInput() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'scroll', lines: pendingScroll, ...scrollPosition }))
      pendingScroll = 0
    }
    const flushSgrWheel = () => {
      sgrWheelFrame = undefined
      const data = terminalSgrWheelReports(pendingSgrWheelLines, scrollPosition)
      pendingSgrWheelLines = 0
      if (data && lifecycle.canInput() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
    }
    const scrollLines = (lines: number, point: Pick<MouseEvent, 'clientX' | 'clientY'>) => {
      scrollPosition = terminalMousePosition(point, screen.getBoundingClientRect(), terminal.cols, terminal.rows)
      if (terminalWheelHandledByApplication(applicationInteractive(), wheelMode)) {
        pendingSgrWheelLines = coalesceTerminalSgrWheelLines(pendingSgrWheelLines, lines)
        sgrWheelFrame ??= window.requestAnimationFrame(flushSgrWheel)
        return
      }
      pendingScroll = Math.max(-200, Math.min(200, pendingScroll + lines))
      scrollTimer ??= window.setTimeout(flushScroll, 32)
    }
    const cellHeight = () => screen.getBoundingClientRect().height / terminal.rows || fontSize * 1.4
    const scroll = (event: WheelEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const intent = consumeTerminalWheel(wheelRemainder, event.deltaY, event.deltaMode, terminal.rows, cellHeight(), {
        precision: precisionScrollMultiplier,
        discrete: discreteScrollMultiplier,
      })
      wheelRemainder = intent.remainder
      if (intent.lines) scrollLines(intent.lines, event)
    }
    terminal.element?.addEventListener('wheel', scroll, { capture: true, passive: false })
    const detachTouchScroll = attachTerminalTouchScroll(container.current, cellHeight, scrollLines)
    terminal.attachCustomKeyEventHandler((event) => {
      if (shouldCopyTerminalSelection(event, terminal.hasSelection())) {
        event.preventDefault()
        if (navigator.clipboard) void navigator.clipboard.writeText(terminal.getSelection()).catch(() => document.execCommand('copy'))
        else document.execCommand('copy')
        return false
      }
      const data = terminalShortcutData(event)
      if (!data) return true
      if (lifecycle.canInput() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
      return false
    })
    let disconnected = false
    const lifecycle = createTerminalLifecycle((nextStatus) => {
      disconnected = true
      setConnection('closed')
      terminal.options.disableStdin = true
      setStatus(nextStatus)
      onStatus(session.id, nextStatus)
    })
    const reconnect = () => {
      if (lifecycle.disposed()) return
      lifecycle.dispose()
      setReconnectCount((count) => count + 1)
    }
    const detachRecovery = attachTerminalRecovery(socket, () => disconnected, reconnect)
    const sendResize = () => {
      try {
        fit.fit()
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }))
      } catch {
        // The panel may be hidden during responsive layout changes.
      }
    }
    const resize = new ResizeObserver(sendResize)
    resize.observe(container.current)

    const input = terminal.onData((data) => {
      const now = Date.now()
      if (shouldDropDuplicateTerminalInput(data, recentInput, now, dedupeRepeatedInput)) return
      recentInput = { data, at: now }
      if (lifecycle.canInput() && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
    })
    socket.addEventListener('open', () => {
      lifecycle.open()
      sendResize()
    })
    socket.addEventListener('message', (event) => {
      if (lifecycle.disposed()) return
      const message = JSON.parse(String(event.data)) as { type: string; data?: string; status?: TerminalStatus; message?: string; agent?: AgentActivity }
      if (message.type === 'agent' && message.agent) onAgentActivity(session.id, message.agent)
      if (message.type === 'output' && message.data) {
        outputQueue.push(message.data)
        scheduleOutput()
      }
      if (message.type === 'status' && message.status) {
        setStatus(message.status)
        onStatus(session.id, message.status)
        if (message.status === 'running') {
          if (lifecycle.canInput()) return
          terminal.write('', () => {
            if (lifecycle.canInput() || !lifecycle.ready()) return
            setConnection('ready')
            terminal.options.disableStdin = false
            terminal.focus()
          })
        } else {
          lifecycle.close(message.status)
        }
      }
      if (message.type === 'error' && message.message) {
        lifecycle.fail()
        lifecycle.close()
        setConnectionError(message.message)
        onError(message.message)
        terminal.options.disableStdin = true
        terminal.writeln(`\r\nMuxMap: ${message.message}`)
      }
    })
    socket.addEventListener('close', (event) => {
      if (event.code === 1012 && event.reason === 'Session restarted' && !lifecycle.disposed()) {
        reconnect()
      } else lifecycle.close()
    })
    socket.addEventListener('error', () => {
      if (!lifecycle.fail()) return
      lifecycle.close()
    })

    const pendingEnters = pendingCommandSubmitEnters.current
    return () => {
      lifecycle.dispose()
      detachRecovery()
      for (const timer of pendingEnters) window.clearTimeout(timer)
      pendingEnters.clear()
      resize.disconnect()
      input.dispose()
      links.dispose()
      terminal.element?.removeEventListener('mousedown', forceSelection, true)
      terminal.element?.removeEventListener('wheel', scroll, true)
      detachTouchScroll()
      if (scrollTimer !== undefined) window.clearTimeout(scrollTimer)
      if (sgrWheelFrame !== undefined) window.cancelAnimationFrame(sgrWheelFrame)
      if (outputFrame !== undefined) window.cancelAnimationFrame(outputFrame)
      socket.close()
      if (socketRef.current === socket) socketRef.current = null
      if (terminalRef.current === terminal) terminalRef.current = null
      webglRenderer?.dispose()
      terminal.dispose()
    }
  }, [cursorBlink, dedupeRepeatedInput, discreteScrollMultiplier, fontSize, node.id, onAgentActivity, onError, onStatus, precisionScrollMultiplier, reconnectCount, scrollback, session.cwd, session.id, wheelMode])

  function beginDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!floating || isFullscreen || event.button !== 0 || (event.target as HTMLElement).closest('button, input, select, textarea, a, summary, .terminal-node-editor, .terminal-stop-confirm')) return
    drag.current = { pointerId: event.pointerId, origin: offset, start: { x: event.clientX, y: event.clientY } }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function moveDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return
    setOffset(dragOffset(drag.current.origin, drag.current.start, { x: event.clientX, y: event.clientY }))
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null
  }

  function requestStop() {
    if (stopSessionIntent(stopConfirming) === 'confirm') return setStopConfirming(true)
    setStopConfirming(false)
    onStop()
  }

  async function pasteNoteImage(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const file = imageFileFromClipboard(event.clipboardData)
    if (!file) return
    event.preventDefault()
    try {
      const uploaded = await uploadImageAttachment(file)
      const textarea = event.currentTarget
      const inserted = insertMarkdownAtSelection(textarea.value, uploaded.markdown, textarea.selectionStart, textarea.selectionEnd)
      textarea.value = inserted.value
      textarea.setSelectionRange(inserted.cursor, inserted.cursor)
      onUpdate({ note: inserted.value })
    } catch {
      // Keep the terminal usable; the detail panel surfaces backend/API errors elsewhere.
    }
  }

  function updateCommandEnterArm(nextLastEnterAt: number | null) {
    if (commandEnterExpiry.current !== null) window.clearTimeout(commandEnterExpiry.current)
    commandEnterExpiry.current = null
    lastCommandEnterAt.current = nextLastEnterAt
    setCommandEnterArmed(nextLastEnterAt !== null)
    if (nextLastEnterAt === null) return
    commandEnterExpiry.current = window.setTimeout(() => {
      commandEnterExpiry.current = null
      lastCommandEnterAt.current = null
      setCommandEnterArmed(false)
    }, COMMAND_DOUBLE_ENTER_MS)
  }

  async function submitCommandInput() {
    const value = commandInput.trim()
    const socket = socketRef.current
    if (!value || uploading || disabled || connection !== 'ready' || socket?.readyState !== WebSocket.OPEN) return
    const [text, enter] = commandInputSubmissionWrites(value)
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data: text }))
      const timer = window.setTimeout(() => {
        pendingCommandSubmitEnters.current.delete(timer)
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data: enter }))
      }, COMMAND_SUBMIT_ENTER_DELAY_MS)
      pendingCommandSubmitEnters.current.add(timer)
    }
    updateCommandEnterArm(null)
    setCommandInput('')
    setAttachments([])
    setCopiedPath('')
    setHistoryIndex(-1)
    try {
      const response = await api<{ item: TerminalInputHistoryItem }>(`/api/sessions/${session.id}/input-history`, {
        method: 'POST',
        body: JSON.stringify({ value }),
      })
      setInputHistory((current) => [response.item, ...current.filter((item) => item.value !== response.item.value)].slice(0, 30))
    } catch {
      // The command has already been sent to the terminal; history persistence is best-effort.
    }
  }

  function navigateCommandHistory(direction: 1 | -1) {
    if (inputHistory.length === 0) return
    const nextIndex = Math.max(-1, Math.min(inputHistory.length - 1, historyIndex + direction))
    setHistoryIndex(nextIndex)
    setCommandInput(nextIndex === -1 ? '' : inputHistory[nextIndex].value)
  }

  function sendTerminalShortcut(data: string, shift = false) {
    const socket = socketRef.current
    if (disabled || connection !== 'ready' || socket?.readyState !== WebSocket.OPEN) return
    updateCommandEnterArm(null)
    socket.send(JSON.stringify({ type: 'input', data: terminalVirtualKeyData(data, shift, terminalRef.current?.modes.applicationCursorKeysMode ?? false) }))
  }

  async function pasteCommandInput() {
    const textarea = commandInputRef.current
    if (!textarea || textarea.disabled) return
    try {
      const text = await navigator.clipboard.readText()
      if (!text || !textarea.isConnected || textarea.disabled) return
      textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end')
      setCommandInput(textarea.value)
      setHistoryIndex(-1)
      updateCommandEnterArm(null)
    } catch {
      if (!textarea.isConnected) return
      onError('Clipboard access is unavailable. Long-press the input and choose Paste.')
    }
    textarea.focus()
  }

  async function uploadCommandFiles(files: File[]) {
    const textarea = commandInputRef.current
    if (!files.length || !textarea || textarea.disabled) return
    if (uploading) return onError('An upload is already in progress. Wait before adding more files.')
    updateCommandEnterArm(null)
    try {
      for (const [index, file] of files.entries()) {
        setUploading(`Uploading ${file.name} (${index + 1}/${files.length})…`)
        try {
          const uploaded = await uploadFileAttachment(file)
          if (!textarea.isConnected) return
          const inserted = insertMarkdownAtSelection(textarea.value, uploaded.path, textarea.selectionStart, textarea.selectionEnd)
          textarea.value = inserted.value
          textarea.setSelectionRange(inserted.cursor, inserted.cursor)
          setCommandInput(inserted.value)
          setHistoryIndex(-1)
          setAttachments((current) => [...current, uploaded])
        } catch (error) {
          if (!textarea.isConnected) return
          onError(`${file.name}: ${error instanceof Error ? error.message : 'Upload failed'}`)
        }
      }
    } finally {
      setUploading('')
      if (textarea.isConnected && !textarea.disabled) textarea.focus()
    }
  }

  async function copyAttachmentPath(path: string) {
    try {
      if (!await copyText(path)) throw new Error('Copy failed')
      setCopiedPath(path)
    } catch {
      onError('Unable to copy the path. Select the path below and copy it manually.')
    }
  }

  const style = {
    '--terminal-drag-x': `${offset.x}px`,
    '--terminal-drag-y': `${offset.y}px`,
    '--accent': node.color,
    '--accent-soft': `color-mix(in srgb, ${node.color} 20%, transparent)`,
    opacity: opacity / 100,
  } as CSSProperties
  const visibleAgent = visibleAgentForSession(session)
  const inputDisabled = disabled || connection !== 'ready'
  const statusLabel = connection === 'connecting' ? 'Connecting…' : connection === 'closed' ? 'Disconnected' : visibleAgent ? agentStatusText(visibleAgent) : status

  return (
    <section className={`terminal terminal-window ${floating ? 'is-floating' : 'is-docked'} ${isFullscreen ? 'is-fullscreen' : ''}`} role="dialog" aria-label={`Terminal for ${node.title}`} aria-busy={connection === 'connecting'} style={style}
      onDragOverCapture={(event) => {
        if (consumeTerminalFileDrag(event, !inputDisabled && !uploading)) setFileDragging(true)
      }}
      onDragLeaveCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileDragging(false)
      }}
      onDropCapture={(event) => {
        setFileDragging(false)
        if (consumeTerminalFileDrag(event, !inputDisabled && !uploading)) void uploadCommandFiles(Array.from(event.dataTransfer.files))
      }}
    >
      {fileDragging && !inputDisabled && !uploading && <div className="terminal-file-drop" role="status">Drop files to add to your message</div>}
      <div className={`terminal-header ${showNodeEditor ? 'has-node-editor' : ''} ${stopConfirming ? 'has-stop-confirm' : ''}`} onPointerDown={beginDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        <button className="terminal-title" type="button" onClick={() => setShowNodeEditor((value) => !value)} aria-expanded={showNodeEditor} title={[node.type, node.project, node.jiraKey, node.repoPath, node.note].filter(Boolean).join('\n')}><span className="terminal-node-link"><Link2Icon /> linked</span><strong>{node.title}</strong><span className="terminal-session-name">{session.runtimeName}</span><span className="terminal-details-hint">Details <ChevronDownIcon aria-hidden="true" /></span></button>
        <div className="terminal-actions">
          <span className={`runtime-state ${connection !== 'ready' ? `is-${connection}` : visibleAgent ? `is-${visibleAgent.state}` : `is-${status}`}`} title={connection === 'ready' && visibleAgent ? `${agentStatusTooltip(visibleAgent)} · detected from this ${session.backend} session` : statusLabel}>{connection === 'ready' && visibleAgent && <AgentIcon kind={visibleAgent.kind} />}{statusLabel}</span>
          <span className="terminal-action-divider" aria-hidden="true" />
          <button className="terminal-icon-button is-danger" type="button" onClick={requestStop} disabled={disabled} aria-expanded={stopConfirming} aria-label="Stop terminal session" title="Stop terminal session"><StopIcon /></button>
          <button className="terminal-icon-button terminal-float-action" type="button" onClick={onToggleFloating} aria-label={floating ? 'Dock terminal' : 'Float terminal'} title={floating ? 'Dock terminal' : 'Float terminal'}>{floating ? <DrawingPinIcon /> : <OpenInNewWindowIcon />}</button>
          <button className="terminal-icon-button" type="button" onClick={() => setFullscreen((value) => !value)} aria-pressed={isFullscreen} aria-label={isFullscreen ? 'Restore terminal window' : 'Make terminal full screen'} title={isFullscreen ? 'Restore window' : 'Full screen'}>{isFullscreen ? <ExitFullScreenIcon /> : <EnterFullScreenIcon />}</button>
          <button className="terminal-icon-button" type="button" onClick={onClose} aria-label={`Minimize terminal; ${session.backend} keeps running`} title={`Minimize terminal; ${session.backend} keeps running`}><MinusIcon /></button>
        </div>
        {stopConfirming && <div className="terminal-stop-confirm" role="alertdialog" aria-labelledby="terminal-stop-title" onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setStopConfirming(false) } }}>
          <strong id="terminal-stop-title">Stop terminal session?</strong>
          <span>This terminates the session and its running processes.</span>
          <div><button type="button" onClick={() => setStopConfirming(false)} autoFocus>Cancel</button><button className="is-danger" type="button" onClick={requestStop} disabled={disabled}>Stop session</button></div>
        </div>}
        {showNodeEditor && <div className="terminal-node-editor">
          <SessionBindingCard session={session} statusLabel={statusLabel} className="terminal-agent-session is-wide" />
          <div className="is-wide"><AgentEventList events={session.agentEvents} sessionId={session.id} /></div>
          <label className="is-wide">Title<input defaultValue={node.title} onBlur={(event) => { if (event.target.value !== node.title) onUpdate({ title: event.target.value }) }} /></label>
          <label>Type<select value={node.type} onChange={(event) => onUpdate({ type: event.target.value as NodeType })}>{nodeTypes.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <div className="terminal-color-field is-wide"><span>Color</span><NodeColorPicker value={node.color} onChange={(color) => onUpdate({ color })} /></div>
          <label>Project<input defaultValue={node.project ?? ''} onBlur={(event) => { if (event.target.value !== (node.project ?? '')) onUpdate({ project: event.target.value }) }} /></label>
          <label>Ticket key<input defaultValue={node.jiraKey ?? ''} onBlur={(event) => { if (event.target.value !== (node.jiraKey ?? '')) onUpdate({ jiraKey: event.target.value }) }} /></label>
          <label>Repository path<input defaultValue={node.repoPath ?? ''} onBlur={(event) => { if (event.target.value !== (node.repoPath ?? '')) onUpdate({ repoPath: event.target.value }) }} /></label>
          <label className="is-wide">Note<textarea defaultValue={node.note ?? ''} rows={2} placeholder="Paste images or write context" onPaste={(event) => void pasteNoteImage(event)} onBlur={(event) => { if (event.target.value !== (node.note ?? '')) onUpdate({ note: event.target.value }) }} /></label>
          <NoteImagePreview note={node.note} />
        </div>}
      </div>
      <div className="terminal-screen">
        <div className="terminal-mount" ref={container} />
        {connection !== 'ready' && <div className="terminal-connection-status" role={connection === 'closed' ? 'alert' : 'status'}>
          {connection === 'connecting' && <progress aria-label="Connecting to terminal" />}
          <strong>{connection === 'connecting' ? 'Connecting to terminal…' : 'Terminal disconnected'}</strong>
          <span>{connection === 'connecting' ? 'Waiting for the terminal to be ready. Input will be enabled automatically.' : connectionError || 'Reconnecting automatically when you return to this tab or your connection comes back.'}</span>
          {connection === 'closed' && <button type="button" onClick={() => setReconnectCount((count) => count + 1)}>Reconnect</button>}
        </div>}
      </div>
      <form className={`terminal-command-box ${commandEnterArmed ? 'is-enter-armed' : ''}`} onSubmit={(event) => { event.preventDefault(); void submitCommandInput() }}>
        {(uploading || attachments.length > 0) && <div className="terminal-attachments" aria-label="Uploaded files">
          <div className="terminal-upload-status" role="status">{uploading || 'Saved on the MuxMap host. Paths added to your message.'}</div>
          {attachments.map((file) => <div className="terminal-attachment" key={file.path}>
            <a href={file.url} target="_blank" rel="noreferrer" title={`Open ${file.name}`}>
              {file.type.startsWith('image/') ? <img src={file.url} alt={file.name} /> : <FileIcon aria-label={file.name} />}
            </a>
            <div><strong>{file.name}</strong><code>{file.path}</code></div>
            <button type="button" onClick={() => void copyAttachmentPath(file.path)} aria-label={`Copy path for ${file.name}`} title={copiedPath === file.path ? 'Copied' : 'Copy path'}>{copiedPath === file.path ? <CheckIcon /> : <CopyIcon />}</button>
          </div>)}
        </div>}
        <label>
          <textarea
            ref={commandInputRef}
            value={commandInput}
            disabled={inputDisabled}
            rows={3}
            placeholder="Type or paste… double Enter to send"
            title="Double Enter sends; Shift+Enter adds a line"
            onChange={(event) => { setCommandInput(event.target.value); setHistoryIndex(-1); updateCommandEnterArm(null) }}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files)
              if (!files.length) return
              event.preventDefault()
              void uploadCommandFiles(files)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                const action = commandInputEnterAction({ value: commandInput, disabled: inputDisabled || Boolean(uploading), shiftKey: event.shiftKey, lastEnterAt: lastCommandEnterAt.current, now: Date.now() })
                updateCommandEnterArm(action.nextLastEnterAt)
                if (action.preventDefault) event.preventDefault()
                if (action.submit) void submitCommandInput()
                if (action.forwardEnter) {
                  const socket = socketRef.current
                  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data: '\r' }))
                }
                return
              }
              updateCommandEnterArm(null)
              if (event.key === 'ArrowUp' && !event.shiftKey && !event.metaKey && !event.altKey) {
                event.preventDefault()
                navigateCommandHistory(1)
              }
              if (event.key === 'ArrowDown' && !event.shiftKey && !event.metaKey && !event.altKey) {
                event.preventDefault()
                navigateCommandHistory(-1)
              }
            }}
          />
          {commandEnterArmed && <span className="terminal-command-enter-hint" aria-live="polite">press Enter again to send</span>}
        </label>
        <div className="terminal-command-actions">
          <input ref={uploadInputRef} type="file" multiple hidden onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void uploadCommandFiles(files) }} />
          {inputHistory.length > 0 && <button className="is-history" type="button" onClick={() => navigateCommandHistory(1)} title="Previous input">↑</button>}
          {historyIndex >= 0 && <button className="is-history" type="button" onClick={() => navigateCommandHistory(-1)} title="Next input">↓</button>}
          <button className="terminal-upload-trigger" type="button" onClick={() => uploadInputRef.current?.click()} disabled={inputDisabled || Boolean(uploading)} aria-label="Upload files" title="Upload or drop images or files onto the terminal (up to 20 MB each)"><UploadIcon aria-hidden="true" /></button>
          <TerminalShortcuts disabled={inputDisabled} onSend={sendTerminalShortcut} onPaste={pasteCommandInput} />
          <button className="is-send" type="submit" disabled={!commandInput.trim() || inputDisabled || Boolean(uploading)}>Send</button>
        </div>
      </form>
    </section>
  )
}

export default TerminalPanel

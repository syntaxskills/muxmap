type Point = { x: number; y: number }
type TerminalSelectionEvent = { readonly button: number; readonly altKey: boolean; readonly shiftKey: boolean }
export type TerminalWheelMode = 'auto' | 'muxmap' | 'application'
export type RecentTerminalInput = { data: string; at: number }
export type TerminalScrollMultipliers = { precision: number; discrete: number }
export type TerminalMousePosition = { col: number; row: number }
export const COMMAND_DOUBLE_ENTER_MS = 900
export const COMMAND_SUBMIT_ENTER_DELAY_MS = 150
export const MAX_BROWSER_TERMINAL_SCROLLBACK = 2000

export function consumeTerminalFileDrag(event: {
  dataTransfer: Pick<DataTransfer, 'types' | 'dropEffect'> | null
  preventDefault(): void
  stopPropagation(): void
}, enabled: boolean) {
  if (!event.dataTransfer?.types.includes('Files')) return false
  event.preventDefault()
  event.stopPropagation()
  event.dataTransfer.dropEffect = enabled ? 'copy' : 'none'
  return true
}

export function terminalVirtualKeyData(data: string, shift: boolean, applicationCursorKeysMode: boolean) {
  if (shift && data === '\t') return '\x1b[Z'
  if (data.startsWith('\x1b[') && /^[ABCD]$/.test(data.slice(2))) {
    return `\x1b${shift ? '[1;2' : applicationCursorKeysMode ? 'O' : '['}${data.at(-1)}`
  }
  return data
}

export function terminalShortcutData(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'altKey'>) {
  if (event.metaKey && (event.key === 'Backspace' || event.key === 'Delete')) return '\x15'
  if (event.metaKey && event.key === 'ArrowLeft') return '\x01'
  if (event.metaKey && event.key === 'ArrowRight') return '\x05'
  if (event.altKey && event.key === 'ArrowLeft') return '\x1bb'
  if (event.altKey && event.key === 'ArrowRight') return '\x1bf'
  return null
}

export function shouldCopyTerminalSelection(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey'>,
  hasSelection: boolean,
) {
  return hasSelection && event.key.toLowerCase() === 'c' && (event.metaKey || (event.ctrlKey && event.shiftKey))
}

export function consumeTerminalWheel(
  remainder: number,
  deltaY: number,
  deltaMode: number,
  rows: number,
  cellHeight: number,
  multipliers: TerminalScrollMultipliers = { precision: 4, discrete: 3 },
) {
  const unit = Math.max(1, cellHeight)
  const adjusted = deltaMode === 0
    ? deltaY * multipliers.precision
    : deltaMode === 1
      ? deltaY * unit * multipliers.discrete
      : deltaY * rows * unit
  const total = remainder + adjusted
  const rawLines = Math.trunc(total / unit)
  const lines = Math.max(-200, Math.min(200, rawLines))
  return { lines, remainder: lines === rawLines ? total - lines * unit : 0 }
}

export function attachTerminalTouchScroll(element: HTMLElement, cellHeight: () => number, scroll: (lines: number, point: Pick<Touch, 'clientX' | 'clientY'>) => void) {
  let gesture: { id: number; x: number; y: number; lastY: number; remainder: number; scrolling: boolean } | null = null
  const start = (event: TouchEvent) => {
    event.stopImmediatePropagation()
    const touch = event.touches.length === 1 ? event.touches[0] : null
    gesture = touch ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, lastY: touch.clientY, remainder: 0, scrolling: false } : null
  }
  const move = (event: TouchEvent) => {
    event.stopImmediatePropagation()
    const touch = event.touches.length === 1 ? event.touches[0] : null
    if (!gesture || !touch || touch.identifier !== gesture.id) {
      gesture = null
      return
    }
    if (!gesture.scrolling) {
      const dx = Math.abs(touch.clientX - gesture.x)
      const dy = Math.abs(touch.clientY - gesture.y)
      if (Math.max(dx, dy) < 6) return
      if (dx >= dy) {
        gesture = null
        return
      }
      gesture.scrolling = true
    }
    event.preventDefault()
    const intent = consumeTerminalWheel(gesture.remainder, gesture.lastY - touch.clientY, 0, 1, cellHeight(), { precision: 1, discrete: 1 })
    gesture.lastY = touch.clientY
    gesture.remainder = intent.remainder
    if (intent.lines) scroll(intent.lines, touch)
  }
  const end = (event: TouchEvent) => {
    event.stopImmediatePropagation()
    if (gesture?.scrolling) event.preventDefault()
    gesture = null
  }
  // Capture before xterm: tmux history and fullscreen apps need the same route as wheel input.
  element.addEventListener('touchstart', start, { capture: true, passive: true })
  element.addEventListener('touchmove', move, { capture: true, passive: false })
  element.addEventListener('touchend', end, { capture: true, passive: false })
  element.addEventListener('touchcancel', end, { capture: true, passive: false })
  return () => {
    element.removeEventListener('touchstart', start, { capture: true })
    element.removeEventListener('touchmove', move, { capture: true })
    element.removeEventListener('touchend', end, { capture: true })
    element.removeEventListener('touchcancel', end, { capture: true })
  }
}

export function terminalWheelHandledByApplication(applicationInteractive: boolean, mode: TerminalWheelMode) {
  if (mode === 'application') return true
  if (mode === 'muxmap') return false
  return applicationInteractive
}

export function terminalMousePosition(point: Pick<MouseEvent, 'clientX' | 'clientY'>, screen: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, cols: number, rows: number): TerminalMousePosition {
  return {
    col: Math.max(1, Math.min(cols, Math.floor((point.clientX - screen.left) * cols / Math.max(1, screen.width)) + 1)),
    row: Math.max(1, Math.min(rows, Math.floor((point.clientY - screen.top) * rows / Math.max(1, screen.height)) + 1)),
  }
}

export function terminalSgrWheelReports(lines: number, position: TerminalMousePosition = { col: 1, row: 1 }) {
  const count = Math.min(200, Math.abs(Math.trunc(lines)))
  if (!count) return ''
  return `\x1b[<${lines < 0 ? 64 : 65};${position.col};${position.row}M`.repeat(count)
}

export function coalesceTerminalSgrWheelLines(currentLines: number, nextLines: number) {
  return Math.max(-200, Math.min(200, Math.trunc(currentLines + nextLines)))
}

export function terminalSgrWheelBatchReports(lines: readonly number[]) {
  return terminalSgrWheelReports(lines.reduce((total, line) => coalesceTerminalSgrWheelLines(total, line), 0))
}

export function terminalScrollbackLimit(value: unknown) {
  const lines = Number(value)
  if (!Number.isFinite(lines)) return MAX_BROWSER_TERMINAL_SCROLLBACK
  return Math.max(0, Math.min(MAX_BROWSER_TERMINAL_SCROLLBACK, Math.trunc(lines)))
}

export function forceTerminalTextSelection(event: TerminalSelectionEvent, mouseTracking: boolean) {
  if (!mouseTracking || event.button !== 0) return false
  Object.defineProperties(event, { altKey: { value: true }, shiftKey: { value: true } })
  return true
}

export function shouldDropDuplicateTerminalInput(data: string, previous: RecentTerminalInput | undefined, now: number, enabled: boolean) {
  return enabled && data.length >= 8 && Boolean(previous) && previous!.data === data && now - previous!.at <= 1500
}

export function commandInputSubmissionWrites(value: string) {
  return [value.replace(/\r?\n/g, '\r'), '\r'] as const
}

export function commandInputEnterAction(input: { value: string; disabled: boolean; shiftKey: boolean; lastEnterAt: number | null; now: number; windowMs?: number }) {
  if (input.shiftKey || input.disabled) return { submit: false, forwardEnter: false, preventDefault: false, nextLastEnterAt: null }
  const windowMs = input.windowMs ?? COMMAND_DOUBLE_ENTER_MS
  const send = input.lastEnterAt !== null && input.now - input.lastEnterAt <= windowMs
  return {
    submit: send && Boolean(input.value.trim()),
    forwardEnter: send && !input.value.trim(),
    preventDefault: true,
    nextLastEnterAt: send ? null : input.now,
  }
}

export function stopSessionIntent(confirming: boolean) {
  return confirming ? 'stop' : 'confirm'
}

export function drainTerminalOutputBuffer(queue: string[], maxChars: number) {
  let remaining = Math.max(0, maxChars)
  let output = ''
  while (queue.length > 0 && remaining > 0) {
    const chunk = queue[0]
    if (chunk.length <= remaining) {
      output += chunk
      remaining -= chunk.length
      queue.shift()
    } else {
      output += chunk.slice(0, remaining)
      queue[0] = chunk.slice(remaining)
      remaining = 0
    }
  }
  return output
}

export function dragOffset(origin: Point, start: Point, current: Point): Point {
  return { x: origin.x + current.x - start.x, y: origin.y + current.y - start.y }
}

export function normalizeTerminalOpacity(value: unknown) {
  if (value === null || value === '') return 96
  const opacity = Number(value)
  return Number.isFinite(opacity) ? Math.min(100, Math.max(45, opacity)) : 96
}

export function normalizeTerminalSplit(value: unknown) {
  if (value === null || value === '') return 50
  const split = Number(value)
  return Number.isFinite(split) ? Math.round(Math.min(75, Math.max(25, split))) : 50
}

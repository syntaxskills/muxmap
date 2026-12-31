import { useEffect, useState, type ReactNode } from 'react'
import { api } from './api.ts'
import { taskStatuses, type NodeTask, type TaskStatus, type WorkNode } from './model.ts'

type ContextView = {
  node: NodeTask & { status: TaskStatus; cwd: string; cwdIsDefault: boolean; project?: string; cwdSourceId?: string; projectSourceId?: string }
  parent: { title: string; goal?: string } | null
  effectiveContext: Record<string, unknown>
  contextSources: Record<string, string>
}

type Props = {
  node: WorkNode
  nodes: Map<string, WorkNode>
  onSaved: () => Promise<void>
  children: ReactNode
  demoMode: boolean
}

function formatValue(value: unknown) {
  if (typeof value === 'string' && parseValue(value) === value) return value
  return JSON.stringify(value)
}

function parseValue(text: string): unknown {
  try { return JSON.parse(text) ?? text } catch { return text }
}

export function NodeContextEditor({ node, nodes, onSaved, children, demoMode }: Props) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<ContextView>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [values, setValues] = useState<Record<string, string | null>>({})
  const [key, setKey] = useState('')
  const dirty = Object.keys(draft).length > 0 || Object.keys(values).length > 0
  const path = `/api/nodes/${node.id}/context`
  let revision = ''
  for (let current: WorkNode | undefined = node; current; current = current.parentId ? nodes.get(current.parentId) : undefined) {
    revision += current.id + current.updatedAt
  }

  useEffect(() => {
    if (!open || demoMode) return
    const controller = new AbortController()
    api<ContextView>(path, { signal: controller.signal }).then(setView).catch((reason) => {
      if (!controller.signal.aborted) setError(reason.message)
    })
    return () => controller.abort()
  }, [open, path, revision, demoMode])

  function edit(field: string, value: string) {
    setDraft((current) => ({ ...current, [field]: value }))
  }

  function reset() {
    setDraft({})
    setValues({})
    setKey('')
    setError('')
  }

  async function save() {
    setSaving(true)
    setError('')
    try {
      const patch: Record<string, unknown> = { ...draft }
      if (draft.result !== undefined) patch.result = draft.result.trim() ? JSON.parse(draft.result) : null
      if (draft.cwd === '') patch.cwd = null
      if (draft.project === '') patch.project = null
      patch.context = Object.fromEntries(Object.entries(values).map(([name, text]) => [name, text === null ? null : parseValue(text)]))
      const next = await api<ContextView>(path, { method: 'PATCH', body: JSON.stringify(patch) })
      setView(next)
      reset()
      await onSaved()
    } catch (reason) {
      setError(reason instanceof SyntaxError ? 'Result must be a JSON object.' : reason instanceof Error ? reason.message : 'Unable to save context')
    } finally { setSaving(false) }
  }

  const source = (id: string) => nodes.get(id)?.title ?? id
  const keys = new Set([...Object.keys(view?.effectiveContext ?? {}), ...Object.keys(values)])
  const name = key.trim()
  return (
    <details className="node-context" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary><span>Context</span><small>{(node.taskStatus ?? 'pending').replace('_', ' ')}</small></summary>
      <div className="node-context-fields">
        {!view && error && <span className="context-error" role="alert">{error}</span>}
        {!demoMode && !view && !error && <small>Loading context…</small>}
        {view && <fieldset className="task-fields" disabled={saving}>
          {view.parent?.goal && <div className="parent-goal"><strong>{view.parent.title}</strong>{view.parent.goal}</div>}
          <label>Task status<select value={draft.status ?? view.node.status} onChange={(event) => edit('status', event.target.value)}>
            {taskStatuses.map((status) => <option key={status} value={status}>{status.replace('_', ' ')}</option>)}
          </select></label>
          <label>Goal<textarea rows={2} value={draft.goal ?? view.node.goal ?? ''} onChange={(event) => edit('goal', event.target.value)} placeholder="What should this node deliver?" /></label>
          {(['cwd', 'project'] as const).map((field) => {
            const owner = field === 'cwd' ? view.node.cwdSourceId : view.node.projectSourceId
            const value = view.node[field] ?? ''
            const isDefault = field === 'cwd' && view.node.cwdIsDefault
            return <div className="context-entry" key={field}>
              <label>{field === 'cwd' ? 'Working directory' : 'Project'}
                <input value={draft[field] ?? value} placeholder={node.parentId ? 'Inherit from parent' : 'Use default'} onChange={(event) => edit(field, event.target.value)} />
              </label>
              {owner && draft[field] === undefined && <small>Inherited from {source(owner)}</small>}
              {isDefault && draft[field] === undefined && <small>Server default</small>}
              {value && !isDefault && !owner && <button type="button" onClick={() => edit(field, '')}>{node.parentId ? 'Inherit' : 'Reset'}</button>}
            </div>
          })}
          <div className="context-heading">Shared context</div>
          <small>Children inherit these values. Enter text or JSON.</small>
          {[...keys].map((field) => {
            const owner = Object.hasOwn(view.contextSources, field) ? view.contextSources[field] : undefined
            const inherited = owner && owner !== node.id
            const removed = values[field] === null
            return <div className="context-entry" key={field}>
              <label>{field}
                <input aria-label={`Value for ${field}`} disabled={removed} value={removed ? '' : Object.hasOwn(values, field) ? values[field]! : formatValue(view.effectiveContext[field])}
                  onChange={(event) => setValues({ ...values, [field]: event.target.value })} />
              </label>
              {removed ? <small>Removed on save</small> : inherited && !Object.hasOwn(values, field) && <small>Inherited from {source(owner)}</small>}
              {(!inherited || Object.hasOwn(values, field)) && <button type="button" onClick={() => {
                const next = { ...values }
                if (removed || inherited || !owner) delete next[field]
                else next[field] = null
                setValues(next)
              }}>{removed || inherited ? 'Undo' : 'Remove'}</button>}
            </div>
          })}
          <div className="context-entry">
            <input aria-label="New context key" placeholder="New key" value={key} onChange={(event) => setKey(event.target.value)} />
            <button type="button" disabled={!name || keys.has(name)} onClick={() => { setValues({ ...values, [name]: '' }); setKey('') }}>Add</button>
          </div>
          <label>Result · JSON object<textarea rows={3} placeholder='{"summary": "…"}' value={draft.result ?? (view.node.result ? JSON.stringify(view.node.result, null, 2) : '')} onChange={(event) => edit('result', event.target.value)} /></label>
          {error && <span className="context-error" role="alert">{error}</span>}
          <div className="context-actions">
            <button type="button" disabled={!dirty} onClick={reset}>Discard</button>
            <button type="button" disabled={!dirty} onClick={() => void save()}>{saving ? 'Saving…' : 'Save context'}</button>
          </div>
        </fieldset>}
        {children}
      </div>
    </details>
  )
}

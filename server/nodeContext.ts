import { taskStatuses, treeScopes, type NodeTask, type TaskStatus, type WorkNode } from '../src/model.ts'
import { effectiveArchivedNodeIds } from '../src/graph.ts'

// The database stores only overrides. A resolved value always points to its original owner.
export function resolveDefaults(nodes: WorkNode[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const resolved = new Set<string>()
  function visit(node: WorkNode) {
    if (resolved.has(node.id)) return
    resolved.add(node.id)
    const parent = node.parentId && byId.get(node.parentId)
    if (!parent) return
    visit(parent)
    if (!node.repoPath && parent.repoPath) {
      node.repoPath = parent.repoPath
      node.repoPathSourceId = parent.repoPathSourceId ?? parent.id
    }
    if (!node.project && parent.project) {
      node.project = parent.project
      node.projectSourceId = parent.projectSourceId ?? parent.id
    }
  }
  nodes.forEach(visit)
  return nodes
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function mergeTask(task: NodeTask, patch: Record<string, unknown>) {
  const fields = ['goal', 'context', 'result', 'status', 'project', 'cwd']
  if (!object(patch) || !Object.keys(patch).length || Object.keys(patch).some((key) => !fields.includes(key))) {
    throw new Error('Expected a node context patch with supported fields')
  }
  if (patch.status !== undefined && !taskStatuses.includes(patch.status as TaskStatus)) throw new Error('Invalid task status')
  for (const key of ['goal', 'project', 'cwd']) {
    if (patch[key] != null && typeof patch[key] !== 'string') throw new Error(`${key} must be a string or null`)
  }
  if (patch.goal !== undefined) task.goal = (patch.goal as string | null)?.trim() || undefined
  if (patch.result !== undefined) {
    if (patch.result !== null && !object(patch.result)) throw new Error('result must be an object or null')
    task.result = patch.result ?? undefined
  }
  if (patch.context !== undefined) {
    if (!object(patch.context)) throw new Error('context must be an object')
    for (const [key, value] of Object.entries(patch.context)) {
      if (!key.trim() || key !== key.trim() || key.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid context key')
      if (value === null) delete task.context[key]
      else task.context[key] = value
    }
  }
  const json = JSON.stringify(task)
  if (Buffer.byteLength(json) > 16384) throw new Error('Node context exceeds 16 KiB. Link a file for larger artifacts.')
  return json
}

export type TreeItem = Pick<WorkNode, 'id' | 'parentId' | 'type' | 'title' | 'archivedAt'> & {
  status: TaskStatus
  terminalStatus: string | null
  agentState: string | null
}

export function treePage(items: TreeItem[], id: string, params: URLSearchParams) {
  const scope = params.get('scope') ?? 'subtree'
  if (!treeScopes.some((name) => name === scope)) throw new Error('Invalid tree scope')
  function number(key: string, fallback: number, min: number, max: number) {
    const value = Number(params.get(key) ?? fallback)
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`)
    return value
  }
  const depth = number('depth', scope === 'parent' ? 1 : Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER)
  const offset = number('offset', 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = number('limit', 50, 1, 100)
  const archived = effectiveArchivedNodeIds(items)
  const nodes = items.filter((node) => !archived.has(node.id))
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const self = byId.get(id)
  if (!self) throw new Error('Active node not found')
  let selected: TreeItem[] = []
  if (scope === 'self') selected = [self]
  else if (scope === 'siblings') selected = nodes.filter((node) => node.parentId === self.parentId && node.id !== id)
  else if (scope === 'ancestors') {
    let parent = self.parentId
    while (parent && selected.length < depth) {
      const node = byId.get(parent)!
      selected.push(node)
      parent = node.parentId
    }
    selected.reverse()
  } else {
    const root = scope === 'workspace' ? nodes.find((node) => !node.parentId)!
      : scope === 'parent' && self.parentId ? byId.get(self.parentId)! : self
    const children = new Map<string, TreeItem[]>()
    for (const node of nodes) {
      if (!node.parentId) continue
      const siblings = children.get(node.parentId) ?? []
      siblings.push(node)
      children.set(node.parentId, siblings)
    }
    const stack = [{ node: root, level: 0 }]
    while (stack.length) {
      const { node, level } = stack.pop()!
      selected.push(node)
      if (level >= depth) continue
      const branch = children.get(node.id) ?? []
      for (let i = branch.length - 1; i >= 0; i--) stack.push({ node: branch[i], level: level + 1 })
    }
  }
  return {
    nodeId: id, scope, total: selected.length,
    nodes: selected.slice(offset, offset + limit),
    nextOffset: offset + limit < selected.length ? offset + limit : null,
  }
}

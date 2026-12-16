import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { addCommandHooks, isMuxMapAgentHookCommand } from '../server/agents.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mode = process.argv[2] === 'status' ? 'status' : 'install'
const available = (command: string) => spawnSync(command, ['--version'], { shell: process.platform === 'win32', stdio: 'ignore' }).status === 0
const hookCommand = (kind: 'codex' | 'claude' | 'kimi') => `node "${join(root, 'server/agent-hook.mjs')}" ${kind}`

function readJson(path: string) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : {}
  } catch (error) {
    throw new Error(`Cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function installJson(path: string, kind: 'codex' | 'claude', events: string[]) {
  const config = readJson(path)
  const command = hookCommand(kind)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(addCommandHooks(config, events, command, kind), null, 2)}\n`, { mode: 0o600 })
  console.log(`Updated ${kind} hooks in ${path}`)
}

function hookCommandsForEvent(config: Record<string, unknown>, event: string) {
  const hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks as Record<string, unknown> : {}
  const groups = Array.isArray(hooks[event]) ? hooks[event] as Array<Record<string, unknown>> : []
  return groups.flatMap((group) => Array.isArray(group.hooks)
    ? group.hooks.flatMap((hook) => hook && typeof hook === 'object' ? [(hook as Record<string, unknown>).command] : [])
    : [])
}

function printJsonStatus(path: string, kind: 'codex' | 'claude', events: string[]) {
  if (!available(kind)) {
    console.log(`${kind}: unavailable`)
    return
  }
  const command = hookCommand(kind)
  let config: Record<string, unknown>
  try {
    config = readJson(path)
  } catch (error) {
    console.log(`${kind}: invalid config (${error instanceof Error ? error.message : String(error)})`)
    return
  }
  const missing = events.filter((event) => !hookCommandsForEvent(config, event).includes(command))
  const stale = events.filter((event) => hookCommandsForEvent(config, event).some((candidate) => (
    isMuxMapAgentHookCommand(candidate, kind) && candidate !== command
  )))
  const state = missing.length === 0 && stale.length === 0 ? 'current' : stale.length > 0 ? 'outdated' : 'missing'
  console.log(`${kind}: ${state} (${path})`)
  if (missing.length > 0) console.log(`  missing events: ${missing.join(', ')}`)
  if (stale.length > 0) console.log(`  stale events: ${stale.join(', ')}`)
}

function configureKimi() {
  const version = spawnSync('kimi', ['--version'], { shell: process.platform === 'win32', encoding: 'utf8', timeout: 10000 })
  if (version.status !== 0) return console.log('kimi: unavailable')
  const legacy = /\b[01]\.\d+\.\d+\b/.test(version.stdout)
  const directory = legacy ? process.env.KIMI_SHARE_DIR || join(homedir(), '.kimi') : process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code')
  const path = join(directory, 'config.toml')
  const original = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'Notification', 'SessionEnd']
  if (!legacy) events.push('PermissionRequest', 'PermissionResult', 'StopFailure', 'Interrupt', 'TurnStarted')
  const rules = events.map(event => `[[hooks]]\nevent = "${event}"\ncommand = ${JSON.stringify(hookCommand('kimi'))}\ntimeout = 3`)
  const block = `# BEGIN MuxMap hooks\n${rules.join('\n\n')}\n# END MuxMap hooks`
  const existing = /^# BEGIN MuxMap hooks\r?\n[\s\S]*?^# END MuxMap hooks\r?$/m
  const installed = existing.test(original)
  if (mode === 'status') {
    const state = original.replaceAll('\r\n', '\n').includes(block) ? 'current' : installed ? 'outdated' : 'missing'
    return console.log(`kimi: ${state} (${path})`)
  }
  if (!installed && /^# (BEGIN|END) MuxMap hooks/m.test(original)) throw new Error(`Incomplete MuxMap hook block in ${path}`)
  if (/^\s*hooks\s*=/m.test(original)) throw new Error(`Use [[hooks]] tables instead of an inline hooks array in ${path}`)
  const updated = installed ? original.replace(existing, () => block) : `${original}${original ? '\n\n' : ''}${block}\n`
  mkdirSync(directory, { recursive: true })
  if (original !== updated) writeFileSync(path, updated, { mode: 0o600 })
  console.log(`Updated kimi hooks in ${path}`)
}

function installPi() {
  const target = join(homedir(), '.pi/agent/extensions/muxmap-status.ts')
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(join(root, 'integrations/pi-status.ts'), target)
  console.log(`Updated Pi extension in ${target}`)
}

function printPiStatus() {
  if (!available('pi')) {
    console.log('pi: unavailable')
    return
  }
  const target = join(homedir(), '.pi/agent/extensions/muxmap-status.ts')
  console.log(`pi: ${existsSync(target) ? 'installed' : 'missing'} (${target})`)
}

configureKimi()
if (mode === 'status') {
  printJsonStatus(join(homedir(), '.codex/hooks.json'), 'codex', ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'])
  printJsonStatus(join(homedir(), '.claude/settings.json'), 'claude', ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'ElicitationResult', 'Notification', 'TaskCreated', 'TaskCompleted', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'SessionEnd'])
  printPiStatus()
} else {
  if (available('codex')) installJson(join(homedir(), '.codex/hooks.json'), 'codex', ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'])
  else console.log('Skipped codex hooks: codex command unavailable')
  if (available('claude')) installJson(join(homedir(), '.claude/settings.json'), 'claude', ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'ElicitationResult', 'Notification', 'TaskCreated', 'TaskCompleted', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure', 'SessionEnd'])
  else console.log('Skipped claude hooks: claude command unavailable')
  if (available('pi')) installPi()
  else console.log('Skipped Pi extension: pi command unavailable')
  console.log('Run `npm run hooks:status` to verify hook paths.')
}

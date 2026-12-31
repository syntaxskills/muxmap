import { randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn as spawnPty, type IPtyForkOptions, type IWindowsPtyForkOptions } from 'node-pty'
import MarkdownIt from 'markdown-it'
import { WebSocketServer, type WebSocket } from 'ws'
import type { NodeStepDefinition, TerminalBackend, TerminalSession } from '../src/model.ts'
import {
  createSessionManager,
  defaultTerminalBackend,
  defaultTmuxArgs,
  defaultTmuxEnv,
  defaultZellijEnv,
  realTmux,
  realZellij,
  tmuxExecutable,
  zellijConfigPath,
  zellijExecutable,
  type MultiplexerAdapters,
  type RuntimeDiscoverySnapshot,
  type TmuxAdapter,
} from './sessions.ts'
import { createStore, StoreValidationError } from './store.ts'
import type { ProcessInfo } from './agents.ts'
import { terminalBackendsForPlatform, type RuntimePlatform } from '../src/settings.ts'
import { defaultNodeStepDefinitions } from '../src/nodeSteps.ts'
import { canBulkRecoverAgentSession, effectiveArchivedNodeIds, nodeHasLiveSession } from '../src/graph.ts'
import { terminalSgrWheelReports, type TerminalMousePosition } from '../src/terminalInteraction.ts'

export type PtyHandle = {
  onData(listener: (data: string) => void): void
  onExit(listener: () => void): void
  write(data: string): void
  scroll(lines: number, position?: TerminalMousePosition): void
  resize(cols: number, rows: number): void
  kill(): void
}

type TerminalSize = { cols: number; rows: number }

export type PtyFactory = (session: TerminalSession, size?: TerminalSize) => PtyHandle

type ServerOptions = {
  databasePath: string
  allowedRoots: string[] // Empty means unrestricted on every drive and network share.
  token?: string
  requireBasicAuth?: boolean
  tmux?: TmuxAdapter
  multiplexers?: MultiplexerAdapters
  defaultBackend?: TerminalBackend
  ptyFactory?: PtyFactory
  staticDirectory?: string
  allowedOrigins?: string[]
  processReader?: () => ProcessInfo[]
  processReaderAsync?: () => Promise<ProcessInfo[]>
  platform?: RuntimePlatform
  activityWriteIntervalMs?: number
  outputFlushIntervalMs?: number
  attachmentsDirectory?: string
  nodeStepDefinitions?: NodeStepDefinition[]
  initialResizeDelayMs?: number
  recoverAgentsDelayMs?: number
  recoverAgentsDelay?: (milliseconds: number) => Promise<void>
  fileEditorLauncher?: (editor: FileEditor, target: string, line?: number, column?: number) => Promise<void>
}

type FileEditor = 'vscode' | 'zed'

const mimeTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

const browserPreviewMimeTypes: Record<string, string> = {
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
}

const textPreviewExtensions = new Set([
  '.bash', '.c', '.cc', '.cjs', '.cpp', '.cs', '.css', '.env', '.fish', '.go', '.h', '.hpp',
  '.html', '.java', '.js', '.json', '.jsx', '.kt', '.lock', '.log', '.md', '.mdx', '.mjs',
  '.php', '.py', '.rb', '.rs', '.scss', '.sh', '.sql', '.swift', '.toml', '.ts', '.tsx',
  '.txt', '.yaml', '.yml', '.zsh',
])

const attachmentTypes: Record<string, string> = {
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

export function tmuxPtyFallbackCommand(tmux: string, args: string[]) {
  return `exec ${[tmux, ...args].map(shellQuote).join(' ')}`
}

function spawnTmuxPty(tmux: string, args: string[], session: TerminalSession, size?: TerminalSize) {
  const options: IPtyForkOptions = {
    name: 'xterm-256color',
    cwd: session.cwd,
    env: { ...defaultTmuxEnv(), TERM: 'xterm-256color' } as Record<string, string>,
  }
  if (size) {
    options.cols = size.cols
    options.rows = size.rows
  }
  try {
    return spawnPty(tmux, args, options)
  } catch (error) {
    if (process.platform === 'win32') throw error
    return spawnPty('/bin/sh', ['-lc', tmuxPtyFallbackCommand(tmux, args)], options)
  }
}

export const defaultPtyFactory: PtyFactory = (session, size) => {
  if (session.backend === 'zellij') {
    const options: IWindowsPtyForkOptions = {
      name: 'xterm-256color',
      cwd: session.cwd,
      env: { ...defaultZellijEnv(), TERM: 'xterm-256color' } as Record<string, string>,
      useConptyDll: process.platform === 'win32',
    }
    if (size) {
      options.cols = size.cols
      options.rows = size.rows
    }
    const pty = spawnPty(zellijExecutable(), ['--config', zellijConfigPath(), 'attach', '--create', session.runtimeName], options)
    return {
      onData: (listener) => { pty.onData(listener) },
      onExit: (listener) => { pty.onExit(listener) },
      write: (data) => { pty.write(data) },
      // Older clients omit coordinates; the top-left cell belongs to Zellij's tab bar.
      scroll: (lines, position = { col: Math.ceil(pty.cols / 2), row: Math.ceil(pty.rows / 2) }) => {
        const count = Math.min(200, Math.abs(Math.trunc(lines)))
        if (count) pty.write(terminalSgrWheelReports(Math.sign(lines) * Math.ceil(count / 3), position))
      },
      resize: (cols, rows) => { pty.resize(cols, rows) },
      kill: () => { pty.kill() },
    }
  }
  const tmux = tmuxExecutable()
  const mouse = spawnSync(tmux, defaultTmuxArgs('set-option', '-t', session.runtimeName, 'mouse', 'on'), { encoding: 'utf8', env: defaultTmuxEnv() })
  if (mouse.status !== 0) throw new Error(mouse.stderr.trim() || 'Unable to enable tmux scrolling')
  const pty = spawnTmuxPty(tmux, defaultTmuxArgs('attach-session', '-t', session.runtimeName), session, size)
  return {
    onData: (listener) => { pty.onData(listener) },
    onExit: (listener) => { pty.onExit(listener) },
    write: (data) => { pty.write(data) },
    scroll: (lines) => {
      const count = Math.min(200, Math.abs(Math.trunc(lines)))
      if (!count) return
      if (lines < 0) {
        const mode = spawnSync('tmux', defaultTmuxArgs('display-message', '-p', '-t', session.runtimeName, '#{pane_in_mode}'), { encoding: 'utf8', env: defaultTmuxEnv() })
        if (mode.stdout.trim() !== '1') spawnSync('tmux', defaultTmuxArgs('copy-mode', '-e', '-t', session.runtimeName), { env: defaultTmuxEnv() })
      }
      spawnSync('tmux', defaultTmuxArgs('send-keys', '-X', '-N', String(count), '-t', session.runtimeName, lines < 0 ? 'scroll-up' : 'scroll-down'), { env: defaultTmuxEnv() })
    },
    resize: (cols, rows) => { pty.resize(cols, rows) },
    kill: () => { pty.kill() },
  }
}

function cookieValue(request: IncomingMessage, name: string) {
  const cookies = request.headers.cookie?.split(';') ?? []
  for (const cookie of cookies) {
    const [key, ...value] = cookie.trim().split('=')
    if (key === name) return decodeURIComponent(value.join('='))
  }
}

function hasBasicToken(request: IncomingMessage, token: string) {
  const encoded = request.headers.authorization?.match(/^Basic (.+)$/i)?.[1]
  if (encoded === undefined) return false
  const supplied = Buffer.from(encoded, 'base64')
  const expected = Buffer.from(`muxmap:${token}`)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function htmlEscape(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function jsLiteral(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

function expandHome(path: string) {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
    ? join(homedir(), path.slice(2))
    : path
}

function isWithinRoot(candidate: string, root: string) {
  const offset = relative(root, candidate)
  return offset === '' || (!!offset && !offset.startsWith('..') && !isAbsolute(offset))
}

function cwdInputs(inputCwd: string | null | Array<string | undefined>) {
  const values = Array.isArray(inputCwd) ? inputCwd : [inputCwd ?? undefined]
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))]
}

function safeFilePath(inputPath: string | null, inputCwd: string | null | Array<string | undefined>, allowedRoots: string[]) {
  if (!inputPath?.trim()) throw new Error('File path is required')
  const roots = allowedRoots.map((root) => realpathSync(resolve(expandHome(root)))).filter(Boolean)
  const rawPath = expandHome(inputPath)
  const cwdCandidates = cwdInputs(inputCwd)
  const defaultCwd = roots[0] ?? process.cwd()
  const attempts = isAbsolute(rawPath) ? [defaultCwd] : cwdCandidates.length > 0 ? cwdCandidates : [defaultCwd]
  const errors: Error[] = []
  for (const attempt of attempts) {
    try {
      const cwd = realpathSync(resolve(expandHome(attempt)))
      if (roots.length > 0 && !roots.some((root) => isWithinRoot(cwd, root))) throw new Error('Working directory is outside allowed roots')
      const candidate = realpathSync(isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath))
      if (roots.length > 0 && !roots.some((root) => isWithinRoot(candidate, root))) throw new Error('File path is outside allowed roots')
      const stat = statSync(candidate)
      if (!stat.isFile()) throw new Error('Path is not a file')
      return { path: candidate, size: stat.size }
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error('Unable to open file'))
    }
  }
  throw errors.find((error) => /outside allowed roots/i.test(error.message)) ?? errors[0] ?? new Error('Unable to open file')
}

const mermaidModulePath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'mermaid', 'dist', 'mermaid.esm.min.mjs')
const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  highlight: (source, language) => language.trim().toLowerCase() === 'mermaid'
    ? `<pre class="mermaid">${htmlEscape(source)}</pre>`
    : '',
}).disable('smartquotes')
markdown.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  const token = tokens[index]
  token.attrSet('target', '_blank')
  token.attrSet('rel', 'noopener noreferrer')
  return self.renderToken(tokens, index, options)
}
markdown.renderer.rules.table_open = (tokens, index, options, _env, self) =>
  `<div class="markdown-table-scroll" role="region" aria-label="Scrollable table" tabindex="0">${self.renderToken(tokens, index, options)}`
markdown.renderer.rules.table_close = (tokens, index, options, _env, self) =>
  `${self.renderToken(tokens, index, options)}</div>`

type FileNodeReference = { id: string; title: string; origin?: boolean }

function fileNodesHtml(nodes: FileNodeReference[]) {
  if (nodes.length === 0) return '<div class="file-nodes"><span>No linked nodes</span></div>'
  return `<div class="file-nodes" aria-label="Linked nodes">${nodes.map((node, index) => `${index === 0 ? `<span>${node.origin ? 'From node' : 'Used by'}</span>` : index === 1 && nodes[0].origin ? '<span>Also used by</span>' : ''}<a href="/?node=${encodeURIComponent(node.id)}" title="Go to node: ${htmlEscape(node.title)}">${htmlEscape(node.title)}</a>`).join('')}</div>`
}

function fileHeaderHtml(path: string, content: string, line: number | undefined, column: number | undefined, nodes: FileNodeReference[], sourceHref?: string) {
  const metadata = {
    path,
    line,
    column,
    zedCommand: zedCopyCommand(path, line, column),
    zedPowerShellCommand: zedCopyCommand(path, line, column, 'win32'),
  }
  return `<header><div class="file-info"><strong>${htmlEscape(basename(path))}</strong><span>${htmlEscape(path)}${line ? `:${line}${column ? `:${column}` : ''}` : ''}</span>${fileNodesHtml(nodes)}</div><nav aria-label="File actions">
${sourceHref ? `<a href="${htmlEscape(sourceHref)}">Source</a>` : ''}
<button type="button" data-copy="path">Copy path</button>
<button type="button" data-copy="content">Copy content</button>
<details class="file-editors"><summary>Open in…</summary><div class="file-editor-options">
<div class="file-editor-row"><a href="${htmlEscape(zedFileUrl(path, line, column))}" data-editor-link="zed" title="Open in Zed on this computer">Zed</a><button type="button" class="file-editor-copy" data-copy="zed-command" aria-label="Copy command to open in Zed" title="Copy command to open in Zed"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg></button></div>
<button type="button" data-editor="vscode">VS Code</button>
</div></details>
</nav></header><textarea id="muxmap-file-content" hidden>${htmlEscape(content)}</textarea><script>
const muxmapFile = ${jsLiteral(metadata)};
const status = document.createElement('span');
status.className = 'muxmap-file-status';
status.setAttribute('role', 'status');
document.querySelector('header nav')?.append(status);
const editors = document.querySelector('.file-editors');
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && editors.open) {
    editors.open = false;
    editors.querySelector('summary').focus();
  }
});
async function copyText(value) {
  await navigator.clipboard.writeText(value);
  status.textContent = 'Copied';
  setTimeout(() => { status.textContent = ''; }, 1400);
}
document.addEventListener('click', async (event) => {
  const target = event.target instanceof Element ? event.target.closest('button,a,summary') : null;
  if (!editors.contains(target)) editors.open = false;
  if (!(target instanceof HTMLElement)) return;
  try {
    if (target.dataset.copy === 'path') await copyText(muxmapFile.path);
    if (target.dataset.copy === 'content') await copyText(document.getElementById('muxmap-file-content')?.value ?? '');
    if (target.dataset.copy === 'zed-command') await copyText(/Win/i.test(navigator.platform) ? muxmapFile.zedPowerShellCommand : muxmapFile.zedCommand);
    if (target.dataset.editorLink === 'zed') {
      editors.open = false;
      editors.querySelector('summary').focus();
      status.textContent = 'Opening Zed…';
      setTimeout(() => { status.textContent = ''; }, 1400);
    }
    if (target.dataset.editor) {
      editors.open = false;
      editors.querySelector('summary').focus();
      status.textContent = 'Opening…';
      const response = await fetch('/api/files/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...muxmapFile, action: target.dataset.editor }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Unable to open editor');
      status.textContent = 'Opened';
      setTimeout(() => { status.textContent = ''; }, 1400);
    }
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Action failed';
  }
});
</script>`
}

function filePreviewStyles(extra = '') {
  return `<script src="/theme.js"></script><style>
:root{color-scheme:dark light}body{margin:0;background:#111411;color:#dce2db;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
header{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:12px 16px;align-items:center;justify-content:space-between;padding:10px 14px;background:rgba(25,29,24,.96);border-bottom:1px solid #2d352c;color:#aeb8ad;backdrop-filter:blur(10px)}
.file-info{flex:1 1 300px;min-width:0;overflow-wrap:anywhere}header strong{display:block;color:#f0f4ef;font-size:14px}header span{font-size:12px;word-break:break-all}header nav{display:flex;align-items:center;gap:7px;flex-wrap:wrap;justify-content:flex-end;max-width:100%}
button,a,summary{border:1px solid #3d483b;border-radius:9px;background:#20261f;color:#edf3eb;padding:5px 8px;font:12px ui-sans-serif,system-ui,sans-serif;text-decoration:none;cursor:pointer}
button:hover,a:hover,summary:hover{background:#2a3328;border-color:#596756}button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid #86a667;outline-offset:2px}.muxmap-file-status{color:#bde68b;font:12px ui-sans-serif,system-ui,sans-serif}.muxmap-file-status:empty{display:none}
.file-nodes{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:8px}.file-nodes a{min-width:0;overflow-wrap:anywhere}.file-nodes span{word-break:normal}.file-editors{position:relative}.file-editor-options{position:absolute;right:0;top:calc(100% + 6px);display:grid;gap:4px;min-width:140px;padding:6px;background:#20261f;border:1px solid #657064;border-radius:10px;box-shadow:0 8px 24px #0004}.file-editor-options button{text-align:left}.file-editor-row{display:flex;gap:4px}.file-editor-row>:first-child{flex:1}.file-editor-copy{display:flex;align-items:center;justify-content:center;flex:none;padding:6px}
:root[data-theme="light"] body{background:#f7f8f5;color:#20251f}:root[data-theme="light"] header{background:rgba(247,248,245,.96);border-bottom-color:#d9dfd5;color:#657064}:root[data-theme="light"] header strong{color:#111411}:root[data-theme="light"] button,:root[data-theme="light"] a,:root[data-theme="light"] summary,:root[data-theme="light"] .file-editor-options{background:#fff;color:#20251f;border-color:#ccd5c8}:root[data-theme="light"] button:hover,:root[data-theme="light"] a:hover,:root[data-theme="light"] summary:hover{background:#f0f5ed}:root[data-theme="light"] .muxmap-file-status{color:#426a1c}
${extra}</style>`
}

function fileErrorHtml(url: URL, message: string, missing: boolean, defaultCwd: string, nodes: FileNodeReference[]) {
  const title = missing ? 'File not found' : 'Unable to open file'
  const cwd = url.searchParams.get('cwd') || defaultCwd
  const context = new URLSearchParams({ cwd })
  for (const key of ['sessionId', 'nodeId', 'renderer']) {
    const value = url.searchParams.get(key)
    if (value) context.set(key, value)
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · MuxMap</title>${filePreviewStyles(`main{max-width:720px;margin:8vh auto;padding:24px;font:15px/1.6 ui-sans-serif,system-ui,sans-serif}h1{font-size:28px;line-height:1.2}p,code{overflow-wrap:anywhere}form{margin-top:28px}label{display:block;font-weight:600;margin-bottom:8px}.path-entry{display:flex;gap:10px;flex-wrap:wrap}input{box-sizing:border-box;flex:1;min-width:0;width:100%;border:1px solid #657064;border-radius:9px;background:transparent;color:inherit;padding:12px;font:14px ui-monospace,monospace}input:focus-visible,button:focus-visible{outline:2px solid #86a667;outline-offset:3px}button{padding:12px 18px;font-size:14px}.hint{font-size:13px}`)}</head><body><header><div class="file-info"><strong>MuxMap · File preview</strong>${fileNodesHtml(nodes)}</div></header><main>
<h1>${title}</h1><p>${missing ? 'Check the path below, or enter another file to open.' : htmlEscape(message)}</p>
<form action="/api/files/open" method="get"><label for="file-path">File path</label><div class="path-entry"><input id="file-path" name="path" value="${htmlEscape(url.searchParams.get('path') ?? '')}" placeholder="src/App.tsx or /home/you/project/src/App.tsx" aria-describedby="path-help" required autofocus spellcheck="false"><button type="submit">Open file</button></div>
${[...context].map(([key, value]) => `<input type="hidden" name="${key}" value="${htmlEscape(value)}">`).join('')}
<p id="path-help" class="hint">Enter a relative or full path. ${context.has('sessionId') ? 'Relative paths use the terminal’s current working directory.' : `Relative paths start from <code>${htmlEscape(cwd)}</code>.`}</p></form></main></body></html>`
}

function fileSourcePreviewHtml(path: string, content: string, line: number | undefined, header: string) {
  const rows = content.split(/\r?\n/).map((row, index) => {
    const number = index + 1
    const selected = line === number
    return `<tr id="L${number}"${selected ? ' class="is-selected"' : ''}><th>${number}</th><td><code>${htmlEscape(row || ' ')}</code></td></tr>`
  }).join('')
  const script = line ? `<script>document.getElementById('L${line}')?.scrollIntoView({block:'center'});</script>` : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${htmlEscape(basename(path))}</title>${filePreviewStyles(`table{border-collapse:collapse;width:100%}th{width:1%;padding:0 12px;color:#657064;text-align:right;border-right:1px solid #262d25}
td{padding:0 14px;white-space:pre}tr.is-selected{background:#31401f}tr.is-selected th{color:#d8ef9a}`)}</head><body>${header}<table>${rows}</table>${script}</body></html>`
}

function markdownPreviewHtml(path: string, content: string, header: string) {
  const rendered = markdown.render(content)
  const mermaidScript = rendered.includes('class="mermaid"') ? `<script type="module">
import mermaid from '/api/vendor/mermaid.esm.min.mjs';
mermaid.initialize({ startOnLoad: true, securityLevel: 'strict', theme: document.documentElement.dataset.theme === 'light' ? 'default' : 'dark' });
</script>` : ''
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${htmlEscape(basename(path))}</title>${filePreviewStyles(`main{box-sizing:border-box;max-width:920px;margin:0 auto;padding:28px 22px 64px;font:15px/1.68 ui-sans-serif,system-ui,sans-serif}.markdown-body h1,.markdown-body h2,.markdown-body h3{line-height:1.2;color:#f4f7f2}.markdown-body h1{font-size:32px}.markdown-body h2{font-size:23px;border-top:1px solid #2d352c;padding-top:24px}.markdown-body a{all:unset;color:#bde68b;text-decoration:underline;cursor:pointer}.markdown-body code{border-radius:5px;background:#20261f;padding:2px 5px;font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.markdown-body pre{overflow:auto;border:1px solid #2d352c;border-radius:14px;background:#0b0d0b;padding:14px}.markdown-body pre code{background:transparent;padding:0}.markdown-body blockquote{margin-left:0;border-left:3px solid #586b3f;padding-left:14px;color:#b7c0b4}.markdown-table-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;margin:16px 0}.markdown-table-scroll:focus-visible{outline:2px solid #86a667;outline-offset:2px}.markdown-body table{border-collapse:collapse}.markdown-body th,.markdown-body td{border:1px solid #657064;padding:8px 12px}.markdown-body th{background:#20261f}.markdown-body img{max-width:100%;border-radius:12px}.markdown-body .mermaid{border:1px solid #2d352c;border-radius:14px;background:#151914;padding:18px;overflow:auto;text-align:center}:root[data-theme="light"] .markdown-body h1,:root[data-theme="light"] .markdown-body h2,:root[data-theme="light"] .markdown-body h3{color:#111411}:root[data-theme="light"] .markdown-body h2{border-top-color:#d9dfd5}:root[data-theme="light"] .markdown-body a{color:#426a1c}:root[data-theme="light"] .markdown-body code{background:#eef2ea}:root[data-theme="light"] .markdown-body pre{background:#fff;border-color:#d9dfd5}:root[data-theme="light"] .markdown-body th,:root[data-theme="light"] .markdown-body td{border-color:#929e8c}:root[data-theme="light"] .markdown-body th{background:#eef2ea}:root[data-theme="light"] .markdown-body blockquote{color:#586155}:root[data-theme="light"] .markdown-body .mermaid{background:#fff;border-color:#d9dfd5}`)}</head><body>${header}<main class="markdown-body">${rendered}</main>${mermaidScript}</body></html>`
}

function htmlDocumentPreview(path: string, content: string, header: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${htmlEscape(basename(path))}</title>${filePreviewStyles(`body{display:flex;flex-direction:column;height:100vh;overflow:hidden}iframe{flex:1;display:block;width:100%;border:0;background:white}`)}</head><body>${header}<iframe sandbox="allow-scripts" srcdoc="${htmlEscape(content)}"></iframe></body></html>`
}

export function editorTarget(path: string, line?: number, column?: number) {
  return `${path}${line ? `:${line}${column ? `:${column}` : ''}` : ''}`
}

export function zedFileUrl(path: string, line?: number, column?: number) {
  return `zed://file${editorTarget(path, line, column).split('/').map(encodeURIComponent).join('/')}`
}

export function zedCopyCommand(path: string, line?: number, column?: number, platform = 'posix') {
  const target = editorTarget(path, line, column)
  return `zed ${platform === 'win32' ? `'${target.replace(/'/g, "''")}'` : shellQuote(target)}`
}

export function editorCommand(editor: FileEditor, path: string, line?: number, column?: number) {
  const target = editorTarget(path, line, column)
  return editor === 'vscode' ? { command: 'code', args: ['--goto', target] } : { command: 'zed', args: [target] }
}

async function launchEditor(editor: FileEditor, path: string, line: number | undefined, column: number | undefined) {
  const { command, args } = editorCommand(editor, path, line, column)
  await new Promise<void>((resolveLaunch, rejectLaunch) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', (error) => rejectLaunch(new Error(`Unable to launch ${editor === 'vscode' ? 'VS Code' : 'Zed'}: ${error.message}`)))
    child.once('spawn', () => {
      child.unref()
      resolveLaunch()
    })
  })
}

async function readBody(request: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('Request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function readJson(request: IncomingMessage, maxBytes = 64 * 1024) {
  const body = await readBody(request, maxBytes)
  return body.length ? JSON.parse(body.toString('utf8')) as Record<string, unknown> : {}
}

function attachmentDirectory(databasePath: string, configured?: string) {
  return resolve(configured ?? (databasePath === ':memory:' ? '.muxmap/attachments' : join(dirname(resolve(databasePath)), 'attachments')))
}

function decodeImageDataUrl(dataUrl: unknown, type: unknown) {
  if (typeof dataUrl !== 'string' || typeof type !== 'string') throw new Error('Image data and type are required')
  const extension = attachmentTypes[type]
  if (!extension) throw new Error('Unsupported image type')
  const prefix = `data:${type};base64,`
  if (!dataUrl.startsWith(prefix)) throw new Error('Invalid image data')
  const data = Buffer.from(dataUrl.slice(prefix.length), 'base64')
  if (data.length === 0) throw new Error('Image data is empty')
  if (data.length > 8 * 1024 * 1024) throw new Error('Image is too large')
  return { data, extension }
}

function positiveInteger(value: unknown) {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isInteger(number) && number > 0 ? number : undefined
}

function attachmentContentType(name: string) {
  const extension = extname(name).toLowerCase()
  if (extension === '.jpeg') return 'image/jpeg'
  return Object.entries(attachmentTypes).find(([, value]) => value === extension)?.[0]
}

function isAllowedOrigin(request: IncomingMessage, extra: string[]) {
  const origin = request.headers.origin
  if (!origin) return false
  const host = request.headers.host
  return origin === `http://${host}` || origin === `https://${host}` || extra.includes(origin)
}

function rejectUpgrade(socket: import('node:stream').Duplex, status: number, message: string) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

export function createMuxMapServer(options: ServerOptions) {
  const token = options.token ?? process.env.MUXMAP_TOKEN ?? randomUUID()
  const requireBasicAuth = options.requireBasicAuth ?? false
  const nodeStepDefinitions = options.nodeStepDefinitions?.length ? options.nodeStepDefinitions : defaultNodeStepDefinitions
  const store = createStore(options.databasePath, { nodeStepDefinitions, defaultCwd: options.allowedRoots[0] })
  const multiplexers = options.multiplexers ?? (options.tmux
    ? { tmux: Object.assign(options.tmux, { backend: 'tmux' as const }) }
    : { tmux: realTmux, zellij: realZellij })
  const platform = options.platform ?? process.platform
  let boundPort = Number(process.env.PORT ?? 4782)
  const sessions = createSessionManager(store, multiplexers, options.allowedRoots, options.processReader, options.defaultBackend ?? defaultTerminalBackend(platform), platform, {
    muxMapUrl: () => `http://127.0.0.1:${boundPort}`,
    processReaderAsync: options.processReaderAsync,
  })
  const ptyFactory = options.ptyFactory ?? defaultPtyFactory
  const staticDirectory = resolve(options.staticDirectory ?? 'dist')
  const allowedOrigins = options.allowedOrigins ?? []
  const webSockets = new WebSocketServer({ noServer: true })
  const clients = new Map<string, number>()
  const socketSessions = new Map<WebSocket, string>()
  const ptys = new Map<string, Set<PtyHandle>>()
  const lastActivityWrites = new Map<string, number>()
  const activityWriteIntervalMs = options.activityWriteIntervalMs ?? 5_000
  const outputFlushIntervalMs = options.outputFlushIntervalMs ?? 16
  const initialResizeDelayMs = options.initialResizeDelayMs ?? 300
  const recoverAgentsDelayMs = options.recoverAgentsDelayMs ?? 1_500
  const recoverAgentsDelay = options.recoverAgentsDelay ?? ((milliseconds: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds)))
  const attachmentsDirectory = attachmentDirectory(options.databasePath, options.attachmentsDirectory)
  let closing = false
  let loggedPtyLifecycleError = false
  let restartingAll: { workspaceId: string; completed: number; total: number } | undefined

  function fileNodeReferences(url: URL, filePath?: string): FileNodeReference[] {
    const nodeId = url.searchParams.get('nodeId') || store.getSession(url.searchParams.get('sessionId') ?? '')?.nodeId
    const activeNodes = new Map(store.listActiveNodes().map((node) => [node.id, node]))
    const origin = nodeId ? activeNodes.get(nodeId) : undefined
    const nodes = new Map<string, FileNodeReference>()
    if (origin) nodes.set(origin.id, { id: origin.id, title: origin.title, origin: true })
    if (!filePath) return [...nodes.values()]
    const cwds = new Map<string, string | undefined>()
    // ponytail: scan saved file links per preview; index canonical paths if the note library gets large.
    for (const note of store.listFileNoteLinks()) {
      if (nodes.has(note.id) || !activeNodes.has(note.id)) continue
      try {
        const link = new URL(note.url, url)
        if (link.origin !== url.origin || link.pathname !== '/api/files/open') continue
        const path = link.searchParams.get('path')
        const sessionId = link.searchParams.get('sessionId')
        let sessionCwd: string | undefined
        if (sessionId && path && !isAbsolute(expandHome(path))) {
          if (!cwds.has(sessionId)) cwds.set(sessionId, sessions.currentWorkingDirectory(sessionId))
          sessionCwd = cwds.get(sessionId)
        }
        const file = safeFilePath(path, [sessionCwd, link.searchParams.get('cwd') ?? undefined], options.allowedRoots)
        if (relative(filePath, file.path) === '') nodes.set(note.id, { id: note.id, title: note.title })
      } catch {
        // A stale or inaccessible note must not prevent another file from opening.
      }
    }
    return [...nodes.values()]
  }

  const logPtyLifecycleErrorOnce = (operation: 'resize' | 'kill', error: unknown) => {
    if (loggedPtyLifecycleError) return
    loggedPtyLifecycleError = true
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`MuxMap ignored pty ${operation} failure: ${message}`)
  }

  const safePtyResize = (pty: PtyHandle, cols: number, rows: number) => {
    try {
      pty.resize(cols, rows)
    } catch (error) {
      logPtyLifecycleErrorOnce('resize', error)
    }
  }

  const safePtyKill = (pty: PtyHandle) => {
    try {
      pty.kill()
    } catch (error) {
      logPtyLifecycleErrorOnce('kill', error)
    }
  }

  const recordSessionActivity = (sessionId: string, submittedInput = false) => {
    if (closing) return
    const now = Date.now()
    if (!submittedInput && now - (lastActivityWrites.get(sessionId) ?? 0) < activityWriteIntervalMs) return
    lastActivityWrites.set(sessionId, now)
    store.updateSessionActivity(sessionId, new Date(now).toISOString(), submittedInput)
  }

  const killSessionPtys = (sessionId: string, restarting = false) => {
    const handles = ptys.get(sessionId)
    const retired = [...(handles ?? [])]
    handles?.clear()
    ptys.delete(sessionId)
    for (const pty of retired) safePtyKill(pty)
    for (const [socket, id] of socketSessions) if (id === sessionId) socket.close(restarting ? 1012 : 1000, restarting ? 'Session restarted' : 'Session stopped')
  }

  const restartSession = async (sessionId: string, snapshot?: RuntimeDiscoverySnapshot) => {
    let session: TerminalSession
    try {
      session = await sessions.restart(sessionId, snapshot)
    } catch (error) {
      if (store.getSession(sessionId)?.status === 'stopped') {
        killSessionPtys(sessionId)
      }
      throw error
    }
    // A new runtime also needs a fresh browser terminal: old mouse modes must not survive.
    killSessionPtys(sessionId, true)
    lastActivityWrites.delete(sessionId)
    return session
  }

  async function stopBranch(items: TerminalSession[]) {
    if (!items.length) return
    const discover = sessions.batchDiscovery()
    for (const item of items) {
      const snapshot = await discover()
      if (store.getSession(item.id)?.runtimeName !== item.runtimeName) throw new Error('Session changed during branch operation')
      await sessions.stop(item.id, snapshot)
      killSessionPtys(item.id)
    }
  }

  function boundSession(nodeId: string, sessionId: string | string[] | undefined) {
    const session = typeof sessionId === 'string' ? store.getSession(sessionId) : undefined
    if (!session || session.nodeId !== nodeId || !nodeHasLiveSession(session)) {
      throw new StoreValidationError('Active session does not match node', 403)
    }
    return session
  }

  const http = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)

    try {
      if (request.method === 'POST' && url.pathname === '/api/agent-events') {
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
        if ((!local && !hasBasicToken(request, token)) || request.headers.origin || request.headers['x-muxmap-hook'] !== '1') return sendJson(response, 403, { error: 'Local or authenticated hook required' })
        const body = await readJson(request)
        const locator = body.locator && typeof body.locator === 'object'
          ? body.locator as Record<string, unknown>
          : typeof body.tmuxPane === 'string' ? { backend: 'tmux', paneId: body.tmuxPane } : undefined
        if (!['codex', 'claude', 'kimi', 'pi'].includes(String(body.kind)) || !locator || !['tmux', 'zellij'].includes(String(locator.backend)) || !body.event || typeof body.event !== 'object') {
          throw new Error('kind, terminal locator, and event are required')
        }
        const activity = sessions.recordAgentEvent(locator as import('./sessions.ts').AgentLocator, body.kind as 'codex' | 'claude' | 'kimi' | 'pi', body.event as Record<string, unknown>)
        return sendJson(response, 202, { activity })
      }

      if (requireBasicAuth && cookieValue(request, 'muxmap_token') !== token && !hasBasicToken(request, token)) {
        response.setHeader('www-authenticate', 'Basic realm="MuxMap", charset="UTF-8"')
        return sendJson(response, 401, { error: 'Authentication required' })
      }

      if (request.method === 'GET' && url.pathname === '/api/auth') {
        response.setHeader('set-cookie', `muxmap_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`)
        return sendJson(response, 200, { authenticated: true })
      }

      if (url.pathname.startsWith('/api/')) {
        if (cookieValue(request, 'muxmap_token') !== token) return sendJson(response, 401, { error: 'Unauthorized' })
        if (request.method !== 'GET' && request.method !== 'HEAD' && !isAllowedOrigin(request, allowedOrigins)) {
          return sendJson(response, 403, { error: 'Origin not allowed' })
        }

        if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/files/open') {
          const sessionCwd = url.searchParams.get('sessionId') ? sessions.currentWorkingDirectory(url.searchParams.get('sessionId')!) : undefined
          const file = safeFilePath(url.searchParams.get('path'), [sessionCwd, url.searchParams.get('cwd') ?? undefined], options.allowedRoots)
          if (request.method === 'HEAD') return response.writeHead(200, { 'cache-control': 'no-store' }).end()
          const extension = extname(file.path).toLowerCase()
          const browserMimeType = browserPreviewMimeTypes[extension]
          if (browserMimeType) {
            response.writeHead(200, { 'content-type': browserMimeType, 'content-length': file.size })
            return response.end(readFileSync(file.path))
          }
          if (!textPreviewExtensions.has(extension) && file.size > 1024 * 1024) throw new Error('File is too large to preview')
          const line = positiveInteger(url.searchParams.get('line'))
          const column = positiveInteger(url.searchParams.get('column'))
          const content = readFileSync(file.path, 'utf8')
          const renderer = url.searchParams.get('renderer')
          const rendered = renderer !== 'source' && ['.md', '.mdx', '.html'].includes(extension)
          const source = new URLSearchParams(url.searchParams)
          source.set('path', file.path)
          source.set('renderer', 'source')
          const header = fileHeaderHtml(file.path, content, line, column, fileNodeReferences(url, file.path), rendered ? `?${source}` : undefined)
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          if ((extension === '.md' || extension === '.mdx') && rendered) return response.end(markdownPreviewHtml(file.path, content, header))
          if (extension === '.html' && rendered) return response.end(htmlDocumentPreview(file.path, content, header))
          return response.end(fileSourcePreviewHtml(file.path, content, line, header))
        }

        const mermaidChunk = url.pathname.match(/^\/api\/vendor\/(chunks\/mermaid\.esm\.min\/[\w-]+\.mjs)$/)
        if (request.method === 'GET' && (url.pathname === '/api/vendor/mermaid.esm.min.mjs' || mermaidChunk)) {
          const file = mermaidChunk ? join(dirname(mermaidModulePath), mermaidChunk[1]) : mermaidModulePath
          if (!existsSync(file)) return sendJson(response, mermaidChunk ? 404 : 503, { error: 'Mermaid renderer is not installed' })
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': mermaidChunk ? 'private, max-age=31536000' : 'private, no-cache',
          })
          return response.end(readFileSync(file))
        }

        if (request.method === 'POST' && url.pathname === '/api/files/action') {
          const body = await readJson(request)
          if (!['vscode', 'zed'].includes(String(body.action))) throw new Error('action must be vscode or zed')
          const sessionCwd = typeof body.sessionId === 'string' ? sessions.currentWorkingDirectory(body.sessionId) : undefined
          const file = safeFilePath(typeof body.path === 'string' ? body.path : null, [sessionCwd, typeof body.cwd === 'string' ? body.cwd : undefined], options.allowedRoots)
          const line = positiveInteger(body.line)
          const column = positiveInteger(body.column)
          await (options.fileEditorLauncher ?? launchEditor)(body.action as FileEditor, file.path, line, column)
          return sendJson(response, 200, { opened: true, editor: body.action, path: file.path })
        }

        if (request.method === 'POST' && url.pathname === '/api/attachments') {
          const filename = url.searchParams.get('name')
          let attachment: { data: Buffer; extension: string }
          if (filename !== null) {
            if (!filename.trim() || filename.length > 255 || /[/\\\p{Cc}]/u.test(filename)) throw new Error('Invalid filename')
            const extension = extname(filename).toLowerCase()
            attachment = {
              data: await readBody(request, 20 * 1024 * 1024),
              extension: /^\.[a-z0-9]{1,16}$/.test(extension) ? extension : '',
            }
          } else {
            const body = await readJson(request, 12 * 1024 * 1024)
            attachment = decodeImageDataUrl(body.dataUrl, body.type)
          }
          mkdirSync(attachmentsDirectory, { recursive: true })
          const name = `${randomUUID()}${attachment.extension}`
          const path = join(attachmentsDirectory, name)
          writeFileSync(path, attachment.data, { flag: 'wx', mode: 0o600 })
          return sendJson(response, 201, {
            url: `/api/attachments/${name}`,
            ...(filename === null ? { markdown: `![pasted image](/api/attachments/${name})` } : {}),
            path,
            name: filename ?? `pasted image${attachment.extension}`,
            type: attachmentContentType(name) ?? 'application/octet-stream',
            size: attachment.data.length,
          })
        }

        const attachmentMatch = url.pathname.match(/^\/api\/attachments\/([a-f0-9-]+(?:\.[a-z0-9]{1,16})?)$/i)
        if (request.method === 'GET' && attachmentMatch) {
          const name = attachmentMatch[1]
          const type = attachmentContentType(name)
          const path = resolve(attachmentsDirectory, name)
          const root = resolve(attachmentsDirectory)
          if (!isWithinRoot(path, root) || !existsSync(path)) return sendJson(response, 404, { error: 'Not found' })
          response.writeHead(200, {
            'content-type': type ?? 'application/octet-stream',
            'content-disposition': type ? 'inline' : 'attachment',
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, max-age=31536000',
          })
          return response.end(readFileSync(path))
        }

        const workspaceMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)$/)
        if (request.method === 'GET' && workspaceMatch) {
          // Reconciliation can mark sessions stopped, so it must not use an invalidated snapshot.
          const snapshot = await sessions.freshDiscoverySnapshot()
          const live = sessions.reconcile(new Set(clients.keys()), snapshot.live)
          const graph = store.getWorkspace(workspaceMatch[1])
          return sendJson(response, 200, {
            ...graph,
            restartProgress: restartingAll?.workspaceId === graph.workspace.id ? restartingAll : undefined,
            sessions: sessions.decorate(graph.sessions, snapshot.inventory, live),
            orphans: sessions.listOrphans(snapshot.inventory, live, snapshot.selfHosting),
            selfHosting: sessions.listSelfHosting(snapshot.inventory, live, snapshot.selfHosting),
            runtime: { platform, terminalBackends: terminalBackendsForPlatform(platform) },
          })
        }

        const recoverWorkspaceAgentsMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/recover-agents$/)
        if (request.method === 'POST' && recoverWorkspaceAgentsMatch) {
          const snapshot = await sessions.refreshRuntimeDiscovery()
          const live = sessions.reconcile(new Set(clients.keys()), snapshot.live)
          const graph = store.getWorkspace(recoverWorkspaceAgentsMatch[1])
          const eligible = sessions.decorate(graph.sessions, snapshot.inventory, live).filter(canBulkRecoverAgentSession)
          const recovered: string[] = []
          const failed: Array<{ sessionId: string; error: string }> = []
          for (let index = 0; index < eligible.length; index++) {
            const session = eligible[index]
            try {
              sessions.recoverAgent(session.id)
              recovered.push(session.id)
            } catch (recoverError) {
              failed.push({ sessionId: session.id, error: recoverError instanceof Error ? recoverError.message : 'Unable to recover agent session' })
            }
            if (index < eligible.length - 1) await recoverAgentsDelay(recoverAgentsDelayMs)
          }
          return sendJson(response, 200, { recovered, failed })
        }

        const restartWorkspaceMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/restart-sessions$/)
        if (request.method === 'POST' && restartWorkspaceMatch) {
          if (restartingAll) throw new Error('Session restart is already in progress')
          restartingAll = { workspaceId: restartWorkspaceMatch[1], completed: 0, total: 0 }
          try {
            const discover = sessions.batchDiscovery()
            const snapshot = await discover()
            const graph = store.getWorkspace(restartWorkspaceMatch[1])
            const archived = effectiveArchivedNodeIds(graph.nodes)
            const eligible = graph.sessions.filter((session) => nodeHasLiveSession(session) && !archived.has(session.nodeId)
              && sessions.runtimeExistsInSnapshot(session, snapshot.live) && !snapshot.selfHosting.has(`${session.backend}:${session.runtimeName}`))
            restartingAll.total = eligible.length
            const restarted: string[] = []
            const failed: Array<{ sessionId: string; error: string }> = []
            for (const [index, session] of eligible.entries()) {
              try {
                const current = await discover()
                if (store.getSession(session.id)?.runtimeName !== session.runtimeName) throw new Error('Session changed during restart')
                await restartSession(session.id, current)
                restarted.push(session.id)
              } catch (error) {
                failed.push({ sessionId: session.id, error: error instanceof Error ? error.message : 'Unable to restart session' })
              }
              restartingAll.completed++
              if (index < eligible.length - 1) await recoverAgentsDelay(recoverAgentsDelayMs)
            }
            return sendJson(response, 200, { restarted, failed })
          } finally { restartingAll = undefined }
        }

        if (request.method === 'GET' && url.pathname === '/api/node-step-definitions') {
          return sendJson(response, 200, { steps: store.getNodeStepDefinitions() })
        }

        if (request.method === 'PUT' && url.pathname === '/api/node-step-definitions') {
          const body = await readJson(request)
          return sendJson(response, 200, { steps: store.updateNodeStepDefinitions(body.steps ?? body.nodeSteps) })
        }

        const nodeMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/nodes$/)
        if (request.method === 'POST' && nodeMatch) {
          const body = await readJson(request)
          const node = store.createNode(nodeMatch[1], {
            parentId: String(body.parentId ?? ''),
            title: String(body.title ?? ''),
            type: String(body.type ?? '') as import('../src/model.ts').NodeType,
            project: typeof body.project === 'string' ? body.project : undefined,
            color: typeof body.color === 'string' ? body.color : undefined,
            repoPath: typeof body.repoPath === 'string' ? body.repoPath : undefined,
            jiraKey: typeof body.jiraKey === 'string' ? body.jiraKey : undefined,
            note: typeof body.note === 'string' ? body.note : undefined,
          })
          const session = body.attachTerminal === true ? sessions.attach(node.id) : undefined
          return sendJson(response, 201, session ? { node, session } : node)
        }

        const channelMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/agent-channels$/)
        if (request.method === 'POST' && channelMatch) {
          const body = await readJson(request)
          if (typeof body.sourceNodeId !== 'string' || typeof body.targetNodeId !== 'string') throw new Error('sourceNodeId and targetNodeId are required')
          return sendJson(response, 201, { channel: store.createAgentChannel(channelMatch[1], {
            sourceNodeId: body.sourceNodeId,
            targetNodeId: body.targetNodeId,
            title: typeof body.title === 'string' ? body.title : undefined,
          }) })
        }

        const agentChannelMatch = url.pathname.match(/^\/api\/agent-channels\/([^/]+)$/)
        if (request.method === 'DELETE' && agentChannelMatch) {
          return sendJson(response, 200, { channel: store.deleteAgentChannel(agentChannelMatch[1]) })
        }

        const agentChannelMessagesMatch = url.pathname.match(/^\/api\/agent-channels\/([^/]+)\/messages$/)
        if (request.method === 'GET' && agentChannelMessagesMatch) {
          return sendJson(response, 200, { messages: store.listAgentChannelMessages(agentChannelMessagesMatch[1]) })
        }
        if (request.method === 'POST' && agentChannelMessagesMatch) {
          const body = await readJson(request)
          if (typeof body.authorNodeId !== 'string' || typeof body.body !== 'string') throw new Error('authorNodeId and body are required')
          const message = store.createAgentChannelMessage(agentChannelMessagesMatch[1], {
            authorNodeId: body.authorNodeId,
            body: body.body,
            tokenCount: typeof body.tokenCount === 'number' ? body.tokenCount : undefined,
          })
          return sendJson(response, 201, { message, usage: store.getAgentChannelUsage(agentChannelMessagesMatch[1]) })
        }

        const agentChannelUsageMatch = url.pathname.match(/^\/api\/agent-channels\/([^/]+)\/usage$/)
        if (request.method === 'GET' && agentChannelUsageMatch) {
          return sendJson(response, 200, { usage: store.getAgentChannelUsage(agentChannelUsageMatch[1]) })
        }

        const nodeStepsMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/steps$/)
        if (request.method === 'GET' && nodeStepsMatch) {
          return sendJson(response, 200, { steps: store.getNodeSteps(nodeStepsMatch[1]) })
        }

        const nodeStepMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/steps\/([^/]+)$/)
        if (request.method === 'PUT' && nodeStepMatch) {
          const body = await readJson(request)
          if (request.headers['x-muxmap-session-id']) boundSession(nodeStepMatch[1], request.headers['x-muxmap-session-id'])
          const updatedBy = Array.isArray(request.headers['x-muxmap-updated-by'])
            ? request.headers['x-muxmap-updated-by'][0]
            : request.headers['x-muxmap-updated-by']
          return sendJson(response, 200, {
            steps: store.updateNodeStep(
              nodeStepMatch[1],
              decodeURIComponent(nodeStepMatch[2]),
              body,
              typeof updatedBy === 'string' && updatedBy.trim() ? updatedBy.slice(0, 128) : 'user',
            ),
          })
        }

        const nodeNotesMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/notes$/)
        if (request.method === 'GET' && nodeNotesMatch) {
          return sendJson(response, 200, { notes: store.listNodeNotes(nodeNotesMatch[1]) })
        }
        if (request.method === 'POST' && nodeNotesMatch) {
          const body = await readJson(request)
          if (request.headers['x-muxmap-session-id']) boundSession(nodeNotesMatch[1], request.headers['x-muxmap-session-id'])
          const updatedBy = Array.isArray(request.headers['x-muxmap-updated-by'])
            ? request.headers['x-muxmap-updated-by'][0]
            : request.headers['x-muxmap-updated-by']
          return sendJson(response, 201, {
            note: store.createNodeNote(
              nodeNotesMatch[1],
              body,
              typeof updatedBy === 'string' && updatedBy.trim() ? updatedBy.slice(0, 128) : 'human',
            ),
          })
        }

        const nodeNoteMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/notes\/([^/]+)$/)
        if (request.method === 'PATCH' && nodeNoteMatch) {
          const body = await readJson(request)
          const updatedBy = Array.isArray(request.headers['x-muxmap-updated-by'])
            ? request.headers['x-muxmap-updated-by'][0]
            : request.headers['x-muxmap-updated-by']
          return sendJson(response, 200, {
            note: store.updateNodeNote(
              nodeNoteMatch[1], nodeNoteMatch[2], body,
              typeof updatedBy === 'string' && updatedBy.trim() ? updatedBy.slice(0, 128) : 'human',
            ),
          })
        }
        if (request.method === 'DELETE' && nodeNoteMatch) {
          return sendJson(response, 200, { deleted: store.deleteNodeNote(nodeNoteMatch[1], nodeNoteMatch[2]) })
        }

        const contextMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/(context|agent-context|tree)$/)
        if (contextMatch) {
          const [, id, action] = contextMatch
          if (request.method === 'GET' && action === 'tree') return sendJson(response, 200, store.getNodeTree(id, url.searchParams))
          if (request.method === 'GET' && action === 'context') {
            const context = store.getNodeContext(id)
            if (url.searchParams.get('details') === '1') {
              return sendJson(response, 200, { ...context, notes: store.listNodeNotes(id, 20), steps: store.getNodeSteps(id) })
            }
            return sendJson(response, 200, context)
          }
          if (request.method === 'PATCH' && action !== 'tree') {
            const patch = await readJson(request)
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected a context object')
            const sessionId = request.headers['x-muxmap-session-id']
            const session = action === 'agent-context' ? boundSession(id, sessionId) : undefined
            if (session) {
              const snapshot = await sessions.freshDiscoverySnapshot()
              if (!sessions.runtimeExistsInSnapshot(session, snapshot.live)) throw new StoreValidationError('Session is offline', 403)
            }
            if (patch.cwd !== undefined || patch.fromCurrent !== undefined) {
              patch.cwd = await sessions.contextDirectory(session, patch.cwd, patch.fromCurrent)
              delete patch.fromCurrent
            }
            if (session && boundSession(id, sessionId).runtimeName !== session.runtimeName) {
              throw new StoreValidationError('Session binding changed', 403)
            }
            return sendJson(response, 200, store.updateNodeContext(id, patch))
          }
        }

        const attachMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/session$/)
        if (request.method === 'POST' && attachMatch) {
          const body = await readJson(request)
          if (body.backend !== undefined && !['tmux', 'zellij'].includes(String(body.backend))) throw new Error('Invalid terminal backend')
          return sendJson(response, 201, { session: sessions.attach(attachMatch[1], typeof body.cwd === 'string' ? body.cwd : undefined, body.backend as TerminalBackend | undefined) })
        }

        const newSessionMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/session\/new$/)
        if (request.method === 'POST' && newSessionMatch) {
          const body = await readJson(request)
          if (body.backend !== undefined && !['tmux', 'zellij'].includes(String(body.backend))) throw new Error('Invalid terminal backend')
          return sendJson(response, 201, { session: sessions.startNew(newSessionMatch[1], typeof body.cwd === 'string' ? body.cwd : undefined, body.backend as TerminalBackend | undefined) })
        }

        const reparentMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/reparent$/)
        if (request.method === 'POST' && reparentMatch) {
          const body = await readJson(request)
          if (typeof body.parentId !== 'string' || !body.parentId) throw new Error('parentId is required')
          return sendJson(response, 200, store.reparentNode(reparentMatch[1], body.parentId))
        }

        const reorderMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/reorder$/)
        if (request.method === 'POST' && reorderMatch) {
          const body = await readJson(request)
          if (typeof body.targetId !== 'string' || !['before', 'after'].includes(String(body.position))) throw new Error('targetId and a valid position are required')
          return sendJson(response, 200, { nodes: store.reorderNode(reorderMatch[1], body.targetId, body.position as 'before' | 'after') })
        }

        const archiveMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/(archive|restore)$/)
        if (request.method === 'POST' && archiveMatch) {
          if (archiveMatch[2] === 'restore') return sendJson(response, 200, { node: store.restoreNode(archiveMatch[1]) })
          const existing = store.getNode(archiveMatch[1])
          if (!existing) throw new Error('Node not found')
          if (!existing.parentId) throw new Error('Workspace root cannot be archived')
          const active = store.listBranchSessions(existing.id).filter((session) => session.status !== 'stopped')
          await stopBranch(active)
          const archivedSessionNames = active.map((session) => session.runtimeName)
          const node = store.archiveNode(existing.id)
          return sendJson(response, 200, { node, stoppedSessionNames: archivedSessionNames })
        }

        const updateNodeMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)$/)
        if (request.method === 'PATCH' && updateNodeMatch) {
          const body = await readJson(request)
          const input: Partial<Omit<import('../src/model.ts').WorkNode, 'doneAt'>> & { doneAt?: string | null } = {}
          for (const field of ['title', 'project', 'color', 'repoPath', 'jiraKey', 'note'] as const) {
            if (body[field] === undefined) continue
            if (typeof body[field] !== 'string') throw new Error(`${field} must be a string`)
            input[field] = body[field]
          }
          if (body.type !== undefined) {
            if (typeof body.type !== 'string') throw new Error('type must be a string')
            input.type = body.type as import('../src/model.ts').NodeType
          }
          if (body.doneAt !== undefined) {
            if (body.doneAt !== null && typeof body.doneAt !== 'string') throw new Error('doneAt must be a string or null')
            input.doneAt = body.doneAt
          }
          return sendJson(response, 200, store.updateNode(updateNodeMatch[1], input))
        }
        if (request.method === 'DELETE' && updateNodeMatch) {
          const body = await readJson(request)
          if (typeof body.stopSession !== 'boolean') throw new Error('stopSession must be a boolean')
          const node = store.getNode(updateNodeMatch[1])
          if (!node) throw new Error('Node not found')
          if (!node.parentId) throw new Error('Workspace root cannot be deleted')
          const branchSessions = store.listBranchSessions(node.id)
          if (body.stopSession) await stopBranch(branchSessions)
          for (const session of branchSessions) sessions.assertIdle(session.runtimeName)
          const deletedNodeIds = store.deleteNode(node.id)
          return sendJson(response, 200, {
            deletedNodeIds,
            orphanedSessionNames: body.stopSession ? [] : branchSessions.map((session) => session.runtimeName),
          })
        }

        if (request.method === 'POST' && url.pathname === '/api/sessions/adopt-orphan') {
          const body = await readJson(request)
          if (typeof body.nodeId !== 'string' || !['tmux', 'zellij'].includes(String(body.backend)) || typeof body.runtimeName !== 'string') throw new Error('nodeId, backend, and runtimeName are required')
          return sendJson(response, 200, { session: sessions.adopt(body.nodeId, body.backend as TerminalBackend, body.runtimeName) })
        }

        if (request.method === 'POST' && url.pathname === '/api/sessions/stop-orphan') {
          const body = await readJson(request)
          if (!['tmux', 'zellij'].includes(String(body.backend)) || typeof body.runtimeName !== 'string') throw new Error('backend and runtimeName are required')
          await sessions.stopRuntime(body.backend as TerminalBackend, body.runtimeName)
          return sendJson(response, 200, { stopped: body.runtimeName })
        }

        const stopMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/)
        if (request.method === 'POST' && stopMatch) {
          const session = await sessions.stop(stopMatch[1])
          killSessionPtys(stopMatch[1])
          return sendJson(response, 200, { session })
        }

        const suspendMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/suspend$/)
        if (request.method === 'POST' && suspendMatch) {
          const session = await sessions.suspend(suspendMatch[1])
          killSessionPtys(suspendMatch[1])
          return sendJson(response, 200, { session })
        }

        if (request.method === 'POST' && url.pathname === '/api/sessions/auto-suspend') {
          const body = await readJson(request)
          const maxActive = Number(body.maxActive)
          if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 50) throw new Error('maxActive must be an integer between 1 and 50')
          if (body.keepSessionId !== undefined && typeof body.keepSessionId !== 'string') throw new Error('keepSessionId must be a string')
          if (restartingAll) return sendJson(response, 200, { sessions: [] })
          const suspended = await sessions.autoSuspend(maxActive, body.keepSessionId)
          for (const session of suspended) killSessionPtys(session.id)
          return sendJson(response, 200, { sessions: suspended })
        }

        const inputHistoryMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/input-history$/)
        if (request.method === 'GET' && inputHistoryMatch) {
          return sendJson(response, 200, { history: store.listTerminalInputHistory(inputHistoryMatch[1]) })
        }
        if (request.method === 'POST' && inputHistoryMatch) {
          const body = await readJson(request)
          if (typeof body.value !== 'string') throw new Error('value is required')
          return sendJson(response, 201, { item: store.recordTerminalInput(inputHistoryMatch[1], body.value) })
        }

        const agentEventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/agent-events$/)
        if (request.method === 'GET' && agentEventsMatch) {
          const session = store.getSession(agentEventsMatch[1])
          if (!session) throw new Error('Session not found')
          return sendJson(response, 200, { events: store.listAgentEvents(session.runtimeName) })
        }

        const recoverCodexMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/recover-codex$/)
        if (request.method === 'POST' && recoverCodexMatch) {
          return sendJson(response, 200, { session: sessions.recoverCodex(recoverCodexMatch[1]) })
        }

        const recoverAgentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/recover-agent$/)
        if (request.method === 'POST' && recoverAgentMatch) {
          return sendJson(response, 200, { session: sessions.recoverAgent(recoverAgentMatch[1]) })
        }

        const restartMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/restart$/)
        if (request.method === 'POST' && restartMatch) {
          if (restartingAll) throw new Error('Session restart is already in progress')
          return sendJson(response, 200, { session: await restartSession(restartMatch[1]) })
        }

        const acknowledgeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/agent\/read$/)
        if (request.method === 'POST' && acknowledgeMatch) {
          return sendJson(response, 200, { activity: sessions.acknowledge(acknowledgeMatch[1]) })
        }

        const agentStatusMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/agent\/status$/)
        if (request.method === 'POST' && agentStatusMatch) {
          const body = await readJson(request)
          if (!['working', 'delegated', 'standby', 'completed', 'read'].includes(String(body.state))) throw new Error('state must be working, delegated, standby, completed, or read')
          return sendJson(response, 200, { activity: sessions.setAgentStatus(agentStatusMatch[1], body.state as 'working' | 'delegated' | 'standby' | 'completed' | 'read') })
        }

        return sendJson(response, 404, { error: 'Not found' })
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405).end()
        return
      }
      const requested = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      let file = resolve(staticDirectory, requested)
      if (!file.startsWith(`${staticDirectory}${join('/')}`) || !existsSync(file) || statSync(file).isDirectory()) {
        file = join(staticDirectory, 'index.html')
      }
      if (!existsSync(file)) return sendJson(response, 503, { error: 'Frontend is not built. Run npm run build.' })
      response.writeHead(200, { 'content-type': mimeTypes[extname(file)] ?? 'application/octet-stream' })
      response.end(request.method === 'HEAD' ? undefined : readFileSync(file))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected error'
      const filePreview = (request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/files/open'
      const missingFile = filePreview && error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code))
      const status = error instanceof StoreValidationError ? error.statusCode : missingFile || /not found/i.test(message) ? 404 : 400
      if (filePreview && request.method === 'HEAD') return response.writeHead(status, { 'cache-control': 'no-store' }).end()
      if (filePreview && request.headers.accept?.includes('text/html')) {
        response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
        return response.end(fileErrorHtml(url, message, status === 404, options.allowedRoots[0] ?? process.cwd(), fileNodeReferences(url)))
      }
      sendJson(response, status, { error: message })
    }
  })

  http.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/attach$/)
    if (!match) return rejectUpgrade(socket, 404, 'Not Found')
    if (cookieValue(request, 'muxmap_token') !== token) return rejectUpgrade(socket, 401, 'Unauthorized')
    if (!isAllowedOrigin(request, allowedOrigins)) return rejectUpgrade(socket, 403, 'Forbidden')
    const session = store.getSession(match[1])
    if (!session || !sessions.canAttach(session)) {
      return rejectUpgrade(socket, 409, 'Session Not Running')
    }

    webSockets.handleUpgrade(request, socket, head, (webSocket) => {
      webSockets.emit('connection', webSocket, request, session)
    })
  })

  webSockets.on('connection', (webSocket: WebSocket, request: IncomingMessage, session: TerminalSession) => {
    let pty: PtyHandle
    let requestedSize: TerminalSize | undefined
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
      const cols = Number(url.searchParams.get('cols'))
      const rows = Number(url.searchParams.get('rows'))
      requestedSize = Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && rows >= 1 && cols <= 500 && rows <= 200
        ? { cols, rows }
        : undefined
      pty = ptyFactory(session)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to start terminal'
      store.updateSessionStatus(session.id, 'error')
      webSocket.send(JSON.stringify({ type: 'error', message }))
      webSocket.close(1011, 'Terminal unavailable')
      return
    }
    const handles = ptys.get(session.id) ?? new Set<PtyHandle>()
    handles.add(pty)
    socketSessions.set(webSocket, session.id)
    ptys.set(session.id, handles)
    clients.set(session.id, (clients.get(session.id) ?? 0) + 1)
    sessions.markRunning(session.id)

    const send = (message: unknown) => {
      if (webSocket.readyState === webSocket.OPEN) webSocket.send(JSON.stringify(message))
    }
    let outputBuffer = ''
    let outputTimer: ReturnType<typeof setTimeout> | undefined
    let initialResizeTimer: ReturnType<typeof setTimeout> | undefined
    let initialResizeApplied = false
    const clearInitialResizeTimer = () => {
      if (!initialResizeTimer) return
      clearTimeout(initialResizeTimer)
      initialResizeTimer = undefined
    }
    const applyInitialResizeSoon = () => {
      if (initialResizeApplied || initialResizeTimer || !requestedSize) return
      initialResizeTimer = setTimeout(() => {
        initialResizeTimer = undefined
        if (!requestedSize) return
        initialResizeApplied = true
        safePtyResize(pty, requestedSize.cols, requestedSize.rows)
      }, initialResizeDelayMs)
    }
    const flushOutput = () => {
      outputTimer = undefined
      if (!outputBuffer) return
      const data = outputBuffer
      outputBuffer = ''
      send({ type: 'output', data })
      applyInitialResizeSoon()
    }
    const queueOutput = (data: string) => {
      outputBuffer += data
      if (outputBuffer.length >= 64 * 1024) {
        if (outputTimer) clearTimeout(outputTimer)
        flushOutput()
      } else {
        outputTimer ??= setTimeout(flushOutput, outputFlushIntervalMs)
      }
    }
    pty.onData((data) => {
      if (!handles.has(pty)) return
      queueOutput(data)
      recordSessionActivity(session.id)
    })
    pty.onExit(() => {
      if (outputTimer) clearTimeout(outputTimer)
      clearInitialResizeTimer()
      if (!handles.has(pty)) { outputBuffer = ''; return }
      flushOutput()
      send({ type: 'status', status: 'detached' })
    })
    send({ type: 'status', status: 'running' })

    webSocket.on('message', (raw) => {
      if (!handles.has(pty)) return
      try {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>
        if (message.type === 'input' && typeof message.data === 'string' && message.data.length <= 64 * 1024) {
          pty.write(message.data)
          recordSessionActivity(session.id, message.data === '\r' || message.data === '\n')
          const agent = sessions.resumeAgentOnInput(session.id, message.data)
          if (agent) send({ type: 'agent', agent })
        } else if (message.type === 'scroll') {
          const lines = Number(message.lines)
          const col = Number(message.col)
          const row = Number(message.row)
          if (Number.isInteger(lines) && lines !== 0 && Math.abs(lines) <= 200) {
            if (message.col === undefined && message.row === undefined) pty.scroll(lines)
            else if (Number.isInteger(col) && Number.isInteger(row) && col >= 1 && col <= 500 && row >= 1 && row <= 200) pty.scroll(lines, { col, row })
          }
        } else if (message.type === 'resize') {
          const cols = Number(message.cols)
          const rows = Number(message.rows)
          if (Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && rows >= 1 && cols <= 500 && rows <= 200) {
            requestedSize = { cols, rows }
            if (initialResizeApplied) safePtyResize(pty, cols, rows)
          }
        } else if (message.type === 'ping') {
          send({ type: 'status', status: 'running' })
        }
      } catch {
        send({ type: 'error', message: 'Invalid WebSocket message' })
      }
    })

    webSocket.on('close', () => {
      socketSessions.delete(webSocket)
      if (outputTimer) clearTimeout(outputTimer)
      clearInitialResizeTimer()
      safePtyKill(pty)
      handles.delete(pty)
      if (handles.size === 0 && ptys.get(session.id) === handles) ptys.delete(session.id)
      if (closing) return
      const remaining = Math.max(0, (clients.get(session.id) ?? 1) - 1)
      if (remaining === 0) {
        clients.delete(session.id)
        if (!['stopped', 'suspended'].includes(store.getSession(session.id)?.status ?? '')) sessions.detach(session.id)
      } else {
        clients.set(session.id, remaining)
      }
    })
  })

  return {
    store,
    async listen(port: number, host = '127.0.0.1') {
      const snapshot = await sessions.refreshRuntimeDiscovery()
      sessions.reconcile(new Set(clients.keys()), snapshot.live)
      return new Promise<AddressInfo>((resolveListen, reject) => {
        http.once('error', reject)
        http.listen(port, host, () => {
          const address = http.address() as AddressInfo
          boundPort = address.port
          resolveListen(address)
        })
      })
    },
    close() {
      closing = true
      for (const handles of ptys.values()) for (const pty of handles) safePtyKill(pty)
      for (const client of webSockets.clients) client.close()
      return new Promise<void>((resolveClose, reject) => {
        http.close((error) => {
          store.close()
          if (error) reject(error)
          else resolveClose()
        })
      })
    },
  }
}

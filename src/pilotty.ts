import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type ProcessResult = {
  stdout: string
  stderr: string
  exitCode: number
}

type SessionArtifact = {
  cwd: string
  command: string
  transcriptPath: string
  exitCodePath: string
}

export type PilottySession = {
  id: string
  name: string
  command: string[]
  created_at: string
}

type PilottySessionsResponse = {
  type: 'sessions'
  sessions: PilottySession[]
}

type PilottySessionCreatedResponse = {
  type: 'session_created'
  session_id: string
  message: string
}

type PilottyOkResponse = {
  type: 'ok'
  message: string
}

export type SnapshotFormat = 'full' | 'text'

type PilottyCursor = {
  row: number
  col: number
  visible: boolean
}

type PilottySize = {
  cols: number
  rows: number
}

type PilottyElement = {
  kind: string
  row: number
  col: number
  width: number
  text: string
  confidence: number
  focused?: boolean
  checked?: boolean
}

type PilottySnapshotResponse = {
  type: 'screen_state'
  snapshot_id: number
  size: PilottySize
  cursor: PilottyCursor
  text: string
  elements: PilottyElement[]
  content_hash: number
}

export type SessionSummary = {
  id: string
  name: string
  command: string[]
  createdAt: string
}

export type ScreenKind = 'confirmation' | 'selection' | 'text-input' | 'tui' | 'output'

export type SnapshotSummary = {
  sessionName: string
  text: string
  contentHash: string | null
  cursor: PilottyCursor | null
  size: PilottySize | null
  elements: PilottyElement[]
  screenKind: ScreenKind
  isLikelyInteractive: boolean
  sessionState: 'running' | 'exited'
  exitCode?: number
  /**
   * Best-effort name of the foreground process running inside the PTY (e.g. "vim", "bash", "git").
   * Detected by inspecting the process tree of the pilotty daemon. Null when detection fails or
   * the session has already exited.
   */
  foregroundProcess: string | null
}

export type StartSessionOptions = {
  command: string
  cwd?: string
  env?: Record<string, string>
  sessionName?: string
  shell?: string
}

export type SnapshotOptions = {
  format?: SnapshotFormat
  timeoutMs?: number
  settleMs?: number
  awaitChangeFromHash?: string
}

export type WaitOptions = {
  text?: string
  regex?: string
  timeoutMs?: number
  settleMs?: number
  awaitChangeFromHash?: string
}

export type SendKeysOptions = {
  sessionName: string
  keys: string
  delayMs?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_SETTLE_MS = 50
const INITIAL_HASH = '14695981039346655000'
const sessionArtifacts = new Map<string, SessionArtifact>()

async function runProcess(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<ProcessResult> {
  const proc = Bun.spawn({
    cmd,
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  return { stdout, stderr, exitCode }
}

function buildPilottyError(args: string[], result: ProcessResult): Error {
  const details = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n')
  const suffix = details ? `\n\n${details}` : ''
  return new Error(`pilotty ${args.join(' ')} failed with exit code ${result.exitCode}.${suffix}`)
}

async function runPilotty(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<ProcessResult> {
  const result = await runProcess(['pilotty', ...args], options)

  if (result.exitCode !== 0) {
    throw buildPilottyError(args, result)
  }

  return result
}

function parseJsonResponse<T>(stdout: string): T {
  const cleaned = stdout.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()

  try {
    return JSON.parse(cleaned) as T
  } catch {
    const lines = cleaned
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const candidate = lines[index]
      if (!candidate) {
        continue
      }

      if (!candidate.startsWith('{') && !candidate.startsWith('[')) {
        continue
      }

      try {
        return JSON.parse(candidate) as T
      } catch {
        continue
      }
    }

    const jsonStart = Math.max(cleaned.lastIndexOf('\n{'), cleaned.lastIndexOf('\n['))
    if (jsonStart >= 0) {
      return JSON.parse(cleaned.slice(jsonStart + 1)) as T
    }

    throw new Error(`Unable to parse pilotty JSON response:\n${cleaned}`)
  }
}

function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('SESSION_NOT_FOUND')
}

function normalizeTranscript(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
}

/**
 * Attempt to find the foreground process name inside a pilotty PTY session.
 *
 * Strategy:
 *   1. Find the pilotty daemon PID (the process whose argv[0] contains "pilotty" and whose
 *      command line contains "daemon").
 *   2. List all processes, find those whose PPID is the daemon PID.
 *   3. The session's PTY child is among those children — pick the one whose command basename
 *      matches the known session command (first element of the `command` array).
 *   4. Then recurse one level deeper: find the *leaf* foreground child of that process,
 *      because the actual user-facing program (e.g. vim) may be a grandchild via the shell wrapper.
 *
 * Returns null on any failure (missing binary, parse error, no match, etc.).
 */
async function detectForegroundProcess(sessionCommand: string[]): Promise<string | null> {
  try {
    // Get all process info: PID, PPID, and command name
    const { stdout } = await runProcess(['ps', '-axo', 'pid=,ppid=,comm='])

    type ProcEntry = { pid: number; ppid: number; comm: string }
    const procs: ProcEntry[] = []

    for (const line of stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // Format: "  PID  PPID comm"  — split on whitespace, comm is the rest
      const parts = trimmed.split(/\s+/)
      if (parts.length < 3) continue
      const pid = Number(parts[0])
      const ppid = Number(parts[1])
      const comm = parts.slice(2).join(' ')
      if (!isNaN(pid) && !isNaN(ppid)) {
        procs.push({ pid, ppid, comm })
      }
    }

    // Find all pilotty processes; on macOS `comm` is truncated to 15 chars so we match by prefix.
    const pilottyProcs = procs.filter(p => /pilotty/i.test(p.comm))
    if (pilottyProcs.length === 0) return null

    // The daemon is the pilotty process that is a parent of others, or just pick the first
    // Build a set of PPIDs to find which pilotty proc has children
    const ppidSet = new Set(procs.map(p => p.ppid))
    const daemonProc = pilottyProcs.find(p => ppidSet.has(p.pid)) ?? pilottyProcs[0]
    if (!daemonProc) return null

    const daemonPid = daemonProc.pid

    // Build a child map
    const childrenOf = new Map<number, ProcEntry[]>()
    for (const p of procs) {
      const list = childrenOf.get(p.ppid) ?? []
      list.push(p)
      childrenOf.set(p.ppid, list)
    }

    // Children of the daemon are PTY session wrapper processes
    const daemonChildren = childrenOf.get(daemonPid) ?? []

    // The session command basename (e.g. "vim" from ["vim", "/tmp/test.txt"])
    const sessionBin = sessionCommand[0] ? sessionCommand[0].split('/').pop()! : ''

    // Walk daemon -> children -> grandchildren, looking for a process whose comm matches
    // the session's command or any descendant thereof (handles shell wrappers)
    function findInTree(pid: number, depth: number): string | null {
      if (depth > 5) return null
      const children = childrenOf.get(pid) ?? []
      for (const child of children) {
        const comm = child.comm.split('/').pop() ?? child.comm
        if (sessionBin && comm === sessionBin) return comm
        // Also check grandchildren first (leaf process is more informative)
        const deeper = findInTree(child.pid, depth + 1)
        if (deeper) return deeper
        // Fall back to this level if it's not a shell
        if (!/^(sh|bash|zsh|fish|dash|script)$/.test(comm)) return comm
      }
      return null
    }

    // Try to find within daemon's direct children subtrees
    for (const child of daemonChildren) {
      const result = findInTree(child.pid, 0)
      if (result) return result.split('/').pop() ?? result
    }

    return null
  } catch {
    return null
  }
}

async function readExitedSessionSummary(sessionName: string): Promise<SnapshotSummary | null> {
  const artifact = sessionArtifacts.get(sessionName)
  if (!artifact) {
    return null
  }

  let transcript = ''
  try {
    transcript = normalizeTranscript(await Bun.file(artifact.transcriptPath).text())
  } catch {
    transcript = ''
  }

  let exitCode: number | undefined
  try {
    const raw = (await Bun.file(artifact.exitCodePath).text()).trim()
    if (raw.length > 0) {
      exitCode = Number(raw)
    }
  } catch {
    exitCode = undefined
  }

  const text = transcript || `Command exited before a terminal snapshot was available.\n\n${artifact.command}`

  return {
    sessionName,
    text,
    contentHash: null,
    cursor: null,
    size: null,
    elements: [],
    screenKind: detectScreenKind(text),
    isLikelyInteractive: false,
    sessionState: 'exited',
    exitCode,
    foregroundProcess: null,
  }
}

async function createSessionArtifact(cwd: string, command: string): Promise<SessionArtifact> {
  const dir = await mkdtemp(join(tmpdir(), 'pilotty-mcp-'))
  return {
    cwd,
    command,
    transcriptPath: join(dir, 'transcript.txt'),
    exitCodePath: join(dir, 'exit-code.txt'),
  }
}

function generateSessionName(): string {
  const suffix = crypto.randomUUID().split('-')[0] ?? crypto.randomUUID()
  return `interactive-${suffix}`
}

function detectScreenKind(text: string): ScreenKind {
  if (/(ok to proceed|proceed with installation|\[y\/n\]|\(y\)|yes \/ no|confirm)/i.test(text)) {
    return 'confirmation'
  }

  if (/(↑↓ move|space select|enter confirm|selected:|search:|\b○\b|\b●\b|❯)/i.test(text)) {
    return 'selection'
  }

  if (/(password|enter .*:|name:|path:|input:|prompt:|\[_\])/i.test(text)) {
    return 'text-input'
  }

  const lineCount = text.split('\n').length
  if (/[┌┐└┘│─╭╮╰╯]/.test(text) || lineCount >= 8) {
    return 'tui'
  }

  return 'output'
}

function summarizeSnapshot(
  sessionName: string,
  snapshot: PilottySnapshotResponse | string,
  foregroundProcess: string | null = null,
): SnapshotSummary {
  if (typeof snapshot === 'string') {
    const text = snapshot.trimEnd()
    const screenKind = detectScreenKind(text)
    return {
      sessionName,
      text,
      contentHash: null,
      cursor: null,
      size: null,
      elements: [],
      screenKind,
      isLikelyInteractive: screenKind !== 'output',
      sessionState: 'running',
      foregroundProcess,
    }
  }

  const screenKind = detectScreenKind(snapshot.text)
  return {
    sessionName,
    text: snapshot.text,
    contentHash: String(snapshot.content_hash),
    cursor: snapshot.cursor,
    size: snapshot.size,
    elements: snapshot.elements,
    screenKind,
    isLikelyInteractive: screenKind !== 'output',
    sessionState: 'running',
    foregroundProcess,
  }
}

export async function listSessions(): Promise<SessionSummary[]> {
  const result = await runPilotty(['list-sessions'])
  const parsed = parseJsonResponse<PilottySessionsResponse>(result.stdout)

  return parsed.sessions.map(session => ({
    id: session.id,
    name: session.name,
    command: session.command,
    createdAt: session.created_at,
  }))
}

export async function startSession(options: StartSessionOptions): Promise<{
  sessionId: string | null
  sessionName: string
  command: string
  cwd: string
  snapshot: SnapshotSummary | null
}> {
  const sessionName = options.sessionName?.trim() || generateSessionName()
  const shell = options.shell?.trim() || process.env.SHELL || '/bin/zsh'
  const cwd = options.cwd?.trim() || process.cwd()
  const artifact = await createSessionArtifact(cwd, options.command)
  sessionArtifacts.set(sessionName, artifact)

  const wrapper = [
    `script -q "$PILOTTY_MCP_TRANSCRIPT_FILE" "$PILOTTY_MCP_SHELL" -lc "$PILOTTY_MCP_COMMAND"`,
    'status=$?',
    `printf '%s' "$status" > "$PILOTTY_MCP_EXIT_CODE_FILE"`,
    'exit "$status"',
  ].join('; ')

  const envAssignments = Object.entries({
    ...(options.env ?? {}),
    PILOTTY_MCP_COMMAND: options.command,
    PILOTTY_MCP_SHELL: shell,
    PILOTTY_MCP_TRANSCRIPT_FILE: artifact.transcriptPath,
    PILOTTY_MCP_EXIT_CODE_FILE: artifact.exitCodePath,
  }).map(([key, value]) => `${key}=${value}`)

  const args = ['spawn', '--name', sessionName, '--cwd', cwd, '/usr/bin/env', ...envAssignments, shell, '-lc', wrapper]
  const result = await runPilotty(args)
  const parsed = parseJsonResponse<PilottySessionCreatedResponse>(result.stdout)

  let snapshot: SnapshotSummary | null = null
  try {
    snapshot = await getSnapshot(sessionName, {
      format: 'full',
      awaitChangeFromHash: INITIAL_HASH,
      timeoutMs: 5_000,
      settleMs: 300,
    })
  } catch {
    try {
      snapshot = await getSnapshot(sessionName, { format: 'full', timeoutMs: 2_000, settleMs: 200 })
    } catch {
      snapshot = await readExitedSessionSummary(sessionName)
    }
  }

  return {
    sessionId: snapshot?.sessionState === 'exited' ? null : parsed.session_id,
    sessionName,
    command: options.command,
    cwd,
    snapshot,
  }
}

export async function getSnapshot(sessionName: string, options: SnapshotOptions = {}): Promise<SnapshotSummary> {
  const format = options.format ?? 'full'
  const args = ['snapshot', '-s', sessionName, '--format', format]

  if (options.awaitChangeFromHash) {
    args.push('--await-change', options.awaitChangeFromHash)
  }

  // Apply a small default settle so callers get a stable frame without needing an explicit settleMs.
  // Skip the default when the caller already passed an explicit value (including 0 to opt out).
  const effectiveSettleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  args.push('--settle', String(effectiveSettleMs))

  args.push('-t', String(options.timeoutMs ?? DEFAULT_TIMEOUT_MS))

  let result: ProcessResult
  try {
    result = await runPilotty(args)
  } catch (error) {
    if (isSessionNotFoundError(error)) {
      const exited = await readExitedSessionSummary(sessionName)
      if (exited) {
        return exited
      }
    }

    throw error
  }

  // Detect the foreground process in parallel with response parsing.
  // artifact.command is the raw command string; split to get argv for basename matching.
  const artifact = sessionArtifacts.get(sessionName)
  const sessionCmd = artifact ? artifact.command.split(/\s+/) : []
  const foregroundProcess = await detectForegroundProcess(sessionCmd)

  if (format === 'text') {
    return summarizeSnapshot(sessionName, result.stdout, foregroundProcess)
  }

  const parsed = parseJsonResponse<PilottySnapshotResponse>(result.stdout)
  return summarizeSnapshot(sessionName, parsed, foregroundProcess)
}

export async function waitFor(sessionName: string, options: WaitOptions): Promise<SnapshotSummary> {
  if (options.awaitChangeFromHash) {
    return getSnapshot(sessionName, {
      format: 'full',
      awaitChangeFromHash: options.awaitChangeFromHash,
      settleMs: options.settleMs,
      timeoutMs: options.timeoutMs,
    })
  }

  if (!options.text && !options.regex) {
    throw new Error('wait_for_terminal requires either text, regex, or awaitChangeFromHash.')
  }

  const args = ['wait-for', '-s', sessionName, '-t', String(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)]
  if (options.regex) {
    args.push('-r', options.regex)
  } else if (options.text) {
    args.push(options.text)
  }

  try {
    await runPilotty(args)
  } catch (error) {
    // If the session exited while we were waiting, return the captured transcript + exit code
    // rather than surfacing a SESSION_NOT_FOUND error, so the caller can inspect what happened.
    if (isSessionNotFoundError(error)) {
      const exited = await readExitedSessionSummary(sessionName)
      if (exited) return exited
    }
    throw error
  }

  return getSnapshot(sessionName, {
    format: 'full',
    settleMs: options.settleMs,
    timeoutMs: options.timeoutMs,
  })
}

export async function sendKeys(options: SendKeysOptions): Promise<string> {
  const args = ['key', '-s', options.sessionName, options.keys]
  if (options.delayMs !== undefined) {
    args.push('--delay', String(options.delayMs))
  }

  const result = await runPilotty(args)
  const parsed = parseJsonResponse<PilottyOkResponse>(result.stdout)
  return parsed.message
}

export async function typeText(sessionName: string, text: string): Promise<string> {
  const result = await runPilotty(['type', '-s', sessionName, text])
  const parsed = parseJsonResponse<PilottyOkResponse>(result.stdout)
  return parsed.message
}

export async function stopSession(sessionName: string): Promise<string> {
  const result = await runPilotty(['kill', '-s', sessionName])
  const parsed = parseJsonResponse<PilottyOkResponse>(result.stdout)
  return parsed.message
}

import { McpServer, StdioServerTransport } from '@modelcontextprotocol/server'
import * as z from 'zod/v4'

import { getSnapshot, listSessions, sendKeys, startSession, stopSession, typeText, waitFor } from './pilotty.ts'

const envSchema = z.record(z.string(), z.string()).optional()

function format(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function ok(summary: string, data?: unknown) {
  const text = data === undefined ? summary : `${summary}\n\n${format(data)}`
  return {
    content: [{ type: 'text' as const, text }],
  }
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  }
}

const server = new McpServer(
  {
    name: 'pilotty-mcp',
    version: '0.1.0',
  },
  {
    instructions:
      'Use this server only when a command requires live terminal interaction that a normal shell command cannot handle, such as confirmations, text prompts, selection menus, or full-screen TUIs. Start a fresh interactive session with the command, inspect the screen, and respond step by step with keyboard input. After starting a command or sending input, always call get_terminal_snapshot or wait_for_terminal to confirm the resulting screen state instead of assuming success from an acknowledgement message alone.',
  },
)

server.registerTool(
  'start_interactive_command',
  {
    title: 'Start Interactive Command',
    description:
      'Start a fresh interactive PTY session for a command that requires live input. If the command exits quickly, this tool still returns the captured transcript and exit status so the failure is inspectable. After calling this tool, always inspect the returned snapshot or call get_terminal_snapshot/wait_for_terminal before assuming the command is waiting where you expect.',
    inputSchema: z.object({
      command: z.string().min(1).describe("The shell command to run interactively, such as 'drizzle-kit generate'."),
      cwd: z.string().optional().describe('Working directory to run the command in.'),
      sessionName: z.string().optional().describe('Optional stable session name to reuse in later tool calls.'),
      shell: z.string().optional().describe('Shell used to run the command. Defaults to $SHELL or /bin/zsh.'),
      env: envSchema.describe('Optional environment variables to pass into the interactive command.'),
    }),
  },
  async ({ command, cwd, env, sessionName, shell }) => {
    try {
      const result = await startSession({ command, cwd, env, sessionName, shell })
      return ok(`Started interactive session '${result.sessionName}'.`, result)
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'list_interactive_sessions',
  {
    title: 'List Interactive Sessions',
    description: 'List active pilotty-backed interactive terminal sessions.',
    inputSchema: z.object({}),
  },
  async () => {
    try {
      const sessions = await listSessions()
      return ok(`Found ${sessions.length} active interactive session(s).`, { sessions })
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'get_terminal_snapshot',
  {
    title: 'Get Terminal Snapshot',
    description:
      'Read the current screen state for an interactive terminal session. A small settle delay (50 ms) is applied by default so the screen stabilizes after recent input before the snapshot is taken — pass settleMs: 0 to disable. If the session has already exited, returns the captured transcript and exit code instead of an error.',
    inputSchema: z.object({
      sessionName: z.string().min(1),
      format: z
        .enum(['full', 'text'])
        .optional()
        .describe("Use 'full' for structured metadata or 'text' for raw screen text only."),
      timeoutMs: z.number().int().positive().optional(),
      settleMs: z.number().int().nonnegative().optional(),
      awaitChangeFromHash: z
        .string()
        .optional()
        .describe('Optional prior content hash. If provided, this waits until the screen changes.'),
    }),
  },
  async ({ sessionName, format, timeoutMs, settleMs, awaitChangeFromHash }) => {
    try {
      const snapshot = await getSnapshot(sessionName, {
        format,
        timeoutMs,
        settleMs,
        awaitChangeFromHash,
      })
      return ok(`Fetched snapshot for '${sessionName}'.`, snapshot)
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'wait_for_terminal',
  {
    title: 'Wait For Terminal',
    description:
      'Wait for terminal text, a regex match, or a screen change, then return the latest snapshot. Use this instead of guessing sleep durations. If the session exits while waiting, returns the captured transcript and exit code rather than throwing SESSION_NOT_FOUND.',
    inputSchema: z
      .object({
        sessionName: z.string().min(1),
        text: z.string().optional().describe('Literal text to wait for.'),
        regex: z.string().optional().describe('Regular expression to wait for.'),
        awaitChangeFromHash: z
          .string()
          .optional()
          .describe('Wait for the screen content hash to change from this value.'),
        timeoutMs: z.number().int().positive().optional(),
        settleMs: z.number().int().nonnegative().optional(),
      })
      .refine(
        value => Boolean(value.text || value.regex || value.awaitChangeFromHash),
        'Provide text, regex, or awaitChangeFromHash.',
      ),
  },
  async ({ sessionName, text, regex, timeoutMs, settleMs, awaitChangeFromHash }) => {
    try {
      const snapshot = await waitFor(sessionName, {
        text,
        regex,
        timeoutMs,
        settleMs,
        awaitChangeFromHash,
      })
      return ok(`Wait condition satisfied for '${sessionName}'.`, snapshot)
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'send_terminal_keys',
  {
    title: 'Send Terminal Keys',
    description: [
      "Send keys, combinations, or sequences to an interactive terminal session, such as 'Enter', 'Down', or 'Escape : w q Enter'.",
      'This tool only acknowledges the key send, so always call get_terminal_snapshot or wait_for_terminal immediately after to confirm the resulting state.',
      '',
      'IMPORTANT — vim single-character commands: vim commands that consume the very next keystroke as a literal character (r, f, t, ci", etc.) are tricky to sequence.',
      "In a space-separated key string like 'r x', pilotty splits on spaces and sends 'r' then 'x' as separate keys. This works correctly.",
      "However 'r<Space>' (replace-char with a space) is ambiguous — use type_into_terminal to type a literal space after sending 'r' instead.",
      "Similarly, to replace-char with another single key, prefer splitting into two calls: send 'r' first, then immediately send the replacement character, rather than embedding it in the same sequence string.",
      'Use delayMs (e.g. 50–100) when the target TUI processes keys slowly.',
    ].join(' '),
    inputSchema: z.object({
      sessionName: z.string().min(1),
      keys: z.string().min(1).describe('A key, combo, or space-separated sequence supported by pilotty key.'),
      delayMs: z.number().int().nonnegative().optional().describe('Optional delay between keys in a sequence.'),
    }),
  },
  async ({ sessionName, keys, delayMs }) => {
    try {
      const message = await sendKeys({ sessionName, keys, delayMs })
      return ok(message, { sessionName, keys, delayMs: delayMs ?? 0 })
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'type_into_terminal',
  {
    title: 'Type Into Terminal',
    description:
      'Type literal text at the current cursor position in an interactive terminal session. This tool only acknowledges the text entry, so always call get_terminal_snapshot or wait_for_terminal immediately after to confirm the resulting state.',
    inputSchema: z.object({
      sessionName: z.string().min(1),
      text: z.string().describe('The literal text to type.'),
    }),
  },
  async ({ sessionName, text }) => {
    try {
      const message = await typeText(sessionName, text)
      return ok(message, { sessionName, textLength: text.length })
    } catch (error) {
      return fail(error)
    }
  },
)

server.registerTool(
  'stop_interactive_command',
  {
    title: 'Stop Interactive Command',
    description: 'Terminate an active interactive terminal session and its child process.',
    inputSchema: z.object({
      sessionName: z.string().min(1),
    }),
  },
  async ({ sessionName }) => {
    try {
      const message = await stopSession(sessionName)
      return ok(message, { sessionName })
    } catch (error) {
      return fail(error)
    }
  },
)

export async function main(): Promise<void> {
  const transport = new StdioServerTransport()

  const shutdown = (signal: string) => {
    console.error(`pilotty-mcp received ${signal}, shutting down.`)
    process.exit(0)
  }

  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))

  try {
    await server.connect(transport)
    console.error('pilotty-mcp running on stdio')
  } catch (error) {
    console.error('Fatal error starting pilotty-mcp:', error)
    process.exit(1)
  }
}

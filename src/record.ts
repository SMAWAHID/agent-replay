import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { type FileState, captureFile, storeIsSafe } from './snapshot';

/**
 * One line of a session log. Written for every hook call the agent makes, before and after each tool.
 *
 * What goes in is deliberately small: the command text for shell tools and the path for file tools.
 * File contents are not logged here; the snapshot store (a later step) keeps them, once per content.
 */
export interface LogEntry {
  ts: string;
  event: 'PreToolUse' | 'PostToolUse';
  tool: string;
  toolUseId?: string;
  command?: string;
  filePath?: string;
  /** PostToolUse only: whether the tool reported a failure. */
  failed?: boolean;
  /** File tools: the file before the tool ran (PreToolUse) or after it (PostToolUse). */
  before?: FileState;
  after?: FileState;
}

/** Tools that change one file named in `file_path` or `notebook_path`. */
export const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export type RecordResult =
  | { ok: true; logFile: string; entry: LogEntry }
  | { ok: false; reason: string };

/** Hook payloads beyond this are not parsed: a log should never hold a megabyte of one edit. */
export const MAX_HOOK_INPUT = 1024 * 1024;

const STORE_DIR = '.agent-replay';

/**
 * A session id becomes a file name, so it must not carry a path. Claude Code sends a UUID; anything
 * with a slash, a dot-dot or odd characters is refused rather than cleaned, so `../../etc/x` can never
 * become a write outside the store.
 */
export function isSafeSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

export function storeRoot(projectDir: string): string {
  return join(projectDir, STORE_DIR);
}

export function sessionLogPath(projectDir: string, sessionId: string): string {
  if (!isSafeSessionId(sessionId)) throw new Error('unsafe session id');
  return join(storeRoot(projectDir), 'sessions', `${sessionId}.jsonl`);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function toolFailed(response: unknown): boolean | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const r = response as Record<string, unknown>;
  if (r.interrupted === true || r.is_error === true || r.success === false) return true;
  return false;
}

/**
 * Turns a raw hook payload into a log entry and appends it to the session's log. Never throws: a
 * recorder that breaks must not break the agent, so every failure comes back as `ok: false`.
 */
export function recordHookInput(raw: string, now: () => Date = () => new Date()): RecordResult {
  if (raw.length > MAX_HOOK_INPUT) return { ok: false, reason: 'hook input too large' };
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'hook input is not an object' };
    input = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'hook input is not JSON' };
  }

  const event = input.hook_event_name;
  if (event !== 'PreToolUse' && event !== 'PostToolUse') return { ok: false, reason: 'not a tool event' };
  if (!isSafeSessionId(input.session_id)) return { ok: false, reason: 'missing or unsafe session id' };
  const cwd = str(input.cwd);
  if (!cwd || !isAbsolute(cwd)) return { ok: false, reason: 'missing or relative cwd' };

  const tool = str(input.tool_name) ?? 'unknown';
  const toolInput = (input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}) as Record<string, unknown>;
  const entry: LogEntry = { ts: now().toISOString(), event, tool };
  const toolUseId = str(input.tool_use_id);
  if (toolUseId) entry.toolUseId = toolUseId;
  const command = str(toolInput.command);
  if (command !== undefined) entry.command = command;
  const filePath = str(toolInput.file_path) ?? str(toolInput.notebook_path);
  if (filePath !== undefined) entry.filePath = filePath;
  if (event === 'PostToolUse') {
    const failed = toolFailed(input.tool_response);
    if (failed !== undefined) entry.failed = failed;
  }

  const logFile = sessionLogPath(cwd, input.session_id);
  const store = storeRoot(cwd);
  try {
    if (!storeIsSafe(cwd, store)) return { ok: false, reason: 'the .agent-replay folder points outside the project' };
    if (filePath !== undefined && FILE_TOOLS.has(tool)) {
      let state: FileState;
      try { state = captureFile(cwd, filePath, store); } catch (e) { state = { kind: 'skipped', reason: (e as Error).message }; }
      if (event === 'PreToolUse') entry.before = state; else entry.after = state;
    }
    mkdirSync(join(store, 'sessions'), { recursive: true, mode: 0o700 });
    // The store holds commands and file contents: keep it out of git even if the project's own
    // .gitignore does not mention it.
    const ignore = join(store, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, '*\n', { mode: 0o600 });
    // Commands can hold secrets typed by the agent, so the log is readable by its owner only.
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (e) {
    return { ok: false, reason: `could not write the log: ${(e as Error).message}` };
  }
  return { ok: true, logFile, entry };
}

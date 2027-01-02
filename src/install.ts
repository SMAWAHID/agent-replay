/**
 * Putting `agent-replay record` into Claude Code's settings, and taking it out again.
 *
 *   user scope:    ~/.claude/settings.json   (or $CLAUDE_CONFIG_DIR/settings.json)
 *   project scope: .claude/settings.local.json
 *
 * Project scope is settings.local.json, not settings.json: the hook names this machine's absolute
 * path to the CLI, and settings.json is the file a team commits.
 *
 * Two hooks go in, one for PreToolUse and one for PostToolUse, both limited to the tools whose
 * effects agent-replay can record: shell commands and single-file edits.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { isJsonObject, loadSettings, safeCommandPath, sameJson, saveSettings, type Json, type JsonObject } from './settings-file';

export type Scope = 'user' | 'project';
export const EVENTS = ['PreToolUse', 'PostToolUse'] as const;
export const MATCHER = 'Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit';

export interface Place {
  home: string;
  cwd: string;
  claudeConfigDir?: string | undefined;
}

export function currentPlace(): Place {
  return { home: homedir(), cwd: process.cwd(), claudeConfigDir: process.env['CLAUDE_CONFIG_DIR'] || undefined };
}

/** How agent-replay recognises its own hooks among everyone else's: by what the command does. */
const OUR_HOOK = /agent-replay(\.mjs)?"?\s+record\b/i;

export function hookCommand(entry: string): string {
  return `node "${safeCommandPath(entry)}" record`;
}

export function settingsPath(scope: Scope, place: Place): string {
  return scope === 'user'
    ? join(place.claudeConfigDir ?? join(place.home, '.claude'), 'settings.json')
    : join(place.cwd, '.claude', 'settings.local.json');
}

const isOurs = (handler: Json): boolean =>
  isJsonObject(handler) && typeof handler['command'] === 'string' && OUR_HOOK.test(handler['command']);

function eventList(data: JsonObject, event: string, create: boolean): Json[] | null {
  if (data['hooks'] === undefined) {
    if (!create) return null;
    data['hooks'] = {};
  }
  const hooks = data['hooks'];
  if (!isJsonObject(hooks)) throw new Error('Its "hooks" is not an object, so agent-replay will not edit it.');
  if (hooks[event] === undefined) {
    if (!create) return null;
    hooks[event] = [];
  }
  const list = hooks[event];
  if (!Array.isArray(list)) throw new Error(`Its "hooks.${event}" is not a list, so agent-replay will not edit it.`);
  return list;
}

function stripOurs(data: JsonObject, event: string): number {
  const list = eventList(data, event, false);
  if (!list) return 0;
  let removed = 0;
  const kept: Json[] = [];
  for (const group of list) {
    if (!isJsonObject(group) || !Array.isArray(group['hooks'])) { kept.push(group); continue; }
    const handlers = group['hooks'];
    const others = handlers.filter((h) => !isOurs(h));
    removed += handlers.length - others.length;
    // A group that only held our hook goes with it; a group shared with others keeps theirs.
    if (others.length === 0 && handlers.length > 0) continue;
    kept.push(others.length === handlers.length ? group : { ...group, hooks: others });
  }
  list.splice(0, list.length, ...kept);
  if (removed > 0) {
    const hooks = data['hooks'] as JsonObject;
    if (list.length === 0) delete hooks[event];
    if (Object.keys(hooks).length === 0) delete data['hooks'];
  }
  return removed;
}

function hasExactlyOurs(data: JsonObject, event: string, command: string): boolean {
  const list = eventList(data, event, false) ?? [];
  const ours = list.flatMap((g) => (isJsonObject(g) && Array.isArray(g['hooks'])
    ? g['hooks'].filter(isOurs).map((h) => ({ h, matcher: g['matcher'] }))
    : []));
  return ours.length === 1 && isJsonObject(ours[0]!.h) && ours[0]!.h['command'] === command && ours[0]!.matcher === MATCHER;
}

/** `data` with exactly one recorder hook per event. Pure; leaves an already-correct file untouched. */
export function withRecorderHooks(input: JsonObject, command: string): JsonObject {
  const data = structuredClone(input) as JsonObject;
  for (const event of EVENTS) {
    if (hasExactlyOurs(data, event, command)) continue;
    stripOurs(data, event);
    // Short timeout: recording takes milliseconds and must never hold the agent up.
    eventList(data, event, true)!.push({ matcher: MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] });
  }
  return data;
}

export function withoutRecorderHooks(input: JsonObject): { data: JsonObject; removed: number } {
  const data = structuredClone(input) as JsonObject;
  let removed = 0;
  for (const event of EVENTS) removed += stripOurs(data, event);
  return { data, removed };
}

export interface InstallResult {
  path: string;
  status: 'installed' | 'unchanged' | 'removed' | 'absent';
  backup: string | null;
}

export function install(options: { scope: Scope; place: Place; entry: string }): InstallResult {
  const loaded = loadSettings(settingsPath(options.scope, options.place));
  let next: JsonObject;
  try { next = withRecorderHooks(loaded.data, hookCommand(options.entry)); } catch (e) {
    throw new Error(`${loaded.path}: ${(e as Error).message}`);
  }
  if (loaded.existed && sameJson(next, loaded.data)) return { path: loaded.path, status: 'unchanged', backup: null };
  return { path: loaded.path, status: 'installed', backup: saveSettings(loaded, next) };
}

export function uninstall(options: { scope: Scope; place: Place }): InstallResult {
  const loaded = loadSettings(settingsPath(options.scope, options.place));
  if (!loaded.existed) return { path: loaded.path, status: 'absent', backup: null };
  let result: { data: JsonObject; removed: number };
  try { result = withoutRecorderHooks(loaded.data); } catch (e) {
    throw new Error(`${loaded.path}: ${(e as Error).message}`);
  }
  if (result.removed === 0) return { path: loaded.path, status: 'absent', backup: null };
  return { path: loaded.path, status: 'removed', backup: saveSettings(loaded, result.data) };
}

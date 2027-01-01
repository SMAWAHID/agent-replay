import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli';
import { MAX_HOOK_INPUT, isSafeSessionId, recordHookInput, sessionLogPath } from '../src/record';

const fixedNow = () => new Date('2027-01-01T10:00:00.000Z');

function project(): string {
  return mkdtempSync(join(tmpdir(), 'agent-replay-'));
}

function payload(cwd: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: 'abc-123', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_use_id: 'toolu_1', tool_input: { command: 'npm test', description: 'run tests' }, ...extra,
  });
}

function lines(file: string): unknown[] {
  return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

describe('recordHookInput', () => {
  it('appends a Bash PreToolUse event to the session log', () => {
    const dir = project();
    const r = recordHookInput(payload(dir), fixedNow);
    expect(r.ok).toBe(true);
    const file = sessionLogPath(dir, 'abc-123');
    expect(lines(file)).toEqual([
      { ts: '2027-01-01T10:00:00.000Z', event: 'PreToolUse', tool: 'Bash', toolUseId: 'toolu_1', command: 'npm test' },
    ]);
  });

  it('keeps one log per session and appends in order', () => {
    const dir = project();
    recordHookInput(payload(dir), fixedNow);
    recordHookInput(payload(dir, { hook_event_name: 'PostToolUse', tool_response: { interrupted: false } }), fixedNow);
    recordHookInput(payload(dir, { session_id: 'other' }), fixedNow);
    const first = lines(sessionLogPath(dir, 'abc-123')) as { event: string; failed?: boolean }[];
    expect(first.map((e) => e.event)).toEqual(['PreToolUse', 'PostToolUse']);
    expect(first[1]!.failed).toBe(false);
    expect(lines(sessionLogPath(dir, 'other'))).toHaveLength(1);
  });

  it('logs the path of a file edit, not its contents', () => {
    const dir = project();
    recordHookInput(payload(dir, {
      tool_name: 'Write', tool_input: { file_path: join(dir, 'a.txt'), content: 'SECRET CONTENT' },
    }), fixedNow);
    const text = readFileSync(sessionLogPath(dir, 'abc-123'), 'utf8');
    expect(text).toContain('a.txt');
    expect(text).not.toContain('SECRET CONTENT');
  });

  it('marks a failed tool in PostToolUse', () => {
    const dir = project();
    recordHookInput(payload(dir, { hook_event_name: 'PostToolUse', tool_response: { is_error: true } }), fixedNow);
    expect((lines(sessionLogPath(dir, 'abc-123'))[0] as { failed: boolean }).failed).toBe(true);
  });

  const unsafeIds: [unknown, string][] = [
    ['../../escape', 'dot-dot'], ['a/b', 'slash'], ['a\\b', 'backslash'], ['', 'empty'],
    ['x'.repeat(129), 'too long'], [42, 'not a string'], ['abc\n', 'newline'],
  ];
  it.each(unsafeIds)('refuses session id %j (%s) and writes nothing', (id) => {
    const dir = project();
    const r = recordHookInput(payload(dir, { session_id: id }), fixedNow);
    expect(r).toEqual({ ok: false, reason: 'missing or unsafe session id' });
    expect(existsSync(join(dir, '.agent-replay'))).toBe(false);
  });

  it('refuses a relative cwd', () => {
    expect(recordHookInput(payload('relative/dir'), fixedNow)).toEqual({ ok: false, reason: 'missing or relative cwd' });
  });

  it.each([
    ['not json', 'hook input is not JSON'],
    ['[1,2]', 'hook input is not an object'],
    ['null', 'hook input is not an object'],
    [JSON.stringify({ hook_event_name: 'Stop', session_id: 'a', cwd: '/x' }), 'not a tool event'],
  ])('refuses %s', (raw, reason) => {
    expect(recordHookInput(raw, fixedNow)).toEqual({ ok: false, reason });
  });

  it('refuses input over the size bound without parsing it', () => {
    expect(recordHookInput('x'.repeat(MAX_HOOK_INPUT + 1))).toEqual({ ok: false, reason: 'hook input too large' });
  });

  it.skipIf(process.platform === 'win32')('makes the log readable by its owner only', () => {
    const dir = project();
    recordHookInput(payload(dir), fixedNow);
    expect(statSync(sessionLogPath(dir, 'abc-123')).mode & 0o077).toBe(0);
    expect(statSync(join(dir, '.agent-replay', 'sessions')).mode & 0o077).toBe(0);
  });

  it('sessionLogPath refuses an unsafe id even when called directly', () => {
    expect(() => sessionLogPath('/p', '../x')).toThrow('unsafe session id');
    expect(isSafeSessionId('2f1c0f7e-1b2a-4c3d-9e8f-0a1b2c3d4e5f')).toBe(true);
  });
});

describe('agent-replay record', () => {
  function io(stdin: string) {
    const out: string[] = []; const err: string[] = [];
    return { out, err, io: { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); }, stdin: async () => stdin } };
  }

  it('exits 0 and writes the log', async () => {
    const dir = project();
    const t = io(payload(dir));
    expect(await main(['record'], t.io)).toBe(0);
    expect(readdirSync(join(dir, '.agent-replay', 'sessions'))).toEqual(['abc-123.jsonl']);
  });

  it('exits 0 even when the input is bad, so the agent is never blocked', async () => {
    const t = io('garbage');
    expect(await main(['record'], t.io)).toBe(0);
    expect(t.err.join('')).toContain('not recorded: hook input is not JSON');
  });

  it('exits 64 on an unknown command', async () => {
    const t = io('');
    expect(await main(['nope'], t.io)).toBe(64);
  });
});

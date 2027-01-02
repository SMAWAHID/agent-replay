import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordHookInput, sessionLogPath, storeRoot } from '../src/record';
import { MAX_SNAPSHOT_BYTES, captureFile, objectPath, readObject, resolveInProject, storeIsSafe } from '../src/snapshot';

function project(): string {
  return mkdtempSync(join(tmpdir(), 'agent-replay-snap-'));
}

/** Symlinks need admin or developer mode on Windows; skip those cases there rather than fail. */
function trySymlink(target: string, path: string, type?: 'dir'): boolean {
  try { symlinkSync(target, path, type); return true; } catch { return false; }
}

describe('captureFile', () => {
  it('stores a file once by its content and reads it back', () => {
    const dir = project();
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const s1 = captureFile(dir, 'a.txt', storeRoot(dir));
    const s2 = captureFile(dir, join(dir, 'a.txt'), storeRoot(dir));
    expect(s1).toEqual({ kind: 'file', size: 5, hash: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' });
    expect(s2).toEqual(s1);
    expect(readdirSync(join(storeRoot(dir), 'objects', '2c'))).toHaveLength(1);
    expect(readObject(storeRoot(dir), (s1 as { hash: string }).hash).toString()).toBe('hello');
  });

  it('reports a missing file as absent, so undo knows to delete it', () => {
    const dir = project();
    expect(captureFile(dir, 'new/file.ts', storeRoot(dir))).toEqual({ kind: 'absent' });
  });

  it.each(['../outside.txt', '/etc/passwd', 'a/../../outside.txt'])('skips %s as outside the project', (p) => {
    const dir = project();
    expect(captureFile(dir, p, storeRoot(dir))).toEqual({ kind: 'skipped', reason: 'outside the project' });
  });

  it('never snapshots files inside its own store', () => {
    const dir = project();
    mkdirSync(join(storeRoot(dir), 'sessions'), { recursive: true });
    writeFileSync(join(storeRoot(dir), 'sessions', 'x.jsonl'), '{}');
    expect(captureFile(dir, '.agent-replay/sessions/x.jsonl', storeRoot(dir))).toEqual({ kind: 'skipped', reason: 'outside the project' });
  });

  it('skips a folder and a file over the size limit', () => {
    const dir = project();
    mkdirSync(join(dir, 'folder'));
    expect(captureFile(dir, 'folder', storeRoot(dir))).toMatchObject({ kind: 'skipped' });
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(MAX_SNAPSHOT_BYTES + 1));
    expect(captureFile(dir, 'big.bin', storeRoot(dir))).toEqual({ kind: 'skipped', reason: 'larger than 10 MB' });
  });

  it('refuses a symlinked folder that leads out of the project', () => {
    const dir = project();
    const outside = project();
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    if (!trySymlink(outside, join(dir, 'link'), 'dir')) return;
    expect(resolveInProject(dir, 'link/secret.txt', storeRoot(dir))).toBeUndefined();
    expect(captureFile(dir, 'link/secret.txt', storeRoot(dir))).toEqual({ kind: 'skipped', reason: 'outside the project' });
  });

  it('refuses a store folder that is a symlink out of the project', () => {
    const dir = project();
    const outside = project();
    if (!trySymlink(outside, storeRoot(dir), 'dir')) return;
    expect(storeIsSafe(dir, storeRoot(dir))).toBe(false);
    const r = recordHookInput(JSON.stringify({
      session_id: 's', cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' },
    }));
    expect(r).toEqual({ ok: false, reason: 'the .agent-replay folder points outside the project' });
    expect(readdirSync(outside)).toEqual([]);
  });

  it('reports a damaged object instead of returning wrong bytes', () => {
    const dir = project();
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const s = captureFile(dir, 'a.txt', storeRoot(dir)) as { hash: string };
    writeFileSync(objectPath(storeRoot(dir), s.hash), 'tampered');
    expect(() => readObject(storeRoot(dir), s.hash)).toThrow('is damaged');
  });

  it('refuses a hash that is not sha256, so it cannot become a path', () => {
    expect(() => objectPath('/s', '../../x')).toThrow('not a sha256 hash');
  });
});

describe('recorder with snapshots', () => {
  it('records the file before and after an edit', () => {
    const dir = project();
    const file = join(dir, 'src.ts');
    writeFileSync(file, 'v1');
    const base = { session_id: 's1', cwd: dir, tool_name: 'Edit', tool_input: { file_path: file, old_string: 'v1', new_string: 'v2' } };
    recordHookInput(JSON.stringify({ ...base, hook_event_name: 'PreToolUse' }));
    writeFileSync(file, 'v2');
    recordHookInput(JSON.stringify({ ...base, hook_event_name: 'PostToolUse', tool_response: {} }));
    const [pre, post] = readFileSync(sessionLogPath(dir, 's1'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(readObject(storeRoot(dir), pre.before.hash).toString()).toBe('v1');
    expect(readObject(storeRoot(dir), post.after.hash).toString()).toBe('v2');
  });

  it('records a new file as absent before it is written', () => {
    const dir = project();
    recordHookInput(JSON.stringify({
      session_id: 's2', cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, 'new.ts'), content: 'x' },
    }));
    expect(JSON.parse(readFileSync(sessionLogPath(dir, 's2'), 'utf8')).before).toEqual({ kind: 'absent' });
  });

  it('does not snapshot for shell commands', () => {
    const dir = project();
    recordHookInput(JSON.stringify({
      session_id: 's3', cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' },
    }));
    expect(JSON.parse(readFileSync(sessionLogPath(dir, 's3'), 'utf8')).before).toBeUndefined();
  });
});

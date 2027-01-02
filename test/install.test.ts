import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli';
import { MATCHER, hookCommand, install, settingsPath, uninstall, withRecorderHooks, withoutRecorderHooks, type Place } from '../src/install';
import { recordHookInput, storeRoot } from '../src/record';

const ENTRY = '/opt/tools/agent-replay/bin/agent-replay.mjs';

function place(): Place {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ar-home-')));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ar-proj-')));
  return { home, cwd };
}

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

describe('withRecorderHooks', () => {
  it('adds one hook per event with the recorder command', () => {
    const data = withRecorderHooks({}, hookCommand(ENTRY));
    for (const event of ['PreToolUse', 'PostToolUse']) {
      expect((data.hooks as Record<string, unknown>)[event]).toEqual([
        { matcher: MATCHER, hooks: [{ type: 'command', command: `node "${ENTRY}" record`, timeout: 10 }] },
      ]);
    }
  });

  it('keeps other hooks and settings untouched', () => {
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node guard.mjs hook --claude' }] };
    const input = { permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [other], Stop: [{ hooks: [] }] } };
    const out = withRecorderHooks(input, hookCommand(ENTRY));
    expect(out.permissions).toEqual(input.permissions);
    expect((out.hooks as Record<string, unknown[]>).PreToolUse![0]).toEqual(other);
    expect((out.hooks as Record<string, unknown>).Stop).toEqual(input.hooks.Stop);
    expect(input.hooks.PreToolUse).toHaveLength(1);
  });

  it('is a no-op when run twice', () => {
    const once = withRecorderHooks({}, hookCommand(ENTRY));
    expect(withRecorderHooks(once, hookCommand(ENTRY))).toEqual(once);
  });

  it('replaces an old recorder command instead of adding a second', () => {
    const old = withRecorderHooks({}, hookCommand('/old/agent-replay.mjs'));
    const out = withRecorderHooks(old, hookCommand(ENTRY));
    expect(JSON.stringify(out)).not.toContain('/old/');
    expect((out.hooks as Record<string, unknown[]>).PreToolUse).toHaveLength(1);
  });

  it('uninstall removes only its own hooks and tidies what it emptied', () => {
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
    const installed = withRecorderHooks({ hooks: { PreToolUse: [other] } }, hookCommand(ENTRY));
    const { data, removed } = withoutRecorderHooks(installed);
    expect(removed).toBe(2);
    expect(data).toEqual({ hooks: { PreToolUse: [other] } });
    expect(withoutRecorderHooks(withRecorderHooks({}, hookCommand(ENTRY))).data).toEqual({});
  });

  it('refuses a hooks value of the wrong shape', () => {
    expect(() => withRecorderHooks({ hooks: [] }, hookCommand(ENTRY))).toThrow('is not an object');
    expect(() => withRecorderHooks({ hooks: { PreToolUse: {} } }, hookCommand(ENTRY))).toThrow('is not a list');
  });

  it.each(['/tmp/a"b/x.mjs', '/tmp/$(rm)/x.mjs', '/tmp/`x`/x.mjs', '/tmp/a;b/x.mjs'])('refuses to put %s in a shell command', (p) => {
    expect(() => hookCommand(p)).toThrow('cannot safely put in a hook command');
  });
});

describe('install and uninstall on disk', () => {
  it('project scope writes settings.local.json, never the shared settings.json', () => {
    const p = place();
    const r = install({ scope: 'project', place: p, entry: ENTRY });
    expect(r.status).toBe('installed');
    expect(r.path).toBe(join(p.cwd, '.claude', 'settings.local.json'));
    expect(existsSync(join(p.cwd, '.claude', 'settings.json'))).toBe(false);
  });

  it('user scope honours CLAUDE_CONFIG_DIR', () => {
    const p = { ...place(), claudeConfigDir: realpathSync(mkdtempSync(join(tmpdir(), 'ar-cfg-'))) };
    expect(settingsPath('user', p)).toBe(join(p.claudeConfigDir, 'settings.json'));
  });

  it('backs up an existing file, reports unchanged on a second run, and uninstalls', () => {
    const p = place();
    const file = settingsPath('user', p);
    mkdirSync(join(p.home, '.claude'));
    writeFileSync(file, JSON.stringify({ model: 'x' }));
    const first = install({ scope: 'user', place: p, entry: ENTRY });
    expect(first.backup).toBe(`${file}.bak`);
    expect(read(`${file}.bak`)).toEqual({ model: 'x' });
    expect(install({ scope: 'user', place: p, entry: ENTRY }).status).toBe('unchanged');
    expect(uninstall({ scope: 'user', place: p }).status).toBe('removed');
    expect(read(file)).toEqual({ model: 'x' });
    expect(uninstall({ scope: 'user', place: p }).status).toBe('absent');
  });

  it('refuses to edit a settings file that is not valid JSON', () => {
    const p = place();
    mkdirSync(join(p.home, '.claude'));
    writeFileSync(settingsPath('user', p), '{ broken');
    expect(() => install({ scope: 'user', place: p, entry: ENTRY })).toThrow('is not valid JSON');
    expect(readFileSync(settingsPath('user', p), 'utf8')).toBe('{ broken');
  });

  it('the CLI reports what it did and rejects unknown options', async () => {
    const p = place();
    const out: string[] = []; const err: string[] = [];
    const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); }, stdin: async () => '', place: p, entry: () => ENTRY };
    expect(await main(['install'], io)).toBe(0);
    expect(out.join('')).toContain('Recorder hooks installed in');
    expect(await main(['install', '--global'], io)).toBe(64);
    expect(err.join('')).toContain('unknown option --global');
  });
});

describe('the store keeps itself out of git', () => {
  it('writes .agent-replay/.gitignore with * on first record', () => {
    const p = place();
    recordHookInput(JSON.stringify({ session_id: 's', cwd: p.cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }));
    expect(readFileSync(join(storeRoot(p.cwd), '.gitignore'), 'utf8')).toBe('*\n');
  });
});

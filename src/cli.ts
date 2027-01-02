import { realpathSync } from 'node:fs';
import { type Place, type Scope, currentPlace, install, uninstall } from './install';
import { MAX_HOOK_INPUT, recordHookInput } from './record';

const USAGE = `agent-replay: record what a coding agent does, then review or undo it.

  agent-replay install [--user]     add the recorder hooks to Claude Code (this project, or every project with --user)
  agent-replay uninstall [--user]   take them out again
  agent-replay record               read one Claude Code hook payload on stdin and log it (what the hooks run)
`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    // Stop collecting past the bound; recordHookInput refuses it anyway.
    if (size > MAX_HOOK_INPUT) return 'x'.repeat(MAX_HOOK_INPUT + 1);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The running script, so the hook calls this exact file from any shell. */
function cliEntry(): string {
  return realpathSync(process.argv[1] ?? '');
}

export async function main(argv: string[], io: {
  out: (s: string) => void; err: (s: string) => void; stdin: () => Promise<string>;
  place?: Place; entry?: () => string;
} = {
  out: (s: string) => { process.stdout.write(s); },
  err: (s: string) => { process.stderr.write(s); },
  stdin: readStdin,
}): Promise<number> {
  const [sub] = argv;
  if (sub === 'record') {
    const result = recordHookInput(await io.stdin());
    // Exit 0 either way: a hook that exits 2 would block the agent, and a recorder must never do that.
    if (!result.ok) io.err(`agent-replay: not recorded: ${result.reason}\n`);
    return 0;
  }
  if (sub === 'install' || sub === 'uninstall') {
    const rest = argv.slice(1);
    const unknown = rest.filter((a) => a !== '--user' && a !== '--project');
    if (unknown.length > 0) { io.err(`agent-replay: unknown option ${unknown[0]}\n`); return 64; }
    const scope: Scope = rest.includes('--user') ? 'user' : 'project';
    const place = io.place ?? currentPlace();
    try {
      if (sub === 'install') {
        const r = install({ scope, place, entry: (io.entry ?? cliEntry)() });
        if (r.status === 'unchanged') io.out(`Already installed in ${r.path}. Nothing changed.\n`);
        else io.out(`Recorder hooks installed in ${r.path}${r.backup ? `\n  the file as it was is in ${r.backup}` : ''}\nSessions will be saved in .agent-replay/ inside each project.\n`);
      } else {
        const r = uninstall({ scope, place });
        if (r.status === 'absent') io.out(`No agent-replay hooks in ${r.path}. Nothing changed.\n`);
        else io.out(`Recorder hooks removed from ${r.path}${r.backup ? `\n  the file as it was is in ${r.backup}` : ''}\nRecorded sessions in .agent-replay/ are kept.\n`);
      }
      return 0;
    } catch (e) {
      io.err(`agent-replay: ${(e as Error).message}\n`);
      return 1;
    }
  }
  if (sub === undefined || sub === '--help' || sub === '-h') { io.out(USAGE); return 0; }
  io.err(`agent-replay: unknown command "${sub}"\n\n${USAGE}`);
  return 64;
}

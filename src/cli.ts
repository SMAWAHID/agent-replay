import { MAX_HOOK_INPUT, recordHookInput } from './record';

const USAGE = `agent-replay: record what a coding agent does, then review or undo it.

  agent-replay record    read one Claude Code hook payload on stdin and log it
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

export async function main(argv: string[], io = {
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
  if (sub === undefined || sub === '--help' || sub === '-h') { io.out(USAGE); return 0; }
  io.err(`agent-replay: unknown command "${sub}"\n\n${USAGE}`);
  return 64;
}

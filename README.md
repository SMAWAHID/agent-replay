# agent-replay

Record every shell command and file edit a coding agent makes, see the session as a timeline, and undo any step.

**Status: early work, not released.** Today it records Claude Code tool events into a per-session log. Snapshots of files before they change, the timeline view and undo come next.

## What it records today

For each tool the agent runs, before and after: the time, the tool name, the command text for shell tools and the file path for file tools. File contents are not put in the log.

Logs go to `.agent-replay/sessions/<session-id>.jsonl` inside the project, readable by your user only.

## Honest limits

- Commands are stored as the agent typed them. If an agent puts a secret on the command line, it is in the log. Redaction is planned; until then, treat `.agent-replay/` like a shell history file and keep it out of git.
- It records what the agent asked its tools to do. A program the agent starts can change files the log never sees.

## Licence

MIT

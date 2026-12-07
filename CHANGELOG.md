# Changelog

## 1.0.0 (2026-12-07)

First release.

- `potok agent`: one headless agent call for claude, pi, codex, agy and opencode, with success decided
  from the agent's final event, a JSON Schema check with one tool-less re-ask, a saved transcript,
  tokens and cost, `--permission edit|read`, timeouts and a process-tree kill.
- The runner: YAML workflows of shell and agent steps with `if`, `verify`, `attempts`,
  `continue_on_error`, parallel steps (`depends_on`) and `isolate: worktree`.
- Commands: `run [--dry-run] [--detach]`, `resume`, `list`, `log`, `show`, `validate`.
- Run state as plain files in `~/.local/state/potok/`, with a lock and lost-run detection.
- SKILL.md with example workflows, for starting workflows from any coding agent; scheduling through
  pi-tick.

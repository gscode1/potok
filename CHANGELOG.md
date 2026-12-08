# Changelog

## 1.1.0 (2026-12-08)

- potok runs outside a git repo: the current folder takes the repo's place (steps run there, runs
  are recorded per folder); `isolate: worktree` still needs git. Git errors other than "not a git
  repository" still stop the run.
- Your own workflows live in `~/.potok/`: `potok list` shows the repo's `.potok/`, then `~/.potok/`;
  run one by path against the repo or folder you are in.
- `thinking: low|medium|high` on agent steps (and `potok agent --thinking`) sets the agent's
  reasoning effort.
- `potok show` names each agent step's agent, model and thinking.
- `potok resume` finds a workflow file outside the repo by its recorded path, so resuming from
  another checkout no longer refuses it as changed.
- Agent mechanics come from `@gscode1/agent-adapters`, pinned at 0.3.3.
- A README.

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

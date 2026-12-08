# Changelog

## 1.1.3 (2026-12-08)

- `potok skill show` prints the skill (`skills/potok/SKILL.md`) shipped with potok.

## 1.1.2 (2026-12-08)

- The skill moves to `skills/potok/` (SKILL.md and the example workflows), so
  `npx skills add gscode1/potok` copies only the skill, and a pi package install finds it.
- README: how to install the skill for each agent, or read it without installing.

## 1.1.1 (2026-12-08)

Fixes from a bug hunt.

- A broken `.git`, or git missing, in a repository stops the run instead of treating the repo as a
  plain folder with its own lock and history.
- `potok list` prints paths that `potok run` takes from the current folder, also from a subfolder.
- Output schemas compile without ajv's strict mode: annotations such as `example` are allowed and no
  warnings reach stderr.
- `potok validate` refuses a field of an agent step without `output_schema` (its output is text),
  and `thinking` on an opencode step without `model` (it would be dropped).
- A closed stdout (`potok run … | head`) no longer kills a run halfway.
- `continue_on_error` also covers `internal` failures; every attempt and skipped step prints its
  progress line.
- Steps and potok's own git calls no longer inherit a git hook's `GIT_DIR`-style variables or an
  outer run's `POTOK_*` values.
- A state folder that cannot be created is a `potok:` line with exit 2, not a stack trace.
- `potok agent`'s output is kept in the attempt's `agent.log`, and its last line explains an agent
  step that ended without `result.json`; a model name starting with `-` works.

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

# potok

An agent-agnostic workflow runner. A workflow is one YAML file of steps; each step is a shell command or a headless coding-agent call (claude, pi, codex, agy, opencode). Steps run in order, or side by side with `depends_on`, optionally each in its own git worktree.

Agent CLIs exit 0 after a model error, and claude can report success with `is_error` set. potok decides whether an agent call worked from the agent's final event, never from its exit code alone. It can also check an agent's work with a shell command (`verify`), retry it, and validate its output against a JSON Schema.

There is no daemon, scheduler or database. Run state is plain files in `~/.local/state/potok/`.

## Requirements

- Node 24 or later
- git
- The agent CLIs you use (claude, pi, codex, agy, opencode), each logged in. potok uses their own logins.
- `gh` and `jq` for some of the examples

## Install

`@gscode1/potok` is not on npm yet (publish is pending). Install from source:

```
git clone https://github.com/gscode1/potok.git
cd potok
npm ci && npm run build && npm link
potok --version
```

### Install the skill

The potok skill (`skills/potok/`: SKILL.md and the example workflows) teaches a coding agent to write, run and diagnose workflows. Installing it is up to you. With the [`skills`](https://github.com/vercel-labs/skills) CLI, for the agents you use:

```
npx skills add gscode1/potok@v1.1.3 -g -a claude-code -a codex -a pi -a opencode -a antigravity
```

Or copy the folder yourself into each agent's skills folder: `~/.claude/skills/` (Claude Code), `~/.agents/skills/` (codex, pi, opencode), `~/.gemini/config/skills/` (agy):

```
cp -R skills/potok ~/.claude/skills/potok
```

To read it without installing: `potok skill show`.

## Quick start

In a git repo, steps run at its root and runs are recorded per repo; in a plain folder, the folder takes that role (only `isolate: worktree` needs git). Keep your own workflows in `~/.potok/`: `potok list` shows the repo's `.potok/` and then `~/.potok/`, and `potok run ~/.potok/<name>.yaml` runs one against the repo or folder you are in.

In a git repo, write `.potok/hello.yaml`:

```yaml
name: hello
description: Collect the TODOs in src/ and have an agent summarise them.
steps:
  - id: todos
    run: grep -rn TODO src > "$POTOK_STEP_DIR/todos.txt" || true
  - id: summary
    agent: claude
    permission: read
    prompt: Summarise the TODOs listed in {{steps.todos.dir}}/todos.txt in three lines.
```

```
potok validate .potok/hello.yaml           # errors, warnings, worst-case duration
potok run .potok/hello.yaml --dry-run      # each step and its rendered prompt; touches no state
potok run .potok/hello.yaml                # the real run; the last line is the summary line
potok show <run-id>                        # the run id is in the first progress line
```

## Commands

```
potok list                              # workflows in .potok/ and ~/.potok/, description, last run
potok validate <file>                   # exit 2 if invalid
potok skill show                        # print the skill (SKILL.md)
potok run <file> [--input k=v]... [--dry-run] [--detach]
potok resume <run-id> [--detach]        # rerun a failed run's failed steps and what depends on them
potok log [name]                        # run history, newest first
potok show <run-id> [--step <id>] [--json]
potok agent --agent <name> --prompt-file <file> [options]   # one agent call, no workflow
```

`potok run` exits 0 for `ok` or `ok_with_errors`, 1 for `failed`, 2 for an invalid workflow and 75 when that workflow is already running. `potok --help` lists the options of `potok agent`.

## Example

`skills/potok/examples/fix_tests.yaml`: run the tests; if they fail, let claude fix the code until the tests pass (up to 3 attempts), then write a report.

```yaml
name: fix_tests
description: Run the tests; if they fail, let claude fix them until they pass.
inputs:
  target: { default: "src" }
steps:
  - id: test
    timeout: 10m
    run: |
      if npm test -- "$POTOK_INPUT_TARGET" > "$POTOK_STEP_DIR/test.log" 2>&1
      then echo '{"result": "pass"}' > "$POTOK_OUTPUT"
      else echo '{"result": "fail"}' > "$POTOK_OUTPUT"
      fi
  - id: fix
    if: steps.test.output.result == fail
    agent: claude
    prompt: |
      The tests under {{inputs.target}} fail; the log is {{steps.test.dir}}/test.log.
      Fix the code, not the tests. Reply with JSON {"summary": "..."}.
    output_schema:
      type: object
      required: [summary]
      properties: { summary: { type: string } }
    verify: npm test -- "$POTOK_INPUT_TARGET"
    attempts: 3
    timeout: 20m
  - id: report
    if: steps.fix.status == ok
    timeout: 1m
    run: jq -r .summary "$POTOK_STEP_FIX_OUTPUT" > "$POTOK_RUN_DIR/report.md"
```

More in [`skills/potok/examples/`](skills/potok/examples/): `pr_review` (parallel read-only reviews), `release_notes`, `triage_issue`, `two_fixes` (competing fixes in worktrees).

## Agents

| Agent | `permission: edit` (default) | `permission: read` |
| --- | --- | --- |
| claude, pi, opencode | yes | read tools only, no shell |
| codex | yes | shell kept inside a read-only sandbox; writes fail |
| agy | yes | not available |

`read` limits the agent's tools; except for codex it is not a sandbox. Agents are not sandboxed in `edit` mode either. Read [Untrusted input in SKILL.md](skills/potok/SKILL.md#untrusted-input) before giving an agent text from outside contributors.

## Run state

Everything is under `~/.local/state/potok/<repo>-<hash>/<name>/<run-id>/`, outside the repo: `events.jsonl`, and per step the prompt or command, `output.json` and a folder per attempt with the agent's full event stream and `result.json`. `potok show <run-id>` prints the path. Nothing is pruned automatically.

## Scheduling

potok has no scheduler; [pi-tick](https://github.com/gscode1/pi-tick) runs it on a schedule:

```
pi-tick add nightly-fix --agent command --prompt "exec potok run .potok/fix_tests.yaml" \
  --cwd ~/code/myapp --isolate worktree --base main --kind daily --time 03:00 \
  --setup 'npm ci' --timeout-ms 9000000 --kill-grace-ms 15000 --enabled
```

Details (why `exec`, `--setup`, timeouts) are in [SKILL.md](skills/potok/SKILL.md#scheduling-with-pi-tick).

## Docs

- [skills/potok/SKILL.md](skills/potok/SKILL.md): the full reference (step fields, templates, `if`, parallel steps, worktrees, resume, diagnosing failures). It is also what a coding agent reads to write and run workflows.
- [docs/design.md](docs/design.md): the design.
- [skills/potok/examples/](skills/potok/examples/): sample workflows.

## Development

```
npm ci
npm run check    # type-check, then node --test
```

See [AGENTS.md](AGENTS.md) for the repo rules.

## License

MIT, see [LICENSE](LICENSE).

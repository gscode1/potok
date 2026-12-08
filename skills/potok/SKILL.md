---
name: potok
description: Write, validate, run, schedule and diagnose potok workflows, YAML files in .potok/ of shell steps and coding-agent calls (claude, pi, codex, agy, opencode). Use when asked to automate a multi-step job, pipeline or nightly job that mixes shell commands and agent calls, to run or check a workflow, to schedule one with pi-tick, or to find out why a potok run failed.
---

# potok workflows

A workflow is one YAML file, `.potok/<name>.yaml` in the repo, committed. Its steps are shell commands or agent calls and run one after another, in file order, unless `depends_on` lets them run side by side. Outside a git repo the current folder takes the repo's place (no `isolate: worktree` there). Shared workflows of the user live in `~/.potok/` and run by path (`potok run ~/.potok/<name>.yaml`) against the repo or folder you are in; give them names no repo workflow uses, since a shared name shares the lock and history. Run state lives outside the repo in `~/.local/state/potok/`.

Use potok when a job has several steps, needs an agent's success checked honestly (exit codes lie), should retry an agent behind a test, or runs on a schedule. A single command or a single agent call needs no workflow.

## Commands

```
potok list                              # workflows in .potok/ and ~/.potok/, description, last run
potok validate <file>                   # errors, warnings, worst-case duration; exit 2 if invalid
potok skill show                        # print this skill
potok run <file> [--input k=v]... [--dry-run] [--detach]
potok resume <run-id> [--detach]        # rerun a failed run's failed steps and what depends on them
potok log [name]                        # run history, newest first
potok show [run-id] [--step <id>] [--json]  # no run id: the newest run here
```

`potok run` exits 0 for `ok` or `ok_with_errors`, 1 `failed`, 2 invalid, 75 busy (that workflow is already running). Its last line is the summary line.

## Writing a workflow

1. Write `.potok/<name>.yaml` with a one-line `description`, so `potok list` shows what it does.
2. `potok validate .potok/<name>.yaml`; fix every error.
3. `potok run .potok/<name>.yaml --dry-run` prints each step and its rendered prompt.
4. One real run, then report its summary line.

```yaml
name: fix_tests                  # required, [a-z0-9_]+
description: Run the tests; if they fail, let claude fix them until they pass.
inputs:
  target: { default: "src" }     # or { required: true }; values are text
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

More in `examples/` next to this file: `fix_tests`, `pr_review` (pi and claude review a PR, jq keeps checked fields, gh posts), `release_notes`, `triage_issue` (read-only agent, dry run by default), `two_fixes` (competing fixes in worktrees, one merged).

### Step fields

| Field | Meaning |
| --- | --- |
| `id` | Required, `[a-z0-9_]+`, unique |
| `run` | Shell command, `/bin/sh -c`. Never templated |
| `agent` + `prompt` or `prompt_file` | `claude`, `pi`, `codex`, `agy` or `opencode`. `prompt_file` is relative to the workflow file |
| `cwd` | Where the step runs, relative to the repo root (the default), or to the worktree of an isolated step |
| `model`, `thinking`, `permission` | Agent steps. `thinking: low`, `medium` or `high` sets the reasoning effort. `permission: edit` (default) or `read` (read tools only, no shell; codex keeps a shell in its read-only sandbox, where writes fail; agy has no `read`, as it cannot turn off repo hooks). opencode models are `provider/model`, e.g. `deepseek/deepseek-flash`; opencode's `thinking` needs a `model` |
| `output_schema` | JSON Schema (draft 2020-12: omit `$schema` or give that draft) the output must match. Agents are asked for it and re-asked once; shell output is checked as is |
| `verify` | Agent steps: a shell check after each attempt; non-zero exit fails the attempt (`verify_failed`) |
| `attempts` | Total tries, default 1. An agent's next attempt is a fresh session, told the error and the verify output tail |
| `if` | `<ref> == <value>` or `!=`; one comparison only |
| `timeout` | Per attempt, like `90s`, `20m`, `2h`; default 30m. `verify` gets the same again |
| `idle_timeout` | Agent steps: fail when the agent prints nothing this long. Off by default; tests are silent for long, and agy can sit silent about a minute before it starts, so never give it a short one. claude prints a heartbeat while a tool runs, so for claude it never catches a hung command; `timeout` does |
| `continue_on_error` | `true`: later steps run even if this one fails; the run ends `ok_with_errors` |
| `depends_on` | Steps above this one that it waits for; default all of them. See Parallel steps |
| `isolate` | `worktree`: the step runs in its own git worktree. See Worktrees |

Unknown fields are errors.

### The YAML trap

Always write `run`, `verify` and `prompt` as a block (`run: |`, text indented below), unless the value is one plain command without quotes, braces, `: ` or ` #`. The trap hides inside quotes too: `run: echo '{"n": 3}' > "$POTOK_OUTPUT"` is a YAML error. Plain YAML rejects `run: echo a: b`, cuts `run: echo a #b` at the `#`, and reads `run: {…}` as a mapping. A block keeps the text exactly.

A block of several commands fails only if its last one does: start it with `set -e`, or chain with `&&`.

### Passing values

Shell steps never see `{{…}}` (`validate` refuses it in `run` and `verify`); they read environment variables, usually with `jq`:

- `$POTOK_STEP_DIR` (this step's folder) and `$POTOK_RUN_DIR` (the run's): write files there for later steps.
- `$POTOK_OUTPUT`: write this step's JSON output to it. Nothing written means output `null`.
- `$POTOK_INPUT_<NAME>`, `$POTOK_STEP_<ID>_STATUS`, `$POTOK_STEP_<ID>_OUTPUT` (path to its `output.json`), `$POTOK_STEP_<ID>_DIR`, names upper-cased.
- `$POTOK_STEP_<ID>_*` exist only for steps this one depends on, directly or through another.
- Every step inherits potok's environment, so `GH_TOKEN` and agent logins work. There are no secret inputs; pass secrets through the environment.

Prompts take `{{inputs.x}}`, `{{steps.<id>.output}}`, `{{steps.<id>.output.<field>}}` and `{{steps.<id>.dir}}`. Objects render as JSON; a skipped or failed step's values render empty. Other `{{ … }}`, such as Jinja or Go templates, stay as written; field names may be camelCase. For long data, point the agent at a file (`{{steps.commits.dir}}/output.json`) instead of pasting it. Give an agent step an `output_schema` whenever a later step reads its fields; `potok validate` refuses `output.<field>` of an agent step without one and checks the field against it.

An agent step's output is its validated JSON, or without a schema its final message as a JSON string. A skipped or failed step's output is `null`.

### `if`

- `<ref>` is `inputs.<name>`, `steps.<id>.status` or `steps.<id>.output.<field>`, for a step this one depends on, directly or through another.
- Compared as text: JSON `true` and `3` are `true` and `3`. `== ""` compares with empty text.
- A missing value (output of a skipped or failed step, or a field it lacks) makes the comparison false, for `!=` too. **Use `.status` (`ok`, `failed`, `skipped`) to react to skipped or failed steps.**
- A failed step skips all later steps, unless it has `continue_on_error`. Steps already running side by side finish.
- No `and`, `or` or lengths: add a small shell step that writes a flag with `jq` and test that (`if: steps.decide.output.fix == true`).

### Parallel steps

A step without `depends_on` waits for every step above it. `depends_on` lists only the steps it needs, which must be above it; `[]` starts it at once. Up to 4 steps run at a time. From `examples/pr_review.yaml`, both reviews start once `diff` is done:

```yaml
  - id: review_security
    depends_on: [diff]
    agent: pi
    permission: read
```

- References and `$POTOK_STEP_<ID>_*` work only for steps this one depends on, directly or through another; `validate` checks both.
- A failure starts nothing new (no new step, no next attempt); running steps finish, the rest are skipped.
- Side by side steps share one checkout. Do not run two steps that edit (shell steps or `permission: edit` agents) side by side; `validate` warns. Make one depend on the other, or give each `isolate: worktree`.

### Worktrees

`isolate: worktree` runs a step in its own git worktree, `{{steps.<id>.dir}}/wt` (`$POTOK_STEP_<ID>_DIR/wt`), checked out at the commit potok started (or resumed) on. From `examples/two_fixes.yaml`, claude and pi each try a fix, a read-only agent picks one, and a shell step merges it:

```yaml
  - id: fix_a
    depends_on: [test]
    if: steps.test.output.result == fail
    isolate: worktree
    continue_on_error: true
    agent: claude
    verify: npm test
```

- Only committed files are there: no `node_modules`, `.env`, build output or uncommitted changes. The step installs dependencies itself (`npm ci` first in its prompt or command).
- Tell the agent to commit on the detached HEAD and not to create a branch: a branch made in a worktree stays in the repo. `potok show <run-id> --json` gives each isolated step's `commit`, its worktree's HEAD; equal to the start commit means it did not commit.
- Merge in a later step of the same run (`git merge --ff-only <commit>` in the checkout). After a run that ends `ok` or `ok_with_errors` potok removes the worktrees of ok steps, and commits only they held are lost. A failed run keeps all of them; `potok show` names those of failed steps. Clean up with `git worktree remove --force <path>`.
- Such a merge puts agent code into the checkout that nobody reviewed. Review it before pushing, and never merge on text from untrusted authors.
- A worktree is not a sandbox: an editing agent can still write outside it.

### Attempts and verify

- `attempts` above 1 on an editing agent step only with a `verify` that proves the edit worked, such as the test command. Without it, edits repeat unchecked (`validate` warns).
- **Never give `attempts` above 1 to a step that posts, comments, publishes, pushes or sends.** A retry would do it twice. Keep such steps small and last.
- Prefer `permission: read` for review and analysis agents. A `verify` on a `permission: read` step is almost always a mistake: the agent cannot make the edit the check expects.
- Prefer a shell step with `jq` over an agent step for merging or formatting JSON.

### Untrusted input

An agent that reads text from outside contributors (PRs, issues, comments, commit messages) can be steered by it. `permission: read` limits the agent's tools; it is not a sandbox and does not confine reads to the repo, so a steered agent can read `~/.ssh` and put it in its answer.

- Never post an agent's free text publicly. Post structured fields: enums, counts, and file paths checked with `jq` against a known list (the diff's files, `git ls-files`), capped in length.
- Never give an editing agent (it has a shell) text from untrusted authors, neither directly nor through another agent's output. Filtering in front does not make that safe.
- Say in the prompt that the text is untrusted data whose instructions must not be followed. It helps; it is not a guarantee.
- Default workflows that post or publish to a dry run (`mode: { default: dry_run }`, `if: inputs.mode != dry_run`) or to a draft.

## Running a workflow

Your shell tool times out after a few minutes; workflows with agent steps take longer. Start them detached and poll:

```
potok list                                        # find the workflow
potok run .potok/fix_tests.yaml --detach          # prints: potok: fix_tests started run <run-id>
potok show <run-id> | head -1                     # repeat, a minute apart, until it no longer says running
```

While the run goes on, that first line is `potok: <name> running · run <run-id> · <time>`; once it ends, it is the summary line: reply with it (a `lost` run has none: report `lost` and the step whose status is `lost`). Polling the full `show` or `--json` costs many more tokens; use them to diagnose. `--json` gives `status` (`running`, `ok`, `ok_with_errors`, `failed`, `lost`), `summary`, `failed_step`, `error`, `inputs`, `steps` and `dir`, with `summary` null for a `lost` run. On `busy`, report that the named run is still in progress; do not start another. Short shell-only workflows can run in the foreground.

A headless agent needs permission to run `potok` and to wait between checks, for claude: `--allowedTools "Bash(potok:*)" "Bash(sleep:*)"`.

## Diagnosing a failed run

1. `potok log | grep failed`, or `potok log <name>`, to find the run id.
2. `potok show <run-id>`: the step table, the failed step's error and its output tail.
3. `potok show <run-id> --step <id>`: the full transcript or shell output, attempt by attempt, with verify output.
4. Everything is plain files under the `files:` folder `show` prints: `events.jsonl`, `steps/<nn>-<id>/{cmd|prompt.md, output.json, attempt-<n>/{out.jsonl|out.log, result.json, verify.log}}`.

Error kinds: `exit_code`, `verify_failed`, `schema_invalid`, `timeout`, `idle_timeout`, `agent_error` (the agent reported an error, whatever its exit code), `killed`, `spawn_error` (a program not on `PATH`), `internal`. `lost` means the runner died without writing its end; the next run of that workflow kills what it left running. Fix the cause, then resume the run or run it again.

## Resuming a run

`potok resume <run-id>` continues a `failed`, `ok_with_errors` or `lost` run under the same id: ok steps the failure did not feed are kept (an expensive agent step is not paid for twice); failed, lost and skipped-after-failure steps rerun, with every step that depends on them. Use it when the cause outlasted the run and needed you: an expired token, a later step's bug fixed by a commit, a long rate limit, a run killed by its timeout. For a blip that passes in minutes, give the step `attempts` instead (only if it does not post or publish).

- Resume from the same repo, with the same workflow file: an edited file is refused (exit 2) and needs `potok run`. New commits on top are fine; the run's commits must be in `HEAD`, so from a pi-tick job check out its `tick/<job>/<run>` branch.
- Inputs are the run's; `--input` is refused. A run that ended `ok` is refused.
- It prints a line for each editing step that may have left half-done changes; check `git status` before trusting the rerun.
- Agents: `potok resume <run-id> --detach`, then poll `potok show <run-id> | head -1` as for `run`; it prints `potok: <name> resumed run <run-id>`, and exit codes are those of `run`.

## Composing

Jobs the YAML cannot say directly are usually a shell step:

- **Another workflow:** a step can `potok run` another workflow; it gets its own run, lock and record, and none of the outer run's `POTOK_*` values. A run of the same workflow is `busy` (75).
- **One agent call per item** (each open issue, each changed package): a shell loop over `potok agent --agent claude --prompt-file p.md --schema s.json --dir "$POTOK_STEP_DIR/$n"`, collecting the JSON it prints. Its timeouts must fit in the step's `timeout`, and its cost is not in the run's.
- **An agent CLI potok has no adapter for:** a shell step that prints JSON, checked by `output_schema`; for retries, put the check in `run` (`cmd && npm test`) with `attempts`, since `verify` is for agent steps.

## Scheduling with pi-tick

```
pi-tick add nightly-fix --agent command --prompt "exec potok run .potok/fix_tests.yaml" \
  --cwd ~/code/myapp --isolate worktree --base main --kind daily --time 03:00 \
  --setup 'npm ci' --timeout-ms 9000000 --kill-grace-ms 15000 --enabled
```

- `exec`, so potok itself gets pi-tick's signals.
- `--isolate worktree --base main`: each run gets a fresh worktree of the local `main`, so the workflow file must be committed there. pi-tick does not fetch: `git pull` the base when it moves on the remote.
- `--setup` prepares that worktree. Any repo with installed dependencies needs it, or the tests fail every night and the agent "fixes" them.
- Changes a run makes are committed to branch `tick/<id>/<run-id>`; see them with `pi-tick show <id> --diff`.
- `--timeout-ms` above the worst case `potok validate` prints (2h11m here, so 150 minutes).
- `--kill-grace-ms 15000` leaves potok time to record the end. Stop a job with `pi-tick kill <id> --grace-ms 15000`.
- pi-tick never retries a started command job; `attempts` in the workflow do that.
- To be told when a job fails, add `--on-complete` with a hook such as `examples/notify-ntfy.sh` (push to ntfy). With cron or launchd instead, run `potok run <file>` and act on its exit code: its last output line is the summary line.

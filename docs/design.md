# potok — agent-agnostic workflow runner

Dec 7, 2026

## Summary

Build `potok` (Polish for "stream"), a TypeScript CLI capped at about 1,750 lines (tests not counted; the shared agent package not counted), in two layers. `potok agent` runs one coding-agent call reliably. A thin runner on top runs YAML workflows of shell and agent steps, one after another or side by side.

- **Goal:** workflows that a coding agent can write on request, and that run when you or an agent start them, or on a schedule through pi-tick, and that can be diagnosed when they fail.
- **Two ways to run, equally supported:** any coding agent (via SKILL.md: `potok list`, `potok run --detach`, `potok show`), and pi-tick on a schedule.
- **Layer 1, `potok agent`:** one agent call with correct success detection, JSON Schema output and one tool-less re-ask, a saved transcript and a full process-tree kill. Its adapters and process helpers now come from the shared package `@gscode1/agent-adapters`, which pi-projects and pi-tick are to use too.
- **Layer 2, the runner:** steps in file order or side by side (`depends_on`), `if`, `verify` loops, attempts, run state outside the repo, a lock, `log` and `show`.
- **After v1:** parallel steps (`depends_on`) and `isolate: worktree` in v1.1, and `potok resume`, all done; then more adapters.
- **Not Dagu:** its agent steps only build a command line and trust the exit code, so it would still need layer 1, plus a much larger tool around it.
- **Version 1 ships as:** the npm package `@gscode1/potok` (command `potok`) and a SKILL.md. No scheduler, daemon, database or Pi extension; the Pi extension comes later as `pi-potok`.

## Decision: build, not adopt

No existing tool handles agent CLIs correctly, and the closest one, Dagu, would still need layer 1. Two Fable reviews and three Opus reviews on 2026-12-07 led here; the Dagu points below were checked in its source (HEAD 44d1316).

| Option | What it offers | Why not |
| --- | --- | --- |
| [Dagu](https://github.com/dagucloud/dagu) (4.8k★, GPLv3, Go) | `dagu start` without a server, `depends`, `repeat_policy`, `dagu retry`, `output_schema`, `validate` | CLI agent steps are an argument table (`provider.go`): success is the exit code, so a pi model error counts as success. Its other harness path needs agents that speak the ACP protocol. `output_schema` needs bare JSON on stdout. Timeout kills one process group, so agents' Bash children survive. No agy. About 255 Go packages for one developer to depend on |
| [Archon](https://github.com/coleam00/archon) (24k★) | YAML DAG, loops, resume | Claude, Codex and Pi only; SQLite; creates its own worktrees, which clashes with pi-tick |
| [pi-taskflow](https://github.com/heggria/taskflow) (81★) | DAG with 12 phase types, many agents | About 122k lines; rejected as over-engineered |
| Pi workflow packages ([pi-subagents](https://github.com/nicobailon/pi-subagents), [pi-extensible-workflows](https://github.com/vekexasia/pi-extensible-workflows)) | JS-scripted workflows | Pi only; schedules last only while a Pi session is open |
| [agent-workflow-sdk](https://github.com/dankosorkin/agent-workflow-sdk) (0★) | Python graph, checkpoints | No shell steps in its declarative format, no CLI to run a workflow |
| **potok (chosen)** | Exactly the needed parts, pi-projects adapters | About 2,000 lines to write and maintain |

What would reopen the question: needing a web UI, approvals or many hosts; the runner passing about 2,000 lines; or resume and parallel steps proving hard to get right. Dagu's runner could then be used with `potok agent` as a custom harness, and layer 1 carries over unchanged. With the opencode adapter, potok has reached about 2,000 lines; the operator decides whether that reopens it.

## Architecture

pi-tick and any agent start the runner; the runner runs shell steps itself and every agent step through `potok agent`, and writes all state to one run folder.

## Layer 1: potok agent

`potok agent` runs one headless agent call and reports honestly whether it worked. The runner uses it for every agent step, and anyone can call it directly.

```
potok agent --agent claude|pi|codex|agy|opencode --prompt-file fix.md [--schema out.schema.json]
            [--model sonnet] [--thinking low|medium|high] [--cwd .] [--permission edit|read]
            [--timeout 30m] [--idle-timeout 0] [--dir <folder>]
```

- **stdout:** the validated JSON when a schema is given, else the agent's final message (claude: the texts of all its `result` events, as a background task adds a later one). Nothing else is printed there.
- **Exit code:** 0 success, 1 the call failed (error kind in `result.json`), 2 bad usage.
- **Files in `--dir`** (default: a new folder under `~/.local/state/potok/agent/`): `prompt.md`, `out.jsonl` (the agent's full event stream, stdout and stderr), `result.json` (status, error kind, session id, duration, tokens and cost summed over both calls (codex reports a session total, so its re-ask's is taken), cost `null` for an agent that reports none (codex, agy) and a reported 0 kept, `reask`: `null` or `{"ok": …}`, `permission_denied`: the tools the agent was refused, which does not fail the call), `output.json`. A re-ask appends to the same `out.jsonl`.
- **`output.json`:** the validated JSON with a schema; without one, the final message as a JSON string.

### Adapters

The adapters come from `@gscode1/agent-adapters`, pinned exactly, extracted from potok's own at v1. Its `command()` builds the mechanics (event stream, sessions, model, prompt delivery), its `parse()` reads the event stream and its `decide()` picks the outcome from the final event, which potok words as its error kinds. potok's table in `src/agents.ts` holds one entry per agent with the policy (Permissions) as `args` and `env`, the transcript `render` and whether the agent picks its own session id; the schema prompt suffix stays in potok too. The package's repo checks new agent releases' notes against it (its `.potok/agent_releases.yaml`). Success comes from the final event because exit codes lie: pi exits 0 on a model error, and claude can report success with `is_error` set. The prompt goes on stdin (each CLI reads a piped stdin as the prompt; codex with `-`; agy only as one `stream-json` user message, with `-p=` and slash commands off), so `ps` does not show it. claude and pi take the session id potok gives them; codex, agy and opencode pick their own thread, conversation or session id, which `result.json` records and the re-ask resumes. agy's `result.usage` counts the whole conversation, so its tokens are summed from the call's finished `agent_response` steps. opencode has no end event: a turn is complete when its last step event (`step_start`, `tool_use`, `step_finish`, `background_wait`) is a `step_finish` with reason `stop` and opencode then exits 0, because a background shell job can follow that `stop` and keep the turn open; a stream cut off after a `tool-calls` step fails as "ended without a final event", and another reason (`length`, for example) fails and names it. Its tokens and cost come from each `step_finish`.

| Agent | Event stream | Schema enforced by the agent | Session resume | Version |
| --- | --- | --- | --- | --- |
| claude | `-p --output-format stream-json --verbose` | `--json-schema` | `--resume` / `--session-id` | 1 |
| pi | `-p --mode json` | No | `--session-id` | 1 |
| codex | `exec --json` | No (`--output-schema` needs OpenAI-strict schemas: every property required, `additionalProperties: false`) | `exec resume <id>` | 1.x |
| agy | `--input-format stream-json --output-format stream-json -p=` | No (`--json-schema` retries inside agy and can wrap a wrong answer in the schema, which then passes: seen on a re-ask) | `--conversation <id>` | 1.x |
| opencode | `run --standalone --format json` | No | `--session <id> --fork` | 1.x |

### Output check and re-ask

1. Take the agent's own checked value (claude's `structured_output`), else the last final message. claude gets the schema with `--json-schema`; pi, codex, agy and opencode get it appended to the prompt.
2. Parse the message whole, else its last fenced JSON block, and validate it against the schema with ajv (draft 2020-12, `format` not checked, unknown keywords such as `example` allowed), even when the agent enforced the schema itself. A schema file that does not compile, or names another draft in `$schema`, is bad usage (exit 2).
3. On failure, or when claude gives up on its own check (`error_max_structured_output_retries`), resume the same session once with all tools off (claude `--resume <id> --tools ""`, which keeps its `StructuredOutput` tool; pi `--no-tools` with the same `--session-id`; codex `exec resume <thread id>` in its read-only sandbox with the shell tool off; agy `--conversation <id>` with every permission kind denied; opencode `--session <id> --fork` with every tool denied), asking for only the JSON, listing the errors and repeating the schema. The re-ask cannot touch files (codex keeps `apply_patch`, but the sandbox rejects the write; agy's shell, file and URL tools are refused; opencode's denied tools are gone: verified) and runs inside the call's timeout. No re-ask after a signal or once the time is up.
4. Still invalid, the re-ask failed, or the session cannot be resumed (pi only warns and starts a new one; opencode's `--session` alone would create a missing one, so the re-ask forks it, which fails on a missing session): exit with `schema_invalid` and the reason. A re-ask killed or out of time ends `killed` or `timeout`.

### Processes

- The agent runs in its own process group. On macOS, `caffeinate -i -w <pid>` keeps the laptop awake while `potok` runs.
- Timeouts are checked against wall-clock time. `--idle-timeout` (off by default, as in pi-tick; `0` is off) fires with `idle_timeout` when `out.jsonl` stops growing, counted per call, so a re-ask starts its own; most agents are silent during long tool calls such as a test suite, so set it only when needed. claude is not: it writes a `tool_progress` heartbeat every 30 s while a tool runs (seen in 2.1.339), so for claude it catches a silent model, never a hung tool; the step `timeout` ends that.
- On timeout or a signal, `killTree` from `@gscode1/agent-adapters/proc` sends SIGTERM to every process group under the agent, then SIGKILL after 2 s. Agents run Bash tools in their own groups, so a single group kill would miss them. opencode runs `--standalone`, with a private server under it, so its tools and background shell jobs stay in the tree (verified); its shared background service would be out of reach.

### Permissions

New work: pi-projects runs every agent with one fixed full-access set of flags.

- `edit` (default): pi-projects' flags, for example claude `--permission-mode dontAsk` with its tool allowlist, pi's default tools, codex `--dangerously-bypass-approvals-and-sandbox` (its `workspace-write` sandbox blocks a worktree's `.git` and the network), agy `--dangerously-skip-permissions` with `mcp(*)` denied, and opencode `--auto` with its automation tools denied (`automation_*`): opencode's background service runs an automation later, outside the call (verified). claude also denies its subagent and scheduling tools; agy cannot: its deny rules name only the kinds `command`, `read_file`, `write_file`, `read_url`, `execute_url`, `download_url`, `mcp` and `unsandboxed`, so `schedule`, `invoke_subagent`, `define_subagent`, `send_message` and `manage_task` stay (a `manage_task(*)` rule did not stop the tool: verified).
- `read`: only read tools and no shell: claude `--tools Read,Grep,Glob` with hooks off (`--settings '{"disableAllHooks":true}'`), pi `--tools read,grep,find,ls --no-approve` (project-local files ignored), opencode an allowlist, `{"*": "deny", "read": "allow", "glob": "allow", "grep": "allow"}`, with the repo's `opencode.json` and `.opencode/plugins` off (`OPENCODE_CONFIG_PROJECT_DISABLE=1`, which opencode reads before its other name `OPENCODE_DISABLE_PROJECT_CONFIG`; a repo plugin is JS that runs in-process: verified). A deny list would leave opencode's Code Mode `execute`, which reaches automations (a shell command on a schedule), worktree creation and more. codex instead keeps its shell inside its read-only OS sandbox (Seatbelt on macOS, Landlock on Linux; `-c sandbox_mode="read-only"`), with approvals off, a core-only shell environment and web search off: commands run, writes fail. Read mode limits the agent's tools; it is not a sandbox against untrusted repo config, except codex's.
- agy has no `read`: `potok validate` and `potok agent` refuse it. agy runs a repo's `.agents/hooks.json` and the operator's global hooks, which run shell commands, even with every tool denied (verified), and no setting turns them off.
- codex always runs with `--ignore-user-config` and with hooks, plugins and apps off. That drops the operator's `config.toml`: MCP servers, a custom `model_provider` (the login stays) and project trust, so a project `.codex/config.toml` never loads (verified).
- opencode's permissions go in `OPENCODE_CONFIG_CONTENT`, and `OPENCODE_CONFIG_DIR` points at an empty folder in the call's `--dir`, which replaces the operator's global config folder (MCP servers, plugins, providers; the login stays), as codex's `--ignore-user-config` does (verified). Inherited `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG_DIR` and `OPENCODE_PERMISSION` are dropped, so they cannot add to or override these.

Agents are not sandboxed, except codex in read mode; agy hooks run in every call, the re-ask included; scheduled jobs run in a pi-tick worktree.

## Layer 2: the runner

A workflow is one YAML file, by convention `.potok/<name>.yaml` in the repo (or in `~/.potok/` for the user's own, run by path against the repo or folder it is run in), holding steps that are each a shell command or an agent call. Steps run one after another, in file order, unless `depends_on` lets them run side by side. Values move through files and environment variables, never pasted into a shell command.

### Example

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
    prompt_file: prompts/fix.md   # may use {{inputs.target}} and {{steps.test.dir}}/test.log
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

On a green night `fix` and `report` are skipped and the run is `ok`. Worst case: 10m + 3 × (20m agent + 20m verify) + 1m = 131m.

### Workflow fields

- `name` (required, `[a-z0-9_]+`): identifies the workflow for its lock and run history.
- `description`: one line, shown by `potok list` so an agent can pick the right workflow.
- `inputs`: names `[a-z0-9_]+`, each with `default` or `required: true`. Values are strings, given as `potok run <file> --input target=api`.

### Step fields

| Field | Meaning |
| --- | --- |
| `id` | `[a-z0-9_]+`, unique |
| `run` | Shell command (`/bin/sh -c`). Never templated. Use `run: \|` for multi-line commands or ones containing `: `, which plain YAML rejects |
| `agent` + `prompt` or `prompt_file` | Runs `potok agent`. Only prompts are templated; paths are relative to the workflow file |
| `model`, `thinking`, `cwd`, `permission` | Passed to `potok agent`; `thinking` (`low`, `medium`, `high`) is the reasoning effort, which the package maps to each agent's flag (claude and agy `--effort`, codex `model_reasoning_effort`, pi `--thinking`, opencode a variant of `model`, so only with one: `thinking` without `model` is refused, here and by `potok agent`); `cwd` is relative to the repo root, which is the default, or for an isolated step to its worktree |
| `output_schema` | JSON Schema for the output. Agent steps pass it to `potok agent`; a shell step's output is checked against it after the run (`schema_invalid`, no re-ask) |
| `verify` | Agent steps: a shell check run after each attempt, in the step's `cwd`, with the step's `timeout`, after an attempt whose agent call succeeded. A non-zero exit or a timeout is a failed attempt (`verify_failed`) |
| `attempts` | Total runs of the step, default 1. Each attempt is a fresh session with its own `attempt-<n>/` folder. From attempt 2 the prompt ends with a fixed section "Previous attempt failed" holding the error and the last 4 KB of verify output. No further attempt after `killed`, `spawn_error` or `internal`. Use more than 1 on editing steps only with `verify`, and never on steps that post or publish |
| `depends_on` | The steps above this one that it waits for; default all of them, `[]` none. See Parallel steps |
| `if` | One comparison, `<ref> == <value>` or `!=`. `<ref>` is `inputs.<name>`, `steps.<id>.status` or `steps.<id>.output.<field>` for a step this one depends on, directly or through another. Compared as text; JSON values as their JSON text (`true`, `3`). One pair of quotes around the value is dropped, so `== ""` compares with empty text |
| `timeout` | Per attempt, like `20m`; default 30m |
| `idle_timeout` | Agent steps only; default off |
| `continue_on_error` | Later steps still run when this one fails |
| `isolate` | `worktree`: the step runs in its own git worktree. See Parallel steps |

### Passing values

- Each step gets a folder, `$POTOK_STEP_DIR`, and the run a folder, `$POTOK_RUN_DIR`. Shell steps write files there for later steps.
- Every step has an `output.json` in its folder:
  - an agent step: as in Layer 1 (validated JSON, or the final message as a JSON string);
  - a shell step: the JSON it wrote to `$POTOK_OUTPUT`, or `null` if it wrote nothing;
  - a skipped or failed step: `null`. Steps not started because of a failure get no folder, only an event.
- Shell steps read the steps they depend on, directly or through another, through `POTOK_INPUT_<NAME>`, `POTOK_STEP_<ID>_STATUS`, `POTOK_STEP_<ID>_OUTPUT` (path to `output.json`) and `POTOK_STEP_<ID>_DIR`, usually with `jq`.
- Every step inherits `potok`'s environment, so tokens such as `GH_TOKEN` come from there. The environment is never written to disk. Not inherited: git's repository variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the others agents drop too), which a git hook sets and which potok's own git calls ignore as well, and an outer run's `POTOK_RUN_DIR`, `POTOK_OUTPUT`, `POTOK_INPUT_*` and `POTOK_STEP_*`, so a step can start a run of its own.
- Prompts use `{{inputs.x}}`, `{{steps.<id>.output}}`, `{{steps.<id>.output.<field>}}` and `{{steps.<id>.dir}}`. Objects and arrays render as JSON; values of skipped or failed steps render empty.
- Only `{{inputs.…}}` and `{{steps.…}}` are templates; other braces, like Go's `{{ .Foo }}` or Jinja's `{{ name }}`, stay as written. Output field names may use letters of either case, digits, `_` and `-` (`{{steps.pr.output.prUrl}}`).
- `potok validate` checks every reference: the step exists and this one depends on it, directly or through another, and, if it has an `output_schema`, declares the field there. A field of an agent step without one is an error, as its output is text. `{{inputs.…}}` or `{{steps.…}}` in `run` or `verify` is an error naming the variable to use, as shell text is never templated. Unknown fields in the file are errors.

### Status rules

- A step ends `ok`, `failed` or `skipped`.
- A step whose `if` is false is skipped. A comparison on `status` works on any step (`steps.fix.status == skipped`); one on a value that is missing (the output of a skipped or failed step, or a field the output lacks) is false, for `!=` as for `==`. Use `.status` for skipped or failed steps.
- After a failed step no further step or attempt starts, steps already running finish, steps not started are skipped, and the run is `failed`, unless the step has `continue_on_error`: then later steps run and the run ends `ok_with_errors`.

### Parallel steps (v1.1)

A step without `depends_on` waits for all steps above it, so v1 files keep working. `depends_on: [a, b]` waits only for those steps, which must be above it, so cycles cannot happen; `depends_on: []` starts at once. Up to 4 steps run at a time; ready steps start in file order. A step runs once each dependency is `ok`, `skipped`, or failed with `continue_on_error`. The motivating workflow is `pr_review`: two 20-minute reviews run side by side after the diff.

- **Values only from dependencies.** `if`, prompt references and `POTOK_STEP_<ID>_*` variables are only for steps this one depends on, directly or through another; any other step may or may not have ended, so its value would depend on timing. `potok validate` checks references and the `$POTOK_STEP_<ID>_*` names written in `run` and `verify`; shell steps do not get the other variables.
- **Failure drains.** After a failure without `continue_on_error`, no further step starts and no running step starts another attempt; running steps finish and keep their end events and outputs, and steps not started are skipped. The run fails at the first step that failed, named in `run_end`'s `step`. On a signal every running step ends `killed`; the run then fails at a failure already recorded, else at the first running step in file order.
- **Worst case.** `potok validate` prints `L + (W − L) / 4`, with `W` the sum of all step costs (a step's timeout × attempts, twice with verify) and `L` the costliest chain of dependencies: Graham's bound for greedy scheduling on 4 slots. For serial files it is the plain sum. With branches it can overestimate (`pr_review`: 30m, truly 25m), the safe side for pi-tick's `--timeout-ms`.
- **One checkout.** Steps running side by side share it, so `potok validate` warns for each pair that can (each a shell step or an agent with `permission: edit`, neither isolated): `steps a and b run side by side in one checkout and both can edit it`.
- `potok show` lists steps in the order they started; steps skipped after a failure come last.

**`isolate: worktree`** gives a step its own checkout. The motivating workflow is `two_fixes`: two agents try competing fixes side by side and a third picks one.

- **Where and from what.** Before the step's first attempt potok runs `git worktree add --detach <step dir>/wt <head>` with hooks off (a repository's post-checkout hook, such as git-lfs's, would fail the step), with `head` the HEAD of the run or resume that started the step (its `run_start` or `run_resume`): the commit checked out where potok was started, a pi-tick worktree's detached HEAD included. Uncommitted, untracked and ignored files (`node_modules`, `.env`, build output) and submodules are not in it, so the step installs its own dependencies. The step, its agent and its verify run there; `cwd` is relative to the worktree. All attempts use the same worktree, as non-isolated attempts share the checkout. If `git worktree add` fails, the step fails `internal` and is not retried.
- **Commits.** Each attempt's `step_end` records `commit`, the worktree's HEAD (`null` if it cannot be read); equal to the `head` it started at means the step did not commit. Combining the work is a later step's job in the same run, a shell `git merge` or an agent step that compares `{{steps.<id>.dir}}/wt`; potok never merges. Commits made only in a worktree that is then removed are unreachable and later garbage-collected. A branch created in a worktree stays in the repo.
- **Removal.** When a run ends `ok` or `ok_with_errors`, potok removes the worktrees of steps that ended `ok` (`git worktree remove --force`), after the summary line and while it still holds the lock, so a rerun right after the summary may be `busy` for a moment. Removal is best effort and silent: a failure (for example a process the step left behind still writing in `wt/`) changes neither the exit code nor the summary. A failed run, killed ones included, keeps all its worktrees for diagnosis, and so does a failed step; a lost run's are never touched. Kept worktrees and their `.git/worktrees` entries stay until `git worktree remove --force <path>`, or until the run folder is deleted and `git worktree prune` runs: a nightly job that keeps failing adds one per night. `potok show` names each kept worktree of a step that did not end ok.
- **Not a sandbox.** An editing agent in a worktree can still write outside it.

## Reliability

Every way a run can end leaves a record and a summary line, and no run is silently lost or doubled.

| Situation | What potok does |
| --- | --- |
| Runner killed (pi-tick timeout or `pi-tick kill`, Ctrl+C, a closed terminal, an agent stopping it) | On SIGTERM, SIGINT or SIGHUP it first writes the run end event and the summary line, then kills all step trees with a 2 s grace and writes `null` as each killed step's `output.json`. pi-tick sends SIGKILL after a grace: the job's `--kill-grace-ms` on its own timeouts, `pi-tick kill --grace-ms` on a kill, each 5 s by default. potok jobs set `--kill-grace-ms 15000` and are killed with `pi-tick kill <id> --grace-ms 15000` |
| Runner dies without warning (crash, OOM, SIGKILL) | The run start event holds the runner's pid and start time, and each step start event holds the pid and start time of the step's process (`potok agent` or `/bin/sh`). `potok show` and `potok log` mark a run as `lost` when its runner is gone and it has no end event. A lost run's running steps survive until the next run of that workflow or a resume of that run: a run taking over the stale lock finds the lost run from the lock's run id, a resume takes the run it resumes, and either kills the tree of every step or verify started without an end event, only if its recorded start time matches, so a reused pid is never killed |
| Unexpected error in potok itself | Caught at the top: error kind `internal`, also for a failing `git worktree add`; an agent missing from `PATH` is `spawn_error` |
| Same workflow started twice | A `lock` file per workflow, holding pid, start time and run id, written to a temp file and hard-linked into place, so it appears whole and only once. The second run exits 75 with `busy` in its summary. Taking over a stale lock goes through an exclusive `lock.taking` file, as pi-projects' coordinator does, so two starters cannot both take it |
| Agent hangs | Step `timeout` per attempt (default 30m), on wall-clock time; `killTree` ends it. `idle_timeout` is off unless set |
| Laptop sleeps | `caffeinate -i -w <potok pid>` for the whole run on macOS; deadlines use wall-clock time, so sleep counts |
| Half-written files | `output.json` and state files are written to a temp file and renamed. A step is `ok` only if its end event says so. Each event is one appended line, and readers skip lines that do not parse (a write cut off by a crash). Only `potok resume` appends to a run whose runner died, after killing its orphans |

### Reruns

`potok run` starts from the start, and pi-tick does that on its next fire. `potok resume <run-id> [--detach]` continues a `failed`, `ok_with_errors` or `lost` run under the same run id, appending to its `events.jsonl`, and keeps the ok steps the failure did not feed. It is for causes that outlast a run and need a person in between: an expired token, a bug in a later step fixed by a commit, a rate limit lasting hours, a runner killed at its last step by pi-tick's timeout or lost to sleep. A blip that passes within minutes is what `attempts` are for.

- **Refusals** (exit 2, nothing appended): an unknown run id or a run of another repository or folder; a run that ended `ok`; a run recorded before resume existed. A workflow file whose bytes differ from the run's (`run_start.file_hash`, a SHA-256), found by its path relative to the repo root in the current checkout, or by its recorded absolute path if it lies outside the repo: `<file> changed since run <id>; run it from the start`. Prompt files are read again. A `HEAD` that does not contain the run's last recorded HEAD (`git merge-base --is-ancestor`): the `head` of the run's last `run_end`, if its latest session ended, else that of its last `run_start` or `run_resume`. Kept steps may have committed in the checkout, so a commit on top, such as the `tick/<job>/<run>` branch, is fine and a reset is not. Inputs come from `run_start`; `--input` is bad usage. A run of the workflow in progress is `busy` (75).
- **Order.** Take the workflow's lock, kill the run's orphans as for a lost run, then read the events and decide. `--detach` runs the same checks before it starts the runner, so it prints the reason it refuses, and prints `potok: <name> resumed run <id>` once the `run_resume` is written.
- **Kept steps.** A step is kept if its last `step_end` is `ok`, or skipped by its `if`, and comes after its last `step_start` and after the last `run_resume` that listed it to rerun. An ok step whose `output.json` is gone is not kept, nor an isolated one whose `wt/` is gone (an `ok_with_errors` run removed it). Kept steps keep their values, and `if` skips stay skipped.
- **Rerun steps.** Every other step (failed, killed, lost, skipped after a failure, not started), and every step that depends on one of them, directly or through another; in a serial file the first such step and all after it. Attempts are numbered on from the highest recorded, ended or not, with a fresh budget (`attempt 3/4`); the first resumed attempt gets the plain prompt. A step reuses its folder. An isolated step gets a fresh worktree at the resume's HEAD, so a fix committed since reaches it: potok removes the old one (a failure ignored), deletes `wt/` and runs `git worktree prune` first; the old commit stays in its `step_end`. A kept isolated step's worktree is reused and removed after an ok resume.
- **Lines first.** One per rerun step that started before, is not isolated and can edit: `potok: <name> <id> may have left half-done changes in <checkout>`. If kept steps ran in another checkout (a removed pi-tick worktree): `run <id> ran in <path>; uncommitted changes of its kept steps are not in this checkout`. potok only reports them.
- **Events and status.** A `run_resume` begins a new session and a second `run_end` ends it. Status, the runner's pid for liveness, and lost detection use only the events after the last `run_start` or `run_resume`. `log` and `show` time the whole run, gaps included; the summary line times only the resume and counts kept steps: `potok: fix_tests ok in 2m · 1 ran, 0 skipped, 2 kept · run <id>`. Exit codes are those of `potok run`.

### Run state

State lives outside the repo, so it is never committed and survives pi-tick removing its worktree:

```
~/.local/state/potok/<repo>-<hash>/<name>/<run-id>/
```

- `<repo>` is the main checkout's folder name and `<hash>` the first 6 hex characters of a SHA-256 of its path, both from `git rev-parse --path-format=absolute --git-common-dir`. This gives the same answer inside a pi-tick worktree, and two repos named `app` stay apart. Outside a git repository the current folder takes the repo's place: steps run there, `<repo>-<hash>` comes from its path, and the recorded `head` is null, so resume skips its HEAD check. A workflow with an `isolate: worktree` step is refused there (exit 2). Only git's own "not a git repository (or any of the parent directories)", or git missing, with no `.git` in the folder or above means a plain folder; any other git error (a broken `.git`, dubious ownership, git missing in a repository) exits 2, so a repo never gets a second key, lock and history. A subfolder is a folder of its own, and a home folder that is a git repo makes every folder under it part of that repo.
- `<run-id>` is `YYYYMMDD-HHMMSS-xxxx` in local time with 4 random hex characters. `potok show <run-id>` finds a run by its id alone.
- Folders are created with mode 0700. Runs are never pruned in v1.

### Secrets

v1 has no secret inputs. Secrets reach steps through `potok`'s own environment, which every step inherits and which is never written to disk. Transcripts can still contain whatever an agent printed, so the run folders stay private.

## Observability

A failed run is understood from its summary line, on the phone or in an agent's chat, and fully diagnosed with `potok show`. Everything is plain files in the run folder; there is no service.

### Run folder

```
~/.local/state/potok/<repo>-<hash>/<name>/<run-id>/
  events.jsonl            # the only record; status is derived from it
  steps/<nn>-<id>/        # 01-test, 02-fix: file order
    cmd | prompt.md       # what ran, after templating
    schema.json           # an agent step's output_schema, for potok agent --schema
    output.json           # the step's output
    wt/                   # an isolated step's worktree, removed after an ok run
    attempt-<n>/
      out.jsonl | out.log # agent event stream, or shell stdout and stderr
      result.json         # status, error kind, duration, tokens, cost
      verify.log          # verify output
      agent.log           # potok agent's own stdout and stderr, for an agent step
      prompt.md, output.json  # agent attempts: potok agent's --dir; a shell step's $POTOK_OUTPUT
```

The workflow's `lock` sits one level up, in `<name>/`.

### Events

Each line of `events.jsonl` is `{"v": 1, "t": "<ISO time>", "type": ..., ...}`:

| Type | Fields |
| --- | --- |
| `run_start` | `workflow`, `file`, `file_hash` (SHA-256 of the file), `inputs`, `repo`, `cwd`, `head`, `pid`, `pid_start`, `potok_version` |
| `run_resume` | `repo`, `cwd`, `head`, `pid`, `pid_start`, `potok_version`, `rerun` (the step ids it reruns) |
| `step_start` | `step`, `attempt`, `pid`, `pid_start`, and `agent`, `model` and `thinking` (those given) for agent steps |
| `verify_start` | `step`, `attempt`, `pid`, `pid_start` |
| `verify` | `step`, `attempt`, `exit`, `ms` |
| `reask` | `step`, `attempt`, `ok` |
| `step_end` | `step`, `attempt`, `status`, `error`, `message`, `ms`, `tokens`, `cost`, and `commit` for isolated steps; one per attempt, the last decides; a skipped step has attempt 0 |
| `run_end` | `status`, `error`, `step` (the step that failed the run, else `null`), `summary`, `head` (the checkout's HEAD at the end) |

Error kinds: `exit_code`, `verify_failed`, `schema_invalid`, `timeout`, `idle_timeout`, `agent_error`, `killed`, `spawn_error`, `internal`. A run without a `run_end` after its last `run_start` or `run_resume`, whose runner is gone, shows as `lost`, and so do its unfinished steps; its duration ends at its last event.

### Summary line

`potok run` prints only progress lines (the run id first, then one line per attempt or skipped step) and, last, one summary line, then exits through `process.exitCode` so the line is not cut off on a pipe. Step output never reaches `potok`'s stdout, so the summary stays last. pi-tick stores it as the run summary. Costs under half a cent show as `<$0.01`, here and in `log` and `show`. A run's cost covers only agents that report one (claude, pi, opencode; not codex or agy).

```
potok: fix_tests ok in 4m12s · 1 ran, 2 skipped · $0.42 · run 20261207-030000-ab12
potok: fix_tests failed at fix (verify_failed) attempt 3/3 after 1h52m: 2 tests still fail in api.test.ts · run 20261207-030000-ab12
potok: fix_tests busy: run 20261207-030000-ab12 still running
```

### Commands

| Command | Does | Exit code |
| --- | --- | --- |
| `potok list` | Workflows in the repo's (or folder's) `.potok/`, then in `~/.potok/`, with their description and last run status here; a user workflow with the name of a repo one shares its lock and history | 0 |
| `potok validate <file>` | Errors, warnings, and the worst-case duration (timeouts × attempts, verify included; bounded for 4 slots with parallel steps) | 0 valid, 2 invalid |
| `potok skill show` | Prints the installed `skills/potok/SKILL.md` | 0 |
| `potok run <file> [--input k=v] [--dry-run] [--detach]` | Runs the workflow; `--dry-run` prints the steps (with `after a, b` for an explicit `depends_on`) and rendered prompts, with values of earlier steps shown as `<steps.x.output>`, and touches no state; `--detach` starts it in the background, prints the run id and returns | 0 `ok` or `ok_with_errors`, 1 `failed`, 2 invalid, 75 busy |
| `potok resume <run-id> [--detach]` | Continues a failed, `ok_with_errors` or lost run under the same id: reruns its failed steps and what depends on them (see Reruns) | as `run`; 2 also when refused |
| `potok log [name]` | Run history of this repo, newest first: run id, workflow, status, duration, cost, failed step. Failed runs: `potok log \| grep failed` | 0 |
| `potok show [run-id] [--step <id>] [--json]` | Without a run id, the newest run of this repo (or folder), the first row of `potok log`. Run status (including `running` and `lost`), the run's inputs, step table with attempts, duration, tokens and cost, then the error and output tail of the step that failed the run; `--step` renders that step's transcript as text, attempt by attempt; `--json` gives the run status, inputs, steps and run folder | 0, 2 for an unknown run id or no runs here |
| `potok agent ...` | One agent call (Layer 1) | 0, 1, 2 |

`--detach` validates the workflow, starts the runner in its own session with no output, and prints `potok: <name> started run <run-id>` once the run start event is written, or the busy line (exit 75). It passes the id to the runner with an internal `--run-id` flag. `--detach` exists for agents: their shell tools usually time out after a few minutes (Claude Code's Bash after at most 10), so an agent starts longer runs detached and checks `potok show <run-id> --json`.

The transcript is plain text: the agent's text and its tool calls (name and first text argument), from a `render` function in each agent's entry of potok's table, after pi-projects' `src/view.ts` (which itself depends on pi-tui). Shell steps show their output. Transcripts, messages and outputs come from agents and untrusted repos, so `list`, `log`, `show`, the summary line and `validate` and `run` errors print control characters other than newline and tab as `\xNN`; `--json` escapes them as `\uNNNN`, U+007F to U+009F included.

From the phone: a sample `--on-complete` script ships with the skill (`skills/potok/examples/notify-ntfy.sh`) and pushes the summary line of a failed job to ntfy with `curl`. For details, run `potok show` in a Rex pane.

## Integration

Agents and pi-tick start workflows the same way, through the `potok` CLI.

### From any coding agent

A SKILL.md teaches the format and two tasks; a one-line pointer in AGENTS.md covers agents without skill support. `skills/potok/` holds SKILL.md and `examples/`, the skill folder alone, so `npx skills add gscode1/potok` copies just that and a pi package install finds it in `skills/`. Installing it is the user's choice (README); `potok skill show` prints it.

- **"Create a workflow that …":** write `.potok/<name>.yaml` with a `description`, run `potok validate` and `potok run --dry-run`, then one real run.
- **"Run the fix_tests workflow" (now or from time to time):** `potok list` to find it, `potok run .potok/<name>.yaml --detach`, then `potok show <run-id> --json` until it ends, and reply with the summary line. On `busy`, report the run already in progress.

The SKILL also carries the example workflows and the YAML trap (`run: |`).

### From pi-tick

```
pi-tick add nightly-fix --agent command --prompt "exec potok run .potok/fix_tests.yaml" \
  --cwd ~/code/myapp --isolate worktree --base main --kind daily --time 03:00 \
  --setup 'npm ci' --timeout-ms 9000000 --kill-grace-ms 15000 --on-complete "NTFY_TOPIC=<topic> <skill folder>/examples/notify-ntfy.sh" --enabled
```

- pi-tick does the schedule, `--when` guard, worktree and `--on-complete`, and keeps `potok`'s last line as the run summary and its exit code as success.
- pi-tick never retries a command job once it has started, so `potok` owns attempts.
- The workflow file must be committed on the local `--base` branch, because the worktree is a fresh checkout of it; pi-tick does not fetch. `--setup` installs dependencies in that checkout.
- `--timeout-ms` must be above the worst case from `potok validate` (131m for the example, so 150m here), and `--kill-grace-ms` 15000 leaves `potok` time to write its end event when pi-tick's timeout fires. `pi-tick kill` ignores that setting and uses its own `--grace-ms` (default 5000), so pass `--grace-ms 15000` there too.
- pi-tick runs the prompt with `/bin/sh -c` and signals only that process group, so the prompt is one command started with `exec`: `potok` then is the signalled process instead of a child of the shell.

### Later

- **Shared agent module:** done for potok: `@gscode1/agent-adapters` (repo `gscode1/agent-adapters`, its `docs/design.md`) holds the parsers, outcome precedence, process helpers and the mechanics argv and env (stream format, sessions, `--fork`, prompt on stdin); the policy argv and env (permissions, tool lists, config, hooks) stay in potok, as they differ per tool (its design §8 item 3). pi-projects and pi-tick migrate next.
- **Pi extension `pi-potok`:** a `workflow_run` tool, `/potok` command and live view.
- **Rex:** remote hosts follow pi-projects Rex mode: the host runs `potok` with its own state, and the local side calls `rex -S <host> run --wait --keep-open -s <session> -- potok <op>`, pushes the workflow with `rex cp` and pulls the run folder back. Plain-file state and a CLI for every operation keep this cheap.

## Scope, risks and next steps

### Version 1

| In | Out |
| --- | --- |
| `potok agent` with claude and pi adapters (codex, agy and opencode in 1.x) | Other agents |
| Shell and agent steps in order, `if`, `verify`, `attempts`, `continue_on_error` | Parallel steps (v1.1), loops beyond `verify`, approval gates, cost budgets, an expression language |
| Run state, lock, lost detection, resume | Secret inputs, run pruning |
| `list`, `validate`, `skill show`, `run [--dry-run] [--detach]`, `resume [--detach]`, `log`, `show` | `show -f`, scheduler, daemon, database, web UI, MCP server, Pi extension (`pi-potok`), remote hosts |
| npm package `@gscode1/potok`, SKILL.md with example workflows, sample ntfy `--on-complete` script |  |

Size: about 1,750 lines, tests not counted (raised from 1,500 to 1,600 by the operator on 2026-12-07 for the bug-hunt fixes, then raised to about 1,700 by the operator on 2026-12-07 for v1.1, then raised to about 1,850 by the operator on 2026-12-07 for resume and the codex, agy and opencode adapters, then raised to about 1,950 by the operator on 2026-12-07 for all three adapters, then raised to about 2,000 by the operator on 2026-12-07 for resume and the codex, agy and opencode adapters, then lowered to about 1,700 on 2026-12-07 when the adapters moved to `@gscode1/agent-adapters`: 1,982 lines before, 1,691 after; the pinned package does not count; then raised to about 1,750 by the operator on 2026-12-08 for runs outside git and `~/.potok/`). `potok agent` was built from 383 lines of pi-projects code (`agents.ts` 251, `proc.ts` 132) that need adapting: `agents.ts` imports pi-projects types, and `runWatch` and part of `agentEnv` in `proc.ts` are pi-projects-specific. `caffeinate` comes from `pp-run.ts`.

### Risks

| Risk | Mitigation |
| --- | --- |
| Success detection, re-ask or tree kill fail under launchd in a pi-tick worktree (PATH, login, detached HEAD) | Next step 1 tests exactly this before the runner exists |
| The runner grows into another taskflow | Cap at about 1,750 lines; every new field needs a real workflow that cannot be written without it |
| Agent CLIs change their output | Adapters decide success from the final event and are tested against recorded streams; the shared package fixes it once for all tools, against its recorded corpus |
| `potok` or agents not on `PATH` under launchd | `spawn_error` in the summary; `pi-tick doctor` does not check that `potok` is on `PATH`, so step 1 covers it |
| A detached run dies with its agent's session | It is a separate process group and outlives the agent's shell; `potok show` reports `lost` if it dies |

### Next steps

- [x] Spike: `potok agent` with claude only, scheduled as a pi-tick command job; let it fail once and `pi-tick kill` it once mid-run
- [x] `potok agent` complete: claude and pi, schema check, tool-less re-ask, transcript, `killTree`, tests on recorded streams
- [x] Runner: steps in order, values, `if`, `verify`, attempts, run state, lock, lost detection, summary line, `list`, `validate`, `run --detach`, `show`, `log`
- [x] SKILL.md, with the example workflows in `skills/potok/examples/` as test cases
- [x] Real use: one nightly workflow through pi-tick and one started by an agent, each failing once and diagnosed from the summary
- [x] v1.1: `depends_on` and parallel steps
- [x] v1.1: `isolate: worktree`
- [x] `potok resume`
- [x] codex adapter
- [x] agy adapter
- [x] opencode adapter
- [x] Extract the shared agent module (`@gscode1/agent-adapters` 0.1.0)

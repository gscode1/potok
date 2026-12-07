---
name: wf
description: Write, validate, run and diagnose wf workflows (YAML files of shell and agent steps). Use when asked to automate a multi-step job that mixes shell commands and coding-agent calls, or to debug a failed wf run.
---

# wf workflows

A workflow is one YAML file (convention: `.wf/<name>.yaml`, committed). Steps are shell
commands or agent calls. Steps run in file order unless `depends_on` says otherwise.

## Commands

```
wf validate <file>              # always run after editing; checks refs, prints worst-case duration
wf run <file> [--dry-run]       # Q: how inputs are passed is not in the design (assume --input k=v)
wf log [workflow] [--failed]    # run history
wf show <run-id> [--step <id> [-f]] [--json]
wf resume <run-id>              # reruns steps that are not ok; never reruns ok steps
```

`wf run` prints progress and one final summary line. Step output never goes to stdout.

## File shape

```yaml
name: fix_tests                 # Q: required? defaults to file name?
inputs:
  target: { default: "src" }
  token:  { required: true, secret: true }
steps:
  - id: test                    # [a-z0-9_]+, unique
    run: npm test > "$WF_STEP_DIR/test.log" 2>&1
    continue_on_error: true
  - id: fix
    if: steps.test.status == failed
    agent: claude               # v1: claude | pi
    prompt_file: prompts/fix.md # relative to the workflow file
    output_schema: { type: object, required: [summary], properties: { summary: { type: string } } }
    verify: npm test
    attempts: 3
```

## Step fields

| Field | Use |
|---|---|
| `run` | `/bin/sh -c` command. Never templated: read values from env vars |
| `agent` + `prompt`/`prompt_file` | Agent call via `wf agent`. Only prompts are templated |
| `model`, `cwd`, `permission` | `permission: edit` (default) or `read`. `cwd` defaults to repo root |
| `output_schema` | JSON Schema; agent output is validated, re-asked once, else `schema_invalid` |
| `verify` | Agent steps only: shell check after the agent; failure = failed attempt, output fed to next attempt |
| `attempts` | Total runs, default 1. >1 on editing steps only together with `verify` |
| `if` | Exactly one comparison: `steps.<id>.status` or `steps.<id>.output.<field>` `==`/`!=` value, as strings |
| `depends_on` | Omitted = wait for all steps above. `[a, b]` = only those. `[]` = start now. Max 4 in parallel |
| `timeout`, `idle_timeout` | e.g. `30m`; defaults 30m / 10m |
| `continue_on_error` | Later steps still run if this one fails; run ends `ok_with_errors` |

## Passing values

- Every step: `$WF_STEP_DIR` (its folder), `$WF_RUN_DIR` (run folder).
- Shell steps read: `$WF_INPUT_<NAME>`, `$WF_STEP_<ID>_STATUS`, `$WF_STEP_<ID>_OUTPUT`
  (path to output.json), `$WF_STEP_<ID>_DIR`. Use `jq`. Names are upper-cased.
- A shell step produces output by writing JSON to `$WF_OUTPUT` (validated if `output_schema`).
- An agent step's output is its validated JSON (with `output_schema`).
  Q: without a schema, is output.json the final message as a JSON string?
- Prompts: `{{inputs.x}}`, `{{steps.<id>.output}}`, `{{steps.<id>.output.<field>}}`,
  `{{steps.<id>.dir}}`. Objects/arrays render as JSON.
- Never paste values into shell commands; that is why `run` is not templated.

## Status rules

- Step: `ok`, `failed`, `skipped` (its `if` was false), `lost` (runner died).
- A failed step without `continue_on_error` stops new steps from starting.
- `if` on a skipped step's value is false; a skipped step's template values are empty.
  Shell steps must handle a missing `$WF_STEP_<ID>_OUTPUT` file themselves.
- Run: `ok`, `ok_with_errors`, `failed`.

## Rules of thumb

1. Run `wf validate` before `wf run`. Fix every reference error.
2. Use `permission: read` for review/analysis agents.
3. Parallel agent steps share one checkout: at most one may have `permission: edit`.
4. Give agent steps an `output_schema` whenever a later step consumes the result.
5. Prefer a shell step with `jq` over an agent step for merging/formatting JSON.
6. Secrets: mark inputs `secret: true`; transcripts may still contain them.
7. `if` cannot read inputs or combine conditions. Branch on an input by adding a
   shell "gate" step that writes it to `$WF_OUTPUT`, then `if: steps.gate.output.x == y`.
8. Write `run:` and `prompt:` as block scalars (`|`): jq/JSON with `: ` breaks plain YAML.
9. Scheduled via pi-tick: the workflow must be committed on the base branch and
   pi-tick `--timeout-ms` must exceed the worst case printed by `wf validate`.

## Diagnosing a failed run

1. `wf log --failed` to find the run id.
2. `wf show <run-id>`: step table, failing step error kind and output tail.
3. `wf show <run-id> --step <id>`: full transcript, verify output.
4. Fix the cause, then `wf resume <run-id>` (refuses if HEAD differs from the run).

Error kinds: exit_code, verify_failed, schema_invalid, timeout, idle_timeout,
agent_error, killed, lost, spawn_error, template_error, internal.

Run folder: `~/.local/state/wf/<repo>/<workflow>/<run-id>/` with `events.jsonl` and
`steps/<n>-<id>/{cmd|prompt.md, out.jsonl, result.json, output.json, verify-<n>.log}`.

## Examples

See `examples/`: nightly_fix_tests.yaml, pr_review.yaml, release_notes.yaml, triage_issue.yaml.

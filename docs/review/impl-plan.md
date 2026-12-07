# wf implementation plan (implementer's view)

## Modules (src/, Node 24, TS via type stripping; deps: yaml, ajv)
| File | Responsibility | ~Lines |
|---|---|---|
| adapters/claude.ts, adapters/pi.ts | argv (edit/read), parse; "// from pi-projects" | 140 |
| proc.ts | killTree, treeGroups, isSameProcess, agentEnv, spawnGroup + caffeinate, wall-clock + idle timers | 150 |
| agent.ts | wf agent: run, extract JSON (whole / last fence), ajv validate, one read-only re-ask, result.json, exit code | 200 |
| agent-cli (in cli.ts) | flags parsing for wf agent | 40 |
| workflow.ts | YAML load, field checks, implicit deps, cycle/forward-ref checks, template/if reference checks, worst-case duration | 200 |
| template.ts | {{...}} render, if parser/evaluator, secret masking | 80 |
| state.ts | state root, repo name, run id, events.jsonl append/read (torn line), atomic write, lock, derive status, lost detection | 180 |
| runner.ts | scheduler (deps, concurrency 4, stop-on-failure), shell step, agent step via agent.ts, verify/attempts loop, env vars, signals, summary | 260 |
| resume.ts | HEAD check, pick steps, reuse outputs | 70 |
| show.ts | log table, show table, --json, transcript renderer (claude+pi), -f follow | 200 |
| cli.ts | dispatch: agent, validate, run [--dry-run], log, show, resume; exit codes; top-level internal catch | 90 |
| **Total** | | **~1,610** |

## Tests (node:test)
- adapters: recorded claude/pi streams incl. pi stopReason=error exit 0, claude is_error, torn last line, no final event.
- agent: fake agent script (sh emitting recorded stream) -> schema ok / fenced JSON / invalid -> re-ask -> schema_invalid; timeout & idle_timeout with a child that spawns a grandchild in its own pgid (assert grandchild dead); spawn_error.
- workflow/validate: unknown step ref, non-dependency ref, undeclared field, cycle, bad id, attempts>1 w/o verify, two parallel edit steps warning, worst-case duration.
- template/if: string compare, skipped refs, objects as JSON, secret masking.
- state: torn events line, atomic write, lock takeover of stale pid, busy, lost derivation.
- runner (fake agent): order, depends_on parallel cap 4, continue_on_error -> ok_with_errors, failure stops new steps, verify loop 3 attempts with feedback, SIGTERM kills trees + end event + summary last line.
- resume: SIGKILL runner mid-step, resume, assert succeeded steps not rerun (by marker file counts); HEAD mismatch refusal.
- show/log: snapshot of text output on a fixture run folder.
- e2e (opt-in, real claude/pi): example workflows from SKILL.md.

## Points I'd have to guess (ranked; proposed decision)
1. BLOCKER Status rules vs example: dependency satisfied only by ok|skipped, so `fix` (after continue_on_error `test` that failed) never runs. -> satisfied by ok, skipped, or failed+continue_on_error.
2. BLOCKER "ok only if output.json exists" vs shell steps that write no $WF_OUTPUT. -> output.json required only for agent steps and steps with output_schema; else wf writes `null`.
3. BLOCKER events.jsonl schema undefined (resume/lost/show derive from it). -> {v:1,ts,type:run_start|run_end|step_start|attempt_start|attempt_end|verify|reask|step_end,step?,attempt?,status?,error?,pid,pstart,head,repo,cwd,inputs(masked),...}.
4. BLOCKER Resume + secret inputs: masked in events, env never stored -> cannot be reconstructed. -> resume re-reads secrets from env/--input, refuses if missing. Also: inputs CLI syntax unspecified -> `--input k=v`, env WF_INPUT_K fallback.
5. MAJOR Resume HEAD check contradicts the hint: tick/<job>/<run> HEAD is pi-tick's commit, not recorded HEAD. -> require recorded HEAD to be ancestor of HEAD.
6. MAJOR Resume scope: never-started steps, skipped-by-if, attempts counter, same run id or new? -> same run id, appends events, re-evaluates if, fresh attempt budget, runs downstream steps too.
7. MAJOR Exit codes for wf run/validate/resume/busy undefined (pi-tick decides success by exit code). -> 0 ok and ok_with_errors, 1 failed, 2 usage/invalid, 75 busy.
8. MAJOR --permission read: pi-projects has no read mapping (doc says "as pi-projects does"). Re-ask depends on it. -> claude: --permission-mode plan / allowedTools Read,Grep,Glob; pi: --tools read,grep,find,ls.
9. MAJOR Attempts: per-attempt files (out.jsonl, result.json) and session (fresh vs resume) and verify feedback format undefined. -> attempt-<k>/ subfolder, fresh session, last 4 KB of verify log appended under a fixed heading.
10. MAJOR idle_timeout on shell steps: example's `> test.log` never writes stdout -> killed at 10m. Same for agents during long silent Bash. -> idle_timeout agent-only.
11. MINOR run id format/timezone/uniqueness; lookup without repo/workflow -> local YYYYMMDD-HHMM-4hex, resolve by glob.
12. MINOR workflow identity (name: vs filename), repo name collisions, PI_TICK_SOURCE_CWD precedence, lock path & atomicity.
13. MINOR if grammar (quoting, nested fields, "if on skipped value is false" vs `!=`).
14. MINOR verify cwd/env/timeout; re-ask counted in step timeout?; worst-case formula incl. verify.
15. MINOR wf agent --dir default, exit codes per kind; output.json for no-schema agent step (JSON string).
16. MINOR caffeinate only around agents: long shell steps can sleep -> caffeinate -w <runner pid> once.
17. MINOR depends_on may reference later steps? -> only steps above (no cycles possible).

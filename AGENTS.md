# AGENTS.md

## Project

potok: an agent-agnostic workflow runner. A *workflow* is one YAML file (by convention `.potok/<name>.yaml` in a repo, or in `~/.potok/` for the user's own; a plain folder works too, without `isolate: worktree`) of *steps*, each a shell command or an *agent call*. Steps run one after another unless `depends_on` lets them run side by side (up to 4), optionally each in its own git worktree (`isolate: worktree`). Two layers: `potok agent` runs one headless coding-agent call (claude, pi, codex, agy, opencode) and reports honestly whether it worked; the *runner* runs workflows on top of it. Workflows are started by any coding agent (through SKILL.md) or on a schedule by pi-tick (`--agent command`). There is no scheduler, daemon or database; run state is plain files in `~/.local/state/potok/`. Stack: TypeScript (Node). License: MIT. npm package: `@gscode1/potok`; the later Pi extension is `pi-potok`.

Status: in progress: `potok agent`, the runner (`run`, `run --detach`, `resume`, `list`, `log`, `show`, `validate`), SKILL.md, parallel steps (`depends_on`) and `isolate: worktree` work, with the claude, pi, codex, agy and opencode adapters from `@gscode1/agent-adapters`. `docs/design.md` is the one design page; read it first. This repo file is canonical; the original Claude Doc is no longer updated. Use the design page's terms in code (workflow, step, run, attempt, verify, agent call, run folder, events, summary line, adapter). Do not invent synonyms.

`docs/review/` holds drafts from the design review (example workflows, a SKILL.md draft, a module plan). They predate the rename from `wf` and are reference material, not the spec.

## Keep it small

- Size budget: about 1,750 lines of source, tests not counted (`docs/design.md`, Scope, risks and next steps > Version 1): the 2,000 of 2026-12-07 minus what moved to `@gscode1/agent-adapters` (1,982 lines before, 1,691 after), raised to about 1,750 on 2026-12-08 for runs outside git and `~/.potok/`; the pinned package does not count. Exceeding it needs an explicit operator decision.
- Every new workflow field, command, error kind or state needs a real workflow that cannot be written without it. Before adding one, ask whether a sentence in SKILL.md would do.
- One design page. No separate decision log, no multi-round adversarial reviews.
- No abstraction with only one implementation. Agent adapters are a plain table, one entry per agent.
- Agent mechanics (stream format, sessions, prompt delivery), parsing, outcome precedence and process helpers come from `@gscode1/agent-adapters`, pinned exactly. potok keeps its policy (permissions, tool lists, config) and passes it as `args`/`env`. When the package is wrong or lacks something, fix it there; do not patch around it in potok.
- Other code copied from pi-projects is marked `// from pi-projects <file>` and counts toward the budget.

## Toolchain

- Node 24 or later, TypeScript run directly by Node (type stripping); `npm run build` emits `dist/`.
- The check command is `npm run check` (type-check of `src/` and `test/`, then `node --test`). CI runs it on Linux for every pull request and on Linux and macOS after each merge to `main`; run it locally on macOS before merging.
- Tests use a fake agent script, recorded agent event streams, temp dirs and no real clock dependency for deadlines. They must not depend on run order, fixed ports or paths outside a temp dir. Every test has a timeout.
- Never run tests against the real `~/.local/state/potok`, a real pi-tick job or `~/.pi/agent`.
- Real agent smoke runs (claude, pi, codex, agy, opencode) cost tokens: run them by hand when an adapter changes, not in CI.
- New agent CLI releases are checked in `@gscode1/agent-adapters` (its `.potok/agent_releases.yaml`); its issues may name potok's policy to change.

## Git workflow

- Start every change from a GitHub issue (reuse one if it exists: `gh issue list --state all --search "<words>"`). Name the branch `<issue-number>-<slug>`.
- One worktree per change from a fresh `origin/main`: `git fetch && git worktree add ../worktrees/potok-<topic> -b <topic> origin/main`. The main checkout stays on `main` and gets no commits.
- Small commits, one logical change each, imperative subjects. No WIP or fixup commits in a PR.
- Push explicitly (`git push -u origin <topic>`) and open the PR with `gh pr create --fill`. The body has `Closes #<n>.`, what changed, why, and which checks ran.
- Then run `gh pr checks <n> --watch`. If a check fails, fix it, push and watch again. Report the final CI result. If the `main` run fails on macOS, fix it in a new PR at once.
- Merge only after the Linux check and the local macOS check pass: `gh pr merge --squash --delete-branch <n>`. Then pull `main`, remove the worktree and the local branch.
- Never force-push `main`, rewrite shared history, or bypass checks.

## Coding rules

- Strict TypeScript, no `any`. Small modules. Match the existing style. Comments explain why, not what.
- Decide agent success from the agent's final event, never from its exit code alone.
- If code and `docs/design.md` disagree, fix one of them in the same PR. The same for `skills/potok/SKILL.md`.
- Never delete or skip a failing test to get green.

## Secrets

- Never commit `.env` files, keys, tokens or credentials. Never print or log secret values.
- Agents use their own logins. Never write the environment to disk; run folders stay mode 0700.

## Working as an AI agent

- Plan, implement, then verify: run the checks and read the diff before you report done.
- A subagent's report is not proof. Verify it yourself.
- Stop and ask before any irreversible action, or when a request contradicts `docs/design.md`.

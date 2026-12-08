import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agents, events } from "../src/agents.ts";
import { cost } from "../src/show.ts";
import { processStart } from "../src/state.ts";
import { cli, commitAll, fixture, gitRepo, potok, tempDir, testEnv, waitFor } from "./helpers.ts";

const T = { timeout: 30_000 };

function setup() {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  mkdirSync(join(repo, ".potok"));
  writeFileSync(join(repo, ".potok/demo.yaml"), `
name: demo
description: Says hello, then asks claude.
steps:
  - id: a
    run: echo hello
  - id: b
    agent: claude
    prompt: hi
    verify: |
      echo "2 tests still fail"; exit 1
`);
  writeFileSync(join(repo, ".potok/broken.yaml"), "name: Broken\nsteps: []\n");
  const env = { POTOK_CLAUDE_BIN: fixture("fake-agent.mjs"), FAKE_STREAM: fixture("claude-ok.jsonl") };
  const p = (...args: string[]) => potok(args, { home: s.home, cwd: s.repo, env });
  const s = { repo, home, env, p };
  return s;
}

test("list, log and show a failed run", T, () => {
  const s = setup();
  assert.match(s.p("list").stdout, /^\.potok\/broken\.yaml {2}invalid: name is required.*\ndemo {2}\.potok\/demo\.yaml {2}never run {2}Says hello, then asks claude\.\n$/);
  assert.equal(s.p("run", ".potok/demo.yaml").status, 1);
  const log = s.p("log");
  const id = log.stdout.split(" ")[0]!;
  assert.match(log.stdout, new RegExp(`^${id} {2}demo {2}failed {2}\\d+s {2}<\\$0\\.01 {2}at b \\(verify_failed\\)\\n$`));
  assert.match(s.p("list").stdout, new RegExp(`demo {2}\\.potok/demo\\.yaml {2}failed ${id} {2}Says`));
  const show = s.p("show", id);
  assert.equal(show.status, 0);
  assert.match(show.stdout, /^potok: demo failed at b \(verify_failed\) after \d+s: verify exit 1: 2 tests still fail · run /);
  assert.match(show.stdout, /\n {2}a {16}ok {7}\d+s\n {2}b {16}failed {3}\d+s · claude · 37974 tokens · <\$0\.01 · verify_failed\n/);
  assert.match(show.stdout, /\nb: verify_failed: verify exit 1: 2 tests still fail\n→ Bash echo hi\ndone\n--- verify\n2 tests still fail\n\nfiles: /);
  assert.equal(s.p("show", id, "--step", "a").stdout, "--- attempt-1\nhello\n");
  const j = JSON.parse(s.p("show", id, "--json").stdout) as { status: string; failed_step: string; steps: { step: string; status: string; agent?: string }[] };
  assert.deepEqual([j.status, j.failed_step, j.steps.map((x) => [x.step, x.status, x.agent])], ["failed", "b", [["a", "ok", undefined], ["b", "failed", "claude"]]]);
  assert.equal(s.p("show", "20000101-000000-beef").status, 2);
  assert.equal(s.p("log", "nope").stdout, "");
});

test("show without a run id shows the newest run of this repo", T, () => {
  const s = setup();
  assert.deepEqual([s.p("show").status, s.p("show").stderr], [2, "potok: no runs here; see potok log\n"]);
  s.p("run", ".potok/demo.yaml");
  const id = s.p("log").stdout.split(" ")[0]!;
  assert.equal(s.p("show").stdout, s.p("show", id).stdout);
  assert.equal(s.p("show", "--step", "a").stdout, "--- attempt-1\nhello\n");
  assert.equal(JSON.parse(s.p("show", "--json").stdout).run_id, id);
  // Another folder has runs of its own, none here.
  assert.equal(potok(["show"], { home: s.home, cwd: tempDir() }).status, 2);
});

test("show: running, then lost when the runner is gone", T, async () => {
  const s = setup();
  writeFileSync(join(s.repo, ".potok/hang.yaml"), "name: hang\nsteps:\n  - id: a\n    run: sleep 31337\n");
  const child = spawn(process.execPath, [cli, "run", ".potok/hang.yaml"], { cwd: s.repo, env: testEnv(s.home) });
  let id = "";
  child.stdout.on("data", (d: Buffer) => (id ||= /run (\S+)/.exec(String(d))?.[1] ?? ""));
  await waitFor("the run id", () => id !== "");
  await waitFor("step a to start", () => JSON.parse(s.p("show", id, "--json").stdout).steps.length > 0);
  const running = JSON.parse(s.p("show", id, "--json").stdout) as { status: string; steps: { status: string }[] };
  assert.deepEqual([running.status, running.steps[0]!.status], ["running", "running"]);
  child.kill("SIGKILL");
  await new Promise((r) => child.on("close", r));
  assert.equal(JSON.parse(s.p("show", id, "--json").stdout).status, "lost");
  assert.match(s.p("log", "hang").stdout, /^\S+ {2}hang {2}lost/);
  // The next run takes over the lock and kills the lost run's sleep.
  writeFileSync(join(s.repo, ".potok/hang.yaml"), "name: hang\nsteps:\n  - id: a\n    run: \"true\"\n");
  assert.equal(s.p("run", ".potok/hang.yaml").status, 0);
});

test("stray files in the state folders are ignored", T, () => {
  const s = setup();
  s.p("run", ".potok/demo.yaml");
  const id = s.p("log").stdout.split(" ")[0]!;
  const root = join(s.home, ".local/state/potok");
  writeFileSync(join(root, ".DS_Store"), "");
  writeFileSync(join(root, readdirSync(root).find((f) => f !== ".DS_Store")!, ".DS_Store"), "");
  const log = s.p("log");
  assert.deepEqual([log.status, log.stdout.split(" ")[0], log.stderr], [0, id, ""]);
  assert.equal(s.p("show", id).status, 0);
});

// A run folder from events alone.
function writeRun(home: string, id: string, ...ev: object[]): void {
  const dir = join(home, ".local/state/potok/x-000000/w", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), ev.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

test("a lost run ends at its last event, its unfinished step shows lost; no run_start is no NaN", T, () => {
  const home = tempDir("potok-home-");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const write = (id: string, ...ev: object[]) => writeRun(home, id, ...ev);
  write("20260101-000000-0001", { type: "run_start", t: "2026-01-01T00:00:00Z", workflow: "w", pid: dead, pid_start: null },
    { type: "step_start", t: "2026-01-01T00:00:05Z", step: "a", attempt: 1 });
  write("20260101-000000-0002", { type: "step_start", t: "2026-01-01T00:00:05Z", step: "a", attempt: 1 });
  const lost = JSON.parse(potok(["show", "20260101-000000-0001", "--json"], { home }).stdout) as { status: string; ms: number; steps: { status: string }[] };
  assert.deepEqual([lost.status, lost.ms, lost.steps[0]!.status], ["lost", 5000, "lost"]);
  const bare = potok(["show", "20260101-000000-0002"], { home });
  assert.equal(bare.status, 0, bare.stderr);
  assert.ok(!bare.stdout.includes("NaN"), bare.stdout);
});

test("several steps running, then lost; the failed step is the one run_end names", T, () => {
  const home = tempDir("potok-home-");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const json = (id: string) => JSON.parse(potok(["show", id, "--json"], { home }).stdout) as { status: string; failed_step: string; steps: { status: string }[] };
  const two = [{ type: "step_start", step: "a", attempt: 1 }, { type: "step_start", step: "b", attempt: 1 }];
  writeRun(home, "20260101-000000-0001", { type: "run_start", workflow: "w", pid: process.pid, pid_start: processStart(process.pid) }, ...two);
  writeRun(home, "20260101-000000-0002", { type: "run_start", workflow: "w", pid: dead, pid_start: null }, ...two);
  const r1 = json("20260101-000000-0001");
  const r2 = json("20260101-000000-0002");
  assert.deepEqual([r1.status, r1.steps.map((x) => x.status)], ["running", ["running", "running"]]);
  assert.deepEqual([r2.status, r2.steps.map((x) => x.status)], ["lost", ["lost", "lost"]]);
  const failedTwo = [{ type: "step_end", step: "a", attempt: 1, status: "failed", error: "exit_code" }, { type: "step_end", step: "b", attempt: 1, status: "failed", error: "killed" }];
  writeRun(home, "20260101-000000-0003", { type: "run_start" }, ...failedTwo, { type: "run_end", status: "failed", error: "exit_code", step: "a", summary: "s" });
  writeRun(home, "20260101-000000-0004", { type: "run_start" }, ...failedTwo, { type: "run_end", status: "failed", error: "killed", summary: "s" });
  assert.equal(json("20260101-000000-0003").failed_step, "a");
  assert.equal(json("20260101-000000-0004").failed_step, "b"); // runs before run_end had a step: the last failed
});

test("list shows the repo's workflows, then the user's in ~/.potok; outside git only the user's", T, () => {
  const s = setup();
  mkdirSync(join(s.home, ".potok"));
  writeFileSync(join(s.home, ".potok/mine.yaml"), "name: mine\ndescription: Shared.\nsteps:\n  - id: a\n    run: pwd > where\n");
  assert.match(s.p("list").stdout, /\ndemo {2}\.potok\/demo\.yaml {2}never run {2}Says hello, then asks claude\.\nmine {2}~\/\.potok\/mine\.yaml {2}never run {2}Shared\.\n$/);
  // A user workflow acts on the repo it is run in, and its last run shows there.
  assert.equal(s.p("run", join(s.home, ".potok/mine.yaml")).status, 0);
  assert.equal(readFileSync(join(s.repo, "where"), "utf8").trim(), s.repo);
  assert.match(s.p("list").stdout, /\nmine {2}~\/\.potok\/mine\.yaml {2}ok \d{8}-\d{6}-[0-9a-f]{4} {2}Shared\.\n$/);
  const outside = tempDir();
  assert.equal(potok(["list"], { home: s.home, cwd: outside }).stdout, "mine  ~/.potok/mine.yaml  never run  Shared.\n");
  // From a subfolder the paths still run.
  mkdirSync(join(s.repo, "src"));
  const sub = potok(["list"], { home: s.home, cwd: join(s.repo, "src") }).stdout;
  assert.match(sub, /^\.\.\/\.potok\/broken\.yaml {2}invalid: .*\ndemo {2}\.\.\/\.potok\/demo\.yaml {2}/);
  assert.equal(potok(["run", "../.potok/demo.yaml", "--dry-run"], { home: s.home, cwd: join(s.repo, "src") }).status, 0);
  // In the home folder its .potok is listed once.
  assert.equal(potok(["list"], { home: s.home, cwd: s.home }).stdout, "mine  .potok/mine.yaml  never run  Shared.\n");
});

test("show lists the run's inputs", T, () => {
  const s = setup();
  writeFileSync(join(s.repo, ".potok/in.yaml"), "name: in\ninputs:\n  suite: { default: basic }\nsteps:\n  - id: t\n    run: exit 1\n");
  assert.equal(s.p("run", ".potok/in.yaml", "--input", "suite=edge").status, 1);
  const id = s.p("log", "in").stdout.split(" ")[0]!;
  assert.match(s.p("show", id).stdout, /^potok: in failed .*\ninputs: suite=edge\n {2}t /);
  assert.deepEqual((JSON.parse(s.p("show", id, "--json").stdout) as { inputs: unknown }).inputs, { suite: "edge" });
  s.p("run", ".potok/demo.yaml");
  assert.doesNotMatch(s.p("show", s.p("log", "demo").stdout.split(" ")[0]!).stdout, /\ninputs:/); // none, no line
});

test("the transcript: text and tool calls from recorded claude, pi, codex, agy and opencode streams", T, () => {
  const lines = (agent: "claude" | "pi" | "codex" | "agy" | "opencode", file: string) => events(readFileSync(fixture(file), "utf8")).flatMap((e) => agents[agent].render(e));
  assert.deepEqual(lines("claude", "claude-ok.jsonl"), ["→ Bash echo hi", "done"]);
  assert.deepEqual(lines("claude", "claude-bad-model.jsonl").at(-1)?.startsWith("✗ success: "), true);
  assert.deepEqual(lines("pi", "pi-ok.jsonl"), ["PELICAN-7"]);
  assert.match(lines("pi", "pi-model-error.jsonl").at(-1)!, /^✗ /);
  assert.deepEqual(lines("codex", "codex-tool.jsonl"), ["→ shell /bin/zsh -lc 'printf hi > note.txt'", "done"]);
  assert.deepEqual(lines("codex", "codex-edit.jsonl"), ["I’ll add the requested file with `apply_patch`.", "→ edit /work/repo/edit.txt", "done"]);
  assert.match(lines("codex", "codex-bad-model.jsonl").at(-1)!, /^✗ The 'nonexistent-9' model/);
  assert.deepEqual(lines("agy", "agy-tool.jsonl"), ["→ run_command echo hi > note.txt", "done\n"]);
  assert.deepEqual(lines("agy", "agy-killed.jsonl"), ["→ run_command sleep 4242", "✗ interrupted"]);
  assert.match(lines("agy", "agy-bad-model.jsonl").at(-1)!, /^✗ invalid model selection/);
  assert.deepEqual(lines("opencode", "opencode-tool.jsonl"), ["→ shell echo hi > note.txt", "Done."]);
  assert.deepEqual(lines("opencode", "opencode-bad-model.jsonl"), ["✗ Model unavailable: deepseek/nonexistent-9"]);
  const denied = { event: "step_update", step_update: { step_type: "tool", state: "ERROR", tool_name: "write_file", tool_info: { error: { message: "Permission denied for write_file(/x)" } } } };
  assert.deepEqual(agents.agy.render(denied), ["✗ Permission denied for write_file(/x)"]);
  assert.deepEqual(agents.pi.render({ type: "tool_execution_start", toolName: "bash", args: { command: "npm  test\n--x" } }), ["→ bash npm test --x"]);
  const why = "x".repeat(300);
  const structured = { type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input: { fixed: false, why } }] } };
  assert.deepEqual(agents.claude.render(structured), [`→ StructuredOutput {"fixed":false,"why":"${why}"}`]);
});

test("show finds a run by id alone, from outside the repo", T, () => {
  const s = setup();
  s.p("run", ".potok/demo.yaml");
  const id = s.p("log").stdout.split(" ")[0]!;
  const r = potok(["show", id], { home: s.home, cwd: tempDir() });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readdirSync(join(s.home, ".local/state/potok")).length === 1);
});

test("show escapes control characters from agents and repos", T, () => {
  const s = setup();
  writeFileSync(join(s.repo, ".potok/esc.yaml"), "name: esc\nsteps:\n  - id: a\n    run: |\n      printf 'red \\033[31mX\\033]0;title\\007 tab\\tend\\n'; exit 1\n");
  const run = s.p("run", ".potok/esc.yaml");
  assert.ok(!run.stdout.includes("\x1b"), "the summary line is escaped too");
  const id = s.p("log", "esc").stdout.split(" ")[0]!;
  const step = s.p("show", id, "--step", "a").stdout;
  assert.equal(step, "--- attempt-1\nred \\x1b[31mX\\x1b]0;title\\x07 tab\tend\n");
  const show = s.p("show", id).stdout;
  assert.ok(!show.includes("\x1b"), show);
  assert.match(show, /exit 1: red \\x1b\[31mX/);
  assert.ok(JSON.parse(s.p("show", id, "--json").stdout).steps[0].message.includes("\x1b"));
});

test("--json escapes C1 controls; validate and run escape the workflow file's text", T, () => {
  const s = setup();
  writeFileSync(join(s.repo, ".potok/c1.yaml"), "name: c1\nsteps:\n  - id: a\n    run: |\n      printf 'x\\302\\233y\\n'; exit 1\n");
  s.p("run", ".potok/c1.yaml");
  const json = s.p("show", s.p("log", "c1").stdout.split(" ")[0]!, "--json").stdout;
  assert.ok(!/[\x7f-\x9f]/.test(json), json);
  assert.equal(JSON.parse(json).steps[0].message, "exit 1: x\x9by");
  writeFileSync(join(s.repo, ".potok/bad.yaml"), 'name: bad\n"\\e[31mX": 1\nsteps: [{ id: a, run: echo }]\n');
  for (const args of [["validate"], ["run"]]) {
    const r = s.p(...args, ".potok/bad.yaml");
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown field "\\x1b\[31mX"/);
  }
});

test("costs under half a cent do not show as $0.00", T, () => {
  assert.deepEqual([0, 0.001, 0.0049, 0.005, 0.42].map(cost), ["", "<$0.01", "<$0.01", "$0.01", "$0.42"]);
});

test("show: an isolated step's commit, and the worktree kept for a step that failed", T, () => {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  writeFileSync(join(repo, "wf.yaml"), `name: iso\nsteps:\n  - id: a\n    isolate: worktree\n    run: "true"\n  - id: b\n    isolate: worktree\n    run: exit 3\n  - id: c\n    run: "true"\n`);
  const head = commitAll(repo);
  const r = potok(["run", "wf.yaml"], { home, cwd: repo });
  assert.equal(r.status, 1, r.stdout);
  const id = r.stdout.trim().split(" ").at(-1)!;
  const j = JSON.parse(potok(["show", id, "--json"], { home }).stdout) as { dir: string; steps: { step: string; commit?: string }[] };
  assert.deepEqual(j.steps.map((s) => [s.step, s.commit]), [["a", head], ["b", head], ["c", undefined]]);
  const text = potok(["show", id], { home }).stdout;
  assert.match(text, new RegExp(`\\n  b +failed .*exit_code\\n    worktree kept: ${join(j.dir, "steps/02-b/wt")}\\n  c +skipped\\n`));
  assert.doesNotMatch(text, /01-a\/wt/); // only for steps that did not end ok
});

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { alive, cli, commitAll, git, gitEnv, gitRepo, potok, tempDir, testEnv, waitFor } from "./helpers.ts";

const T = { timeout: 30_000 };
const leaked: number[] = [];
after(() => {
  for (const pid of leaked) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

// A step that starts a grandchild in its own process group, as agents' Bash tools do,
// writes its pid to $PIDFILE and waits.
const HANG = `set -m; sleep 31337 & echo $! > "$PIDFILE"; wait`;

function setup(yaml: string) {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  writeFileSync(join(repo, "wf.yaml"), yaml);
  const pidFile = join(home, "pid");
  return { repo, home, pidFile, env: { PIDFILE: pidFile } };
}

function runDirs(home: string): string[] {
  const root = join(home, ".local/state/potok");
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((k) => readdirSync(join(root, k)).flatMap((w) =>
    readdirSync(join(root, k, w)).filter((r) => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(r)).map((r) => join(root, k, w, r))));
}

function events(runDir: string): Record<string, unknown>[] {
  return readFileSync(join(runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

// Starts `potok run` in the background, for tests that signal it.
function start(s: ReturnType<typeof setup>, ...args: string[]) {
  const child = spawn(process.execPath, [cli, "run", "wf.yaml", ...args], { cwd: s.repo, env: testEnv(s.home, s.env) });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const done = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  return { child, done, out: () => out };
}

const grandchild = async (s: ReturnType<typeof setup>) => {
  await waitFor("the step's grandchild", () => existsSync(s.pidFile) && readFileSync(s.pidFile, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(s.pidFile, "utf8"));
  leaked.push(pid);
  return pid;
};

test("steps pass values; continue_on_error ends ok_with_errors", T, () => {
  const s = setup(`
name: demo
inputs:
  who: { default: world }
steps:
  - id: a
    run: |
      echo "hi $POTOK_INPUT_WHO" > "$POTOK_STEP_DIR/hi.txt"
      echo '{"n": 3}' > "$POTOK_OUTPUT"
    output_schema: { type: object, properties: { n: { type: integer } } }
  - id: b
    if: steps.a.output.n == 3
    run: |
      cat "$POTOK_STEP_A_DIR/hi.txt"; echo "$POTOK_STEP_A_STATUS $(tr -d ' \\n' < "$POTOK_STEP_A_OUTPUT")"; exit 3
    continue_on_error: true
  - id: c
    if: steps.b.output.x != 1
    run: echo never
  - id: d
    run: |
      echo "{\\"b\\": \\"$POTOK_STEP_B_STATUS\\", \\"c\\": \\"$POTOK_STEP_C_STATUS\\"}" > "$POTOK_OUTPUT"
`);
  const r = potok(["run", "wf.yaml", "--input", "who=you"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.match(lines.at(-1)!, /^potok: demo ok_with_errors in \d+s · 3 ran, 1 skipped, failed: b · run \d{8}-\d{6}-[0-9a-f]{4}$/);
  const [run] = runDirs(s.home);
  const out = (step: string) => JSON.parse(readFileSync(join(run!, "steps", step, "output.json"), "utf8"));
  assert.deepEqual(out("01-a"), { n: 3 });
  assert.equal(out("02-b"), null);
  assert.equal(out("03-c"), null); // skipped by if: a missing value fails != too
  assert.deepEqual(out("04-d"), { b: "failed", c: "skipped" });
  assert.equal(readFileSync(join(run!, "steps/02-b/attempt-1/out.log"), "utf8"), "hi you\nok {\"n\":3}\n");
  const ends = events(run!).filter((e) => e.type === "step_end");
  assert.deepEqual(ends.map((e) => [e.step, e.status, e.error]), [["a", "ok", null], ["b", "failed", "exit_code"], ["c", "skipped", null], ["d", "ok", null]]);
  assert.equal(ends[1]!.message, "exit 3: ok {\"n\":3}");
  assert.equal(events(run!).at(-1)!.type, "run_end");
});

test("a failure skips the rest without folders; attempts retry; exit 1", T, () => {
  const s = setup(`
name: fail
steps:
  - id: flaky
    attempts: 3
    run: n=$(cat "$POTOK_RUN_DIR/n" 2>/dev/null || echo 0); echo $((n+1)) > "$POTOK_RUN_DIR/n"; [ $n -ge 1 ]
  - id: bad
    run: echo '{"x":' > "$POTOK_OUTPUT"
  - id: never
    run: echo never
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /flaky failed \(exit_code\) attempt 1\/3 in \d+s\npotok: fail flaky ok attempt 2\/3/);
  assert.match(r.stdout.trim().split("\n").at(-1)!, /^potok: fail failed at bad \(schema_invalid\) after \d+s: \$POTOK_OUTPUT is not JSON: .* · run /);
  const [run] = runDirs(s.home);
  assert.deepEqual(readdirSync(join(run!, "steps")), ["01-flaky", "02-bad"]);
  assert.deepEqual(readdirSync(join(run!, "steps/01-flaky")).sort(), ["attempt-1", "attempt-2", "cmd", "output.json"]);
  const last = events(run!).filter((e) => e.type === "step_end").at(-1)!;
  assert.deepEqual([last.step, last.status, last.message], ["never", "skipped", "after bad failed"]);
});

test("shell output is checked against output_schema", T, () => {
  const s = setup(`name: sch\nsteps:\n  - id: a\n    run: |\n      echo '{"n": "three"}' > "$POTOK_OUTPUT"\n    output_schema: { type: object, properties: { n: { type: integer } } }\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /failed at a \(schema_invalid\) after \d+s: \/n must be integer/);
});

test("a command too long to start is a spawn_error, not internal", T, () => {
  // 3 MB: beyond macOS's 1 MB ARG_MAX and Linux's 128 KB limit for one argument, so exec fails with E2BIG.
  const s = setup(`name: huge\nsteps:\n  - id: a\n    attempts: 2\n    run: "true # ${"x".repeat(3_000_000)}"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout.trim().split("\n").at(-1)!, /failed at a \(spawn_error\) attempt 1\/2 after \d+s: could not start in .*: spawn E2BIG · run /);
});

test("bad usage and inputs exit 2", T, () => {
  const s = setup(`name: u\ninputs:\n  x: { required: true }\nsteps:\n  - id: a\n    run: "true"\n`);
  assert.match(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).stderr, /input x is required/);
  assert.equal(potok(["run", "wf.yaml", "--input", "y=1"], { home: s.home, cwd: s.repo }).status, 2);
  assert.deepEqual(runDirs(s.home), []);
});

test("a state folder that cannot be made is a potok: line and exit 2", T, () => {
  const s = setup(`name: st\nsteps:\n  - id: a\n    run: "true"\n`);
  mkdirSync(join(s.home, ".local"), { mode: 0o500 });
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^potok: EACCES: permission denied, mkdir '.*'\n$/);
});

test("outside a git repository the folder is the root; isolate: worktree is refused", T, () => {
  const home = tempDir("potok-home-");
  const outside = tempDir();
  writeFileSync(join(outside, "wf.yaml"), "name: u\nsteps:\n  - id: a\n    run: pwd > where\n");
  const r = potok(["run", "wf.yaml"], { home, cwd: outside });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(outside, "where"), "utf8").trim(), outside);
  const [dir] = runDirs(home);
  assert.match(dir!, new RegExp(`/${basename(outside)}-[0-9a-f]{6}/u/`));
  assert.equal(events(dir!).find((e) => e.type === "run_end")!.head, null);
  writeFileSync(join(outside, "iso.yaml"), "name: iso\nsteps:\n  - id: a\n    isolate: worktree\n    run: 'true'\n");
  const iso = potok(["run", "iso.yaml"], { home, cwd: outside });
  assert.equal(iso.status, 2);
  assert.match(iso.stderr, /is not in a git repository, which isolate: worktree needs/);
  assert.equal(runDirs(home).length, 1);
});

test("a broken git repository is an error, not a plain folder", T, () => {
  const home = tempDir("potok-home-");
  const dir = tempDir();
  writeFileSync(join(dir, ".git"), "gitdir: /nonexistent/potok\n");
  writeFileSync(join(dir, "wf.yaml"), "name: u\nsteps:\n  - id: a\n    run: 'true'\n");
  const r = potok(["run", "wf.yaml"], { home, cwd: dir });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^potok: git: fatal: /); // the wording differs between git versions
  assert.deepEqual(runDirs(home), []);
  // An empty HEAD makes git say "not a git repository", and so would git missing from PATH: the .git above decides.
  const repo = gitRepo();
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "wf.yaml"), "name: u\nsteps:\n  - id: a\n    run: 'true'\n");
  const noGit = potok(["run", "../wf.yaml"], { home, cwd: join(repo, "sub"), env: { PATH: tempDir() } });
  assert.equal(noGit.status, 2);
  assert.match(noGit.stderr, /^potok: git: .*ENOENT/);
  writeFileSync(join(repo, ".git/HEAD"), "");
  const empty = potok(["run", "../wf.yaml"], { home, cwd: join(repo, "sub") });
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /^potok: git: fatal: not a git repository/);
  assert.deepEqual(runDirs(home), []);
});

test("a timeout kills the step's tree, grandchild included", T, async () => {
  const s = setup(`name: slow\nsteps:\n  - id: a\n    timeout: 500ms\n    run: ${JSON.stringify(HANG)}\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /failed at a \(timeout\) after \d+s: no end within 500ms/);
  const pid = await grandchild(s);
  await waitFor("the grandchild to die", () => !alive(pid));
});

test("a second run while the first runs is busy: exit 75", T, async () => {
  const s = setup(`name: one\nsteps:\n  - id: a\n    run: ${JSON.stringify(HANG)}\n`);
  const first = start(s);
  await grandchild(s);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 75);
  const [run] = runDirs(s.home);
  assert.equal(r.stdout, `potok: one busy: run ${run!.split("/").at(-1)} still running\n`);
  first.child.kill("SIGTERM");
  assert.equal(await first.done, 1);
});

test("SIGTERM: end events and summary first, then the tree dies", T, async () => {
  const s = setup(`name: term\nsteps:\n  - id: a\n    run: ${JSON.stringify(HANG)}\n  - id: b\n    run: "true"\n`);
  const r = start(s);
  const pid = await grandchild(s);
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  assert.match(r.out().trim().split("\n").at(-1)!, /^potok: term failed at a \(killed\) after \d+s: stopped by SIGTERM · run /);
  await waitFor("the grandchild to die", () => !alive(pid));
  const [run] = runDirs(s.home);
  const ev = events(run!);
  assert.deepEqual(ev.slice(-3).map((e) => [e.type, e.step, e.status, e.error]), [
    ["step_end", "a", "failed", "killed"], ["step_end", "b", "skipped", null], ["run_end", "a", "failed", "killed"],
  ]);
  assert.ok(!existsSync(join(run!, "../lock")));
});

test("SIGHUP ends the run like SIGTERM, and the killed step's output.json is null", T, async () => {
  const s = setup(`name: hup\nsteps:\n  - id: a\n    run: ${JSON.stringify(HANG)}\n`);
  const r = start(s);
  const pid = await grandchild(s);
  r.child.kill("SIGHUP");
  assert.equal(await r.done, 1);
  assert.match(r.out().trim().split("\n").at(-1)!, /^potok: hup failed at a \(killed\) after \d+s: stopped by SIGHUP · run /);
  await waitFor("the grandchild to die", () => !alive(pid));
  assert.equal(readFileSync(join(runDirs(s.home)[0]!, "steps/01-a/output.json"), "utf8").trim(), "null");
});

test("a closed stdout reader does not stop the run: it still ends with a record", T, async () => {
  const s = setup(`name: pipe\nsteps:\n  - id: a\n    run: "true"\n  - id: b\n    run: "true"\n`);
  const r = start(s);
  let err = "";
  r.child.stderr.on("data", (d) => (err += d));
  r.child.stdout.destroy();
  assert.equal(await r.done, 0, err);
  assert.equal(err, "");
  assert.deepEqual(events(runDirs(s.home)[0]!).filter((e) => String(e.type).endsWith("_end")).map((e) => [e.type, e.step, e.status]), [
    ["step_end", "a", "ok"], ["step_end", "b", "ok"], ["run_end", null, "ok"],
  ]);
});

test("an internal error ends the current step and names it in the summary", T, () => {
  // Step b's folder cannot be created.
  const s = setup(`name: oops\nsteps:\n  - id: a\n    run: chmod 500 "$POTOK_RUN_DIR/steps"\n  - id: b\n    run: "true"\n  - id: c\n    run: "true"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout.trim().split("\n").at(-1)!, /^potok: oops failed at b \(internal\) after \d+s: Error: EACCES/);
  assert.deepEqual(events(runDirs(s.home)[0]!).slice(-3).map((e) => [e.type, e.step, e.status, e.error]), [
    ["step_end", "b", "failed", "internal"], ["step_end", "c", "skipped", null], ["run_end", "b", "failed", "internal"],
  ]);
});

test("a log larger than a string can hold still gives its last line", T, () => {
  // A sparse 600 MB out.log: reading it whole would fail with ERR_STRING_TOO_LONG.
  const s = setup(`name: big\nsteps:\n  - id: a\n    run: |\n      "$NODE" -e 'require("fs").truncateSync(process.argv[1], 6e8)' "$POTOK_STEP_DIR/attempt-1/out.log"\n      echo; echo boom; exit 3\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: { NODE: process.execPath } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout.trim().split("\n").at(-1)!, /failed at a \(exit_code\) after \d+s: exit 3: boom · run /);
});

test("a lost run: no run_end, and the next run kills its surviving step", T, async () => {
  const s = setup(`
name: lost
inputs:
  hang: { default: "no" }
steps:
  - id: a
    run: |
      [ "$POTOK_INPUT_HANG" = yes ] || exit 0
      ${HANG}
`);
  const first = start(s, "--input", "hang=yes");
  const pid = await grandchild(s);
  // The step can start its grandchild before its step_start event is written.
  await waitFor("step_start", () => events(runDirs(s.home)[0]!).some((e) => e.type === "step_start"));
  first.child.kill("SIGKILL");
  await first.done;
  const [lostRun] = runDirs(s.home);
  assert.ok(!events(lostRun!).some((e) => e.type === "run_end"));
  assert.ok(alive(pid), "the step outlives its runner");
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  await waitFor("the lost run's grandchild to die", () => !alive(pid));
});

test("a stale lock is taken over; a pid without a matching start time is never killed", T, () => {
  const s = setup(`name: stale\nsteps:\n  - id: a\n    run: "true"\n`);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).status, 0);
  const wfDir = join(runDirs(s.home)[0]!, "..");
  // The lock and a lost run's step name this test's own, live pid, with another start time or none.
  writeFileSync(join(wfDir, "lock"), JSON.stringify({ pid: process.pid, start: "Thu Jan  1 00:00:00 1970", run_id: "20000101-000000-dead" }));
  const lost = join(wfDir, "20000101-000000-dead");
  spawnSync("mkdir", [lost]);
  writeFileSync(join(lost, "events.jsonl"), [
    { type: "step_start", step: "a", attempt: 1, pid: process.pid, pid_start: null },
    { type: "step_start", step: "a", attempt: 2, pid: process.pid, pid_start: "Thu Jan  1 00:00:00 1970" },
  ].map((e) => JSON.stringify(e)).join("\n"));
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stdout);
  writeFileSync(join(lost, "events.jsonl"), JSON.stringify({ type: "step_start", step: "a", attempt: 1, pid: process.pid, pid_start: null }));
  writeFileSync(join(wfDir, "lock"), JSON.stringify({ pid: process.pid, start: "Thu Jan  1 00:00:00 1970", run_id: "20000101-000000-dead" }));
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).status, 0);
});

test("a worktree shares the main checkout's state key", T, () => {
  const s = setup(`name: wt\nsteps:\n  - id: a\n    run: "true"\n`);
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: s.repo, encoding: "utf8" });
  git("add", "wf.yaml");
  git("commit", "-qm", "wf");
  const wt = join(tempDir(), "wt");
  assert.equal(git("worktree", "add", "-q", wt).status, 0);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).status, 0);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: wt }).status, 0);
  const runs = runDirs(s.home);
  assert.equal(runs.length, 2);
  assert.equal(new Set(runs.map((r) => join(r, ".."))).size, 1);
  const start = events(runs.find((r) => events(r)[0]!.cwd === wt)!)[0]!;
  assert.equal(start.repo, wt);
  assert.match(String(start.head), /^[0-9a-f]{40}$/);
});

test("run folders are private and hold no environment", T, () => {
  const s = setup(`name: priv\nsteps:\n  - id: a\n    run: |\n      echo '{"ok": true}' > "$POTOK_OUTPUT"\n`);
  const canary = "canary-6f1e2d9a";
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: { SECRET_TOKEN: canary } }).status, 0);
  const [run] = runDirs(s.home);
  for (const d of [run!, join(run!, "steps"), join(run!, "steps/01-a"), join(run!, "steps/01-a/attempt-1")]) {
    assert.equal(statSync(d).mode & 0o777, 0o700, d);
  }
  const all = spawnSync("grep", ["-rl", canary, join(run!, "..")], { encoding: "utf8" });
  assert.equal(all.stdout, "");
});

// Parallel steps (design.md, Parallel steps). Barriers wait on marker files or on events, with a bound.
const waitIn = (cond: string, then: string) => `for i in $(seq 200); do ${cond} && ${then}; sleep 0.05; done; exit 9`;
const ended = (step: string, status: string) => `grep -q '"step":"${step}","attempt":1,"status":"${status}"' "$POTOK_RUN_DIR/events.jsonl"`;
const ends = (run: string) => events(run).filter((e) => e.type === "step_end").map((e) => [e.step, e.status, e.error, e.attempt]);
const last = (out: string) => out.trim().split("\n").at(-1)!;

test("steps without a dependency between them run side by side; a default step waits for both", T, () => {
  const s = setup(`
name: par
steps:
  - id: a
    depends_on: []
    run: |
      touch "$POTOK_RUN_DIR/a"; ${waitIn(`[ -e "$POTOK_RUN_DIR/b" ]`, "exit 0")}
  - id: b
    depends_on: []
    run: |
      touch "$POTOK_RUN_DIR/b"; ${waitIn(`[ -e "$POTOK_RUN_DIR/a" ]`, "exit 0")}
  - id: c
    run: |
      echo "{\\"a\\": \\"$POTOK_STEP_A_STATUS\\", \\"b\\": \\"$POTOK_STEP_B_STATUS\\"}" > "$POTOK_OUTPUT"
  - id: d
    if: steps.c.status == failed
    run: "true"
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /^potok: par ok in \d+s · 3 ran, 1 skipped · run /);
  const [run] = runDirs(s.home);
  assert.deepEqual(JSON.parse(readFileSync(join(run!, "steps/03-c/output.json"), "utf8")), { a: "ok", b: "ok" });
  assert.equal(events(run!).at(-1)!.step, null);
});

test("a step sees only the variables of steps it waits for", T, () => {
  // POTOK_STEP_A''_STATUS: written out, validate would reject a variable of a step c does not wait for.
  const s = setup(`
name: env
steps:
  - id: a
    depends_on: []
    run: "true"
  - id: b
    depends_on: []
    run: |
      ${waitIn(ended("a", "ok"), "exit 0")}
  - id: c
    depends_on: [b]
    run: |
      echo "{\\"a\\": \\"$(printenv POTOK_STEP_A''_STATUS || echo none)\\", \\"b\\": \\"$POTOK_STEP_B_STATUS\\"}" > "$POTOK_OUTPUT"
`);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(runDirs(s.home)[0]!, "steps/03-c/output.json"), "utf8")), { a: "none", b: "ok" });
});

test("a step started by another run's step sees none of that run's values", T, () => {
  const s = setup(`name: inner\nsteps:\n  - id: a\n    run: echo "[\\"$POTOK_RUN_DIR\\", \\"\${POTOK_INPUT_T-none}\\", \\"$(printenv POTOK_STEP_X''_STATUS || echo none)\\", \\"$POTOK_CLAUDE_BIN\\"]" > "$POTOK_OUTPUT"\n`);
  const outer = { POTOK_RUN_DIR: "/outer", POTOK_STEP_DIR: "/outer/steps/01-x", POTOK_OUTPUT: "/outer/out.json", POTOK_INPUT_T: "outer", POTOK_STEP_X_STATUS: "ok", POTOK_CLAUDE_BIN: "/bin/kept" };
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: outer });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [run] = runDirs(s.home);
  assert.deepEqual(JSON.parse(readFileSync(join(run!, "steps/01-a/output.json"), "utf8")), [run, "none", "none", "/bin/kept"]);
});

test("a run from a git hook ignores the hook's GIT_DIR and GIT_INDEX_FILE", T, () => {
  const s = setup(`name: hook\nsteps:\n  - id: a\n    isolate: worktree\n    run: test -z "$GIT_DIR$GIT_INDEX_FILE" && git status --short\n`);
  commitAll(s.repo);
  // As git sets them for a pre-commit hook: relative to the main checkout.
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: { GIT_DIR: ".git", GIT_INDEX_FILE: ".git/index" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// git-lfs and husky install one; git worktree add exits with its status though the worktree was made.
test("a failing post-checkout hook does not fail an isolated step", T, () => {
  const s = setup(`name: hook\nsteps:\n  - id: a\n    isolate: worktree\n    run: "true"\n`);
  commitAll(s.repo);
  writeFileSync(join(s.repo, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("at most 4 steps run at a time, started in file order", T, () => {
  const ids = ["s1", "s2", "s3", "s4", "s5", "s6"];
  const s = setup(`name: four\nsteps:\n${ids.map((id) => `  - id: ${id}\n    depends_on: []\n    run: "true"\n`).join("")}`);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo }).status, 0);
  const ev = events(runDirs(s.home)[0]!).filter((e) => e.type === "step_start" || e.type === "step_end");
  let open = 0;
  let most = 0;
  for (const e of ev) most = Math.max(most, (open += e.type === "step_start" ? 1 : -1));
  assert.equal(most, 4);
  assert.deepEqual(ev.slice(0, 4).map((e) => [e.type, e.step]), ids.slice(0, 4).map((id) => ["step_start", id]));
  assert.deepEqual(ev.filter((e) => e.type === "step_start").map((e) => e.step), ids);
});

test("a failure lets running steps finish without new attempts, and starts nothing more", T, () => {
  const s = setup(`
name: drain
steps:
  - id: a
    depends_on: []
    run: exit 3
  - id: b
    depends_on: []
    attempts: 3
    run: |
      ${waitIn(ended("a", "failed"), "exit 4")}
  - id: c
    depends_on: []
    run: |
      ${waitIn(ended("a", "failed"), `echo '{"c": 1}' > "$POTOK_OUTPUT" && exit 0`)}
  - id: d
    depends_on: [c]
    run: "true"
  - id: e
    run: "true"
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1);
  assert.match(last(r.stdout), /^potok: drain failed at a \(exit_code\) after \d+s: exit 3 · run /);
  const [run] = runDirs(s.home);
  const got = ends(run!);
  assert.deepEqual(got.slice(0, 1), [["a", "failed", "exit_code", 1]]);
  assert.deepEqual(got.slice(1, 3).sort(), [["b", "failed", "exit_code", 1], ["c", "ok", null, 1]]);
  assert.deepEqual(got.slice(3), [["d", "skipped", null, 0], ["e", "skipped", null, 0]]);
  assert.equal(events(run!).at(-1)!.step, "a");
  assert.deepEqual(readdirSync(join(run!, "steps")), ["01-a", "02-b", "03-c"]);
  assert.deepEqual(readdirSync(join(run!, "steps/02-b")).filter((f) => f.startsWith("attempt")), ["attempt-1"]);
  assert.deepEqual(JSON.parse(readFileSync(join(run!, "steps/03-c/output.json"), "utf8")), { c: 1 });
  assert.equal(readFileSync(join(run!, "steps/02-b/output.json"), "utf8").trim(), "null");
  const show = JSON.parse(potok(["show", run!.split("/").at(-1)!, "--json"], { home: s.home }).stdout) as { failed_step: string };
  assert.equal(show.failed_step, "a"); // b failed later
});

test("an internal error in one step fails the run; a running sibling finishes", T, () => {
  // Step c's folder cannot be created once a has run; b is running by then. b comes first, so
  // its folder exists before a starts.
  const s = setup(`
name: oops
steps:
  - id: b
    depends_on: []
    run: |
      ${waitIn(ended("c", "failed"), "exit 0")}
  - id: a
    depends_on: []
    run: chmod 500 "$POTOK_RUN_DIR/steps"
  - id: c
    depends_on: [a]
    run: "true"
  - id: d
    depends_on: [b]
    run: "true"
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1, r.stderr);
  assert.match(last(r.stdout), /^potok: oops failed at c \(internal\) after \d+s: Error: EACCES/);
  const [run] = runDirs(s.home);
  assert.deepEqual(ends(run!).slice(1), [["c", "failed", "internal", 1], ["b", "ok", null, 1], ["d", "skipped", null, 0]]);
  assert.deepEqual([events(run!).at(-1)!.type, events(run!).at(-1)!.step], ["run_end", "c"]);
  assert.ok(!existsSync(join(run!, "../lock")));
});

test("a timeout in one branch kills only its tree", T, async () => {
  const s = setup(`
name: tb
steps:
  - id: a
    depends_on: []
    timeout: 500ms
    run: ${JSON.stringify(HANG)}
  - id: b
    depends_on: []
    run: |
      ${waitIn(ended("a", "failed"), "exit 0")}
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 1);
  assert.match(last(r.stdout), /failed at a \(timeout\) after \d+s: no end within 500ms/);
  assert.deepEqual(ends(runDirs(s.home)[0]!), [["a", "failed", "timeout", 1], ["b", "ok", null, 1]]);
  const pid = await grandchild(s);
  await waitFor("the grandchild to die", () => !alive(pid));
});

test("steps after a continue_on_error failure or an if-skipped step still run", T, () => {
  const s = setup(`
name: coe
steps:
  - id: a
    depends_on: []
    continue_on_error: true
    run: exit 1
  - id: b
    depends_on: [a]
    if: steps.a.status == ok
    run: "true"
  - id: c
    depends_on: [a]
    run: "true"
  - id: d
    depends_on: [b]
    run: "true"
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /^potok: coe ok_with_errors in \d+s · 3 ran, 1 skipped, failed: a · run /);
  assert.deepEqual(ends(runDirs(s.home)[0]!).map((e) => [e[0], e[1]]), [["a", "failed"], ["b", "skipped"], ["c", "ok"], ["d", "ok"]]);
});

test("SIGTERM with two steps running: both killed in file order, both trees die", T, async () => {
  const hang = (id: string) => JSON.stringify(HANG.replaceAll("$PIDFILE", `$PIDFILE.${id}`));
  const s = setup(`name: two\nsteps:\n  - id: a\n    depends_on: []\n    run: ${hang("a")}\n  - id: b\n    depends_on: []\n    run: ${hang("b")}\n  - id: c\n    run: "true"\n`);
  const r = start(s);
  const pids = [await grandchild({ ...s, pidFile: `${s.pidFile}.a` }), await grandchild({ ...s, pidFile: `${s.pidFile}.b` })];
  await waitFor("both step_start events", () => events(runDirs(s.home)[0]!).filter((e) => e.type === "step_start").length === 2);
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  assert.match(last(r.out()), /^potok: two failed at a \(killed\) after \d+s: stopped by SIGTERM · run /);
  const [run] = runDirs(s.home);
  assert.deepEqual(events(run!).slice(-4).map((e) => [e.type, e.step, e.status, e.error]), [
    ["step_end", "a", "failed", "killed"], ["step_end", "b", "failed", "killed"], ["step_end", "c", "skipped", null], ["run_end", "a", "failed", "killed"],
  ]);
  for (const st of ["01-a", "02-b"]) assert.equal(readFileSync(join(run!, "steps", st, "output.json"), "utf8").trim(), "null");
  await waitFor("both grandchildren to die", () => pids.every((p) => !alive(p)));
});

// A full disk, say: the lock goes with the runner, so nothing would kill b's tree later.
test("when events.jsonl cannot be written, the running steps are still killed", T, async () => {
  const s = setup(`name: ro\nsteps:\n  - id: a\n    depends_on: []\n    run: while [ ! -s "$PIDFILE" ]; do sleep 0.05; done; chmod 400 "$POTOK_RUN_DIR/events.jsonl"\n  - id: b\n    depends_on: []\n    run: ${JSON.stringify(HANG)}\n`);
  const r = start(s);
  const pid = await grandchild(s);
  assert.notEqual(await r.done, 0);
  await waitFor("the grandchild to die", () => !alive(pid));
});

test("SIGTERM while draining: the first failure stays the run's", T, async () => {
  const s = setup(`name: dt\nsteps:\n  - id: a\n    depends_on: []\n    run: exit 3\n  - id: b\n    depends_on: []\n    run: ${JSON.stringify(HANG)}\n`);
  const r = start(s);
  const pid = await grandchild(s);
  await waitFor("a's end", () => events(runDirs(s.home)[0]!).some((e) => e.type === "step_end" && e.step === "a"));
  await waitFor("b's start", () => events(runDirs(s.home)[0]!).some((e) => e.type === "step_start" && e.step === "b"));
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  assert.match(last(r.out()), /^potok: dt failed at a \(exit_code\) after \d+s: exit 3 · run /);
  assert.deepEqual(events(runDirs(s.home)[0]!).slice(-2).map((e) => [e.type, e.step, e.error]), [["step_end", "b", "killed"], ["run_end", "a", "exit_code"]]);
  await waitFor("the grandchild to die", () => !alive(pid));
});

// isolate: worktree (design.md, Parallel steps). Real git in temp repos; steps commit as gitEnv's author.
function isoSetup(yaml: string) {
  const s = setup(yaml);
  mkdirSync(join(s.repo, "sub"));
  writeFileSync(join(s.repo, "sub/x"), "x\n");
  writeFileSync(join(s.repo, "f"), "main\n");
  const head = commitAll(s.repo);
  return { ...s, head, env: { ...s.env, ...gitEnv } };
}
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
const commits = (run: string) => Object.fromEntries(events(run).filter((e) => e.type === "step_end").map((e) => [e.step, e.commit]));

test("isolated steps run side by side in their own worktrees at the starting commit, removed after an ok run", T, () => {
  const s = isoSetup(`
name: iso
steps:
  - id: a
    depends_on: []
    isolate: worktree
    run: |
      set -e
      [ ! -e loose ]
      pwd > "$POTOK_STEP_DIR/pwd"
      echo a > f; git add f; git commit -qm a
  - id: b
    depends_on: []
    isolate: worktree
    cwd: sub
    run: |
      set -e
      pwd > "$POTOK_STEP_DIR/pwd"
      echo b > ../f; echo new > ../untracked
  - id: c
    run: cat "$POTOK_STEP_A_DIR/wt/f" "$POTOK_STEP_B_DIR/wt/f" > "$POTOK_STEP_DIR/both"
`);
  writeFileSync(join(s.repo, "loose"), "not committed\n");
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /^potok: iso ok in \d+s · 3 ran, 0 skipped · run /);
  const [run] = runDirs(s.home);
  const file = (f: string) => readFileSync(join(run!, "steps", f), "utf8");
  assert.equal(file("01-a/pwd"), `${join(run!, "steps/01-a/wt")}\n`);
  assert.equal(file("02-b/pwd"), `${join(run!, "steps/02-b/wt/sub")}\n`);
  assert.equal(file("03-c/both"), "a\nb\n");
  const c = commits(run!);
  assert.match(String(c.a), /^[0-9a-f]{40}$/);
  assert.notEqual(c.a, s.head);
  assert.equal(c.b, s.head); // b did not commit
  assert.equal(c.c, undefined); // not isolated
  // Both removed, modified and untracked files too; the main checkout is as it was.
  for (const st of ["01-a", "02-b"]) assert.ok(!existsSync(join(run!, "steps", st, "wt")), st);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
  assert.equal(git(s.repo, "rev-parse", "HEAD").stdout.trim(), s.head);
  assert.equal(readFileSync(join(s.repo, "f"), "utf8"), "main\n");
  assert.ok(existsSync(join(s.repo, "loose")));
});

test("an ok_with_errors run removes the ok step's worktree and keeps the failed one's", T, () => {
  const s = isoSetup(`
name: coe
steps:
  - id: a
    depends_on: []
    isolate: worktree
    run: "true"
  - id: b
    depends_on: []
    isolate: worktree
    continue_on_error: true
    run: echo x > f; exit 3
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /ok_with_errors .* failed: b · run /);
  const [run] = runDirs(s.home);
  assert.ok(!existsSync(join(run!, "steps/01-a/wt")));
  assert.equal(readFileSync(join(run!, "steps/02-b/wt/f"), "utf8"), "x\n");
  assert.deepEqual(worktrees(s.repo), [s.repo, join(run!, "steps/02-b/wt")]);
});

test("a run that fails at a later step keeps the ok step's worktree", T, () => {
  const s = isoSetup(`name: later\nsteps:\n  - id: a\n    isolate: worktree\n    run: "true"\n  - id: b\n    run: exit 1\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 1);
  assert.match(last(r.stdout), /^potok: later failed at b \(exit_code\)/);
  const [run] = runDirs(s.home);
  assert.ok(existsSync(join(run!, "steps/01-a/wt/f")));
  assert.deepEqual(worktrees(s.repo), [s.repo, join(run!, "steps/01-a/wt")]);
});

test("attempts reuse the step's worktree; an if-skipped isolated step gets none", T, () => {
  const s = isoSetup(`
name: att
steps:
  - id: a
    isolate: worktree
    attempts: 2
    run: |
      [ -e marker ] && exit 0; touch marker; exit 1
  - id: b
    isolate: worktree
    if: steps.a.status == failed
    run: "true"
`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  const [run] = runDirs(s.home);
  assert.deepEqual(ends(run!), [["a", "failed", "exit_code", 1], ["a", "ok", null, 2], ["b", "skipped", null, 0]]);
  assert.deepEqual(readdirSync(join(run!, "steps/02-b")), ["output.json"]);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
});

test("four isolated steps get their worktrees side by side", T, () => {
  const ids = ["s1", "s2", "s3", "s4"];
  const all = ids.map((id) => `[ -e "$POTOK_RUN_DIR/${id}" ]`).join(" && ");
  const s = isoSetup(`name: four\nsteps:\n${ids.map((id) => `  - id: ${id}\n    depends_on: []\n    isolate: worktree\n    run: |\n      touch "$POTOK_RUN_DIR/${id}"; ${waitIn(all, "exit 0")}\n`).join("")}`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(ends(runDirs(s.home)[0]!).map((e) => e[1]), ["ok", "ok", "ok", "ok"]);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
});

test("two workflows with isolated steps run in one repo at once", T, async () => {
  const s = isoSetup("");
  const sync = tempDir();
  const wf = (name: string, other: string) => `name: ${name}\nsteps:\n  - id: a\n    isolate: worktree\n    run: |\n      touch "${sync}/${name}"; ${waitIn(`[ -e "${sync}/${other}" ]`, "exit 0")}\n`;
  writeFileSync(join(s.repo, "one.yaml"), wf("one", "two"));
  writeFileSync(join(s.repo, "two.yaml"), wf("two", "one"));
  const go = (f: string) => {
    const child = spawn(process.execPath, [cli, "run", f], { cwd: s.repo, env: testEnv(s.home, s.env) });
    return new Promise<number | null>((r) => child.on("close", r));
  };
  assert.deepEqual(await Promise.all([go("one.yaml"), go("two.yaml")]), [0, 0]);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
});

test("a worktree that cannot be added fails the step as internal, without retry", T, () => {
  // A repository without commits has no starting commit.
  const s = setup(`name: nocommit\nsteps:\n  - id: a\n    isolate: worktree\n    attempts: 3\n    run: "true"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1);
  assert.match(last(r.stdout), /^potok: nocommit failed at a \(internal\) attempt 1\/3 after \d+s: Error: git worktree add failed: fatal: invalid reference: HEAD · run /);
  const [run] = runDirs(s.home);
  assert.ok(!existsSync(join(run!, "steps/01-a/wt")));
  assert.deepEqual(ends(run!), [["a", "failed", "internal", 1]]);
});

test("an internal failure honours continue_on_error; each attempt and skipped step prints a line", T, () => {
  const s = setup(`name: nocommit\nsteps:\n  - id: a\n    isolate: worktree\n    continue_on_error: true\n    run: "true"\n  - id: b\n    run: "false"\n  - id: c\n    run: "true"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 1);
  const lines = r.stdout.trim().split("\n");
  assert.deepEqual(lines.slice(1, -1).map((l) => l.replace(/ in \d+s$/, "")), ["potok: nocommit a failed (internal)", "potok: nocommit b failed (exit_code)", "potok: nocommit c skipped"]);
  assert.match(lines.at(-1)!, /^potok: nocommit failed at b \(exit_code\)/);
  const [run] = runDirs(s.home);
  assert.deepEqual(ends(run!), [["a", "failed", "internal", 1], ["b", "failed", "exit_code", 1], ["c", "skipped", null, 0]]);
  assert.equal(readFileSync(join(run!, "steps/01-a/output.json"), "utf8").trim(), "null");
});

test("a run whose only failure is internal with continue_on_error ends ok_with_errors", T, () => {
  const s = setup(`name: nocommit\nsteps:\n  - id: a\n    isolate: worktree\n    continue_on_error: true\n    run: "true"\n  - id: b\n    run: "true"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /^potok: nocommit ok_with_errors in \d+s · 2 ran, 0 skipped, failed: a · run /);
});

test("SIGTERM keeps every worktree; show names the killed step's", T, async () => {
  const s = isoSetup(`name: kill\nsteps:\n  - id: a\n    isolate: worktree\n    run: "true"\n  - id: b\n    isolate: worktree\n    run: ${JSON.stringify(HANG)}\n`);
  const r = start(s);
  const pid = await grandchild(s);
  await waitFor("b's start", () => events(runDirs(s.home)[0]!).some((e) => e.type === "step_start" && e.step === "b"));
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  assert.match(last(r.out()), /^potok: kill failed at b \(killed\)/);
  await waitFor("the grandchild to die", () => !alive(pid));
  const [run] = runDirs(s.home);
  assert.deepEqual(worktrees(s.repo), [s.repo, join(run!, "steps/01-a/wt"), join(run!, "steps/02-b/wt")]);
  const show = potok(["show", run!.split("/").at(-1)!], { home: s.home }).stdout;
  assert.match(show, new RegExp(`\\n  b +failed .*killed\\n    worktree kept: ${join(run!, "steps/02-b/wt")}\\n`));
  assert.doesNotMatch(show, /01-a\/wt/);
});

test("a branch made in a worktree stays in the repo after the worktree is removed", T, () => {
  const s = isoSetup(`name: br\nsteps:\n  - id: a\n    isolate: worktree\n    run: git switch -qc topic && git commit -qm empty --allow-empty\n`);
  assert.equal(potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env }).status, 0);
  const [run] = runDirs(s.home);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
  assert.equal(git(s.repo, "rev-parse", "topic").stdout.trim(), commits(run!).a);
});

test("a worktree that cannot be removed changes neither the exit code nor the summary", T, () => {
  // A locked worktree needs `remove -f -f`.
  const s = isoSetup(`name: locked\nsteps:\n  - id: a\n    isolate: worktree\n    run: git worktree lock "$(pwd)"\n`);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  assert.match(last(r.stdout), /^potok: locked ok in \d+s · 1 ran, 0 skipped · run /);
  assert.equal(r.stderr, "");
  assert.ok(existsSync(join(runDirs(s.home)[0]!, "steps/01-a/wt")));
});

test("a run started in a linked worktree on a detached HEAD isolates from that HEAD", T, () => {
  const s = isoSetup(`name: tick\nsteps:\n  - id: a\n    isolate: worktree\n    run: git rev-parse HEAD > "$POTOK_STEP_DIR/head"\n`);
  const tick = join(tempDir(), "tick");
  assert.equal(git(s.repo, "worktree", "add", "-q", "--detach", tick).status, 0);
  writeFileSync(join(tick, "g"), "tick\n");
  const head = commitAll(tick);
  assert.notEqual(head, s.head);
  const r = potok(["run", "wf.yaml"], { home: s.home, cwd: tick, env: s.env });
  assert.equal(r.status, 0, r.stdout);
  const [run] = runDirs(s.home);
  assert.equal(events(run!)[0]!.head, head);
  assert.equal(readFileSync(join(run!, "steps/01-a/head"), "utf8"), `${head}\n`);
  assert.deepEqual(worktrees(s.repo), [s.repo, tick]);
});

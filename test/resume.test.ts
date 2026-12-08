import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { alive, cli, commitAll, fixture, git, gitEnv, gitRepo, potok, tempDir, testEnv, waitFor } from "./helpers.ts";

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

// Steps steer by files in the test's HOME: $MARKS counts what ran, $FLAG fixes a failing step,
// $HANG makes it hang with a grandchild whose pid goes to $PIDFILE.
const FAIL = `[ -e "$FLAG" ] || exit 3`;
const HANG = `if [ -e "$HANG" ] && [ ! -e "$FLAG" ]; then set -m; sleep 31337 & echo $! > "$PIDFILE"; wait; fi`;
const mark = (id: string) => `echo ${id} >> "$MARKS"`;

function setup(yaml: string) {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  writeFileSync(join(repo, "wf.yaml"), yaml);
  const head = commitAll(repo);
  const f = { marks: join(home, "marks"), flag: join(home, "flag"), hang: join(home, "hang"), pid: join(home, "pid"), stdin: join(home, "stdin") };
  const env = {
    ...gitEnv, MARKS: f.marks, FLAG: f.flag, HANG: f.hang, PIDFILE: f.pid,
    POTOK_CLAUDE_BIN: fixture("fake-agent.mjs"), FAKE_STREAM: fixture("claude-ok.jsonl"), FAKE_STDIN: f.stdin,
  };
  const p = (...args: string[]) => potok(args, { home, cwd: repo, env });
  const marks = () => (existsSync(f.marks) ? readFileSync(f.marks, "utf8").trim().split("\n") : []);
  const fix = () => writeFileSync(f.flag, "");
  // Starts potok in the background, for tests that kill it.
  const start = (...args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env: testEnv(home, env) });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    return { child, out: () => out, done: new Promise<number | null>((r) => child.on("close", (c) => r(c))) };
  };
  return { repo, home, head, f, env, p, marks, fix, start };
}
type Setup = ReturnType<typeof setup>;

const idOf = (out: string) => /run (\d{8}-\d{6}-[0-9a-f]{4})/.exec(out)![1]!;
const last = (out: string) => out.trim().split("\n").at(-1)!;
type Show = { status: string; dir: string; failed_step: string | null; summary: string | null; steps: { step: string; status: string; attempts: number }[] };
const show = (s: Setup, id: string) => JSON.parse(s.p("show", id, "--json").stdout) as Show;
const events = (s: Setup, id: string) => readFileSync(join(show(s, id).dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

async function grandchild(s: Setup): Promise<number> {
  await waitFor("the step's grandchild", () => existsSync(s.f.pid) && readFileSync(s.f.pid, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(s.f.pid, "utf8"));
  leaked.push(pid);
  return pid;
}

test("a serial run resumes at its failed step: same run id, the ok step kept and its value passed on", T, () => {
  const s = setup(`
name: ser
steps:
  - id: a
    run: |
      ${mark("a")}; echo '{"n": 7}' > "$POTOK_OUTPUT"
  - id: b
    run: |
      ${mark("b")}; ${FAIL}; jq -c . "$POTOK_STEP_A_OUTPUT" > "$POTOK_STEP_DIR/seen"
  - id: c
    run: |
      ${mark("c")}
`);
  const first = s.p("run", "wf.yaml");
  assert.equal(first.status, 1);
  const id = idOf(first.stdout);
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n").slice(0, 2), [`potok: ser b may have left half-done changes in ${s.repo}`, `potok: ser resumes run ${id}: rerun b, c`]);
  assert.match(last(r.stdout), new RegExp(`^potok: ser ok in \\d+s · 2 ran, 0 skipped, 1 kept · run ${id}$`));
  assert.deepEqual(s.marks(), ["a", "b", "b", "c"]);
  assert.equal(readFileSync(join(show(s, id).dir, "steps/02-b/seen"), "utf8"), '{"n":7}\n');
  const ev = events(s, id);
  assert.deepEqual(ev.filter((e) => e.type === "run_resume").map((e) => e.rerun), [["b", "c"]]);
  assert.equal(ev.filter((e) => e.type === "run_end").at(-1)!.head, s.head);
  const j = show(s, id);
  assert.deepEqual([j.status, j.failed_step, j.steps.map((x) => [x.step, x.status])], ["ok", null, [["a", "ok"], ["b", "ok"], ["c", "ok"]]]);
  // The whole run in the log, and no failed step any more.
  assert.match(s.p("log").stdout, new RegExp(`^${id} {2}ser {2}ok {2}\\d+s\\n$`));
});

test("a parallel run reruns the failed branch and what depends on it; the other branch is kept", T, () => {
  const s = setup(`
name: dag
steps:
  - id: a
    run: |
      ${mark("a")}
  - id: r1
    depends_on: [a]
    run: |
      ${mark("r1")}
  - id: r2
    depends_on: [a]
    run: |
      ${mark("r2")}; ${FAIL}
  - id: d
    run: |
      ${mark("d")}
`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /resumes run \S+: rerun r2, d\n/);
  assert.match(last(r.stdout), /· 2 ran, 0 skipped, 2 kept · /);
  assert.deepEqual(s.marks().sort(), ["a", "d", "r1", "r2", "r2"]);
});

test("attempts go on from the last one with a fresh budget", T, () => {
  const s = setup(`
name: att
steps:
  - id: a
    attempts: 2
    run: |
      ${mark("a")}; ${FAIL}
`);
  const first = s.p("run", "wf.yaml");
  assert.match(last(first.stdout), /failed at a \(exit_code\) attempt 2\/2 /);
  const id = idOf(first.stdout);
  const again = s.p("resume", id);
  assert.equal(again.status, 1);
  assert.match(again.stdout, /potok: att a failed \(exit_code\) attempt 3\/4 in /);
  assert.match(last(again.stdout), new RegExp(`failed at a \\(exit_code\\) attempt 4/4 after \\d+s: exit 3 · run ${id}$`));
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /potok: att a ok attempt 5\/6 in /);
  assert.deepEqual(readdirSync(join(show(s, id).dir, "steps/01-a")).filter((f) => f.startsWith("attempt-")).sort(), ["attempt-1", "attempt-2", "attempt-3", "attempt-4", "attempt-5"]);
  assert.equal(show(s, id).steps[0]!.attempts, 5);
  assert.equal(events(s, id).filter((e) => e.type === "run_resume").length, 2);
});

test("an if-skipped step stays skipped and the costly step after it stays kept", T, () => {
  const s = setup(`
name: sk
inputs:
  go: { default: "no" }
steps:
  - id: opt
    if: inputs.go == yes
    run: |
      ${mark("opt")}
  - id: costly
    run: |
      ${mark("costly")}
  - id: publish
    run: |
      ${mark("publish")}; ${FAIL}
`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /rerun publish\n/);
  assert.match(last(r.stdout), /· 1 ran, 0 skipped, 2 kept · /);
  assert.deepEqual(s.marks(), ["costly", "publish", "publish"]);
  assert.deepEqual(show(s, id).steps.map((x) => [x.step, x.status]), [["opt", "skipped"], ["costly", "ok"], ["publish", "ok"]]);
});

test("a rerun agent step's prompt and if read a kept step's output", T, () => {
  const s = setup(`
name: ag
steps:
  - id: a
    run: |
      ${mark("a")}; echo '{"word": "kiwi"}' > "$POTOK_OUTPUT"
    output_schema: { type: object, properties: { word: { type: string } } }
  - id: b
    if: steps.a.output.word == kiwi
    agent: claude
    prompt: say {{steps.a.output.word}}
    verify: |
      ${FAIL}
`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  writeFileSync(s.f.stdin, "");
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /potok: ag b ok attempt 2\/2 in /);
  assert.equal(readFileSync(s.f.stdin, "utf8"), "say kiwi");
  assert.deepEqual(s.marks(), ["a"]);
});

test("refusals exit 2 and append nothing; a new commit on top is accepted", T, () => {
  const s = setup(`
name: ref
steps:
  - id: a
    run: |
      ${mark("a")}; echo a > a.txt; git add a.txt; git commit -qm a
  - id: b
    run: |
      ${FAIL}
`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  const committed = git(s.repo, "rev-parse", "HEAD").stdout.trim();
  const size = () => readFileSync(join(show(s, id).dir, "events.jsonl"), "utf8").length;
  let n = size();
  const refused = (args: string[], err: RegExp) => {
    const r = s.p(...args);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, err);
    assert.equal(size(), n);
  };
  refused(["resume", "20000101-000000-beef"], /^potok: no run 20000101-000000-beef in /);
  refused(["resume"], /usage: potok resume <run-id> \[--detach\]/);
  refused(["resume", id, "--input", "x=1"], /Unknown option '--input'/);
  // a committed in the checkout: a HEAD without that commit lacks its work.
  git(s.repo, "reset", "-q", "--hard", s.head);
  refused(["resume", id], new RegExp(`^potok: run ${id} got to ${committed.slice(0, 7)}; HEAD ${s.head.slice(0, 7)} does not contain it\\n$`));
  git(s.repo, "checkout", "-q", "--orphan", "other");
  commitAll(s.repo);
  refused(["resume", id], /does not contain it/);
  git(s.repo, "checkout", "-q", "-f", committed);
  writeFileSync(join(s.repo, "wf.yaml"), `${readFileSync(join(s.repo, "wf.yaml"), "utf8")}\n`);
  refused(["resume", id], new RegExp(`^potok: wf.yaml changed since run ${id}; run it from the start\\n$`));
  git(s.repo, "checkout", "-q", "wf.yaml");
  // Another repository has its own runs.
  const other = gitRepo();
  const r = potok(["resume", id], { home: s.home, cwd: other });
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`^potok: run ${id} is not a run of this repository\\n$`));
  // A fix committed on top is fine.
  writeFileSync(join(s.repo, "fix.txt"), "fix\n");
  commitAll(s.repo);
  s.fix();
  assert.equal(s.p("resume", id).status, 0);
  n = size();
  refused(["resume", id], new RegExp(`^potok: run ${id} ended ok; nothing to resume\\n$`));
  refused(["resume", id, "--detach"], /ended ok; nothing to resume/);
  assert.deepEqual(s.marks(), ["a"]);
});

test("a run recorded before resume existed is refused", T, () => {
  const s = setup(`name: old\nsteps:\n  - id: a\n    run: |\n      ${FAIL}\n`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  const file = join(show(s, id).dir, "events.jsonl");
  writeFileSync(file, readFileSync(file, "utf8").replace(/"file_hash":"[0-9a-f]+",/, ""));
  const r = s.p("resume", id);
  assert.equal(r.status, 2);
  assert.match(r.stderr, new RegExp(`^potok: run ${id} was recorded before resume existed; run it from the start\\n$`));
});

test("a resume while the workflow runs is busy: exit 75", T, async () => {
  const s = setup(`name: bz\nsteps:\n  - id: a\n    run: |\n      ${HANG}\n      ${FAIL}\n`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  writeFileSync(s.f.hang, "");
  const other = s.start("run", "wf.yaml");
  await waitFor("the other run", () => other.out().includes(" run "));
  const r = s.p("resume", id);
  assert.equal(r.status, 75);
  assert.equal(r.stdout, `potok: bz busy: run ${idOf(other.out())} still running\n`);
  other.child.kill("SIGTERM");
  await other.done;
});

test("a lost run resumes: its orphan is killed and the lost attempt is followed by the next", T, async () => {
  const s = setup(`
name: lo
steps:
  - id: a
    run: |
      ${mark("a")}
  - id: b
    run: |
      ${HANG}
`);
  writeFileSync(s.f.hang, "");
  const first = s.start("run", "wf.yaml");
  const pid = await grandchild(s);
  const id = idOf(first.out());
  await waitFor("b's step_start", () => events(s, id).some((e) => e.type === "step_start" && e.step === "b"));
  first.child.kill("SIGKILL");
  await first.done;
  assert.equal(show(s, id).status, "lost");
  assert.ok(alive(pid));
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  await waitFor("the orphan to die", () => !alive(pid));
  assert.match(r.stdout, /rerun b\n/);
  assert.deepEqual(events(s, id).filter((e) => e.step === "b").map((e) => [e.type, e.attempt]), [["step_start", 1], ["step_start", 2], ["step_end", 2]]);
  assert.ok(existsSync(join(show(s, id).dir, "steps/02-b/attempt-2")));
  assert.equal(show(s, id).status, "ok");
  assert.deepEqual(s.marks(), ["a"]);
});

test("a resume killed before a descendant starts: the next resume reruns the descendant", T, async () => {
  const s = setup(`
name: kd
steps:
  - id: a
    run: |
      ${mark("a")}
  - id: b
    continue_on_error: true
    run: |
      ${HANG}
      ${FAIL}
  - id: c
    run: |
      ${mark("c")}
`);
  const first = s.p("run", "wf.yaml");
  assert.match(last(first.stdout), /ok_with_errors .*, failed: b · /);
  const id = idOf(first.stdout);
  writeFileSync(s.f.hang, "");
  const second = s.start("resume", id);
  const pid = await grandchild(s);
  await waitFor("b's step_start", () => events(s, id).filter((e) => e.type === "step_start" && e.step === "b").length === 2);
  second.child.kill("SIGKILL");
  await second.done;
  assert.equal(show(s, id).status, "lost");
  assert.match(s.p("log").stdout, new RegExp(`^${id} {2}kd {2}lost {2}`));
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  await waitFor("the orphan to die", () => !alive(pid));
  assert.match(r.stdout, /rerun b, c\n/);
  assert.deepEqual(s.marks(), ["a", "c", "c"]);
  assert.equal(show(s, id).status, "ok");
});

test("two resumes at once: one runs, the other is busy or finds nothing to resume", T, async () => {
  const s = setup(`name: two\nsteps:\n  - id: a\n    run: |\n      ${mark("a")}; ${FAIL}\n`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  s.fix();
  const [x, y] = [s.start("resume", id), s.start("resume", id)];
  const codes = (await Promise.all([x.done, y.done])).sort();
  assert.ok(JSON.stringify(codes) === "[0,2]" || JSON.stringify(codes) === "[0,75]", JSON.stringify(codes));
  assert.equal(events(s, id).filter((e) => e.type === "run_resume").length, 1);
  assert.deepEqual(s.marks(), ["a", "a"]);
});

// isolate: worktree. Steps commit as gitEnv's author.
const worktrees = (repo: string) => git(repo, "worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));

test("a rerun isolated step gets a fresh worktree at the resume's HEAD; a kept one's is reused, then removed", T, () => {
  const s = setup(`
name: iso
steps:
  - id: k
    depends_on: []
    isolate: worktree
    run: |
      ${mark("k")}; echo k > k.txt
  - id: f
    depends_on: []
    isolate: worktree
    run: |
      ${mark("f")}; echo junk > junk.txt; [ -e fixed.txt ]
  - id: d
    run: cat "$POTOK_STEP_K_DIR/wt/k.txt" "$POTOK_STEP_F_DIR/wt/fixed.txt" > "$POTOK_STEP_DIR/both"
`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  const dir = show(s, id).dir;
  assert.equal(worktrees(s.repo).length, 3);
  writeFileSync(join(s.repo, "fixed.txt"), "fixed\n");
  const fixed = commitAll(s.repo);
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /half-done/);
  assert.match(r.stdout, /rerun f, d\n/);
  assert.equal(readFileSync(join(dir, "steps/03-d/both"), "utf8"), "k\nfixed\n");
  assert.deepEqual(s.marks().sort(), ["f", "f", "k"]);
  assert.equal(events(s, id).filter((e) => e.type === "step_end" && e.step === "f").at(-1)!.commit, fixed);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
  assert.ok(!existsSync(join(dir, "steps/01-k/wt")) && !existsSync(join(dir, "steps/02-f/wt")));
});

test("after ok_with_errors, a kept isolated step whose worktree was removed reruns", T, () => {
  const s = setup(`
name: owe
steps:
  - id: i
    depends_on: []
    isolate: worktree
    run: |
      ${mark("i")}; echo i > i.txt
  - id: e
    depends_on: []
    continue_on_error: true
    run: |
      ${mark("e")}; ${FAIL}
  - id: u
    depends_on: []
    run: |
      ${mark("u")}
`);
  const first = s.p("run", "wf.yaml");
  assert.match(last(first.stdout), /ok_with_errors/);
  const id = idOf(first.stdout);
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /rerun i, e\n/);
  assert.match(last(r.stdout), /^potok: owe ok in \d+s · 2 ran, 0 skipped, 1 kept · /);
  assert.deepEqual(s.marks().sort(), ["e", "e", "i", "i", "u"]);
  assert.deepEqual(worktrees(s.repo), [s.repo]);
});

test("a run from a removed linked worktree resumes from the main checkout", T, () => {
  const s = setup(`
name: lw
steps:
  - id: a
    run: |
      ${mark("a")}
  - id: b
    run: |
      ${FAIL}
`);
  const wt = join(tempDir(), "wt");
  git(s.repo, "worktree", "add", "-q", "--detach", wt);
  const first = potok(["run", "wf.yaml"], { home: s.home, cwd: wt, env: s.env });
  assert.equal(first.status, 1);
  git(s.repo, "worktree", "remove", "--force", wt);
  const id = idOf(first.stdout);
  s.fix();
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(r.stdout.split("\n").slice(0, 2), [`potok: lw b may have left half-done changes in ${wt}`, `potok: lw run ${id} ran in ${wt}; uncommitted changes of its kept steps are not in this checkout`]);
  assert.deepEqual(s.marks(), ["a"]);
});

test("a workflow file outside the repo is found by its path: resume works from a checkout at another depth, and refuses a changed file", T, () => {
  const s = setup("name: unused\nsteps:\n  - id: a\n    run: \"true\"\n");
  const file = join(tempDir(), "out.yaml");
  writeFileSync(file, `name: out\nsteps:\n  - id: a\n    run: |\n      ${mark("a")}; ${FAIL}\n`);
  const deep = join(tempDir(), "x", "y", "wt");
  git(s.repo, "worktree", "add", "-q", "--detach", deep);
  const first = potok(["run", file], { home: s.home, cwd: deep, env: s.env });
  assert.equal(first.status, 1, first.stdout);
  const id = idOf(first.stdout);
  s.fix();
  writeFileSync(file, `${readFileSync(file, "utf8")}# edited\n`);
  const refused = s.p("resume", id);
  assert.equal(refused.status, 2);
  assert.equal(refused.stderr, `potok: ${file} changed since run ${id}; run it from the start\n`);
  writeFileSync(file, readFileSync(file, "utf8").replace("# edited\n", ""));
  const r = s.p("resume", id);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(s.marks(), ["a", "a"]);
});

test("--detach prints the run id and the resume goes on; busy and refusals print their reason", T, async () => {
  const s = setup(`name: dt\nsteps:\n  - id: a\n    run: |\n      ${HANG}\n      ${FAIL}\n`);
  const id = idOf(s.p("run", "wf.yaml").stdout);
  s.fix();
  const r = s.p("resume", id, "--detach");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `potok: dt resumed run ${id}\n`);
  await waitFor("the resume to end", () => show(s, id).status !== "running", 20_000);
  assert.equal(show(s, id).status, "ok");
  const ok = s.p("resume", id, "--detach");
  assert.equal(ok.status, 2);
  assert.equal(ok.stderr, `potok: run ${id} ended ok; nothing to resume\n`);
  // Busy: a failed run, then another run of the workflow that hangs.
  rmSync(s.f.flag);
  const fails = s.p("run", "wf.yaml");
  assert.equal(fails.status, 1);
  writeFileSync(s.f.hang, "");
  const other = s.start("run", "wf.yaml");
  await grandchild(s);
  const busy = s.p("resume", idOf(fails.stdout), "--detach");
  assert.equal(busy.status, 75);
  assert.equal(busy.stdout, `potok: dt busy: run ${idOf(other.out())} still running\n`);
  other.child.kill("SIGTERM");
  await other.done;
});

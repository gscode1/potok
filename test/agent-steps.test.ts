import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { alive, cli, commitAll, fixture, gitRepo, potok, tempDir, testEnv, waitFor } from "./helpers.ts";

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

function setup(yaml: string, env: Record<string, string> = {}) {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  writeFileSync(join(repo, "wf.yaml"), yaml);
  const files = { pids: join(home, "pids.json"), stdin: join(home, "stdin.txt"), argv: join(home, "argv.json"), pidFile: join(home, "pid") };
  return {
    repo, home, files,
    env: { POTOK_CLAUDE_BIN: fixture("fake-agent.mjs"), FAKE_STREAM: fixture("claude-ok.jsonl"), FAKE_PIDS: files.pids, FAKE_STDIN: files.stdin, FAKE_ARGV: files.argv, PIDFILE: files.pidFile, ...env },
  };
}

type Setup = ReturnType<typeof setup>;
const run = (s: Setup, ...args: string[]) => potok(["run", "wf.yaml", ...args], { home: s.home, cwd: s.repo, env: s.env });

function runDir(home: string): string {
  const root = join(home, ".local/state/potok");
  const key = readdirSync(root)[0]!;
  const wf = readdirSync(join(root, key))[0]!;
  const id = readdirSync(join(root, key, wf)).find((f) => f !== "lock")!;
  return join(root, key, wf, id);
}

const events = (s: Setup) => readFileSync(join(runDir(s.home), "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

function start(s: Setup) {
  const child = spawn(process.execPath, [cli, "run", "wf.yaml"], { cwd: s.repo, env: testEnv(s.home, s.env) });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  return { child, out: () => out, done: new Promise<number | null>((r) => child.on("close", (c) => r(c))) };
}

async function hangingAgent(s: Setup): Promise<{ agent: number; grandchild: number }> {
  await waitFor("the fake agent", () => existsSync(s.files.pids));
  const pids = JSON.parse(readFileSync(s.files.pids, "utf8")) as { agent: number; grandchild: number };
  leaked.push(pids.agent, pids.grandchild);
  return pids;
}

test("an agent step gets its templated prompt; its output feeds later steps", T, () => {
  const s = setup(`
name: ag
inputs:
  who: { default: world }
steps:
  - id: a
    run: |
      echo '{"word": "kiwi"}' > "$POTOK_OUTPUT"
  - id: b
    agent: claude
    model: haiku
    thinking: medium
    permission: read
    prompt: "Say {{steps.a.output.word}} to {{inputs.who}}; files in {{steps.a.dir}}. Keep {{ .Go }}."
  - id: c
    if: steps.b.status == ok
    run: |
      cat "$POTOK_STEP_B_OUTPUT" > "$POTOK_OUTPUT"
`);
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout.trim().split("\n").at(-1)!, /^potok: ag ok in \d+s · 3 ran, 0 skipped · <\$0\.01 · run /);
  const dir = runDir(s.home);
  const want = `Say kiwi to world; files in ${join(dir, "steps/01-a")}. Keep {{ .Go }}.`;
  assert.equal(readFileSync(join(dir, "steps/02-b/prompt.md"), "utf8"), want);
  assert.equal(readFileSync(s.files.stdin, "utf8"), want);
  const argv = JSON.parse(readFileSync(s.files.argv, "utf8")) as string[];
  assert.equal(argv[argv.indexOf("--effort") + 1], "medium");
  assert.equal(JSON.parse(readFileSync(join(dir, "steps/03-c/output.json"), "utf8")), "done");
  assert.deepEqual(readdirSync(join(dir, "steps/02-b/attempt-1")).sort(), ["agent.log", "out.jsonl", "output.json", "prompt.md", "result.json"]);
  const end = events(s).find((e) => e.type === "step_end" && e.step === "b")!;
  assert.equal(end.status, "ok");
  assert.ok(Number(end.cost) > 0);
  const id = dir.split("/").at(-1)!;
  assert.match(potok(["show", id], { home: s.home, cwd: s.repo }).stdout, /\n {2}b +ok +\S+ · claude haiku medium · /);
  const shown = JSON.parse(potok(["show", id, "--json"], { home: s.home, cwd: s.repo }).stdout) as { steps: { step: string; model?: string; thinking?: string }[] };
  assert.deepEqual(shown.steps.filter((x) => x.model).map((x) => [x.step, x.model, x.thinking]), [["b", "haiku", "medium"]]);
});

test("a model starting with a dash reaches the agent; potok agent's stderr stays in agent.log", T, () => {
  const s = setup(`name: dash\nsteps:\n  - id: a\n    agent: claude\n    model: "-x"\n    prompt: hi\n`, { FAKE_STREAM: fixture("claude-bad-model.jsonl") });
  const r = run(s);
  assert.equal(r.status, 1);
  const argv = JSON.parse(readFileSync(s.files.argv, "utf8")) as string[];
  assert.equal(argv[argv.indexOf("--model") + 1], "-x");
  assert.equal(events(s).find((e) => e.type === "step_end")!.error, "agent_error");
  assert.match(readFileSync(join(runDir(s.home), "steps/01-a/attempt-1/agent.log"), "utf8"), /\npotok agent: agent_error: .+\n$/);
});

test("a reported cost of 0 reaches step_end as 0, not null", T, () => {
  const stream = join(tempDir("potok-stream-"), "pi.jsonl");
  writeFileSync(stream, readFileSync(fixture("pi-ok.jsonl"), "utf8").replace('"total":0.00099', '"total":0'));
  const s = setup("name: free\nsteps:\n  - id: b\n    agent: pi\n    prompt: hi\n", { POTOK_PI_BIN: fixture("fake-agent.mjs"), FAKE_STREAM: stream });
  assert.equal(run(s).status, 0);
  assert.equal(events(s).find((e) => e.type === "step_end")!.cost, 0);
});

test("output_schema: the agent's checked JSON is the output", T, () => {
  const s = setup(`
name: sch
steps:
  - id: b
    agent: claude
    prompt: Give a word and a number.
    output_schema:
      type: object
      required: [word, n]
      properties: { word: { type: string }, n: { type: integer } }
  - id: c
    if: steps.b.output.n == 6
    run: echo yes
`, { FAKE_STREAM: fixture("claude-schema-ok.jsonl") });
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /sch c ok/);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir(s.home), "steps/01-b/output.json"), "utf8")), { word: "banana", n: 6 });
});

test("verify fails twice: attempt 3 is told why, and passes", T, () => {
  const s = setup(`
name: ver
steps:
  - id: fix
    agent: claude
    prompt: Fix it.
    attempts: 3
    verify: |
      n=$(cat "$POTOK_RUN_DIR/n" 2>/dev/null || echo 0); echo $((n+1)) > "$POTOK_RUN_DIR/n"
      echo "still failing $n"; [ "$n" -ge 2 ]
`);
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ver fix failed \(verify_failed\) attempt 1\/3[^\n]*\n[^\n]*attempt 2\/3[^\n]*\npotok: ver fix ok attempt 3\/3/);
  const dir = join(runDir(s.home), "steps/01-fix");
  assert.equal(readFileSync(join(dir, "attempt-1/prompt.md"), "utf8"), "Fix it.");
  assert.equal(readFileSync(join(dir, "attempt-3/prompt.md"), "utf8"),
    "Fix it.\n\n## Previous attempt failed\n\nverify_failed: verify exit 1: still failing 1\n\nThe last 4 KB of the verify output:\n\n```\nstill failing 1\n```\n");
  assert.deepEqual(events(s).filter((e) => e.type === "verify").map((e) => e.exit), [1, 1, 0]);
});

test("an isolated agent step and its verify run in the step's worktree", T, () => {
  const s = setup(`name: iso\nsteps:\n  - id: a\n    agent: claude\n    isolate: worktree\n    prompt: Edit.\n    verify: test -e made && pwd > "$POTOK_STEP_DIR/verify-pwd"\n`,
    { FAKE_RUN: `pwd > "$POTOK_STEP_DIR/agent-pwd"; touch made` });
  commitAll(s.repo);
  const r = run(s);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const dir = join(runDir(s.home), "steps/01-a");
  assert.equal(readFileSync(join(dir, "agent-pwd"), "utf8"), `${join(dir, "wt")}\n`);
  assert.equal(readFileSync(join(dir, "verify-pwd"), "utf8"), `${join(dir, "wt")}\n`);
  assert.ok(!existsSync(join(s.repo, "made")));
});

test("a missing agent is a spawn_error and is not retried", T, () => {
  const s = setup(`name: sp\nsteps:\n  - id: a\n    agent: claude\n    prompt: hi\n    attempts: 3\n    verify: "true"\n`, { POTOK_CLAUDE_BIN: "/nonexistent/claude" });
  const r = run(s);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /failed at a \(spawn_error\) attempt 1\/3 after \d+s: could not start claude/);
  assert.deepEqual(readdirSync(join(runDir(s.home), "steps/01-a")).filter((f) => f.startsWith("attempt")), ["attempt-1"]);
});

test("potok agent dying without result.json is internal", T, async () => {
  const s = setup(`name: in\nsteps:\n  - id: a\n    agent: claude\n    prompt: hi\n    attempts: 2\n`, { FAKE_HANG: "1" });
  const r = start(s);
  await hangingAgent(s);
  await waitFor("step_start", () => existsSync(join(s.home, ".local")) && events(s).some((e) => e.type === "step_start"));
  const wrapper = Number(events(s).find((e) => e.type === "step_start")!.pid);
  process.kill(wrapper, "SIGKILL");
  assert.equal(await r.done, 1);
  assert.match(r.out(), /failed at a \(internal\) attempt 1\/2 after \d+s: potok agent ended \(exit null\) without result.json/);
});

test("SIGTERM during attempt 1: killed, no attempt 2, the agent's tree dies", T, async () => {
  const s = setup(`name: t1\nsteps:\n  - id: a\n    agent: claude\n    prompt: hi\n    attempts: 2\n`, { FAKE_HANG: "1" });
  const r = start(s);
  const pids = await hangingAgent(s);
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  assert.match(r.out().trim().split("\n").at(-1)!, /^potok: t1 failed at a \(killed\) attempt 1\/2 after \d+s: stopped by SIGTERM/);
  await waitFor("the agent and its grandchild to die", () => !alive(pids.agent) && !alive(pids.grandchild));
  assert.ok(!existsSync(join(runDir(s.home), "steps/01-a/attempt-2")));
});

test("SIGTERM during verify kills the verify tree", T, async () => {
  const s = setup(`
name: tv
steps:
  - id: a
    agent: claude
    prompt: hi
    attempts: 2
    verify: |
      set -m; sleep 31337 & echo $! > "$PIDFILE"; wait
`);
  const r = start(s);
  await waitFor("verify's grandchild", () => existsSync(s.files.pidFile) && readFileSync(s.files.pidFile, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(s.files.pidFile, "utf8"));
  leaked.push(pid);
  r.child.kill("SIGTERM");
  assert.equal(await r.done, 1);
  await waitFor("verify's grandchild to die", () => !alive(pid));
  const ev = events(s);
  assert.ok(ev.some((e) => e.type === "verify_start"));
  assert.deepEqual(ev.slice(-2).map((e) => [e.type, e.error]), [["step_end", "killed"], ["run_end", "killed"]]);
  assert.ok(!existsSync(join(runDir(s.home), "steps/01-a/attempt-2")));
});

test("a lost run with a step in verify and a sibling running: the next run kills both trees", T, async () => {
  const hang = (file: string) => `[ -n "$HANG" ] || exit 0; set -m; sleep 31337 & echo $! > "${file}"; wait`;
  const s = setup(`
name: lv
steps:
  - id: a
    agent: claude
    prompt: hi
    verify: |
      ${hang("$PIDFILE")}
  - id: b
    depends_on: []
    run: |
      ${hang("$PIDFILE.b")}
`, { HANG: "1" });
  const r = start(s);
  const pid = async (file: string) => {
    await waitFor(file, () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
    leaked.push(Number(readFileSync(file, "utf8")));
    return Number(readFileSync(file, "utf8"));
  };
  const pids = [await pid(s.files.pidFile), await pid(`${s.files.pidFile}.b`)];
  await waitFor("verify_start and b's step_start", () => events(s).some((e) => e.type === "verify_start") && events(s).some((e) => e.type === "step_start" && e.step === "b"));
  r.child.kill("SIGKILL");
  await r.done;
  assert.ok(pids.every(alive), "the steps outlive their runner");
  const next = potok(["run", "wf.yaml"], { home: s.home, cwd: s.repo, env: { ...s.env, HANG: "" } });
  assert.equal(next.status, 0, next.stdout);
  await waitFor("the lost run's trees to die", () => pids.every((p) => !alive(p)));
});

test("--dry-run prints steps and prompts and touches no state", T, () => {
  const s = setup(`
name: dry
inputs:
  who: { required: true }
steps:
  - id: a
    run: echo hi
  - id: b
    if: steps.a.status == ok
    agent: pi
    prompt: "Hello {{inputs.who}}, see {{steps.a.output}}"
`);
  const r = run(s, "--dry-run", "--input", "who=ann");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "--- 1. a (shell) · timeout 30m\necho hi\n--- 2. b (agent pi, edit) · if steps.a.status == ok · timeout 30m\nHello ann, see <steps.a.output>\n");
  assert.ok(!existsSync(join(s.home, ".local")));
});

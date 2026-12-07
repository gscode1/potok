import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
const fixture = (name: string) => new URL(`fixtures/${name}`, import.meta.url).pathname;
const fake = fixture("fake-agent.mjs");
const okStream = fixture("claude-ok.jsonl");
const badModelStream = fixture("claude-bad-model.jsonl");
// Recorded from real pi calls in pi-projects (test/fixtures), copied unchanged.
const piOk = fixture("pi-ok.jsonl");
const piKilled = fixture("pi-killed.jsonl");
const piModelError = fixture("pi-model-error.jsonl");

interface Result {
  status: string;
  error: string | null;
  message: string;
  session_id: string;
  exit_code: number | null;
  tokens: { input: number; output: number } | null;
  cost: number | null;
}

// Each test gets its own HOME, so the default folder never touches the real ~/.local/state/potok.
function setup(env: Record<string, string> = {}, agent = "claude") {
  const tmp = mkdtempSync(join(tmpdir(), "potok-agent-"));
  const promptFile = join(tmp, "prompt.md");
  writeFileSync(promptFile, "/say done");
  const dir = join(tmp, "run");
  const fullEnv = { ...process.env, HOME: tmp, POTOK_CLAUDE_BIN: fake, POTOK_PI_BIN: fake, FAKE_ARGV: join(tmp, "argv.json"), FAKE_PIDS: join(tmp, "pids.json"), FAKE_STDIN: join(tmp, "stdin.txt"), ...env };
  const start = (...extra: string[]) => {
    const child = spawn(process.execPath, [cli, "agent", "--agent", agent, "--prompt-file", promptFile, "--dir", dir, ...extra], { env: fullEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b));
    child.stderr.on("data", (b: Buffer) => (stderr += b));
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((res) => child.on("close", (code) => res({ code, stdout, stderr })));
    return { child, done };
  };
  const result = (): Result => JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  const pids = async (): Promise<{ agent: number; grandchild: number }> => {
    await until(() => existsSync(fullEnv.FAKE_PIDS));
    return JSON.parse(readFileSync(fullEnv.FAKE_PIDS, "utf8"));
  };
  const stdin = () => readFileSync(fullEnv.FAKE_STDIN, "utf8");
  return { tmp, dir, stdin, start, run: (...extra: string[]) => start(...extra).done, result, pids, argv: (): string[] => JSON.parse(readFileSync(fullEnv.FAKE_ARGV, "utf8")) };
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Gone or a zombie: on Linux an orphan can stay a zombie until its new parent reaps it.
function dead(pid: number): boolean {
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return r.status !== 0 || r.stdout.trim() === "" || r.stdout.trim().startsWith("Z");
}

function streamFile(lines: string[]): string {
  const file = join(mkdtempSync(join(tmpdir(), "potok-stream-")), "stream.jsonl");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

const T = { timeout: 30_000 };

test("success: final message on stdout and files in --dir", T, async () => {
  const s = setup({ FAKE_STREAM: okStream });
  const r = await s.run("--model", "haiku");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "done\n");
  const res = s.result();
  assert.equal(res.status, "ok");
  assert.equal(res.error, null);
  assert.ok(res.tokens && res.tokens.output === 79);
  assert.ok(res.cost && res.cost > 0);
  assert.equal(JSON.parse(readFileSync(join(s.dir, "output.json"), "utf8")), "done");
  assert.equal(readFileSync(join(s.dir, "prompt.md"), "utf8"), "/say done");
  assert.match(readFileSync(join(s.dir, "out.jsonl"), "utf8"), /"type":"result"/);
  const argv = s.argv();
  assert.deepEqual(argv.slice(0, 4), ["-p", "--output-format", "stream-json", "--verbose"]);
  assert.equal(argv[argv.indexOf("--model") + 1], "haiku");
  assert.equal(argv[argv.indexOf("--session-id") + 1], res.session_id);
  assert.ok(!argv.some((a) => a.includes("say done")), "the prompt is not in argv, where ps shows it");
  assert.equal(s.stdin(), " /say done"); // a leading slash would be a slash command
  assert.equal(statSync(s.dir).mode & 0o777, 0o700);
});

test("default folder is a new 0700 folder under ~/.local/state/potok/agent", T, async () => {
  const s = setup({ FAKE_STREAM: okStream });
  const tmp = s.tmp;
  const r = await new Promise<number | null>((res) => {
    const child = spawn(process.execPath, [cli, "agent", "--agent", "claude", "--prompt-file", join(tmp, "prompt.md")], {
      env: { ...process.env, HOME: tmp, POTOK_CLAUDE_BIN: fake, FAKE_STREAM: okStream },
      stdio: "ignore",
    });
    child.on("close", res);
  });
  assert.equal(r, 0);
  const root = join(tmp, ".local", "state", "potok", "agent");
  const [run] = readdirSync(root);
  assert.match(run!, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  for (const d of [join(tmp, ".local", "state", "potok"), join(root, run!)]) assert.equal(statSync(d).mode & 0o777, 0o700);
});

test("model error: is_error decides, whatever the exit code", T, async () => {
  for (const exit of ["1", "0"]) {
    const s = setup({ FAKE_STREAM: badModelStream, FAKE_EXIT: exit });
    const r = await s.run();
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    const res = s.result();
    assert.equal(res.status, "failed");
    assert.equal(res.error, "agent_error");
    assert.match(res.message, /^There's an issue with the selected model/);
    assert.match(r.stderr, /agent_error: There's an issue.*\n$/);
    assert.equal(JSON.parse(readFileSync(join(s.dir, "output.json"), "utf8")), null);
  }
});

test("a success event stands even with a non-zero exit", T, async () => {
  const s = setup({ FAKE_STREAM: okStream, FAKE_EXIT: "1" });
  const r = await s.run();
  assert.equal(r.code, 0);
  assert.equal(s.result().exit_code, 1);
});

test("no result event fails, with exit 0 or exit 1", T, async () => {
  const truncated = readFileSync(okStream, "utf8").trim().split("\n").slice(0, -1);
  for (const exit of ["0", "1"]) {
    const s = setup({ FAKE_STREAM: streamFile(truncated), FAKE_EXIT: exit, FAKE_TEXT: "Not logged in" });
    const r = await s.run();
    assert.equal(r.code, 1);
    const res = s.result();
    assert.equal(res.error, "agent_error");
    assert.match(res.message, new RegExp(`without a final event \\(exit ${exit}\\): Not logged in`));
  }
});

test("two result events: texts joined, any error fails", T, async () => {
  const lines = readFileSync(okStream, "utf8").trim().split("\n");
  const last = JSON.parse(lines.at(-1)!);
  const followUp = JSON.stringify({ ...last, result: "follow-up" });
  const ok = setup({ FAKE_STREAM: streamFile([...lines, followUp]) });
  const r = await ok.run();
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "done\n\nfollow-up\n");
  const bad = setup({ FAKE_STREAM: streamFile([...lines, JSON.stringify({ ...last, is_error: true, result: "boom" })]) });
  const r2 = await bad.run();
  assert.equal(r2.code, 1);
  assert.match(bad.result().message, /boom/);
});

test("missing agent binary is a spawn_error", T, async () => {
  const s = setup({ POTOK_CLAUDE_BIN: "/nonexistent/claude" });
  const r = await s.run();
  assert.equal(r.code, 1);
  assert.equal(s.result().error, "spawn_error");
  assert.match(s.result().message, /ENOENT/);
});

test("timeout kills the tree, grandchild included", T, async () => {
  const s = setup({ FAKE_HANG: "1" });
  const r = s.start("--timeout", "1s");
  const p = await s.pids();
  assert.equal((await r.done).code, 1);
  assert.equal(s.result().error, "timeout");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("SIGTERM to potok kills the tree and records killed", T, async () => {
  const s = setup({ FAKE_HANG: "1" });
  const r = s.start();
  const p = await s.pids();
  assert.ok(!dead(p.grandchild));
  r.child.kill("SIGTERM");
  assert.equal((await r.done).code, 1);
  assert.equal(s.result().error, "killed");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("an agent ignoring SIGTERM gets SIGKILL after the grace", T, async () => {
  const s = setup({ FAKE_HANG: "1", FAKE_IGNORE_TERM: "1" });
  const r = s.start();
  const p = await s.pids();
  const t0 = Date.now();
  r.child.kill("SIGTERM");
  assert.equal((await r.done).code, 1);
  assert.ok(Date.now() - t0 >= 1900, "waited for the grace");
  const res = s.result();
  assert.equal(res.error, "killed");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("a kill after the success event keeps the success", T, async () => {
  const s = setup({ FAKE_STREAM: okStream, FAKE_HANG: "1" });
  const r = s.start();
  const p = await s.pids();
  r.child.kill("SIGTERM");
  const out = await r.done;
  assert.equal(out.code, 0);
  assert.equal(out.stdout, "done\n");
  assert.equal(s.result().status, "ok");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("bad usage exits 2", T, async () => {
  const s = setup();
  for (const args of [["--agent", "nope"], ["--timeout", "soon"], ["--permission", "all"], ["--cwd", join(s.tmp, "missing")], ["--bogus"]]) {
    const r = await s.run(...args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /usage: potok agent/);
  }
});

test("claude --permission read: only read tools, no shell", T, async () => {
  const s = setup({ FAKE_STREAM: okStream });
  assert.equal((await s.run("--permission", "read")).code, 0);
  const argv = s.argv();
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(argv[argv.indexOf("--allowedTools") + 1], "Read,Grep,Glob");
  assert.equal(argv[argv.indexOf("--settings") + 1], '{"disableAllHooks":true}');
  const edit = setup({ FAKE_STREAM: okStream });
  assert.equal((await edit.run()).code, 0);
  assert.ok(!edit.argv().includes("--tools") && !edit.argv().includes("--settings"));
  assert.match(edit.argv()[edit.argv().indexOf("--allowedTools") + 1]!, /Bash/);
});

test("pi: last assistant message on stdout, prompt on stdin", T, async () => {
  const s = setup({ FAKE_STREAM: piOk }, "pi");
  const r = await s.run("--model", "openai-codex/gpt-5.5-mini");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "PELICAN-7\n");
  const res = s.result();
  assert.equal(res.status, "ok");
  assert.deepEqual(res.tokens, { input: 185 + 2560, output: 9 });
  assert.equal(res.cost, 0.00099);
  const argv = s.argv();
  assert.deepEqual(argv.slice(0, 3), ["-p", "--mode", "json"]);
  assert.equal(argv[argv.indexOf("--session-id") + 1], res.session_id);
  assert.equal(argv[argv.indexOf("--model") + 1], "openai-codex/gpt-5.5-mini");
  assert.ok(!argv.includes("--tools"));
  assert.equal(s.stdin(), " /say done");
});

test("pi --permission read: read tools only", T, async () => {
  const s = setup({ FAKE_STREAM: piOk }, "pi");
  assert.equal((await s.run("--permission", "read")).code, 0);
  const argv = s.argv();
  assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.ok(argv.includes("--no-approve"));
});

test("pi: a model error fails although pi exits 0", T, async () => {
  const s = setup({ FAKE_STREAM: piModelError, FAKE_EXIT: "0" }, "pi");
  const r = await s.run();
  assert.equal(r.code, 1);
  assert.equal(s.result().error, "agent_error");
  assert.match(s.result().message, /nonexistent-9/);
});

test("pi: a cut-off answer or no agent_end fails", T, async () => {
  const ok = readFileSync(piOk, "utf8").trim().split("\n");
  const cut = ok[1]!.replace('"stopReason":"stop"', '"stopReason":"length"');
  const s = setup({ FAKE_STREAM: streamFile([ok[0]!, cut, ok[2]!]) }, "pi");
  assert.equal((await s.run()).code, 1);
  assert.match(s.result().message, /truncated/);
  const k = setup({ FAKE_STREAM: piKilled }, "pi");
  assert.equal((await k.run()).code, 1);
  assert.equal(k.result().error, "agent_error");
  assert.match(k.result().message, /pi ended without a final event \(exit 0\)/);
});

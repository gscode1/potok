import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentEnv } from "@gscode1/agent-adapters/proc";
import { childEnv } from "../src/agent.ts";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
const fixture = (name: string) => new URL(`fixtures/${name}`, import.meta.url).pathname;
const fake = fixture("fake-agent.mjs");
const okStream = fixture("claude-ok.jsonl");
const badModelStream = fixture("claude-bad-model.jsonl");
// Recorded from real pi calls in pi-projects (test/fixtures), copied unchanged.
const piOk = fixture("pi-ok.jsonl");
const piKilled = fixture("pi-killed.jsonl");
const piModelError = fixture("pi-model-error.jsonl");
// Recorded from real claude calls with --json-schema: a first call, then a --resume with --tools "".
const schemaOkStream = fixture("claude-schema-ok.jsonl");
const reaskOkStream = fixture("claude-reask-ok.jsonl");
// Recorded from real codex 0.174.0 calls with potok's argv; paths scrubbed to /work/repo.
const codexOk = fixture("codex-ok.jsonl");
const codexBadModel = fixture("codex-bad-model.jsonl");
const codexKilled = fixture("codex-killed.jsonl");
// Recorded from real agy 1.5.25 calls with potok's argv; paths scrubbed to /work/repo, init's tool list trimmed.
// agy-schema-first and agy-reask are the two calls of one forced re-ask. agy-reask-json-schema is an older
// re-ask with --json-schema, whose structured_output wrapped the answer; agy-missing-conv resumes an unknown id.
const agyOk = fixture("agy-ok.jsonl");
const agyBadModel = fixture("agy-bad-model.jsonl");
const agyKilled = fixture("agy-killed.jsonl");
const agySchemaFirst = fixture("agy-schema-first.jsonl");
const agyReask = fixture("agy-reask.jsonl");
// Recorded from real opencode 2.4.4 calls with potok's argv; paths scrubbed to /work/repo and /home/user.
// opencode-schema-first and opencode-reask are the two calls of one forced re-ask; opencode-killed got SIGTERM while
// a background shell job held the turn open after its `stop`; opencode-background waited for its job, then stopped.
const ocOk = fixture("opencode-ok.jsonl");
const ocTool = fixture("opencode-tool.jsonl");
const ocKilled = fixture("opencode-killed.jsonl");
const SCHEMA = { type: "object", properties: { word: { type: "string" }, n: { type: "integer" } }, required: ["word", "n"], additionalProperties: false };

interface Result {
  status: string;
  error: string | null;
  message: string;
  session_id: string;
  exit_code: number | null;
  tokens: { input: number; output: number } | null;
  cost: number | null;
  reask: { ok: boolean } | null;
  permission_denied: string[];
}

// Each test gets its own HOME, so the default folder never touches the real ~/.local/state/potok.
function setup(env: Record<string, string> = {}, agent = "claude") {
  const tmp = mkdtempSync(join(tmpdir(), "potok-agent-"));
  const promptFile = join(tmp, "prompt.md");
  writeFileSync(promptFile, "/say done");
  const dir = join(tmp, "run");
  const fullEnv = { ...process.env, HOME: tmp, POTOK_CLAUDE_BIN: fake, POTOK_PI_BIN: fake, POTOK_CODEX_BIN: fake, POTOK_AGY_BIN: fake, POTOK_OPENCODE_BIN: fake, FAKE_ARGV: join(tmp, "argv.json"), FAKE_PIDS: join(tmp, "pids.json"), FAKE_STDIN: join(tmp, "stdin.txt"), FAKE_COUNT: join(tmp, "count"), ...env };
  const schemaFile = join(tmp, "out.schema.json");
  writeFileSync(schemaFile, JSON.stringify(SCHEMA, null, 2));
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
  const stdin = (n = 1) => readFileSync(fullEnv.FAKE_STDIN + (n > 1 ? `.${n}` : ""), "utf8");
  const calls = () => (existsSync(fullEnv.FAKE_COUNT) ? Number(readFileSync(fullEnv.FAKE_COUNT, "utf8")) : 0);
  const output = (): unknown => JSON.parse(readFileSync(join(dir, "output.json"), "utf8"));
  return { tmp, dir, schemaFile, stdin, calls, output, start, run: (...extra: string[]) => start(...extra).done, result, pids, argv: (n = 1): string[] => JSON.parse(readFileSync(fullEnv.FAKE_ARGV + (n > 1 ? `.${n}` : ""), "utf8")) };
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

test("refused tools go to result.json, not into the answer", T, async () => {
  const lines = readFileSync(okStream, "utf8").trim().split("\n");
  const last = { ...JSON.parse(lines.at(-1)!), permission_denials: [{ tool_name: "Bash" }, { tool_name: "Bash" }] };
  const s = setup({ FAKE_STREAM: streamFile([...lines.slice(0, -1), JSON.stringify(last)]) });
  const r = await s.run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "done\n");
  assert.equal(s.output(), "done");
  assert.deepEqual(s.result().permission_denied, ["Bash"]);
});

test("a closed stdout reader is not a crash", T, async () => {
  const s = setup({ FAKE_STREAM: okStream });
  const r = s.start();
  r.child.stdout.destroy();
  const out = await r.done;
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.stderr, "");
  assert.equal(s.result().status, "ok");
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

test("SIGTERM or SIGHUP to potok kills the tree and records killed", T, async () => {
  for (const sig of ["SIGTERM", "SIGHUP"] as const) {
    const s = setup({ FAKE_HANG: "1" });
    const r = s.start();
    const p = await s.pids();
    assert.ok(!dead(p.grandchild));
    r.child.kill(sig);
    assert.equal((await r.done).code, 1, sig);
    assert.equal(s.result().error, "killed");
    await until(() => dead(p.agent) && dead(p.grandchild));
  }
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
  for (const args of [["--agent", "nope"], ["--timeout", "soon"], ["--timeout", "0"], ["--idle-timeout", "5"], ["--permission", "all"], ["--cwd", join(s.tmp, "missing")], ["--bogus"]]) {
    const r = await s.run(...args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /usage: potok agent/);
  }
});

test("opencode --thinking without --model is bad usage", T, async () => {
  const r = await setup({}, "opencode").run("--thinking", "high");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /\npotok agent: --thinking: opencode needs a model, as thinking/);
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

test("pi: a reported cost of 0 stays 0", T, async () => {
  const [session, end, agentEnd] = readFileSync(piOk, "utf8").trim().split("\n");
  const m = JSON.parse(end!);
  m.message.usage.cost.total = 0;
  const s = setup({ FAKE_STREAM: streamFile([session!, JSON.stringify(m), agentEnd!]) }, "pi");
  assert.equal((await s.run()).code, 0);
  assert.equal(s.result().cost, 0);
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

// A claude result line from the recorded stream, changed.
function claudeResult(change: Record<string, unknown>): string {
  const lines = readFileSync(okStream, "utf8").trim().split("\n");
  return streamFile([...lines.slice(0, -1), JSON.stringify({ ...JSON.parse(lines.at(-1)!), ...change })]);
}

function piAnswer(text: string, extra: string[] = []): string {
  const [session, end, agentEnd] = readFileSync(piOk, "utf8").trim().split("\n");
  const m = JSON.parse(end!);
  m.message.content = [{ type: "text", text }];
  return streamFile([...extra, session!, JSON.stringify(m), agentEnd!]);
}

test("--schema: claude's structured output is the validated JSON on stdout", T, async () => {
  const s = setup({ FAKE_STREAM: schemaOkStream });
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '{"word":"banana","n":6}\n');
  assert.deepEqual(s.output(), { word: "banana", n: 6 });
  assert.equal(s.result().reask, null);
  assert.equal(s.calls(), 1);
  const argv = s.argv();
  assert.equal(argv[argv.indexOf("--json-schema") + 1], JSON.stringify(SCHEMA));
});

test("--schema: a follow-up result without structured_output keeps the checked value", T, async () => {
  const lines = readFileSync(schemaOkStream, "utf8").trim().split("\n");
  const { structured_output: _, ...followUp } = { ...JSON.parse(lines.at(-1)!), result: "background task done" };
  const s = setup({ FAKE_STREAM: streamFile([...lines, JSON.stringify(followUp)]) });
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.output(), { word: "banana", n: 6 });
  assert.equal(s.calls(), 1);
});

test("--schema: pi's answer parsed whole, or its last fenced block; the schema is in the prompt", T, async () => {
  const whole = setup({ FAKE_STREAM: piAnswer('{"word":"fig","n":3}') }, "pi");
  const r = await whole.run("--schema", whole.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '{"word":"fig","n":3}\n');
  assert.match(whole.stdin(), /^ \/say done\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n\{"type":"object"/);
  const fenced = setup({ FAKE_STREAM: piAnswer('Here:\n```json\n{"word":"no"}\n```\nand\n```json\n{"word":"kiwi","n":4}\n```\n') }, "pi");
  const r2 = await fenced.run("--schema", fenced.schemaFile);
  assert.equal(r2.code, 0, r2.stderr);
  assert.deepEqual(fenced.output(), { word: "kiwi", n: 4 });
});

test("--schema: a fence inside a JSON string does not end the block", T, async () => {
  const s = setup({ FAKE_STREAM: piAnswer('Here:\n```json\n{"word":"use ```ts fences```","n":1}\n```\n') }, "pi");
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.output(), { word: "use ```ts fences```", n: 1 });
  assert.equal(s.calls(), 1);
});

test("--schema: an invalid answer gets one tool-less re-ask in the same session", T, async () => {
  const s = setup({ FAKE_STREAMS: [okStream, reaskOkStream].join(",") });
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '{"word":"strawberry","n":10}\n');
  const res = s.result();
  assert.deepEqual(res.reask, { ok: true });
  assert.deepEqual(res.tokens, { input: 37895 + 8726, output: 79 + 75 }); // summed over both calls
  assert.ok(Math.abs(res.cost! - (0.0017581200000000002 + 0.0017825000000000002)) < 1e-12);
  const argv = s.argv(2);
  assert.equal(argv[argv.indexOf("--resume") + 1], res.session_id);
  assert.ok(!argv.includes("--session-id"));
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.ok(!argv.includes("--allowedTools"));
  assert.match(s.stdin(2), /neither JSON nor ends with a fenced JSON block/);
  assert.match(s.stdin(2), /"required":\["word","n"\]/);
  const out = readFileSync(join(s.dir, "out.jsonl"), "utf8");
  assert.match(out, /"result":"done"[\s\S]*strawberry/); // both calls in one transcript
});

test("--schema: the re-ask lists the schema errors; still invalid is schema_invalid", T, async () => {
  const s = setup({ FAKE_STREAMS: [claudeResult({ result: '{"word":"x"}' }), claudeResult({ result: '{"word":1,"n":2}' })].join(",") });
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 1);
  assert.match(s.stdin(2), /- \/ must have required property 'n'/);
  const res = s.result();
  assert.equal(res.error, "schema_invalid");
  assert.match(res.message, /\/word must be string/);
  assert.deepEqual(res.reask, { ok: false });
  assert.equal(s.output(), null);
  assert.equal(r.stdout, "");
});

test("--schema: claude giving up on its own schema check gets the re-ask", T, async () => {
  const s = setup({ FAKE_STREAMS: [claudeResult({ subtype: "error_max_structured_output_retries", is_error: true, result: "" }), reaskOkStream].join(",") });
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.result().reask, { ok: true });
});

test("--schema: a failed re-ask is schema_invalid", T, async () => {
  const s = setup({ FAKE_STREAMS: [okStream, badModelStream].join(",") });
  assert.equal((await s.run("--schema", s.schemaFile)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /^the re-ask failed: There's an issue/);
});

test("--schema: pi starting a new session on the re-ask is schema_invalid", T, async () => {
  const warning = "Warning: No project session found with id 'x'; creating a new session with that id.";
  const s = setup({ FAKE_STREAMS: [piAnswer("no json"), piAnswer('{"word":"fig","n":3}', [warning])].join(",") }, "pi");
  assert.equal((await s.run("--schema", s.schemaFile)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /no session to resume/);
  const argv = s.argv(2);
  assert.ok(argv.includes("--no-tools"));
  assert.equal(argv[argv.indexOf("--session-id") + 1], s.result().session_id);
});

test("--schema: no re-ask once the call's time is up", T, async () => {
  const s = setup({ FAKE_STREAM: okStream, FAKE_HANG: "1" });
  assert.equal((await s.run("--schema", s.schemaFile, "--timeout", "1s")).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /^no time left to re-ask/);
  assert.equal(s.calls(), 1);
});

test("--schema: a kill before the re-ask ends the call without one", T, async () => {
  const s = setup({ FAKE_STREAM: okStream, FAKE_HANG: "1" });
  const r = s.start("--schema", s.schemaFile);
  const p = await s.pids();
  r.child.kill("SIGTERM");
  assert.equal((await r.done).code, 1);
  assert.equal(s.result().error, "killed");
  assert.equal(s.calls(), 1);
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("--schema: a kill during the re-ask kills its tree", T, async () => {
  const noFinal = streamFile(readFileSync(okStream, "utf8").trim().split("\n").slice(0, -1));
  const s = setup({ FAKE_STREAMS: [okStream, noFinal].join(","), FAKE_HANG: "2" });
  const r = s.start("--schema", s.schemaFile);
  const p = await s.pids();
  r.child.kill("SIGTERM");
  assert.equal((await r.done).code, 1);
  const res = s.result();
  assert.equal(res.error, "killed");
  assert.deepEqual(res.reask, { ok: false });
  assert.equal(s.calls(), 2);
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("--schema: a bad schema file is bad usage; format is not checked", T, async () => {
  const s = setup({ FAKE_STREAM: piAnswer('{"mail":"not an address"}') }, "pi");
  for (const body of ["{nope", '{"type":"nope"}']) {
    writeFileSync(s.schemaFile, body);
    const r = await s.run("--schema", s.schemaFile);
    assert.equal(r.code, 2, body);
    assert.match(r.stderr, /--schema .*out\.schema\.json: /);
  }
  assert.equal(s.calls(), 0);
  writeFileSync(s.schemaFile, JSON.stringify({ type: "object", properties: { mail: { type: "string", format: "email" } } }));
  assert.equal((await s.run("--schema", s.schemaFile)).code, 0);
});

test("--idle-timeout: a silent agent is killed with its tree", T, async () => {
  const s = setup({ FAKE_HANG: "1" });
  const r = s.start("--idle-timeout", "1s");
  const p = await s.pids();
  assert.equal((await r.done).code, 1);
  assert.equal(s.result().error, "idle_timeout");
  assert.match(s.result().message, /no output for 1s/);
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("--idle-timeout: an agent that keeps printing runs past the limit", T, async () => {
  const s = setup({ FAKE_STREAM: okStream, FAKE_DRIP: "15" }); // 3 s of output, a line every 200 ms
  const t0 = Date.now();
  const r = await s.run("--idle-timeout", "2s");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(Date.now() - t0 >= 2800);
});

test("--idle-timeout: the re-ask gets its own idle clock", T, async () => {
  // Each call drips for 3 s, so the 2 s limit holds only if counted per call from its own output.
  const s = setup({ FAKE_STREAMS: [okStream, reaskOkStream].join(","), FAKE_DRIP: "15" });
  const r = await s.run("--schema", s.schemaFile, "--idle-timeout", "2s");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.result().reask, { ok: true });
});

const codexLines = () => readFileSync(codexOk, "utf8").trim().split("\n");
function codexAnswer(text: string): string {
  const lines = codexLines();
  return streamFile(lines.map((l) => (l.includes('"agent_message"') ? JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } }) : l)));
}
const CODEX_READ = ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "-c", "shell_environment_policy.inherit=core", "-c", 'web_search="disabled"'];
const has = (argv: string[], part: string[]) => argv.some((_, i) => part.every((p, j) => argv[i + j] === p));

test("codex: last agent message on stdout, thread id as session, no cost", T, async () => {
  const s = setup({ FAKE_STREAM: codexOk }, "codex");
  const r = await s.run("--model", "gpt-6-luna");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "pong\n");
  const res = s.result();
  assert.equal(res.session_id, JSON.parse(codexLines()[0]!).thread_id);
  assert.deepEqual(res.tokens, { input: 13182, output: 5 }); // input_tokens already counts the cached ones
  assert.equal(res.cost, null);
  const argv = s.argv();
  assert.deepEqual(argv.slice(0, 3), ["exec", "--json", "--ignore-user-config"]);
  assert.ok(argv.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!has(argv, CODEX_READ));
  assert.equal(argv[argv.indexOf("-m") + 1], "gpt-6-luna");
  assert.equal(argv.at(-1), "-");
  assert.ok(!argv.some((a) => a.includes("say done")));
  assert.equal(s.stdin(), "/say done");
});

test("codex --permission read: the read-only sandbox, no web search", T, async () => {
  const s = setup({ FAKE_STREAM: codexOk }, "codex");
  assert.equal((await s.run("--permission", "read")).code, 0);
  const argv = s.argv();
  assert.ok(has(argv, CODEX_READ));
  assert.ok(!argv.includes("--dangerously-bypass-approvals-and-sandbox") && !argv.includes("resume") && !argv.includes("shell_tool"));
});

test("codex: a bad model fails with exit 0 or 1; warning items and survived errors do not", T, async () => {
  for (const exit of ["0", "1"]) {
    const s = setup({ FAKE_STREAM: codexBadModel, FAKE_EXIT: exit }, "codex");
    assert.equal((await s.run()).code, 1);
    assert.equal(s.result().error, "agent_error");
    assert.match(s.result().message, /^The 'nonexistent-9' model is not supported/);
  }
  const [started, ...rest] = codexLines();
  const warning = JSON.stringify({ type: "item.completed", item: { id: "item_9", type: "error", message: "`[features].x` is deprecated" } });
  const retry = JSON.stringify({ type: "error", message: "Reconnecting... 1/5" });
  const s = setup({ FAKE_STREAM: streamFile([started!, warning, retry, ...rest]) }, "codex");
  const r = await s.run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "pong\n");
});

test("codex: no turn.completed fails; at the deadline it is a timeout", T, async () => {
  const s = setup({ FAKE_STREAM: streamFile(codexLines().slice(0, -1)) }, "codex");
  assert.equal((await s.run()).code, 1);
  assert.match(s.result().message, /codex ended without a final event \(exit 0\)/);
  const retry = JSON.stringify({ type: "error", message: "Reconnecting... 1/5" });
  const t = setup({ FAKE_STREAM: streamFile([...readFileSync(codexKilled, "utf8").trim().split("\n"), retry]), FAKE_HANG: "1" }, "codex");
  const r = t.start("--timeout", "1s");
  const p = await t.pids();
  assert.equal((await r.done).code, 1);
  assert.equal(t.result().error, "timeout");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("--schema: codex gets the schema in the prompt and answers in a fenced block", T, async () => {
  const s = setup({ FAKE_STREAM: codexAnswer('Here:\n```json\n{"word":"fig","n":3}\n```') }, "codex");
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.output(), { word: "fig", n: 3 });
  assert.match(s.stdin(), /^\/say done\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n\{"type":"object"/);
  assert.ok(!s.argv().includes("--output-schema"));
});

test("--schema: the codex re-ask resumes the thread from the first stream, sandboxed and without a shell", T, async () => {
  const s = setup({ FAKE_STREAMS: [codexOk, codexAnswer('{"word":"fig","n":3}')].join(",") }, "codex");
  const r = await s.run("--schema", s.schemaFile);
  assert.equal(r.code, 0, r.stderr);
  const res = s.result();
  assert.deepEqual(res.reask, { ok: true });
  assert.equal(res.cost, null);
  assert.deepEqual(res.tokens, { input: 13182, output: 5 }); // a session total: the re-ask's, not the sum
  const thread = JSON.parse(codexLines()[0]!).thread_id;
  assert.equal(res.session_id, thread);
  const argv = s.argv(2);
  assert.deepEqual(argv.slice(0, 2), ["exec", "resume"]);
  assert.deepEqual(argv.slice(-2), [thread, "-"]);
  assert.ok(has(argv, CODEX_READ));
  assert.ok(has(argv, ["--disable", "shell_tool", "--disable", "unified_exec"]));
  assert.ok(!argv.includes("--dangerously-bypass-approvals-and-sandbox"));
});

test("--schema: codex usage is a session total, so the re-ask's is the call's", T, async () => {
  // As recorded by the agent-adapters smoke run on codex 0.174.0: the resume reported 28780 after 14381.
  const reask = streamFile(readFileSync(codexAnswer('{"word":"fig","n":3}'), "utf8").trim().split("\n").map((l) =>
    l.includes('"turn.completed"') ? JSON.stringify({ type: "turn.completed", usage: { input_tokens: 28780, cached_input_tokens: 0, output_tokens: 12 } }) : l));
  const s = setup({ FAKE_STREAMS: [codexOk, reask].join(",") }, "codex");
  assert.equal((await s.run("--schema", s.schemaFile)).code, 0);
  assert.deepEqual(s.result().tokens, { input: 28780, output: 12 });
});

test("--schema: a codex thread that cannot be resumed is schema_invalid", T, async () => {
  const s = setup({ FAKE_STREAMS: `${codexOk},`, FAKE_EXIT: "1", FAKE_TEXT: "Error: thread/resume: thread/resume failed: no rollout found for thread id x" }, "codex");
  assert.equal((await s.run("--schema", s.schemaFile)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /^the re-ask failed: codex ended without a final event \(exit 1\): .*no rollout found/);
});

test("agentEnv drops codex's nesting markers, keeps its login and home", () => {
  const env = agentEnv({ CODEX_THREAD_ID: "t", CODEX_SESSION_ID: "s", CODEX_CI: "1", CODEX_SANDBOX: "seatbelt", CODEX_SANDBOX_NETWORK_DISABLED: "1", CODEX_HOME: "/h", CODEX_API_KEY: "k", OPENAI_API_KEY: "k" });
  assert.deepEqual(Object.keys(env).sort(), ["CODEX_API_KEY", "CODEX_HOME", "GIT_TERMINAL_PROMPT", "OPENAI_API_KEY"]);
});

const agyLines = (file: string) => readFileSync(file, "utf8").trim().split("\n");
const AGY_NONE = ["command", "read_file", "write_file", "read_url", "execute_url", "download_url", "mcp", "unsandboxed"].map((k) => `${k}(*)`);
const agyDenied = (argv: string[]): unknown => JSON.parse(argv[argv.indexOf("--settings") + 1]!).permissions.deny;

test("agy: result response on stdout, conversation id as session, step tokens, no cost", T, async () => {
  const s = setup({ FAKE_STREAM: agyOk }, "agy");
  const r = await s.run("--model", "gemini-4-hydrogen-low");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "pong\n");
  const res = s.result();
  assert.equal(res.session_id, JSON.parse(agyLines(agyOk)[0]!).conversation_id);
  assert.deepEqual(res.tokens, { input: 11112, output: 13 }); // output_tokens already counts the thinking tokens
  assert.equal(res.cost, null);
  const argv = s.argv();
  assert.deepEqual(argv.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.ok(argv.includes("--dangerously-skip-permissions") && argv.includes("--disable-slash-commands"));
  assert.deepEqual(agyDenied(argv), ["mcp(*)"]);
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-4-hydrogen-low");
  assert.ok(!argv.includes("--conversation") && !argv.includes("--json-schema"));
  assert.equal(argv.at(-1), "-p=");
  assert.ok(!argv.some((a) => a.includes("say done")));
  assert.equal(s.stdin(), '{"event":"user","message":{"role":"user","content":"/say done"}}\n');
});

test("agy --permission read exits 2: repo hooks cannot be turned off", T, async () => {
  const s = setup({ FAKE_STREAM: agyOk }, "agy");
  const r = await s.run("--permission", "read");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--permission read: agy has no read mode: it cannot turn off repo hooks \(\.agents\/hooks\.json\)/);
  assert.equal(s.calls(), 0);
});

test("agy: a bad model fails as agent_error; a cut-off stream fails; a killed turn is killed", T, async () => {
  const s = setup({ FAKE_STREAM: agyBadModel, FAKE_EXIT: "1" }, "agy");
  assert.equal((await s.run()).code, 1);
  assert.equal(s.result().error, "agent_error");
  assert.match(s.result().message, /^invalid model selection \(--model "nonexistent-9"/);
  const t = setup({ FAKE_STREAM: streamFile(agyLines(agyOk).slice(0, -1)) }, "agy");
  assert.equal((await t.run()).code, 1);
  assert.match(t.result().message, /agy ended without a final event \(exit 0\)/);
  // agy writes an ERROR "interrupted" result on SIGTERM.
  const k = setup({ FAKE_STREAM: agyKilled, FAKE_HANG: "1" }, "agy");
  const run = k.start();
  const p = await k.pids();
  process.kill(run.child.pid!, "SIGTERM");
  assert.equal((await run.done).code, 1);
  assert.equal(k.result().error, "killed");
  await until(() => dead(p.agent) && dead(p.grandchild));
});

test("--schema: the agy re-ask resumes the conversation with every tool denied; tokens are this call's steps", T, async () => {
  const pattern = join(mkdtempSync(join(tmpdir(), "potok-schema-")), "s.json");
  writeFileSync(pattern, JSON.stringify({ type: "object", properties: { answer: { type: "string", pattern: "^four-[0-9]+$" } }, required: ["answer"] }));
  const s = setup({ FAKE_STREAMS: [agySchemaFirst, agyReask].join(",") }, "agy");
  const r = await s.run("--schema", pattern);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.output(), { answer: "four-4" });
  const res = s.result();
  assert.deepEqual(res.reask, { ok: true });
  // result.usage is cumulative over the conversation; the steps are not.
  assert.deepEqual(res.tokens, { input: 11173 + 2566 + 9124, output: 238 + 80 });
  const conv = JSON.parse(agyLines(agySchemaFirst)[0]!).conversation_id;
  assert.equal(res.session_id, conv);
  assert.match(JSON.parse(s.stdin()).message.content, /\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n\{"type":"object"/);
  const argv = s.argv(2);
  assert.deepEqual(argv.slice(-3), ["--conversation", conv, "-p="]);
  assert.deepEqual(agyDenied(argv), AGY_NONE);
  assert.ok(!argv.includes("--json-schema"));
});

test("--schema: agy's structured_output is ignored; the re-ask is decided from the answer text", T, async () => {
  // The recorded structured_output {"answer":"{\"answer\": \"FOUR\"}"} matches this schema; the response does not.
  const schema = join(mkdtempSync(join(tmpdir(), "potok-schema-")), "s.json");
  writeFileSync(schema, JSON.stringify({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false }));
  const s = setup({ FAKE_STREAMS: [agyOk, fixture("agy-reask-json-schema.jsonl")].join(",") }, "agy");
  assert.equal((await s.run("--schema", schema)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /neither JSON nor ends with a fenced JSON block/);
  const fenced = streamFile(agyLines(agyReask).map((l) => {
    const e = JSON.parse(l);
    if (e.result) e.result.response = 'Fixed:\n```json\n{"answer":"FOUR"}\n```\n';
    return JSON.stringify(e);
  }));
  const t = setup({ FAKE_STREAMS: [agyOk, fenced].join(",") }, "agy");
  assert.equal((await t.run("--schema", schema)).code, 0);
  assert.deepEqual(t.output(), { answer: "FOUR" });
});

test("--schema: an agy conversation that cannot be resumed is schema_invalid", T, async () => {
  const s = setup({ FAKE_STREAMS: [agyOk, fixture("agy-missing-conv.jsonl")].join(","), FAKE_EXIT: "1" }, "agy");
  assert.equal((await s.run("--schema", s.schemaFile)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.match(s.result().message, /^the re-ask failed: conversation ".*" not found/);
});

test("agentEnv drops agy's nesting markers, keeps its login and config", () => {
  const markers = ["AGENT", "AGENTAPI_EXE", "CONVERSATION_ID", "CSRF_TOKEN", "LS_ADDRESS", "LS_VERSION", "SOURCE_METADATA", "TRAJECTORY_ID"];
  const kept = { ANTIGRAVITY_APP_DATA_DIR: "/d", ANTIGRAVITY_PROJECT_ID: "p", AGY_ADC_AUTH: "1", AGY_LLM_GATEWAY_API_KEY: "k", GEMINI_API_KEY: "k" };
  const env = agentEnv({ ...Object.fromEntries(markers.map((m) => [`ANTIGRAVITY_${m}`, "x"])), ...kept });
  assert.deepEqual(Object.keys(env).sort(), [...Object.keys(kept), "GIT_TERMINAL_PROMPT"].sort());
});

const ocLines = (file: string) => readFileSync(file, "utf8").trim().split("\n");
const ocSession = (file: string): string => JSON.parse(ocLines(file)[0]!).sessionID;
// FAKE_RUN keeps the OPENCODE_ variables of the environment opencode got, the last call's.
const ocEnvFile = () => join(mkdtempSync(join(tmpdir(), "potok-env-")), "env.txt");
const ocEnvOf = (file: string): Record<string, string> =>
  Object.fromEntries(readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("OPENCODE_")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const ocPermission = (env: Record<string, string>): unknown => JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;

test("opencode: last message on stdout, its session id, tokens and cost; permissions and config in the environment", T, async () => {
  const file = ocEnvFile();
  const t = setup({ FAKE_STREAM: ocOk, FAKE_RUN: `env > ${file}`, OPENCODE_CONFIG: "/x/opencode.json", OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_CONFIG_DIR: "/x" }, "opencode");
  const r = await t.run("--model", "deepseek/deepseek-flash");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "pong\n");
  const res = t.result();
  assert.equal(res.session_id, ocSession(ocOk));
  assert.deepEqual(res.tokens, { input: 3712 + 6016, output: 3 });
  assert.ok(res.cost && res.cost > 0);
  assert.deepEqual(t.argv(), ["run", "--standalone", "--format", "json", "--auto", "--archived", "-m", "deepseek/deepseek-flash"]);
  assert.equal(t.stdin(), " /say done"); // a leading slash would run an opencode command
  const env = ocEnvOf(file);
  // Inherited overrides are gone; potok's own config folder and permissions are set.
  assert.equal(env.OPENCODE_CONFIG, undefined);
  assert.equal(env.OPENCODE_PERMISSION, undefined);
  assert.equal(env.OPENCODE_CONFIG_DIR, join(t.dir, "opencode-config"));
  assert.equal(env.OPENCODE_DISABLE_FILEWATCHER, "1");
  assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, undefined); // edit keeps the repo's opencode config
  assert.deepEqual(ocPermission(env), { "automation_*": "deny" });
});

test("opencode --permission read: an allowlist of the file-reading tools, repo config off", T, async () => {
  const file = ocEnvFile();
  // An inherited 0 would turn the repo's config and plugins back on.
  const t = setup({ FAKE_STREAM: ocOk, FAKE_RUN: `env > ${file}`, OPENCODE_CONFIG_PROJECT_DISABLE: "0" }, "opencode");
  assert.equal((await t.run("--permission", "read")).code, 0);
  const env = ocEnvOf(file);
  assert.deepEqual(ocPermission(env), { "*": "deny", read: "allow", glob: "allow", grep: "allow" });
  assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, "1");
});

test("opencode: a bad model is agent_error; a stream cut after a tool step fails without a final event; a length stop names the reason", T, async () => {
  const s = setup({ FAKE_STREAM: fixture("opencode-bad-model.jsonl"), FAKE_EXIT: "1" }, "opencode");
  assert.equal((await s.run()).code, 1);
  assert.equal(s.result().error, "agent_error");
  assert.equal(s.result().message, "Model unavailable: deepseek/nonexistent-9");
  const cut = setup({ FAKE_STREAM: streamFile(ocLines(ocTool).slice(0, 3)) }, "opencode");
  assert.equal((await cut.run()).code, 1);
  assert.equal(cut.result().error, "agent_error");
  assert.match(cut.result().message, /opencode ended without a final event \(exit 0\)/);
  const length = streamFile(ocLines(ocOk).map((l) => l.replace('"reason":"stop"', '"reason":"length"')));
  const l = setup({ FAKE_STREAM: length }, "opencode");
  assert.equal((await l.run()).code, 1);
  assert.equal(l.result().message, "response truncated: output token limit reached");
  // An error the turn went on from is not its end.
  const retried = setup({ FAKE_STREAM: streamFile([...ocLines(fixture("opencode-bad-model.jsonl")), ...ocLines(ocOk)]) }, "opencode");
  assert.equal((await retried.run()).code, 0);
  const noEnd = setup({ FAKE_STREAM: streamFile(ocLines(ocTool).slice(0, 2)) }, "opencode");
  assert.equal((await noEnd.run()).code, 1);
  assert.match(noEnd.result().message, /opencode ended without a final event \(exit 0\)/);
});

test("opencode: a missing binary is a spawn_error", T, async () => {
  const s = setup({ POTOK_OPENCODE_BIN: "/nonexistent/opencode" }, "opencode");
  assert.equal((await s.run()).code, 1);
  assert.equal(s.result().error, "spawn_error");
});

test("opencode: a background job after stop holds the turn open; a later stop succeeds", T, async () => {
  const s = setup({ FAKE_STREAM: fixture("opencode-background.jsonl") }, "opencode");
  const r = await s.run();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "Finished.\n");
});

test("opencode: a kill or the deadline after stop but before exit is not a success", T, async () => {
  const k = setup({ FAKE_STREAM: ocKilled, FAKE_HANG: "1" }, "opencode");
  const run = k.start();
  const p = await k.pids();
  process.kill(run.child.pid!, "SIGTERM");
  assert.equal((await run.done).code, 1);
  assert.equal(k.result().error, "killed");
  await until(() => dead(p.agent) && dead(p.grandchild));
  // No background_wait at all: the stop line was the last one, but opencode had not exited.
  const t = setup({ FAKE_STREAM: ocOk, FAKE_HANG: "1" }, "opencode");
  assert.equal((await t.run("--timeout", "1s")).code, 1);
  assert.equal(t.result().error, "timeout");
});

test("--schema: the opencode re-ask forks the first call's session with every tool denied", T, async () => {
  const pattern = join(mkdtempSync(join(tmpdir(), "potok-schema-")), "s.json");
  writeFileSync(pattern, JSON.stringify({ type: "object", properties: { answer: { type: "string", pattern: "^four-[0-9]+$" } }, required: ["answer"] }));
  const file = ocEnvFile();
  const t = setup({ FAKE_STREAMS: [fixture("opencode-schema-first.jsonl"), fixture("opencode-reask.jsonl")].join(","), FAKE_RUN: `env > ${file}` }, "opencode");
  const r = await t.run("--schema", pattern);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(t.output(), { answer: "four-4" });
  const res = t.result();
  assert.deepEqual(res.reask, { ok: true });
  assert.deepEqual(res.tokens, { input: 9792 + 6683, output: 301 + 92 });
  const first = ocSession(fixture("opencode-schema-first.jsonl"));
  assert.equal(res.session_id, first);
  assert.match(t.stdin(), /\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n\{"type":"object"/);
  assert.deepEqual(t.argv(2).slice(-3), ["--session", first, "--fork"]);
  const env = ocEnvOf(file); // the re-ask's, written last
  assert.deepEqual(ocPermission(env), { "*": "deny" });
  assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, "1");
});

test("--schema: an opencode session that cannot be forked is schema_invalid", T, async () => {
  const s = setup({ FAKE_STREAMS: [ocOk, fixture("opencode-missing-session.jsonl")].join(","), FAKE_EXITS: "0,1" }, "opencode");
  assert.equal((await s.run("--schema", s.schemaFile)).code, 1);
  assert.equal(s.result().error, "schema_invalid");
  assert.equal(s.result().message, "the re-ask failed: Session not found");
});

test("childEnv drops opencode's nesting markers and config overrides, keeps its login", () => {
  const dropped = ["OPENCODE", "OPENCODE_SESSION_ID", "OPENCODE_TERMINAL", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_PERMISSION"];
  const kept = { OPENCODE_API_KEY: "k", OPENCODE_DISABLE_PROJECT_CONFIG: "1", DEEPSEEK_API_KEY: "k" };
  const env = childEnv({ ...Object.fromEntries(dropped.map((m) => [m, "x"])), ...kept });
  assert.deepEqual(Object.keys(env).sort(), [...Object.keys(kept), "GIT_TERMINAL_PROMPT"].sort());
});

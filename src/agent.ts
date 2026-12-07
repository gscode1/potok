// `potok agent`: one headless agent call that reports honestly whether it worked (design.md, Layer 1).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agents, type AgentName, type Parsed, type Tools } from "./agents.ts";
import { agentEnv, keepAwake, killTree } from "./proc.ts";

export const agentUsage =
  "usage: potok agent --agent claude|pi --prompt-file <file> [--model <m>] [--cwd <dir>] [--permission edit|read] [--timeout 30m] [--dir <folder>]";

type ErrorKind = "agent_error" | "timeout" | "killed" | "spawn_error" | "internal";

interface Options {
  agent: AgentName;
  prompt: string;
  model?: string;
  cwd: string;
  permission: Tools;
  timeout: string;
  timeoutMs: number;
  dir: string;
}

interface Ending {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
  timedOut: boolean;
  killed: boolean;
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

function duration(s: string): number {
  const m = /^(\d+)(ms|s|m|h)$/.exec(s);
  if (!m || Number(m[1]) === 0) throw new Error(`bad duration: ${s} (use e.g. 90s, 30m, 2h)`);
  return Number(m[1]) * UNITS[m[2]!]!;
}

// YYYYMMDD-HHMMSS-xxxx in local time, as run ids (design.md, Run state).
function runId(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
}

function parseOptions(args: string[]): Options {
  const { values: v } = parseArgs({
    args,
    strict: true,
    options: {
      agent: { type: "string" },
      "prompt-file": { type: "string" },
      model: { type: "string" },
      cwd: { type: "string" },
      permission: { type: "string", default: "edit" },
      timeout: { type: "string", default: "30m" },
      dir: { type: "string" },
    },
  });
  if (!v.agent || !Object.hasOwn(agents, v.agent)) throw new Error(`--agent must be one of: ${Object.keys(agents).join(", ")}`);
  if (!v["prompt-file"]) throw new Error("--prompt-file is required");
  if (v.permission !== "edit" && v.permission !== "read") throw new Error("--permission must be edit or read");
  const cwd = resolve(v.cwd ?? ".");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--cwd ${cwd} is not a folder`);
  return {
    agent: v.agent as AgentName,
    prompt: readFileSync(v["prompt-file"], "utf8"),
    model: v.model,
    cwd,
    permission: v.permission,
    timeout: v.timeout,
    timeoutMs: duration(v.timeout),
    dir: resolve(v.dir ?? join(homedir(), ".local", "state", "potok", "agent", runId())),
  };
}

// Temp file and rename, so a reader never sees half a file.
function writeJson(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

// from pi-projects src/pp-run.ts: agents print login, flag and setup failures as
// plain text, which the parser skips; the last few lines say why.
function plainTail(out: string): string {
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("{"));
  return lines.length ? `: ${lines.slice(-5).join(" | ").slice(-600)}` : "";
}

// Runs the agent in its own process group with stdout and stderr going to `out`,
// and resolves once it has exited and any kill of its tree has finished.
function run(argv: string[], input: string, cwd: string, out: number, timeoutMs: number): Promise<Ending> {
  const end: Ending = { code: null, signal: null, timedOut: false, killed: false };
  let child: ChildProcess;
  try {
    child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio: ["pipe", out, out], env: agentEnv() });
  } catch (err) { // e.g. E2BIG for a huge prompt
    return Promise.resolve({ ...end, spawnError: (err as Error).message });
  }
  // An agent that exits without reading its prompt makes the write fail with EPIPE; its exit tells the story.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  return new Promise((done) => {
    let exited = false;
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= child.pid ? killTree(child.pid) : Promise.resolve());
    const deadline = Date.now() + timeoutMs;
    // Checked against the wall clock, so laptop sleep can't stretch the deadline.
    const timer = setInterval(() => {
      if (exited || stopping || Date.now() < deadline) return;
      end.timedOut = true;
      void stop();
    }, 250);
    // The agent is in its own group, so a signal to potok's group (pi-tick kill, Ctrl+C) misses it.
    const onSignal = () => {
      if (exited) return;
      if (!stopping) end.killed = true;
      void stop();
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
    const settle = async () => {
      if (exited) return;
      exited = true;
      clearInterval(timer);
      await stopping;
      done(end);
    };
    child.once("error", (err) => {
      end.spawnError = err.message;
      void settle();
    });
    child.once("exit", (code, signal) => {
      [end.code, end.signal] = [code, signal];
      void settle();
    });
  });
}

function decide(o: Options, end: Ending, parsed: Parsed, out: string): [ErrorKind | null, string] {
  if (end.spawnError) return ["spawn_error", `could not start ${o.agent}: ${end.spawnError}`];
  // A finished answer stands even when a kill or the deadline came after it.
  if (parsed.completed && !parsed.error) return [null, ""];
  if (end.killed) return ["killed", "stopped by a signal; the agent's process tree was killed"];
  if (end.timedOut) return ["timeout", `no final event within ${o.timeout}; the agent's process tree was killed`];
  if (parsed.error) return ["agent_error", parsed.error];
  const how = end.signal ? `signal ${end.signal}` : `exit ${end.code}`;
  return ["agent_error", `${o.agent} ended without a final event (${how})${plainTail(out)}`];
}

export async function agentCommand(args: string[]): Promise<number> {
  let o: Options;
  try {
    o = parseOptions(args);
  } catch (err) {
    console.error(`potok agent: ${(err as Error).message}\n${agentUsage}`);
    return 2;
  }
  const startedAt = new Date();
  const sessionId = randomUUID();
  const result = (error: ErrorKind | null, message: string, extra: Record<string, unknown> = {}) => ({
    status: error ? "failed" : "ok", error, message, agent: o.agent, session_id: sessionId,
    ...extra, started_at: startedAt.toISOString(), ended_at: new Date().toISOString(), ms: Date.now() - startedAt.getTime(),
  });
  try {
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    console.error(`potok agent: cannot create ${o.dir}: ${(err as Error).message}`);
    return 1;
  }
  try {
    keepAwake(process.pid);
    writeFileSync(join(o.dir, "prompt.md"), o.prompt, { mode: 0o600 });
    const outFile = join(o.dir, "out.jsonl");
    const out = openSync(outFile, "w", 0o600);
    const adapter = agents[o.agent];
    const end = await run(adapter.argv({ sessionId, tools: o.permission, model: o.model }), adapter.stdin(o.prompt), o.cwd, out, o.timeoutMs);
    closeSync(out);
    const text = readFileSync(outFile, "utf8");
    let parsed: Parsed;
    try {
      parsed = agents[o.agent].parse(text);
    } catch (err) {
      parsed = { final: "", error: `could not parse ${o.agent} output: ${(err as Error).message}`, usage: null, completed: false };
    }
    const [error, message] = decide(o, end, parsed, text);
    const usage = parsed.usage;
    writeJson(join(o.dir, "output.json"), error ? null : parsed.final);
    writeJson(join(o.dir, "result.json"), result(error, message, {
      exit_code: end.code, signal: end.signal,
      tokens: usage && { input: usage.input, output: usage.output }, cost: usage?.cost ?? null,
    }));
    if (error) {
      // Last, because pi-tick keeps the last output line as the run's error.
      console.error(`potok agent: files in ${o.dir}\npotok agent: ${error}: ${message}`);
      return 1;
    }
    process.stdout.write(parsed.final.endsWith("\n") ? parsed.final : `${parsed.final}\n`);
    return 0;
  } catch (err) {
    const message = (err as Error).stack ?? String(err);
    try {
      writeJson(join(o.dir, "result.json"), result("internal", message));
    } catch {
      // the folder itself is broken; stderr is all that is left
    }
    console.error(`potok agent: internal: ${message}`);
    return 1;
  }
}

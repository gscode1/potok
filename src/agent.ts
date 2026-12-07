// `potok agent`: one headless agent call that reports honestly whether it worked (design.md, Layer 1).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agentEnv, keepAwake, killTree } from "@gscode1/agent-adapters/proc";
import { agents, NO_READ, type Adapter, type AgentName, type Parsed, type Tools, type Usage } from "./agents.ts";
import { check, loadSchema, reaskPrompt, type Schema } from "./output.ts";

export const agentUsage =
  `usage: potok agent --agent ${Object.keys(agents).join("|")} --prompt-file <file> [--schema <file>] [--model <m>] [--cwd <dir>] [--permission edit|read] [--timeout 30m] [--idle-timeout 0] [--dir <folder>]`;

type ErrorKind = "agent_error" | "schema_invalid" | "timeout" | "idle_timeout" | "killed" | "spawn_error" | "internal";

interface Options {
  agent: AgentName;
  prompt: string;
  schema?: Schema;
  model?: string;
  cwd: string;
  permission: Tools;
  timeout: string;
  timeoutMs: number;
  idleTimeout: string;
  idleMs: number; // 0: off
  dir: string;
}

interface Ending {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
  timedOut: boolean;
  idle: boolean;
  killed: boolean;
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

export function duration(s: string, zero = false): number {
  if (zero && s === "0") return 0;
  const m = /^(\d+)(ms|s|m|h)$/.exec(s);
  if (!m || Number(m[1]) === 0) throw new Error(`bad duration: ${s} (use e.g. 90s, 30m, 2h)`);
  return Number(m[1]) * UNITS[m[2]!]!;
}

// YYYYMMDD-HHMMSS-xxxx in local time, as run ids (design.md, Run state).
export function runId(d = new Date()): string {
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
      schema: { type: "string" },
      model: { type: "string" },
      cwd: { type: "string" },
      permission: { type: "string", default: "edit" },
      timeout: { type: "string", default: "30m" },
      "idle-timeout": { type: "string", default: "0" },
      dir: { type: "string" },
    },
  });
  if (!v.agent || !Object.hasOwn(agents, v.agent)) throw new Error(`--agent must be one of: ${Object.keys(agents).join(", ")}`);
  if (!v["prompt-file"]) throw new Error("--prompt-file is required");
  if (v.permission !== "edit" && v.permission !== "read") throw new Error("--permission must be edit or read");
  if (v.permission === "read" && NO_READ[v.agent]) throw new Error(`--permission read: ${NO_READ[v.agent]}`);
  const cwd = resolve(v.cwd ?? ".");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--cwd ${cwd} is not a folder`);
  return {
    agent: v.agent as AgentName,
    prompt: readFileSync(v["prompt-file"], "utf8"),
    schema: v.schema ? schemaFrom(v.schema) : undefined,
    model: v.model,
    cwd,
    permission: v.permission,
    timeout: v.timeout,
    timeoutMs: duration(v.timeout),
    idleTimeout: v["idle-timeout"],
    idleMs: duration(v["idle-timeout"], true),
    dir: resolve(v.dir ?? join(homedir(), ".local", "state", "potok", "agent", runId())),
  };
}

function schemaFrom(file: string): Schema {
  try {
    return loadSchema(file);
  } catch (err) {
    throw new Error(`--schema ${file}: ${(err as Error).message}`);
  }
}

// Temp file and rename, so a reader never sees half a file.
export function writeJson(file: string, value: unknown): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

// from pi-projects src/pp-run.ts: agents print login, flag and setup failures as
// plain text, which the parser skips; the last few lines say why.
function plainTail(out: string): string {
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("{"));
  return lines.length ? `: ${lines.slice(-5).join(" | ").slice(-600)}` : "";
}

// The agent is in its own group, so a signal to potok's group (pi-tick kill, Ctrl+C, closed terminal)
// misses it: potok's handler sets `received` and calls `stop` of the running call.
interface Signals {
  received: boolean;
  stop: () => void;
}

// Runs the agent in its own process group with stdout and stderr going to `out`,
// and resolves once it has exited and any kill of its tree has finished.
function run(argv: string[], env: NodeJS.ProcessEnv, input: string, cwd: string, out: number, deadline: number, idleMs: number, signals: Signals): Promise<Ending> {
  const end: Ending = { code: null, signal: null, timedOut: false, idle: false, killed: false };
  let child: ChildProcess;
  try {
    child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio: ["pipe", out, out], env });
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
    // Idle means `out` stopped growing, counted from this call's start.
    let size = fstatSync(out).size;
    let grewAt = Date.now();
    // Checked against the wall clock, so laptop sleep can't stretch the deadline.
    const timer = setInterval(() => {
      if (exited || stopping) return;
      const now = fstatSync(out).size;
      if (now !== size) [size, grewAt] = [now, Date.now()];
      if (Date.now() >= deadline) end.timedOut = true;
      else if (idleMs && Date.now() - grewAt >= idleMs) end.idle = true;
      else return;
      void stop();
    }, 250);
    signals.stop = () => {
      if (exited) return;
      if (!stopping) end.killed = true;
      void stop();
    };
    const settle = async () => {
      if (exited) return;
      exited = true;
      clearInterval(timer);
      signals.stop = () => {};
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

// opencode's config variables would add to or override potok's permissions for it. They are potok's policy, not
// nesting markers, so the shared agentEnv keeps them (agent-adapters design §8 item 11).
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = agentEnv(base);
  for (const k of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_PERMISSION"]) delete env[k];
  return env;
}

const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const KILLED = "stopped by a signal; the agent's process tree was killed";

function decide(o: Options, end: Ending, parsed: Parsed, out: string, cleanExit?: boolean): [ErrorKind | null, string] {
  if (end.spawnError) return ["spawn_error", `could not start ${o.agent}: ${end.spawnError}`];
  // A finished answer stands even when a kill or the deadline came after it, unless the agent may still be working.
  if (parsed.completed && !parsed.error && (!cleanExit || end.code === 0)) return [null, ""];
  if (end.killed) return ["killed", KILLED];
  if (end.timedOut) return ["timeout", `no final event within ${o.timeout}; the agent's process tree was killed`];
  if (end.idle) return ["idle_timeout", `no output for ${o.idleTimeout}; the agent's process tree was killed`];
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
  let sessionId: string = randomUUID(); // replaced by the id an agent picks itself (sessionId in Parsed)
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
  const signals: Signals = { received: false, stop: () => {} };
  const onSignal = () => {
    signals.received = true;
    signals.stop();
  };
  for (const sig of STOP_SIGNALS) process.on(sig, onSignal);
  try {
    keepAwake(process.pid);
    writeFileSync(join(o.dir, "prompt.md"), o.prompt, { mode: 0o600 });
    const deadline = Date.now() + o.timeoutMs;
    const adapter: Adapter = agents[o.agent];
    const outFile = join(o.dir, "out.jsonl");
    const out = openSync(outFile, "w", 0o600);
    // A re-ask appends to the same out.jsonl; each call is parsed from its own bytes.
    const call = async (resume: boolean, tools: Tools, input: string) => {
      const from = fstatSync(out).size;
      const opts = { sessionId, resume, tools, model: o.model, schema: o.schema?.text, dir: o.dir };
      const end = await run(adapter.argv(opts), { ...childEnv(), ...adapter.env?.(opts) }, input, o.cwd, out, deadline, o.idleMs, signals);
      const text = readFileSync(outFile).subarray(from).toString("utf8");
      let parsed: Parsed;
      try {
        parsed = adapter.parse(text);
      } catch (err) {
        parsed = { final: "", answer: "", error: `could not parse ${o.agent} output: ${(err as Error).message}`, usage: null, completed: false };
      }
      return { end, parsed, text, decided: decide(o, end, parsed, text, adapter.cleanExit) };
    };
    const first = await call(false, o.permission, adapter.stdin(o.prompt, o.schema?.text));
    sessionId = first.parsed.sessionId || sessionId;
    let last = first;
    let [error, message] = first.decided;
    let value: unknown = first.parsed.final;
    let reask: { ok: boolean } | null = null;
    // An agent that gave up on the schema it enforces gets the re-ask too.
    if (o.schema && (!error || (error === "agent_error" && first.parsed.schemaFailed))) {
      const checked = check(o.schema, first.parsed);
      if (checked.ok) [error, message, value] = [null, "", checked.value];
      // A kill, also one between the calls, ends the call: no second agent.
      else if (signals.received) [error, message] = ["killed", KILLED];
      else if (Date.now() >= deadline) [error, message] = ["schema_invalid", `no time left to re-ask: ${checked.errors.join("; ")}`];
      else {
        last = await call(true, "none", adapter.stdin(reaskPrompt(o.schema, checked.errors)));
        const again = check(o.schema, last.parsed);
        const [e2, m2] = last.decided;
        reask = { ok: false };
        if (e2 === "killed" || e2 === "timeout" || e2 === "idle_timeout") [error, message] = [e2, m2];
        else if (last.parsed.newSession) [error, message] = ["schema_invalid", "the re-ask found no session to resume"];
        else if (e2) [error, message] = ["schema_invalid", `the re-ask failed: ${m2}`];
        else if (!again.ok) [error, message] = ["schema_invalid", again.errors.join("; ")];
        else [error, message, value, reask.ok] = [null, "", again.value, true];
      }
    }
    closeSync(out);
    const used = (last === first ? [first] : [first, last]).map((c) => c.parsed.usage).filter((u): u is Usage => u !== null);
    const usage = used.length ? used.reduce((a, u) => ({ input: a.input + u.input, output: a.output + u.output, cost: a.cost + u.cost })) : null;
    writeJson(join(o.dir, "output.json"), error ? null : value);
    writeJson(join(o.dir, "result.json"), result(error, message, {
      exit_code: last.end.code, signal: last.end.signal, reask, permission_denied: first.parsed.denied ?? [], // the re-ask has no tools to refuse
      tokens: usage && { input: usage.input, output: usage.output }, cost: usage?.cost || null, // agents that report no cost give null, not a made-up 0
    }));
    if (error) {
      // Last, because pi-tick keeps the last output line as the run's error.
      console.error(`potok agent: files in ${o.dir}\npotok agent: ${error}: ${message}`);
      return 1;
    }
    const text = o.schema ? JSON.stringify(value) : String(value);
    // A closed reader (`| head`) is not a failure: result.json already says ok, and a stack trace would end stderr.
    process.stdout.on("error", (err: NodeJS.ErrnoException) => { if (err.code !== "EPIPE") throw err; });
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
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
  } finally {
    for (const sig of STOP_SIGNALS) process.off(sig, onSignal);
  }
}

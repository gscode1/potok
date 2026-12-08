// `potok agent`: one headless agent call that reports honestly whether it worked (design.md, Layer 1).
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agentEnv, keepAwake, killTree } from "@gscode1/agent-adapters/proc";
import { agents as adapters, decide, type AgentName, type Parsed, type Thinking, type Usage } from "@gscode1/agent-adapters";
import { agents, bin, NO_READ, withSchema, type Tools } from "./agents.ts";
import { check, loadSchema, reaskPrompt, type Schema } from "./output.ts";

export const agentUsage =
  `usage: potok agent --agent ${Object.keys(agents).join("|")} --prompt-file <file> [--schema <file>] [--model <m>] [--thinking low|medium|high] [--cwd <dir>] [--permission edit|read] [--timeout 30m] [--idle-timeout 0] [--dir <folder>]`;

export const THINKING: Thinking[] = ["low", "medium", "high"];

type ErrorKind = "agent_error" | "schema_invalid" | "timeout" | "idle_timeout" | "killed" | "spawn_error" | "internal";

interface Options {
  agent: AgentName;
  prompt: string;
  schema?: Schema;
  model?: string;
  thinking?: Thinking;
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

// opencode's thinking picks a variant of the model, so without a model it would be dropped.
export const OPENCODE_THINKING = "opencode needs a model, as thinking picks the model's variant";

function parseOptions(args: string[]): Options {
  const { values: v } = parseArgs({
    args,
    strict: true,
    options: {
      agent: { type: "string" },
      "prompt-file": { type: "string" },
      schema: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string" },
      cwd: { type: "string" },
      permission: { type: "string", default: "edit" },
      timeout: { type: "string", default: "30m" },
      "idle-timeout": { type: "string", default: "0" },
      dir: { type: "string" },
    },
  });
  if (!v.agent || !Object.hasOwn(agents, v.agent)) throw new Error(`--agent must be one of: ${Object.keys(agents).join(", ")}`);
  if (!v["prompt-file"]) throw new Error("--prompt-file is required");
  if (v.thinking !== undefined && !THINKING.includes(v.thinking as Thinking)) throw new Error(`--thinking must be one of: ${THINKING.join(", ")}`);
  if (v.thinking !== undefined && v.agent === "opencode" && v.model === undefined) throw new Error(`--thinking: ${OPENCODE_THINKING}`);
  if (v.permission !== "edit" && v.permission !== "read") throw new Error("--permission must be edit or read");
  if (v.permission === "read" && NO_READ[v.agent]) throw new Error(`--permission read: ${NO_READ[v.agent]}`);
  const cwd = resolve(v.cwd ?? ".");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--cwd ${cwd} is not a folder`);
  return {
    agent: v.agent as AgentName,
    prompt: readFileSync(v["prompt-file"], "utf8"),
    schema: v.schema ? schemaFrom(v.schema) : undefined,
    model: v.model,
    thinking: v.thinking as Thinking | undefined,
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

// The agent is in its own group, so a signal to potok's group (pi-tick kill, Ctrl+C, closed terminal)
// misses it: potok's handler sets `received` and calls `stop` of the running call.
interface Signals {
  received: boolean;
  stop: () => void;
}

// Runs the agent in its own process group with stdout and stderr going to `out`,
// and resolves once it has exited and any kill of its tree has finished.
function run(argv: string[], env: NodeJS.ProcessEnv, input: string | null, cwd: string, out: number, deadline: number, idleMs: number, signals: Signals): Promise<Ending> {
  const end: Ending = { code: null, signal: null, timedOut: false, idle: false, killed: false };
  let child: ChildProcess;
  try {
    child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio: ["pipe", out, out], env });
  } catch (err) { // e.g. E2BIG for a huge prompt
    return Promise.resolve({ ...end, spawnError: (err as Error).message });
  }
  // An agent that exits without reading its prompt makes the write fail with EPIPE; its exit tells the story.
  child.stdin?.on("error", () => {});
  child.stdin?.end(input ?? undefined);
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

// The package decides the outcome (precedence in agent-adapters docs/design.md §4); potok words it. A lost session is
// reworded by the re-ask, the only call that resumes.
function outcome(o: Options, resume: boolean, end: Ending, parsed: Parsed): [ErrorKind | null, string, lost: boolean] {
  const stop = end.killed ? "killed" : end.timedOut ? "timeout" : end.idle ? "idle_timeout" : undefined;
  const how = end.signal ? `signal ${end.signal}` : `exit ${end.code}`;
  switch (decide(o.agent, { resume }, { ...end, stop }, parsed)) {
    case "ok": return [null, "", false];
    case "spawn_error": return ["spawn_error", `could not start ${o.agent}: ${end.spawnError}`, false];
    case "session_lost": return ["agent_error", `${o.agent} found no session to resume`, true];
    case "stopped":
      if (stop === "killed") return ["killed", KILLED, false];
      if (stop === "timeout") return ["timeout", `no final event within ${o.timeout}; the agent's process tree was killed`, false];
      return ["idle_timeout", `no output for ${o.idleTimeout}; the agent's process tree was killed`, false];
    case "agent_error": return ["agent_error", parsed.error ?? "", false];
    case "no_final_event": return ["agent_error", `${o.agent} ended without a final event (${how})${parsed.plainTail ? `: ${parsed.plainTail}` : ""}`, false];
  }
}

export async function agentCommand(args: string[]): Promise<number> {
  let o: Options;
  try {
    o = parseOptions(args);
  } catch (err) {
    console.error(`${agentUsage}\npotok agent: ${(err as Error).message}`); // the reason last: the runner and pi-tick keep the last line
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
    const adapter = adapters[o.agent];
    const outFile = join(o.dir, "out.jsonl");
    const out = openSync(outFile, "w", 0o600);
    // A re-ask appends to the same out.jsonl; each call is parsed from its own bytes.
    const call = async (resume: boolean, tools: Tools, prompt: string) => {
      const from = fstatSync(out).size;
      const policy = agents[o.agent].policy(tools, o.dir);
      const c = adapter.command({ sessionId, resume, model: o.model, thinking: o.thinking, schema: o.schema?.text, args: policy.args, env: policy.env, prompt });
      const end = await run([bin(o.agent, c.bin), ...c.args], { ...childEnv(), ...c.env }, c.stdin, o.cwd, out, deadline, o.idleMs, signals);
      const text = readFileSync(outFile).subarray(from).toString("utf8");
      let parsed: Parsed;
      try {
        parsed = adapter.parse(text);
      } catch (err) {
        parsed = { completed: false, error: `could not parse ${o.agent} output: ${(err as Error).message}`, final: "", answer: "", denied: [], usage: null, plainTail: "" };
      }
      return { end, parsed, decided: outcome(o, resume, end, parsed) };
    };
    // Agents without a schema flag get the schema in the prompt.
    const first = await call(false, o.permission, adapter.caps.schemaFlag ? o.prompt : withSchema(o.prompt, o.schema?.text));
    if (agents[o.agent].picksId) sessionId = first.parsed.sessionId || sessionId;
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
        last = await call(true, "none", reaskPrompt(o.schema, checked.errors));
        const again = check(o.schema, last.parsed);
        const [e2, m2, lost] = last.decided;
        reask = { ok: false };
        if (lost) [error, message] = ["schema_invalid", "the re-ask found no session to resume"];
        else if (e2 === "killed" || e2 === "timeout" || e2 === "idle_timeout") [error, message] = [e2, m2];
        else if (e2) [error, message] = ["schema_invalid", `the re-ask failed: ${m2}`];
        else if (!again.ok) [error, message] = ["schema_invalid", again.errors.join("; ")];
        else [error, message, value, reask.ok] = [null, "", again.value, true];
      }
    }
    closeSync(out);
    // codex reports a session total, so the re-ask's includes the first call's.
    const used = (last === first || adapter.caps.usageScope === "session" ? [last.parsed.usage ?? first.parsed.usage] : [first.parsed.usage, last.parsed.usage]).filter((u): u is Usage => u !== null);
    const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
    const usage = used.length ? used.reduce((a, u) => ({ input: a.input + u.input, output: a.output + u.output, cost: add(a.cost, u.cost) })) : null;
    writeJson(join(o.dir, "output.json"), error ? null : value);
    writeJson(join(o.dir, "result.json"), result(error, message, {
      exit_code: last.end.code, signal: last.end.signal, reask, permission_denied: first.parsed.denied, // the re-ask has no tools to refuse
      tokens: usage && { input: usage.input, output: usage.output }, cost: usage?.cost ?? null, // null: the agent reports no cost (codex, agy)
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

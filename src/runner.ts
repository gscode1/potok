// `potok run` and `potok resume`: the steps of one workflow, up to 4 at a time (design.md, Layer 2 and Reliability).
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { keepAwake, killTree } from "@gscode1/agent-adapters/proc";
import { runId, writeJson } from "./agent.ts";
import { compileSchema, validate } from "./output.ts";
import { appendEvent, findRepo, isSurely, processStart, readEvents, readJson, releaseLock, type Repo, session, stateRoot, takeLock, type Event } from "./state.ts";
import { cost, findRun } from "./show.ts";
import { holds, human, Invalid, loadWorkflow, PARALLEL, render, resolveInputs, safe, type Done, type Step, type Values, type Workflow } from "./workflow.ts";

export const runUsage = "usage: potok run <file> [--input name=value]... [--dry-run] [--detach]";
export const resumeUsage = "usage: potok resume <run-id> [--detach]";

const pkg: { version: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: string;
}

// The end of one attempt, as its step_end event and result.json record it.
interface Outcome {
  status: "ok" | "failed";
  error: string | null;
  message: string;
  output: unknown;
  tokens?: unknown;
  cost?: number | null;
}

// A started step, from its folder to its output; `done` settles when it has ended.
interface Running {
  step: Step;
  attempt: number;
  dir: string;
  pid?: number;
  done: Promise<void>;
}
// What a resume keeps and reruns: the kept steps' values, the steps to rerun in file order,
// and each step's highest attempt so far.
interface Resume {
  steps: Values["steps"];
  rerun: Step[];
  base: Map<string, number>;
}
// Where a run failed.
interface At {
  step: Step;
  attempt: number;
  error: string;
  message: string;
}

// Runs argv in its own process group, so killTree reaches it and everything it started,
// and a signal to potok's group does not: potok owns the kill. Wall-clock deadline.
function spawnStep(argv: string[], cwd: string, env: NodeJS.ProcessEnv, outFile: string, timeoutMs: number, started: (pid: number) => void): Promise<Ended> {
  const end: Ended = { code: null, signal: null, timedOut: false };
  const out = openSync(outFile, "a", 0o600);
  return new Promise((done) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", out, out] });
    closeSync(out);
    if (child.pid) started(child.pid);
    let killing: Promise<void> | undefined;
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (Date.now() < deadline || killing || !child.pid) return;
      end.timedOut = true;
      killing = killTree(child.pid);
    }, 250);
    child.once("error", (err) => {
      end.spawnError = `could not start in ${cwd}: ${err.message}`;
      if (!child.pid) done(end); // no close follows a failed spawn
    });
    child.once("close", async (code, signal) => {
      clearInterval(timer);
      [end.code, end.signal] = [code, signal];
      await killing;
      done(end);
    });
  });
}

// Only the last bytes: a step's log can be larger than memory, or than a string can hold.
function tail(file: string, bytes: number): string {
  if (!existsSync(file)) return "";
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(bytes);
  const n = readSync(fd, buf, { position: Math.max(0, fstatSync(fd).size - bytes) });
  closeSync(fd);
  return buf.toString("utf8", 0, n).trim();
}
const lastLine = (file: string) => tail(file, 4096).split("\n").at(-1)!.slice(-300);

// `git -C <dir> <command> <subcommand> ...`. Not spawnSync: a large checkout must not hold up signal handling.
// Hooks off: worktree add exits with a failing post-checkout hook's status (git-lfs, husky) though the worktree was made.
const git = (args: string[]) => new Promise<void>((done, fail) =>
  execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], (err, _out, stderr) => (err ? fail(new Error(`git ${args[2]} ${args[3]} failed: ${stderr?.trim() || err.message}`)) : done())));

const hashFile = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const headOf = (dir: string) => spawnSync("git", ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"], { encoding: "utf8" }).stdout?.trim() || null;
// Bad usage, an invalid workflow or a refused resume: exit 2.
function invalid(err: unknown): number {
  for (const l of err instanceof Invalid ? err.errors : [(err as Error).message]) console.error(safe(`potok: ${l}`));
  return 2;
}

// A lost run's steps may still be running: kill every attempt without a step_end, if its pid
// is surely still that process. verify_start and step_start of one attempt may both match;
// the agent's pid has ended by the time verify starts, and isSurely rules it out.
async function killLost(runDir: string): Promise<void> {
  const events = readEvents(join(runDir, "events.jsonl"));
  if (events.slice(session(events)).some((e) => e.type === "run_end")) return;
  const ended = new Set(events.filter((e) => e.type === "step_end").map((e) => `${e.step}/${e.attempt}`));
  const open = events.filter((e) => (e.type === "step_start" || e.type === "verify_start") && !ended.has(`${e.step}/${e.attempt}`));
  await Promise.all(open.map((e) => (isSurely(e.pid, e.pid_start) ? killTree(e.pid) : undefined)));
}

// The steps and their prompts, with values of earlier steps left as <steps.x.output>. Touches no state.
function dryRun(wf: Workflow, inputs: Record<string, string>): number {
  for (const s of wf.steps) {
    const what = s.agent ? `agent ${s.agent}${s.model ? ` ${s.model}` : ""}${s.thinking ? ` ${s.thinking}` : ""}, ${s.permission}` : "shell";
    const extra = [s.dependsOn && (s.dependsOn.length ? `after ${s.dependsOn.join(", ")}` : "at once"), s.if && `if ${s.if.ref} ${s.if.op} ${s.if.value}`, s.verify && `verify: ${s.verify}`, s.attempts > 1 && `attempts ${s.attempts}`, `timeout ${s.timeout}`];
    console.log(`--- ${s.n}. ${s.id} (${what}) · ${extra.filter(Boolean).join(" · ")}`);
    console.log((s.agent ? render(s.prompt!, { inputs, steps: {} }, (ref) => `<${ref}>`) : s.run!).trimEnd());
  }
  return 0;
}

// The runner goes into its own session, so it outlives the agent shell that started it.
// `started` is printed once its run_start or run_resume is written; a busy runner exits 75 before that.
async function startDetached(args: string[], name: string, started: string, ready: () => boolean, lockFile: string): Promise<number> {
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], { detached: true, stdio: "ignore" });
  let code: number | null | undefined;
  child.once("exit", (c) => (code = c));
  child.unref();
  while (code === undefined && !ready()) await new Promise((r) => setTimeout(r, 50));
  // A short run may have ended by now.
  if (code === undefined || ready()) {
    console.log(`potok: ${name} ${started}`);
    return 0;
  }
  if (code === 75) console.log(`potok: ${name} busy: run ${(readJson(lockFile) as { run_id?: string } | undefined)?.run_id ?? "?"} still running`);
  else console.error(`potok: ${name}: the background runner exited ${code} before starting`);
  return code ?? 1;
}

export async function runCommand(args: string[]): Promise<number> {
  let wf: Workflow;
  let inputs: Record<string, string>;
  let repo: Repo, wfDir: string;
  let id = runId();
  let detach = false;
  try {
    const { values: v, positionals } = parseArgs({
      args, allowPositionals: true,
      // --run-id is internal: --detach hands its id to the background runner.
      options: { input: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, detach: { type: "boolean" }, "run-id": { type: "string" } },
    });
    if (positionals.length !== 1 || (v["run-id"] && !/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(v["run-id"]))) throw new Invalid([runUsage]);
    [id, detach] = [v["run-id"] ?? id, v.detach === true];
    wf = loadWorkflow(positionals[0]!);
    inputs = resolveInputs(wf, v.input ?? []);
    if (v["dry-run"]) return dryRun(wf, inputs);
    repo = findRepo(process.cwd());
    if (!repo.git && wf.steps.some((s) => s.isolate)) throw new Error(`${process.cwd()} is not in a git repository, which isolate: worktree needs`);
    wfDir = join(stateRoot(), repo.key, wf.name);
    mkdirSync(wfDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    return invalid(err);
  }
  const runDir = join(wfDir, id);
  if (detach) return startDetached(["run", ...args.filter((a) => a !== "--detach"), "--run-id", id], wf.name, `started run ${id}`, () => existsSync(join(runDir, "events.jsonl")), join(wfDir, "lock"));
  return locked(wfDir, wf.name, id, () => execute(wf, inputs, repo, runDir, id));
}

// Runs `body` holding the workflow's lock, after killing what a lost run that held it left running.
async function locked(wfDir: string, name: string, id: string, body: () => Promise<number>): Promise<number> {
  const lockFile = join(wfDir, "lock");
  const lock = takeLock(lockFile, { pid: process.pid, start: processStart(process.pid), run_id: id });
  if (lock.busy) {
    console.log(`potok: ${name} busy: run ${lock.busy.run_id} still running`);
    return 75;
  }
  try {
    if (lock.stale) await killLost(join(wfDir, lock.stale.run_id));
    return await body();
  } finally {
    releaseLock(lockFile);
  }
}

// What a resume of this run keeps and reruns (design.md, Reruns); throws why it refuses.
function planResume(runDir: string, repo: Repo, id: string): { wf: Workflow; inputs: Record<string, string>; resume: Resume; notes: string[] } {
  const ev = readEvents(join(runDir, "events.jsonl"));
  const start = ev.find((e) => e.type === "run_start");
  if (!start?.file_hash) throw new Error(`run ${id} was recorded before resume existed; run it from the start`);
  const from = ev[session(ev)]!;
  const end = ev.slice(session(ev)).findLast((e) => e.type === "run_end");
  if (end?.status === "ok") throw new Error(`run ${id} ended ok; nothing to resume`);
  // The same bytes, so step numbers, ids and inputs mean what they meant in the run. A file outside the repo is found by its recorded path: relative to the repo it depends on the checkout's depth.
  const rel = relative(String(start.repo), String(start.file)), outside = rel.startsWith("..") || isAbsolute(rel);
  const file = outside ? String(start.file) : join(repo.root, rel);
  if (!existsSync(file) || hashFile(file) !== start.file_hash) throw new Error(`${outside ? file : rel} changed since run ${id}; run it from the start`);
  const wf = loadWorkflow(file);
  // Kept steps may have committed: their commits must be in this checkout.
  const head = (end?.head ?? from.head) as string | null | undefined;
  if (head && spawnSync("git", ["-C", repo.root, "merge-base", "--is-ancestor", head, "HEAD"]).status !== 0) {
    throw new Error(`run ${id} got to ${head.slice(0, 7)}; HEAD ${repo.head?.slice(0, 7) ?? "(none)"} does not contain it`);
  }
  // A step's last end counts only if no attempt started after it and no later resume reran it.
  // Attempt numbers continue from the highest seen, ended or not: killLost keys on step/attempt.
  const last = new Map<string, Event>();
  const base = new Map<string, number>();
  const started = new Map<string, string>(); // the checkout each step last started in
  let checkout = "";
  for (const e of ev) {
    const step = String(e.step);
    if (e.type === "run_start" || e.type === "run_resume") checkout = String(e.repo);
    if (e.type === "run_resume") for (const s of e.rerun as string[]) last.delete(s);
    if (e.type === "step_start") {
      last.delete(step);
      started.set(step, checkout);
    }
    if (e.type === "step_end") last.set(step, e);
    if (e.type === "step_start" || e.type === "step_end") base.set(step, Math.max(base.get(step) ?? 0, Number(e.attempt) || 0));
  }
  const steps = Object.create(null) as Values["steps"];
  for (const s of wf.steps) {
    const e = last.get(s.id);
    const dir = join(runDir, "steps", `${String(s.n).padStart(2, "0")}-${s.id}`);
    // A step whose worktree or output is gone cannot hand its work on.
    const ok = e?.status === "ok" && existsSync(join(dir, "output.json")) && (!s.isolate || existsSync(join(dir, "wt")));
    // Only an `if` skip is kept; a step skipped after a failure never ran.
    const skipped = e?.status === "skipped" && String(e.message).startsWith("if ");
    if (ok || skipped) steps[s.id] = { status: ok ? "ok" : "skipped", output: ok ? (readJson(join(dir, "output.json")) ?? null) : null, dir };
  }
  const seed = wf.steps.filter((s) => !steps[s.id]).map((s) => s.id);
  const rerun = wf.steps.filter((s) => seed.includes(s.id) || seed.some((x) => s.ancestors.has(x)));
  for (const s of rerun) delete steps[s.id];
  const notes = rerun.filter((s) => started.has(s.id) && !s.isolate && (!s.agent || s.permission === "edit")).map((s) => `${s.id} may have left half-done changes in ${started.get(s.id)}`);
  if (Object.keys(steps).length && repo.root !== from.repo) notes.push(`run ${id} ran in ${String(from.repo)}; uncommitted changes of its kept steps are not in this checkout`);
  return { wf, inputs: start.inputs as Record<string, string>, resume: { steps, rerun, base }, notes };
}

export async function resumeCommand(args: string[]): Promise<number> {
  let repo: Repo;
  let runDir: string;
  let id: string;
  let detach: boolean;
  try {
    const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: { detach: { type: "boolean" } } });
    if (positionals.length !== 1) throw new Invalid([resumeUsage]);
    [id, detach] = [positionals[0]!, v.detach === true];
    repo = findRepo(process.cwd());
    const found = findRun(id);
    if (!found) throw new Error(`no run ${id} in ${stateRoot()}`);
    if (dirname(dirname(found)) !== join(stateRoot(), repo.key)) throw new Error(`run ${id} is not a run of this ${repo.git ? "repository" : "folder"}`);
    runDir = found;
    // A detached resume refuses here, where its reason can still be printed; the runner checks again under the lock.
    if (detach) planResume(runDir, repo, id);
  } catch (err) {
    return invalid(err);
  }
  const wfDir = dirname(runDir);
  const name = basename(wfDir);
  const resumes = () => readEvents(join(runDir, "events.jsonl")).filter((e) => e.type === "run_resume").length;
  if (detach) {
    const before = resumes();
    return startDetached(["resume", id], name, `resumed run ${id}`, () => resumes() > before, join(wfDir, "lock"));
  }
  return locked(wfDir, name, id, async () => {
    // This run may be lost while another run took the lock after it: its steps may still run.
    await killLost(runDir);
    let plan: ReturnType<typeof planResume>;
    try {
      plan = planResume(runDir, repo, id);
    } catch (err) {
      return invalid(err);
    }
    for (const n of plan.notes) console.log(safe(`potok: ${name} ${n}`));
    return execute(plan.wf, plan.inputs, repo, runDir, id, plan.resume);
  });
}

async function execute(wf: Workflow, inputs: Record<string, string>, repo: Repo, runDir: string, id: string, resume?: Resume): Promise<number> {
  mkdirSync(join(runDir, "steps"), { recursive: true, mode: 0o700 });
  const emit = (e: Event) => appendEvent(join(runDir, "events.jsonl"), e);
  const t0 = Date.now();
  const proc = { repo: repo.root, cwd: process.cwd(), head: repo.head, pid: process.pid, pid_start: processStart(process.pid), potok_version: pkg.version };
  if (resume) emit({ type: "run_resume", ...proc, rerun: resume.rerun.map((s) => s.id) });
  else emit({ type: "run_start", workflow: wf.name, file: wf.file, file_hash: hashFile(wf.file), inputs, ...proc });
  console.log(resume ? `potok: ${wf.name} resumes run ${id}: rerun ${resume.rerun.map((s) => s.id).join(", ") || "nothing"}` : `potok: ${wf.name} run ${id}`);
  keepAwake(process.pid);

  // No prototype: a step may be named __proto__.
  const values: Values = { inputs, steps: resume?.steps ?? (Object.create(null) as Values["steps"]) };
  const pending = resume ? [...resume.rerun] : [...wf.steps]; // not started
  const counts = { ran: 0, skipped: 0, kept: wf.steps.length - pending.length, cost: 0 };
  const failures: string[] = []; // failed with continue_on_error
  // A resumed step's attempts go on from its last one, with a fresh budget.
  const base = (step: Step) => resume?.base.get(step.id) ?? 0;
  const attemptOf = (step: Step, attempt: number) => (base(step) + step.attempts > 1 && attempt ? ` attempt ${attempt}/${base(step) + step.attempts}` : "");
  const running = new Map<string, Running>(); // each from its folder to its output
  let failed: At | undefined; // the first failure without continue_on_error: it fails the run
  let ended = false;
  let killing: Promise<unknown> | undefined;

  const progress = (step: Step, attempt: number, o: { status: string; error?: string | null }, ms?: number) =>
    console.log(`potok: ${wf.name} ${step.id} ${o.status}${o.error ? ` (${o.error})` : ""}${attemptOf(step, attempt)}${ms === undefined ? "" : ` in ${human(ms)}`}`);

  // Writes run_end and prints the summary line, once. `at` is the step that failed the run.
  const finish = (error: string | null, message = "", at?: { step: Step; attempt: number }): number => {
    ended = true;
    const ms = Date.now() - t0;
    const status = error ? "failed" : failures.length ? "ok_with_errors" : "ok";
    const where = at ? ` at ${at.step.id} (${error})${attemptOf(at.step, at.attempt)}` : ` (${error})`;
    const summary = error
      ? `potok: ${wf.name} failed${where} after ${human(ms)}: ${safe(message.split("\n")[0]!.slice(0, 300))} · run ${id}`
      : `potok: ${wf.name} ${status} in ${human(ms)} · ${counts.ran} ran, ${counts.skipped} skipped${counts.kept ? `, ${counts.kept} kept` : ""}${failures.length ? `, failed: ${failures.join(", ")}` : ""}${counts.cost ? ` · ${cost(counts.cost)}` : ""} · run ${id}`;
    // Where the next resume must start from: steps may have committed in the checkout.
    emit({ type: "run_end", status, error, step: at?.step.id ?? null, summary, head: headOf(repo.root) });
    console.log(summary);
    return error ? 1 : 0;
  };

  const skipPending = (why: string) => pending.forEach((s) => {
    emit({ type: "step_end", step: s.id, attempt: 0, status: "skipped", error: null, message: why });
    progress(s, 0, { status: "skipped" });
  });

  // The end events and summary come first: pi-tick sends SIGKILL after its grace. A failure
  // already recorded stays the run's; otherwise the first running step in file order is.
  let exitCode = 1;
  const abort = (error: "killed" | "internal", message: string) => {
    const now = [...running.values()].sort((a, b) => a.step.n - b.step.n);
    // Kill even if writing fails (a full disk): the lock goes with potok, so no later run would.
    try {
      for (const r of now) emit({ type: "step_end", step: r.step.id, attempt: r.attempt, status: "failed", error, message, ms: null, tokens: null, cost: null });
      const at = failed ?? (now[0] && { ...now[0], error, message });
      skipPending(at ? `after ${at.step.id} failed (${at.error})` : `the run failed (${error})`);
      exitCode = finish(at?.error ?? error, at?.message ?? message, at);
    } finally { killing = Promise.all(now.map((r) => r.pid && killTree(r.pid))); }
    // The error may be that a folder could not be created.
    for (const r of now) if (existsSync(r.dir)) writeJson(join(r.dir, "output.json"), null);
  };
  // SIGHUP too: closing the terminal must not leave the steps running.
  const onSignal = (sig: NodeJS.Signals) => {
    if (!ended) abort("killed", `stopped by ${sig}`);
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const sig of signals) process.on(sig, onSignal);

  // The variables every step, verify and agent call sees (design.md, Passing values).
  // Only the steps this one waits for: any other may or may not have ended, depending on timing.
  const stepEnv = (step: Step, dir: string, extra: Record<string, string>): NodeJS.ProcessEnv => {
    // Not an outer run's: a step may start a run of its own.
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^POTOK_(RUN_DIR|OUTPUT|INPUT_.*|STEP_.*)$/.test(k))), POTOK_RUN_DIR: runDir, POTOK_STEP_DIR: dir, ...extra };
    for (const [k, v] of Object.entries(values.inputs)) env[`POTOK_INPUT_${k.toUpperCase()}`] = v;
    for (const [k, s] of Object.entries(values.steps).filter(([k]) => step.ancestors.has(k))) {
      const p = `POTOK_STEP_${k.toUpperCase()}`;
      [env[`${p}_STATUS`], env[`${p}_OUTPUT`], env[`${p}_DIR`]] = [s.status, join(s.dir, "output.json"), s.dir];
    }
    return env;
  };

  // An isolated step's cwd is relative to its worktree.
  const cwdOf = (step: Step, dir: string) => resolve(step.isolate ? join(dir, "wt") : repo.root, step.cwd ?? ".");

  const shellAttempt = async (step: Step, attempt: number, dir: string, adir: string): Promise<Outcome> => {
    const outFile = join(adir, "out.log");
    const outputFile = join(adir, "output.json");
    const end = await spawnStep(["/bin/sh", "-c", step.run!], cwdOf(step, dir), stepEnv(step, dir, { POTOK_OUTPUT: outputFile }), outFile, step.timeoutMs, (pid) => {
      running.get(step.id)!.pid = pid;
      emit({ type: "step_start", step: step.id, attempt, pid, pid_start: processStart(pid) });
    });
    const fail = (error: string, message: string): Outcome => ({ status: "failed", error, message, output: null });
    if (end.spawnError) return fail("spawn_error", end.spawnError);
    if (end.timedOut) return fail("timeout", `no end within ${step.timeout}; the step's process tree was killed`);
    if (end.code !== 0) return fail("exit_code", `${end.signal ? `signal ${end.signal}` : `exit ${end.code}`}${lastLine(outFile) ? `: ${lastLine(outFile)}` : ""}`);
    let output: unknown = null;
    try {
      const text = readFileSync(outputFile, "utf8");
      if (text.trim()) output = JSON.parse(text);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return fail("schema_invalid", `$POTOK_OUTPUT is not JSON: ${(err as Error).message}`);
    }
    const checked = step.schema ? validate(compileSchema(step.schema), output) : undefined;
    if (checked && !checked.ok) return fail("schema_invalid", checked.errors.join("; "));
    return { status: "ok", error: null, message: "", output };
  };

  // One `potok agent` call, in its own process group like a shell step, then verify.
  const agentAttempt = async (step: Step, attempt: number, dir: string, adir: string, prompt: string): Promise<Outcome> => {
    const cwd = cwdOf(step, dir);
    writeFileSync(join(adir, "prompt.md"), prompt, { mode: 0o600 });
    // --model=: a model name may start with a dash.
    const argv = [
      process.execPath, ...process.execArgv, process.argv[1]!, "agent", "--agent", step.agent!, "--prompt-file", join(adir, "prompt.md"),
      "--dir", adir, "--cwd", cwd, "--permission", step.permission, "--timeout", step.timeout,
      ...(step.model ? [`--model=${step.model}`] : []), ...(step.thinking ? ["--thinking", step.thinking] : []), ...(step.schema ? ["--schema", join(dir, "schema.json")] : []),
      ...(step.idleTimeout ? ["--idle-timeout", step.idleTimeout] : []),
    ];
    const started = (event: string) => (pid: number) => {
      running.get(step.id)!.pid = pid;
      emit({ type: event, step: step.id, attempt, pid, pid_start: processStart(pid), ...(event === "step_start" ? { agent: step.agent, model: step.model, thinking: step.thinking } : {}) });
    };
    // potok agent keeps its own deadline; this one only catches potok agent itself hanging.
    const agentLog = join(adir, "agent.log");
    const end = await spawnStep(argv, cwd, stepEnv(step, dir, {}), agentLog, step.timeoutMs + 60_000, started("step_start"));
    const r = readJson(join(adir, "result.json")) as Record<string, unknown> | undefined;
    const o: Outcome = { status: "failed", error: "internal", message: `potok agent ended (exit ${end.code}) without result.json${lastLine(agentLog) ? `: ${lastLine(agentLog)}` : ""}`, output: null, tokens: r?.tokens, cost: typeof r?.cost === "number" ? r.cost : null };
    if (end.spawnError) return { ...o, error: "spawn_error", message: end.spawnError };
    if (end.timedOut) return { ...o, error: "timeout", message: `potok agent did not end within ${step.timeout} and a minute` };
    if (!r) return o;
    if (r.reask) emit({ type: "reask", step: step.id, attempt, ok: (r.reask as { ok: boolean }).ok });
    if (r.status !== "ok") return { ...o, error: String(r.error), message: String(r.message) };
    const done: Outcome = { ...o, status: "ok", error: null, message: "", output: readJson(join(adir, "output.json")) ?? null };
    if (!step.verify || ended) return done;
    const log = join(adir, "verify.log");
    const t = Date.now();
    const v = await spawnStep(["/bin/sh", "-c", step.verify], cwd, stepEnv(step, dir, {}), log, step.timeoutMs, started("verify_start"));
    if (ended) return done;
    emit({ type: "verify", step: step.id, attempt, exit: v.code, ms: Date.now() - t });
    if (v.spawnError || v.timedOut) return { ...o, error: "verify_failed", message: v.spawnError ?? `verify did not end within ${step.timeout}` };
    if (v.code !== 0) return { ...o, error: "verify_failed", message: `verify ${v.signal ? `signal ${v.signal}` : `exit ${v.code}`}${lastLine(log) ? `: ${lastLine(log)}` : ""}` };
    return done;
  };

  // One step from its folder to its output. It never rejects, so the scheduler's race always wakes.
  const runStep = async (r: Running): Promise<void> => {
    const { step, dir } = r;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 }); // a resumed step reuses its folder
      if (step.if && !holds(step.if, values)) {
        writeJson(join(dir, "output.json"), null);
        emit({ type: "step_end", step: step.id, attempt: 0, status: "skipped", error: null, message: `if ${step.if.ref} ${step.if.op} ${step.if.value} is false` });
        values.steps[step.id] = { status: "skipped", output: null, dir };
        counts.skipped++;
        progress(step, 0, { status: "skipped" });
        return;
      }
      // What ran, after templating.
      const prompt = step.prompt === undefined ? "" : render(step.prompt, values);
      writeFileSync(join(dir, step.agent ? "prompt.md" : "cmd"), step.agent ? prompt : step.run!, { mode: 0o600 });
      if (step.agent && step.schema) writeJson(join(dir, "schema.json"), step.schema);
      // At the HEAD where this run or resume started; a failure is internal, so it is not retried.
      if (step.isolate) {
        const wt = join(dir, "wt");
        // A rerun gets a fresh worktree, so a fix committed since the run reaches it.
        if (resume) {
          await git(["-C", repo.root, "worktree", "remove", "--force", wt]).catch(() => {});
          rmSync(wt, { recursive: true, force: true });
          await git(["-C", repo.root, "worktree", "prune"]);
        }
        await git(["-C", repo.root, "worktree", "add", "--detach", wt, repo.head ?? "HEAD"]);
        if (ended) return;
      }
      let o: Outcome | undefined;
      let attempt = base(step);
      while (attempt < base(step) + step.attempts) {
        r.attempt = ++attempt;
        const adir = join(dir, `attempt-${attempt}`);
        mkdirSync(adir, { mode: 0o700 });
        const t = Date.now();
        // A fresh session each time; from attempt 2 the prompt says what went wrong (design.md, Step fields).
        const verifyTail = o && tail(join(dir, `attempt-${attempt - 1}`, "verify.log"), 4096);
        const retry = o ? `\n\n## Previous attempt failed\n\n${o.error}: ${o.message}\n${verifyTail ? `\nThe last 4 KB of the verify output:\n\n\`\`\`\n${verifyTail}\n\`\`\`\n` : ""}` : "";
        o = step.agent ? await agentAttempt(step, attempt, dir, adir, prompt + retry) : await shellAttempt(step, attempt, dir, adir);
        r.pid = undefined;
        if (ended) return;
        const ms = Date.now() - t;
        counts.cost += o.cost ?? 0;
        if (!step.agent) writeJson(join(adir, "result.json"), { status: o.status, error: o.error, message: o.message, ms });
        // The worktree's HEAD: equal to the head it started at when the step did not commit.
        const commit = step.isolate ? { commit: headOf(join(dir, "wt")) } : {};
        emit({ type: "step_end", step: step.id, attempt, status: o.status, error: o.error, message: o.message, ms, tokens: o.tokens ?? null, cost: o.cost ?? null, ...commit });
        progress(step, attempt, o, ms);
        // A kill or a missing program will not go better a second time; after another step failed the run, no more tries.
        if (o.status === "ok" || o.error === "spawn_error" || o.error === "internal" || o.error === "killed" || failed) break;
      }
      if (!o) return;
      writeJson(join(dir, "output.json"), o.status === "ok" ? o.output : null);
      values.steps[step.id] = { status: o.status, output: o.output, dir } satisfies Done;
      counts.ran++;
      if (o.status === "failed" && step.continueOnError) failures.push(step.id);
      else if (o.status === "failed") failed ??= { step, attempt, error: o.error!, message: o.message };
    } catch (err) {
      // Not after a signal: abort has written this step's end.
      if (ended) return;
      const message = (err as Error).stack ?? String(err);
      emit({ type: "step_end", step: step.id, attempt: r.attempt, status: "failed", error: "internal", message, ms: null, tokens: null, cost: null });
      if (existsSync(dir)) writeJson(join(dir, "output.json"), null); // the error may be that it could not be created
      progress(step, r.attempt, { status: "failed", error: "internal" });
      values.steps[step.id] = { status: "failed", output: null, dir };
      counts.ran++;
      if (step.continueOnError) failures.push(step.id);
      else failed ??= { step, attempt: r.attempt, error: "internal", message };
    } finally {
      running.delete(step.id);
    }
  };

  // Starts ready steps in file order while a slot is free, then waits for any to end. A step is
  // ready once every step it waits for has a value; after a failure nothing more starts and the
  // running steps finish.
  try {
    for (;;) {
      for (const step of [...pending]) {
        if (ended || failed || running.size >= PARALLEL) break;
        if (![...step.ancestors].every((id) => Object.hasOwn(values.steps, id))) continue;
        pending.splice(pending.indexOf(step), 1);
        const r: Running = { step, attempt: base(step) + 1, dir: join(runDir, "steps", `${String(step.n).padStart(2, "0")}-${step.id}`), done: Promise.resolve() };
        running.set(step.id, r);
        r.done = runStep(r);
      }
      if (!running.size) break;
      await Promise.race([...running.values()].map((r) => r.done));
    }
    if (!ended) {
      if (failed) skipPending(`after ${failed.step.id} failed`);
      exitCode = failed ? finish(failed.error, failed.message, failed) : finish(null);
    }
  } catch (err) {
    if (!ended) abort("internal", (err as Error).stack ?? String(err));
  } finally {
    // Until the kills are done, so a second signal does not end potok halfway through them.
    await killing;
    // Best effort and silent, so the summary stays the last line. A run that failed keeps every
    // worktree for diagnosis, and so does a failed step.
    const remove = exitCode === 0 ? wf.steps.filter((s) => s.isolate && values.steps[s.id]?.status === "ok") : [];
    for (const s of remove) await git(["-C", repo.root, "worktree", "remove", "--force", join(values.steps[s.id]!.dir, "wt")]).catch(() => {});
    for (const sig of signals) process.off(sig, onSignal);
  }
  return exitCode;
}

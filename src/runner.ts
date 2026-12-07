// `potok run`: the steps of one workflow in file order (design.md, Layer 2 and Reliability).
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runId, writeJson } from "./agent.ts";
import { compileSchema, validate } from "./output.ts";
import { keepAwake, killTree } from "./proc.ts";
import { appendEvent, findRepo, isSurely, processStart, readEvents, releaseLock, type Repo, stateRoot, takeLock, type Event } from "./state.ts";
import { holds, human, Invalid, loadWorkflow, resolveInputs, type Done, type Step, type Values, type Workflow } from "./workflow.ts";

export const runUsage = "usage: potok run <file> [--input name=value]...";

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

function lastLine(file: string): string {
  try {
    return readFileSync(file, "utf8").trim().split("\n").at(-1)!.slice(-300);
  } catch {
    return "";
  }
}

// A lost run's step may still be running: kill it, if its pid is surely still that process.
async function killLost(runDir: string): Promise<void> {
  const events = readEvents(join(runDir, "events.jsonl"));
  if (events.some((e) => e.type === "run_end")) return;
  const last = events.findLast((e) => e.type === "step_start" || e.type === "verify_start");
  if (last && isSurely(last.pid, last.pid_start)) await killTree(last.pid);
}

export async function runCommand(args: string[]): Promise<number> {
  let wf: Workflow;
  let inputs: Record<string, string>;
  let repo: Repo;
  try {
    const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: { input: { type: "string", multiple: true } } });
    if (positionals.length !== 1) throw new Invalid([runUsage]);
    wf = loadWorkflow(positionals[0]!);
    inputs = resolveInputs(wf, v.input ?? []);
    repo = findRepo(process.cwd());
  } catch (err) {
    for (const l of err instanceof Invalid ? err.errors : [(err as Error).message]) console.error(`potok: ${l}`);
    return 2;
  }
  const id = runId();
  const wfDir = join(stateRoot(), repo.key, wf.name);
  mkdirSync(wfDir, { recursive: true, mode: 0o700 });
  const lockFile = join(wfDir, "lock");
  const lock = takeLock(lockFile, { pid: process.pid, start: processStart(process.pid), run_id: id });
  if (lock.busy) {
    console.log(`potok: ${wf.name} busy: run ${lock.busy.run_id} still running`);
    return 75;
  }
  try {
    if (lock.stale) await killLost(join(wfDir, lock.stale.run_id));
    return await execute(wf, inputs, repo, join(wfDir, id), id);
  } finally {
    releaseLock(lockFile);
  }
}

async function execute(wf: Workflow, inputs: Record<string, string>, repo: Repo, runDir: string, id: string): Promise<number> {
  mkdirSync(join(runDir, "steps"), { recursive: true, mode: 0o700 });
  const emit = (e: Event) => appendEvent(join(runDir, "events.jsonl"), e);
  const t0 = Date.now();
  emit({
    type: "run_start", workflow: wf.name, file: wf.file, inputs, repo: repo.root, cwd: process.cwd(), head: repo.head,
    pid: process.pid, pid_start: processStart(process.pid), potok_version: pkg.version,
  });
  console.log(`potok: ${wf.name} run ${id}`);
  keepAwake(process.pid);

  const values: Values = { inputs, steps: {} };
  const counts = { ran: 0, skipped: 0, cost: 0 };
  const failures: string[] = []; // failed with continue_on_error
  let current: { step: Step; attempt: number; pid?: number } | undefined;
  let ended = false;
  let killing: Promise<void> | undefined;

  const progress = (step: Step, attempt: number, o: { status: string; error?: string | null }, ms?: number) =>
    console.log(`potok: ${wf.name} ${step.id} ${o.status}${o.error ? ` (${o.error})` : ""}${step.attempts > 1 && attempt ? ` attempt ${attempt}/${step.attempts}` : ""}${ms === undefined ? "" : ` in ${human(ms)}`}`);

  // Writes run_end and prints the summary line, once. `at` is the step that failed the run.
  const finish = (error: string | null, message = "", at?: { step: Step; attempt: number }): number => {
    ended = true;
    const ms = Date.now() - t0;
    const status = error ? "failed" : failures.length ? "ok_with_errors" : "ok";
    const where = at ? ` at ${at.step.id} (${error})${at.step.attempts > 1 ? ` attempt ${at.attempt}/${at.step.attempts}` : ""}` : ` (${error})`;
    const summary = error
      ? `potok: ${wf.name} failed${where} after ${human(ms)}: ${message.split("\n")[0]!.slice(0, 300)} · run ${id}`
      : `potok: ${wf.name} ${status} in ${human(ms)} · ${counts.ran} ran, ${counts.skipped} skipped${failures.length ? `, failed: ${failures.join(", ")}` : ""}${counts.cost ? ` · $${counts.cost.toFixed(2)}` : ""} · run ${id}`;
    emit({ type: "run_end", status, error, summary });
    console.log(summary);
    return error ? 1 : 0;
  };

  const skipRest = (from: number, why: string) => {
    for (const s of wf.steps.slice(from)) emit({ type: "step_end", step: s.id, attempt: 0, status: "skipped", error: null, message: why });
  };

  // The end events and summary come first: pi-tick sends SIGKILL after its grace.
  let exitCode = 1;
  const onSignal = (sig: NodeJS.Signals) => {
    if (ended) return;
    const message = `stopped by ${sig}`;
    if (current) {
      const { step, attempt, pid } = current;
      emit({ type: "step_end", step: step.id, attempt, status: "failed", error: "killed", message, ms: null, tokens: null, cost: null });
      skipRest(step.n, `after ${step.id} was killed`);
      exitCode = finish("killed", message, { step, attempt });
      if (pid) killing = killTree(pid);
    } else {
      skipRest(Object.keys(values.steps).length, "the run was killed");
      exitCode = finish("killed", message);
    }
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  // The variables every step, verify and agent call sees (design.md, Passing values).
  const stepEnv = (dir: string, extra: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, POTOK_RUN_DIR: runDir, POTOK_STEP_DIR: dir, ...extra };
    for (const [k, v] of Object.entries(values.inputs)) env[`POTOK_INPUT_${k.toUpperCase()}`] = v;
    for (const [k, s] of Object.entries(values.steps)) {
      const p = `POTOK_STEP_${k.toUpperCase()}`;
      [env[`${p}_STATUS`], env[`${p}_OUTPUT`], env[`${p}_DIR`]] = [s.status, join(s.dir, "output.json"), s.dir];
    }
    return env;
  };

  const shellAttempt = async (step: Step, attempt: number, dir: string, adir: string): Promise<Outcome> => {
    const outFile = join(adir, "out.log");
    const outputFile = join(adir, "output.json");
    const end = await spawnStep(["/bin/sh", "-c", step.run!], resolve(repo.root, step.cwd ?? "."), stepEnv(dir, { POTOK_OUTPUT: outputFile }), outFile, step.timeoutMs, (pid) => {
      current = { step, attempt, pid };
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

  try {
    for (const step of wf.steps) {
      if (ended) break;
      const dir = join(runDir, "steps", `${String(step.n).padStart(2, "0")}-${step.id}`);
      mkdirSync(dir, { mode: 0o700 });
      if (step.if && !holds(step.if, values)) {
        writeJson(join(dir, "output.json"), null);
        emit({ type: "step_end", step: step.id, attempt: 0, status: "skipped", error: null, message: `if ${step.if.ref} ${step.if.op} ${step.if.value} is false` });
        values.steps[step.id] = { status: "skipped", output: null, dir };
        counts.skipped++;
        progress(step, 0, { status: "skipped" });
        continue;
      }
      let o: Outcome | undefined;
      let attempt = 0;
      while (attempt < step.attempts) {
        attempt++;
        const adir = join(dir, `attempt-${attempt}`);
        mkdirSync(adir, { mode: 0o700 });
        const t = Date.now();
        o = await shellAttempt(step, attempt, dir, adir);
        current = undefined;
        if (ended) break;
        const ms = Date.now() - t;
        counts.cost += o.cost ?? 0;
        writeJson(join(adir, "result.json"), { status: o.status, error: o.error, message: o.message, ms });
        emit({ type: "step_end", step: step.id, attempt, status: o.status, error: o.error, message: o.message, ms, tokens: o.tokens ?? null, cost: o.cost ?? null });
        progress(step, attempt, o, ms);
        // A kill or a missing program will not go better a second time.
        if (o.status === "ok" || o.error === "spawn_error" || o.error === "internal") break;
      }
      if (ended || !o) break;
      writeJson(join(dir, "output.json"), o.status === "ok" ? o.output : null);
      values.steps[step.id] = { status: o.status, output: o.output, dir } satisfies Done;
      counts.ran++;
      if (o.status === "failed" && step.continueOnError) failures.push(step.id);
      else if (o.status === "failed") {
        skipRest(step.n, `after ${step.id} failed`);
        exitCode = finish(o.error, o.message, { step, attempt });
      }
    }
    if (!ended) exitCode = finish(null);
  } catch (err) {
    const message = (err as Error).stack ?? String(err);
    if (!ended) exitCode = current ? finish("internal", message, current) : finish("internal", message);
    if (current?.pid) killing = killTree(current.pid);
  } finally {
    // Until the kill is done, so a second signal does not end potok halfway through it.
    await killing;
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
  return exitCode;
}

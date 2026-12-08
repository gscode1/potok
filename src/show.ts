// `potok list`, `log` and `show`: everything read back from run folders (design.md, Observability).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import type { AgentName } from "@gscode1/agent-adapters";
import { agents, events } from "./agents.ts";
import { findRepo, isSameProcess, readEvents, session, stateRoot } from "./state.ts";
import { human, loadWorkflow, safe } from "./workflow.ts";

interface StepView {
  step: string;
  status: string;
  attempts: number;
  error: string | null;
  message: string;
  ms: number;
  tokens: { input: number; output: number };
  cost: number;
  agent?: string;
  model?: string; thinking?: string; // as configured; absent: the agent's default
  commit?: string | null; // isolated steps: their worktree's HEAD
}

const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
// Folders only: a stray file such as .DS_Store is not a repo, workflow or run.
const ls = (dir: string, files = false) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => files || d.isDirectory()).map((d) => d.name) : []);
const runsOf = (wfDir: string) => ls(wfDir).filter((f) => RUN_ID.test(f)).sort().reverse();
const runsHere = (names?: string[], repoDir = join(stateRoot(), findRepo(process.cwd()).key)) =>
  (names ?? ls(repoDir)).flatMap((wf) => runsOf(join(repoDir, wf)).map((id) => join(repoDir, wf, id))).sort((x, y) => (x.split("/").at(-1)! < y.split("/").at(-1)! ? 1 : -1));

// Status comes from events alone: no run_end and a dead runner is a lost run. A resume starts
// a new session, so only a run_end after the last run_resume counts, and its runner's pid.
export function readRun(dir: string) {
  const ev = readEvents(join(dir, "events.jsonl"));
  const start = ev.find((e) => e.type === "run_start") ?? { type: "run_start" };
  const runner = ev[session(ev)] ?? start;
  const end = ev.slice(session(ev)).findLast((e) => e.type === "run_end");
  const steps = new Map<string, StepView>();
  for (const e of ev) {
    if (e.type !== "step_start" && e.type !== "step_end") continue;
    const s = steps.get(String(e.step)) ?? { step: String(e.step), status: "", attempts: 0, error: null, message: "", ms: 0, tokens: { input: 0, output: 0 }, cost: 0 };
    const t = e.tokens as StepView["tokens"] | null;
    Object.assign(s, e.type === "step_start" ? { status: "running", agent: e.agent, model: e.model, thinking: e.thinking } : { status: e.status, error: e.error ?? null, message: e.message ?? "", ...("commit" in e ? { commit: e.commit } : {}) }, {
      attempts: Math.max(s.attempts, Number(e.attempt ?? 0)), ms: s.ms + Number(e.ms ?? 0), cost: s.cost + Number(e.cost ?? 0),
      tokens: { input: s.tokens.input + (t?.input ?? 0), output: s.tokens.output + (t?.output ?? 0) },
    });
    steps.set(s.step, s);
  }
  const failed = [...steps.values()].filter((s) => s.status === "failed").at(-1);
  const status = end ? String(end.status) : isSameProcess(Number(runner.pid), runner.pid_start as string | null) ? "running" : "lost";
  // A lost run ended, as far as anyone knows, at its last event; so did its unfinished step.
  // The duration spans the whole run, from run_start, the time between a failure and its resume included.
  const last = status === "lost" ? ev.at(-1) : end;
  if (status === "lost") for (const s of steps.values()) if (s.status === "running") s.status = "lost";
  return {
    run_id: dir.split("/").at(-1)!, workflow: String(start.workflow ?? ""), inputs: (start.inputs ?? {}) as Record<string, string>, status, started: start.t ?? null,
    ms: (last ? Date.parse(String(last.t)) : Date.now()) - Date.parse(String(start.t)) || 0, cost: [...steps.values()].reduce((a, s) => a + s.cost, 0),
    summary: end ? String(end.summary) : null, failed_step: (end?.step as string | null | undefined) ?? failed?.step ?? null, error: end?.error ?? failed?.error ?? null, dir, steps: [...steps.values()],
  };
}

const say = (text: string) => console.log(safe(text));
// Under half a cent rounds to $0.00, which reads as free.
export const cost = (c: number) => (!c ? "" : c < 0.005 ? "<$0.01" : `$${c.toFixed(2)}`);

export function findRun(id: string): string | undefined {
  if (!RUN_ID.test(id)) return undefined;
  for (const key of ls(stateRoot())) for (const wf of ls(join(stateRoot(), key))) if (existsSync(join(stateRoot(), key, wf, id))) return join(stateRoot(), key, wf, id);
  return undefined;
}

// The readable lines of one attempt: the agent's text and tool calls, or the shell output.
function transcript(adir: string, agent?: string): string[] {
  const out = (f: string) => (existsSync(join(adir, f)) ? readFileSync(join(adir, f), "utf8").trimEnd().split("\n") : []);
  const lines = agent && Object.hasOwn(agents, agent)
    ? events(out("out.jsonl").join("\n")).flatMap((e) => agents[agent as AgentName].render(e))
    : out("out.log");
  const verify = out("verify.log");
  return verify.length ? [...lines, "--- verify", ...verify] : lines;
}

const usageOf = { list: "usage: potok list", log: "usage: potok log [name]", show: "usage: potok show [run-id] [--step <id>] [--json]" };

export function showCommand(cmd: "list" | "log" | "show", args: string[]): number {
  try {
    const a = parseArgs({ args, allowPositionals: true, options: { step: { type: "string" }, json: { type: "boolean" } } });
    const max = { list: 0, log: 1, show: 1 }[cmd];
    if (a.positionals.length > max || (cmd !== "show" && (a.values.step || a.values.json))) throw new Error(usageOf[cmd]);
    if (cmd === "show") return show(a.positionals[0], a.values.step, a.values.json === true);
    if (cmd === "log") {
      for (const dir of runsHere(a.positionals.length ? a.positionals : undefined)) {
        const r = readRun(dir);
        say([r.run_id, r.workflow, r.status, human(r.ms), cost(r.cost), r.failed_step ? `at ${r.failed_step} (${r.error})` : ""].join("  ").trimEnd());
      }
      return 0;
    }
    const repo = findRepo(process.cwd());
    const repoDir = join(stateRoot(), repo.key);
    // The repo's (or folder's) workflows, then the user's, run by path against the current repo or folder.
    const user = join(homedir(), ".potok");
    // Labels are paths `potok run` takes from here, also from a subfolder.
    for (const [dir, label] of [[join(repo.root, ".potok"), relative(process.cwd(), join(repo.root, ".potok"))], ...(join(repo.root, ".potok") === user ? [] : [[user, "~/.potok"]])] as const) {
      for (const f of ls(dir, true).filter((f) => f.endsWith(".yaml")).sort()) {
        try {
          const wf = loadWorkflow(join(dir, f));
          const last = runsOf(join(repoDir, wf.name))[0];
          say(`${wf.name}  ${label}/${f}  ${last ? `${readRun(join(repoDir, wf.name, last)).status} ${last}` : "never run"}  ${wf.description}`.trimEnd());
        } catch (err) {
          say(`${label}/${f}  invalid: ${(err as Error).message.split("\n")[0]}`);
        }
      }
    }
    return 0;
  } catch (err) {
    console.error(safe(`potok: ${(err as Error).message}`));
    return 2;
  }
}

function show(id: string | undefined, step: string | undefined, json: boolean): number {
  const dir = id ? findRun(id) : runsHere()[0];
  if (!dir) throw new Error(id ? `no run ${id} in ${stateRoot()}` : "no runs here; see potok log");
  const r = readRun(dir);
  const stepDir = (s: string) => ls(join(dir, "steps")).find((f) => f.replace(/^\d+-/, "") === s);
  const attempts = (sd: string) => ls(join(dir, "steps", sd)).filter((f) => f.startsWith("attempt-")).sort((x, y) => Number(x.slice(8)) - Number(y.slice(8)));
  if (step) {
    const sd = stepDir(step);
    if (!sd) throw new Error(`run ${r.run_id} has no step ${step}`);
    const agent = r.steps.find((s) => s.step === step)?.agent;
    for (const at of attempts(sd)) say([`--- ${at}`, ...transcript(join(dir, "steps", sd, at), agent)].join("\n"));
    return 0;
  }
  if (json) {
    // JSON.stringify leaves U+007F to U+009F raw; they are terminal controls too.
    process.stdout.write(`${JSON.stringify(r, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)}\n`);
    return 0;
  }
  say(r.summary ?? `potok: ${r.workflow} ${r.status} · run ${r.run_id} · ${human(r.ms)}${r.cost ? ` · ${cost(r.cost)}` : ""}`);
  // An input often explains a failure (a suite, a target) and is in neither the summary nor the steps.
  if (Object.keys(r.inputs).length) say(`inputs: ${Object.entries(r.inputs).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  for (const s of r.steps) {
    const tokens = s.tokens.input + s.tokens.output;
    say(`  ${s.step.padEnd(16)} ${s.status.padEnd(8)} ${s.attempts > 1 ? `${s.attempts} attempts ` : ""}${s.status === "skipped" ? "" : human(s.ms)}${s.agent ? ` · ${[s.agent, s.model, s.thinking].filter(Boolean).join(" ")}` : ""}${tokens ? ` · ${tokens} tokens` : ""}${s.cost ? ` · ${cost(s.cost)}` : ""}${s.error ? ` · ${s.error}` : ""}`.trimEnd());
    const wt = !["ok", "running"].includes(s.status) && join(dir, "steps", stepDir(s.step) ?? "-", "wt");
    if (wt && existsSync(wt)) say(`    worktree kept: ${wt}`);
  }
  const failed = r.steps.find((s) => s.step === r.failed_step);
  const sd = failed && stepDir(failed.step);
  if (failed && sd) {
    say(`\n${failed.step}: ${failed.error}: ${failed.message}`);
    const last = attempts(sd).at(-1);
    if (last) say(transcript(join(dir, "steps", sd, last), failed.agent).slice(-20).join("\n"));
  }
  say(`\nfiles: ${dir}`);
  return 0;
}

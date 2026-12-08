// A workflow file: loading, checks, `if` and prompt templates (design.md, Layer 2).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { duration, OPENCODE_THINKING, THINKING } from "./agent.ts";
import type { AgentName, Thinking } from "@gscode1/agent-adapters";
import { agents, NO_READ, type Tools } from "./agents.ts";
import { compileSchema } from "./output.ts";
import { findRepo } from "./state.ts";

export interface Cond {
  ref: string;
  op: "==" | "!=";
  value: string;
}

export interface Step {
  n: number; // 1-based position, for the step folder
  id: string;
  run?: string;
  agent?: AgentName;
  prompt?: string; // prompt_file is read at load time
  model?: string;
  thinking?: Thinking;
  cwd?: string;
  permission: Tools;
  schema?: Record<string, unknown>;
  verify?: string;
  attempts: number;
  if?: Cond;
  timeout: string;
  timeoutMs: number;
  idleTimeout?: string;
  continueOnError: boolean;
  dependsOn?: string[]; // as written; absent means every step above
  isolate: boolean; // in its own git worktree, <step dir>/wt
  ancestors: Set<string>; // the steps it waits for, directly or through another
}

export interface Workflow {
  name: string;
  description: string;
  file: string;
  inputs: Record<string, { default?: string; required: boolean }>;
  steps: Step[];
}

// What a step left for the steps below it.
export interface Done {
  status: "ok" | "failed" | "skipped";
  output: unknown;
  dir: string;
}

export interface Values {
  inputs: Record<string, string>;
  steps: Record<string, Done>;
}

const NAME = /^[a-z0-9_]+$/;
const WORKFLOW_KEYS = ["name", "description", "inputs", "steps"];
const STEP_KEYS = ["id", "run", "agent", "prompt", "prompt_file", "model", "thinking", "cwd", "permission", "output_schema", "verify", "attempts", "if", "timeout", "idle_timeout", "continue_on_error", "depends_on", "isolate"];
const AGENT_ONLY = ["prompt", "prompt_file", "model", "thinking", "permission", "verify", "idle_timeout"];
// Only `{{ inputs.… }}` and `{{ steps.… }}` are templates: Go's `{{ .Foo }}` or Jinja's `{{ x }}` stay as written.
const TEMPLATE = /\{\{\s*((?:inputs|steps)\.[\w.-]+)\s*\}\}/g;
const COND = /^\s*([\w.-]+)\s*(==|!=)\s*(.*?)\s*$/;
export const PARALLEL = 4; // steps running at once

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);

export class Invalid extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(errors.join("\n"));
    this.errors = errors;
  }
}

// Throws Invalid with every problem found, so one `potok validate` lists them all.
export function loadWorkflow(file: string): Workflow {
  const yaml = `${basename(file, ".yaml")}.yaml`, inRepo = () => join(findRepo(process.cwd()).root, ".potok", yaml);
  const near = existsSync(file) ? "" : existsSync(inRepo()) ? relative(process.cwd(), inRepo()) : existsSync(join(homedir(), ".potok", yaml)) ? `~/.potok/${yaml}` : "";
  if (!existsSync(file)) throw new Invalid([`no workflow file ${file}${near ? `; try: potok run ${near}` : ""}`]);
  file = resolve(file);
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, "utf8"), { uniqueKeys: true });
  } catch (err) {
    const hint = (err as { code?: string }).code === "BLOCK_AS_IMPLICIT_KEY" ? "\n(a run, verify or prompt line with \": \"? write it as a block: run: |)" : "";
    throw new Invalid([(err as Error).message.trimEnd() + hint]);
  }
  const errors: string[] = [];
  if (!isObject(doc)) throw new Invalid(["the file is not a YAML mapping"]);
  for (const k of Object.keys(doc)) if (!WORKFLOW_KEYS.includes(k)) errors.push(`unknown field "${k}"`);
  const name = typeof doc.name === "string" && NAME.test(doc.name) ? doc.name : "";
  if (!name) errors.push("name is required and must match [a-z0-9_]+");
  if (doc.description !== undefined && typeof doc.description !== "string") errors.push("description must be text");
  const inputs: Workflow["inputs"] = Object.create(null); // no prototype: inputs may be named __proto__
  if (doc.inputs !== undefined && !isObject(doc.inputs)) errors.push("inputs must be a mapping");
  for (const [k, v] of Object.entries(isObject(doc.inputs) ? doc.inputs : {})) {
    const at = `input ${k}`;
    if (!NAME.test(k)) errors.push(`${at}: name must match [a-z0-9_]+`);
    const ok = isObject(v) && Object.keys(v).length === 1 && (isScalar(v.default) || v.required === true);
    if (!ok) errors.push(`${at}: give either { default: <value> } or { required: true }`);
    else inputs[k] = { default: v.default === undefined ? undefined : String(v.default), required: v.required === true };
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) errors.push("steps must be a non-empty list");
  const steps: Step[] = [];
  for (const [i, raw] of (Array.isArray(doc.steps) ? doc.steps : []).entries()) {
    const step = loadStep(raw, i + 1, dirname(file), errors);
    if (!step) continue;
    if (steps.some((s) => s.id === step.id)) errors.push(`step ${step.id}: id is used twice`);
    for (const d of step.dependsOn ?? []) if (!steps.some((s) => s.id === d)) errors.push(`step ${step.id}: depends_on: no step ${d} above this one`);
    const deps = step.dependsOn ? steps.filter((s) => step.dependsOn!.includes(s.id)) : steps;
    step.ancestors = new Set(deps.flatMap((s) => [s.id, ...s.ancestors]));
    checkRefs(step, inputs, steps, errors);
    steps.push(step);
  }
  if (errors.length) throw new Invalid(errors);
  return { name, description: typeof doc.description === "string" ? doc.description : "", file, inputs, steps };
}

function loadStep(raw: unknown, n: number, base: string, errors: string[]): Step | undefined {
  if (!isObject(raw)) {
    errors.push(`step ${n}: must be a mapping`);
    return undefined;
  }
  const id = typeof raw.id === "string" && NAME.test(raw.id) ? raw.id : "";
  const at = `step ${id || n}`;
  const err = (m: string) => errors.push(`${at}: ${m}`);
  if (!id) err("id is required and must match [a-z0-9_]+");
  for (const k of Object.keys(raw)) if (!STEP_KEYS.includes(k)) err(`unknown field "${k}"`);
  const deps = raw.depends_on;
  const isIds = Array.isArray(deps) && deps.every((d) => typeof d === "string");
  if (deps !== undefined && !isIds) err("depends_on must be a list of step ids");
  const text = (k: string): string | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v === "string" && v.trim()) return v;
    err(`${k} must be ${k.endsWith("timeout") ? "a duration like 90s, 20m, 2h" : "non-empty text"}`);
    return undefined;
  };
  const isAgent = raw.agent !== undefined;
  if (isAgent === (raw.run !== undefined)) err("give either run or agent");
  if (!isAgent) for (const k of AGENT_ONLY) if (raw[k] !== undefined) err(`${k} is for agent steps only`);
  const agent = text("agent");
  if (agent && !Object.hasOwn(agents, agent)) err(`agent must be one of: ${Object.keys(agents).join(", ")}`);
  let prompt = text("prompt");
  const promptFile = text("prompt_file");
  if (isAgent && (prompt === undefined) === (promptFile === undefined)) err("give either prompt or prompt_file");
  if (promptFile) {
    try {
      prompt = readFileSync(resolve(base, promptFile), "utf8");
    } catch (e) {
      err(`prompt_file: ${(e as Error).message}`);
    }
  }
  if (raw.thinking !== undefined && !THINKING.includes(raw.thinking as Thinking)) err(`thinking must be one of: ${THINKING.join(", ")}`);
  else if (raw.thinking !== undefined && agent === "opencode" && raw.model === undefined) err(`thinking: ${OPENCODE_THINKING}`);
  const permission = raw.permission ?? "edit";
  if (permission !== "edit" && permission !== "read") err("permission must be edit or read");
  else if (permission === "read" && agent && Object.hasOwn(NO_READ, agent)) err(`permission read: ${NO_READ[agent]}`);
  const schema = raw.output_schema;
  if (schema !== undefined && !isObject(schema)) err("output_schema must be a JSON Schema mapping");
  else if (schema !== undefined) {
    try {
      compileSchema(schema);
    } catch (e) {
      err(`output_schema: ${(e as Error).message}`);
    }
  }
  const attempts = raw.attempts ?? 1;
  if (!Number.isInteger(attempts) || (attempts as number) < 1) err("attempts must be a whole number of at least 1");
  const timeout = text("timeout") ?? "30m";
  const idleTimeout = text("idle_timeout");
  const ms = (d: string): number => {
    try {
      return duration(d);
    } catch (e) {
      err((e as Error).message);
      return 0;
    }
  };
  const timeoutMs = ms(timeout);
  if (idleTimeout) ms(idleTimeout);
  if (raw.continue_on_error !== undefined && typeof raw.continue_on_error !== "boolean") err("continue_on_error must be true or false");
  if (raw.isolate !== undefined && raw.isolate !== "worktree") err("isolate must be worktree");
  let cond: Cond | undefined;
  const ifText = raw.if === undefined ? undefined : String(raw.if);
  if (ifText !== undefined) {
    const m = COND.exec(ifText);
    if (m) cond = { ref: m[1]!, op: m[2] as Cond["op"], value: m[3]!.replace(/^(["'])(.*)\1$/, "$2") };
    else err(`if must be "<ref> == <value>" or "<ref> != <value>", not "${ifText}"`);
  }
  return {
    n, id, run: text("run"), agent: agent as AgentName | undefined, prompt, model: text("model"), thinking: raw.thinking as Thinking | undefined, cwd: text("cwd"),
    permission: permission as Tools, schema: isObject(schema) ? schema : undefined, verify: text("verify"),
    attempts: attempts as number, if: cond, timeout, timeoutMs, idleTimeout, continueOnError: raw.continue_on_error === true,
    dependsOn: isIds ? deps : undefined, ancestors: new Set(), isolate: raw.isolate === "worktree",
  };
}

// References may only point at inputs and at steps this one waits for: any other step
// may or may not have ended by then (design.md, Passing values).
function checkRefs(step: Step, inputs: Workflow["inputs"], above: Step[], errors: string[]): void {
  const check = (ref: string, where: string, parts: string[], name = ref) => {
    const at = `step ${step.id}: ${where} ${name}`;
    const [head, id, part, field, ...rest] = ref.split(".");
    if (head === "inputs" && id && part === undefined) {
      if (!Object.hasOwn(inputs, id)) errors.push(`${at}: no input ${id}`);
      return;
    }
    const target = above.find((s) => s.id === id);
    if (head !== "steps" || !part || !parts.includes(field ? `${part}.<field>` : part) || rest.length) {
      errors.push(`${at}: use inputs.<name> or steps.<id>.{${parts.join(",")}}`);
    } else if (!target) {
      errors.push(`${at}: no step ${id} above this one`);
    } else if (!step.ancestors.has(target.id)) {
      errors.push(`${at}: step ${id} is not a dependency of this one; add it to depends_on`);
    } else if (field && target.agent && !target.schema) {
      errors.push(`${at}: step ${id} has no output_schema; its output is text`);
    } else if (field && target.schema && !Object.hasOwn(isObject(target.schema.properties) ? target.schema.properties : {}, field)) {
      errors.push(`${at}: step ${id}'s output_schema has no property ${field}`);
    }
  };
  for (const [, ref] of (step.prompt ?? "").matchAll(TEMPLATE)) check(ref!, "prompt", ["output", "output.<field>", "dir"]);
  // Shell text gets values from the environment only: inputs.x is $POTOK_INPUT_X, steps.a.output.f is in $POTOK_STEP_A_OUTPUT.
  for (const where of ["run", "verify"] as const) {
    for (const [, ref] of (step[where] ?? "").matchAll(TEMPLATE)) errors.push(`step ${step.id}: ${where}: shell text is not templated; use $POTOK_${ref!.replace(/s\./, "_").split(".").slice(0, 2).join("_").toUpperCase()}`);
    for (const [name, id, part] of (step[where] ?? "").matchAll(/\bPOTOK_STEP_([A-Z0-9_]+)_(STATUS|OUTPUT|DIR)\b/g)) check(`steps.${id!.toLowerCase()}.${part!.toLowerCase()}`, where, ["status", "output", "dir"], `$${name}`);
  }
  if (step.if) {
    check(step.if.ref, "if", ["status", "output.<field>"]);
    if (/^steps\.[^.]+\.status$/.test(step.if.ref) && !["ok", "failed", "skipped"].includes(step.if.value)) {
      errors.push(`step ${step.id}: if compares a status with "${step.if.value}"; a status is ok, failed or skipped`);
    }
  }
}

// The text of a reference, or undefined when it has no value: a skipped or failed
// step's output, or a field the output lacks.
export function lookup(ref: string, v: Values): string | undefined {
  const [head, id, part, field] = ref.split(".");
  if (head === "inputs") return v.inputs[id!];
  const s = v.steps[id!];
  if (!s) return undefined;
  if (part === "status") return s.status;
  if (part === "dir") return s.dir;
  if (s.status !== "ok") return undefined;
  const value = field === undefined ? s.output : isObject(s.output) ? s.output[field] : undefined;
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function render(prompt: string, v: Values, missing = (_ref: string) => ""): string {
  return prompt.replace(TEMPLATE, (_, ref: string) => lookup(ref, v) ?? missing(ref));
}

// A comparison with no value on its left is false, for != as for ==.
export function holds(c: Cond, v: Values): boolean {
  const got = lookup(c.ref, v);
  if (got === undefined) return false;
  return (got === c.value) === (c.op === "==");
}

// `--input name=value` pairs over the defaults; unknown and missing names are errors.
export function resolveInputs(wf: Workflow, pairs: string[]): Record<string, string> {
  const given: Record<string, string> = Object.create(null);
  const errors: string[] = [];
  for (const p of pairs) {
    const [k, v] = [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)];
    if (!p.includes("=") || !Object.hasOwn(wf.inputs, k)) errors.push(`--input ${p}: inputs are ${Object.keys(wf.inputs).join(", ") || "none"}, given as name=value`);
    else given[k] = v;
  }
  for (const [k, i] of Object.entries(wf.inputs)) {
    if (given[k] === undefined && i.default !== undefined) given[k] = i.default;
    if (given[k] === undefined) errors.push(`input ${k} is required: --input ${k}=<value>`);
  }
  if (errors.length) throw new Invalid(errors);
  return given;
}

// Every attempt runs to its timeout, and verify gets the same timeout again. With 4 slots,
// greedy scheduling ends within the longest chain plus a quarter of the rest (Graham's bound);
// serial files get the plain sum.
export function worstCaseMs(wf: Workflow): number {
  const cost = (s: Step) => s.timeoutMs * s.attempts * (s.verify ? 2 : 1);
  const end = new Map<string, number>();
  for (const s of wf.steps) end.set(s.id, Math.max(0, ...[...s.ancestors].map((a) => end.get(a) ?? 0)) + cost(s));
  const longest = Math.max(...end.values());
  return longest + (wf.steps.reduce((sum, s) => sum + cost(s), 0) - longest) / PARALLEL;
}

export function warnings(wf: Workflow): string[] {
  const out = wf.steps
    .filter((s) => s.agent && s.permission === "edit" && s.attempts > 1 && !s.verify)
    .map((s) => `step ${s.id}: attempts > 1 on an editing agent step without verify repeats edits unchecked`);
  // An isolated step edits its own checkout.
  const edits = wf.steps.filter((s) => (!s.agent || s.permission === "edit") && !s.isolate);
  for (const [i, a] of edits.entries()) {
    for (const b of edits.slice(i + 1)) if (!b.ancestors.has(a.id)) out.push(`steps ${a.id} and ${b.id} run side by side in one checkout and both can edit it`);
  }
  return out;
}

// Text from agents and untrusted repos: control characters other than newline and tab would reach the terminal as escapes.
export const safe = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

export function human(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? `${s % 60}s` : ""}`;
  const m = Math.floor(s / 60);
  return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
}

export function validateCommand(args: string[]): number {
  if (args.length !== 1) {
    console.error("usage: potok validate <file>");
    return 2;
  }
  let wf: Workflow;
  try {
    wf = loadWorkflow(args[0]!);
  } catch (err) {
    const lines = err instanceof Invalid ? err.errors : [(err as Error).message];
    for (const l of lines) console.error(safe(`potok: ${args[0]}: ${l}`));
    return 2;
  }
  for (const w of warnings(wf)) console.log(`potok: warning: ${w}`);
  console.log(`potok: ${wf.name} valid · ${wf.steps.length} steps · worst case ${human(worstCaseMs(wf))}`);
  return 0;
}

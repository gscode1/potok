import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { holds, Invalid, loadWorkflow, render, type Values, worstCaseMs } from "../src/workflow.ts";
import { example, gitRepo, potok, tempDir } from "./helpers.ts";

const T = { timeout: 15_000 };

function write(yaml: string, files: Record<string, string> = {}): string {
  const dir = tempDir();
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  writeFileSync(join(dir, "wf.yaml"), yaml);
  return join(dir, "wf.yaml");
}

function errors(yaml: string): string[] {
  try {
    loadWorkflow(write(yaml));
  } catch (err) {
    assert.ok(err instanceof Invalid, String(err));
    return err.errors;
  }
  return [];
}

test("the design example is valid, with the design's worst case", T, () => {
  const wf = loadWorkflow(example("fix_tests.yaml"));
  assert.deepEqual(wf.steps.map((s) => s.id), ["test", "fix", "report"]);
  assert.match(wf.steps[1]!.prompt!, /\{\{steps\.test\.dir\}\}/);
  assert.equal(worstCaseMs(wf), 131 * 60_000);
  const r = potok(["validate", example("fix_tests.yaml")], { home: tempDir() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "potok: fix_tests valid · 3 steps · worst case 2h11m");
});

test("depends_on: a list of ids of steps above", T, () => {
  assert.deepEqual(errors(`
name: p
steps:
  - id: a
    depends_on: a
    run: echo
  - id: b
    depends_on: [a, 3]
    run: echo
  - id: c
    depends_on: [nope, c, d]
    run: echo
  - id: d
    depends_on: []
    run: echo
`), [
    "step a: depends_on must be a list of step ids",
    "step b: depends_on must be a list of step ids",
    "step c: depends_on: no step nope above this one",
    "step c: depends_on: no step c above this one",
    "step c: depends_on: no step d above this one",
  ]);
});

test("references and dependencies: only steps waited for, directly or through another", T, () => {
  assert.deepEqual(errors(`
name: r
steps:
  - id: a
    run: echo
  - id: b
    depends_on: []
    run: echo
  - id: c
    depends_on: [a]
    if: steps.b.status == ok
    agent: claude
    prompt: "{{steps.a.dir}} {{steps.b.dir}}"
  - id: d
    depends_on: [c]
    if: steps.a.status == ok
    run: echo
  - id: e
    if: steps.b.status == ok
    run: echo
`), [
    "step c: prompt steps.b.dir: step b is not a dependency of this one; add it to depends_on",
    "step c: if steps.b.status: step b is not a dependency of this one; add it to depends_on",
  ]);
  const wf = loadWorkflow(write("name: r\nsteps:\n  - id: a\n    run: echo\n  - id: b\n    depends_on: []\n    run: echo\n  - id: c\n    depends_on: [b]\n    run: echo\n  - id: d\n    run: echo\n"));
  assert.deepEqual(wf.steps.map((s) => [...s.ancestors]), [[], [], ["b"], ["a", "b", "c"]]);
});

test("worst case: the plain sum when serial, Graham's bound for 4 slots when parallel", T, () => {
  const steps = (n: number, deps: string) => Array.from({ length: n }, (_, i) => `  - id: s${i}\n    depends_on: ${deps}\n    timeout: 10m\n    run: echo\n`).join("");
  // One 10m step, then two 20m branches (one with 2 attempts), then a 1m step after both.
  const wf = loadWorkflow(write(`
name: w
steps:
  - id: a
    timeout: 10m
    run: echo
  - id: b
    depends_on: [a]
    timeout: 20m
    attempts: 2
    run: echo
  - id: c
    depends_on: [a]
    timeout: 20m
    run: echo
  - id: d
    depends_on: [b, c]
    timeout: 1m
    run: echo
`));
  // Longest chain 10 + 40 + 1 = 51m, all steps 71m: 51 + 20/4 = 56m.
  assert.equal(worstCaseMs(wf), 56 * 60_000);
  // Six 10m steps at once on 4 slots: the bound says 10 + 50/4 = 22m30s; they truly take 20m.
  assert.equal(worstCaseMs(loadWorkflow(write(`name: six\nsteps:\n${steps(6, "[]")}`))), 22.5 * 60_000);
  assert.equal(worstCaseMs(loadWorkflow(write(`name: six\nsteps:\n${steps(6, "[]").replaceAll("    depends_on: []\n", "")}`))), 60 * 60_000);
});

test("warns when two steps that can edit run side by side, not when one waits for the other", T, () => {
  const validate = (yaml: string) => potok(["validate", write(yaml)], { home: tempDir() }).stdout;
  assert.equal(validate(`
name: w
steps:
  - id: a
    run: echo
  - id: b
    depends_on: []
    agent: claude
    prompt: x
  - id: c
    depends_on: []
    agent: claude
    permission: read
    prompt: x
  - id: d
    depends_on: [a, b]
    run: echo
`), "potok: warning: steps a and b run side by side in one checkout and both can edit it\npotok: w valid · 4 steps · worst case 1h15m\n");
  assert.equal(validate("name: s\nsteps:\n  - id: a\n    run: echo\n  - id: b\n    run: echo\n  - id: c\n    run: echo\n"), "potok: s valid · 3 steps · worst case 1h30m\n");
});

test("isolate: worktree on shell and agent steps; no overlap warning when either side is isolated", T, () => {
  const wf = loadWorkflow(write(`
name: iso
steps:
  - id: a
    depends_on: []
    isolate: worktree
    run: echo
  - id: b
    depends_on: []
    isolate: worktree
    agent: claude
    prompt: x
  - id: c
    depends_on: []
    run: echo
`));
  assert.deepEqual(wf.steps.map((s) => s.isolate), [true, true, false]);
  assert.equal(potok(["validate", wf.file], { home: tempDir() }).stdout, "potok: iso valid · 3 steps · worst case 45m\n");
  for (const v of ["true", "copy", "''"]) {
    assert.deepEqual(errors(`name: x\nsteps:\n  - id: a\n    isolate: ${v}\n    run: echo\n`), ["step a: isolate must be worktree"]);
  }
});

test("lists every problem", T, () => {
  const e = errors(`
name: Bad-Name
extra: 1
inputs:
  x: {}
steps:
  - id: a
    run: echo
    model: sonnet
    iff: x
  - id: a
    agent: nope
    prompt: hi
    prompt_file: p.md
    attempts: 0
    timeout: 5 minutes
  - id: c
    run: echo
    agent: claude
  - id: d
    run: echo
    output_schema: { type: objekt }
`);
  for (const want of [
    /^unknown field "extra"$/, /^name is required/, /^input x: give either { default/,
    /^step a: model is for agent steps only$/, /^step a: unknown field "iff"$/, /^step a: id is used twice$/,
    /^step a: agent must be one of: claude, pi, codex, agy, opencode$/, /^step a: give either prompt or prompt_file$/,
    /^step a: attempts must be/, /^step a: bad duration: 5 minutes/, /^step c: give either run or agent$/, /^step d: output_schema: schema is invalid/,
  ]) assert.ok(e.some((l) => want.test(l)), `missing ${want} in:\n${e.join("\n")}`);
});

test("a valid 2020-12 schema with annotations compiles without warnings", T, () => {
  const file = write("name: s\nsteps:\n  - id: a\n    run: echo\n    output_schema: { properties: { x: { type: string, example: y } } }\n");
  const r = potok(["validate", file], { home: tempDir() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
});

test("thinking is low, medium or high", T, () => {
  assert.deepEqual(errors("name: x\nsteps:\n  - id: a\n    agent: claude\n    thinking: max\n    prompt: x\n"), ["step a: thinking must be one of: low, medium, high"]);
});

test("thinking on opencode needs a model", T, () => {
  const step = (model: string) => `name: x\nsteps:\n  - id: a\n    agent: opencode\n    thinking: high\n${model}    prompt: x\n`;
  assert.deepEqual(errors(step("")), ["step a: thinking: opencode needs a model, as thinking picks the model's variant"]);
  assert.deepEqual(errors(step("    model: deepseek/deepseek-flash\n")), []);
});

test("an agy step cannot read: agy has no read mode", T, () => {
  assert.deepEqual(errors("name: x\nsteps:\n  - id: a\n    agent: agy\n    permission: read\n    prompt: x\n"),
    ["step a: permission read: agy has no read mode: it cannot turn off repo hooks (.agents/hooks.json), which run shell commands"]);
  assert.deepEqual(errors("name: x\nsteps:\n  - id: a\n    agent: agy\n    prompt: x\n"), []);
});

test("references must point at inputs and steps above, and declared fields", T, () => {
  const e = errors(`
name: refs
inputs:
  x: { default: 1 }
steps:
  - id: a
    run: echo
    output_schema: { type: object, properties: { ok: { type: string } } }
  - id: b
    agent: claude
    prompt: "{{inputs.x}} {{inputs.y}} {{steps.a.output.ok}} {{steps.a.output.nope}} {{steps.c.dir}} {{steps.a.status}} {{ .Go }}"
  - id: c
    if: steps.b.status == done
    run: echo
  - id: d
    if: steps.zz.output.x == 1
    run: echo
  - id: e
    if: just text
    run: echo
`);
  assert.deepEqual(e, [
    "step b: prompt inputs.y: no input y",
    "step b: prompt steps.a.output.nope: step a's output_schema has no property nope",
    "step b: prompt steps.c.dir: no step c above this one",
    "step b: prompt steps.a.status: use inputs.<name> or steps.<id>.{output,output.<field>,dir}",
    'step c: if compares a status with "done"; a status is ok, failed or skipped',
    "step d: if steps.zz.output.x: no step zz above this one",
    'step e: if must be "<ref> == <value>" or "<ref> != <value>", not "just text"',
  ]);
});

test("run and verify are not templated, and their $POTOK_STEP_<ID>_* must name steps waited for", T, () => {
  const e = errors(`
name: shell
inputs:
  who: { default: x }
steps:
  - id: a
    run: echo "{{inputs.who}}" "{{ steps.zz.output.n }}" {{ .Go }}
  - id: review_security
    depends_on: []
    run: echo
  - id: b
    depends_on: [review_security]
    agent: claude
    prompt: x
    verify: test -s "$POTOK_STEP_REVIEW_SECURITY_OUTPUT" && cat "\${POTOK_STEP_A_DIR}/x" "$POTOK_STEP_DIR/y" {{steps.a.dir}}
  - id: c
    run: echo "$POTOK_STEP_B_STATUS" "$POTOK_STEP_TYPO_OUTPUT" "$POTOK_STEP_C_DIR" "$POTOK_INPUT_WHO"
`);
  assert.deepEqual(e, [
    "step a: run: shell text is not templated; use $POTOK_INPUT_WHO",
    "step a: run: shell text is not templated; use $POTOK_STEP_ZZ_OUTPUT",
    "step b: verify: shell text is not templated; use $POTOK_STEP_A_DIR",
    "step b: verify $POTOK_STEP_A_DIR: step a is not a dependency of this one; add it to depends_on",
    "step c: run $POTOK_STEP_TYPO_OUTPUT: no step typo above this one",
    "step c: run $POTOK_STEP_C_DIR: no step c above this one",
  ]);
});

test("a field of a shell step without output_schema is not checked", T, () => {
  assert.deepEqual(errors("name: a\nsteps:\n  - id: a\n    run: echo\n  - id: b\n    if: steps.a.output.x == 1\n    run: echo\n"), []);
});

test("an agent step without output_schema has no fields: its output is text", T, () => {
  assert.deepEqual(errors("name: a\nsteps:\n  - id: a\n    agent: claude\n    prompt: x\n  - id: b\n    if: steps.a.output.result == fail\n    agent: pi\n    prompt: \"{{steps.a.output}} {{steps.a.output.x}}\"\n"), [
    "step b: prompt steps.a.output.x: step a has no output_schema; its output is text",
    "step b: if steps.a.output.result: step a has no output_schema; its output is text",
  ]);
});

test("only inputs. and steps. are templates; output fields may be camelCase or kebab-case", T, () => {
  const wf = loadWorkflow(write(`
name: t
steps:
  - id: a
    run: echo
    output_schema: { type: object, properties: { prUrl: { type: string }, is-ok: { type: boolean } } }
  - id: b
    if: steps.a.output.is-ok == true
    agent: claude
    prompt: "{{ name }} {% if x %} {{steps.a.output.prUrl}}"
`));
  assert.deepEqual(wf.steps[1]!.if, { ref: "steps.a.output.is-ok", op: "==", value: "true" });
  const v: Values = { inputs: {}, steps: { a: { status: "ok", output: { prUrl: "http://x", "is-ok": true }, dir: "/d/a" } } };
  assert.equal(render(wf.steps[1]!.prompt!, v), "{{ name }} {% if x %} http://x");
  assert.equal(holds(wf.steps[1]!.if!, v), true);
});

test("an output field or input named status is compared like any value", T, () => {
  assert.deepEqual(errors(`
name: s
inputs:
  status: { default: open }
steps:
  - id: a
    if: inputs.status == open
    run: echo
  - id: b
    if: steps.a.output.status == closed
    run: echo
`), []);
});

test("inputs named __proto__ and constructor are required like any other", T, () => {
  const file = write("name: p\ninputs:\n  __proto__: { required: true }\n  constructor: { required: true }\nsteps:\n  - id: a\n    agent: pi\n    prompt: \"{{inputs.__proto__}} {{inputs.constructor}}\"\n");
  const missing = potok(["run", file, "--dry-run"], { home: tempDir() });
  assert.equal(missing.status, 2);
  assert.equal(missing.stderr, "potok: input __proto__ is required: --input __proto__=<value>\npotok: input constructor is required: --input constructor=<value>\n");
  const given = potok(["run", file, "--dry-run", "--input", "__proto__=x", "--input", "constructor=y"], { home: tempDir() });
  assert.equal(given.status, 0, given.stderr);
  assert.match(given.stdout, /\nx y\n$/);
});

test("a missing workflow file is named, with the .potok/ or ~/.potok/ file of that name to try", T, () => {
  const [repo, home] = [gitRepo(), tempDir()];
  mkdirSync(join(repo, ".potok"));
  mkdirSync(join(repo, "sub"));
  mkdirSync(join(home, ".potok"));
  writeFileSync(join(repo, ".potok/demo.yaml"), "name: demo\nsteps:\n  - id: a\n    run: echo\n");
  writeFileSync(join(home, ".potok/mine.yaml"), "name: mine\nsteps:\n  - id: a\n    run: echo\n");
  const err = (...args: string[]) => potok(args, { home, cwd: join(repo, "sub") });
  assert.deepEqual([err("run", "demo").status, err("run", "demo").stderr], [2, "potok: no workflow file demo; try: potok run ../.potok/demo.yaml\n"]);
  assert.equal(err("run", "demo.yaml", "--dry-run").stderr, "potok: no workflow file demo.yaml; try: potok run ../.potok/demo.yaml\n");
  assert.equal(err("run", "mine").stderr, "potok: no workflow file mine; try: potok run ~/.potok/mine.yaml\n");
  assert.equal(err("run", "nope").stderr, "potok: no workflow file nope\n");
  assert.deepEqual([err("validate", "nope").status, err("validate", "nope").stderr], [2, "potok: nope: no workflow file nope\n"]);
});

test("prompt_file is read relative to the workflow file", T, () => {
  const file = write("name: p\nsteps:\n  - id: a\n    agent: pi\n    prompt_file: prompts/a.md\n", { "prompts/a.md": "hello {{steps.x.dir}}" });
  try {
    loadWorkflow(file);
    assert.fail("expected Invalid");
  } catch (err) {
    assert.deepEqual((err as Invalid).errors, ["step a: prompt steps.x.dir: no step x above this one"]);
  }
});

test("YAML errors are reported, not thrown", T, () => {
  const r = potok(["validate", write("name: x\nsteps:\n  - id: a\n    run: echo a: b\n")], { home: tempDir() });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /line 4/);
  assert.match(r.stderr, /\n\(a run, verify or prompt line with ": "\? write it as a block: run: \|\)\n$/);
  // Other YAML errors get no such hint.
  assert.doesNotMatch(potok(["validate", write("name: x\nname: y\n")], { home: tempDir() }).stderr, /write it as a block/);
});

test("a timeout written as a number asks for a duration", T, () => {
  assert.deepEqual(errors("name: t\nsteps:\n  - id: a\n    agent: claude\n    prompt: x\n    timeout: 10\n    idle_timeout: 5\n"), [
    "step a: timeout must be a duration like 90s, 20m, 2h",
    "step a: idle_timeout must be a duration like 90s, 20m, 2h",
  ]);
});

test("render and holds: text, JSON, missing values", T, () => {
  const v: Values = {
    inputs: { t: "src" },
    steps: {
      a: { status: "ok", output: { n: 3, b: true, s: "x", o: { k: 1 } }, dir: "/d/a" },
      f: { status: "failed", output: null, dir: "/d/f" },
      k: { status: "skipped", output: null, dir: "/d/k" },
    },
  };
  assert.equal(render("{{inputs.t}} {{ steps.a.output.n }} {{steps.a.output.o}} {{steps.a.output.s}} [{{steps.f.output}}] {{steps.k.dir}} {{ .Go }}", v),
    'src 3 {"k":1} x [] /d/k {{ .Go }}');
  const c = (ref: string, op: "==" | "!=", value: string) => holds({ ref, op, value }, v);
  assert.equal(c("steps.a.output.b", "==", "true"), true);
  assert.equal(c("steps.a.output.n", "!=", "3"), false);
  assert.equal(c("steps.k.status", "==", "skipped"), true);
  assert.equal(c("inputs.t", "!=", "api"), true);
  // No value: false for both operators; use .status for skipped or failed steps.
  assert.equal(c("steps.k.output.n", "!=", "3"), false);
  assert.equal(c("steps.k.output.n", "==", "3"), false);
  assert.equal(c("steps.a.output.zz", "!=", "1"), false);
});

test("if strips one pair of quotes, so empty text can be compared", T, () => {
  const wf = loadWorkflow(write(`name: q\ninputs:\n  t: { default: "" }\nsteps:\n  - id: a\n    if: inputs.t == ""\n    run: echo\n`));
  assert.deepEqual(wf.steps[0]!.if, { ref: "inputs.t", op: "==", value: "" });
  assert.equal(holds(wf.steps[0]!.if!, { inputs: { t: "" }, steps: {} }), true);
});

test("warns about attempts on an editing agent step without verify", T, () => {
  const r = potok(["validate", write("name: w\nsteps:\n  - id: a\n    agent: claude\n    prompt: x\n    attempts: 2\n")], { home: tempDir() });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /warning: step a: attempts > 1/);
});

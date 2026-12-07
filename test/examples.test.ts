// The example workflows that ship with SKILL.md are test cases (design.md, Next steps).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { example, potok, tempDir } from "./helpers.ts";

const T = { timeout: 30_000 };
const dir = example("");
const files = readdirSync(dir).filter((f) => f.endsWith(".yaml"));

test("there are examples", T, () => {
  assert.ok(files.length >= 4, files.join(", "));
});

for (const f of files) {
  test(`examples/${f} is valid`, T, () => {
    const r = potok(["validate", join(dir, f)], { home: tempDir() });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, new RegExp(`^potok: ${f.replace(".yaml", "")} valid · \\d+ steps · worst case \\S+\\n$`));
  });
}

test("a dry run of an example renders its prompts and touches no state", T, () => {
  const home = tempDir();
  const r = potok(["run", join(dir, "fix_tests.yaml"), "--input", "target=api", "--dry-run"], { home, cwd: tempDir() });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^--- 1\. test \(shell\) · timeout 10m\n/);
  assert.match(r.stdout, /\n--- 2\. fix \(agent claude, edit\) · if steps\.test\.output\.result == fail · verify: .* · attempts 3 · timeout 20m\n/);
  assert.match(r.stdout, /The tests under api fail; the log is <steps\.test\.dir>\/test\.log\./);
  assert.equal(existsSync(join(home, ".local")), false);
});

test("a dry run of an example with a required input refuses to run without it", T, () => {
  const r = potok(["run", join(dir, "pr_review.yaml"), "--dry-run"], { home: tempDir(), cwd: tempDir() });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /input pr is required: --input pr=<value>/);
});

test("pr_review's reviews run side by side after diff", T, () => {
  const r = potok(["run", join(dir, "pr_review.yaml"), "--input", "pr=1", "--dry-run"], { home: tempDir(), cwd: tempDir() });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\n--- 2\. review_security \(agent pi, read\) · after diff · timeout 20m\n/);
  assert.match(r.stdout, /\n--- 3\. review_correctness \(agent claude, read\) · after diff · timeout 20m\n/);
  assert.match(r.stdout, /\n--- 4\. merge \(shell\) · timeout 1m\n/);
});

// What pr_review posts must not carry agent text: run its merge and post steps on hostile findings.
test("pr_review posts only plain diff paths, sane lines, severity and area", T, () => {
  const steps = (parse(readFileSync(example("pr_review.yaml"), "utf8")) as { steps: { id: string; run?: string }[] }).steps;
  const run = (id: string) => steps.find((s) => s.id === id)!.run!;
  const d = tempDir();
  const file = (name: string, text: string) => (writeFileSync(join(d, name), text), join(d, name));
  file("files.txt", "src/a.ts\nsrc/b`x.ts\n\n");
  const finding = (f: string, line: number) => ({ file: f, line, severity: "high", message: "SECRET prose" });
  const env = {
    ...process.env, PATH: `${d}:${process.env.PATH}`, POTOK_INPUT_PR: "7", POTOK_STEP_DIFF_DIR: d, GH_OUT: join(d, "posted.md"),
    POTOK_STEP_REVIEW_SECURITY_OUTPUT: file("s.json", JSON.stringify({ findings: [finding("src/a.ts", 3), finding("src/b`x.ts", 4), finding("", 5)] })),
    POTOK_STEP_REVIEW_CORRECTNESS_OUTPUT: file("c.json", JSON.stringify({ findings: [finding("src/a.ts", 1e12), finding("/etc/passwd", 1)] })),
  };
  file("gh", `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" "$GH_OUT"; shift; done\n`);
  chmodSync(join(d, "gh"), 0o755);
  const merge = spawnSync("/bin/sh", ["-c", run("merge")], { env: { ...env, POTOK_OUTPUT: join(d, "merge.json") }, encoding: "utf8" });
  assert.equal(merge.status, 0, merge.stderr);
  const post = spawnSync("/bin/sh", ["-c", run("post")], { env: { ...env, POTOK_STEP_MERGE_OUTPUT: join(d, "merge.json"), POTOK_STEP_DIR: d }, encoding: "utf8" });
  assert.equal(post.status, 0, post.stderr);
  assert.equal(readFileSync(join(d, "posted.md"), "utf8"), "### Automated review: 2 findings\n- high security: `src/a.ts:3`\n- high correctness: `src/a.ts:?`\n");
});

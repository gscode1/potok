// The example workflows that ship with SKILL.md are test cases (design.md, Next steps).
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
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

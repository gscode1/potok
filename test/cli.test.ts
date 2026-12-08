import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
const pkg: { version: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function potok(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 10_000 });
}

test("prints the version", { timeout: 15_000 }, () => {
  const r = potok("--version");
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), pkg.version);
});

test("skill show prints the shipped SKILL.md", { timeout: 15_000 }, () => {
  const r = potok("skill", "show");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, readFileSync(new URL("../skills/potok/SKILL.md", import.meta.url), "utf8"));
  for (const args of [["skill"], ["skills"], ["skill", "list"]]) {
    const r = potok(...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, "", "usage: potok skill show\n"], args.join(" "));
  }
});

test("--help or -h anywhere, or help, prints the usage on stdout", { timeout: 15_000 }, () => {
  for (const args of [[], ["help"], ["--help"], ["-h"], ["run", "--help"], ["run", "wf.yaml", "-h"], ["show", "--help"], ["agent", "--help"]]) {
    const r = potok(...args);
    assert.deepEqual([r.status, r.stderr], [0, ""], args.join(" "));
    assert.match(r.stdout, /^usage: potok \[--help \| --version\]\n/, args.join(" "));
  }
});

test("rejects an unknown command", { timeout: 15_000 }, () => {
  const r = potok("nope");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command: nope/);
});

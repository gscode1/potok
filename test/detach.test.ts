import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { alive, gitRepo, potok, tempDir, waitFor } from "./helpers.ts";

const T = { timeout: 30_000 };
const leaked: number[] = [];
after(() => {
  for (const pid of leaked) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

function setup(run: string) {
  const repo = gitRepo();
  const home = tempDir("potok-home-");
  mkdirSync(join(repo, ".potok"));
  writeFileSync(join(repo, ".potok/bg.yaml"), `name: bg\ninputs:\n  n: { default: "1" }\nsteps:\n  - id: a\n    run: |\n      ${run}\n`);
  return (...args: string[]) => potok(args, { home, cwd: repo });
}

type Show = { status: string; steps: { status: string }[]; summary: string | null };

test("--detach prints the run id at once; the run goes on and ends ok", T, async () => {
  const p = setup(`sleep 1; echo '{"n": '$POTOK_INPUT_N'}' > "$POTOK_OUTPUT"`);
  const r = p("run", ".potok/bg.yaml", "--input", "n=7", "--detach");
  assert.equal(r.status, 0, r.stderr);
  const id = /^potok: bg started run (\S+)\n$/.exec(r.stdout)?.[1];
  assert.ok(id, r.stdout);
  const show = () => JSON.parse(p("show", id, "--json").stdout) as Show;
  assert.equal(show().status, "running");
  await waitFor("the run to end", () => show().status !== "running", 20_000);
  assert.match(show().summary!, new RegExp(`^potok: bg ok in \\d+s · 1 ran, 0 skipped · run ${id}$`));
});

test("--detach relays busy and bad usage", T, async () => {
  const p = setup("sleep 31337");
  const first = p("run", ".potok/bg.yaml", "--detach");
  const id = first.stdout.split(" ").at(-1)!.trim();
  const second = p("run", ".potok/bg.yaml", "--detach");
  assert.equal(second.status, 75);
  assert.equal(second.stdout, `potok: bg busy: run ${id} still running\n`);
  assert.equal(p("run", ".potok/bg.yaml", "--detach", "--input", "zz=1").status, 2);
  // Stop the background runner the way pi-tick or an agent would.
  const dir = (JSON.parse(p("show", id, "--json").stdout) as { dir: string }).dir;
  const pid = Number((JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")[0]!) as { pid: number }).pid);
  leaked.push(pid);
  process.kill(pid, "SIGTERM");
  await waitFor("the background runner to end", () => !alive(pid));
  assert.equal((JSON.parse(p("show", id, "--json").stdout) as Show).status, "failed");
});

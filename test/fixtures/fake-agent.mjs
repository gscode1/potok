#!/usr/bin/env node
// A stand-in for claude and pi, steered by FAKE_* variables (see test/agent.test.ts).
// Call n (counted in FAKE_COUNT) plays the n-th of FAKE_STREAMS and writes FAKE_ARGV
// and FAKE_STDIN with a ".n" suffix after the first call.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const env = process.env;
let n = 1;
if (env.FAKE_COUNT) {
  n = existsSync(env.FAKE_COUNT) ? Number(readFileSync(env.FAKE_COUNT, "utf8")) + 1 : 1;
  writeFileSync(env.FAKE_COUNT, String(n));
}
const suffix = n > 1 ? `.${n}` : "";
const stream = env.FAKE_STREAMS ? env.FAKE_STREAMS.split(",")[n - 1] : env.FAKE_STREAM;
if (env.FAKE_ARGV) writeFileSync(env.FAKE_ARGV + suffix, JSON.stringify(process.argv.slice(2)));
if (env.FAKE_STDIN) writeFileSync(env.FAKE_STDIN + suffix, readFileSync(0));
if (env.FAKE_TEXT) process.stderr.write(`${env.FAKE_TEXT}\n`);
// FAKE_RUN: a shell command run in the agent's cwd first, as an agent's edits would be.
if (env.FAKE_RUN) spawnSync("/bin/sh", ["-c", env.FAKE_RUN], { stdio: "ignore" });
// FAKE_DRIP: print that many lines, the first at once, then one every 200 ms, before the stream.
const drip = Number(env.FAKE_DRIP ?? 0);
for (let i = 0; i < drip; i++) {
  if (i) await new Promise((r) => setTimeout(r, 200));
  process.stdout.write(`{"type":"drip","i":${i}}\n`);
}
if (stream) process.stdout.write(readFileSync(stream, "utf8"));
if (env.FAKE_IGNORE_TERM) process.on("SIGTERM", () => {});
// FAKE_HANG lists the calls that hang, e.g. "1" or "2".
if (env.FAKE_HANG?.split(",").includes(String(n))) {
  // Like a Bash tool command: a grandchild in its own process group.
  const grandchild = spawn("sleep", ["31337"], { detached: true, stdio: "ignore" });
  writeFileSync(env.FAKE_PIDS, JSON.stringify({ agent: process.pid, grandchild: grandchild.pid }));
  setInterval(() => {}, 1 << 30);
} else {
  process.exitCode = Number(env.FAKE_EXITS?.split(",")[n - 1] ?? env.FAKE_EXIT ?? 0); // FAKE_EXITS: one per call
}

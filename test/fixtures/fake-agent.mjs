#!/usr/bin/env node
// A stand-in for claude and pi, steered by FAKE_* variables (see test/agent.test.ts).
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const env = process.env;
if (env.FAKE_ARGV) writeFileSync(env.FAKE_ARGV, JSON.stringify(process.argv.slice(2)));
if (env.FAKE_STDIN) writeFileSync(env.FAKE_STDIN, readFileSync(0));
if (env.FAKE_STREAM) process.stdout.write(readFileSync(env.FAKE_STREAM, "utf8"));
if (env.FAKE_TEXT) process.stderr.write(`${env.FAKE_TEXT}\n`);
if (env.FAKE_IGNORE_TERM) process.on("SIGTERM", () => {});
if (env.FAKE_HANG) {
  // Like a Bash tool command: a grandchild in its own process group.
  const grandchild = spawn("sleep", ["31337"], { detached: true, stdio: "ignore" });
  writeFileSync(env.FAKE_PIDS, JSON.stringify({ agent: process.pid, grandchild: grandchild.pid }));
  setInterval(() => {}, 1 << 30);
} else {
  process.exitCode = Number(env.FAKE_EXIT ?? 0);
}

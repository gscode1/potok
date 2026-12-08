#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { agentEnv } from "@gscode1/agent-adapters/proc";
import { agentCommand, agentUsage } from "./agent.ts";
import { resumeCommand, resumeUsage, runCommand, runUsage } from "./runner.ts";
import { showCommand } from "./show.ts";
import { validateCommand } from "./workflow.ts";

// Resolves from both src/ and dist/, so the version lives only in package.json.
const pkg: { version: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const usage = `usage: potok [--help | --version]\n       potok list | log [name] | show [run-id] [--step <id>] [--json]\n       potok validate <file>\n       potok skill show\n       ${runUsage.replace("usage: ", "")}\n       ${resumeUsage.replace("usage: ", "")}\n       ${agentUsage.replace("usage: ", "")}`;
const [arg, ...rest] = process.argv.slice(2);
// A closed reader (`| head`) must not kill a run halfway: its end must still be recorded.
process.stdout.on("error", (err: NodeJS.ErrnoException) => { if (err.code !== "EPIPE") throw err; });
// Called from a git hook, GIT_DIR and the like would point potok's git calls and its steps at the hook's
// repository and index: drop the ones the package's agentEnv drops for agents.
const kept = agentEnv();
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_") && !(k in kept)) delete process.env[k];

// Exit through process.exitCode, so stdout is not cut off on a pipe.
if (arg === undefined || arg === "help" || process.argv.slice(2).some((a) => a === "--help" || a === "-h")) {
  console.log(usage);
} else if (arg === "--version" || arg === "-v") {
  console.log(pkg.version);
} else if (arg === "agent") {
  process.exitCode = await agentCommand(rest);
} else if (arg === "run") {
  process.exitCode = await runCommand(rest);
} else if (arg === "resume") {
  process.exitCode = await resumeCommand(rest);
} else if (arg === "list" || arg === "log" || arg === "show") {
  process.exitCode = showCommand(arg, rest);
} else if (arg === "skill" && rest.join(" ") === "show") {
  process.stdout.write(readFileSync(new URL("../skills/potok/SKILL.md", import.meta.url), "utf8"));
} else if (arg === "validate") {
  process.exitCode = validateCommand(rest);
} else {
  console.error(arg === "skill" || arg === "skills" ? "usage: potok skill show" : `potok: unknown command: ${arg}\n${usage}`);
  process.exitCode = 2;
}

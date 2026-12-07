#!/usr/bin/env node
import { readFileSync } from "node:fs";

// Resolves from both src/ and dist/, so the version lives only in package.json.
const pkg: { version: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const usage = "usage: potok [--help | --version]";
const arg = process.argv[2];

if (arg === undefined || arg === "--help" || arg === "-h") {
  console.log(usage);
} else if (arg === "--version" || arg === "-v") {
  console.log(pkg.version);
} else {
  console.error(`potok: unknown command: ${arg}\n${usage}`);
  process.exitCode = 2;
}

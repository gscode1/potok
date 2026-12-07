// Process helpers for one agent call (design.md, Layer 1: Processes).
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";

// from pi-projects src/proc.ts: process groups of `root` and all its descendants.
// claude runs each Bash tool command in its own group, so killing only the
// agent's group orphans them.
export function treeGroups(root: number): Set<number> {
  const out = new Set<number>();
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" });
  } catch {
    return out;
  }
  const children = new Map<number, number[]>();
  const pgid = new Map<number, number>();
  for (const line of table.trim().split("\n")) {
    const [pid, ppid, group] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || group === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    pgid.set(pid, group);
  }
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    const g = pgid.get(p);
    if (g !== undefined && g > 1) out.add(g);
    stack.push(...(children.get(p) ?? []));
  }
  return out;
}

// from pi-projects src/proc.ts
function signalGroups(groups: Iterable<number>, sig: NodeJS.Signals): void {
  for (const g of groups) {
    try {
      process.kill(-g, sig);
    } catch {
      // already gone
    }
  }
}

// from pi-projects src/proc.ts
function anyGroupAlive(groups: Iterable<number>): boolean {
  for (const g of groups) {
    try {
      process.kill(-g, 0);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
    }
  }
  return false;
}

// from pi-projects src/proc.ts: SIGTERM, then SIGKILL after `graceMs`, to every
// group in the tree. The groups are listed before SIGTERM: once the agent dies
// its children belong to pid 1 and can no longer be found from it.
export async function killTree(root: number, graceMs = 2000): Promise<void> {
  const groups = treeGroups(root);
  groups.add(root);
  signalGroups(groups, "SIGTERM");
  const until = Date.now() + graceMs;
  while (Date.now() < until && anyGroupAlive(groups)) await new Promise((r) => setTimeout(r, 100));
  for (const g of treeGroups(root)) groups.add(g);
  signalGroups(groups, "SIGKILL");
}

// from pi-projects src/pp-run.ts: keeps the laptop awake while `pid` lives. It
// stays in potok's process group, so a group kill of potok takes it along.
export function keepAwake(pid: number): void {
  const bin = "/usr/bin/caffeinate";
  if (process.platform !== "darwin" || !existsSync(bin)) return;
  const child = spawn(bin, ["-i", "-w", String(pid)], { stdio: "ignore" });
  child.on("error", () => {}); // staying awake is a convenience, not a reason to fail
  child.unref();
}

// from pi-projects src/proc.ts: agents must not believe they are nested in the
// caller's agent, and git must not follow an inherited repository location.
// Logins and config locations stay, so agents use the operator's own. agy's names are listed one by one: its
// LS_ADDRESS and CSRF_TOKEN would point a nested agy at the parent's language server. opencode's config variables
// would add to or override potok's permissions for it.
const NESTED = /^(CLAUDECODE|AI_AGENT|AGENT|OPENCODE|OPENCODE_(SESSION_ID|TERMINAL|CONFIG|CONFIG_CONTENT|CONFIG_DIR|PERMISSION)|PI_CODING_AGENT|PI_SESSION_ID|PI_SESSION_FILE|CLAUDE_CODE_\w+|PI_CODING_AGENT_\w+|CODEX_(CI|SESSION_ID|THREAD_ID|TOOL_CALL_ID|VERSION|SANDBOX\w*)|ANTIGRAVITY_(AGENT|AGENTAPI_EXE|CONVERSATION_ID|CSRF_TOKEN|LS_ADDRESS|LS_VERSION|SOURCE_METADATA|TRAJECTORY_ID))$/;
const LOGIN = /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?!\w*_FILE_DESCRIPTOR$)\w+|PI_CODING_AGENT_DIR|PI_CODING_AGENT_SESSION_DIR)$/;
export function agentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0" };
  for (const k of Object.keys(env)) if (NESTED.test(k) && !LOGIN.test(k)) delete env[k];
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE"]) delete env[k];
  return env;
}

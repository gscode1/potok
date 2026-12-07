// potok's half of each agent: its policy (permissions, tool lists, config) as args and env for the command() of
// @gscode1/agent-adapters, which owns the mechanics and the parser, and how its events read in a transcript.
import { join } from "node:path";
import type { AgentName } from "@gscode1/agent-adapters";

// edit: the agent's usual tools; read: only tools that read files, no shell, or codex's read-only sandbox, and refused
// for agents in NO_READ (design.md, Permissions); none: the schema re-ask, which must not touch files.
export type Tools = "edit" | "read" | "none";

interface Agent {
  policy(tools: Tools, dir: string): { args: string[]; env?: Record<string, string> }; // dir: the call's folder
  picksId?: boolean; // the agent assigns the session id, which the re-ask resumes; else potok's own id stands
  render(e: Json): string[]; // one event as transcript lines, text and tool calls (`potok show --step`)
}

// For agents without a schema flag: the schema goes in the prompt, and the check reads the fenced block.
export const withSchema = (prompt: string, schema?: string) => (schema ? `${prompt}\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n${schema}` : prompt);

// POTOK_CLAUDE_BIN and the like let tests run a fake agent.
export const bin = (agent: AgentName, name: string) => process.env[`POTOK_${agent.toUpperCase()}_BIN`] || name;

export type Json = Record<string, unknown>;

// from pi-projects src/agents.ts
export function events(out: string): Json[] {
  const list: Json[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      list.push(JSON.parse(line) as Json);
    } catch {
      // a line cut off by a kill
    }
  }
  return list;
}

// from pi-projects src/view.ts: a tool call as its name and first text argument (command, path, pattern).
const tool = (name: unknown, args: unknown) => {
  const first = Object.values((args ?? {}) as Json).find((v) => typeof v === "string") ?? "";
  return `→ ${String(name)} ${String(first).replace(/\s+/g, " ").slice(0, 160)}`;
};
const textsOf = (content: unknown) => ((Array.isArray(content) ? content : []) as Json[]).filter((c) => c.type === "text" && c.text).map((c) => String(c.text));

const CLAUDE_TOOLS_DENIED = "Task,Agent,Monitor,CronCreate,CronDelete,ScheduleWakeup,RemoteTrigger";
const CLAUDE_READ = "Read,Grep,Glob";
const CLAUDE_TOOLS = {
  edit: ["--allowedTools", "Bash,Read,Grep,Glob,Edit(./**),Write(./**)"],
  // Project and local settings still load, and their hooks run shell commands.
  read: ["--tools", CLAUDE_READ, "--allowedTools", CLAUDE_READ, "--settings", '{"disableAllHooks":true}'],
  none: ["--tools", "", "--settings", '{"disableAllHooks":true}'], // --json-schema's StructuredOutput tool stays
};
const PI_TOOLS = {
  edit: [],
  // --no-approve: project-local settings, skills and prompts are ignored, as an untrusted repo's would be.
  read: ["--tools", "read,grep,find,ls", "--no-approve"],
  none: ["--no-tools", "--no-approve"],
};
// read: codex's read-only OS sandbox (Seatbelt, Landlock) around a shell that stays; -c, as `exec resume` has no -s.
const CODEX_READ = ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "-c", "shell_environment_policy.inherit=core", "-c", 'web_search="disabled"'];
const CODEX_TOOLS = {
  edit: ["--dangerously-bypass-approvals-and-sandbox"], // workspace-write blocks a worktree's .git and the network
  read: CODEX_READ,
  none: [...CODEX_READ, "--disable", "shell_tool", "--disable", "unified_exec"], // apply_patch stays, inside the sandbox
};

// agy's deny rules name only the kinds command, read_file, write_file, read_url, execute_url, download_url, mcp and
// unsandboxed; a tool name such as schedule or invoke_subagent never matches, so those tools stay (design.md, Permissions).
const agyDeny = (...kinds: string[]) => ["--settings", JSON.stringify({ permissions: { deny: kinds.map((k) => `${k}(*)`) } })];
const AGY_EDIT = agyDeny("mcp");
const AGY_NONE = agyDeny("command", "read_file", "write_file", "read_url", "execute_url", "download_url", "mcp", "unsandboxed");

// opencode's permission rules, last match wins. read allows only the file-reading tools: a deny list would leave Code
// Mode's `execute`, whose automations run shell commands later from opencode's background service. edit denies those.
const OPENCODE_PERMISSION = {
  edit: { "automation_*": "deny" },
  read: { "*": "deny", read: "allow", glob: "allow", grep: "allow" },
  none: { "*": "deny" },
};

// Agents that refuse `permission: read`, and why (design.md, Permissions).
export const NO_READ: Record<string, string> = {
  agy: "agy has no read mode: it cannot turn off repo hooks (.agents/hooks.json), which run shell commands",
};

export const agents: Record<AgentName, Agent> = {
  claude: {
    policy: (t) => ({ args: ["--strict-mcp-config", "--setting-sources", "project,local", "--permission-mode", "dontAsk", ...CLAUDE_TOOLS[t], "--disallowedTools", CLAUDE_TOOLS_DENIED] }),
    render: (e) => {
      const content = ((e.type === "assistant" && (e.message as Json | undefined)?.content) || []) as Json[];
      // StructuredOutput is the agent's answer, not a tool call to skim: shown whole.
      const call = (c: Json) => (c.name === "StructuredOutput" ? `→ StructuredOutput ${JSON.stringify(c.input)}` : tool(c.name, c.input));
      const lines = content.flatMap((c) => (c.type === "tool_use" ? [call(c)] : textsOf([c])));
      return e.type === "result" && e.is_error ? [...lines, `✗ ${String(e.subtype)}: ${String(e.result ?? "")}`] : lines;
    },
  },
  pi: {
    policy: (t) => ({ args: ["--no-extensions", ...PI_TOOLS[t]] }), // built-in MCP is an extension too
    render: (e) => {
      const m = (e.message ?? {}) as Json;
      if (e.type === "tool_execution_start") return [tool(e.toolName, e.args)];
      if (e.type !== "message_end" || m.role !== "assistant") return [];
      return [...textsOf(m.content), ...(m.stopReason === "error" ? [`✗ ${String(m.errorMessage ?? "model error")}`] : [])];
    },
  },
  codex: {
    // --ignore-user-config drops config.toml with its MCP servers, providers and project trust; the login stays.
    policy: (t) => ({ args: ["--ignore-user-config", "--skip-git-repo-check", "--disable", "hooks", "--disable", "plugins", "--disable", "apps", ...CODEX_TOOLS[t]] }),
    picksId: true,
    render: (e) => {
      const item = (e.item ?? {}) as Json;
      if (e.type === "item.started" && item.type === "command_execution") return [tool("shell", { command: item.command })];
      if (e.type === "item.completed" && item.type === "file_change") return [`→ edit ${((item.changes ?? []) as Json[]).map((c) => String(c.path)).join(" ")}`];
      if (e.type === "item.completed" && item.type === "agent_message") return [String(item.text ?? "")];
      return e.type === "turn.failed" ? [`✗ ${String((e.error as Json | undefined)?.message ?? "turn failed")}`] : [];
    },
  },
  agy: {
    // Print mode expands slash commands and skills unless told not to; deny rules still hold. read never gets here
    // (NO_READ); if it did, no tools.
    policy: (t) => ({ args: ["--dangerously-skip-permissions", "--disable-slash-commands", ...(t === "edit" ? AGY_EDIT : AGY_NONE)] }),
    picksId: true,
    render: (e) => {
      const step = (e.step_update ?? {}) as Json;
      const r = (e.result ?? {}) as Json;
      const info = (step.tool_info ?? {}) as Json;
      if (step.step_type === "tool" && step.state === "ACTIVE") return [tool(step.tool_name, info.parameters)];
      if (step.step_type === "tool" && step.state === "ERROR") return [`✗ ${String((info.error as Json | undefined)?.message ?? "tool failed")}`];
      if (e.event !== "result") return [];
      return [...(r.response ? [String(r.response)] : []), ...(r.status === "SUCCESS" ? [] : [`✗ ${String(r.error || r.status)}`])];
    },
  },
  opencode: {
    // An empty config folder replaces the operator's global one (MCP servers, plugins); read mode and the re-ask also
    // skip the repo's opencode.json and .opencode/plugins, whose JS runs in-process.
    policy: (t, dir) => ({
      args: ["--auto", "--archived"],
      env: {
        OPENCODE_CONFIG_DIR: join(dir, "opencode-config"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: OPENCODE_PERMISSION[t] }),
        // opencode 2.4.4 reads OPENCODE_CONFIG_PROJECT_DISABLE ?? OPENCODE_DISABLE_PROJECT_CONFIG: the first wins.
        ...(t === "edit" ? {} : { OPENCODE_CONFIG_PROJECT_DISABLE: "1" }),
      },
    }),
    picksId: true,
    render: (e) => {
      const p = (e.part ?? {}) as Json;
      if (e.type === "tool_use") return [tool(p.tool, (p.state as Json | undefined)?.input)];
      if (e.type === "text") return [String(p.text ?? "")];
      return e.type === "error" ? [`✗ ${String((e.error as Json | undefined)?.message ?? "error")}`] : [];
    },
  },
};

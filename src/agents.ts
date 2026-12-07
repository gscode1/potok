// The agent adapter table: one plain entry per agent (design.md, Layer 1: Adapters).
// from pi-projects src/agents.ts: the claude, pi, codex, agy and opencode entries, without thinking.
import { join } from "node:path";

export interface Usage {
  input: number;
  output: number;
  cost: number;
}

export interface Parsed {
  final: string;
  answer: string; // the last final message alone: what the schema check reads when `structured` is missing
  structured?: unknown; // a JSON value the agent itself checked against the schema
  error: string | null;
  schemaFailed?: boolean; // the agent gave up on the schema it enforces; potok re-asks
  newSession?: boolean; // a resume found no session and started a new one
  usage: Usage | null;
  completed: boolean; // the agent's own end event was seen
  denied?: string[]; // tools the agent was refused: worth surfacing, not a failure of the turn
  sessionId?: string; // set by agents that pick the id themselves; the re-ask resumes it
}

// edit: the agent's usual tools; read: only tools that read files, no shell, or codex's read-only sandbox, and refused
// for agents in NO_READ (design.md, Permissions); none: the schema re-ask, which must not touch files.
export type Tools = "edit" | "read" | "none";

export interface ArgvOptions {
  sessionId: string;
  resume: boolean;
  tools: Tools;
  model?: string;
  schema?: string; // JSON Schema text
  dir: string; // the call's folder
}

export interface Adapter {
  argv(o: ArgvOptions): string[];
  env?(o: ArgvOptions): Record<string, string>; // set on top of the agent environment, not in argv: a missing binary stays a spawn_error
  cleanExit?: boolean; // the final event counts only once the agent exits 0
  // The prompt goes on stdin, so `ps` does not show it to other users.
  stdin(prompt: string, schema?: string): string;
  parse(out: string): Parsed;
  render(e: Json): string[]; // one event as transcript lines, text and tool calls (`potok show --step`)
}

// from pi-projects src/agents.ts: a leading `@` or `/` makes the CLI read the
// prompt as a file or a command, also on stdin; a space doesn't.
function protect(prompt: string): string {
  return /^[-@/]/.test(prompt) ? ` ${prompt}` : prompt;
}

// For agents without a schema flag: the schema goes in the prompt, and the check reads the fenced block.
const withSchema = (prompt: string, schema?: string) => (schema ? `${prompt}\n\nEnd your answer with one fenced json code block matching this JSON Schema:\n${schema}` : prompt);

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

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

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

export const agents = {
  claude: {
    // POTOK_CLAUDE_BIN lets tests run a fake agent.
    argv: (o) => [
      process.env.POTOK_CLAUDE_BIN || "claude", "-p", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--permission-mode", "dontAsk",
      ...CLAUDE_TOOLS[o.tools],
      "--disallowedTools", CLAUDE_TOOLS_DENIED,
      ...(o.model ? ["--model", o.model] : []),
      ...(o.schema ? ["--json-schema", o.schema] : []),
      // --session-id fails on an existing session, --resume on a missing one.
      o.resume ? "--resume" : "--session-id", o.sessionId,
    ],
    stdin: protect,
    // A background task adds a later `result` line; the last one can be a short
    // follow-up, so all result texts are kept. `is_error` decides, not `subtype`:
    // an unknown model ends with subtype "success" and is_error true.
    parse: (out) => {
      const results = events(out).filter((e) => e.type === "result");
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      const errors: string[] = [];
      const denied: string[] = [];
      for (const r of results) {
        const u = (r.usage ?? {}) as Json;
        usage.input += num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
        usage.output += num(u.output_tokens);
        // total_cost_usd is cumulative over the session; this run's is per model.
        for (const m of Object.values((r.model_usage_since_last_result ?? {}) as Record<string, Json>)) usage.cost += num(m.costUSD);
        if (r.is_error || (r.subtype && r.subtype !== "success")) {
          const why = [r.result, ...((r.errors ?? []) as unknown[])].filter(Boolean).join("; ");
          errors.push(r.subtype && r.subtype !== "success" ? `${r.subtype}: ${why}`.trim() : why || "is_error");
        }
        for (const d of (r.permission_denials ?? []) as Json[]) denied.push(String(d.tool_name));
      }
      const texts = results.map((r) => String(r.result ?? "")).filter(Boolean);
      // A follow-up result has no structured_output and may have no text.
      return {
        final: texts.join("\n\n"), answer: texts.at(-1) ?? "", structured: results.findLast((r) => r.structured_output != null)?.structured_output,
        error: errors.length ? errors.join("; ") : null,
        // e.g. error_max_structured_output_retries
        schemaFailed: results.some((r) => /structured_output/.test(String(r.subtype))),
        usage: results.length ? usage : null, completed: results.length > 0, denied: [...new Set(denied)],
      };
    },
    render: (e) => {
      const content = ((e.type === "assistant" && (e.message as Json | undefined)?.content) || []) as Json[];
      // StructuredOutput is the agent's answer, not a tool call to skim: shown whole.
      const call = (c: Json) => (c.name === "StructuredOutput" ? `→ StructuredOutput ${JSON.stringify(c.input)}` : tool(c.name, c.input));
      const lines = content.flatMap((c) => (c.type === "tool_use" ? [call(c)] : textsOf([c])));
      return e.type === "result" && e.is_error ? [...lines, `✗ ${String(e.subtype)}: ${String(e.result ?? "")}`] : lines;
    },
  },
  pi: {
    // pi creates the session with this id if it is missing, per cwd. It reads a piped stdin as the prompt.
    argv: (o) => [
      process.env.POTOK_PI_BIN || "pi", "-p", "--mode", "json", "--no-extensions", // built-in MCP is an extension too
      ...PI_TOOLS[o.tools],
      ...(o.model ? ["--model", o.model] : []),
      "--session-id", o.sessionId,
    ],
    // pi has no schema flag, so the schema goes in the prompt.
    stdin: (prompt: string, schema?: string) => protect(withSchema(prompt, schema)),
    // The last assistant message is the answer; pi exits 0 on a model error.
    parse: (out) => {
      let final = "";
      let error: string | null = null;
      let completed = false;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      for (const e of events(out)) {
        if (e.type === "agent_end") completed = true;
        const m = e.message as Json | undefined;
        if (e.type !== "message_end" || m?.role !== "assistant") continue;
        const u = (m.usage ?? {}) as Json;
        usage.input += num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
        usage.output += num(u.output);
        usage.cost += num((u.cost as Json | undefined)?.total);
        const text = ((m.content ?? []) as Json[]).filter((c) => c.type === "text").map((c) => String(c.text)).join("");
        if (text) final = text;
        // As pi's own print mode: aborted is a failure and length means the answer was cut off.
        const stop = m.stopReason;
        error = stop === "error" || stop === "aborted" ? String(m.errorMessage ?? `request ${stop}`)
          : stop === "length" ? "response truncated: output token limit reached" : null;
      }
      // pi only warns on stderr when --session-id finds no session, then starts a new one.
      const newSession = out.includes("No project session found with id");
      return { final, answer: final, error, newSession, usage, completed };
    },
    render: (e) => {
      const m = (e.message ?? {}) as Json;
      if (e.type === "tool_execution_start") return [tool(e.toolName, e.args)];
      if (e.type !== "message_end" || m.role !== "assistant") return [];
      return [...textsOf(m.content), ...(m.stopReason === "error" ? [`✗ ${String(m.errorMessage ?? "model error")}`] : [])];
    },
  },
  codex: {
    // --ignore-user-config drops config.toml with its MCP servers, providers and project trust; the login stays.
    // codex picks the thread id itself, so o.sessionId is only used to resume.
    argv: (o) => [
      process.env.POTOK_CODEX_BIN || "codex", "exec", ...(o.resume ? ["resume"] : []),
      "--json", "--ignore-user-config", "--skip-git-repo-check", "--disable", "hooks", "--disable", "plugins", "--disable", "apps",
      ...CODEX_TOOLS[o.tools],
      ...(o.model ? ["-m", o.model] : []),
      ...(o.resume ? [o.sessionId] : []), "-", // `-`: the prompt is on stdin
    ],
    stdin: withSchema, // --output-schema accepts only OpenAI-strict schemas
    // The last agent_message is the answer. A top-level `error` can be a retry the turn
    // survives, so turn.completed clears it; `error` items are config warnings.
    parse: (out) => {
      let final = "";
      let error: string | null = null;
      let completed = false;
      let usage: Usage | null = null;
      let sessionId: string | undefined;
      for (const e of events(out)) {
        const item = (e.item ?? {}) as Json;
        if (e.type === "thread.started") sessionId = String(e.thread_id);
        else if (e.type === "item.completed" && item.type === "agent_message") final = String(item.text ?? "");
        else if (e.type === "error") error = String(e.message);
        else if (e.type === "turn.failed") [error, completed] = [String((e.error as Json | undefined)?.message ?? "turn failed"), true];
        else if (e.type === "turn.completed") {
          const u = (e.usage ?? {}) as Json;
          // input_tokens includes the cached ones; codex reports no cost.
          [error, completed, usage] = [null, true, { input: num(u.input_tokens), output: num(u.output_tokens), cost: 0 }];
        }
      }
      return { final, answer: final, error, usage, completed, sessionId };
    },
    render: (e) => {
      const item = (e.item ?? {}) as Json;
      if (e.type === "item.started" && item.type === "command_execution") return [tool("shell", { command: item.command })];
      if (e.type === "item.completed" && item.type === "file_change") return [`→ edit ${((item.changes ?? []) as Json[]).map((c) => String(c.path)).join(" ")}`];
      if (e.type === "item.completed" && item.type === "agent_message") return [String(item.text ?? "")];
      return e.type === "turn.failed" ? [`✗ ${String((e.error as Json | undefined)?.message ?? "turn failed")}`] : [];
    },
  },
  agy: {
    // agy picks the conversation id itself, so o.sessionId is only used to resume. Print mode expands slash commands
    // and skills unless told not to; `-p=` because a bare -p takes the next argument as the prompt.
    argv: (o) => [
      process.env.POTOK_AGY_BIN || "agy", "--input-format", "stream-json", "--output-format", "stream-json",
      "--dangerously-skip-permissions", "--disable-slash-commands", // deny rules still hold
      ...(o.tools === "edit" ? AGY_EDIT : AGY_NONE), // read never gets here (NO_READ); if it did, no tools
      ...(o.model ? ["--model", o.model] : []),
      ...(o.resume ? ["--conversation", o.sessionId] : []), "-p=",
    ],
    // agy ignores a plain piped stdin; --json-schema is not used, as its own retry wraps the answer in the schema
    // (`{"answer":"{\"answer\": …}"}`) and passes the check.
    stdin: (prompt: string, schema?: string) => `${JSON.stringify({ event: "user", message: { role: "user", content: withSchema(prompt, schema) } })}\n`,
    // The `result` event is the end. Its usage is cumulative over the conversation, so this call's comes from its
    // finished agent_response steps; output_tokens already includes the thinking tokens. agy reports no cost.
    parse: (out) => {
      const list = events(out);
      let final = "";
      let error: string | null = null;
      let completed = false;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      let sessionId: string | undefined;
      for (const e of list) {
        const step = (e.step_update ?? {}) as Json;
        const r = (e.result ?? {}) as Json;
        // init comes first, so a killed turn still has its id; an early error's result has "".
        if (e.event === "init") sessionId = String(e.conversation_id ?? "") || sessionId;
        else if (step.step_type === "agent_response" && step.state === "DONE") {
          const u = (step.usage ?? {}) as Json;
          usage.input += num(u.input_tokens) + num(u.cache_read_tokens);
          usage.output += num(u.output_tokens);
        } else if (e.event === "result") {
          sessionId = String(r.conversation_id ?? "") || sessionId;
          [final, completed] = [String(r.response ?? ""), true];
          error = r.status === "SUCCESS" ? null : String(r.error || r.status);
        }
      }
      return { final, answer: final, error, usage: list.length ? usage : null, completed, sessionId };
    },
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
    // --standalone: a private server under this process, so killTree reaches its tools; the shared background service
    // would not be. opencode picks the session id; the re-ask forks it, as a plain --session creates a missing one.
    argv: (o) => [
      process.env.POTOK_OPENCODE_BIN || "opencode", "run", "--standalone", "--auto", "--archived", "--format", "json",
      ...(o.model ? ["-m", o.model] : []),
      ...(o.resume ? ["--session", o.sessionId, "--fork"] : []),
    ],
    // An empty config folder replaces the operator's global one (MCP servers, plugins); read mode and the re-ask also
    // skip the repo's opencode.json and .opencode/plugins, whose JS runs in-process. Startup takes 40 s with the file watcher.
    env: (o) => ({
      OPENCODE_DISABLE_FILEWATCHER: "1", OPENCODE_CONFIG_DIR: join(o.dir, "opencode-config"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: OPENCODE_PERMISSION[o.tools] }),
      // opencode 2.4.4 reads OPENCODE_CONFIG_PROJECT_DISABLE ?? OPENCODE_DISABLE_PROJECT_CONFIG: the first wins.
      ...(o.tools === "edit" ? {} : { OPENCODE_CONFIG_PROJECT_DISABLE: "1" }),
    }),
    // A background job can follow the last `step_finish stop`, and opencode waits for it before it exits.
    cleanExit: true,
    stdin: (prompt: string, schema?: string) => protect(withSchema(prompt, schema)), // a leading / runs a command
    // opencode has no end event: the turn is over when the last step event is a step_finish, which must say stop.
    parse: (out) => {
      let final = "";
      let message = "";
      let last: Json | undefined;
      let sessionId: string | undefined;
      const usage: Usage = { input: 0, output: 0, cost: 0 };
      for (const e of events(out)) {
        const p = (e.part ?? {}) as Json;
        sessionId ??= typeof e.sessionID === "string" ? e.sessionID : undefined;
        // An error counts only as the last of these, like the end of a step.
        if (["step_start", "tool_use", "step_finish", "background_wait", "error"].includes(String(e.type))) last = e;
        if (e.type === "text" && p.text) {
          // a message's text parts together; the last message with text is the answer
          final = p.messageID === message ? final + String(p.text) : String(p.text);
          message = String(p.messageID);
        } else if (e.type === "step_finish") {
          const t = (p.tokens ?? {}) as Json;
          const cache = (t.cache ?? {}) as Json;
          usage.input += num(t.input) + num(cache.read) + num(cache.write);
          usage.output += num(t.output) + num(t.reasoning);
          usage.cost += num(p.cost);
        }
      }
      const reason = last?.type === "step_finish" ? (last.part as Json).reason : undefined;
      const error = last?.type === "error" ? String((last.error as Json | undefined)?.message ?? "error")
        : reason === undefined || reason === "stop" ? null
        : reason === "length" ? "response truncated: output token limit reached" : `the turn ended with reason ${String(reason)}`;
      return { final, answer: final, error, usage: usage.input || usage.output ? usage : null, completed: Boolean(error) || reason === "stop", sessionId };
    },
    render: (e) => {
      const p = (e.part ?? {}) as Json;
      if (e.type === "tool_use") return [tool(p.tool, (p.state as Json | undefined)?.input)];
      if (e.type === "text") return [String(p.text ?? "")];
      return e.type === "error" ? [`✗ ${String((e.error as Json | undefined)?.message ?? "error")}`] : [];
    },
  },
} satisfies Record<string, Adapter>;

export type AgentName = keyof typeof agents;

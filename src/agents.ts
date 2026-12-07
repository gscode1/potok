// The agent adapter table: one plain entry per agent (design.md, Layer 1: Adapters).
// from pi-projects src/agents.ts: the claude and pi entries, without thinking.

export interface Usage {
  input: number;
  output: number;
  cost: number;
}

export interface Parsed {
  final: string;
  error: string | null;
  usage: Usage | null;
  completed: boolean; // the agent's own end event was seen
}

// edit: the agent's usual tools; read: only tools that read files, no shell (design.md, Permissions).
export type Tools = "edit" | "read";

export interface ArgvOptions {
  sessionId: string;
  tools: Tools;
  model?: string;
}

interface Adapter {
  argv(o: ArgvOptions): string[];
  stdin(prompt: string): string; // the prompt goes on stdin, so `ps` does not show it to other users
  parse(out: string): Parsed;
}

// from pi-projects src/agents.ts: a leading `@` or `/` makes the CLI read the
// prompt as a file or a command, also on stdin; a space doesn't.
function protect(prompt: string): string {
  return /^[-@/]/.test(prompt) ? ` ${prompt}` : prompt;
}

type Json = Record<string, unknown>;

// from pi-projects src/agents.ts
function events(out: string): Json[] {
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

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const CLAUDE_TOOLS_DENIED = "Task,Agent,Monitor,CronCreate,CronDelete,ScheduleWakeup,RemoteTrigger";
const CLAUDE_READ = "Read,Grep,Glob";

export const agents = {
  claude: {
    // POTOK_CLAUDE_BIN lets tests run a fake agent.
    argv: (o) => [
      process.env.POTOK_CLAUDE_BIN || "claude", "-p", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--permission-mode", "dontAsk",
      ...(o.tools === "read"
        // Project and local settings still load, and their hooks run shell commands.
        ? ["--tools", CLAUDE_READ, "--allowedTools", CLAUDE_READ, "--settings", '{"disableAllHooks":true}']
        : ["--allowedTools", "Bash,Read,Grep,Glob,Edit(./**),Write(./**)"]),
      "--disallowedTools", CLAUDE_TOOLS_DENIED,
      ...(o.model ? ["--model", o.model] : []),
      "--session-id", o.sessionId,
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
      // Refused tools are worth surfacing but are not a failure of the turn.
      const texts = results.map((r) => String(r.result ?? "")).filter(Boolean);
      if (denied.length) texts.push(`(permission denied: ${[...new Set(denied)].join(", ")})`);
      return { final: texts.join("\n\n"), error: errors.length ? errors.join("; ") : null, usage: results.length ? usage : null, completed: results.length > 0 };
    },
  },
  pi: {
    // pi creates the session with this id if it is missing, per cwd. It reads a piped stdin as the prompt.
    argv: (o) => [
      process.env.POTOK_PI_BIN || "pi", "-p", "--mode", "json", "--no-extensions", // built-in MCP is an extension too
      // --no-approve: project-local settings, skills and prompts are ignored, as an untrusted repo's would be.
      ...(o.tools === "read" ? ["--tools", "read,grep,find,ls", "--no-approve"] : []),
      ...(o.model ? ["--model", o.model] : []),
      "--session-id", o.sessionId,
    ],
    stdin: protect,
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
      return { final, error, usage, completed };
    },
  },
} satisfies Record<string, Adapter>;

export type AgentName = keyof typeof agents;

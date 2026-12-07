// The agent adapter table: one plain entry per agent (design.md, Layer 1: Adapters).
// from pi-projects src/agents.ts: the claude entry, without session resume and thinking.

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

export interface ArgvOptions {
  sessionId: string;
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

export const agents = {
  claude: {
    // POTOK_CLAUDE_BIN lets tests run a fake agent.
    argv: (o) => [
      process.env.POTOK_CLAUDE_BIN || "claude", "-p", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--permission-mode", "dontAsk",
      "--allowedTools", "Bash,Read,Grep,Glob,Edit(./**),Write(./**)",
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
} satisfies Record<string, Adapter>;

export type AgentName = keyof typeof agents;

// The output check of `--schema` (design.md, Layer 1: Output check and re-ask).
import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import type { Parsed } from "@gscode1/agent-adapters";

export interface Schema {
  text: string; // compact, for agent flags and prompts
  validate: ValidateFunction;
}

export type Checked = { ok: true; value: unknown } | { ok: false; errors: string[] };

// Throws on a file that is not JSON or not a schema: bad usage, found before any agent runs.
export function loadSchema(file: string): Schema {
  return compileSchema(JSON.parse(readFileSync(file, "utf8")));
}

export function compileSchema(schema: unknown): Schema {
  // `format` is an annotation here: validating it needs ajv-formats, and an unknown format must not throw.
  // Not strict: valid schemas with annotations such as `example` must compile, and without warnings on stderr.
  const ajv = new Ajv2020({ allErrors: true, validateFormats: false, strict: false });
  return { text: JSON.stringify(schema), validate: ajv.compile(schema as object) };
}

// The agent's own checked value first, else the final message whole, else its last fenced block.
// Fences start a line; a ``` inside a JSON string never does, as JSON strings hold no raw newline.
function extract(p: Parsed): Checked {
  if (p.structured !== undefined) return { ok: true, value: p.structured };
  const lastBlock = [...p.answer.matchAll(/^```[\w-]*\n([\s\S]*?)^```/gm)].at(-1)?.[1] ?? "";
  for (const t of [p.answer.trim(), lastBlock]) {
    try {
      return { ok: true, value: JSON.parse(t) };
    } catch {
      // not JSON; try the fenced block
    }
  }
  return { ok: false, errors: ["the final message is neither JSON nor ends with a fenced JSON block"] };
}

export function check(schema: Schema, p: Parsed): Checked {
  const got = extract(p);
  return got.ok ? validate(schema, got.value) : got;
}

export function validate(schema: Schema, value: unknown): Checked {
  if (schema.validate(value)) return { ok: true, value };
  const errors = (schema.validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
  return { ok: false, errors: errors.slice(0, 20) };
}

export function reaskPrompt(schema: Schema, errors: string[]): string {
  return [
    "Your answer does not match the required JSON Schema:",
    ...errors.map((e) => `- ${e}`),
    "",
    "Reply with only the corrected JSON value: no prose, no code fence, no tools. The schema:",
    schema.text,
  ].join("\n");
}

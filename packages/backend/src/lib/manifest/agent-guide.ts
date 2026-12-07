/**
 * The `instructions` and `prompts` sections (#720): how an assistant is meant to operate the app.
 *
 * `instructions` is one Markdown text the app's MCP endpoint (`/mcp/apps/<id>`) returns in
 * `initialize`, and from the read-only `get_app_instructions` tool for clients that only use tools.
 * `prompts` are named Markdown prompts served through `prompts/list` and `prompts/get`.
 *
 * It is the app's own text, kept in its repo (git is the version history) and replaced with the
 * tools at every deploy. It is never interpolated with user data; the only substitution is a
 * prompt's `{{argument}}` placeholders with the values the MCP client passes to `prompts/get`.
 */

export const MAX_INSTRUCTIONS_BYTES = 16 * 1024;
export const MAX_PROMPTS = 20;
export const MAX_PROMPT_BODY_BYTES = 16 * 1024;
const MAX_PROMPT_ARGUMENTS = 10;
const MAX_DESCRIPTION_CHARS = 500;

const PROMPT_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const ARGUMENT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

interface PromptArgument { name: string; description?: string; required?: boolean }
interface AppPrompt { name: string; description: string; arguments?: PromptArgument[]; body: string }
export interface AgentGuide { instructions: string | null; prompts: AppPrompt[] }

const bytes = (s: string) => new TextEncoder().encode(s).byteLength;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function unknownKeys(obj: Record<string, unknown>, allowed: string[]): string | null {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  return extra.length ? extra.join(', ') : null;
}

function validatePrompt(raw: unknown, i: number): { error: string } | { prompt: AppPrompt } {
  const where = `prompts[${i}]`;
  if (!isObject(raw)) return { error: `${where} must be an object` };
  const extra = unknownKeys(raw, ['name', 'description', 'arguments', 'body']);
  if (extra) return { error: `${where}: unknown field(s) ${extra}` };
  const { name, description, arguments: args, body } = raw;
  if (typeof name !== 'string' || !PROMPT_NAME.test(name)) return { error: `${where}: name must match ${PROMPT_NAME} (lowercase letters, digits, "_" or "-", max 64)` };
  if (typeof description !== 'string' || !description.trim() || description.length > MAX_DESCRIPTION_CHARS) {
    return { error: `${where} (${name}): description is required (max ${MAX_DESCRIPTION_CHARS} chars)` };
  }
  if (typeof body !== 'string' || !body.trim()) return { error: `${where} (${name}): body must be a non-empty Markdown string` };
  if (bytes(body) > MAX_PROMPT_BODY_BYTES) return { error: `${where} (${name}): body is over ${MAX_PROMPT_BODY_BYTES} bytes` };

  let declared: PromptArgument[] | undefined;
  if (args !== undefined) {
    if (!Array.isArray(args) || args.length > MAX_PROMPT_ARGUMENTS) return { error: `${where} (${name}): arguments must be an array of at most ${MAX_PROMPT_ARGUMENTS}` };
    declared = [];
    for (const [j, a] of args.entries()) {
      const at = `${where} (${name}) arguments[${j}]`;
      if (!isObject(a)) return { error: `${at} must be an object` };
      const extraArg = unknownKeys(a, ['name', 'description', 'required']);
      if (extraArg) return { error: `${at}: unknown field(s) ${extraArg}` };
      if (typeof a.name !== 'string' || !ARGUMENT_NAME.test(a.name)) return { error: `${at}: name must match ${ARGUMENT_NAME}` };
      if (declared.some((d) => d.name === a.name)) return { error: `${at}: duplicate argument "${a.name}"` };
      if (a.description !== undefined && (typeof a.description !== 'string' || a.description.length > MAX_DESCRIPTION_CHARS)) {
        return { error: `${at}: description must be a string (max ${MAX_DESCRIPTION_CHARS} chars)` };
      }
      if (a.required !== undefined && typeof a.required !== 'boolean') return { error: `${at}: required must be a boolean` };
      declared.push({ name: a.name, ...(a.description !== undefined ? { description: a.description } : {}), ...(a.required !== undefined ? { required: a.required } : {}) });
    }
  }
  for (const m of body.matchAll(PLACEHOLDER)) {
    if (!declared?.some((d) => d.name === m[1])) return { error: `${where} (${name}): body uses {{${m[1]}}} but no argument of that name is declared` };
  }
  return { prompt: { name, description, ...(declared?.length ? { arguments: declared } : {}), body } };
}

/** Absent `instructions` and `prompts` are the default: the app serves no guide. */
export function validateAgentGuide(instructions: unknown, prompts: unknown): { error: string } | { guide: AgentGuide | null } {
  let text: string | null = null;
  if (instructions !== undefined && instructions !== null) {
    if (typeof instructions !== 'string' || !instructions.trim()) return { error: 'instructions must be a non-empty Markdown string' };
    if (bytes(instructions) > MAX_INSTRUCTIONS_BYTES) return { error: `instructions is ${bytes(instructions)} bytes; the limit is ${MAX_INSTRUCTIONS_BYTES}` };
    text = instructions;
  }
  const list: AppPrompt[] = [];
  if (prompts !== undefined && prompts !== null) {
    if (!Array.isArray(prompts)) return { error: 'prompts must be an array' };
    if (prompts.length > MAX_PROMPTS) return { error: `prompts: max ${MAX_PROMPTS}, received ${prompts.length}` };
    for (const [i, raw] of prompts.entries()) {
      const result = validatePrompt(raw, i);
      if ('error' in result) return result;
      if (list.some((p) => p.name === result.prompt.name)) return { error: `prompts[${i}]: duplicate name "${result.prompt.name}"` };
      list.push(result.prompt);
    }
  }
  return { guide: text === null && list.length === 0 ? null : { instructions: text, prompts: list } };
}

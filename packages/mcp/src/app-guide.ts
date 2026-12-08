/**
 * An app's own instructions and prompts on its app-scoped session (#720).
 *
 * The app ships them in its `mcp.json` (`instructions`, `prompts`); registration validates and
 * stores them, and `GET /v1/apps/:appId/agent-guide` returns them. A session then offers them
 * through MCP's own primitives: `initialize.instructions`, `prompts/list` + `prompts/get`, and the
 * read-only `get_app_instructions` tool for clients that only use tools. One canonical text; the
 * tool is built from the same object, never a separate copy. An app that declares neither gets
 * none of it, and its session is exactly what it was before.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { text } from './text-result.js';
import { APP_GUIDE_TOOL, APP_GUIDE_TOOL_ANNOTATIONS } from './tool-metadata.js';

interface PromptArgument { name: string; description?: string; required?: boolean }
interface AppPrompt { name: string; description: string; arguments?: PromptArgument[]; body: string }
export interface AppGuide { instructions: string | null; prompts: AppPrompt[] }

/** Same freshness bound as the tool list: it also bounds how long a public -> private flip keeps listing the guide. */
const GUIDE_CACHE_TTL_MS = 10_000;
const cached = new Map<string, { guide: AppGuide | null; time: number }>();

export function invalidateGuideCache(): void {
  cached.clear();
}

function guideFrom(data: unknown): AppGuide | null {
  const d = (data ?? {}) as { instructions?: unknown; prompts?: unknown };
  const instructions = typeof d.instructions === 'string' && d.instructions.trim() ? d.instructions : null;
  const prompts = Array.isArray(d.prompts) ? (d.prompts as AppPrompt[]).filter((p) => p && typeof p.name === 'string' && typeof p.body === 'string') : [];
  return instructions === null && prompts.length === 0 ? null : { instructions, prompts };
}

/**
 * One app's guide, or null when it declares none or cannot be read. Signed out first, which is what
 * the cache holds; a private app refuses that, so it is asked for as the caller and never cached.
 * A failure costs the guide, never the session.
 */
export async function fetchAppGuide(api: Fetcher, apiBase: string, appId: string, token?: string | null): Promise<AppGuide | null> {
  const now = Date.now();
  const hit = cached.get(appId);
  if (hit && now - hit.time < GUIDE_CACHE_TTL_MS) return hit.guide;
  const url = `${apiBase}/v1/apps/${encodeURIComponent(appId)}/agent-guide`;
  try {
    let res = await api.fetch(url);
    if (res.status === 401 || res.status === 403) {
      cached.delete(appId);
      if (!token) return null;
      res = await api.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      return res.ok ? guideFrom(await res.json()) : null;
    }
    if (!res.ok) return null;
    const guide = guideFrom(await res.json());
    cached.set(appId, { guide, time: now });
    return guide;
  } catch (err) {
    console.error('Failed to fetch app guide:', err);
    return null;
  }
}

function describePrompt(p: AppPrompt): string {
  const args = (p.arguments ?? []).map((a) => `${a.name}${a.required ? ' (required)' : ''}`).join(', ');
  return `- ${p.name}: ${p.description}${args ? ` [arguments: ${args}]` : ''}`;
}

/** What `get_app_instructions` returns: the instructions exactly as `initialize` carries them, then the prompt list. */
export function renderGuideText(guide: AppGuide): string {
  const parts = [guide.instructions ?? 'This app has no instructions.'];
  if (guide.prompts.length) parts.push(`Prompts:\n${guide.prompts.map(describePrompt).join('\n')}`);
  return parts.join('\n\n');
}

/** A prompt's body with its `{{argument}}` placeholders filled from what the client sent; nothing else is interpolated. */
function fillPrompt(p: AppPrompt, args: Record<string, string | undefined>): string {
  return p.body.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (_m, name: string) => args[name] ?? '');
}

/** What `prompts/get` returns for a prompt; `get_app_instructions` serves the same text from this one function. */
function renderPrompt(p: AppPrompt, args: Record<string, string | undefined> = {}) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: fillPrompt(p, args) } }] };
}

/** Register the app's prompts and the read-only fallback tool. Call only when the app has a guide. */
export function registerAppGuide(server: McpServer, guide: AppGuide, appId: string): void {
  for (const prompt of guide.prompts) {
    const argsSchema: Record<string, z.ZodTypeAny> = {};
    for (const a of prompt.arguments ?? []) {
      const field = z.string().describe(a.description ?? a.name);
      argsSchema[a.name] = a.required ? field : field.optional();
    }
    server.registerPrompt(
      prompt.name,
      { description: prompt.description, ...(prompt.arguments?.length ? { argsSchema } : {}) },
      ((args?: Record<string, string | undefined>) => renderPrompt(prompt, args)) as never,
    );
  }
  server.tool(
    APP_GUIDE_TOOL,
    `Call this FIRST: how to operate ${appId}. With no arguments it returns the app's own instructions and the list of its prompts. ` +
      'Then call it again with `prompt` set to a prompt name (and `arguments` for that prompt\'s declared arguments) to get that prompt\'s text, exactly as prompts/get would return it.',
    PROMPT_ARG_SHAPE,
    APP_GUIDE_TOOL_ANNOTATIONS,
    async ({ prompt: name, arguments: args }) => guideToolResult(guide, name, args),
  );
}

export const PROMPT_ARG_SHAPE = {
  prompt: z.string().optional().describe('Name of one prompt from the list; returns its rendered text.'),
  arguments: z.record(z.string()).optional().describe("Values for that prompt's declared arguments, by name."),
};

/** What `get_app_instructions` returns, on an app-scoped session and on the shared `/mcp` alike. */
export function guideToolResult(guide: AppGuide, name?: string, args?: Record<string, string>) {
  if (name === undefined) return text(renderGuideText(guide));
  const found = guide.prompts.find((p) => p.name === name);
  if (!found) return text(`Unknown prompt "${name}". Prompts: ${guide.prompts.map((p) => p.name).join(', ') || '(none)'}`, true);
  const missing = (found.arguments ?? []).filter((a) => a.required && !args?.[a.name]).map((a) => a.name);
  if (missing.length) return text(`Prompt "${name}" needs argument(s): ${missing.join(', ')}`, true);
  return text(renderPrompt(found, args).messages.map((m) => m.content.text).join('\n\n'));
}

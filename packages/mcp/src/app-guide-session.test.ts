import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Env } from './env.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { createPasMcpServer } = await import('./index.js');
const { invalidateCache } = await import('./tool-loader.js');

const tool = (name: string) => ({ name, description: `the ${name} action`, operation: 'query', params: {}, requires_auth: true });

/** A real app-scoped session over the real createPasMcpServer, with the platform API stubbed. */
async function session(opts: { guide?: unknown; tools?: unknown[]; appScope?: string }) {
  invalidateCache();
  const api = {
    fetch: async (url: string) => {
      if (url.endsWith('/agent-guide')) return Response.json(opts.guide ?? { instructions: null, prompts: [] });
      return Response.json({ tools: opts.tools ?? [] });
    },
  } as unknown as Fetcher;
  const env = { API: api, API_BASE: 'https://api.test' } as unknown as Env;
  const server = await createPasMcpServer(env, opts.appScope === undefined ? { appScope: 'cv' } : { appScope: opts.appScope });
  const client = new Client({ name: 'c', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

afterEach(() => vi.restoreAllMocks());

describe('/mcp/apps/<id> with a guide (#720)', () => {
  const guide = { instructions: '# cv\nRead get_profile first.', prompts: [{ name: 'tailor', description: 'Tailor', body: 'Tailor it.' }] };

  it('initializes with the instructions, lists prompts and carries the read-only fallback tool beside the app tools', async () => {
    const client = await session({ guide, tools: [tool('get_profile')] });
    expect(client.getInstructions()).toBe(guide.instructions);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(['tailor']);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['get_app_instructions', 'get_profile', 'mcp_audit_log', 'whoami']);
    expect(tools.find((t) => t.name === 'get_app_instructions')!.annotations?.readOnlyHint).toBe(true);
    const out = ((await client.callTool({ name: 'get_app_instructions', arguments: {} })).content as unknown as { text: string }[])[0]!.text;
    expect(out).toContain(guide.instructions);
    expect(out).toContain('- tailor: Tailor');
  });

  it('an app tool named get_app_instructions yields to the fixed tool', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await session({ guide, tools: [tool('get_app_instructions')] });
    const tools = (await client.listTools()).tools.filter((t) => t.name === 'get_app_instructions');
    expect(tools).toHaveLength(1);
    expect(tools[0]!.description).toContain('instructions');
    expect(tools[0]!.description).not.toContain('[cv]');
  });

  it('an app without a guide is exactly as before: no instructions, prompts or fallback tool', async () => {
    const client = await session({ tools: [tool('get_app_instructions'), tool('get_profile')] });
    expect(client.getInstructions()).toBeUndefined();
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['get_app_instructions', 'get_profile', 'mcp_audit_log', 'whoami']);
  });
});

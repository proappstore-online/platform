import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fetchAppGuide, invalidateGuideCache, registerAppGuide, renderGuideText, type AppGuide } from './app-guide.js';
import { APP_GUIDE_TOOL } from './tool-metadata.js';

const guide: AppGuide = {
  instructions: '# Operate cv\nCall get_profile first. Never delete.',
  prompts: [
    { name: 'tailor', description: 'Tailor the CV', body: 'Tailor for {{role}}{{note}}. {{role}}', arguments: [{ name: 'role', required: true }, { name: 'note' }] },
    { name: 'plain', description: 'No arguments', body: 'Just do it.' },
  ],
};

async function connect(g: AppGuide | null) {
  const server = new McpServer({ name: 'test', version: '1' }, g?.instructions ? { instructions: g.instructions } : {});
  if (g) registerAppGuide(server, g, 'cv');
  const client = new Client({ name: 'c', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe('the app guide on the MCP surface (#720)', () => {
  it('serves instructions in initialize, prompts/list and prompts/get', async () => {
    const client = await connect(guide);
    expect(client.getInstructions()).toBe(guide.instructions);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(['plain', 'tailor']);
    expect(prompts.find((p) => p.name === 'tailor')!.arguments).toEqual([
      { name: 'role', description: 'role', required: true },
      { name: 'note', description: 'note', required: false },
    ]);
    const got = await client.getPrompt({ name: 'tailor', arguments: { role: 'Chef' } });
    expect(got.messages).toEqual([{ role: 'user', content: { type: 'text', text: 'Tailor for Chef. Chef' } }]);
    expect((await client.getPrompt({ name: 'plain' })).messages[0]!.content).toEqual({ type: 'text', text: 'Just do it.' });
  });

  it('does not interpolate a value a second time', async () => {
    const client = await connect(guide);
    const got = await client.getPrompt({ name: 'tailor', arguments: { role: '{{note}}', note: 'X' } });
    expect((got.messages[0]!.content as { text: string }).text).toBe('Tailor for {{note}}X. {{note}}');
  });

  it('rejects a prompt missing a required argument', async () => {
    const client = await connect(guide);
    await expect(client.getPrompt({ name: 'tailor' })).rejects.toThrow();
  });

  it('carries a read-only get_app_instructions tool with the same instructions plus the prompt list', async () => {
    const client = await connect(guide);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === APP_GUIDE_TOOL)!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const result = await client.callTool({ name: APP_GUIDE_TOOL, arguments: {} });
    const out = (result.content as unknown as { text: string }[])[0]!.text;
    expect(out).toBe(renderGuideText(guide));
    expect(out.startsWith(guide.instructions!)).toBe(true);
    expect(out).toContain('- tailor: Tailor the CV [arguments: role (required), note]');
    expect(out).toContain('- plain: No arguments');
  });

  it('get_app_instructions returns a prompt body exactly as prompts/get does, filled in one pass', async () => {
    const client = await connect(guide);
    const call = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: APP_GUIDE_TOOL, arguments: args });
      return { text: (r.content as unknown as { text: string }[])[0]!.text, isError: r.isError };
    };
    for (const args of [{ role: "Chef" }, { role: "{{note}}", note: "X" }] as Record<string, string>[]) {
      const viaPrompt = (await client.getPrompt({ name: 'tailor', arguments: args })).messages[0]!.content as { text: string };
      expect((await call({ prompt: 'tailor', arguments: args })).text).toBe(viaPrompt.text);
    }
    expect((await call({ prompt: 'plain' })).text).toBe('Just do it.');
    expect(await call({ prompt: 'tailor' })).toMatchObject({ isError: true });
    expect(await call({ prompt: 'nope' })).toMatchObject({ isError: true });
    expect((await call({})).text).toBe(renderGuideText(guide));
  });

  it('an app without a guide has no instructions, prompts or fallback tool', async () => {
    const client = await connect(null);
    expect(client.getInstructions()).toBeUndefined();
    // No tool and no prompt registered: the server advertises neither capability.
    expect(client.getServerCapabilities()?.tools).toBeUndefined();
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
  });
});

describe('fetchAppGuide', () => {
  const api = { fetch: (...a: Parameters<typeof fetch>) => globalThis.fetch(...a) } as unknown as Fetcher;
  const original = globalThis.fetch;
  afterEach(() => { globalThis.fetch = original; invalidateGuideCache(); });

  it('reads the guide, caches it, and treats an empty one as none', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ instructions: 'Hi', prompts: [] }), { status: 200 }));
    globalThis.fetch = f as unknown as typeof fetch;
    expect(await fetchAppGuide(api, 'https://api.test', 'cv')).toEqual({ instructions: 'Hi', prompts: [] });
    await fetchAppGuide(api, 'https://api.test', 'cv');
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls as unknown as string[][])[0]![0]).toBe('https://api.test/v1/apps/cv/agent-guide');
    invalidateGuideCache();
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ instructions: null, prompts: [] }), { status: 200 })) as unknown as typeof fetch;
    expect(await fetchAppGuide(api, 'https://api.test', 'cv')).toBeNull();
  });

  it('asks a private app as the caller and never caches it', async () => {
    const calls: Array<string | null> = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization');
      calls.push(auth);
      return auth ? new Response(JSON.stringify({ instructions: 'secret' }), { status: 200 }) : new Response('private', { status: 403 });
    }) as unknown as typeof fetch;
    expect((await fetchAppGuide(api, 'https://api.test', 'diary', 'tok'))?.instructions).toBe('secret');
    expect(await fetchAppGuide(api, 'https://api.test', 'diary')).toBeNull();
    expect(calls).toEqual([null, 'Bearer tok', null]);
  });

  it('a failure costs the guide, not the session', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('down'); }) as unknown as typeof fetch;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await fetchAppGuide(api, 'https://api.test', 'cv')).toBeNull();
    globalThis.fetch = vi.fn(async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    expect(await fetchAppGuide(api, 'https://api.test', 'cv')).toBeNull();
  });
});

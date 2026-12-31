import { afterEach, describe, expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import McpAddon, { type McpContext, type McpRegistry as Registry } from '../index.js';
import McpRegistry from '../managers/McpRegistry.js';
import { BASE, PATH, defaults, fixture, makeEngine, readJson } from './fixture.js';

let current: Awaited<ReturnType<typeof fixture>> | undefined;
async function start(options: Parameters<typeof fixture>[0] = {}) {
  current = await fixture(options);
  return current;
}
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });

describe('mcp registration', () => {
  test('starts off and declares nothing when disabled', async () => {
    const f = await start({ enabled: false });
    expect(defaults['ngdpbase.addons.mcp.enabled']).toBe(false);
    expect(McpAddon.name).toBe(readJson('package.json').ngdpbase.slug);
    expect(McpAddon.version).toBe(readJson('package.json').version);
    await McpAddon.register(f.engine, {}, f.host);
    await McpAddon.register(f.engine, { enabled: false }, f.host);
    expect(f.managers.has('McpRegistry')).toBe(false);
    expect(f.mounts).toEqual([]);
    expect(f.protectedResources.protectedResources()).toEqual([]);
    expect((await f.request('POST', {}, {}, false)).status).toBe(404);
  });

  test('declares the protected resource with core and registers McpRegistry', async () => {
    const f = await start();
    expect(f.protectedResources.protectedResources()).toEqual([
      { slug: 'mcp', path: PATH, scopes: ['page-read'] }
    ]);
    expect(f.registry).toBeInstanceOf(McpRegistry);
    expect(f.mounts).toEqual([PATH]);
  });

  test('uses the scopes the site configured', async () => {
    const f = await start({ scopes: ['page-read', 'phr-read'] });
    expect(f.protectedResources.protectedResources()[0].scopes).toEqual(['page-read', 'phr-read']);
  });

  test('mounts and registers nothing when core refuses the declaration', async () => {
    const f = await start({ enabled: false });
    await expect(McpAddon.register(f.engine, { enabled: true, scopes: ['admin-system'] }, f.host)).rejects.toThrow();
    await expect(McpAddon.register(f.engine, { enabled: true, scopes: [] }, f.host)).rejects.toThrow(/scopes/);
    expect(f.managers.has('McpRegistry')).toBe(false);
    expect(f.mounts).toEqual([]);
  });

  test('refuses a second registration without replacing the first', async () => {
    const f = await start();
    const first = f.registry;
    const other = makeEngine();
    await expect(McpAddon.register(other.engine, { enabled: true }, f.host)).rejects.toThrow(/already registered/);
    expect(f.managers.get('McpRegistry')).toBe(first);
  });
});

describe('McpRegistry', () => {
  const common = { owner: 'alpha', scopes: ['page-read'] };

  test('refuses duplicate tool, resource and prompt names across contributors', () => {
    const r = new McpRegistry(['page-read']);
    const tool = { ...common, name: 'lookup', handler: () => ok('first') };
    const resource = { ...common, name: 'page', uri: 'wiki://page/one', handler: async (uri: string) => ({ contents: [{ uri, text: 'one' }] }) };
    const prompt = { ...common, name: 'summarize', handler: () => ({ messages: [] }) };
    r.registerTool(tool);
    r.registerResource(resource);
    r.registerPrompt(prompt);
    expect(() => r.registerTool({ ...tool, owner: 'beta', handler: () => ok('second') })).toThrow(/Duplicate tool 'lookup'.*alpha.*beta/);
    expect(() => r.registerResource({ ...resource, owner: 'beta', uri: 'wiki://page/two' })).toThrow(/Duplicate resource 'page'/);
    expect(() => r.registerResource({ ...resource, owner: 'beta', name: 'other' })).toThrow(/Resource URI .* already registered/);
    expect(() => r.registerPrompt({ ...prompt, owner: 'beta' })).toThrow(/Duplicate prompt 'summarize'/);
    expect(r.getTool('lookup')?.owner).toBe('alpha');
    expect(r.getResource('wiki://page/one')?.owner).toBe('alpha');
    expect(r.getPrompt('summarize')?.owner).toBe('alpha');
  });

  test('requires an owner and scopes the endpoint accepts, and accepts read-only tools only', () => {
    const r = new McpRegistry(['page-read']);
    const tool = { ...common, name: 'lookup', handler: () => ok('x') };
    expect(() => r.registerTool({ ...tool, owner: '' })).toThrow(/owner/);
    expect(() => r.registerTool({ ...tool, scopes: [] })).toThrow(/at least one required scope/);
    expect(() => r.registerTool({ ...tool, scopes: ['phr-read'] })).toThrow(/ngdpbase.addons.mcp.scopes/);
    expect(() => r.registerTool({ ...tool, annotations: { readOnlyHint: false } })).toThrow(/read-only/);
    r.close();
    expect(() => r.registerTool(tool)).toThrow(/shut down/);
  });
});

describe('Streamable HTTP', () => {
  test('an MCP client lists and calls a contributor tool and reads resources and prompts', async () => {
    const f = await start();
    const seen: McpContext[] = [];
    const r = f.registry as Registry;
    r.registerTool({
      owner: 'alpha', name: 'greet', scopes: ['page-read'], description: 'Greets a reader',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      handler: (args, context) => { seen.push(context); return ok(`Hello, ${String(args.name)}`); }
    });
    r.registerResource({
      owner: 'alpha', name: 'page', uri: 'wiki://page/one', scopes: ['page-read'], mimeType: 'text/plain',
      handler: (uri) => ({ contents: [{ uri, mimeType: 'text/plain', text: 'Page one' }] })
    });
    r.registerPrompt({
      owner: 'beta', name: 'summarize', scopes: ['page-read'], arguments: [{ name: 'topic', required: true }],
      handler: (args) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Summarize ${args.topic}` } }] })
    });

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${f.origin}${PATH}`), {
        requestInit: { headers: { authorization: `Bearer ${f.token}` } }
      }));
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(['wiki_list_pages', 'wiki_read_page', 'wiki_search_pages', 'greet']);
      expect(listed.tools.filter((tool) => tool.name === 'greet')).toMatchObject([{ name: 'greet', annotations: { readOnlyHint: true } }]);
      const called = await client.callTool({ name: 'greet', arguments: { name: 'Reader' } });
      expect(called.content).toEqual([{ type: 'text', text: 'Hello, Reader' }]);
      expect(seen[0].clientId).toBe(f.clientId);
      expect(seen[0].ctx.username).toBe('reader');
      expect(seen[0].actor).toBe(seen[0].ctx.subject);
      expect(JSON.stringify(seen[0].actor)).not.toContain(f.token);

      const resources = (await client.listResources()).resources;
      expect(resources.map((resource) => resource.name)).toEqual(['wiki_pages', 'page']);
      expect(resources[1]).toMatchObject({ name: 'page', uri: 'wiki://page/one' });
      expect((await client.readResource({ uri: 'wiki://page/one' })).contents).toMatchObject([{ text: 'Page one' }]);
      expect((await client.listPrompts()).prompts).toMatchObject([{ name: 'summarize' }]);
      expect((await client.getPrompt({ name: 'summarize', arguments: { topic: 'wiki' } })).messages)
        .toMatchObject([{ content: { text: 'Summarize wiki' } }]);
    } finally {
      await client.close();
    }
  });

  test('initializes without a session, accepts notifications, and answers GET and DELETE with 405', async () => {
    const f = await start({ parseBody: false });
    const init = await f.request('POST', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
    });
    expect(init.status).toBe(200);
    expect(init.headers.get('mcp-session-id')).toBeNull();
    expect((await init.json()).result.serverInfo.name).toBe('ngdpbase-mcp');

    const notification = await f.request('POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.status).toBe(202);

    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await f.request(method);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
  });

  test('refuses anonymous callers, sessions, other audiences and foreign origins', async () => {
    const f = await start();
    for (const method of ['POST', 'GET', 'DELETE']) {
      const response = await f.request(method, method === 'POST' ? { jsonrpc: '2.0', id: 1, method: 'tools/list' } : undefined, {}, false);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource${PATH}"`);
    }
    f.auth.session = true;
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    f.auth.session = false;
    f.auth.audience = `${BASE}/api`;
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401);
    f.auth.audience = `${BASE}${PATH}`;
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { origin: 'https://foreign.example.test' })).status).toBe(403);
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { origin: BASE })).status).toBe(200);
  });

  test('hides and refuses entries without the required scopes or live permissions', async () => {
    const f = await start({ scopes: ['page-read', 'phr-read'] });
    const handler = vi.fn(() => ok('private'));
    f.registry.registerTool({ owner: 'phr', name: 'health', scopes: ['page-read', 'phr-read'], handler });
    f.registry.registerTool({ owner: 'alpha', name: 'pages', scopes: ['page-read'], handler: () => ok('pages') });
    f.registry.registerResource({ owner: 'phr', name: 'health', uri: 'phr://one', scopes: ['phr-read'], handler });
    f.registry.registerPrompt({ owner: 'phr', name: 'health', scopes: ['phr-read'], handler });

    f.auth.scopes = ['page-read'];
    expect((await f.rpc('tools/list')).result.tools.map((t: any) => t.name)).toEqual(['wiki_list_pages', 'wiki_read_page', 'wiki_search_pages', 'pages']);
    expect((await f.rpc('tools/call', { name: 'health' })).error).toBeDefined();
    expect((await f.rpc('resources/read', { uri: 'phr://one' })).error).toBeDefined();
    expect((await f.rpc('prompts/get', { name: 'health' })).error).toBeDefined();

    f.auth.scopes = ['page-read', 'phr-read'];
    f.state.denied.add('phr-read');
    expect((await f.rpc('tools/call', { name: 'health' })).error).toBeDefined();
    expect(handler).not.toHaveBeenCalled();

    f.state.denied.add('page-read');
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(403);
  });

  test('validates arguments and does not return internal error details', async () => {
    const f = await start();
    const handler = vi.fn(() => { throw new Error('internal filesystem detail'); });
    f.registry.registerTool({
      owner: 'alpha', name: 'read', scopes: ['page-read'],
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, handler
    });
    const invalid = await f.rpc('tools/call', { name: 'read', arguments: { id: 3 } });
    expect(invalid.result.isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    const failed = await f.rpc('tools/call', { name: 'read', arguments: { id: '1' } });
    expect(failed.result.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain('internal filesystem detail');
    expect((await f.rpc('tools/call', { name: 'missing' })).error).toBeDefined();
    const batchless = await f.request('POST', { not: 'json-rpc' });
    expect(batchless.status).toBe(400);
  });

  test('stops serving after shutdown', async () => {
    const f = await start();
    await McpAddon.shutdown();
    expect((await f.request('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(503);
    expect((await McpAddon.status()).healthy).toBe(false);
  });
});

import { afterEach, describe, expect, test, vi } from 'vitest';
import { fixture } from './fixture.js';
import { wikiPageUri } from '../managers/WikiMcp.js';

let current: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

interface Page {
  title: string;
  content: string;
  owner?: string;
}

async function start(scopes?: string[]) {
  const f = await fixture(scopes ? { scopes } : {});
  current = f;
  const pages = new Map<string, Page>([
    ['Home', { title: 'Home', content: 'Welcome to the wiki.' }],
    ['Guide', { title: 'Guide', content: 'A guide to the wiki.' }],
    ['private/reader/notes/Mine', { title: 'Mine', content: 'My wiki notes.', owner: 'reader' }],
    ['private/other/notes/Secret', { title: 'Secret', content: 'Secret wiki content.', owner: 'other' }]
  ]);
  const canRead = (name: string, actor: any) => {
    const page = pages.get(name);
    return Boolean(page && (!page.owner || page.owner === actor?.username));
  };
  const manager = {
    listPagesFor: vi.fn(async (actor: any) => [...pages].filter(([name, page]) => !page.owner && canRead(name, actor)).map(([name]) => name)),
    listOwnVaults: vi.fn(async (actor: any) => [{
      pages: [...pages].filter(([, page]) => page.owner && page.owner === actor?.username).map(([name]) => ({ name }))
    }]),
    mayShowPage: vi.fn(async (name: string, actor: any) => canRead(name, actor)),
    readPage: vi.fn(async (name: string, actor: any) => {
      const page = pages.get(name);
      if (!page) return { ok: false, refusal: 'not-found' };
      if (!canRead(name, actor)) return { ok: false, refusal: 'denied' };
      return {
        ok: true, name,
        value: { title: page.title, uuid: 'id-' + page.title, content: page.content, filePath: '/internal/path', metadata: { lastModified: '2026-12-30T00:00:00Z' } }
      };
    }),
    savePage: vi.fn(),
    deletePage: vi.fn()
  };
  const search = {
    searchWithContext: vi.fn(async (_context: any, query: string) =>
      // Return every match, including hidden ones, to prove the tool checks each hit.
      [...pages].filter(([, page]) => page.content.includes(query)).map(([name], index) => ({ name, score: 10 - index, excerpt: 'unfiltered index excerpt' }))
    )
  };
  f.managers.set('PageManager', manager);
  f.managers.set('SearchManager', search);
  const call = (name: string, args: Record<string, unknown> = {}) => f.rpc('tools/call', { name, arguments: args });
  return { f, pages, manager, search, call };
}

const data = (response: any) => JSON.parse(response.result.content[0].text);

describe('read-only wiki tools and resources', () => {
  test('tools/list shows only read-only wiki tools, each requiring only page-read', async () => {
    const { f, manager } = await start();
    const tools = (await f.rpc('tools/list')).result.tools;
    expect(tools.map((tool: any) => tool.name).sort()).toEqual(['wiki_list_pages', 'wiki_read_page', 'wiki_search_pages']);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(f.registry.getTool(tool.name).scopes).toEqual(['page-read']);
      expect(f.registry.getTool(tool.name).owner).toBe('core');
    }
    for (const name of ['wiki_create_page', 'wiki_update_page', 'wiki_delete_page']) {
      expect((await f.rpc('tools/call', { name, arguments: { page: 'Home' } })).error).toBeDefined();
    }
    expect(manager.savePage).not.toHaveBeenCalled();
    expect(manager.deletePage).not.toHaveBeenCalled();
  });

  test('lists, reads and searches pages the caller can read', async () => {
    const { f, call, manager, search } = await start();
    const listed = data(await call('wiki_list_pages'));
    expect(listed.pages.map((page: any) => page.name)).toEqual(['Home', 'Guide', 'private/reader/notes/Mine']);

    const first = data(await call('wiki_list_pages', { limit: 1 }));
    expect(first.pages.map((page: any) => page.name)).toEqual(['Home']);
    expect(first.nextOffset).toBe(1);
    expect(data(await call('wiki_list_pages', { limit: 1, offset: 2 })).nextOffset).toBeUndefined();

    const read = data(await call('wiki_read_page', { page: 'private/reader/notes/Mine' }));
    expect(read).toMatchObject({ title: 'Mine', content: 'My wiki notes.' });
    expect(JSON.stringify(read)).not.toContain('/internal/path');
    expect(manager.readPage.mock.calls[0][1]).toMatchObject({
      username: 'reader', viaToken: { scopes: ['page-read'], clientId: f.clientId }
    });

    const found = data(await call('wiki_search_pages', { query: 'wiki' }));
    expect(found.results.map((hit: any) => hit.name)).toEqual(['Home', 'Guide', 'private/reader/notes/Mine']);
    expect(found.results[0].excerpt).toBe('Welcome to the wiki.');
    expect(JSON.stringify(found)).not.toContain('unfiltered index excerpt');
    expect(search.searchWithContext.mock.calls[0][0].userContext).toBe(manager.readPage.mock.calls[1][1]);

    const resource = await f.rpc('resources/read', { uri: wikiPageUri('Home') });
    expect(JSON.parse(resource.result.contents[0].text)).toMatchObject({ title: 'Home', content: 'Welcome to the wiki.' });
    const index = await f.rpc('resources/read', { uri: 'ngdpbase-wiki://pages' });
    expect(JSON.parse(index.result.contents[0].text).pages).toHaveLength(3);
    expect(JSON.stringify(index)).not.toContain('Secret');
    expect((await f.rpc('resources/templates/list')).result.resourceTemplates.map((t: any) => t.name)).toEqual(['wiki_page']);
  });

  test("refuses another person's private page as if it did not exist", async () => {
    const { f, call } = await start();
    const secret = 'private/other/notes/Secret';
    const denied = await call('wiki_read_page', { page: secret });
    const missing = await call('wiki_read_page', { page: 'No such page' });
    expect(denied.result.isError).toBe(true);
    expect(denied.result).toEqual(missing.result);

    const resource = await f.rpc('resources/read', { uri: wikiPageUri(secret) });
    expect(resource.error).toBeDefined();
    expect(JSON.stringify(resource)).not.toContain('Secret wiki content');
    expect((await f.rpc('resources/read', { uri: 'ngdpbase-wiki://page/%E0%A4%A' })).error).toBeDefined();

    const all = JSON.stringify([
      await call('wiki_list_pages'),
      await call('wiki_search_pages', { query: 'wiki' }),
      denied
    ]);
    expect(all).not.toContain('Secret');
    expect((await call('wiki_read_page', { page: 'Home', username: 'other' })).result.isError).toBe(true);
  });

  test('enforces the page-read scope and live permission on tools and resources', async () => {
    const { f, call, manager } = await start(['page-read', 'phr-read']);
    f.auth.scopes = ['phr-read'];
    expect((await f.rpc('tools/list')).result.tools).toEqual([]);
    expect((await f.rpc('resources/list')).result.resources).toEqual([]);
    expect((await f.rpc('resources/templates/list')).result.resourceTemplates).toEqual([]);
    expect((await call('wiki_read_page', { page: 'Home' })).error).toBeDefined();
    expect((await f.rpc('resources/read', { uri: wikiPageUri('Home') })).error).toBeDefined();

    f.auth.scopes = ['page-read', 'phr-read'];
    f.state.denied.add('page-read');
    // The endpoint is still open to phr-read, but the wiki entries are not.
    expect((await call('wiki_read_page', { page: 'Home' })).error).toBeDefined();
    expect((await f.rpc('resources/read', { uri: wikiPageUri('Home') })).error).toBeDefined();
    expect(manager.readPage).not.toHaveBeenCalled();
  });

  test('does not register wiki entries when the site accepts only other scopes', async () => {
    const { f } = await start(['phr-read']);
    expect((await f.rpc('tools/list')).result.tools).toEqual([]);
    expect((await f.rpc('resources/list')).result.resources).toEqual([]);
  });

  test('rejects invalid arguments', async () => {
    const { call } = await start();
    expect((await call('wiki_list_pages', { limit: 1000 })).result.isError).toBe(true);
    expect((await call('wiki_read_page', {})).result.isError).toBe(true);
    expect((await call('wiki_search_pages', { query: '   ' })).result.isError).toBe(true);
  });
});


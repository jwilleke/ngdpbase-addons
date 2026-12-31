/**
 * Read-only ngdpbase wiki tools and resources. Every read uses the verified
 * caller and core's page-read door.
 */
import type { ActorContext, WikiEngine } from '@jwilleke/ngdpbase-types';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type McpRegistry from './McpRegistry.js';
import type { McpContext } from './McpRegistry.js';

interface Pages {
  listPagesFor(subject: ActorContext, action?: string): Promise<string[]>;
  listOwnVaults(ctx: ActorContext): Promise<Array<{ pages: Array<{ name: string }> }>>;
  mayShowPage(identifier: string, ctx: ActorContext): Promise<boolean>;
  readPage(identifier: string, ctx: ActorContext): Promise<
    | { ok: true; name: string; value: { title: string; uuid: string; content: string; metadata: { lastModified?: string } } }
    | { ok: false; refusal: string }
  >;
}

interface Search {
  searchWithContext(
    context: { userContext: { username?: string; [key: string]: unknown } },
    query: string,
    options?: { maxResults?: number }
  ): Promise<Array<{ name: string; score: number }>>;
}

export const WIKI_PAGE_PREFIX = 'ngdpbase-wiki://page/';
export const WIKI_PAGE_TEMPLATE = 'ngdpbase-wiki://page/{+page}';
export const WIKI_PAGES_URI = 'ngdpbase-wiki://pages';

const SCOPES = ['page-read'] as const;
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const NOT_FOUND = 'Page not found or not readable.';

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });

export function wikiPageUri(name: string): string {
  return WIKI_PAGE_PREFIX + encodeURIComponent(name);
}

export function registerWikiReads(engine: WikiEngine, registry: McpRegistry): void {
  const pages = (): Pages => {
    const manager = engine.getManager<Pages>('PageManager');
    if (!manager) throw new Error('[mcp] PageManager is not available');
    return manager;
  };

  async function list(context: McpContext, offset: number, limit: number) {
    const manager = pages();
    const shared = await manager.listPagesFor(context.actor, 'view');
    const vaults = await manager.listOwnVaults(context.actor);
    const names = [...new Set([...shared, ...vaults.flatMap((vault) => vault.pages.map((page) => page.name))])];
    const slice = names.slice(offset, offset + limit);
    const result: Array<{ name: string; uri: string }> = [];
    for (const name of slice) {
      if (await manager.mayShowPage(name, context.actor)) result.push({ name, uri: wikiPageUri(name) });
    }
    return {
      pages: result,
      total: names.length,
      ...(offset + limit < names.length ? { nextOffset: offset + limit } : {})
    };
  }

  async function read(context: McpContext, identifier: string) {
    if (!identifier.trim()) return null;
    const page = await pages().readPage(identifier, context.actor);
    if (!page.ok) return null;
    return {
      name: page.name,
      title: page.value.title,
      uuid: page.value.uuid,
      uri: wikiPageUri(page.name),
      lastModified: page.value.metadata?.lastModified ?? null,
      content: page.value.content
    };
  }

  const base = { owner: 'core', scopes: SCOPES, annotations: ANNOTATIONS };

  registry.registerTool({
    ...base,
    name: 'wiki_list_pages',
    title: 'List wiki pages',
    description: 'List the wiki pages the signed-in person can read.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 }
      },
      additionalProperties: false
    },
    handler: async (args, context) => json(await list(context, (args.offset as number | undefined) ?? 0, (args.limit as number | undefined) ?? 50))
  });

  registry.registerTool({
    ...base,
    name: 'wiki_read_page',
    title: 'Read a wiki page',
    description: 'Read the source of one wiki page by its name, title, slug or UUID.',
    inputSchema: {
      type: 'object',
      properties: { page: { type: 'string', minLength: 1, maxLength: 1000 } },
      required: ['page'],
      additionalProperties: false
    },
    handler: async (args, context) => {
      const page = await read(context, String(args.page));
      return page ? json(page) : failure(NOT_FOUND);
    }
  });

  registry.registerTool({
    ...base,
    name: 'wiki_search_pages',
    title: 'Search wiki pages',
    description: 'Search the wiki pages the signed-in person can read.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
      },
      required: ['query'],
      additionalProperties: false
    },
    handler: async (args, context) => {
      const query = String(args.query).trim();
      if (!query) return failure('The search query is empty.');
      const search = engine.getManager<Search>('SearchManager');
      if (!search) throw new Error('[mcp] SearchManager is not available');
      const limit = (args.limit as number | undefined) ?? 20;
      const hits = await search.searchWithContext(
        { userContext: context.actor as unknown as { username?: string; [key: string]: unknown } },
        query,
        { maxResults: limit }
      );
      const manager = pages();
      const results: Array<{ name: string; title: string; uri: string; excerpt: string; score: number }> = [];
      for (const hit of hits) {
        if (results.length >= limit) break;
        const page = await manager.readPage(hit.name, context.actor);
        if (!page.ok) continue;
        const content = page.value.content;
        const at = content.toLowerCase().indexOf(query.toLowerCase());
        const start = at < 0 ? 0 : Math.max(0, at - 80);
        results.push({
          name: page.name,
          title: page.value.title,
          uri: wikiPageUri(page.name),
          excerpt: content.slice(start, start + 240),
          score: hit.score
        });
      }
      return json({ results });
    }
  });

  registry.registerResource({
    owner: 'core',
    name: 'wiki_pages',
    uri: WIKI_PAGES_URI,
    title: 'Wiki pages',
    description: 'The first 100 wiki pages the signed-in person can read.',
    scopes: SCOPES,
    mimeType: 'application/json',
    handler: async (uri, context) => ({
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(await list(context, 0, 100)) }]
    })
  });

  registry.registerResourceTemplate({
    owner: 'core',
    name: 'wiki_page',
    uriPrefix: WIKI_PAGE_PREFIX,
    uriTemplate: WIKI_PAGE_TEMPLATE,
    title: 'Wiki page',
    mimeType: 'application/json',
    scopes: SCOPES,
    handler: async (uri, context) => {
      let identifier: string;
      try {
        identifier = decodeURIComponent(uri.slice(WIKI_PAGE_PREFIX.length));
      } catch {
        throw new McpError(ErrorCode.InvalidParams, NOT_FOUND);
      }
      const page = await read(context, identifier);
      if (!page) throw new McpError(ErrorCode.InvalidParams, NOT_FOUND);
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(page) }] };
    }
  });
}


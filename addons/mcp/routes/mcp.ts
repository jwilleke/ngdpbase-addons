import type { Request, Response, Router } from 'express';
import type { AddonHost, WikiEngine } from '@jwilleke/ngdpbase-types';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema,
  McpError, ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import type { ResourceTemplate } from '@modelcontextprotocol/sdk/types.js';
import type McpRegistry from '../managers/McpRegistry.js';
import type { McpContext } from '../managers/McpRegistry.js';

export const MCP_PATH = '/api/mcp/mcp';

export interface McpRoutes {
  router: Router;
  close(): Promise<void>;
}

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

export default function mcpRoutes(
  engine: WikiEngine, host: AddonHost, registry: McpRegistry, scopes: readonly string[], version: string
): McpRoutes {
  const router = engine.createRouter({ caseSensitive: true, strict: true });
  const active = new Set<Server>();
  let closed = false;

  function createServer(req: Request, context: McpContext): Server {
    const server = new Server(
      { name: 'ngdpbase-mcp', version },
      { capabilities: { tools: {}, resources: {}, prompts: {} } }
    );

    async function invoke<T>(run: () => T | Promise<T>): Promise<T> {
      try {
        if (closed) throw new McpError(ErrorCode.InternalError, 'The MCP server is shut down');
        return await run();
      } catch (err) {
        if (err instanceof McpError) throw err;
        throw new McpError(ErrorCode.InternalError, host.plainRouteError(req, err, 'The MCP request failed. Try again later.'));
      }
    }

    async function permitted<T extends { scopes: readonly string[]; owner: string; name: string }>(
      entry: T | undefined, kind: string, name: string
    ): Promise<T> {
      if (!entry) throw new McpError(ErrorCode.InvalidParams, `Unknown ${kind} '${name}'`);
      if (!(await registry.allowed(entry, context))) {
        throw new McpError(ErrorCode.InvalidParams, `Access denied to ${kind} '${name}'`);
      }
      return entry;
    }

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await registry.listTools(context) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => invoke(async () => {
      const tool = await permitted(registry.getTool(request.params.name), 'tool', request.params.name);
      const args = request.params.arguments ?? {};
      const invalid = registry.validateTool(tool.name, args);
      if (invalid !== null) {
        return { isError: true, content: [{ type: 'text' as const, text: `Invalid arguments for tool '${tool.name}': ${invalid}` }] };
      }
      try {
        return await tool.handler(args, context);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: host.plainRouteError(req, err, 'The tool failed. Try again later.') }]
        };
      }
    }));

    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: await registry.listResources(context) }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
      const resourceTemplates: ResourceTemplate[] = [];
      for (const template of registry.listResourceTemplateEntries()) {
        if (await registry.allowed(template, context)) {
          resourceTemplates.push({
            name: template.name,
            uriTemplate: template.uriTemplate,
            ...(template.title !== undefined ? { title: template.title } : {}),
            ...(template.description !== undefined ? { description: template.description } : {}),
            ...(template.mimeType !== undefined ? { mimeType: template.mimeType } : {})
          });
        }
      }
      return { resourceTemplates };
    });
    server.setRequestHandler(ReadResourceRequestSchema, (request) => invoke(async () => {
      const resource = await permitted(registry.getResource(request.params.uri), 'resource', request.params.uri);
      return await resource.handler(resource.uri, context);
    }));

    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: await registry.listPrompts(context) }));
    server.setRequestHandler(GetPromptRequestSchema, (request) => invoke(async () => {
      const prompt = await permitted(registry.getPrompt(request.params.name), 'prompt', request.params.name);
      const args = request.params.arguments ?? {};
      for (const arg of prompt.arguments ?? []) {
        if (arg.required && !Object.hasOwn(args, arg.name)) {
          throw new McpError(ErrorCode.InvalidParams, `Missing argument '${arg.name}' for prompt '${prompt.name}'`);
        }
      }
      return await prompt.handler(args, context);
    }));
    return server;
  }

  async function handle(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (closed) {
      rpcError(res, 503, ErrorCode.InternalError, 'The MCP server is shut down');
      return;
    }
    try {
      const base = engine.getManager<{ getBaseURL(): string }>('ConfigurationManager')?.getBaseURL();
      if (!base) throw new Error('The base URL is not known');
      const site = base.replace(/\/+$/, '');
      const challenge = `Bearer resource_metadata="${site}/.well-known/oauth-protected-resource${MCP_PATH}"`;

      // MCP requires servers to refuse a browser Origin that is not the site's own.
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== new URL(base).origin) {
        rpcError(res, 403, ErrorCode.InvalidRequest, 'Origin not allowed');
        return;
      }

      // Core checks the audience-bound OAuth token first. Fail closed here too.
      const ctx = host.ApiContext.from(req, engine);
      const token = ctx.viaToken;
      if (!ctx.subject || !token?.clientId || token.audience !== `${site}${MCP_PATH}`) {
        res.setHeader('WWW-Authenticate', challenge);
        rpcError(res, 401, ErrorCode.InvalidRequest, 'This endpoint needs an OAuth access token issued for it');
        return;
      }
      let allowed = false;
      for (const scope of scopes) {
        if (token.scopes.includes(scope) && await ctx.hasPermission(scope)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        rpcError(res, 403, ErrorCode.InvalidRequest, 'Insufficient permission for the MCP endpoint');
        return;
      }

      // Stateless Streamable HTTP: POST carries requests and notifications. The MCP
      // transport specification lets a server answer GET and DELETE with 405 when it
      // offers no standalone SSE stream and keeps no sessions.
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        rpcError(res, 405, ErrorCode.InvalidRequest, 'Method not allowed');
        return;
      }

      const context: McpContext = { ctx, actor: ctx.subject, clientId: token.clientId };
      const server = createServer(req, context);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      active.add(server);
      const cleanup = async (): Promise<void> => {
        if (!active.delete(server)) return;
        await server.close();
      };
      res.once('close', () => {
        void cleanup().catch((err: unknown) => host.logger.error('[mcp] Failed to close a request', err));
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        await cleanup();
        throw err;
      }
    } catch (err) {
      const message = host.plainRouteError(req, err, 'The MCP request failed. Try again later.');
      if (!res.headersSent) rpcError(res, 500, ErrorCode.InternalError, message);
      else res.end();
    }
  }

  router.all('/', (req, res) => handle(req, res));

  return {
    router,
    async close() {
      closed = true;
      await Promise.all([...active].map(async (server) => {
        active.delete(server);
        await server.close();
      }));
    }
  };
}

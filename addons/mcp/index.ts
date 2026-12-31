/**
 * Shared remote MCP add-on for ngdpbase
 * (https://github.com/jwilleke/ngdpbase-addons/issues/97).
 *
 *   ngdpbase.addons.mcp.enabled — off unless the site sets it to true
 *   ngdpbase.addons.mcp.scopes  — the OAuth scopes the endpoint accepts (default: page-read)
 */
import type { AddonHost, WikiEngine } from '@jwilleke/ngdpbase-types';
import McpRegistry from './managers/McpRegistry.js';
import mcpRoutes, { MCP_PATH, type McpRoutes } from './routes/mcp.js';
import { registerWikiReads } from './managers/WikiMcp.js';

export { default as McpRegistry } from './managers/McpRegistry.js';
export type { McpContext, McpTool, McpResource, McpPrompt } from './managers/McpRegistry.js';

const VERSION = '0.2.0';
let registry: McpRegistry | null = null;
let routes: McpRoutes | null = null;

const McpAddon = {
  name: 'mcp',
  version: VERSION,
  description: 'A shared remote MCP server over Streamable HTTP',
  author: 'jwilleke',
  dependencies: [] as string[],

  async register(engine: WikiEngine, config: Record<string, unknown>, host: AddonHost): Promise<void> {
    // Core calls register() only for enabled add-ons. Refuse here as well otherwise.
    if (config?.enabled !== true) return;
    if (registry) throw new Error('[mcp] The add-on is already registered');

    const existing = engine.getManager('McpRegistry');
    if (existing) throw new Error('[mcp] McpRegistry is already registered');
    if (!engine.app) throw new Error('[mcp] The engine has no HTTP application');

    const configured = config.scopes === undefined ? ['page-read'] : config.scopes;
    if (!Array.isArray(configured) || configured.length === 0 ||
        configured.some((scope) => typeof scope !== 'string' || scope.length === 0 || /\s/.test(scope))) {
      throw new Error('[mcp] ngdpbase.addons.mcp.scopes must be a non-empty list of scope names');
    }
    const scopes = [...new Set(configured as string[])];

    // Declared first: nothing is served if core refuses the declaration.
    host.declareProtectedResource({ path: MCP_PATH, scopes });
    const next = new McpRegistry(scopes);
    // A site that accepts only other contributors' scopes does not expose the wiki.
    if (scopes.includes('page-read')) registerWikiReads(engine, next);
    const nextRoutes = mcpRoutes(engine, host, next, scopes, VERSION);
    engine.registerManager('McpRegistry', next);
    engine.app.use(MCP_PATH, nextRoutes.router);
    registry = next;
    routes = nextRoutes;
  },

  async status(): Promise<{ healthy: boolean; message: string }> {
    return registry
      ? { healthy: true, message: `Serving MCP at ${MCP_PATH}` }
      : { healthy: false, message: 'not loaded' };
  },

  async shutdown(): Promise<void> {
    const closing = routes;
    registry?.close();
    registry = null;
    routes = null;
    await closing?.close();
  }
};

export default McpAddon;

# mcp

A shared remote [Model Context Protocol](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) server for ngdpbase. Enabled add-ons contribute read-only tools, resources and prompts to one Streamable HTTP endpoint, protected by OAuth 2.1. See [epic #97](https://github.com/jwilleke/ngdpbase-addons/issues/97).

This add-on requires ngdpbase 5.56.0 or later. It includes read-only tools and resources for the wiki itself, described below.

## Enable it

The add-on is off unless the site enables it. Add this repository's `addons/` directory to `ngdpbase.managers.addons-manager.addons-path`, and set the following in the site's `data/config/app-custom-config.json`, then restart:

```json
{
  "ngdpbase.addons.mcp.enabled": true,
  "oidc-auth-server.enabled": true
}
```

When the add-on is not enabled, core does not load it: it declares no protected resource, mounts no route and registers no manager.

For a local drop-in checkout, run `npm ci` and `npm run build` in `addons/mcp`. The MCP SDK is bundled when the add-on is packaged for installation, because ngdpbase does not install an add-on's dependencies at run time.

## Endpoint

The endpoint is `/api/mcp/mcp`. Core requires an OAuth access token issued for this endpoint.

- Without a valid token, core answers 401 with a `WWW-Authenticate` challenge naming `/.well-known/oauth-protected-resource/api/mcp/mcp` (RFC 9728).
- `POST` sends MCP requests and notifications. The transport is stateless: each request is authenticated on its own, and the server keeps no sessions.
- `GET` and `DELETE` answer 405, as the Streamable HTTP specification allows, because the server offers no standalone server-to-client event stream and no sessions to end.
- A request with an `Origin` header other than the site's own origin is refused.

`ngdpbase.addons.mcp.scopes` lists the OAuth scopes the endpoint accepts. It defaults to `["page-read"]`. Core declares these scopes when `mcp` loads, before its contributors, so a site whose contributors need other scopes lists all of them here:

```json
{
  "ngdpbase.addons.mcp.scopes": ["page-read", "phr-read"]
}
```

## Read the wiki

When the endpoint accepts `page-read`, the add-on registers these read-only entries under the owner `core`. Each requires `page-read`:

| Entry | What it returns |
| --- | --- |
| `wiki_list_pages` | The names of pages the signed-in person can read, including their own unlocked vault pages, with `limit` and `offset`. |
| `wiki_read_page` | The source of one page, given as `page` (a name, title, slug or UUID). |
| `wiki_search_pages` | Pages matching `query` that the signed-in person can read, with a short excerpt. |
| Resource `ngdpbase-wiki://pages` | The first 100 readable pages. |
| Resources `ngdpbase-wiki://page/{+page}` | One readable page. Use the `uri` returned by the tools above. |

A page that does not exist and a page the person cannot read give the same refusal. If a site configures `ngdpbase.addons.mcp.scopes` without `page-read`, none of these entries are registered.

## Contribute tools, resources and prompts

A contributing add-on lists `mcp` in its module's `optionalDependencies`. Core then loads `mcp` first when both are enabled. When `mcp` is disabled or absent, the contributor still loads, and `McpRegistry` is absent.

```typescript
export default {
  name: 'alpha',
  version: '0.1.0',
  optionalDependencies: ['mcp'],
  async register(engine) {
    const mcp = engine.getManager('McpRegistry');
    if (!mcp) return;

    mcp.registerTool({
      owner: 'alpha',
      name: 'alpha_summary',
      description: 'Read a summary',
      scopes: ['page-read'],
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, context) => {
        // Read through core managers with context.ctx, applying the caller's permissions.
        return { content: [{ type: 'text', text: 'Summary' }] };
      }
    });

    mcp.registerResource({
      owner: 'alpha',
      name: 'alpha_page',
      uri: 'alpha://page',
      scopes: ['page-read'],
      mimeType: 'text/plain',
      handler: async (uri, context) => ({ contents: [{ uri, text: 'Page' }] })
    });

    mcp.registerPrompt({
      owner: 'alpha',
      name: 'alpha_prompt',
      scopes: ['page-read'],
      arguments: [{ name: 'topic', required: true }],
      handler: async (args, context) => ({
        messages: [{ role: 'user', content: { type: 'text', text: `Summarize ${args.topic}` } }]
      })
    });
  }
};
```

Every entry names its `owner` slug and at least one required scope, each of which must be accepted by the endpoint. An entry is listed and callable only when the token holds every one of its scopes and the person still has those permissions. Tool arguments are checked against the tool's JSON Schema.

Tool names, resource names and prompt names must each be unique across contributors; resource URIs must also be unique. A duplicate is refused with an error naming the existing owner, and the original entry stays.

Each handler receives the request's original `context.ctx` (`ApiContext`), `context.actor` and the verified OAuth `context.clientId`. The registry gives handlers neither the request nor its bearer token. Contributors remain responsible for their own consent checks, per-record access and audit receipts. To return a refusal meant for the caller, a tool handler returns `{ isError: true, content: [...] }`; an unexpected exception is logged and the caller gets a generic error.

Register read-only tools only. A tool marked as non-read-only or destructive is refused. The types are in [managers/McpRegistry.ts](managers/McpRegistry.ts).

## Tests

```bash
cd addons/mcp
npm ci
npm test
```

The tests in `__tests__/core.test.ts` use ngdpbase core's own add-on loader, OAuth middleware and metadata route. They run when a built `ngdpbase` checkout is beside this repository, or when `NGDPBASE_CORE_DIR` names one:

```bash
NGDPBASE_CORE_DIR=/path/to/ngdpbase npm test
```

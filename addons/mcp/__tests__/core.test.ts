/**
 * Integration with a built ngdpbase core checkout: set NGDPBASE_CORE_DIR, or keep a built
 * ngdpbase beside this repository. The standalone tests in mcp.test.ts need no core checkout.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import McpAddon, { type McpRegistry } from '../index.js';
import { PATH, makeEngine } from './fixture.js';

const candidates = process.env.NGDPBASE_CORE_DIR
  ? [path.resolve(process.env.NGDPBASE_CORE_DIR)]
  : [
    '../../../../ngdpbase', // <parent>/<repo>/addons/mcp/__tests__
    '../../../../../../ngdpbase' // <parent>/<repo>/.worktrees/<n>/addons/mcp/__tests__
  ].map((relative) => fileURLToPath(new URL(relative, import.meta.url)));
const coreDir = candidates.find((dir) => existsSync(path.join(dir, 'dist/src/managers/AddonsManager.js')));
const core = async (name: string): Promise<any> =>
  await import(/* @vite-ignore */ pathToFileURL(path.join(coreDir!, 'dist/src', `${name}.js`)).href);

const BASE = 'http://127.0.0.1:3000';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe.runIf(Boolean(coreDir) || Boolean(process.env.NGDPBASE_CORE_DIR))('mcp with ngdpbase core', () => {
  async function start(enabled: boolean, contributor = true) {
    const resources = await core('security/protectedResources');
    resources.resetProtectedResources();
    const dir = mkdtempSync(path.join(tmpdir(), 'ngdpbase-mcp-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => resources.resetProtectedResources());
    const f = makeEngine();
    const token = randomUUID();
    const otherToken = randomUUID();
    const clientId = randomUUID();
    const config: Record<string, unknown> = {
      'oidc-auth-server.enabled': true,
      'ngdpbase.permissions.definitions': { 'page-read': {} },
      ...(enabled ? { 'ngdpbase.addons.mcp.enabled': true } : {}),
      ...(contributor ? { 'ngdpbase.addons.alpha.enabled': true } : {})
    };
    f.managers.set('ConfigurationManager', {
      getProperty: (key: string, fallback?: unknown) => key in config ? config[key] : fallback,
      getAllProperties: () => ({ ...config }),
      getCustomProperties: () => ({ ...config }),
      isBaseUrlExplicit: () => true,
      getBaseURL: () => BASE,
      getInstanceDataFolder: () => dir
    });
    f.managers.set('AuthManager', {
      getProviders: () => [{ id: 'oidc-bearer', acceptsBearer: true }],
      authenticate: async (_id: string, creds: { token?: string; audience?: string }) => {
        const audience = creds.token === token ? `${BASE}${PATH}` : creds.token === otherToken ? `${BASE}/api` : null;
        if (!audience || audience !== creds.audience) return { success: false };
        return {
          success: true, username: 'reader',
          viaToken: { id: randomUUID(), name: 'test', scopes: ['page-read'], clientId, audience, aal: 2 }
        };
      },
      aalCapFor: async () => 3,
      rolesAtSignIn: (roles: string[]) => ({ kept: roles, steppedDown: [] })
    });

    const order: string[] = [];
    let contributorLoaded = false;
    const alpha = {
      name: 'alpha',
      version: '0.1.0',
      optionalDependencies: ['mcp'],
      async register(engine: typeof f.engine) {
        order.push('alpha');
        contributorLoaded = true;
        const registry = engine.getManager<McpRegistry>('McpRegistry');
        registry?.registerTool({
          owner: 'alpha', name: 'alpha_read', scopes: ['page-read'],
          handler: (_args, context) => ({ content: [{ type: 'text', text: context.clientId }] })
        });
      }
    };
    const mcp = {
      ...McpAddon,
      async register(...args: Parameters<typeof McpAddon.register>) {
        order.push('mcp');
        await McpAddon.register(...args);
      }
    };

    const { bearerAuth } = await core('middleware/bearerAuth');
    const express = (await import('express')).default;
    f.app.use(express.json());
    f.app.use(bearerAuth(f.engine, {
      subjectFor: async (username: string) => ({ username, roles: ['reader'], isAuthenticated: true })
    }));

    const AddonsManager = (await core('managers/AddonsManager')).default;
    const loader = new AddonsManager(f.engine);
    // The contributor is discovered first, as alphabetical order would put it.
    if (contributor) {
      loader.addons.set('alpha', {
        path: path.join(dir, 'alpha'), module: alpha, enabled: true, loaded: false,
        error: null, manifest: { slug: 'alpha' }, incompatible: null
      });
    }
    loader.addons.set('mcp', {
      path: path.join(dir, 'mcp'), module: mcp, enabled: loader.isEnabled('mcp'), loaded: false,
      error: null, manifest: { slug: 'mcp' }, incompatible: null
    });
    cleanups.push(() => McpAddon.shutdown());
    await loader.loadAddons();
    resources.sealProtectedResources();

    const OidcManager = (await core('managers/OidcManager')).default;
    const oidc = new OidcManager(f.engine);
    await oidc.initialize();
    oidc.start({ trustProxy: false });
    const { registerOidcRoutes } = await core('routes/OidcRoutes');
    registerOidcRoutes(f.app, { oidc, templateData: async () => ({}), permit: async () => true });

    const server = f.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (method: string, params: Record<string, unknown> = {}, bearer?: string) =>
      fetch(`${origin}${PATH}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
    return {
      f, loader, order, resources, origin, token, otherToken, clientId, post,
      contributorLoaded: () => contributorLoaded
    };
  }

  function errors(loader: any) {
    return [...loader.addons.entries()].map(([name, entry]: [string, any]) => ({ name, error: entry.error, loaded: entry.loaded }));
  }

  test('loads mcp before a contributor, protects the endpoint and serves its metadata', async () => {
    const s = await start(true);
    expect(errors(s.loader)).toEqual([
      { name: 'alpha', error: null, loaded: true },
      { name: 'mcp', error: null, loaded: true }
    ]);
    expect(s.order).toEqual(['mcp', 'alpha']);

    const anonymous = await s.post('tools/list');
    expect(anonymous.status).toBe(401);
    const metadataUrl = `${BASE}/.well-known/oauth-protected-resource${PATH}`;
    expect(anonymous.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${metadataUrl}"`);
    const metadata = await fetch(`${s.origin}${new URL(metadataUrl).pathname}`);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: `${BASE}${PATH}`,
      authorization_servers: [`${BASE}/oidc`],
      scopes_supported: ['page-read']
    });

    expect((await s.post('tools/list', {}, s.otherToken)).status).toBe(401);
    const list = await (await s.post('tools/list', {}, s.token)).json();
    expect(list.result.tools.map((tool: any) => tool.name)).toEqual(['wiki_list_pages', 'wiki_read_page', 'wiki_search_pages', 'alpha_read']);
    const call = await (await s.post('tools/call', { name: 'alpha_read', arguments: {} }, s.token)).json();
    expect(call.result.content).toEqual([{ type: 'text', text: s.clientId }]);
  });

  test('loads the contributor normally when mcp is disabled by default', async () => {
    const s = await start(false);
    expect(errors(s.loader)).toEqual([
      { name: 'alpha', error: null, loaded: true },
      { name: 'mcp', error: null, loaded: false }
    ]);
    expect(s.order).toEqual(['alpha']);
    expect(s.contributorLoaded()).toBe(true);
    expect(s.f.managers.has('McpRegistry')).toBe(false);
    expect(s.f.mounts).toEqual([]);
    expect(s.resources.protectedResources()).toEqual([]);
    expect((await s.post('tools/list')).status).toBe(404);
    expect((await fetch(`${s.origin}/.well-known/oauth-protected-resource${PATH}`)).status).toBe(404);
  });
});

/**
 * Full OAuth 2.1 authorization-code flow with PKCE against ngdpbase core's real provider.
 * Only the browser session and the account/policy stores are stand-ins.
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import McpAddon, { type McpRegistry } from '../index.js';
import { PATH, makeEngine } from './fixture.js';

const candidates = process.env.NGDPBASE_CORE_DIR
  ? [path.resolve(process.env.NGDPBASE_CORE_DIR)]
  : ['../../../../ngdpbase', '../../../../../../ngdpbase']
    .map((relative) => fileURLToPath(new URL(relative, import.meta.url)));
const coreDir = candidates.find((dir) => existsSync(path.join(dir, 'dist/src/managers/AddonsManager.js')));
async function core(name: string): Promise<any> {
  return await import(/* @vite-ignore */ pathToFileURL(path.join(coreDir!, 'dist/src', name + '.js')).href);
}

const BASE = 'http://localhost:3000';
const REDIRECT = 'https://app.example.com/cb';
const ENV_NAMES = ['OIDC_AUTH_SERVER_JWKS', 'OIDC_AUTH_SERVER_COOKIE_KEYS'];
const cleanups: Array<() => Promise<void> | void> = [];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV_NAMES) { saved[name] = process.env[name]; delete process.env[name]; }
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

describe.runIf(Boolean(coreDir) || Boolean(process.env.NGDPBASE_CORE_DIR))('mcp OAuth 2.1 end to end', () => {
  async function start() {
    const resources = await core('security/protectedResources');
    resources.resetProtectedResources();
    const dir = mkdtempSync(path.join(tmpdir(), 'ngdpbase-mcp-oauth-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cleanups.push(() => resources.resetProtectedResources());
    const f = makeEngine();
    const config: Record<string, unknown> = {
      'oidc-auth-server.enabled': true,
      'ngdpbase.permissions.definitions': { 'page-read': {} },
      'ngdpbase.addons.mcp.enabled': true,
      'ngdpbase.addons.alpha.enabled': true,
      'oidc-auth-server.clients': [{
        client_id: 'app', client_name: 'Test MCP client', token_endpoint_auth_method: 'none',
        redirect_uris: [REDIRECT], grant_types: ['authorization_code'], response_types: ['code']
      }]
    };
    f.managers.set('ConfigurationManager', {
      getProperty: (key: string, fallback?: unknown) => key in config ? config[key] : fallback,
      getAllProperties: () => ({ ...config }),
      getCustomProperties: () => ({ ...config }),
      isBaseUrlExplicit: () => true,
      getBaseURL: () => BASE,
      getInstanceDataFolder: () => dir
    });
    f.managers.set('UserManager', {
      getUser: async (username: string) => username === 'reader'
        ? { username: 'reader', displayName: 'Reader', isActive: true } : undefined
    });
    f.managers.set('AuditManager', { logAuditEvent: async () => 'audit' });

    const { OidcBearerAuthProvider } = await core('providers/OidcBearerAuthProvider');
    const provider = new OidcBearerAuthProvider(f.engine);
    f.managers.set('AuthManager', {
      getProviders: () => [provider],
      authenticate: async (_id: string, credentials: { token?: string; audience?: string }) => {
        const verified = await provider.verify(credentials);
        return verified ? { success: true, ...verified } : { success: false };
      },
      liveProxyGrant: () => null,
      aalCapFor: async () => 3,
      rolesAtSignIn: (roles: string[]) => ({ kept: roles, steppedDown: [] })
    });

    const alpha = {
      name: 'alpha', version: '0.1.0', optionalDependencies: ['mcp'],
      async register(engine: typeof f.engine) {
        engine.getManager<McpRegistry>('McpRegistry')?.registerTool({
          owner: 'alpha', name: 'alpha_read', scopes: ['page-read'],
          handler: (_args, context) => ({ content: [{ type: 'text', text: 'alpha:' + context.clientId }] })
        });
      }
    };

    const OidcManager = (await core('managers/OidcManager')).default;
    const oidc = new OidcManager(f.engine);
    f.managers.set('OidcManager', oidc);

    let providerHandler: any;
    f.app.use('/oidc', (req: Request, res: Response, next: NextFunction) => {
      if (req.url.startsWith('/interaction/')) { next(); return; }
      void providerHandler(req, res);
    });
    const { bearerAuth } = await core('middleware/bearerAuth');
    f.app.use(express.json());
    f.app.use(express.urlencoded({ extended: false }));
    f.app.use(bearerAuth(f.engine, {
      subjectFor: async (username: string) => ({ username, roles: ['reader'], isAuthenticated: true })
    }));

    const AddonsManager = (await core('managers/AddonsManager')).default;
    const loader = new AddonsManager(f.engine);
    for (const [name, module] of [['alpha', alpha], ['mcp', McpAddon]] as const) {
      loader.addons.set(name, {
        path: path.join(dir, name), module, enabled: loader.isEnabled(name), loaded: false,
        error: null, manifest: { slug: name }, incompatible: null
      });
    }
    cleanups.push(() => McpAddon.shutdown());
    await loader.loadAddons();
    resources.sealProtectedResources();
    expect([...loader.addons.entries()].map(([name, entry]: any) => ({ name, error: entry.error, loaded: entry.loaded })))
      .toEqual([{ name: 'alpha', error: null, loaded: true }, { name: 'mcp', error: null, loaded: true }]);

    await oidc.initialize();
    cleanups.push(() => oidc.shutdown());
    providerHandler = oidc.start({ trustProxy: false });
    expect(providerHandler).toBeTruthy();

    f.app.use('/oidc/interaction', (req: Request, _res: Response, next: NextFunction) => {
      (req as any).session = {
        username: 'reader',
        signIn: { provider: 'passkey', factors: [], amr: ['hwk', 'user'], aal: 2, acr: 'phr', mfa: false, at: new Date().toISOString() }
      };
      (req as any).userContext = { username: 'reader', roles: ['reader'], isAuthenticated: true };
      next();
    });
    const views = path.join(dir, 'views');
    mkdirSync(views);
    for (const view of ['oidc-consent', 'error']) writeFileSync(path.join(views, view + '.ejs'), '');
    f.app.engine('ejs', (_file: string, locals: Record<string, unknown>, cb: (e: Error | null, s?: string) => void) =>
      cb(null, JSON.stringify({ uid: locals.uid, message: locals.message })));
    f.app.set('view engine', 'ejs');
    f.app.set('views', views);
    const { registerOidcRoutes } = await core('routes/OidcRoutes');
    registerOidcRoutes(f.app, { oidc, templateData: async () => ({ csrfToken: 'test-csrf' }), permit: async () => true });

    const server = f.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

    const cookies = new Map<string, string>();
    async function browser(url: string, form?: Record<string, string>, cookieJar = true): Promise<globalThis.Response> {
      const target = new URL(url, BASE);
      const headers: Record<string, string> = {};
      if (cookieJar && cookies.size) headers.cookie = [...cookies].map(([k, v]) => k + '=' + v).join('; ');
      if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
      const response = await fetch(origin + target.pathname + target.search, {
        method: form ? 'POST' : 'GET', redirect: 'manual', headers,
        ...(form ? { body: new URLSearchParams(form).toString() } : {})
      });
      if (cookieJar) {
        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(';')[0];
          const split = pair.indexOf('=');
          cookies.set(pair.slice(0, split), pair.slice(split + 1));
        }
      }
      return response;
    }

    async function follow(response: globalThis.Response): Promise<globalThis.Response> {
      let current = response;
      for (let i = 0; i < 10 && current.status >= 300 && current.status < 400; i++) {
        const location = current.headers.get('location')!;
        if (location.startsWith(REDIRECT)) return current;
        current = await browser(location);
      }
      return current;
    }

    async function tokenFor(resource: string, metadata: any): Promise<string> {
      const verifier = randomBytes(32).toString('base64url');
      const query = new URLSearchParams({
        client_id: 'app', redirect_uri: REDIRECT, response_type: 'code', scope: 'openid page-read',
        state: 'test-state', resource,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256'
      });
      let back = await follow(await browser(metadata.authorization_endpoint + '?' + query.toString()));
      if (back.status === 200) {
        const page = JSON.parse(await back.text()) as { uid: string };
        expect(page.uid).toBeTruthy();
        back = await follow(await browser('/oidc/interaction/' + page.uid + '/allow', {}));
      }
      const location = back.headers.get('location');
      expect(location, 'authorization did not return to the client; status ' + back.status).toBeTruthy();
      const callback = new URL(location!);
      expect(callback.searchParams.get('state')).toBe('test-state');
      const code = callback.searchParams.get('code');
      expect(code).toBeTruthy();
      const response = await browser(metadata.token_endpoint, {
        grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT,
        client_id: 'app', code_verifier: verifier, resource
      }, false);
      const body = await response.json() as any;
      expect(response.status, JSON.stringify(body.error ? body : {})).toBe(200);
      expect(body.token_type.toLowerCase()).toBe('bearer');
      return body.access_token as string;
    }

    const post = (method: string, params: Record<string, unknown> = {}, bearer?: string) =>
      fetch(origin + PATH, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(bearer ? { authorization: 'Bearer ' + bearer } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      });
    return { origin, tokenFor, post };
  }

  test('discovers OAuth, issues audience-bound tokens and serves the enabled contributor tools', async () => {
    const s = await start();

    const anonymous = await s.post('tools/list');
    expect(anonymous.status).toBe(401);
    const metadataUrl = BASE + '/.well-known/oauth-protected-resource' + PATH;
    expect(anonymous.headers.get('www-authenticate')).toBe('Bearer resource_metadata="' + metadataUrl + '"');

    const protectedResponse = await fetch(s.origin + new URL(metadataUrl).pathname);
    expect(protectedResponse.status).toBe(200);
    const protectedMetadata = await protectedResponse.json() as any;
    expect(protectedMetadata).toMatchObject({
      resource: BASE + PATH, authorization_servers: [BASE + '/oidc'], scopes_supported: ['page-read']
    });

    const issuer = protectedMetadata.authorization_servers[0] as string;
    const discovery = await fetch(s.origin + new URL(issuer).pathname + '/.well-known/openid-configuration');
    expect(discovery.status).toBe(200);
    const authorizationServer = await discovery.json() as any;
    expect(authorizationServer.issuer).toBe(issuer);
    expect(authorizationServer.code_challenge_methods_supported).toContain('S256');

    const mcpToken = await s.tokenFor(BASE + PATH, authorizationServer);
    const apiToken = await s.tokenFor(BASE + '/api', authorizationServer);
    expect((await s.post('tools/list', {}, apiToken)).status).toBe(401);
    expect((await s.post('tools/call', { name: 'alpha_read', arguments: {} }, apiToken)).status).toBe(401);
    expect((await s.post('tools/list', {}, mcpToken + 'invalid')).status).toBe(401);

    const listed = await s.post('tools/list', {}, mcpToken);
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as any).result.tools;
    expect(tools.map((tool: any) => tool.name)).toEqual(
      ['wiki_list_pages', 'wiki_read_page', 'wiki_search_pages', 'alpha_read']
    );
    expect(tools.every((tool: any) => tool.annotations?.readOnlyHint === true)).toBe(true);

    const called = await s.post('tools/call', { name: 'alpha_read', arguments: {} }, mcpToken);
    expect(called.status).toBe(200);
    expect(((await called.json()) as any).result.content).toEqual([{ type: 'text', text: 'alpha:app' }]);
  });
});

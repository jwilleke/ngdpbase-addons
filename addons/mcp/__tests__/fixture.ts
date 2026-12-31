import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import express from 'express';
import type { AddonHost, WikiEngine } from '@jwilleke/ngdpbase-types';
import { buildAddonHost } from '@jwilleke/ngdpbase-types/testing';
import McpAddon from '../index.js';

export const BASE = 'http://wiki.example.test';
export const PATH = '/api/mcp/mcp';
export const readJson = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));
export const defaults = readJson('config/default-config.json') as Record<string, unknown>;

const require = createRequire(import.meta.url);
/** Core modules shipped by the test dependency; only tests use these internal files. */
export async function coreModule<T = any>(name: string): Promise<T> {
  const file = require.resolve('@jwilleke/ngdpbase-types/package.json').replace(/package\.json$/, `lib/src/${name}.js`);
  return await import(/* @vite-ignore */ pathToFileURL(file).href) as T;
}

export function makeEngine() {
  const app = express();
  const managers = new Map<string, any>();
  const mounts: string[] = [];
  const state = { denied: new Set<string>() };
  const base = BASE;
  managers.set('ConfigurationManager', { getBaseURL: () => base });
  managers.set('PolicyDecisionPoint', {
    permits: async (subject: any, action: string) =>
      !state.denied.has(action) && Boolean(subject?.viaToken?.scopes?.includes(action))
  });
  const wrappedApp = new Proxy(app, {
    get(target, key, receiver) {
      if (key === 'use') {
        return (...args: any[]) => {
          if (typeof args[0] === 'string') mounts.push(args[0]);
          return (target.use as any)(...args);
        };
      }
      return Reflect.get(target, key, receiver);
    }
  });
  const engine = {
    app: wrappedApp,
    getManager: (name: string) => managers.get(name),
    registerManager: (name: string, manager: unknown) => { managers.set(name, manager); },
    createRouter: (options?: Parameters<typeof express.Router>[0]) => express.Router(options)
  } as unknown as WikiEngine;
  return { app, engine, managers, mounts, state };
}

export async function fixture(options: { scopes?: string[]; enabled?: boolean; parseBody?: boolean } = {}) {
  const protectedResources = await coreModule('security/protectedResources');
  protectedResources.resetProtectedResources();
  const { markRequestSubject } = await coreModule('context/coreMint');
  const f = makeEngine();
  const scopes = options.scopes ?? ['page-read'];
  const token = randomUUID();
  const clientId = randomUUID();
  const auth = { scopes: [...scopes], audience: `${BASE}${PATH}`, session: false };

  if (options.parseBody !== false) f.app.use(express.json());
  f.app.use((req, _res, next) => {
    if (req.headers.authorization === `Bearer ${token}`) {
      (req as any).userContext = markRequestSubject({
        username: 'reader', roles: ['reader'], isAuthenticated: true,
        ...(auth.session ? {} : { viaToken: { id: randomUUID(), name: 'test', scopes: auth.scopes, clientId, audience: auth.audience } })
      });
    } else {
      (req as any).userContext = markRequestSubject({ username: 'anonymous', roles: [], isAuthenticated: false });
    }
    next();
  });

  const host: AddonHost = buildAddonHost('mcp', defaults);
  if (options.enabled !== false) {
    await McpAddon.register(f.engine, { enabled: true, ...(options.scopes ? { scopes: options.scopes } : {}) }, host);
  }
  const server: HttpServer = f.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let id = 0;

  async function request(method: string, body?: unknown, headers: Record<string, string> = {}, authenticated = true) {
    return await fetch(`${origin}${PATH}`, {
      method,
      headers: {
        accept: 'application/json, text/event-stream',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
        'mcp-protocol-version': '2025-11-25',
        ...headers
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  }

  async function rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const response = await request('POST', { jsonrpc: '2.0', id: ++id, method, params });
    const text = await response.text();
    try { return JSON.parse(text); } catch { throw new Error(`HTTP ${response.status}: ${text}`); }
  }

  return {
    ...f, host, protectedResources, token, clientId, auth, origin, request, rpc,
    get registry() { return f.managers.get('McpRegistry'); },
    async close() {
      await McpAddon.shutdown();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      }
      protectedResources.resetProtectedResources();
    }
  };
}

/**
 * Who holds accommodation-self and accommodation-owner-self (#60; operator, 2026-11-28): the
 * roles `owner` and `occupant`, never every account through `vault-owner`. Decided from this
 * add-on's own default-config.json policies, on the routes as a person reaches them and at
 * ResidencyManager's door. No files are written.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type { Request, Response } from 'express';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { buildAddonHost } from '@jwilleke/ngdpbase-types/testing';
import adminRoutes from '../routes/admin.js';
import ResidencyManager, { type UserRecord } from '../managers/ResidencyManager.js';
import { SAMPLE_ACCOMMODATIONS, SAMPLE_USERS, TEST_TODAY } from './fixtures.js';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const host = buildAddonHost('accommodation', defaults);
type Policy = { id: string; effect: string; subjects: Array<{ type: string; value: string }>; actions: string[] };
const policies = defaults['ngdpbase.access.policies'] as Policy[];

/** The add-on's own policies, as the decision point reads them: an allow for one of the caller's roles. */
const decide = async (c: ActorContext, { action }: { action: string }) => ({
  permit: policies.some(p => p.effect === 'allow' && p.actions.includes(action) &&
    p.subjects.some(s => s.type === 'role' && ((c as { roles?: string[] }).roles ?? []).includes(s.value))),
  applicable: true, reason: 'test'
});

// Every account holds vault-owner; the roles job gives owner and occupant from the entries.
const ROLES: Record<string, string[]> = {
  'pat.example': ['vault-owner', 'owner'],
  'lee.renter': ['vault-owner', 'occupant'],
  stranger: ['vault-owner']
};

function site() {
  let users: UserRecord[] = structuredClone([...SAMPLE_USERS, { username: 'stranger', displayName: 'A Stranger' }, { username: 'friend', displayName: 'A Friend', email: 'friend@example.org' }]);
  const units = new Map(SAMPLE_ACCOMMODATIONS.map(u => [u.id, structuredClone(u)]));
  const residency = new ResidencyManager({
    users: async () => structuredClone(users),
    accommodation: (id) => units.get(id),
    today: () => TEST_TODAY,
    decide,
    systemContext: (reason) => ({ username: 'system', roles: [], isAuthenticated: true, reason }) as unknown as ActorContext,
    identities: { find: async () => ({ id: 'urn:uuid:x', contactPoint: [] }), update: async () => undefined },
    changes: {
      host, decide,
      recordAudit: async () => undefined,
      updateUser: async (username, update) => {
        const fields = await update(structuredClone(users.find(u => u.username === username)!) as Record<string, unknown>);
        if (fields) users = users.map(u => (u.username === username ? { ...u, ...fields } : u));
      },
      createUser: async () => { throw new Error('not used here'); },
      inviteUser: async () => ({ outcome: 'sent' }),
      writeBilling: async (_sys, id, billing) => { units.set(id, { ...units.get(id)!, billing }); }
    }
  });
  const accommodations = { get: (id: string) => units.get(id), assessment: () => null, category: () => null };
  const handlers = new Map<string, (req: Request, res: Response) => void>();
  const managers: Record<string, unknown> = {
    ResidencyManager: residency, AccommodationManager: accommodations,
    PolicyDecisionPoint: { decide, permits: async (c: ActorContext, action: string) => (await decide(c, { action })).permit }
  };
  adminRoutes({
    getManager: <T>(name: string) => managers[name] as T,
    createRouter: () => ({
      get: (path: string, h: (req: Request, res: Response) => void) => { handlers.set(`GET ${path}`, h); },
      post: (path: string, h: (req: Request, res: Response) => void) => { handlers.set(`POST ${path}`, h); }
    }) as never
  }, host);

  /** One request as `username`, signed in with their roles: how it was answered. */
  const ask = (route: string, username: string, params: Record<string, string> = {}, body: Record<string, unknown> = {}) =>
    new Promise<{ status: number; redirect?: string; view?: string; data?: Record<string, unknown> }>((resolve) => {
      let status = 200;
      const res = {
        req: { originalUrl: '/' },
        status: (s: number) => { status = s; return res; },
        send: () => resolve({ status }),
        json: () => resolve({ status }),
        redirect: (to: string) => resolve({ status: 302, redirect: to }),
        render: (view: string, data: Record<string, unknown>) => resolve({ status, view, data })
      };
      const req = { userContext: { username, roles: ROLES[username], isAuthenticated: true }, params, body, query: {} };
      handlers.get(route)!(req as unknown as Request, res as unknown as Response);
    });
  const occupiesOf = (u: string) => (users.find(x => x.username === u) as { occupies?: unknown[] }).occupies;
  return { ask, residency, occupiesOf, units };
}

const UNIT = { parcel: '66-00001.000' };
const LEE_ENTRY = { username: 'lee.renter', index: '0', expected: JSON.stringify((SAMPLE_USERS.find(u => u.username === 'lee.renter')!.occupies as unknown[])[0]), on: '2026-10-31' };
const ADD = { email: 'friend@example.org', name: 'A Friend', from: '2026-10-20' };
const BILLING = { address: ['PAT EXAMPLE\n101 Sample Dr'], share: ['100'] };

describe('the policies in default-config.json (#60)', () => {
  const holders = (action: string) => policies.filter(p => p.actions.includes(action)).flatMap(p => p.subjects.map(s => `${s.type}:${s.value}`)).sort();

  test('accommodation-self goes to the roles owner and occupant, and to nobody through vault-owner', () => {
    expect(holders('accommodation-self')).toEqual(['role:occupant', 'role:owner']);
  });

  test('accommodation-owner-self goes to the role owner only, and is declared like its neighbours', () => {
    expect(holders('accommodation-owner-self')).toEqual(['role:owner']);
    const declared = (defaults['ngdpbase.permissions.definitions'] as Record<string, Record<string, unknown>>)['accommodation-owner-self'];
    expect(Object.keys(declared ?? {}).sort()).toEqual(['color', 'description', 'icon', 'label']);
  });
});

describe('/addons/accommodation/mine and its changes, under the default policies (#60)', () => {
  test('an account with no ownership or occupancy entry and only vault-owner is refused', async () => {
    expect(await site().ask('GET /mine', 'stranger')).toEqual({ status: 403 });
  });

  test('an occupant sees their own unit', async () => {
    const answer = await site().ask('GET /mine', 'lee.renter');
    expect(answer.view).toBe('accommodation-mine');
    expect((answer.data?.['units'] as Array<{ id: string; as: string[] }>).map(u => [u.id, u.as])).toEqual([['66-00001.000', ['occupant']]]);
  });

  test('an occupant is refused adding or ending an occupant, changing their details, and changing billing; nothing changes', async () => {
    const s = site();
    expect(await s.ask('POST /mine/:parcel/occupant-add', 'lee.renter', UNIT, ADD)).toEqual({ status: 403 });
    expect(await s.ask('POST /mine/:parcel/occupant-end', 'lee.renter', UNIT, LEE_ENTRY)).toEqual({ status: 403 });
    expect(await s.ask('POST /mine/:parcel/occupant-details', 'lee.renter', UNIT, { username: 'lee.renter', homePhone: '555-0100' })).toEqual({ status: 403 });
    expect(await s.ask('POST /mine/:parcel/billing', 'lee.renter', UNIT, BILLING)).toEqual({ status: 403 });
    expect(s.occupiesOf('friend')).toBeUndefined();
    expect(s.occupiesOf('lee.renter')).toEqual(SAMPLE_USERS.find(u => u.username === 'lee.renter')!.occupies);
    expect(s.units.get('66-00001.000')?.billing).toEqual(SAMPLE_ACCOMMODATIONS[0].billing);
  });

  test('an owner adds an occupant, ends one, and changes billing', async () => {
    const s = site();
    expect((await s.ask('POST /mine/:parcel/occupant-add', 'pat.example', UNIT, ADD)).redirect).toMatch(/^\/addons\/accommodation\/mine\?flash=occupant-added/);
    expect(s.occupiesOf('friend')).toHaveLength(1);
    expect((await s.ask('POST /mine/:parcel/occupant-end', 'pat.example', UNIT, LEE_ENTRY)).redirect).toBe('/addons/accommodation/mine?flash=occupant-ended');
    expect(s.occupiesOf('lee.renter')).toMatchObject([{ endDate: '2026-10-31' }]);
    expect((await s.ask('POST /mine/:parcel/billing', 'pat.example', UNIT, BILLING)).redirect).toBe('/addons/accommodation/mine?flash=billing-saved');
    expect(s.units.get('66-00001.000')?.billing).toEqual([{ address: 'PAT EXAMPLE\n101 Sample Dr', share: 100 }]);
  });

  test('ResidencyManager refuses an occupant at its own door, by the owner-only permission', async () => {
    const { residency } = site();
    const lee = { username: 'lee.renter', roles: ROLES['lee.renter'], isAuthenticated: true } as unknown as ActorContext;
    const refused = { name: 'AccommodationRefusedError', permission: 'accommodation-owner-self' };
    await expect(residency.addOccupant(lee, '66-00001.000', ADD)).rejects.toMatchObject(refused);
    await expect(residency.setBilling(lee, '66-00001.000', [{ address: 'A', share: 100 }])).rejects.toMatchObject(refused);
    await expect(residency.updateOccupantDetails(lee, '66-00001.000', 'lee.renter', { homePhone: '1' })).rejects.toMatchObject(refused);
    const stranger = { username: 'stranger', roles: ROLES['stranger'], isAuthenticated: true } as unknown as ActorContext;
    await expect(residency.ownUnits(stranger)).rejects.toMatchObject({ permission: 'accommodation-self' });
  });
});

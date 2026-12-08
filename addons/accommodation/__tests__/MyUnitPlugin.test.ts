/**
 * [{MyUnit}] over the real ResidencyManager (#67, slice 19 of ngdpbase#2391). The viewer is the
 * plugin context's userContext, as core hands it; the units are read with that viewer's context.
 */
import { describe, expect, test } from 'vitest';
import type { ActorContext } from '@jwilleke/ngdpbase-types';
import { formatters } from '@jwilleke/ngdpbase-types/testing';
import ResidencyManager from '../managers/ResidencyManager.js';
import MyUnitPlugin from '../plugins/MyUnitPlugin.js';
import { SAMPLE_ACCOMMODATIONS, SAMPLE_USERS, TEST_TODAY } from './fixtures.js';

const as = (username: string, roles: string[] = []) => ({ username, roles, isAuthenticated: true }) as unknown as ActorContext;
const visitor = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } as unknown as ActorContext;

function render(viewer: ActorContext | undefined, { adminRefused = false, units = SAMPLE_ACCOMMODATIONS }: { adminRefused?: boolean; units?: typeof SAMPLE_ACCOMMODATIONS } = {}) {
  const byId = new Map(units.map(u => [u.id, u]));
  const residency = new ResidencyManager({
    users: async () => SAMPLE_USERS,
    accommodation: (id) => byId.get(id),
    today: () => TEST_TODAY,
    // accommodation-self is held by the owner and occupant roles; an admin without a unit holds neither
    decide: async (c) => {
      const who = c as { username?: string; roles?: string[] };
      const holds = who.username !== 'anonymous' && !(adminRefused && who.username === 'admin');
      return { permit: holds, applicable: true, reason: 'test' } as never;
    },
    systemContext: (reason) => ({ username: 'system', roles: [], isAuthenticated: true, reason }) as unknown as ActorContext
  });
  const context = {
    userContext: viewer, formatters, pageName: 'Home', linkGraph: {},
    dependsOn: () => undefined,
    engine: {
      getManager: (name: string) => name === 'ResidencyManager' ? residency
        : name === 'AccommodationManager' ? { get: (id: string) => byId.get(id) }
          : undefined
    }
  };
  return MyUnitPlugin.execute(context as never, {});
}

describe('[{MyUnit}]', () => {
  test('is named MyUnit', () => {
    expect(MyUnitPlugin.name).toBe('MyUnit');
  });

  test('an owner sees their unit address, that they own it, and a link to My accommodation', async () => {
    const html = await render(as('pat.example', ['owner']));
    expect(html).toContain('101 Sample Dr');
    expect(html).toMatch(/own/i);
    expect(html).toContain('href="/addons/accommodation/mine"');
  });

  test('a viewer with a unit gets it as a Home panel: the fw-home-unit box and a panel title', async () => {
    const html = await render(as('pat.example', ['owner']));
    expect(html).toMatch(/^<div class="fw-home-unit">/);
    expect(html).toContain('<h2 class="fw-home-title">My unit</h2>');
  });

  test('an owner sees nothing about anyone else: not co-owners, occupants, other units or ids', async () => {
    const html = await render(as('pat.example', ['owner']));
    for (const other of ['Sam Example', 'Lee Renter', 'Moving In', 'Kim', 'Old Owner', 'lee@example', 'pat@example', '103 Sample', '105 Sample', '66-0000']) {
      expect(html).not.toContain(other);
    }
  });

  test('an occupant sees their unit and that they live there, and nothing about the owners or other occupants', async () => {
    const html = await render(as('lee.renter', ['occupant']));
    expect(html).toContain('101 Sample Dr');
    expect(html).toMatch(/live/i);
    expect(html).toContain('href="/addons/accommodation/mine"');
    for (const other of ['Pat Example', 'Sam Example', 'Moving In', '103 Sample', '66-0000']) {
      expect(html).not.toContain(other);
    }
  });

  test('someone who owns and lives in a unit sees it once', async () => {
    const html = await render(as('kim.both', ['owner', 'occupant']));
    expect(html.match(/103 Sample Dr/g)).toHaveLength(1);
    expect(html).not.toContain('101 Sample');
  });

  test('an account with no current entry gets no output at all, Admin included', async () => {
    expect(await render(as('admin', ['admin']))).toBe('');
    expect(await render(as('admin', ['admin']), { adminRefused: true })).toBe('');
    expect(await render(as('old.owner', ['owner']))).toBe('');
    expect(await render(as('moving.in', ['occupant']))).toBe('');
  });

  test('markup in an address is escaped, never rendered as markup', async () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const units = SAMPLE_ACCOMMODATIONS.map(u => u.id === '66-00001.000' ? { ...u, streetNo: evil, streetName: '"\'&', address: undefined } : u);
    const html = await render(as('pat.example', ['owner']), { units: units as never });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;&#039;&amp;');
  });

  test('a signed-out render gets nothing', async () => {
    expect(await render(visitor)).toBe('');
    expect(await render(undefined)).toBe('');
  });

  test('declares its dependence on the accommodation store and the date', async () => {
    const topics: string[] = [];
    const ctx = { userContext: as('pat.example'), formatters, dependsOn: (t: string) => { topics.push(t); }, engine: { getManager: () => undefined } };
    await MyUnitPlugin.execute(ctx as never, {});
    expect(topics).toEqual(expect.arrayContaining(['AccommodationManager', 'ResidencyManager', 'Clock']));
  });
});

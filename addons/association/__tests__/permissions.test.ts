/**
 * The posting permissions in default-config.json (#61, slice 5 of ngdpbase#2391): who holds
 * them under the add-on's own policies, that the catalog still holds together with them
 * declared, and the managed calendar that names association-event-post as its own.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { ngdpbase: { minVersion: string } };

interface Policy { id: string; effect: string; subjects: Array<{ type: string; value?: string }>; resources: Array<{ type: string; pattern: string }>; actions: string[] }
const policies = defaults['ngdpbase.access.policies'] as Policy[];
const definitions = defaults['ngdpbase.permissions.definitions'] as Record<string, Record<string, unknown>>;
/** Core's rule: grantable unless the entry says `"grantable": false`. */
const isGrantable = (entry: unknown) => (entry as { grantable?: unknown } | undefined)?.grantable !== false;
const POSTING = ['association-notice-post', 'association-event-post'];

/** Who a policy hands `action` to, as `type:value` (a subject with no value is just its type). */
const holders = (action: string) => policies.filter(p => p.effect === 'allow' && p.actions.includes(action)).flatMap(p => p.subjects.map(s => s.value ? `${s.type}:${s.value}` : s.type)).sort();

describe.each(POSTING)('%s', (name) => {
  test('goes to the roles admin and executive, and to no other subject', () => {
    expect(holders(name)).toEqual(['role:admin', 'role:executive']);
  });

  test('is not held through reader, owner, occupant, any signed-in account or anyone', () => {
    for (const subject of ['role:reader', 'role:owner', 'role:occupant', 'authenticated', 'anonymous', 'all']) expect(holders(name)).not.toContain(subject);
  });

  test('is declared like its neighbours, and can be granted', () => {
    const entry = definitions[name];
    expect(entry).toBeDefined();
    expect(Object.keys(entry ?? {}).sort()).toEqual(['color', 'description', 'icon', 'label']);
    expect(isGrantable(entry)).toBe(true);
  });
});

describe('the permission catalog with the posting permissions declared', () => {
  test('every entry has a description, a label, an icon and a hex colour, or is not grantable', () => {
    for (const [name, entry] of Object.entries(definitions)) {
      expect(typeof entry['description'], name).toBe('string');
      if (!isGrantable(entry)) continue;
      expect(typeof entry['label'], name).toBe('string');
      expect(typeof entry['icon'], name).toBe('string');
      expect(entry['color'], name).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  test('policy ids are unique, and every action a policy grants is declared here or by core', () => {
    const ids = policies.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    const core = new Set(['identity-read', 'identity-manage', 'search-user', 'user-create', 'accommodation-manage', 'accommodation-self']);
    for (const action of policies.flatMap(p => p.actions)) expect(action in definitions || core.has(action), action).toBe(true);
  });

  test('the posting policy gives nothing else: no reservation, calendar or page permission', () => {
    const posting = policies.filter(p => p.actions.some(a => POSTING.includes(a)));
    expect(posting.length).toBeGreaterThan(0);
    for (const p of posting) for (const a of p.actions) expect([...POSTING, 'association-review'], `${p.id}: ${a}`).toContain(a);
  });

  test('executive still holds no permission that writes, besides the posting two', () => {
    const forExecutive = policies.filter(p => p.subjects.some(s => s.type === 'role' && s.value === 'executive')).flatMap(p => p.actions);
    expect(forExecutive.sort()).toEqual(['association-event-post', 'association-notice-post', 'association-review']);
  });
});

describe('the association-events calendar', () => {
  const calendars = defaults['ngdpbase.addons.calendar.calendars'] as Record<string, Record<string, unknown>> | undefined;

  test('is a managed calendar that names association-event-post as its manage permission', () => {
    expect(calendars?.['association-events']).toMatchObject({ workflow: 'managed', 'manage-permission': 'association-event-post', enabled: true });
  });

  test('is shown to signed-in accounts only, so a signed-out read gets nothing', () => {
    expect(calendars?.['association-events']?.['visibility']).toBe('authenticated');
  });

  test('the permission it names is one this add-on declares and can grant', () => {
    const named = calendars?.['association-events']?.['manage-permission'] as string;
    expect(isGrantable(definitions[named])).toBe(true);
    expect(definitions[named]?.['read-only']).toBeUndefined();
  });

  test('says nothing of the clubhouse calendar, which stays on calendar-manage', () => {
    expect(Object.keys(calendars ?? {})).toEqual(['association-events']);
  });
});

describe('ngdpbase.minVersion', () => {
  test('is a core release with per-calendar visibility (#2479) and manage permission (#2546): 5.49.0 or later', () => {
    const [major, minor] = pkg.ngdpbase.minVersion.split('.').map(Number) as [number, number];
    expect(major > 5 || (major === 5 && minor >= 49)).toBe(true);
  });
});

describe('the notice-post audit event (#62)', () => {
  const event = definitions['notice-post'] as { grantable?: boolean; audit?: { 'on-failure'?: string; description?: string } } | undefined;

  test('is declared, is not a permission anyone is given, and refuses when its record cannot be written', () => {
    expect(event).toBeDefined();
    expect(event?.grantable).toBe(false);
    expect(event?.audit?.['on-failure']).toBe('refuse');
    expect(event?.audit?.description).toBeTruthy();
  });
});
